/// <reference types="vite/client" />
/**
 * convex/__tests__/billingParallelTime.test.ts
 *
 * Task k172aqp10zxfzedqg3gbc25jv58fq3k9. Parallel work per task, billing side.
 *
 *   Step 0  two tasks of one assignee started in parallel (startTaskInProgressCap
 *           = 2) each derive their OWN minutes from their OWN work segments.
 *   Overlap billingSummaryByProject states orchestrator wall-clock beside the
 *           agent run time: totalMinutes (sum of per-task minutes, overlap
 *           counted once per task) vs wallClockMinutes (union of the assignee's
 *           spans, overlap counted once) and overlapMinutes = their difference.
 *   Typed   a hand-typed duration on the close path is still not what is billed.
 */

import { describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import {
	insertTaskRow,
	seedFleetAgents,
} from "../../tests/lib/seedFleetAgents";
import { api } from "../_generated/api";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

const PROJECT = "vantage-immo";
const MIN = 60_000;
const T0 = Date.parse("2026-03-02T09:00:00.000Z");

function createT() {
	return convexTest(schema, modules).withIdentity({
		subject: "test-service-account-user-id",
	});
}
type T = ReturnType<typeof createT>;

async function seedConfig(t: T, cap: number): Promise<void> {
	await t.run(async (ctx) => {
		await ctx.db.insert("taskClosureConfig", {
			key: "billableProjects",
			value: [PROJECT],
			updatedAt: T0,
		});
		await ctx.db.insert("taskClosureConfig", {
			key: "startTaskInProgressCap",
			value: [String(cap)],
			updatedAt: T0,
		});
	});
}

async function newTask(t: T, title: string, assignedTo = "sigma") {
	return await t.mutation(api.tasks.create, {
		title,
		project: PROJECT,
		assignedTo,
		priority: "medium" as const,
		status: "todo" as const,
		createdBy: assignedTo,
	});
}

/** A runs 09:00-09:30, B runs 09:10-09:40: 30 + 30 task minutes over 40 wall-clock minutes. */
async function runOverlappingPair(t: T) {
	vi.setSystemTime(T0);
	const a = await newTask(t, "Parallel A");
	const b = await newTask(t, "Parallel B");
	await t.mutation(api.tasks.start, { taskId: a, callerOrchestrator: "sigma" });
	vi.setSystemTime(T0 + 10 * MIN);
	await t.mutation(api.tasks.start, { taskId: b, callerOrchestrator: "sigma" });
	vi.setSystemTime(T0 + 30 * MIN);
	await t.mutation(api.tasks.complete, {
		taskId: a,
		callerOrchestrator: "sigma",
		completionNote: "Parallel A finished, PR #9101 merged",
	});
	vi.setSystemTime(T0 + 40 * MIN);
	await t.mutation(api.tasks.complete, {
		taskId: b,
		callerOrchestrator: "sigma",
		completionNote: "Parallel B finished, PR #9102 merged",
	});
	return { a, b };
}

const PERIOD = { startDate: T0 - 60 * MIN, endDate: T0 + 600 * MIN };

describe("Step 0 — parallel starts each derive their own minutes from their own segments", () => {
	test("cap 2: two overlapping tasks of one assignee bill 30 and 30, not 40 and 40", async () => {
		vi.useFakeTimers();
		try {
			const t = createT();
			await seedFleetAgents(t, ["sigma"]);
			await seedConfig(t, 2);
			const { a, b } = await runOverlappingPair(t);
			const docA = await t.query(api.tasks.get, { taskId: a });
			const docB = await t.query(api.tasks.get, { taskId: b });
			expect(docA?.actualMinutes).toBe(30);
			expect(docB?.actualMinutes).toBe(30);
			expect(docA?.durationSource).toBe("segments");
			expect(docB?.durationSource).toBe("segments");
			expect(docA?.workSegments).toEqual([{ start: T0, end: T0 + 30 * MIN }]);
			expect(docB?.workSegments).toEqual([
				{ start: T0 + 10 * MIN, end: T0 + 40 * MIN },
			]);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("billingSummaryByProject — wall-clock beside agent run time", () => {
	test("overlapping tasks of one assignee: totalMinutes 60, wallClockMinutes 40, overlapMinutes 20", async () => {
		vi.useFakeTimers();
		try {
			const t = createT();
			await seedFleetAgents(t, ["sigma"]);
			await seedConfig(t, 2);
			await runOverlappingPair(t);
			vi.useRealTimers();
			const summary = await t.query(api.tasks.billingSummaryByProject, PERIOD);
			const row = summary.byProject.find((r) => r.project === PROJECT);
			expect(row?.totalMinutes).toBe(60);
			expect(row?.taskCount).toBe(2);
			expect(row?.wallClockMinutes).toBe(40);
			expect(row?.overlapMinutes).toBe(20);
			expect(row?.wallClockUnmeasuredTaskCount).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	test("two different assignees working at the same time do not overlap each other", async () => {
		const t = createT();
		await seedFleetAgents(t, ["sigma", "eta"]);
		const seed = async (assignedTo: string) =>
			await t.run(async (ctx) =>
				insertTaskRow(ctx, {
					title: `${assignedTo} work`,
					project: PROJECT,
					assignedTo,
					priority: "medium" as const,
					status: "done" as const,
					createdBy: assignedTo,
					startedAt: T0,
					completedAt: T0 + 30 * MIN,
					actualMinutes: 30,
					durationSource: "segments" as const,
					workSegments: [{ start: T0, end: T0 + 30 * MIN }],
					createdAt: T0,
					updatedAt: T0 + 30 * MIN,
				}),
			);
		await seed("sigma");
		await seed("eta");
		const summary = await t.query(api.tasks.billingSummaryByProject, PERIOD);
		const row = summary.byProject.find((r) => r.project === PROJECT);
		expect(row?.totalMinutes).toBe(60);
		expect(row?.wallClockMinutes).toBe(60);
		expect(row?.overlapMinutes).toBe(0);
	});

	test("a legacy task with no segments contributes its startedAt-completedAt span to the union", async () => {
		const t = createT();
		await seedFleetAgents(t, ["sigma"]);
		await t.run(async (ctx) => {
			await insertTaskRow(ctx, {
				title: "segments",
				project: PROJECT,
				assignedTo: "sigma",
				priority: "medium" as const,
				status: "done" as const,
				createdBy: "sigma",
				startedAt: T0,
				completedAt: T0 + 30 * MIN,
				actualMinutes: 30,
				durationSource: "segments" as const,
				workSegments: [{ start: T0, end: T0 + 30 * MIN }],
				createdAt: T0,
				updatedAt: T0 + 30 * MIN,
			});
			await insertTaskRow(ctx, {
				title: "legacy",
				project: PROJECT,
				assignedTo: "sigma",
				priority: "medium" as const,
				status: "done" as const,
				createdBy: "sigma",
				startedAt: T0 + 20 * MIN,
				completedAt: T0 + 50 * MIN,
				actualMinutes: 30,
				durationSource: "legacy" as const,
				createdAt: T0,
				updatedAt: T0 + 50 * MIN,
			});
		});
		const summary = await t.query(api.tasks.billingSummaryByProject, PERIOD);
		const row = summary.byProject.find((r) => r.project === PROJECT);
		expect(row?.totalMinutes).toBe(60);
		expect(row?.wallClockMinutes).toBe(50);
		expect(row?.overlapMinutes).toBe(10);
	});

	test("a task with minutes but no known span is counted apart, never merged into an overlap", async () => {
		const t = createT();
		await seedFleetAgents(t, ["sigma"]);
		await t.run(async (ctx) => {
			await insertTaskRow(ctx, {
				title: "no span",
				project: PROJECT,
				assignedTo: "sigma",
				priority: "medium" as const,
				status: "done" as const,
				createdBy: "sigma",
				completedAt: T0 + 30 * MIN,
				actualMinutes: 30,
				createdAt: T0,
				updatedAt: T0 + 30 * MIN,
			});
		});
		const summary = await t.query(api.tasks.billingSummaryByProject, PERIOD);
		const row = summary.byProject.find((r) => r.project === PROJECT);
		expect(row?.totalMinutes).toBe(30);
		expect(row?.wallClockMinutes).toBe(30);
		expect(row?.overlapMinutes).toBe(0);
		expect(row?.wallClockUnmeasuredTaskCount).toBe(1);
	});
});

describe("Minos REVISE #1909 B1/B2 — overlap is parallelism only, never rounding or an attested session", () => {
	test("B1: cap 1, 10 strictly sequential 30 s tasks through start/complete: overlapMinutes is exactly 0", async () => {
		vi.useFakeTimers();
		try {
			const t = createT();
			await seedFleetAgents(t, ["sigma"]);
			await seedConfig(t, 1);
			let now = T0;
			for (let i = 0; i < 10; i++) {
				vi.setSystemTime(now);
				const id = await newTask(t, `Sequential ${i}`);
				await t.mutation(api.tasks.start, { taskId: id, callerOrchestrator: "sigma" });
				now += 30_000;
				vi.setSystemTime(now);
				await t.mutation(api.tasks.complete, {
					taskId: id,
					callerOrchestrator: "sigma",
					completionNote: `Sequential ${i} finished, PR #92${i} merged`,
				});
				now += 1_000;
			}
			vi.useRealTimers();
			const summary = await t.query(api.tasks.billingSummaryByProject, PERIOD);
			const row = summary.byProject.find((r) => r.project === PROJECT);
			// Contract (c): the segments bill (10 x 30 s = 5 min); each task's
			// attested actualMinutes rounds up to 1, and an attestation above the
			// segment sum never raises it.
			expect(row?.totalMinutes).toBe(5);
			expect(row?.overlapMinutes).toBe(0);
			expect(row?.wallClockMinutes).toBe(5);
			expect(row?.wallClockUnmeasuredTaskCount).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	test("B2: one 540-minute segment closed with an attested 60 minutes is unmeasured, not on the clock at its raw span", async () => {
		vi.useFakeTimers();
		try {
			const t = createT();
			await seedFleetAgents(t, ["sigma"]);
			await seedConfig(t, 1);
			vi.setSystemTime(T0);
			const id = await newTask(t, "Attested session");
			await t.mutation(api.tasks.start, { taskId: id, callerOrchestrator: "sigma" });
			vi.setSystemTime(T0 + 540 * MIN);
			await t.mutation(api.tasks.complete, {
				taskId: id,
				callerOrchestrator: "sigma",
				completionNote:
					"Attested session closed, PR #9301 merged // attest-session-minutes: 60 \u2014 laptop slept during the afternoon",
			});
			vi.useRealTimers();
			expect((await t.query(api.tasks.get, { taskId: id }))?.actualMinutes).toBe(60);
			const summary = await t.query(api.tasks.billingSummaryByProject, PERIOD);
			const row = summary.byProject.find((r) => r.project === PROJECT);
			expect(row?.totalMinutes).toBe(60);
			expect(row?.wallClockMinutes).toBe(60);
			expect(row?.overlapMinutes).toBe(0);
			expect(row?.wallClockUnmeasuredTaskCount).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	test("B2: an attested task beside two really parallel tasks does not swallow their overlap", async () => {
		vi.useFakeTimers();
		try {
			const t = createT();
			await seedFleetAgents(t, ["sigma"]);
			await seedConfig(t, 3);
			vi.setSystemTime(T0);
			const a = await newTask(t, "Attested long");
			const b = await newTask(t, "Parallel B");
			const c = await newTask(t, "Parallel C");
			await t.mutation(api.tasks.start, { taskId: a, callerOrchestrator: "sigma" });
			vi.setSystemTime(T0 + 100 * MIN);
			await t.mutation(api.tasks.start, { taskId: b, callerOrchestrator: "sigma" });
			vi.setSystemTime(T0 + 110 * MIN);
			await t.mutation(api.tasks.start, { taskId: c, callerOrchestrator: "sigma" });
			vi.setSystemTime(T0 + 130 * MIN);
			await t.mutation(api.tasks.complete, {
				taskId: b,
				callerOrchestrator: "sigma",
				completionNote: "Parallel B finished, PR #9302 merged",
			});
			vi.setSystemTime(T0 + 140 * MIN);
			await t.mutation(api.tasks.complete, {
				taskId: c,
				callerOrchestrator: "sigma",
				completionNote: "Parallel C finished, PR #9303 merged",
			});
			vi.setSystemTime(T0 + 540 * MIN);
			await t.mutation(api.tasks.complete, {
				taskId: a,
				callerOrchestrator: "sigma",
				completionNote:
					"Attested long closed, PR #9304 merged // attest-session-minutes: 60 \u2014 laptop slept during the afternoon",
			});
			vi.useRealTimers();
			const summary = await t.query(api.tasks.billingSummaryByProject, PERIOD);
			const row = summary.byProject.find((r) => r.project === PROJECT);
			expect(row?.totalMinutes).toBe(120);
			expect(row?.overlapMinutes).toBe(20);
			expect(row?.wallClockMinutes).toBe(100);
			expect(row?.wallClockUnmeasuredTaskCount).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	test("a typed actualMinutes that disagrees with the segments is unmeasured; overlapMinutes is never negative", async () => {
		const t = createT();
		await seedFleetAgents(t, ["sigma"]);
		await t.run(async (ctx) => {
			await insertTaskRow(ctx, {
				title: "typed 90 over a 30 minute segment",
				project: PROJECT,
				assignedTo: "sigma",
				priority: "medium" as const,
				status: "done" as const,
				createdBy: "sigma",
				startedAt: T0,
				completedAt: T0 + 30 * MIN,
				actualMinutes: 90,
				durationSource: "segments" as const,
				workSegments: [{ start: T0, end: T0 + 30 * MIN }],
				createdAt: T0,
				updatedAt: T0 + 30 * MIN,
			});
			await insertTaskRow(ctx, {
				title: "typed 5 over a 30 minute segment",
				project: PROJECT,
				assignedTo: "sigma",
				priority: "medium" as const,
				status: "done" as const,
				createdBy: "sigma",
				startedAt: T0 + 60 * MIN,
				completedAt: T0 + 90 * MIN,
				actualMinutes: 5,
				durationSource: "segments" as const,
				workSegments: [{ start: T0 + 60 * MIN, end: T0 + 90 * MIN }],
				createdAt: T0,
				updatedAt: T0 + 90 * MIN,
			});
		});
		const summary = await t.query(api.tasks.billingSummaryByProject, PERIOD);
		const row = summary.byProject.find((r) => r.project === PROJECT);
		// Contract (c): the typed 90 sits ABOVE its 30 minute segment and never
		// raises it (30 bills); the typed 5 sits below its segment and caps it (5).
		expect(row?.totalMinutes).toBe(35);
		expect(row?.wallClockUnmeasuredTaskCount).toBe(2);
		expect(row?.overlapMinutes).toBe(0);
		expect(row?.wallClockMinutes).toBe(35);
		for (const r of summary.byProject) {
			expect(r.overlapMinutes).toBeGreaterThanOrEqual(0);
		}
	});
});

describe("Minos REVISE #1909 B3 — a review ping-pong is not parallel work", () => {
	const seedRow = async (
		t: T,
		row: {
			title: string;
			assignedTo: string;
			lastAssignedTo?: string;
			segments: Array<{ start: number; end: number }>;
			minutes: number;
		},
	) =>
		await t.run(async (ctx) =>
			insertTaskRow(ctx, {
				title: row.title,
				project: PROJECT,
				assignedTo: row.assignedTo,
				...(row.lastAssignedTo !== undefined
					? { lastAssignedTo: row.lastAssignedTo }
					: {}),
				priority: "medium" as const,
				status: "done" as const,
				createdBy: "sigma",
				startedAt: row.segments[0].start,
				completedAt: row.segments[row.segments.length - 1].end,
				actualMinutes: row.minutes,
				durationSource: "segments" as const,
				workSegments: row.segments,
				createdAt: T0,
				updatedAt: T0 + 60 * MIN,
			}),
		);

	test("P3: X worked by sigma 09:00-09:30 then reassigned to minos 09:30-10:00, minos Y 09:00-09:30: overlapMinutes is 0", async () => {
		const t = createT();
		await seedFleetAgents(t, ["sigma", "minos"]);
		await seedRow(t, {
			title: "X ping-pong",
			assignedTo: "minos",
			lastAssignedTo: "sigma",
			segments: [
				{ start: T0, end: T0 + 30 * MIN },
				{ start: T0 + 30 * MIN, end: T0 + 60 * MIN },
			],
			minutes: 60,
		});
		await seedRow(t, {
			title: "Y minos",
			assignedTo: "minos",
			segments: [{ start: T0, end: T0 + 30 * MIN }],
			minutes: 30,
		});
		const summary = await t.query(api.tasks.billingSummaryByProject, PERIOD);
		const row = summary.byProject.find((r) => r.project === PROJECT);
		expect(row?.totalMinutes).toBe(90);
		expect(row?.overlapMinutes).toBe(0);
		expect(row?.wallClockMinutes).toBe(90);
		expect(row?.wallClockUnmeasuredTaskCount).toBe(1);
	});

	test("P4 control: two never-reassigned tasks of one assignee really in parallel still show overlapMinutes 40", async () => {
		const t = createT();
		await seedFleetAgents(t, ["minos"]);
		for (const title of ["Y1", "Y2"]) {
			await seedRow(t, {
				title,
				assignedTo: "minos",
				segments: [{ start: T0, end: T0 + 40 * MIN }],
				minutes: 40,
			});
		}
		const summary = await t.query(api.tasks.billingSummaryByProject, PERIOD);
		const row = summary.byProject.find((r) => r.project === PROJECT);
		expect(row?.totalMinutes).toBe(80);
		expect(row?.overlapMinutes).toBe(40);
		expect(row?.wallClockMinutes).toBe(40);
		expect(row?.wallClockUnmeasuredTaskCount).toBe(0);
	});
});

describe("a hand-typed duration on the close path is still refused", () => {
	test("complete takes no duration argument: a typed actualMinutes is refused, the derived 30 stands", async () => {
		vi.useFakeTimers();
		try {
			const t = createT();
			await seedFleetAgents(t, ["sigma"]);
			await seedConfig(t, 1);
			vi.setSystemTime(T0);
			const id = await newTask(t, "Typed duration attempt");
			await t.mutation(api.tasks.start, {
				taskId: id,
				callerOrchestrator: "sigma",
			});
			vi.setSystemTime(T0 + 30 * MIN);
			await expect(
				t.mutation(api.tasks.complete, {
					taskId: id,
					callerOrchestrator: "sigma",
					completionNote: "Typed duration attempt, PR #9103 merged",
					// biome-ignore lint/suspicious/noExplicitAny: the point is an argument the validator must refuse
					...({ actualMinutes: 9999 } as any),
				}),
			).rejects.toThrow();
			expect((await t.query(api.tasks.get, { taskId: id }))?.status).toBe(
				"in_progress",
			);
			await t.mutation(api.tasks.complete, {
				taskId: id,
				callerOrchestrator: "sigma",
				completionNote: "Typed duration attempt, PR #9103 merged",
			});
			expect(
				(await t.query(api.tasks.get, { taskId: id }))?.actualMinutes,
			).toBe(30);
		} finally {
			vi.useRealTimers();
		}
	});
});
