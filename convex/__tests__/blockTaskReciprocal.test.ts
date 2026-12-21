/// <reference types="vite/client" />
/**
 * convex/__tests__/blockTaskReciprocal.test.ts
 *
 * Day 159 — block_task is a commitment, not a journal entry. Pi's audit
 * measured three live cases (Themis, Eta, Omega/Hephaistos) where an
 * orchestrator declared itself blocked without anyone being charged to
 * unblock it. This closes the loop: blockTask validates the cited task at
 * call time, an unlinked block requires an explicit "# blocked-on-nobody:"
 * marker, and the cited task reaching "done" sweeps every waiter back to
 * "todo" with a notification.
 *
 * Cases (both poles mandatory — REFUSED and ACCEPTED):
 *   1. neither link nor marker -> REFUSED (BLOCKED_LINK_REQUIRED)
 *   2. citing a "done" task -> REFUSED (BLOCKED_ON_TASK_CLOSED)
 *   3. citing a task assigned to the blocked task's own assignee -> REFUSED
 *      (BLOCKED_ON_OWN_TASK)
 *   4. citing a live task owned by ANOTHER -> ACCEPTED
 *   5. explicit "# blocked-on-nobody: <reason>" marker -> ACCEPTED, reason
 *      stored
 *   6. cited task transitions to "done" -> blocked task returns to "todo",
 *      assignee notified
 */

import { seedBillableProjects } from "../../tests/lib/seedBillableProjects";
import { ConvexError } from "convex/values";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { describe, expect, test } from "vitest";
import { api } from "../_generated/api";
import schema from "../schema";
import { insertTaskRow, seedFleetAgents } from "../../tests/lib/seedFleetAgents";
import { withFleetClaim } from "../../tests/lib/withFleetClaim";

const FILE_LABELS = ["eta", "phi", "sigma"];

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

async function makeTask(
	t: ReturnType<typeof createT>,
	overrides: Partial<{
		title: string;
		assignedTo: string;
		createdBy: string;
		status: "todo" | "in_progress" | "review" | "blocked" | "done" | "cancelled";
	}> = {},
) {
	await seedBillableProjects(t);
	return await t.mutation(api.tasks.create, { project: "test-project",
		title: overrides.title ?? "Some task",
		assignedTo: overrides.assignedTo ?? "sigma",
		priority: "medium",
		status: overrides.status ?? "todo",
		createdBy: overrides.createdBy ?? overrides.assignedTo ?? "sigma",
	});
}

describe("tasks.blockTask — link validation", () => {
	test("1: neither blockedOnTaskId nor '# blocked-on-nobody:' marker -> REFUSED", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const taskId = await makeTask(t, { assignedTo: "sigma", createdBy: "sigma" });

		const error = await t
			.mutation(api.tasks.blockTask, {
				taskId,
				callerOrchestrator: "sigma",
				reason: "Waiting on something vague",
			})
			.catch((e) => e);

		expect(getConvexErrorMessage(error)).toContain("BLOCKED_LINK_REQUIRED");
	});

	test("2: citing a 'done' task -> REFUSED (a closed request blocks no one)", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const blockerId = await makeTask(t, { assignedTo: "eta", createdBy: "eta" });
		await t.mutation(api.tasks.complete, {
			taskId: blockerId,
			callerOrchestrator: "eta",
			completionNote: "Shipped fix in PR #999, all tests pass 12/12",
		});

		const taskId = await makeTask(t, { assignedTo: "sigma", createdBy: "sigma" });

		const error = await t
			.mutation(api.tasks.blockTask, {
				taskId,
				callerOrchestrator: "sigma",
				blockedOnTaskId: blockerId,
			})
			.catch((e) => e);

		expect(getConvexErrorMessage(error)).toContain("BLOCKED_ON_TASK_CLOSED");
	});

	test("3: citing a task assigned to own assignee -> REFUSED (no self-wait)", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const blockerId = await makeTask(t, { assignedTo: "sigma", createdBy: "sigma" });
		const taskId = await makeTask(t, { assignedTo: "sigma", createdBy: "sigma" });

		const error = await t
			.mutation(api.tasks.blockTask, {
				taskId,
				callerOrchestrator: "sigma",
				blockedOnTaskId: blockerId,
			})
			.catch((e) => e);

		expect(getConvexErrorMessage(error)).toContain("BLOCKED_ON_OWN_TASK");
	});

	test("4: citing a live task owned by ANOTHER -> ACCEPTED", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const blockerId = await makeTask(t, { assignedTo: "eta", createdBy: "eta" });
		const taskId = await makeTask(t, { assignedTo: "sigma", createdBy: "sigma" });

		await t.mutation(api.tasks.blockTask, {
			taskId,
			callerOrchestrator: "sigma",
			blockedOnTaskId: blockerId,
			reason: "Waiting on eta's PR #667 merge",
		});

		const task = await t.run(async (ctx) => await ctx.db.get(taskId));
		expect(task?.status).toBe("blocked");
		expect(task?.blockedOnTaskId).toBe(blockerId);
	});

	test("5: explicit '# blocked-on-nobody:' marker -> ACCEPTED, reason stored", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const taskId = await makeTask(t, { assignedTo: "sigma", createdBy: "sigma" });

		await t.mutation(api.tasks.blockTask, {
			taskId,
			callerOrchestrator: "sigma",
			reason: "# blocked-on-nobody: waiting on third-party outage at Vercel status page",
		});

		const task = await t.run(async (ctx) => await ctx.db.get(taskId));
		expect(task?.status).toBe("blocked");
		expect(task?.blockedOnTaskId).toBeUndefined();
		expect(task?.blockedOnNobodyReason).toContain(
			"waiting on third-party outage at Vercel status page",
		);
	});
});

describe("tasks — reciprocal unblock on complete", () => {
	test("6: cited task transitions to 'done' -> blocked task returns to 'todo', assignee notified", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const blockerId = await makeTask(t, { assignedTo: "eta", createdBy: "eta" });
		const taskId = await makeTask(t, { assignedTo: "sigma", createdBy: "sigma" });

		await t.mutation(api.tasks.blockTask, {
			taskId,
			callerOrchestrator: "sigma",
			blockedOnTaskId: blockerId,
			reason: "Waiting on eta's PR #667 merge",
		});

		let blocked = await t.run(async (ctx) => await ctx.db.get(taskId));
		expect(blocked?.status).toBe("blocked");

		await t.mutation(api.tasks.complete, {
			taskId: blockerId,
			callerOrchestrator: "eta",
			completionNote: "Merged PR #667, all tests pass 18/18",
		});

		const unblocked = await t.run(async (ctx) => await ctx.db.get(taskId));
		expect(unblocked?.status).toBe("todo");
		expect(unblocked?.blockedOnTaskId).toBeUndefined();

		const messages = await t.query(api.messages.checkNewMessages, {
			recipient: "sigma",
		});
		expect(
			messages.some((m) => m.content.includes("UNBLOCKED") && m.content.includes(taskId)),
		).toBe(true);
	});

	test("6c: R-53 — a waiter with assignedToId gets its notice addressed by that ID", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const blockerId = await makeTask(t, { assignedTo: "eta", createdBy: "eta" });
		const taskId = await makeTask(t, { assignedTo: "sigma", createdBy: "sigma" });
		await t.mutation(api.tasks.blockTask, {
			taskId,
			callerOrchestrator: "sigma",
			blockedOnTaskId: blockerId,
			reason: "Waiting on eta's PR #668 merge",
		});
		const stored = await t.run(async (ctx) => await ctx.db.get(taskId));
		expect(stored?.assignedToId).toBeDefined();

		await t.mutation(api.tasks.complete, {
			taskId: blockerId,
			callerOrchestrator: "eta",
			completionNote: "Merged PR #668, all tests pass 18/18",
		});

		const receipts = await t.run(async (ctx) => {
			const msgs = (await ctx.db.query("messages").collect()).filter((m) =>
				m.content.includes(`UNBLOCKED: task ${taskId}`),
			);
			const all = await ctx.db.query("messageReceipts").collect();
			return all.filter((r) => msgs.some((m) => m._id === r.messageId));
		});
		expect(receipts).toHaveLength(1);
		expect(receipts[0].recipientId).toBe(stored?.assignedToId);
	});

	test("6d: R-53 — a waiter WITHOUT assignedToId is released, and no notice or receipt is written", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const blockerId = await makeTask(t, { assignedTo: "eta", createdBy: "eta" });
		const taskId = await makeTask(t, { assignedTo: "sigma", createdBy: "sigma" });
		await t.mutation(api.tasks.blockTask, {
			taskId,
			callerOrchestrator: "sigma",
			blockedOnTaskId: blockerId,
			reason: "Waiting on eta's PR #669 merge",
		});
		// a row written before the actor IDs existed: the stored ID is gone, the label stays
		await t.run(async (ctx) => {
			await ctx.db.patch(taskId, { assignedToId: undefined });
		});

		await t.mutation(api.tasks.complete, {
			taskId: blockerId,
			callerOrchestrator: "eta",
			completionNote: "Merged PR #669, all tests pass 18/18",
		});

		const after = await t.run(async (ctx) => await ctx.db.get(taskId));
		expect(after?.status).toBe("todo");
		expect(after?.blockedOnTaskId).toBeUndefined();
		const notices = await t.run(async (ctx) =>
			(await ctx.db.query("messages").collect()).filter((m) =>
				m.content.includes(`UNBLOCKED: task ${taskId}`),
			),
		);
		expect(notices).toHaveLength(0);
	});

	test("6b: reciprocal unblock also fires when the blocker closes via tasks.update(status='done')", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const blockerId = await makeTask(t, { assignedTo: "eta", createdBy: "eta" });
		const taskId = await makeTask(t, { assignedTo: "sigma", createdBy: "sigma" });

		await t.mutation(api.tasks.blockTask, {
			taskId,
			callerOrchestrator: "sigma",
			blockedOnTaskId: blockerId,
		});

		await t.mutation(api.tasks.update, {
			taskId: blockerId,
			callerOrchestrator: "eta",
			status: "done",
			completionNote: "Closed via generic update path, ratio 5/5",
		});

		const unblocked = await t.run(async (ctx) => await ctx.db.get(taskId));
		expect(unblocked?.status).toBe("todo");
	});
});

describe("tasks.update — status='blocked' boundary refusal (Day 159)", () => {
	test("RED->GREEN: update({status:'blocked'}) with no link/marker is REFUSED, redirects to block_task", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const taskId = await makeTask(t, { assignedTo: "sigma", createdBy: "sigma" });

		const error = await t
			.mutation(api.tasks.update, {
				taskId,
				callerOrchestrator: "sigma",
				status: "blocked",
			})
			.catch((e) => e);

		expect(getConvexErrorMessage(error)).toContain("BLOCK_VIA_UPDATE_REFUSED");

		const task = await t.run(async (ctx) => await ctx.db.get(taskId));
		expect(task?.status).toBe("todo");
	});

	test("update({status:'blocked'}) is refused even when a live blockedOnTaskId-shaped caller tries to sneak it in via update (verb bypass closed)", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const blockerId = await makeTask(t, { assignedTo: "eta", createdBy: "eta" });
		const taskId = await makeTask(t, { assignedTo: "sigma", createdBy: "sigma" });

		// update has no blockedOnTaskId arg at all — this proves the refusal
		// fires purely off status="blocked", not off a missing link field.
		const error = await t
			.mutation(api.tasks.update, {
				taskId,
				callerOrchestrator: "sigma",
				status: "blocked",
			})
			.catch((e) => e);

		expect(getConvexErrorMessage(error)).toContain("BLOCK_VIA_UPDATE_REFUSED");
		void blockerId;
	});

	test("MUST_PASS regression: update({status:'todo'}) still succeeds", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const taskId = await makeTask(t, { assignedTo: "sigma", createdBy: "sigma", status: "in_progress" });

		await t.mutation(api.tasks.update, {
			taskId,
			callerOrchestrator: "sigma",
			status: "todo",
		});

		const task = await t.run(async (ctx) => await ctx.db.get(taskId));
		expect(task?.status).toBe("todo");
	});

	test("MUST_PASS regression: update({status:'in_progress'}) still succeeds", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const taskId = await makeTask(t, { assignedTo: "sigma", createdBy: "sigma" });

		await t.mutation(api.tasks.update, {
			taskId,
			callerOrchestrator: "sigma",
			status: "in_progress",
		});

		const task = await t.run(async (ctx) => await ctx.db.get(taskId));
		expect(task?.status).toBe("in_progress");
	});

	test("MUST_PASS regression: update({status:'done'}) still succeeds AND still fires the reciprocal unblock", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		const blockerId = await makeTask(t, { assignedTo: "eta", createdBy: "eta" });
		const taskId = await makeTask(t, { assignedTo: "sigma", createdBy: "sigma" });

		await t.mutation(api.tasks.blockTask, {
			taskId,
			callerOrchestrator: "sigma",
			blockedOnTaskId: blockerId,
			reason: "Waiting on eta's PR merge",
		});

		await t.mutation(api.tasks.update, {
			taskId: blockerId,
			callerOrchestrator: "eta",
			status: "done",
			completionNote: "Closed via generic update path, ratio 7/7",
		});

		const blocker = await t.run(async (ctx) => await ctx.db.get(blockerId));
		expect(blocker?.status).toBe("done");

		const unblocked = await t.run(async (ctx) => await ctx.db.get(taskId));
		expect(unblocked?.status).toBe("todo");
		expect(unblocked?.blockedOnTaskId).toBeUndefined();
	});
});

describe("tasks.listUnlinkedBlocked — migration inventory", () => {
	test("lists pre-existing blocked tasks with neither link nor marker, never mutates them", async () => {
		const t = createT();
		await seedFleetAgents(t, FILE_LABELS);
		// Simulate a pre-existing blocked row from before this gate shipped —
		// written directly, bypassing blockTask (mirrors how legacy rows exist).
		const legacyId = await t.run(async (ctx) =>
			insertTaskRow(ctx, {
				title: "Legacy unlinked block",
				assignedTo: "phi",
				priority: "medium",
				status: "blocked",
				createdBy: "phi",
				createdAt: Date.now(),
				updatedAt: Date.now(),
			}),
		);

		const linkedId = await makeTask(t, { assignedTo: "sigma", createdBy: "sigma" });
		const blockerId = await makeTask(t, { assignedTo: "eta", createdBy: "eta" });
		await t.mutation(api.tasks.blockTask, {
			taskId: linkedId,
			callerOrchestrator: "sigma",
			blockedOnTaskId: blockerId,
		});

		const result = await withFleetClaim(t).query(api.tasks.listUnlinkedBlocked, {});
		const ids = result.map((r) => r.taskId);

		expect(ids).toContain(legacyId);
		expect(ids).not.toContain(linkedId);

		const legacyAfter = await t.run(async (ctx) => await ctx.db.get(legacyId));
		expect(legacyAfter?.status).toBe("blocked");
	});
});
