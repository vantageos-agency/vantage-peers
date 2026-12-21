/// <reference types="vite/client" />
/**
 * convex/__tests__/billingAttestationContract.test.ts
 *
 * Pi's ruling on #1921, contract (c). billingSummaryByProject bills, per task:
 *   - its CLOSED work segments clipped to the period;
 *   - no closed segment at all: its stored actualMinutes (legacy fallback);
 *   - an actualMinutes attestation LOWER than the clipped segment sum CAPS it;
 *     an attestation at or above the sum never raises it. An open segment is
 *     not work, and nothing is ever rounded up to be safe.
 * Three pinned poles, each with its mirror.
 */

import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { api } from "../_generated/api";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") && !path.includes("search") && !path.includes("backfill"),
	),
);

const createT = () =>
	convexTest(schema, modules).withIdentity({ subject: "test-service-account-user-id" });
type T = ReturnType<typeof createT>;

const at = (month: number, day: number, hour = 0, minute = 0) =>
	Date.UTC(2026, month - 1, day, hour, minute);
const PERIOD = { startDate: at(9, 1), endDate: at(10, 1) - 1 };

type Segment = { start: number; end?: number };

async function seedDone(
	t: T,
	row: { completedAt: number; actualMinutes?: number; workSegments?: Segment[] },
) {
	await t.run(async (ctx) =>
		ctx.db.insert("tasks", {
			title: "Billed work",
			assignedTo: "sigma",
			priority: "medium" as const,
			status: "done" as const,
			project: "p",
			completedAt: row.completedAt,
			actualMinutes: row.actualMinutes,
			workSegments: row.workSegments,
			createdBy: "sigma",
			createdAt: row.completedAt - 1000,
			updatedAt: row.completedAt,
		}),
	);
}

async function rowOf(t: T) {
	const r = await t.query(api.tasks.billingSummaryByProject, PERIOD);
	return {
		row: r.byProject.find((x) => x.project === "p"),
		noTimeCount: "noTimeCount" in r ? r.noTimeCount : 0,
	};
}

describe("contract (c): the segments bill, the attestation only ever lowers", () => {
	test("P1 a task with no closed segment falls back to its actualMinutes", async () => {
		const t = createT();
		await seedDone(t, { completedAt: at(9, 10), actualMinutes: 45 });
		const { row, noTimeCount } = await rowOf(t);
		expect(row?.totalMinutes).toBe(45);
		expect(row?.taskCount).toBe(1);
		expect(row?.legacyTaskCount).toBe(1);
		expect(row?.legacyMinutes).toBe(45);
		expect(noTimeCount).toBe(0);
	});

	test("P1 mirror: no segment and no actualMinutes bills nothing and is listed in noTime", async () => {
		const t = createT();
		await seedDone(t, { completedAt: at(9, 10) });
		const { row, noTimeCount } = await rowOf(t);
		expect(row?.totalMinutes ?? 0).toBe(0);
		expect(noTimeCount).toBe(1);
	});

	test("P1 mirror: a fallback task completed outside the period is not billed in it", async () => {
		const t = createT();
		await seedDone(t, { completedAt: at(10, 10), actualMinutes: 45 });
		const { row } = await rowOf(t);
		expect(row?.totalMinutes ?? 0).toBe(0);
	});

	test("P1 an open segment alone is not work: the task falls back to its attestation", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(9, 12),
			actualMinutes: 20,
			workSegments: [{ start: at(9, 12, 8) }],
		});
		const { row } = await rowOf(t);
		expect(row?.totalMinutes).toBe(20);
	});

	test("P2 an attestation below the clipped segment sum caps it", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(9, 12),
			actualMinutes: 60,
			workSegments: [{ start: at(9, 12, 0), end: at(9, 12, 9) }], // 540 min
		});
		const { row } = await rowOf(t);
		expect(row?.totalMinutes).toBe(60);
	});

	test("P2 the cap applies to the whole task, then is split: a clipped period bills its share", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(9, 2),
			actualMinutes: 100,
			// 120 min in all, 90 inside September: the whole task is capped to 100,
			// September holds 90/120 of it = 75.
			workSegments: [{ start: at(8, 31, 23, 30), end: at(9, 1, 1, 30) }],
		});
		const { row } = await rowOf(t);
		expect(row?.totalMinutes).toBe(75);
	});

	test("P3 an attestation above the segment sum does not raise it", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(9, 12),
			actualMinutes: 500,
			workSegments: [{ start: at(9, 12, 8), end: at(9, 12, 8, 30) }],
		});
		const { row } = await rowOf(t);
		expect(row?.totalMinutes).toBe(30);
	});

	test("P3 an attestation equal to the segment sum bills exactly that", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(9, 12),
			actualMinutes: 30,
			workSegments: [{ start: at(9, 12, 8), end: at(9, 12, 8, 30) }],
		});
		const { row } = await rowOf(t);
		expect(row?.totalMinutes).toBe(30);
	});

	test("P3 no attestation: the segment sum stands", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(9, 12),
			workSegments: [{ start: at(9, 12, 8), end: at(9, 12, 8, 30) }],
		});
		const { row } = await rowOf(t);
		expect(row?.totalMinutes).toBe(30);
	});

	test("P3 an attestation above the whole task's sum does not raise a clipped period", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(9, 2),
			actualMinutes: 500,
			workSegments: [{ start: at(8, 31, 23, 30), end: at(9, 1, 1, 30) }],
		});
		const { row } = await rowOf(t);
		expect(row?.totalMinutes).toBe(90);
	});
});

const OCT = { startDate: at(10, 1), endDate: at(11, 1) - 1 };
const NOV = { startDate: at(11, 1), endDate: at(12, 1) - 1 };

async function minutesIn(t: T, period: { startDate: number; endDate: number }): Promise<number> {
	const r = await t.query(api.tasks.billingSummaryByProject, period);
	return r.byProject.find((x) => x.project === "p")?.totalMinutes ?? 0;
}

describe("contract (c): the attestation caps the task as a whole, then is split across periods", () => {
	const twoMonths: Segment[] = [
		{ start: at(9, 10, 10), end: at(9, 10, 11) }, // 60 min in September
		{ start: at(10, 10, 10), end: at(10, 10, 11) }, // 60 min in October
	];

	test("XP1 Sep 60 + Oct 60 attested 90: September 45, October 45, sum 90", async () => {
		const t = createT();
		await seedDone(t, { completedAt: at(10, 11), actualMinutes: 90, workSegments: twoMonths });
		const sep = await minutesIn(t, PERIOD);
		const oct = await minutesIn(t, OCT);
		expect(sep).toBe(45);
		expect(oct).toBe(45);
		expect(sep + oct).toBe(90);
	});

	test("XP2 the same task attested 150 (above 120): September 60, October 60, no raise", async () => {
		const t = createT();
		await seedDone(t, { completedAt: at(10, 11), actualMinutes: 150, workSegments: twoMonths });
		expect(await minutesIn(t, PERIOD)).toBe(60);
		expect(await minutesIn(t, OCT)).toBe(60);
	});

	test("XP1 mirror: no attestation, the factor is 1", async () => {
		const t = createT();
		await seedDone(t, { completedAt: at(10, 11), workSegments: twoMonths });
		expect(await minutesIn(t, PERIOD)).toBe(60);
		expect(await minutesIn(t, OCT)).toBe(60);
	});

	test("XP3 three uneven periods never sum above the attested total", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(11, 11),
			actualMinutes: 100,
			workSegments: [
				{ start: at(9, 10, 10), end: at(9, 10, 11) }, // 60
				{ start: at(10, 10, 10), end: at(10, 10, 10, 30) }, // 30
				{ start: at(11, 10, 10), end: at(11, 10, 10, 30) }, // 30
			],
		});
		const parts = [
			await minutesIn(t, PERIOD),
			await minutesIn(t, OCT),
			await minutesIn(t, NOV),
		];
		expect(parts).toEqual([50, 25, 25]);
		expect(parts.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(100);
	});

	test("XP4 the whole sum leaves out a segment held back by the ceiling", async () => {
		const t = createT();
		await t.run(async (ctx) => {
			await ctx.db.insert("taskClosureConfig", {
				key: "billingSegmentCeilingMinutes",
				value: ["300"],
				updatedAt: at(9, 1),
			});
		});
		await seedDone(t, {
			completedAt: at(10, 11),
			actualMinutes: 90,
			workSegments: [
				{ start: at(9, 10, 10), end: at(9, 10, 11) }, // 60, billed
				{ start: at(9, 11, 0), end: at(9, 11, 12) }, // 720, held back
				{ start: at(10, 10, 10), end: at(10, 10, 11) }, // 60, billed
			],
		});
		expect(await minutesIn(t, PERIOD)).toBe(45);
		expect(await minutesIn(t, OCT)).toBe(45);
	});
});
