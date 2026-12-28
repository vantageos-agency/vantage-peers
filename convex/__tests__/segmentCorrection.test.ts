/// <reference types="vite/client" />
/**
 * convex/__tests__/segmentCorrection.test.ts
 *
 * A task's workSegments ({start, end?}[]) can hold one segment that grew
 * across an unrecorded break (a station's session ended without
 * pause_task). closeSegmentsForCompletion refuses any segment over
 * maxSegmentMinutes (480); the attestation route only covers a span up to
 * 2x the cap. A segment that stayed open for days cannot be closed
 * honestly: pause closes the same span, no verb edits a segment.
 *
 * tasks.correctSegment restates the real boundaries of ONE recorded
 * segment. The original span is kept (never overwritten): the corrected
 * segment carries a `correction` object naming the original bounds,
 * who/why/when. A correction can only SHRINK a span to lie inside what
 * the machine recorded, and the cap still applies to the corrected
 * duration.
 *
 * RED-before-GREEN: the test below (RED) was run against the pre-fix tree
 * (no tasks.correctSegment mutation, no workSegments.correction field) and
 * FAILED with "t.mutation(api.tasks.correctSegment) is not a function" —
 * see the RED output pasted in the task report. This file is committed
 * only once green.
 */

import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { seedRosterAgent } from "../../tests/fixtures/rosterAgent";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { findAgentId } from "../../tests/lib/agentIdOf";
import {
	insertTaskRow,
	seedFleetAgents,
} from "../../tests/lib/seedFleetAgents";
import { api } from "../_generated/api";
import schema from "../schema";

const FILE_LABELS = [
	"eta",
	"sigma",
	"sigma-g1",
	"sigma-g2",
	"sigma-r1",
	"sigma-r2",
	"sigma-r3",
	"sigma-r4",
	"sigma-r5",
	"sigma-r7",
	"sigma-red",
	"sigma-d1",
	"sigma-d2",
	"sigma-d3",
	"sigma-d4",
	"sigma-d5",
	"sigma-d6",
	"sigma-d-coord",
	"sigma-d-worker",
];

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("search"),
	),
);

const BILLABLE_PROJECT = "vantage-immo";
const CAP_MINUTES = 480;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function seedMaxSegmentMinutes(t: any, minutes: number) {
	await t.run(async (ctx: any) => {
		await ctx.db.insert("taskClosureConfig", {
			key: "maxSegmentMinutes",
			value: [String(minutes)],
			updatedAt: Date.now(),
		});
	});
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function seedOpenLongRunningTask(
	t: any,
	openForMinutes: number,
	assignedTo = "sigma",
): Promise<{ taskId: any; start: number }> {
	// A station's session ended without pause_task: the trailing segment is
	// still OPEN (no `end`) days later.
	const start = Date.parse("2026-01-01T09:00:00.000Z");
	const taskId = await t.run(async (ctx: any) => {
		return await insertTaskRow(ctx, {
			title: "Station session never paused",
			project: BILLABLE_PROJECT,
			assignedTo,
			priority: "high" as const,
			status: "in_progress" as const,
			createdBy: assignedTo,
			startedAt: start,
			workSegments: [{ start }],
			createdAt: start,
			updatedAt: start,
		});
	});
	return { taskId, start };
}

describe("segment correction — RED: an open multi-day segment has no honest close today", () => {
	test("(RED) correctSegment does not exist on the pre-fix tree", async () => {
		const t = convexTest(schema, modules).withIdentity({
			subject: "test-service-account-user-id",
		});
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES);
		const { taskId } = await seedOpenLongRunningTask(
			t,
			3 * 24 * 60,
			"sigma-red",
		);

		// This is the load-bearing RED assertion: the mutation must exist and
		// succeed, then complete must succeed too. On the pre-fix tree
		// `api.tasks.correctSegment` is undefined and this throws before ever
		// reaching an assertion — that IS the honest RED for this defect
		// class (no verb edits a segment).
		await t.mutation(api.tasks.correctSegment, {
			taskId,
			segmentIndex: 0,
			start: Date.parse("2026-01-01T09:00:00.000Z"),
			end: Date.parse("2026-01-01T14:00:00.000Z"), // 300 min inside the open span
			reason: "unrecorded break, real work was 5 hours",
			callerOrchestrator: "sigma-red",
		});

		await t.mutation(api.tasks.complete, {
			taskId,
			callerOrchestrator: "sigma-red",
			completionNote: "Corrected the segment and closed the task — 300 min",
		});

		const task = await t.query(api.tasks.get, { taskId });
		expect(task?.status).toBe("done");
		expect(task?.actualMinutes).toBe(300);
	});
});

describe("segment correction — GREEN", () => {
	test("(GREEN-1) correcting an open 3-day segment to 300 min lets complete succeed with correction recorded", async () => {
		const t = convexTest(schema, modules).withIdentity({
			subject: "test-service-account-user-id",
		});
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES);

		const { taskId, start: originalStart } = await seedOpenLongRunningTask(
			t,
			3 * 24 * 60,
			"sigma-g1",
		);

		const correctedEnd = originalStart + 300 * 60_000;
		await t.mutation(api.tasks.correctSegment, {
			taskId,
			segmentIndex: 0,
			start: originalStart,
			end: correctedEnd,
			reason: "unrecorded break, real work was 5 hours",
			callerOrchestrator: "sigma-g1",
		});

		await t.mutation(api.tasks.complete, {
			taskId,
			callerOrchestrator: "sigma-g1",
			completionNote: "Corrected the segment and closed the task — 300 min",
		});

		const task = await t.query(api.tasks.get, { taskId });
		expect(task?.status).toBe("done");
		expect(task?.actualMinutes).toBe(300);
		expect(task?.durationSource).toBe("segments");
		expect(task?.workSegments).toHaveLength(1);
		expect(task?.workSegments?.[0]).toMatchObject({
			start: originalStart,
			end: correctedEnd,
		});
		expect(task?.workSegments?.[0].correction).toMatchObject({
			originalStart,
			reason: "unrecorded break, real work was 5 hours",
			by: "sigma-g1",
		});
		expect(task?.workSegments?.[0].correction?.originalEnd).toBeUndefined();
	});

	test("(GREEN-2) original survives — reading the task shows correction.originalStart unchanged", async () => {
		const t = convexTest(schema, modules).withIdentity({
			subject: "test-service-account-user-id",
		});
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES);

		const { taskId, start: originalStart } = await seedOpenLongRunningTask(
			t,
			3 * 24 * 60,
			"sigma-g2",
		);

		await t.mutation(api.tasks.correctSegment, {
			taskId,
			segmentIndex: 0,
			start: originalStart,
			end: originalStart + 200 * 60_000,
			reason: "unrecorded break, confirmed 200 min",
			callerOrchestrator: "sigma-g2",
		});

		const task = await t.query(api.tasks.get, { taskId });
		expect(task?.workSegments?.[0].correction?.originalStart).toBe(
			originalStart,
		);
		expect(task?.status).toBe("in_progress"); // task status left unchanged
	});

	test("(REFUSAL) corrected span over the cap is refused", async () => {
		const t = convexTest(schema, modules).withIdentity({
			subject: "test-service-account-user-id",
		});
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES); // cap 480
		const { taskId, start: originalStart } = await seedOpenLongRunningTask(
			t,
			3 * 24 * 60,
			"sigma-r1",
		);

		await expect(
			t.mutation(api.tasks.correctSegment, {
				taskId,
				segmentIndex: 0,
				start: originalStart,
				end: originalStart + 600 * 60_000, // 600 min > 480 cap
				reason: "claiming ten hours of real work",
				callerOrchestrator: "sigma-r1",
			}),
		).rejects.toThrow(/SEGMENT_CORRECTION_REFUSED/);
	});

	test("(REFUSAL) corrected span extending BEFORE original.start is refused", async () => {
		const t = convexTest(schema, modules).withIdentity({
			subject: "test-service-account-user-id",
		});
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES);
		const { taskId, start: originalStart } = await seedOpenLongRunningTask(
			t,
			3 * 24 * 60,
			"sigma-r2",
		);

		await expect(
			t.mutation(api.tasks.correctSegment, {
				taskId,
				segmentIndex: 0,
				start: originalStart - 60_000, // 1 min before the recorded start
				end: originalStart + 100 * 60_000,
				reason: "trying to move the boundary earlier",
				callerOrchestrator: "sigma-r2",
			}),
		).rejects.toThrow(/SEGMENT_CORRECTION_REFUSED/);
	});

	test("(REFUSAL) corrected span extending AFTER original.end is refused", async () => {
		const t = convexTest(schema, modules).withIdentity({
			subject: "test-service-account-user-id",
		});
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES);

		const start = Date.parse("2026-03-03T09:00:00.000Z");
		const end = start + 100 * 60_000; // this segment is already CLOSED
		const taskId = await t.run(async (ctx: any) => {
			return await insertTaskRow(ctx, {
				title: "Closed segment, correction tries to extend past its end",
				project: BILLABLE_PROJECT,
				assignedTo: "sigma-r3",
				priority: "high" as const,
				status: "todo" as const,
				createdBy: "sigma-r3",
				startedAt: start,
				workSegments: [{ start, end }],
				createdAt: start,
				updatedAt: start,
			});
		});

		await expect(
			t.mutation(api.tasks.correctSegment, {
				taskId,
				segmentIndex: 0,
				start,
				end: end + 60_000, // 1 min past the recorded end
				reason: "trying to move the boundary later",
				callerOrchestrator: "sigma-r3",
			}),
		).rejects.toThrow(/SEGMENT_CORRECTION_REFUSED/);
	});

	test.each([
		["end before start", 100, 50],
		["end equal to start", 100, 100],
	])("(REFUSAL) an inverted span (%s) is refused", async (_what, from, to) => {
		const t = convexTest(schema, modules).withIdentity({
			subject: "test-service-account-user-id",
		});
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES);
		const { taskId, start: originalStart } = await seedOpenLongRunningTask(
			t,
			3 * 24 * 60,
			"sigma-r7",
		);

		await expect(
			t.mutation(api.tasks.correctSegment, {
				taskId,
				segmentIndex: 0,
				start: originalStart + from * 60_000,
				end: originalStart + to * 60_000,
				reason: "boundaries given in the wrong order",
				callerOrchestrator: "sigma-r7",
			}),
		).rejects.toThrow(/SEGMENT_CORRECTION_REFUSED.*start must be before end/s);
	});

	test("(REFUSAL) an OPEN segment corrected to end in the future is refused", async () => {
		const t = convexTest(schema, modules).withIdentity({
			subject: "test-service-account-user-id",
		});
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES);
		const start = Date.now() - 60 * 60_000;
		const taskId = await t.run(async (ctx) =>
			insertTaskRow(ctx, {
				title: "Open segment started an hour ago",
				project: BILLABLE_PROJECT,
				assignedTo: "sigma-r7",
				priority: "high" as const,
				status: "in_progress" as const,
				createdBy: "sigma-r7",
				startedAt: start,
				workSegments: [{ start }],
				createdAt: start,
				updatedAt: start,
			}),
		);

		// 120 minutes, under the cap: only the recorded span refuses it.
		await expect(
			t.mutation(api.tasks.correctSegment, {
				taskId,
				segmentIndex: 0,
				start,
				end: start + 120 * 60_000,
				reason: "an end that has not happened yet",
				callerOrchestrator: "sigma-r7",
			}),
		).rejects.toThrow(
			/SEGMENT_CORRECTION_REFUSED.*must lie inside the recorded span/s,
		);
	});

	test("(REFUSAL) reason too short is refused", async () => {
		const t = convexTest(schema, modules).withIdentity({
			subject: "test-service-account-user-id",
		});
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES);
		const { taskId, start: originalStart } = await seedOpenLongRunningTask(
			t,
			3 * 24 * 60,
			"sigma-r4",
		);

		await expect(
			t.mutation(api.tasks.correctSegment, {
				taskId,
				segmentIndex: 0,
				start: originalStart,
				end: originalStart + 100 * 60_000,
				reason: "too short",
				callerOrchestrator: "sigma-r4",
			}),
		).rejects.toThrow(/SEGMENT_CORRECTION_REFUSED/);
	});

	test("(REFUSAL) a second correction of the same segment is refused", async () => {
		const t = convexTest(schema, modules).withIdentity({
			subject: "test-service-account-user-id",
		});
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES);
		const { taskId, start: originalStart } = await seedOpenLongRunningTask(
			t,
			3 * 24 * 60,
			"sigma-r5",
		);

		await t.mutation(api.tasks.correctSegment, {
			taskId,
			segmentIndex: 0,
			start: originalStart,
			end: originalStart + 200 * 60_000,
			reason: "first correction, confirmed 200 min",
			callerOrchestrator: "sigma-r5",
		});

		await expect(
			t.mutation(api.tasks.correctSegment, {
				taskId,
				segmentIndex: 0,
				start: originalStart,
				end: originalStart + 100 * 60_000,
				reason: "trying to correct it a second time",
				callerOrchestrator: "sigma-r5",
			}),
		).rejects.toThrow(/SEGMENT_CORRECTION_REFUSED/);
	});

	test("(REFUSAL) caller neither creator nor assignee is refused", async () => {
		const t = convexTest(schema, modules).withIdentity({
			subject: "test-service-account-user-id",
		});
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES);
		const { taskId, start: originalStart } = await seedOpenLongRunningTask(
			t,
			3 * 24 * 60,
			"sigma-r6",
		);

		await expect(
			t.mutation(api.tasks.correctSegment, {
				taskId,
				segmentIndex: 0,
				start: originalStart,
				end: originalStart + 100 * 60_000,
				reason: "an unrelated caller tries to correct this",
				callerOrchestrator: "not-involved-at-all",
			}),
		).rejects.toThrow(/RBAC_DENIED/);
	});
});

// Task k170j2ywx4pc9deyqrk8k6ak8x8m0wvw — a DONE task's segment is correctable
// (billing corrections), completedAt untouched, actualMinutes re-derived with
// the closure gate's own derivation. cancelled stays refused.
describe("segment correction on a CLOSED task — task k170j2ywx4pc9deyqrk8k6ak8x8m0wvw", () => {
	const START = Date.parse("2026-03-07T09:00:00.000Z");
	const END = START + 100 * 60_000;
	const WINDOW = { startDate: START - 86_400_000, endDate: END + 86_400_000 };

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	async function seedClosed(
		t: any,
		who: string,
		status: "done" | "cancelled",
		extra: Record<string, unknown> = {},
	) {
		return await t.run(async (ctx: any) =>
			insertTaskRow(ctx, {
				title: "Closed task whose segment needs a billing correction",
				project: BILLABLE_PROJECT,
				assignedTo: who,
				priority: "high" as const,
				status,
				createdBy: who,
				startedAt: START,
				completedAt: END,
				...(status === "done"
					? { actualMinutes: 100, durationSource: "segments" as const }
					: {}),
				workSegments: [{ start: START, end: END }],
				createdAt: START,
				updatedAt: END,
				...extra,
			}),
		);
	}
	const service = () =>
		convexTest(schema, modules).withIdentity({
			subject: "test-service-account-user-id",
		});

	test("(a) a done task's segment is corrected, completedAt is byte-identical, the original is kept", async () => {
		const t = service();
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES);
		const taskId = await seedClosed(t, "sigma-d1", "done");
		await t.mutation(api.tasks.correctSegment, {
			taskId,
			segmentIndex: 0,
			start: START,
			end: START + 60 * 60_000,
			reason: "billing correction: real work was one hour",
			callerOrchestrator: "sigma-d1",
		});
		const task = await t.run(async (ctx: any) => ctx.db.get(taskId));
		expect(task.status).toBe("done");
		expect(task.completedAt).toBe(END);
		expect(task.workSegments[0].end).toBe(START + 60 * 60_000);
		expect(task.workSegments[0].correction).toMatchObject({
			originalStart: START,
			originalEnd: END,
			reason: "billing correction: real work was one hour",
			by: "sigma-d1",
		});
	});

	test("(b) an extension of a done task's segment is refused and the row is unchanged", async () => {
		const t = service();
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES);
		const taskId = await seedClosed(t, "sigma-d2", "done");
		await expect(
			t.mutation(api.tasks.correctSegment, {
				taskId,
				segmentIndex: 0,
				start: START,
				end: END + 30 * 60_000,
				reason: "billing correction: trying to extend it",
				callerOrchestrator: "sigma-d2",
			}),
		).rejects.toThrow(
			/SEGMENT_CORRECTION_REFUSED.*must lie inside the recorded span/s,
		);
		const task = await t.run(async (ctx: any) => ctx.db.get(taskId));
		expect(task.actualMinutes).toBe(100);
		expect(task.workSegments[0].correction).toBeUndefined();
	});

	test("(c) actualMinutes moves by the correction and the billing summary moves by the same amount", async () => {
		const t = service();
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES);
		const taskId = await seedClosed(t, "sigma-d3", "done");
		const before = await t.query(api.tasks.billingSummaryByProject, WINDOW);
		const totalOf = (r: typeof before) =>
			r.byProject.find((p) => p.project === BILLABLE_PROJECT)?.totalMinutes;
		expect(totalOf(before)).toBe(100);
		await t.mutation(api.tasks.correctSegment, {
			taskId,
			segmentIndex: 0,
			start: START + 10 * 60_000,
			end: START + 70 * 60_000, // 60 min: shrinks by 40
			reason: "billing correction: real work was one hour",
			callerOrchestrator: "sigma-d3",
		});
		const task = await t.run(async (ctx: any) => ctx.db.get(taskId));
		expect(task.actualMinutes).toBe(60);
		expect(task.durationSource).toBe("segments");
		expect(task.completedAt).toBe(END);
		const after = await t.query(api.tasks.billingSummaryByProject, WINDOW);
		expect(totalOf(after)).toBe(60);
		expect(totalOf(before)! - totalOf(after)!).toBe(40);
	});

	test("(d) a cancelled task's segment is still refused, explicitly", async () => {
		const t = service();
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES);
		const taskId = await seedClosed(t, "sigma-d4", "cancelled");
		await expect(
			t.mutation(api.tasks.correctSegment, {
				taskId,
				segmentIndex: 0,
				start: START,
				end: START + 50 * 60_000,
				reason: "billing correction on a cancelled task",
				callerOrchestrator: "sigma-d4",
			}),
		).rejects.toThrow(/SEGMENT_CORRECTION_REFUSED.*cancelled/s);
	});

	test("(e) a same-org caller that is neither assignee nor creator is refused RBAC_DENIED on a done task", async () => {
		const t = service();
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES);
		const taskId = await seedClosed(t, "sigma-d5", "done");
		await expect(
			t.mutation(api.tasks.correctSegment, {
				taskId,
				segmentIndex: 0,
				start: START,
				end: START + 50 * 60_000,
				reason: "billing correction by a bystander",
				callerOrchestrator: "sigma-d6",
			}),
		).rejects.toThrow(/RBAC_DENIED/);
		const task = await t.run(async (ctx: any) => ctx.db.get(taskId));
		expect(task.actualMinutes).toBe(100);
	});

	test("(e2) the creator (coordinator) who dispatched the task may correct it although another agent was the assignee", async () => {
		const t = service();
		await seedFleetAgents(t, FILE_LABELS);
		await seedMaxSegmentMinutes(t, CAP_MINUTES);
		const taskId = await seedClosed(t, "sigma-d-worker", "done", {
			createdBy: "sigma-d-coord",
		});
		await t.mutation(api.tasks.correctSegment, {
			taskId,
			segmentIndex: 0,
			start: START,
			end: START + 45 * 60_000,
			reason: "billing correction by the dispatching coordinator",
			callerOrchestrator: "sigma-d-coord",
		});
		const task = await t.run(async (ctx: any) => ctx.db.get(taskId));
		expect(task.actualMinutes).toBe(45);
	});

	test("(f) a caller from another org is refused and the row is unchanged", async () => {
		const t = convexTest(schema, modules);
		const SEAT = "seat-x";
		await t.run(async (ctx: any) => {
			for (const slug of ["org-a", "org-b"]) {
				await ctx.db.insert("client_org_mapping", {
					clerkOrgSlug: slug,
					clerkOrgId: testClerkOrgId(slug),
					allowedOrchestrators: [SEAT],
					scopes: ["view-own-tasks", "view-own-missions"],
					displayName: slug,
					isActive: true,
					createdAt: Date.now(),
				});
				await seedRosterAgent(ctx, slug, SEAT);
			}
			await ctx.db.insert("taskClosureConfig", {
				key: "maxSegmentMinutes",
				value: [String(CAP_MINUTES)],
				updatedAt: 0,
			});
		});
		// The transport verified org-b's own agent of the same name: only the tenant differs.
		const agentB = await findAgentId(t, "org-b", SEAT);
		const taskId = await seedClosed(t, SEAT, "done", {
			orgId: "org-a",
			clerkOrgId: testClerkOrgId("org-a"),
		});
		const asB = t.withIdentity({
			subject: "test-service-account-user-id",
		} as never);
		await expect(
			asB.mutation(api.tasks.correctSegment, {
				taskId,
				segmentIndex: 0,
				start: START,
				end: START + 50 * 60_000,
				reason: "billing correction from a foreign org",
				callerOrchestrator: SEAT,
				verifiedActor: { agentId: agentB as never, orgSlug: "org-b" },
			}),
		).rejects.toThrow(/RBAC_DENIED/);
		const task = await t.run(async (ctx: any) => ctx.db.get(taskId));
		expect(task.actualMinutes).toBe(100);
		expect(task.workSegments[0].correction).toBeUndefined();
	});
});
