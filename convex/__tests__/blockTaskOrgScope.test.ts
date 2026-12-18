/// <reference types="vite/client" />
// allow-missing-refs: new test file created by the specialist
/**
 * blockTask / unblockWaitersOn / appendDependencies are bound to the task's
 * own organisation, BY ID (task k176242rhc7m6bxn2m9ypezq5x8frc30).
 *
 * Before: `blockTask` fetched the cited `blockedOnTaskId` with `ctx.db.get` and
 * judged it on status and assignee alone, so a member citing ANOTHER org's task
 * learned from the error code whether it existed and whether it was closed. And
 * `unblockWaitersOn` messaged a waiter with the closing task's title whatever
 * organisation that task belonged to.
 *
 * Poles:
 *   (a) a foreign id is refused exactly like a deleted id (error data byte-equal
 *       once the id itself is masked)
 *   (b) a foreign blocker that is closed, or carries the waiter's own assignee,
 *       still reads NOT_FOUND, never CLOSED or OWN_TASK
 *   (c) PASS: same org, different assignees -> accepted, reciprocal unblock
 *       fires, the notice carries the blocker's title
 *   (d) the unblock/notify path never carries a foreign title, including a
 *       legacy row whose pointer already crosses orgs
 *   (e) appendDependencies (block_task blockedBy) refuses a foreign id by ID
 *
 * Real material (read by mcp get_task on 2026-12-18): the pass pole reproduces
 * k175q1vy... / k174v2s7... — same clerkOrgId on both rows, assignees sigma/pi.
 * // no-real-material: no cross-org blockedOnTaskId has ever been observed in
 * prod, so the block pole is constructed; org B is the real foreign org in prod
 * client_org_mapping (cgt-alsachimie, measured 2026-12-18).
 */

import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { insertTaskRow } from "../../tests/lib/seedFleetAgents";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

const ORG_A = "perello-consulting-1782214787064836324";
const ORG_A_ID = "org_3KYafIi9dUpaF1VDuzYiH8hdnNY";
const ORG_B = "cgt-alsachimie";
const ORG_B_ID = "org_3KYaeqzKNtVLDJQkuUnJQknXBvw";

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;

const member = (t: T, slug: string, id: string, subject: string) =>
	t.withIdentity({
		subject,
		organizationSlug: slug,
		org_id: id,
		org_role: "org:editor",
	} as Parameters<T["withIdentity"]>[0]);

async function setup() {
	const t = createT();
	const agentsA: Record<string, Id<"agents">> = {};
	await t.run(async (ctx) => {
		for (const [slug, id] of [
			[ORG_A, ORG_A_ID],
			[ORG_B, ORG_B_ID],
		] as const) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: id,
				allowedOrchestrators: ["sigma", "pi"],
				scopes: ["view-own-tasks"],
				displayName: slug,
				isActive: true,
				createdAt: Date.now(),
			});
			for (const name of ["sigma", "pi"]) {
				const agentId = await ctx.db.insert("agents", {
					orgSlug: slug,
					clerkOrgId: id,
					name,
					normalizedName: name,
					isActive: true,
					createdAt: 1,
				});
				if (slug === ORG_A) agentsA[name] = agentId;
			}
		}
		await ctx.db.insert("memberWriterRoles", {
			roles: ["org:admin", "org:editor"],
			updatedAt: Date.now(),
		});
	});
	return {
		t,
		agentsA,
		a: member(t, ORG_A, ORG_A_ID, "user_memberA"),
		b: member(t, ORG_B, ORG_B_ID, "user_memberB"),
	};
}

async function seed(
	t: T,
	org: "A" | "B",
	over: Record<string, unknown>,
): Promise<Id<"tasks">> {
	const slug = org === "A" ? ORG_A : ORG_B;
	const id = org === "A" ? ORG_A_ID : ORG_B_ID;
	return await t.run(async (ctx) =>
		insertTaskRow(ctx, {
			title: "seed",
			assignedTo: "sigma",
			createdBy: "sigma",
			priority: "medium",
			status: "in_progress",
			createdAt: Date.now(),
			updatedAt: Date.now(),
			orgId: slug,
			clerkOrgId: id,
			startedAt: Date.now(),
			workSegments: [{ start: Date.now() }],
			...over,
		}),
	);
}

async function errorOf(p: Promise<unknown>): Promise<string> {
	const e = await p.then(
		() => null,
		(x: unknown) => x,
	);
	expect(e).toBeInstanceOf(ConvexError);
	return String((e as ConvexError<string>).data);
}

const mask = (s: string, id: string) => s.split(id).join("<ID>");

describe("blockTask — a cited task of another organisation is a missing task", () => {
	test("(a) foreign id and deleted id: BLOCKED_ON_TASK_NOT_FOUND, data byte-equal", async () => {
		const { t, a } = await setup();
		const task = await seed(t, "A", { assignedTo: "sigma" });
		const foreign = await seed(t, "B", { assignedTo: "pi", title: "SECRET-B-TITLE" });
		const deleted = await seed(t, "A", { assignedTo: "pi" });
		await t.run(async (ctx) => ctx.db.delete(deleted));

		const foreignErr = await errorOf(
			a.mutation(api.tasks.blockTask, { taskId: task, blockedOnTaskId: foreign }),
		);
		const deletedErr = await errorOf(
			a.mutation(api.tasks.blockTask, { taskId: task, blockedOnTaskId: deleted }),
		);
		expect(foreignErr).toContain("BLOCKED_ON_TASK_NOT_FOUND");
		expect(foreignErr).not.toContain("SECRET-B-TITLE");
		expect(mask(foreignErr, foreign)).toBe(mask(deletedErr, deleted));

		const row = await t.run(async (ctx) => ctx.db.get(task));
		expect(row?.status).toBe("in_progress");
		expect(row?.blockedOnTaskId).toBeUndefined();
	});

	test("(b) a closed foreign blocker reads NOT_FOUND, never CLOSED", async () => {
		const { t, a } = await setup();
		const task = await seed(t, "A", {});
		for (const status of ["done", "cancelled"] as const) {
			const foreign = await seed(t, "B", { assignedTo: "pi", status });
			const err = await errorOf(
				a.mutation(api.tasks.blockTask, { taskId: task, blockedOnTaskId: foreign }),
			);
			expect(err).toContain("BLOCKED_ON_TASK_NOT_FOUND");
			expect(err).not.toContain("BLOCKED_ON_TASK_CLOSED");
		}
	});

	test("(b) a foreign blocker with the waiter's assignee reads NOT_FOUND, never OWN_TASK", async () => {
		const { t, a, agentsA } = await setup();
		const task = await seed(t, "A", { assignedTo: "sigma" });
		// Same name, and (the strongest form) the very same assignee ID.
		const sameName = await seed(t, "B", { assignedTo: "sigma" });
		const sameId = await seed(t, "B", {
			assignedTo: "sigma",
			assignedToId: agentsA.sigma,
		});
		for (const foreign of [sameName, sameId]) {
			const err = await errorOf(
				a.mutation(api.tasks.blockTask, { taskId: task, blockedOnTaskId: foreign }),
			);
			expect(err).toContain("BLOCKED_ON_TASK_NOT_FOUND");
			expect(err).not.toContain("BLOCKED_ON_OWN_TASK");
		}
	});

	test("(c) PASS: same org, different assignees -> blocked, reciprocal unblock fires with the blocker's title", async () => {
		const { t, a } = await setup();
		const waiter = await seed(t, "A", { assignedTo: "sigma", title: "waiter task" });
		const blocker = await seed(t, "A", {
			assignedTo: "pi",
			status: "in_progress",
			title: "THE-BLOCKER-TITLE",
		});
		await a.mutation(api.tasks.blockTask, {
			taskId: waiter,
			blockedOnTaskId: blocker,
			blockedCause: "authorisation",
		});
		const blocked = await t.run(async (ctx) => ctx.db.get(waiter));
		expect(blocked?.status).toBe("blocked");
		expect(blocked?.blockedOnTaskId).toBe(blocker);

		await a.mutation(api.tasks.complete, {
			taskId: blocker,
			completionNote: "Shipped in PR #4242, 12/12 tests pass; see qa/report.md",
		});
		const after = await t.run(async (ctx) => ({
			row: await ctx.db.get(waiter),
			msgs: await ctx.db
				.query("messages")
				.filter((q) => q.eq(q.field("channel"), "sigma"))
				.collect(),
		}));
		expect(after.row?.status).toBe("todo");
		expect(after.row?.blockedOnTaskId).toBeUndefined();
		expect(after.msgs.some((m) => m.content.includes("THE-BLOCKER-TITLE"))).toBe(true);
	});
});

describe("unblockWaitersOn — the notice never carries another organisation's title", () => {
	for (const closing of ["complete", "fail"] as const) {
		test(`(d) legacy cross-org pointer, foreign blocker ${closing}s: waiter not messaged, not unblocked`, async () => {
			const { t, b } = await setup();
			const foreign = await seed(t, "B", {
				assignedTo: "pi",
				title: "SECRET-B-TITLE",
			});
			// Legacy row: written before the guard, the pointer already crosses orgs.
			const waiter = await seed(t, "A", {
				assignedTo: "sigma",
				status: "blocked",
				blockedOnTaskId: foreign,
			});
			if (closing === "complete") {
				await b.mutation(api.tasks.complete, {
					taskId: foreign,
					completionNote: "Shipped in PR #4243, 9/9 tests pass; see qa/report.md",
				});
			} else {
				await b.mutation(api.tasks.failTask, {
					taskId: foreign,
					failureNote: "Could not ship; evidence in PR #4243 and qa/report.md",
				});
			}
			const after = await t.run(async (ctx) => ({
				row: await ctx.db.get(waiter),
				msgs: await ctx.db.query("messages").collect(),
			}));
			expect(after.msgs.some((m) => m.content.includes("SECRET-B-TITLE"))).toBe(false);
			expect(after.msgs.some((m) => m.channel === "sigma")).toBe(false);
			expect(after.row?.status).toBe("blocked");
		});
	}
});

describe("appendDependencies — a dependency of another organisation is a missing one, by ID", () => {
	test("(e) block_task blockedBy a foreign id is refused DEPENDENCY_NOT_FOUND", async () => {
		const { t, a } = await setup();
		const task = await seed(t, "A", {});
		const foreign = await seed(t, "B", { assignedTo: "pi" });
		await expect(
			a.mutation(api.tasks.update, { taskId: task, addDependsOn: [foreign] }),
		).rejects.toThrow(/DEPENDENCY_NOT_FOUND/);
	});

	test("(e) a label-equal, ID-different dependency is refused", async () => {
		const { t, a } = await setup();
		const task = await seed(t, "A", {});
		// Same label as the waiter, a DIFFERENT permanent ID: a label never matches.
		const impostor = await seed(t, "B", {
			assignedTo: "pi",
			orgId: ORG_A,
			clerkOrgId: ORG_B_ID,
		});
		await expect(
			a.mutation(api.tasks.update, { taskId: task, addDependsOn: [impostor] }),
		).rejects.toThrow(/DEPENDENCY_NOT_FOUND/);
	});

	test("(e) PASS: same-org dependency accepted", async () => {
		const { t, a } = await setup();
		const task = await seed(t, "A", {});
		const dep = await seed(t, "A", { assignedTo: "pi" });
		await a.mutation(api.tasks.update, { taskId: task, addDependsOn: [dep] });
		const row = await t.run(async (ctx) => ctx.db.get(task));
		expect(row?.dependsOn).toEqual([dep]);
	});
});
