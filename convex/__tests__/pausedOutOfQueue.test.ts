/// <reference types="vite/client" />
//
// A paused task is not available work (task k17cepbsyjqjtrt2cgyyyzgxzs8e0kd3).
// VantagePeers Cloud (multi-tenant) and Self-host share this backend.
//
// `tasks:pause` leaves a task at status "todo" with `pausedAt` set. The queue reads
// used to offer it as work, so an auto-pick cron restarted a task someone paused.
//
//  - `tasks:nextForAssignee` never returns a paused task.
//  - `tasks:list`: a read whose status filter includes "todo" (a direct status, an
//    array holding it, or the open/active shorthands) excludes rows with `pausedAt`
//    set by default, INSIDE the index read (before the page bound); `includePaused:
//    true` brings them back. No other status filter changes.
//
// Both poles per site: the paused row is ABSENT by default and PRESENT with
// includePaused; an unpaused row is unaffected (counts asserted). Setup is read back
// before any result is judged.

import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { describe, expect, test } from "vitest";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { insertTaskRow, seedOrgAgents } from "../../tests/lib/seedFleetAgents";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { firstReadyInQueue } from "../lib/taskQueue";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];

async function fixture(): Promise<T> {
	const t = createT();
	await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: "org-b",
			clerkOrgId: testClerkOrgId("org-b"),
			allowedOrchestrators: ["bob", "bea"],
			scopes: ["view-own-tasks", "view-own-missions"],
			displayName: "org-b",
			isActive: true,
			createdAt: Date.now(),
		});
	});
	await seedOrgAgents(t, [
		["org-b", "bob"],
		["org-b", "bea"],
	]);
	await t.run(async (ctx) => {
		const agents = await ctx.db
			.query("agents")
			.withIndex("by_org", (q) => q.eq("orgSlug", "org-b"))
			.collect();
		const row = await ctx.db
			.query("client_org_mapping")
			.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", "org-b"))
			.first();
		if (row !== null) {
			await ctx.db.patch(row._id, { allowedAgentIds: agents.map((a) => a._id) });
		}
	});
	return t;
}

const reader = (t: T) =>
	t.withIdentity({
		subject: "p-editor-org-b",
		organizationId: "org-b",
		org_id: testClerkOrgId("org-b"),
		org_role: "org:editor",
	} as Identity);

async function seedTask(
	t: T,
	title: string,
	status: "todo" | "in_progress" | "review" | "done" = "todo",
	priority: "urgent" | "high" | "medium" | "low" = "medium",
): Promise<Id<"tasks">> {
	return await t.run((ctx) =>
		insertTaskRow(ctx, {
			title,
			assignedTo: "bob",
			createdBy: "bea",
			priority,
			status,
			createdAt: Date.now(),
			updatedAt: Date.now(),
			orgId: "org-b",
			clerkOrgId: testClerkOrgId("org-b"),
		}),
	);
}

// What `tasks:pause` leaves behind: status stays "todo", pausedAt is stamped.
async function pauseRow(t: T, id: Id<"tasks">): Promise<void> {
	await t.run((ctx) => ctx.db.patch(id, { pausedAt: Date.now() }));
	const row = await t.run((ctx) => ctx.db.get(id));
	expect(row?.pausedAt).toBeTypeOf("number");
	expect(row?.status).toBe("todo");
}

const titles = (rows: readonly { title: string }[]) => rows.map((r) => r.title).sort();

describe("tasks:list - a paused todo row is not available work", () => {
	test("default todo read: paused ABSENT, unpaused counted; includePaused:true: paused PRESENT", async () => {
		const t = await fixture();
		await seedTask(t, "free-1");
		await seedTask(t, "free-2");
		const paused = await seedTask(t, "paused-1");
		await pauseRow(t, paused);

		const def = await reader(t).query(api.tasks.list, { assignedTo: "bob", status: "todo" });
		expect(titles(def)).toEqual(["free-1", "free-2"]);

		const withPaused = await reader(t).query(api.tasks.list, {
			assignedTo: "bob",
			status: "todo",
			includePaused: true,
		});
		expect(titles(withPaused)).toEqual(["free-1", "free-2", "paused-1"]);

		const explicitFalse = await reader(t).query(api.tasks.list, {
			assignedTo: "bob",
			status: "todo",
			includePaused: false,
		});
		expect(titles(explicitFalse)).toEqual(["free-1", "free-2"]);
	});

	test("every status filter that includes todo excludes the paused row; includePaused restores it", async () => {
		const t = await fixture();
		await seedTask(t, "free");
		await seedTask(t, "wip", "in_progress");
		const paused = await seedTask(t, "paused");
		await pauseRow(t, paused);

		for (const status of ["open", "active", ["todo", "in_progress"], ["todo"]] as const) {
			const def = await reader(t).query(api.tasks.list, {
				assignedTo: "bob",
				status: status as string | string[],
			});
			expect(titles(def)).not.toContain("paused");
			expect(titles(def)).toContain("free");
			const all = await reader(t).query(api.tasks.list, {
				assignedTo: "bob",
				status: status as string | string[],
				includePaused: true,
			});
			expect(titles(all)).toContain("paused");
		}
	});

	test("the exclusion holds on the org-keyed read with no assignee filter", async () => {
		const t = await fixture();
		await seedTask(t, "free");
		const paused = await seedTask(t, "paused");
		await pauseRow(t, paused);
		const def = await reader(t).query(api.tasks.list, { status: "todo" });
		expect(titles(def)).toEqual(["free"]);
		const all = await reader(t).query(api.tasks.list, { status: "todo", includePaused: true });
		expect(titles(all)).toEqual(["free", "paused"]);
	});

	test("no other status filter changes: a read that does not include todo is untouched", async () => {
		const t = await fixture();
		await seedTask(t, "free");
		await seedTask(t, "wip", "in_progress");
		await seedTask(t, "rev", "review");
		const paused = await seedTask(t, "paused");
		await pauseRow(t, paused);
		const wip = await reader(t).query(api.tasks.list, { assignedTo: "bob", status: "in_progress" });
		expect(titles(wip)).toEqual(["wip"]);
		const review = await reader(t).query(api.tasks.list, { assignedTo: "bob", status: "review" });
		expect(titles(review)).toEqual(["rev"]);
		// A read with no status filter at all is not a todo read: it keeps every row.
		const everything = await reader(t).query(api.tasks.list, { assignedTo: "bob", limit: 50 });
		expect(titles(everything)).toEqual(["free", "paused", "rev", "wip"]);
	});

	test("paging: the exclusion is inside the read, so paused rows never shorten a page", async () => {
		const t = await fixture();
		for (let i = 1; i <= 4; i++) await seedTask(t, `free-${i}`);
		// The two NEWEST rows are paused: a post-slice filter would return a short page.
		const p1 = await seedTask(t, "paused-1");
		const p2 = await seedTask(t, "paused-2");
		await pauseRow(t, p1);
		await pauseRow(t, p2);
		const page = await reader(t).query(api.tasks.list, {
			assignedTo: "bob",
			status: "todo",
			limit: 3,
		});
		expect(page).toHaveLength(3);
		expect(titles(page).every((x) => x.startsWith("free-"))).toBe(true);
	});

	test("get by id still returns the paused row", async () => {
		const t = await fixture();
		const paused = await seedTask(t, "paused");
		await pauseRow(t, paused);
		const row = await reader(t).query(api.tasks.get, { taskId: paused });
		expect(row?.title).toBe("paused");
		expect(row?.pausedAt).toBeTypeOf("number");
	});
});

describe("tasks:nextForAssignee - a paused task is never handed out", () => {
	test("skips the paused row and returns the next unpaused one; with only a paused row, found:false", async () => {
		const t = await fixture();
		// urgent would be first in queue order; it is paused.
		const urgent = await seedTask(t, "urgent-paused", "todo", "urgent");
		await seedTask(t, "medium-free", "todo", "medium");
		await pauseRow(t, urgent);

		const next = await reader(t).query(api.tasks.nextForAssignee, { assignedTo: "bob" });
		expect(next.found).toBe(true);
		expect(next.task?.title).toBe("medium-free");

		const only = await fixture();
		const lone = await seedTask(only, "lone", "todo", "urgent");
		await pauseRow(only, lone);
		const none = await reader(only).query(api.tasks.nextForAssignee, { assignedTo: "bob" });
		expect(none.found).toBe(false);
	});

	test("an unpaused queue is unaffected (the first in queue order is still returned)", async () => {
		const t = await fixture();
		await seedTask(t, "low-one", "todo", "low");
		await seedTask(t, "urgent-one", "todo", "urgent");
		const next = await reader(t).query(api.tasks.nextForAssignee, { assignedTo: "bob" });
		expect(next.task?.title).toBe("urgent-one");
	});
});

describe("firstReadyInQueue - the one rule behind next_task and the start order gate", () => {
	test("never picks a paused row, so a paused ranked task cannot make another task wait", async () => {
		const t = await fixture();
		const a = await seedTask(t, "paused-ranked", "todo", "urgent");
		const b = await seedTask(t, "free", "todo", "low");
		await pauseRow(t, a);
		const picked = await t.run(async (ctx) => {
			const rows = [await ctx.db.get(a), await ctx.db.get(b)].filter((r) => r !== null);
			return await firstReadyInQueue(ctx, rows);
		});
		expect(picked?.title).toBe("free");
	});
});
