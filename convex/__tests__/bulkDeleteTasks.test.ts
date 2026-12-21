/// <reference types="vite/client" />
//
// bulkDeleteTasks.test.ts — RED-first (task k17cbmyp997394s7e7tsjpqh0d8cgfya)
// ─────────────────────────────────────────────────────────────────────────────
//
// VantagePeers could close tasks in bulk (tasks:bulkComplete) but not DELETE
// them in bulk: a pile of test/cron rows could only be purged one task at a
// time. `tasks:bulkDelete` is the same contract as bulkComplete (reductive
// filter, per-call cap of 500, drain that reports `remaining`, dryRun default
// true) with a hard delete in place of the close.
//
// Poles: DRAIN (cap, remaining at each step, zero at the end), DRYRUN (writes
// nothing), RBAC (a non-creator is refused RBAC_DENIED; another organisation's
// rows are never matched), EDGES (no task_dependency_edges row left behind),
// FILTER (every filter only narrows; an empty filter is refused).
// ─────────────────────────────────────────────────────────────────────────────

import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";
import {
	actingWith,
	insertTaskRow,
	mintAgentSecret,
} from "../../tests/lib/seedFleetAgents";
import { seedAgents } from "../../tests/lib/agentIdOf";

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

const SERVICE_ACCOUNT_USER_ID = "test-service-account-user-id";
const MEMBER_A = "ordinary-member-of-org-a";
const MEMBER_B = "ordinary-member-of-org-b";

const asMaster = (t: T) =>
	t.withIdentity({ subject: SERVICE_ACCOUNT_USER_ID } as Identity);

const secrets = new Map<string, string>();
/** An ordinary member of `org` acting as the roster agent `label` (its credential). */
const asAgent = (t: T, subject: string, org: string, label: string) =>
	actingWith(
		t.withIdentity({
			subject,
			organizationId: org,
			org_id: testClerkOrgId(org),
			organizationSlug: org,
		} as Identity),
		secrets.get(`${org}\0${label}`) ?? "",
	);

async function seedOrg(t: T, slug: string, roster: string[]) {
	await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: slug,
			clerkOrgId: testClerkOrgId(slug),
			allowedOrchestrators: roster,
			scopes: ["view-own-tasks", "view-own-missions"],
			displayName: slug,
			isActive: true,
			createdAt: Date.now(),
		});
	});
	await seedAgents(t, roster.map((label) => [slug, label] as [string, string]));
	for (const label of roster) {
		secrets.set(`${slug}\0${label}`, await mintAgentSecret(t, slug, label));
	}
}

interface Seed {
	n: number;
	orgId: string;
	status?: "todo" | "in_progress" | "done";
	assignedTo?: string;
	createdBy?: string;
	title?: string;
}

async function seedRows(t: T, s: Seed): Promise<Id<"tasks">[]> {
	return await t.run(async (ctx) => {
		const ids: Id<"tasks">[] = [];
		const now = Date.now();
		for (let i = 0; i < s.n; i++) {
			ids.push(
				await insertTaskRow(ctx, {
					title: `${s.title ?? "row"} ${i}`,
					assignedTo: s.assignedTo ?? "sigma",
					createdBy: s.createdBy ?? "sigma",
					priority: "low",
					status: s.status ?? "todo",
					orgId: s.orgId,
					clerkOrgId: testClerkOrgId(s.orgId),
					createdAt: now,
					updatedAt: now,
				}),
			);
		}
		return ids;
	});
}

const countRows = (t: T, orgId?: string) =>
	t.run(
		async (ctx) =>
			(await ctx.db.query("tasks").collect()).filter(
				(r) => orgId === undefined || r.orgId === orgId,
			).length,
	);

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("tasks.bulkDelete — drain past the cap", () => {
	test("DRAIN: >cap rows for one assignee, status narrow; remaining is reported at each step and the pile reaches zero", async () => {
		const t = createT();
		await seedOrg(t, "org-a", ["sigma", "pi-bulk"]);
		await seedRows(t, { n: 1100, orgId: "org-a", assignedTo: "pi-bulk", status: "todo" });
		await seedRows(t, { n: 5, orgId: "org-a", assignedTo: "pi-bulk", status: "in_progress" });
		const call = () =>
			asMaster(t).mutation(api.tasks.bulkDelete, {
				filter: { assignedTo: "pi-bulk", status: "todo" },
				dryRun: false,
				callerOrchestrator: "system",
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

	test("DRAIN: one live call drains the whole pile through the self-scheduled continuation and the run row says so", async () => {
		const t = createT();
		await seedOrg(t, "org-a", ["sigma"]);
		await seedRows(t, { n: 1100, orgId: "org-a", status: "done" });
		const res = await asMaster(t).mutation(api.tasks.bulkDelete, {
			filter: { status: "done" },
			dryRun: false,
			callerOrchestrator: "system",
		});
		expect(res.remaining).toBe(true);
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		expect(await countRows(t)).toBe(0);
		const run = await asMaster(t).query(api.tasks.getBulkCompleteRun, {
			bulkRunId: res.bulkRunId,
		});
		expect(run).toMatchObject({ status: "complete", closed: 1100, remaining: false });
	});
});

describe("tasks.bulkDelete — dryRun and the filter", () => {
	test("DRYRUN: the default writes nothing and reports the count; an explicit dryRun=true likewise", async () => {
		const t = createT();
		await seedOrg(t, "org-a", ["sigma"]);
		await seedRows(t, { n: 7, orgId: "org-a" });
		const implicit = await asMaster(t).mutation(api.tasks.bulkDelete, {
			filter: { status: "todo" },
			callerOrchestrator: "system",
		});
		expect(implicit.count).toBe(7);
		expect(implicit.sampleIds).toHaveLength(7);
		expect(implicit.executedAt).toBeUndefined();
		const explicit = await asMaster(t).mutation(api.tasks.bulkDelete, {
			filter: { status: "todo" },
			dryRun: true,
			callerOrchestrator: "system",
		});
		expect(explicit.count).toBe(7);
		expect(await countRows(t)).toBe(7);
	});

	test("DRYRUN: over the cap it labels the count (cappedAt + remaining) and still writes nothing", async () => {
		const t = createT();
		await seedOrg(t, "org-a", ["sigma"]);
		await seedRows(t, { n: 501, orgId: "org-a" });
		const res = await asMaster(t).mutation(api.tasks.bulkDelete, {
			filter: { status: "todo" },
			callerOrchestrator: "system",
		});
		expect(res.count).toBe(500);
		expect(res.cappedAt).toBe(500);
		expect(res.remaining).toBe(true);
		expect(await countRows(t)).toBe(501);
	});

	test("FILTER: an empty filter is refused (BULK_FILTER_TOO_BROAD) and a live run needs callerOrchestrator (BULK_CALLER_REQUIRED)", async () => {
		const t = createT();
		await seedOrg(t, "org-a", ["sigma"]);
		await seedRows(t, { n: 2, orgId: "org-a" });
		await expect(
			asMaster(t).mutation(api.tasks.bulkDelete, {
				filter: {},
				callerOrchestrator: "system",
			}),
		).rejects.toThrow(/BULK_FILTER_TOO_BROAD/);
		await expect(
			asMaster(t).mutation(api.tasks.bulkDelete, {
				filter: { status: "todo" },
				dryRun: false,
			}),
		).rejects.toThrow(/BULK_CALLER_REQUIRED/);
		expect(await countRows(t)).toBe(2);
	});

	test("FILTER: status, assignedTo and autoGeneratedOnly only narrow — each leaves the rest", async () => {
		const t = createT();
		await seedOrg(t, "org-a", ["sigma", "tau"]);
		await seedRows(t, { n: 3, orgId: "org-a", assignedTo: "sigma", status: "todo" });
		await seedRows(t, { n: 2, orgId: "org-a", assignedTo: "tau", status: "todo" });
		await seedRows(t, { n: 4, orgId: "org-a", assignedTo: "sigma", status: "done" });
		await seedRows(t, { n: 6, orgId: "org-a", assignedTo: "sigma", status: "todo", title: "/check-messages" });
		const del = (filter: {
			assignedTo?: string;
			status?: "todo" | "done";
			autoGeneratedOnly?: boolean;
		}) =>
			asMaster(t).mutation(api.tasks.bulkDelete, {
				filter,
				dryRun: false,
				callerOrchestrator: "system",
			});
		expect((await del({ assignedTo: "tau", status: "done" })).count).toBe(0);
		expect((await del({ assignedTo: "tau" })).count).toBe(2);
		// a done row is in scope of a delete (a purge removes finished rows too)
		expect((await del({ assignedTo: "sigma", status: "done" })).count).toBe(4);
		expect(await countRows(t)).toBe(9);
	});
});

describe("tasks.bulkDelete — who may delete", () => {
	test("RBAC: a member who is not the creator is refused RBAC_DENIED (assignee is not enough), preview and live, no row deleted", async () => {
		const t = createT();
		await seedOrg(t, "org-a", ["sigma", "tau"]);
		// created by tau, assigned to sigma: sigma may COMPLETE it, may not DELETE it
		await seedRows(t, { n: 3, orgId: "org-a", createdBy: "tau", assignedTo: "sigma" });
		const sigma = asAgent(t, MEMBER_A, "org-a", "sigma");
		await expect(
			sigma.mutation(api.tasks.bulkDelete, {
				filter: { assignedTo: "sigma" },
				callerOrchestrator: "sigma",
			}),
		).rejects.toThrow(/RBAC_DENIED/);
		await expect(
			sigma.mutation(api.tasks.bulkDelete, {
				filter: { assignedTo: "sigma" },
				dryRun: false,
				callerOrchestrator: "sigma",
			}),
		).rejects.toThrow(/RBAC_DENIED/);
		expect(await countRows(t)).toBe(3);
	});

	test('RBAC: the creator deletes its own rows; a typed "system" from an ordinary member is refused', async () => {
		const t = createT();
		await seedOrg(t, "org-a", ["sigma", "tau"]);
		await seedRows(t, { n: 3, orgId: "org-a", createdBy: "sigma", assignedTo: "tau" });
		await expect(
			asAgent(t, MEMBER_A, "org-a", "tau").mutation(api.tasks.bulkDelete, {
				filter: { status: "todo" },
				dryRun: false,
				callerOrchestrator: "system",
			}),
			// refused upstream by the caller gate (a typed "system" is outside the
			// org's roster); either refusal code leaves every row in place
		).rejects.toThrow(/RBAC_DENIED|CALLER_IDENTITY_MISMATCH/);
		expect(await countRows(t)).toBe(3);
		const res = await asAgent(t, MEMBER_A, "org-a", "sigma").mutation(
			api.tasks.bulkDelete,
			{ filter: { status: "todo" }, dryRun: false, callerOrchestrator: "sigma" },
		);
		expect(res.count).toBe(3);
		expect(await countRows(t)).toBe(0);
	});

	test("RBAC: a member of org-b matches and deletes NOTHING of org-a (preview and live); org-a's rows stay", async () => {
		const t = createT();
		await seedOrg(t, "org-a", ["sigma"]);
		await seedOrg(t, "org-b", ["sigma"]);
		await seedRows(t, { n: 4, orgId: "org-a" });
		await seedRows(t, { n: 2, orgId: "org-b" });
		const b = asAgent(t, MEMBER_B, "org-b", "sigma");
		const dry = await b.mutation(api.tasks.bulkDelete, {
			filter: { status: "todo" },
			callerOrchestrator: "sigma",
		});
		expect(dry.count).toBe(2);
		const live = await b.mutation(api.tasks.bulkDelete, {
			filter: { status: "todo" },
			dryRun: false,
			callerOrchestrator: "sigma",
		});
		expect(live.count).toBe(2);
		expect(await countRows(t, "org-a")).toBe(4);
		expect(await countRows(t, "org-b")).toBe(0);
	});

	test("RBAC: the fleet service account with a verifiedOrg deletes that organisation's rows only", async () => {
		const t = createT();
		await seedOrg(t, "org-a", ["sigma"]);
		await seedOrg(t, "org-b", ["sigma"]);
		await seedRows(t, { n: 3, orgId: "org-a" });
		await seedRows(t, { n: 3, orgId: "org-b" });
		const res = await asMaster(t).mutation(api.tasks.bulkDelete, {
			filter: { status: "todo" },
			dryRun: false,
			callerOrchestrator: "system",
			verifiedOrg: { orgSlug: "org-a" },
		});
		expect(res.count).toBe(3);
		expect(await countRows(t, "org-a")).toBe(0);
		expect(await countRows(t, "org-b")).toBe(3);
	});

	test("RBAC: a caller with no identity is refused and nothing is deleted", async () => {
		const t = createT();
		await seedOrg(t, "org-a", ["sigma"]);
		await seedRows(t, { n: 2, orgId: "org-a" });
		await expect(
			t.mutation(api.tasks.bulkDelete, {
				filter: { status: "todo" },
				dryRun: false,
				callerOrchestrator: "sigma",
			}),
		).rejects.toThrow();
		expect(await countRows(t)).toBe(2);
	});
});

describe("tasks.bulkDelete — leaves no dangling edge", () => {
	test("EDGES: a deleted task keeps no task_dependency_edges row as a child; the survivors' edges are untouched", async () => {
		const t = createT();
		await seedOrg(t, "org-a", ["sigma"]);
		const [parent] = await seedRows(t, { n: 1, orgId: "org-a", title: "parent", status: "in_progress" });
		const children = await seedRows(t, { n: 3, orgId: "org-a", title: "child" });
		const survivor = (
			await seedRows(t, { n: 1, orgId: "org-a", title: "survivor", status: "in_progress" })
		)[0];
		await t.run(async (ctx) => {
			for (const childId of [...children, survivor]) {
				await ctx.db.patch(childId, { dependsOn: [parent] });
				await ctx.db.insert("task_dependency_edges", { parentId: parent, childId });
			}
		});
		const res = await asMaster(t).mutation(api.tasks.bulkDelete, {
			filter: { status: "todo" },
			dryRun: false,
			callerOrchestrator: "system",
		});
		expect(res.count).toBe(3);
		const edges = await t.run((ctx) => ctx.db.query("task_dependency_edges").collect());
		expect(edges.filter((e) => children.includes(e.childId))).toEqual([]);
		// the survivor still lists the parent, and its edge is still there
		expect(edges).toHaveLength(1);
		expect(edges[0]).toMatchObject({ parentId: parent, childId: survivor });
	});
});
