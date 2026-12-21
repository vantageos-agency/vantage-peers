/// <reference types="vite/client" />
//
// bulkDeleteTasks.test.ts — RED-first (task k17cbmyp997394s7e7tsjpqh0d8cgfya)
// ─────────────────────────────────────────────────────────────────────────────
//
// VantagePeers could close tasks in bulk (tasks:bulkComplete) but not DELETE
// them in bulk. `tasks:bulkDelete` has the same contract (reductive filter,
// per-call cap of 500, drain that reports `remaining`, dryRun default true)
// with a hard delete in place of the close.
//
// WHO acts is decided as at tasks:reorderQueue / tasks:unpark: an AGENT through
// the transport's `verifiedActor` (judged by ID), a PERSON through the verified
// session (who must administer the organisation). The organisation is the
// principal's own, never an argument.
//
// Poles: DRAIN (cap, remaining at each step, zero at the end), DRYRUN (writes
// nothing), RBAC (a non-creator agent is refused RBAC_DENIED; a non-admin
// person and the claimless service account are refused; another organisation's
// rows are never matched), EDGES (no task_dependency_edges row left behind),
// FILTER (every filter only narrows; an empty filter is refused).
// ─────────────────────────────────────────────────────────────────────────────

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { findAgentId } from "../../tests/lib/agentIdOf";
import { insertTaskRow, seedOrgAgents } from "../../tests/lib/seedFleetAgents";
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

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];
type Status = "todo" | "in_progress" | "done";

async function mapping(t: T, slug: string, allowed: string[]) {
	await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: slug,
			clerkOrgId: testClerkOrgId(slug),
			allowedOrchestrators: allowed,
			scopes: ["view-own-tasks", "view-own-missions"],
			displayName: slug,
			isActive: true,
			createdAt: Date.now(),
		});
	});
}

async function fixture(): Promise<T> {
	const t = createT();
	await mapping(t, "org-b", ["bob", "bea", "pi-bulk"]);
	await mapping(t, "org-c", ["zed"]);
	await t.run(async (ctx) => {
		await ctx.db.insert("memberWriterRoles", {
			roles: ["org:admin", "org:editor"],
			updatedAt: Date.now(),
		});
	});
	await seedOrgAgents(t, [
		["org-b", "bob"],
		["org-b", "bea"],
		["org-b", "pi-bulk"],
		["org-c", "zed"],
	]);
	return t;
}

const service = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" } as Identity);
const person = (t: T, role: string, slug = "org-b") =>
	t.withIdentity({
		subject: `p-${role}-${slug}`,
		organizationId: slug,
		org_id: testClerkOrgId(slug),
		org_role: role,
	} as Identity);

/** An agent acting through the service account: the transport verified its ID. */
async function actor(t: T, slug: string, name: string) {
	const agentId = (await findAgentId(t, slug, name)) as Id<"agents">;
	return { verifiedActor: { agentId, orgSlug: slug } };
}
const agentIdOf = async (t: T, slug: string, name: string) =>
	(await findAgentId(t, slug, name)) as Id<"agents">;

async function seedRows(
	t: T,
	o: {
		n: number;
		org?: string;
		status?: Status;
		assignedTo?: string;
		createdBy?: string;
		title?: string;
	},
): Promise<Id<"tasks">[]> {
	const org = o.org ?? "org-b";
	return await t.run(async (ctx) => {
		const ids: Id<"tasks">[] = [];
		const now = Date.now();
		for (let i = 0; i < o.n; i++) {
			ids.push(
				await insertTaskRow(ctx, {
					title: `${o.title ?? "row"} ${i}`,
					assignedTo: o.assignedTo ?? "bob",
					createdBy: o.createdBy ?? "bob",
					priority: "low",
					status: o.status ?? "todo",
					orgId: org,
					clerkOrgId: testClerkOrgId(org),
					createdAt: now,
					updatedAt: now,
				}),
			);
		}
		return ids;
	});
}

const countRows = (t: T, org?: string) =>
	t.run(
		async (ctx) =>
			(await ctx.db.query("tasks").collect()).filter(
				(r) => org === undefined || r.orgId === org,
			).length,
	);

async function refusalOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		const data = (e as { data?: unknown }).data;
		return typeof data === "string" ? data : JSON.stringify(data ?? String(e));
	}
	throw new Error("expected a refusal, got a success");
}

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("tasks.bulkDelete — drain past the cap", () => {
	test("DRAIN: >cap rows for one assignee, status narrow; remaining is reported at each step and the pile reaches zero", async () => {
		const t = await fixture();
		const assignee = await agentIdOf(t, "org-b", "pi-bulk");
		await seedRows(t, { n: 1100, assignedTo: "pi-bulk", status: "todo" });
		await seedRows(t, { n: 5, assignedTo: "pi-bulk", status: "in_progress" });
		const admin = person(t, "org:admin");
		const call = () =>
			admin.mutation(api.tasks.bulkDelete, {
				filter: { assignedToAgentId: assignee, status: "todo" },
				dryRun: false,
			});

		const first = await call();
		expect(first.count).toBe(500);
		expect(first.cappedAt).toBe(500);
		expect(first.remaining).toBe(true);
		expect(await countRows(t)).toBe(1105 - 500);

		const second = await call();
		expect(second.count).toBe(500);
		expect(second.remaining).toBe(true);

		const third = await call();
		expect(third.count).toBe(100);
		expect(third.remaining).toBeUndefined();
		expect(third.cappedAt).toBeUndefined();

		const fourth = await call();
		expect(fourth.count).toBe(0);
		// only the in_progress rows (outside the status narrow) are left
		expect(await countRows(t)).toBe(5);
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		expect(await countRows(t)).toBe(5);
	});

	test("DRAIN: one live call drains the whole pile through the self-scheduled continuation; a re-call finds nothing left", async () => {
		const t = await fixture();
		await seedRows(t, { n: 1100, status: "done" });
		const admin = person(t, "org:admin");
		const res = await admin.mutation(api.tasks.bulkDelete, {
			filter: { status: "done" },
			dryRun: false,
		});
		expect(res.remaining).toBe(true);
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		expect(await countRows(t)).toBe(0);
		const again = await admin.mutation(api.tasks.bulkDelete, {
			filter: { status: "done" },
		});
		expect(again.count).toBe(0);
		expect(again.remaining).toBeUndefined();
	});

	test("DRAIN: an agent's continuation deletes only what that agent created, and reaches zero", async () => {
		const t = await fixture();
		const bob = await agentIdOf(t, "org-b", "bob");
		await seedRows(t, {
			n: 520,
			createdBy: "bob",
			assignedTo: "bob",
			status: "done",
		});
		// Foreign rows: same assignee and status (so the filter matches them),
		// created by another agent, seeded after the cap. Only the creator
		// narrowing keeps them out of the continuation's scan.
		await seedRows(t, {
			n: 7,
			createdBy: "alice",
			assignedTo: "bob",
			status: "done",
			title: "foreign",
		});
		const res = await service(t).mutation(api.tasks.bulkDelete, {
			filter: { assignedToAgentId: bob, status: "done" },
			dryRun: false,
			...(await actor(t, "org-b", "bob")),
		});
		expect(res.remaining).toBe(true);
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		// bob's own rows reached zero; alice's seven survive.
		expect(await countRows(t)).toBe(7);
		const left = await t.run(async (ctx) =>
			(await ctx.db.query("tasks").collect()).map((r) => r.createdBy),
		);
		expect(new Set(left)).toEqual(new Set(["alice"]));
	});
});

describe("tasks.bulkDelete — dryRun and the filter", () => {
	test("DRYRUN: the default writes nothing and reports the count; an explicit dryRun=true likewise", async () => {
		const t = await fixture();
		await seedRows(t, { n: 7 });
		const admin = person(t, "org:admin");
		const implicit = await admin.mutation(api.tasks.bulkDelete, {
			filter: { status: "todo" },
		});
		expect(implicit.count).toBe(7);
		expect(implicit.sampleIds).toHaveLength(7);
		expect(implicit.executedAt).toBeUndefined();
		const explicit = await admin.mutation(api.tasks.bulkDelete, {
			filter: { status: "todo" },
			dryRun: true,
		});
		expect(explicit.count).toBe(7);
		expect(await countRows(t)).toBe(7);
	});

	test("DRYRUN: over the cap it labels the count (cappedAt + remaining) and still writes nothing", async () => {
		const t = await fixture();
		await seedRows(t, { n: 501 });
		const res = await person(t, "org:admin").mutation(api.tasks.bulkDelete, {
			filter: { status: "todo" },
		});
		expect(res.count).toBe(500);
		expect(res.cappedAt).toBe(500);
		expect(res.remaining).toBe(true);
		expect(await countRows(t)).toBe(501);
	});

	test("FILTER: an empty filter is refused (BULK_FILTER_TOO_BROAD) and deletes nothing", async () => {
		const t = await fixture();
		await seedRows(t, { n: 2 });
		const text = await refusalOf(
			person(t, "org:admin").mutation(api.tasks.bulkDelete, {
				filter: {},
				dryRun: false,
			}),
		);
		expect(text).toMatch(/BULK_FILTER_TOO_BROAD/);
		expect(await countRows(t)).toBe(2);
	});

	test("FILTER: status, assignee and autoGeneratedOnly only narrow — each leaves the rest", async () => {
		const t = await fixture();
		const bea = await agentIdOf(t, "org-b", "bea");
		const bob = await agentIdOf(t, "org-b", "bob");
		await seedRows(t, { n: 3, assignedTo: "bob", status: "todo" });
		await seedRows(t, { n: 2, assignedTo: "bea", status: "todo" });
		await seedRows(t, { n: 4, assignedTo: "bob", status: "done" });
		await seedRows(t, {
			n: 6,
			assignedTo: "bob",
			status: "todo",
			title: "/check-messages",
			createdBy: "cron-x",
		});
		const admin = person(t, "org:admin");
		const del = (filter: {
			assignedToAgentId?: Id<"agents">;
			status?: "todo" | "done";
			autoGeneratedOnly?: boolean;
		}) => admin.mutation(api.tasks.bulkDelete, { filter, dryRun: false });
		expect((await del({ assignedToAgentId: bea, status: "done" })).count).toBe(
			0,
		);
		expect((await del({ assignedToAgentId: bea })).count).toBe(2);
		// a done row is in scope of a delete (a purge removes finished rows too)
		expect((await del({ assignedToAgentId: bob, status: "done" })).count).toBe(
			4,
		);
		expect((await del({ autoGeneratedOnly: true })).count).toBe(6);
		expect(await countRows(t)).toBe(3);
	});
});

describe("tasks.bulkDelete — who may delete", () => {
	test("RBAC: an agent that is not the creator is refused RBAC_DENIED (assignee is not enough), preview and live, no row deleted", async () => {
		const t = await fixture();
		// created by bea, assigned to bob: bob may COMPLETE it, may not DELETE it
		await seedRows(t, { n: 3, createdBy: "bea", assignedTo: "bob" });
		const bob = await actor(t, "org-b", "bob");
		for (const dryRun of [true, false]) {
			const text = await refusalOf(
				service(t).mutation(api.tasks.bulkDelete, {
					filter: { status: "todo" },
					dryRun,
					...bob,
				}),
			);
			expect(text).toMatch(/RBAC_DENIED/);
			expect(text).toMatch(/bulk-delete-not-creator/);
			expect(text).toMatch(/tasks:bulkDelete/);
		}
		expect(await countRows(t)).toBe(3);
	});

	test("RBAC: the creator agent deletes its own rows", async () => {
		const t = await fixture();
		await seedRows(t, { n: 3, createdBy: "bob", assignedTo: "bea" });
		const res = await service(t).mutation(api.tasks.bulkDelete, {
			filter: { status: "todo" },
			dryRun: false,
			...(await actor(t, "org-b", "bob")),
		});
		expect(res.count).toBe(3);
		expect(await countRows(t)).toBe(0);
	});

	test("RBAC: an organisation admin (a signed-in person) deletes any row of its own organisation", async () => {
		const t = await fixture();
		await seedRows(t, { n: 3, createdBy: "bea", assignedTo: "bob" });
		const res = await person(t, "org:admin").mutation(api.tasks.bulkDelete, {
			filter: { status: "todo" },
			dryRun: false,
		});
		expect(res.count).toBe(3);
		expect(await countRows(t)).toBe(0);
	});

	test("RBAC: an ordinary member (not an admin) is refused and nothing is deleted", async () => {
		const t = await fixture();
		await seedRows(t, { n: 2 });
		const text = await refusalOf(
			person(t, "org:member").mutation(api.tasks.bulkDelete, {
				filter: { status: "todo" },
				dryRun: false,
			}),
		);
		expect(text).toMatch(/RBAC_DENIED|DENIED|REFUSED|admin/i);
		expect(await countRows(t)).toBe(2);
	});

	test("RBAC: the claimless service account is refused, preview and live, and nothing is deleted", async () => {
		const t = await fixture();
		await seedRows(t, { n: 2 });
		for (const dryRun of [true, false]) {
			const text = await refusalOf(
				service(t).mutation(api.tasks.bulkDelete, {
					filter: { status: "todo" },
					dryRun,
				}),
			);
			expect(text).toMatch(/RBAC_DENIED|REFUSED|DENIED/i);
		}
		expect(await countRows(t)).toBe(2);
	});

	test("RBAC: a caller with no identity is refused and nothing is deleted", async () => {
		const t = await fixture();
		await seedRows(t, { n: 2 });
		await expect(
			t.mutation(api.tasks.bulkDelete, {
				filter: { status: "todo" },
				dryRun: false,
			}),
		).rejects.toThrow();
		expect(await countRows(t)).toBe(2);
	});

	test("RBAC: an admin or an agent of org-c matches and deletes NOTHING of org-b (preview and live); org-b's rows stay", async () => {
		const t = await fixture();
		await seedRows(t, { n: 4, org: "org-b" });
		await seedRows(t, {
			n: 2,
			org: "org-c",
			createdBy: "zed",
			assignedTo: "zed",
		});
		const adminC = person(t, "org:admin", "org-c");
		const dry = await adminC.mutation(api.tasks.bulkDelete, {
			filter: { status: "todo" },
		});
		expect(dry.count).toBe(2);
		const live = await adminC.mutation(api.tasks.bulkDelete, {
			filter: { status: "todo" },
			dryRun: false,
		});
		expect(live.count).toBe(2);
		expect(await countRows(t, "org-b")).toBe(4);
		expect(await countRows(t, "org-c")).toBe(0);

		const zed = await actor(t, "org-c", "zed");
		const bobId = await agentIdOf(t, "org-b", "bob");
		// naming another organisation's agent as the assignee is refused by the package
		const text = await refusalOf(
			service(t).mutation(api.tasks.bulkDelete, {
				filter: { assignedToAgentId: bobId },
				dryRun: false,
				...zed,
			}),
		);
		expect(text).toMatch(/RBAC_DENIED|DENIED|REFUSED|ORG/i);
		expect(await countRows(t, "org-b")).toBe(4);
	});
});

describe("tasks.bulkDelete — leaves no dangling edge", () => {
	test("EDGES: a deleted task keeps no task_dependency_edges row as a child; the survivors' edges are untouched", async () => {
		const t = await fixture();
		const [parent] = await seedRows(t, {
			n: 1,
			title: "parent",
			status: "in_progress",
		});
		const children = await seedRows(t, { n: 3, title: "child" });
		const survivor = (
			await seedRows(t, { n: 1, title: "survivor", status: "in_progress" })
		)[0];
		await t.run(async (ctx) => {
			for (const childId of [...children, survivor]) {
				await ctx.db.patch(childId, { dependsOn: [parent] });
				await ctx.db.insert("task_dependency_edges", {
					parentId: parent,
					childId,
				});
			}
		});
		const res = await person(t, "org:admin").mutation(api.tasks.bulkDelete, {
			filter: { status: "todo" },
			dryRun: false,
		});
		expect(res.count).toBe(3);
		const edges = await t.run((ctx) =>
			ctx.db.query("task_dependency_edges").collect(),
		);
		expect(edges.filter((e) => children.includes(e.childId))).toEqual([]);
		// the survivor still lists the parent, and its edge is still there
		expect(edges).toHaveLength(1);
		expect(edges[0]).toMatchObject({ parentId: parent, childId: survivor });
	});
});
