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
import { api } from "../_generated/api";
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
