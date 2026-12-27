/// <reference types="vite/client" />
/**
 * convex/__tests__/cancelledStatus.test.ts
 *
 * Mission vp-fix-cancelled-status-v1, task T1 — RED→GREEN TDD for the
 * terminal `cancelled` status on both `tasks` and `missions`.
 *
 * Coverage:
 *   Tasks
 *     T1  creator can cancel a task with a reason → status="cancelled",
 *         cancelledBy + cancelReason stored
 *     T2  the assignee, by agent ID, can cancel with a reason; an agent that is
 *         neither creator nor assignee is REFUSED (RBAC_DENIED)
 *     T3  empty/whitespace reason REFUSED (CANCEL_REASON_REQUIRED)
 *     T4  a cancelled task is excluded from list status="open"/"active",
 *         included with status="all"
 *     A*  the assignee rule under SCOPED agents of a client organisation, never
 *         the fleet bypass (task k17b9qxfpr10ne6v84k03qwab18mwhfv)
 *     D*  the listed task coordinator: by agent ID, own organisation, open tasks
 *         (task k17aqj7r1y9vy9tgbgrga422qh8mwt6s)
 *   Missions
 *     T5  creator can cancel a mission with a reason → status="cancelled",
 *         cancelledBy + cancelReason stored
 *     T6  non-creator is REFUSED (RBAC_DENIED)
 *     T7  empty/whitespace reason REFUSED (CANCEL_REASON_REQUIRED)
 *     T8  a cancelled mission is excluded from list status="open"/"active",
 *         included with status="all"
 */

import { ConvexError } from "convex/values";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { describe, expect, test } from "vitest";
import { api, internal } from "../_generated/api";
import schema from "../schema";
import type { Id } from "../_generated/dataModel";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import {
	actingWith,
	insertTaskRow,
	seedFleetAgents,
	seedOrgAgents,
} from "../../tests/lib/seedFleetAgents";

const FILE_LABELS = ["eta", "sigma"];
import { seedOperatorOrg } from "../../tests/lib/seedRosterAgents";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

function createT(): ReturnType<typeof convexTest> {
	return convexTest(schema, modules).withIdentity({
		subject: "test-service-account-user-id",
	}) as unknown as ReturnType<typeof convexTest>;
}

function getConvexErrorMessage(error: unknown): string {
	expect(error).toBeInstanceOf(ConvexError);
	return (error as ConvexError<string>).message;
}

// ─────────────────────────────────────────────────────────────────────────────
// Tasks
// ─────────────────────────────────────────────────────────────────────────────

describe("tasks.update — cancelled status", () => {
	test("T1: creator can cancel with a reason — status/cancelledBy/cancelReason stored", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const taskId = await t.mutation(api.tasks.create, { project: "test-project",
			title: "Erroneous task",
			assignedTo: "eta",
			priority: "medium",
			status: "todo",
			createdBy: "sigma",
		});

		await t.mutation(api.tasks.update, {
			taskId,
			callerOrchestrator: "sigma",
			status: "cancelled" as any,
			cancelReason: "duplicate of task X, superseded",
		});

		const task = await t.run(async (ctx) => await ctx.db.get(taskId));
		expect(task?.status).toBe("cancelled");
		expect(task?.cancelledBy).toBe("sigma");
		expect(task?.cancelReason).toBe("duplicate of task X, superseded");
	});

	test("T2: the assignee can cancel with a reason; a third agent is REFUSED", async () => {
		const t = createT();
		await seedFleetAgents(t, [...FILE_LABELS, "pi"]);
		const taskId = await t.mutation(api.tasks.create, { project: "test-project",
			title: "Task owned by sigma",
			assignedTo: "eta",
			priority: "medium",
			status: "todo",
			createdBy: "sigma",
		});
		const cancelAs = (caller: string) =>
			t.mutation(api.tasks.update, {
				taskId,
				callerOrchestrator: caller,
				status: "cancelled" as any,
				cancelReason: "not needed anymore",
			});

		try {
			await cancelAs("pi"); // neither creator nor assignee
			expect.fail("expected RBAC_DENIED");
		} catch (error) {
			expect(getConvexErrorMessage(error)).toContain("RBAC_DENIED");
		}
		expect((await t.run(async (ctx) => await ctx.db.get(taskId)))?.status).toBe("todo");

		await cancelAs("eta"); // the assignee
		const task = await t.run(async (ctx) => await ctx.db.get(taskId));
		expect(task?.status).toBe("cancelled");
		expect(task?.cancelledBy).toBe("eta");
	});

	test("T3: empty/whitespace reason is REFUSED", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const taskId = await t.mutation(api.tasks.create, { project: "test-project",
			title: "Task",
			assignedTo: "eta",
			priority: "medium",
			status: "todo",
			createdBy: "sigma",
		});

		try {
			await t.mutation(api.tasks.update, {
				taskId,
				callerOrchestrator: "sigma",
				status: "cancelled" as any,
				cancelReason: "   ",
			});
			expect.fail("expected CANCEL_REASON_REQUIRED");
		} catch (error) {
			expect(getConvexErrorMessage(error)).toContain("CANCEL_REASON_REQUIRED");
		}

		const task = await t.run(async (ctx) => await ctx.db.get(taskId));
		expect(task?.status).toBe("todo");
	});

	test("T4: cancelled task excluded from status=open/active, included in status=all", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const taskId = await t.mutation(api.tasks.create, { project: "test-project",
			title: "To be cancelled",
			assignedTo: "eta",
			priority: "medium",
			status: "todo",
			createdBy: "sigma",
		});
		await t.mutation(api.tasks.update, {
			taskId,
			callerOrchestrator: "sigma",
			status: "cancelled" as any,
			cancelReason: "no longer relevant",
		});

		const tAuth = t;
		const openList = await tAuth.query(api.tasks.list, {
			status: "open",
			assignedTo: "eta",
		} as any);
		const activeList = await tAuth.query(api.tasks.list, {
			status: "active",
			assignedTo: "eta",
		} as any);
		const allList = await tAuth.query(api.tasks.list, {
			status: "all",
			assignedTo: "eta",
		} as any);

		const openIds = (openList as any[]).map((r) => r._id);
		const activeIds = (activeList as any[]).map((r) => r._id);
		const allIds = (allList as any[]).map((r) => r._id);

		expect(openIds).not.toContain(taskId);
		expect(activeIds).not.toContain(taskId);
		expect(allIds).toContain(taskId);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// Tasks — the assignee cancels, judged by agent ID
// Every caller here is a SCOPED agent of a client organisation carrying its own
// verified ID, never the fleet system word.
// ─────────────────────────────────────────────────────────────────────────────

const ORG = "org-b";
const OTHER_ORG = "org-c";

async function assigneeWorld() {
	const t = convexTest(schema, modules);
	await t.run(async (ctx) => {
		for (const [slug, names] of [
			[ORG, ["bob", "bea", "cy"]],
			[OTHER_ORG, ["bob"]],
		] as const) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [...names],
				scopes: ["view-own-tasks", "view-own-missions"],
				displayName: slug,
				isActive: true,
				createdAt: 1,
			});
		}
	});
	const secrets = await seedOrgAgents(t, [
		[ORG, "bob"],
		[ORG, "bea"],
		[ORG, "cy"],
		[OTHER_ORG, "bob"],
	]);
	const ids = await t.run(async (ctx) =>
		Object.fromEntries(
			(await ctx.db.query("agents").collect()).map((a) => [`${a.orgSlug}/${a.name}`, a._id as string]),
		),
	);
	const agentOf = (org: string) =>
		actingWith(
			t.withIdentity({
				subject: `member-of-${org}`,
				organizationId: org,
				org_id: testClerkOrgId(org),
				org_role: "org:editor",
			} as never),
			(name) => secrets.get(`${org}/${name}`),
		);
	return { t, ids, agent: agentOf(ORG), foreigner: agentOf(OTHER_ORG) };
}
type World = Awaited<ReturnType<typeof assigneeWorld>>;

// Created by bea, assigned to bob, unless the case says otherwise.
const seedTask = (w: World, extra: Record<string, unknown> = {}) =>
	w.t.run((ctx) =>
		insertTaskRow(ctx, {
			title: "a dead row",
			createdBy: "bea",
			assignedTo: "bob",
			priority: "medium",
			status: "todo",
			project: "vantage-peers",
			createdAt: 1,
			updatedAt: 1,
			orgId: ORG,
			clerkOrgId: testClerkOrgId(ORG),
			...extra,
		}),
	);
const readTask = (w: World, id: Id<"tasks">) => w.t.run((ctx) => ctx.db.get(id));
const cancelAs = (
	who: World["agent"],
	taskId: Id<"tasks">,
	caller: string | undefined,
	extra: Record<string, unknown> = {},
) =>
	who.mutation(api.tasks.update, {
		taskId,
		...(caller !== undefined ? { callerOrchestrator: caller } : {}),
		status: "cancelled",
		cancelReason: "its creator stopped months ago",
		...extra,
	});
async function refusalOf(call: Promise<unknown>): Promise<string> {
	try {
		await call;
	} catch (error) {
		return getConvexErrorMessage(error);
	}
	throw new Error("expected a refusal, got a success");
}
async function expectUntouched(w: World, id: Id<"tasks">, call: () => Promise<unknown>) {
	const before = await readTask(w, id);
	const text = await refusalOf(call());
	expect(await readTask(w, id)).toEqual(before);
	return text;
}

describe("tasks.update — the assignee cancels its own task (by agent ID)", () => {
	test.each(["todo", "in_progress", "review", "blocked", "parked", "failed"])(
		"A1: from %s — served; cancelledBy, cancelledById and cancelReason record the assignee",
		async (status) => {
			const w = await assigneeWorld();
			const id = await seedTask(w, {
				status,
				...(status === "in_progress" ? { startedAt: 1, workSegments: [{ start: 1 }] } : {}),
			});
			await cancelAs(w.agent, id, "bob");
			const row = await readTask(w, id);
			expect(row?.status).toBe("cancelled");
			expect(row?.cancelledBy).toBe("bob");
			expect(row?.cancelledById).toBe(w.ids[`${ORG}/bob`]);
			expect(row?.cancelReason).toBe("its creator stopped months ago");
		},
	);

	test("A2: the creator still cancels", async () => {
		const w = await assigneeWorld();
		const id = await seedTask(w);
		await cancelAs(w.agent, id, "bea");
		expect((await readTask(w, id))?.cancelledById).toBe(w.ids[`${ORG}/bea`]);
	});

	test("A3: neither creator nor assignee -> RBAC_DENIED naming both roles", async () => {
		const w = await assigneeWorld();
		const id = await seedTask(w);
		const text = await expectUntouched(w, id, () => cancelAs(w.agent, id, "cy"));
		expect(text).toContain("RBAC_DENIED");
		expect(text).toContain("creator or assignee");
	});

	test("A4: the PRIOR assignee of a review task may reclaim it, not cancel it -> RBAC_DENIED naming both", async () => {
		const w = await assigneeWorld();
		const id = await seedTask(w, { title: "[REVIEW] a pull request", isReviewTask: true, lastAssignedTo: "cy" });
		const text = await expectUntouched(w, id, () => cancelAs(w.agent, id, "cy"));
		expect(text).toContain("RBAC_DENIED");
		expect(text).toContain("bea (creator)");
		expect(text).toContain("bob (assignee)");
	});

	test("A5: the prior assignee cannot take the task and cancel it in ONE call", async () => {
		const w = await assigneeWorld();
		const id = await seedTask(w, { title: "[REVIEW] a pull request", isReviewTask: true, lastAssignedTo: "cy" });
		const text = await expectUntouched(w, id, () => cancelAs(w.agent, id, "cy", { assignedTo: "cy" }));
		expect(text).toContain("RBAC_DENIED");
		expect(text).toContain("bob (assignee)");
	});

	test("A6: a claimless call -> RBAC_DENIED", async () => {
		const w = await assigneeWorld();
		const id = await seedTask(w);
		const claimless = w.t.withIdentity({ subject: "test-service-account-user-id" }) as unknown as World["agent"];
		const text = await expectUntouched(w, id, () => cancelAs(claimless, id, undefined));
		expect(text).toContain("RBAC_DENIED");
	});

	test("A7: an assignee matched only by NAME (assignedToId unset) -> RBAC_DENIED", async () => {
		const w = await assigneeWorld();
		const id = await seedTask(w);
		await w.t.run((ctx) => ctx.db.patch(id, { assignedToId: undefined }));
		const text = await expectUntouched(w, id, () => cancelAs(w.agent, id, "bob"));
		expect(text).toContain("RBAC_DENIED");
	});

	test("A8: an agent of ANOTHER organisation carrying the assignee's name -> RBAC_DENIED", async () => {
		const w = await assigneeWorld();
		const id = await seedTask(w);
		const text = await expectUntouched(w, id, () => cancelAs(w.foreigner, id, "bob"));
		expect(text).toContain("RBAC_DENIED");
	});

	test.each([undefined, "", "   "])("A9: the assignee with reason %j -> CANCEL_REASON_REQUIRED", async (cancelReason) => {
		const w = await assigneeWorld();
		const id = await seedTask(w);
		const text = await expectUntouched(w, id, () => cancelAs(w.agent, id, "bob", { cancelReason }));
		expect(text).toContain("CANCEL_REASON_REQUIRED");
	});

	test("A10: the assignee on a done task -> CANNOT_CANCEL_DONE", async () => {
		const w = await assigneeWorld();
		const id = await seedTask(w, { status: "done", completedAt: 2 });
		const text = await expectUntouched(w, id, () => cancelAs(w.agent, id, "bob"));
		expect(text).toContain("CANNOT_CANCEL_DONE");
	});

	test("A11: the assignee still cannot DELETE the task -> RBAC_DENIED", async () => {
		const w = await assigneeWorld();
		const id = await seedTask(w);
		const text = await expectUntouched(w, id, () =>
			w.agent.mutation(api.tasks.deleteTask, { taskId: id, callerOrchestrator: "bob" }),
		);
		expect(text).toContain("RBAC_DENIED");
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// Tasks — the listed task coordinator (taskClosureConfig "taskCancelCoordinators")
// cy is neither creator (bea) nor assignee (bob) of the seeded tasks.
// ─────────────────────────────────────────────────────────────────────────────

const KEY = "taskCancelCoordinators";
const listKey = (w: World, value: string[]) =>
	w.t.run((ctx) =>
		ctx.db.insert("taskClosureConfig", { key: KEY, value, updatedAt: 0 }),
	);
async function coordinatorWorld(value?: (w: World) => string[]) {
	const w = await assigneeWorld();
	await listKey(w, value === undefined ? [w.ids[`${ORG}/cy`]] : value(w));
	return w;
}
// The service transport with no verifiedOrg: only the grant's own organisation
// compare stands between a proven agent and a foreign row.
const service = (w: World) =>
	w.t.withIdentity({
		subject: "test-service-account-user-id",
	}) as unknown as World["agent"];
const provenOnService = (w: World, taskId: Id<"tasks">) =>
	cancelAs(service(w), taskId, "cy", {
		verifiedActor: { agentId: w.ids[`${ORG}/cy`], orgSlug: ORG },
	});

describe("tasks.update — a listed task coordinator cancels (by agent ID, own organisation)", () => {
	test.each([
		"todo",
		"in_progress",
		"review",
		"blocked",
		"parked",
	])("D1: from %s — served; cancelledBy, cancelledById and cancelReason record the coordinator", async (status) => {
		const w = await coordinatorWorld();
		const id = await seedTask(w, {
			status,
			...(status === "in_progress"
				? { startedAt: 1, workSegments: [{ start: 1 }] }
				: {}),
		});
		await cancelAs(w.agent, id, "cy");
		const row = await readTask(w, id);
		expect(row?.status).toBe("cancelled");
		expect(row?.cancelledBy).toBe("cy");
		expect(row?.cancelledById).toBe(w.ids[`${ORG}/cy`]);
		expect(row?.cancelReason).toBe("its creator stopped months ago");
	});

	test("D1: served on the service transport with the agent proof alone", async () => {
		const w = await coordinatorWorld();
		const id = await seedTask(w);
		await provenOnService(w, id);
		expect((await readTask(w, id))?.status).toBe("cancelled");
	});

	test.each([
		[
			"a task of another organisation",
			{ orgId: OTHER_ORG, clerkOrgId: testClerkOrgId(OTHER_ORG) },
		],
		["clerkOrgId unset, its own slug in orgId", { clerkOrgId: undefined }],
		[
			"its own slug in orgId, clerkOrgId of another organisation",
			{ clerkOrgId: testClerkOrgId(OTHER_ORG) },
		],
	])("D2: %s -> RBAC_DENIED, row unchanged", async (_label, extra) => {
		const w = await coordinatorWorld();
		const id = await seedTask(w, extra);
		for (const call of [
			() => cancelAs(w.agent, id, "cy"),
			() => provenOnService(w, id),
		]) {
			expect(await expectUntouched(w, id, call)).toContain("RBAC_DENIED");
		}
	});

	test.each<[string, ((w: World) => string[]) | null]>([
		["key absent", null],
		["key empty", () => []],
		["key holds the caller's NAME", () => ["cy"]],
		["key lists another agent", (w) => [w.ids[`${OTHER_ORG}/bob`]]],
		["key holds the ID upper-cased", (w) => [w.ids[`${ORG}/cy`].toUpperCase()]],
	])("D3: %s -> RBAC_DENIED naming the coordinator role", async (_label, value) => {
		const w = await assigneeWorld();
		if (value !== null) await listKey(w, value(w));
		const id = await seedTask(w);
		const text = await expectUntouched(w, id, () =>
			cancelAs(w.agent, id, "cy"),
		);
		expect(text).toContain("RBAC_DENIED");
	});

	test("D3: the D1 master-scope call without verifiedActor, the listed agent only named -> RBAC_DENIED", async () => {
		const w = await coordinatorWorld();
		const id = await seedTask(w);
		const text = await expectUntouched(w, id, () =>
			cancelAs(service(w), id, "cy"),
		);
		expect(text).toContain("RBAC_DENIED");
	});

	test("D3: the listed agent's name typed with no agent proof -> RBAC_DENIED", async () => {
		const w = await coordinatorWorld();
		const id = await seedTask(w);
		const text = await expectUntouched(w, id, () =>
			cancelAs(service(w), id, "cy", { verifiedOrg: { orgSlug: ORG } }),
		);
		expect(text).toContain("RBAC_DENIED");
	});

	test("D3: a deactivated listed agent is refused at the identity check, and by the grant itself", async () => {
		const w = await coordinatorWorld();
		const id = await seedTask(w);
		const cy = w.ids[`${ORG}/cy`];
		await w.t.run((ctx) =>
			ctx.db.patch(cy as Id<"agents">, { isActive: false }),
		);
		const text = await expectUntouched(w, id, () =>
			cancelAs(w.agent, id, "cy"),
		);
		expect(text).toContain("VERIFIED_ACTOR_INACTIVE");
		const { cancelCoordinatorOrg } = await import("../lib/reviewRouting");
		expect(await w.t.run((ctx) => cancelCoordinatorOrg(ctx, cy))).toBeNull();
	});

	test.each([
		{ title: "rewritten" },
		{ assignedTo: "cy" },
		{ priority: "urgent" },
		{ completionNote: "closing it" },
	])("D4: cancel together with %j -> RBAC_DENIED", async (extra) => {
		const w = await coordinatorWorld();
		const id = await seedTask(w);
		const text = await expectUntouched(w, id, () =>
			cancelAs(w.agent, id, "cy", extra),
		);
		expect(text).toContain("RBAC_DENIED");
	});

	test.each([
		undefined,
		"",
		"   ",
	])("D4: reason %j -> CANCEL_REASON_REQUIRED", async (cancelReason) => {
		const w = await coordinatorWorld();
		const id = await seedTask(w);
		const text = await expectUntouched(w, id, () =>
			cancelAs(w.agent, id, "cy", { cancelReason }),
		);
		expect(text).toContain("CANCEL_REASON_REQUIRED");
	});

	test("D4: a done task stays done (CANNOT_CANCEL_DONE)", async () => {
		const w = await coordinatorWorld();
		const id = await seedTask(w, { status: "done", completedAt: 2 });
		const text = await expectUntouched(w, id, () =>
			cancelAs(w.agent, id, "cy"),
		);
		expect(text).toContain("CANNOT_CANCEL_DONE");
	});

	test.each([
		"cancelled",
		"failed",
	])("D4: an already %s task is not the coordinator's", async (status) => {
		const w = await coordinatorWorld();
		const id = await seedTask(w, {
			status,
			...(status === "cancelled"
				? { cancelReason: "the first reason", cancelledBy: "bea" }
				: {}),
		});
		const text = await expectUntouched(w, id, () =>
			cancelAs(w.agent, id, "cy"),
		);
		expect(text).toContain("RBAC_DENIED");
	});

	test.each([
		"todo",
		"in_progress",
		"review",
		"done",
		"parked",
	])("D4: the coordinator sets status %s -> refused", async (status) => {
		const w = await coordinatorWorld();
		const id = await seedTask(w, { status: "blocked" });
		const text = await expectUntouched(w, id, () =>
			w.agent.mutation(api.tasks.update, {
				taskId: id,
				callerOrchestrator: "cy",
				status: status as "todo",
			}),
		);
		expect(text).toContain("RBAC_DENIED");
	});

	test("D4: the coordinator still cannot delete or complete the task", async () => {
		const w = await coordinatorWorld();
		const id = await seedTask(w);
		for (const call of [
			() =>
				w.agent.mutation(api.tasks.deleteTask, {
					taskId: id,
					callerOrchestrator: "cy",
				}),
			() =>
				w.agent.mutation(api.tasks.complete, {
					taskId: id,
					callerOrchestrator: "cy",
					completionNote:
						"closed by the coordinator, commit abc1234 and 3/3 tests",
				}),
		]) {
			expect(await expectUntouched(w, id, call)).toContain("RBAC_DENIED");
		}
	});

	const seedChain = async (w: World, child: Record<string, unknown> = {}) => {
		const parent = await seedTask(w);
		return {
			parent,
			child: await seedTask(w, { dependsOn: [parent], ...child }),
		};
	};

	test("D5: unlink removes the parent from the dependent and cancels the parent only", async () => {
		const w = await coordinatorWorld();
		const { parent, child } = await seedChain(w);
		await cancelAs(w.agent, parent, "cy", { dependentsAction: "unlink" });
		expect((await readTask(w, parent))?.status).toBe("cancelled");
		expect((await readTask(w, child))?.status).toBe("todo");
		expect((await readTask(w, child))?.dependsOn).toEqual([]);
	});

	test("D5: cancel retires the dependent with the cascade reason; a foreign row is untouched", async () => {
		const w = await coordinatorWorld();
		const { parent, child } = await seedChain(w);
		const foreign = await seedTask(w, {
			orgId: OTHER_ORG,
			clerkOrgId: testClerkOrgId(OTHER_ORG),
			dependsOn: [parent],
		});
		const before = await readTask(w, foreign);
		await cancelAs(w.agent, parent, "cy", { dependentsAction: "cancel" });
		const row = await readTask(w, child);
		expect(row?.status).toBe("cancelled");
		expect(row?.cancelledById).toBe(w.ids[`${ORG}/cy`]);
		expect(row?.cancelReason).toBe(
			`Cascade: dependency ${parent} was cancelled (its creator stopped months ago)`,
		);
		expect(await readTask(w, foreign)).toEqual(before);
	});

	test("D5: no dependentsAction -> DEPENDENTS_REQUIRE_DECISION", async () => {
		const w = await coordinatorWorld();
		const { parent } = await seedChain(w);
		const text = await expectUntouched(w, parent, () =>
			cancelAs(w.agent, parent, "cy"),
		);
		expect(text).toContain("DEPENDENTS_REQUIRE_DECISION");
	});

	test.each([
		"cancel",
		"unlink",
	])("D5: a dependent outside the grant (clerkOrgId unset) refuses the whole %s", async (dependentsAction) => {
		const w = await coordinatorWorld();
		const { parent, child } = await seedChain(w);
		const outside = await seedTask(w, {
			dependsOn: [parent],
			clerkOrgId: undefined,
		});
		const before = [await readTask(w, child), await readTask(w, outside)];
		const text = await expectUntouched(w, parent, () =>
			cancelAs(w.agent, parent, "cy", { dependentsAction }),
		);
		expect(text).toContain("RBAC_DENIED");
		expect([await readTask(w, child), await readTask(w, outside)]).toEqual(
			before,
		);
	});

	test("D6: the former assignee reads who cancelled its task and why", async () => {
		const w = await coordinatorWorld();
		const id = await seedTask(w);
		await cancelAs(w.agent, id, "cy");
		const seen = await w.agent.query(api.tasks.get, { taskId: id });
		expect(seen).toMatchObject({
			status: "cancelled",
			cancelledBy: "cy",
			cancelledById: w.ids[`${ORG}/cy`],
			cancelReason: "its creator stopped months ago",
		});
	});
});

describe("taskCancelCoordinators set / get (operator, internal)", () => {
	const set = (w: World, agentIds: string[]) =>
		w.t.mutation(internal.taskCancelCoordinators.set, {
			agentIds: agentIds as Id<"agents">[],
		});
	const get = (w: World) => w.t.query(internal.taskCancelCoordinators.get, {});
	const stored = (w: World) =>
		w.t.run(async (ctx) =>
			(await ctx.db.query("taskClosureConfig").collect()).map((r) => r.value),
		);

	test("D8: replaces the whole list, names each agent, and empties it", async () => {
		const w = await assigneeWorld();
		const [cy, bea] = [w.ids[`${ORG}/cy`], w.ids[`${ORG}/bea`]];
		expect(await set(w, [cy])).toEqual({ previous: [], current: [cy] });
		expect(await set(w, [bea])).toEqual({ previous: [cy], current: [bea] });
		expect(await get(w)).toEqual([
			{
				agentId: bea,
				name: "bea",
				isActive: true,
				clerkOrgId: testClerkOrgId(ORG),
			},
		]);
		expect(await set(w, [])).toEqual({ previous: [bea], current: [] });
		expect(await get(w)).toEqual([]);
		expect(await stored(w)).toEqual([[]]);
	});

	test("D8: get answers null fields for an entry that resolves to nothing", async () => {
		const w = await assigneeWorld();
		await listKey(w, ["cy"]);
		expect(await get(w)).toEqual([
			{ agentId: "cy", name: null, isActive: null, clerkOrgId: null },
		]);
	});

	test.each([
		"no row",
		"inactive",
		"no clerkOrgId",
		"duplicate",
		"more than 20",
	])("D8: %s -> refused, nothing written", async (kind) => {
		const w = await assigneeWorld();
		const cy = w.ids[`${ORG}/cy`];
		await set(w, [cy]);
		const add = (extra: Record<string, unknown>, name: string) =>
			w.t.run((ctx) =>
				ctx.db.insert("agents", {
					orgSlug: ORG,
					clerkOrgId: testClerkOrgId(ORG),
					name,
					normalizedName: name,
					isActive: true,
					createdAt: 1,
					...extra,
				}),
			);
		let ids: string[];
		if (kind === "no row") {
			const gone = await add({}, "gone");
			await w.t.run((ctx) => ctx.db.delete(gone));
			ids = [gone];
		} else if (kind === "inactive") {
			ids = [await add({ isActive: false }, "off")];
		} else if (kind === "no clerkOrgId") {
			ids = [await add({ clerkOrgId: undefined }, "loose")];
		} else if (kind === "duplicate") {
			ids = [cy, cy];
		} else {
			ids = [];
			for (let i = 0; i < 21; i++) ids.push(await add({}, `agent-${i}`));
		}
		await expect(set(w, ids)).rejects.toThrow("INVALID_CANCEL_COORDINATORS");
		expect(await stored(w)).toEqual([[cy]]);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// Missions
// ─────────────────────────────────────────────────────────────────────────────

describe("missions.update — cancelled status", () => {
	async function seedMission(t: ReturnType<typeof createT>, createdBy: string) {
		const ids = await seedOperatorOrg(t, [createdBy, "eta"]);
		return await t.run(async (ctx) => {
			const now = Date.now();
			return await ctx.db.insert("missions", {
				name: "Mission to maybe cancel",
				project: "vantage-peers",
				status: "execute" as const,
				priority: "high" as const,
				pilot: createdBy,
				agents: [createdBy],
				createdBy,
				pilotId: ids[createdBy],
				createdById: ids[createdBy],
				createdAt: now,
				updatedAt: now,
			});
		});
	}

	test("T5: creator can cancel with a reason — status/cancelledBy/cancelReason stored", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const missionId = await seedMission(t, "sigma");

		await t.mutation(api.missions.update, {
			missionId,
			callerOrchestrator: "sigma",
			status: "cancelled" as any,
			cancelReason: "scope dropped, mission no longer needed",
		});

		const mission = await t.run(async (ctx) => await ctx.db.get(missionId));
		expect(mission?.status).toBe("cancelled");
		expect(mission?.cancelledBy).toBe("sigma");
		expect(mission?.cancelReason).toBe(
			"scope dropped, mission no longer needed",
		);
	});

	test("T6: non-creator is REFUSED", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const missionId = await seedMission(t, "sigma");

		try {
			await t.mutation(api.missions.update, {
				missionId,
				callerOrchestrator: "eta", // not the creator
				status: "cancelled" as any,
				cancelReason: "trying to cancel someone else's mission",
			});
			expect.fail("expected RBAC_DENIED");
		} catch (error) {
			expect(getConvexErrorMessage(error)).toContain("RBAC_DENIED");
		}

		const mission = await t.run(async (ctx) => await ctx.db.get(missionId));
		expect(mission?.status).toBe("execute");
	});

	test("T7: empty/whitespace reason is REFUSED", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const missionId = await seedMission(t, "sigma");

		try {
			await t.mutation(api.missions.update, {
				missionId,
				callerOrchestrator: "sigma",
				status: "cancelled" as any,
				cancelReason: "  ",
			});
			expect.fail("expected CANCEL_REASON_REQUIRED");
		} catch (error) {
			expect(getConvexErrorMessage(error)).toContain(
				"CANCEL_REASON_REQUIRED",
			);
		}

		const mission = await t.run(async (ctx) => await ctx.db.get(missionId));
		expect(mission?.status).toBe("execute");
	});

	test("T8: cancelled mission excluded from status=open/active, included in status=all", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const missionId = await seedMission(t, "sigma");
		await t.mutation(api.missions.update, {
			missionId,
			callerOrchestrator: "sigma",
			status: "cancelled" as any,
			cancelReason: "not needed",
		});

		const tAuth = t;
		const openList = await tAuth.query(api.missions.list, {
			status: "open",
			pilot: "sigma",
		} as any);
		const activeList = await tAuth.query(api.missions.list, {
			status: "active",
			pilot: "sigma",
		} as any);
		const allList = await tAuth.query(api.missions.list, {
			status: "all",
			pilot: "sigma",
		} as any);

		const openIds = (openList as any[]).map((r) => r._id);
		const activeIds = (activeList as any[]).map((r) => r._id);
		const allIds = (allList as any[]).map((r) => r._id);

		expect(openIds).not.toContain(missionId);
		expect(activeIds).not.toContain(missionId);
		expect(allIds).toContain(missionId);
	});
});
