/// <reference types="vite/client" />
/**
 * convex/__tests__/billingSummarySegments.test.ts
 *
 * Task k17d4e09m026jvsmpgv2bmn00s8hh68z. billingSummaryByProject bills CLOSED
 * work segments clipped to the requested period. The start-to-end span of a
 * task (completedAt - startedAt, or actualMinutes) is never billed. A segment
 * longer than the configured ceiling is reported in toCorrect, never summed.
 * A done task with no closed segment is reported in noTime, never summed as 0.
 */

import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { seedAgents } from "../../tests/lib/agentIdOf";
import { api } from "../_generated/api";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") && !path.includes("search") && !path.includes("backfill"),
	),
);

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
const SERVICE_ACCOUNT = "test-service-account-user-id";
const asService = (t: T) => t.withIdentity({ subject: SERVICE_ACCOUNT });
const asMember = (t: T, orgSlug: string) =>
	t.withIdentity({
		subject: `member-of-${orgSlug}`,
		organizationId: orgSlug,
		org_id: testClerkOrgId(orgSlug),
		organizationSlug: orgSlug,
	} as Parameters<T["withIdentity"]>[0]);

const MIN = 60_000;
const at = (month: number, day: number, hour = 0, minute = 0) =>
	Date.UTC(2026, month - 1, day, hour, minute);
// September 2026, both bounds inclusive.
const PERIOD = { startDate: at(9, 1), endDate: at(10, 1) - 1 };
const CEILING_KEY = "billingSegmentCeilingMinutes";

type Segment = { start: number; end?: number };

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
	await seedAgents(t, roster.map((name) => [slug, name] as [string, string]));
}

async function seedDone(
	t: T,
	row: {
		project?: string;
		completedAt: number;
		workSegments?: Segment[];
		startedAt?: number;
		actualMinutes?: number;
		durationSource?: "segments" | "legacy";
		orgId?: string;
	},
) {
	return await t.run(async (ctx) =>
		ctx.db.insert("tasks", {
			title: "Billed work",
			assignedTo: "sigma",
			priority: "medium" as const,
			status: "done" as const,
			project: row.project ?? "p",
			completedAt: row.completedAt,
			startedAt: row.startedAt,
			actualMinutes: row.actualMinutes,
			durationSource: row.durationSource,
			workSegments: row.workSegments,
			createdBy: "sigma",
			createdAt: row.completedAt - 1000,
			updatedAt: row.completedAt,
			...(row.orgId !== undefined
				? { orgId: row.orgId, clerkOrgId: testClerkOrgId(row.orgId) }
				: {}),
		}),
	);
}

async function setCeiling(t: T, value: string[]) {
	await t.run(async (ctx) => {
		await ctx.db.insert("taskClosureConfig", {
			key: CEILING_KEY,
			value,
			updatedAt: Date.now(),
		});
	});
}

type TaskRef = { taskId: string; assignedTo: string; project: string; completedAt: number };
// The typed-empty answer to a caller with no organisation omits the segment
// fields; every caller below has one, so they are all present.
type Summary = {
	byProject: {
		project: string;
		totalMinutes: number;
		taskCount: number;
		legacyTaskCount: number;
		legacyMinutes: number;
	}[];
	segmentCeilingMinutes?: number | null;
	toCorrect?: {
		taskId: string;
		project: string;
		segmentStart: number;
		segmentEnd: number;
		rawMinutes: number;
	}[];
	toCorrectTruncated?: boolean;
	noTimeCount?: number;
	noTimeTasks?: TaskRef[];
	noTimeTasksTruncated?: boolean;
};

const summary = async (t: T, extra: { project?: string } = {}): Promise<Summary> =>
	(await asService(t).query(api.tasks.billingSummaryByProject, {
		...PERIOD,
		...extra,
	})) as Summary;
const memberSummary = async (t: T, orgSlug: string): Promise<Summary> =>
	(await asMember(t, orgSlug).query(api.tasks.billingSummaryByProject, PERIOD)) as Summary;
const minutesOf = (r: Summary, p: string) =>
	r.byProject.find((x) => x.project === p)?.totalMinutes;

describe("billingSummaryByProject bills closed segments clipped to the period", () => {
	test("(a) a task opened in July and closed in September bills only its September segment", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(9, 15, 12),
			startedAt: at(7, 10, 9),
			actualMinutes: 99_999,
			durationSource: "segments",
			workSegments: [
				{ start: at(7, 10, 9), end: at(7, 10, 11) }, // 120 min in July
				{ start: at(9, 15, 10), end: at(9, 15, 11, 30) }, // 90 min in September
			],
		});
		const r = await summary(t);
		expect(minutesOf(r, "p")).toBe(90);
		expect(r.byProject[0].taskCount).toBe(1);
	});

	test("(a2) the span of the task is never billed", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(9, 20),
			startedAt: at(8, 1),
			actualMinutes: 50_000,
			durationSource: "segments",
			workSegments: [{ start: at(9, 5, 9), end: at(9, 5, 9, 10) }],
		});
		const r = await summary(t);
		expect(minutesOf(r, "p")).toBe(10);
	});

	test("(b) a segment crossing the period start is clipped to it", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(9, 3),
			durationSource: "segments",
			workSegments: [{ start: at(8, 31, 23, 30), end: at(9, 1, 0, 30) }],
		});
		const r = await summary(t);
		expect(minutesOf(r, "p")).toBe(30);
	});

	test("(b2) a segment crossing the period end is clipped to it", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(10, 2),
			durationSource: "segments",
			workSegments: [{ start: at(9, 30, 23, 0), end: at(10, 1, 1, 0) }],
		});
		const r = await summary(t);
		// endDate is inclusive and sits 1 ms before October: 60 minutes less 1 ms.
		expect(minutesOf(r, "p")).toBeCloseTo(60, 3);
		expect(minutesOf(r, "p")).toBe(60 - 1 / 60_000);
	});

	test("(c) a task completed after endDate with a segment inside the period is counted", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(10, 5),
			durationSource: "segments",
			workSegments: [
				{ start: at(9, 20, 10), end: at(9, 20, 12) }, // 120 min inside
				{ start: at(10, 3, 10), end: at(10, 3, 13) }, // outside, not billed here
			],
		});
		const r = await summary(t);
		expect(minutesOf(r, "p")).toBe(120);
		expect(r.byProject[0].taskCount).toBe(1);
		// completed outside the period: says nothing about this period's noTime
		expect(r.noTimeCount).toBe(0);
	});

	test("(c2) a task with segments only outside the period adds no minutes and no task", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(10, 5),
			durationSource: "segments",
			workSegments: [{ start: at(10, 3, 10), end: at(10, 3, 13) }],
		});
		const r = await summary(t);
		expect(r.byProject.find((x) => x.project === "p")?.taskCount ?? 0).toBe(0);
		expect(minutesOf(r, "p") ?? 0).toBe(0);
	});

	test("(d) a legacy task with actualMinutes and no segment bills its actualMinutes (contract c)", async () => {
		const t = createT();
		await seedDone(t, {
			project: "legacy-p",
			completedAt: at(9, 10),
			startedAt: at(9, 10) - 300 * MIN,
			actualMinutes: 300,
			durationSource: "legacy",
		});
		const r = await summary(t);
		expect(minutesOf(r, "legacy-p")).toBe(300);
		expect(r.noTimeCount).toBe(0);
	});

	test("(d1) a done task with no segment and no actualMinutes is listed in noTime, never summed as 0", async () => {
		const t = createT();
		const id = await seedDone(t, {
			project: "legacy-p",
			completedAt: at(9, 10),
			durationSource: "legacy",
		});
		const r = await summary(t);
		expect(minutesOf(r, "legacy-p") ?? 0).toBe(0);
		expect(r.noTimeCount).toBe(1);
		expect(r.noTimeTasks).toEqual([
			{ taskId: id, assignedTo: "sigma", project: "legacy-p", completedAt: at(9, 10) },
		]);
		expect(r.noTimeTasksTruncated).toBe(false);
	});

	test("(d2) legacy minutes are billed beside the segment minutes and reported as their part", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(9, 10),
			actualMinutes: 300,
			durationSource: "legacy",
		});
		await seedDone(t, {
			completedAt: at(9, 11),
			durationSource: "segments",
			actualMinutes: 15,
			workSegments: [{ start: at(9, 11, 8), end: at(9, 11, 8, 15) }],
		});
		const r = await summary(t);
		const row = r.byProject.find((x) => x.project === "p");
		expect(row?.totalMinutes).toBe(315);
		expect(row?.taskCount).toBe(2);
		expect(row?.legacyTaskCount).toBe(1);
		expect(row?.legacyMinutes).toBe(300);
	});

	test("(d3) noTime is bounded and says so when it is cut", async () => {
		const t = createT();
		await t.run(async (ctx) => {
			for (let i = 0; i < 205; i++) {
				await ctx.db.insert("tasks", {
					title: `nt-${i}`,
					assignedTo: "sigma",
					priority: "low" as const,
					status: "done" as const,
					project: "p",
					completedAt: at(9, 10) + i,
					createdBy: "sigma",
					createdAt: at(9, 9),
					updatedAt: at(9, 10),
				});
			}
		});
		const r = await summary(t);
		expect(r.noTimeCount).toBe(205);
		expect(r.noTimeTasks?.length).toBe(200);
		expect(r.noTimeTasksTruncated).toBe(true);
	});
});

describe("billingSummaryByProject ceiling is configuration data", () => {
	test("(e) with a ceiling row, a longer segment is not summed and is listed in toCorrect", async () => {
		const t = createT();
		await setCeiling(t, ["480"]);
		const id = await seedDone(t, {
			completedAt: at(9, 12),
			durationSource: "segments",
			workSegments: [
				{ start: at(9, 11, 6), end: at(9, 11, 16) }, // 600 min > 480
				{ start: at(9, 12, 8), end: at(9, 12, 9) }, // 60 min
			],
		});
		const r = await summary(t);
		expect(r.segmentCeilingMinutes).toBe(480);
		expect(minutesOf(r, "p")).toBe(60);
		expect(r.toCorrect).toEqual([
			{
				taskId: id,
				project: "p",
				segmentStart: at(9, 11, 6),
				segmentEnd: at(9, 11, 16),
				rawMinutes: 600,
			},
		]);
		expect(r.toCorrectTruncated).toBe(false);
		// the task has closed segments: it is not a noTime task
		expect(r.noTimeCount).toBe(0);
	});

	test("(e2) a segment exactly at the ceiling is summed", async () => {
		const t = createT();
		await setCeiling(t, ["480"]);
		await seedDone(t, {
			completedAt: at(9, 12),
			durationSource: "segments",
			workSegments: [{ start: at(9, 12, 0), end: at(9, 12, 8) }],
		});
		const r = await summary(t);
		expect(minutesOf(r, "p")).toBe(480);
		expect(r.toCorrect).toEqual([]);
	});

	test("(e3) the ceiling applies to the raw segment, not to its clipped part", async () => {
		const t = createT();
		await setCeiling(t, ["480"]);
		await seedDone(t, {
			completedAt: at(9, 3),
			durationSource: "segments",
			// 12 h raw, 1 h inside September
			workSegments: [{ start: at(8, 31, 13), end: at(9, 1, 1) }],
		});
		const r = await summary(t);
		expect(minutesOf(r, "p") ?? 0).toBe(0);
		expect(r.toCorrect?.[0]?.rawMinutes).toBe(720);
	});

	test("(e4) toCorrect is bounded and says so when it is cut", async () => {
		const t = createT();
		await setCeiling(t, ["10"]);
		await t.run(async (ctx) => {
			for (let i = 0; i < 205; i++) {
				await ctx.db.insert("tasks", {
					title: `long-${i}`,
					assignedTo: "sigma",
					priority: "low" as const,
					status: "done" as const,
					project: "p",
					completedAt: at(9, 10) + i,
					workSegments: [{ start: at(9, 9, 0), end: at(9, 9, 1) }],
					durationSource: "segments" as const,
					createdBy: "sigma",
					createdAt: at(9, 9),
					updatedAt: at(9, 10),
				});
			}
		});
		const r = await summary(t);
		expect(r.toCorrect?.length).toBe(200);
		expect(r.toCorrectTruncated).toBe(true);
	});

	test("(f) with no ceiling row the response says null and flags nothing", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(9, 12),
			durationSource: "segments",
			workSegments: [{ start: at(9, 11, 6), end: at(9, 11, 16) }],
		});
		const r = await summary(t);
		expect(r.segmentCeilingMinutes).toBeNull();
		expect(r.toCorrect).toEqual([]);
		expect(r.toCorrectTruncated).toBe(false);
		expect(minutesOf(r, "p")).toBe(600);
	});

	test("(f2) a non-numeric or non-positive ceiling is read as absent", async () => {
		for (const bad of [["abc"], ["0"], ["-5"], []]) {
			const t = createT();
			await setCeiling(t, bad);
			await seedDone(t, {
				completedAt: at(9, 12),
				durationSource: "segments",
				workSegments: [{ start: at(9, 11, 6), end: at(9, 11, 16) }],
			});
			const r = await summary(t);
			expect(r.segmentCeilingMinutes).toBeNull();
			expect(r.toCorrect).toEqual([]);
			expect(minutesOf(r, "p")).toBe(600);
		}
	});
});

describe("billingSummaryByProject open segments and tenants", () => {
	test("(h) an open segment is not summed", async () => {
		const t = createT();
		await seedDone(t, {
			completedAt: at(9, 12),
			durationSource: "segments",
			workSegments: [
				{ start: at(9, 11, 8), end: at(9, 11, 8, 30) },
				{ start: at(9, 12, 8) },
			],
		});
		const r = await summary(t);
		expect(minutesOf(r, "p")).toBe(30);
	});

	test("(h2) a done task whose only segment is open and has no actualMinutes is a noTime task", async () => {
		const t = createT();
		const id = await seedDone(t, {
			completedAt: at(9, 12),
			durationSource: "segments",
			workSegments: [{ start: at(9, 12, 8) }],
		});
		const r = await summary(t);
		expect(minutesOf(r, "p") ?? 0).toBe(0);
		expect(r.noTimeTasks?.map((x) => x.taskId)).toEqual([id]);
	});

	test("(g) tenant: a member sums only its own organisation's segments", async () => {
		const t = createT();
		await seedOrg(t, "org-a", ["sigma"]);
		await seedOrg(t, "org-b", ["sigma"]);
		await seedDone(t, {
			project: "pa",
			orgId: "org-a",
			completedAt: at(9, 12),
			durationSource: "segments",
			workSegments: [{ start: at(9, 12, 8), end: at(9, 12, 9) }],
		});
		await seedDone(t, {
			project: "pb",
			orgId: "org-b",
			completedAt: at(9, 12),
			durationSource: "segments",
			workSegments: [{ start: at(9, 12, 8), end: at(9, 12, 12) }],
		});
		// org-b's task closed after the period, segment inside it: still org-b's
		await seedDone(t, {
			project: "pb",
			orgId: "org-b",
			completedAt: at(10, 4),
			durationSource: "segments",
			workSegments: [{ start: at(9, 20, 8), end: at(9, 20, 18) }],
		});
		// org-b's task with no segment must not appear in org-a's noTime
		await seedDone(t, { project: "pb", orgId: "org-b", completedAt: at(9, 13) });
		const r = await memberSummary(t, "org-a");
		expect(r.byProject.map((p) => [p.project, p.totalMinutes])).toEqual([["pa", 60]]);
		expect(r.noTimeCount).toBe(0);
		expect(r.noTimeTasks).toEqual([]);
	});

	test("(g2) tenant: a member's task closed after the period is counted through the member branch", async () => {
		const t = createT();
		await seedOrg(t, "org-a", ["sigma"]);
		await seedDone(t, {
			project: "pa",
			orgId: "org-a",
			completedAt: at(10, 4),
			durationSource: "segments",
			workSegments: [{ start: at(9, 20, 8), end: at(9, 20, 10) }],
		});
		const r = await memberSummary(t, "org-a");
		expect(r.byProject.map((p) => [p.project, p.totalMinutes])).toEqual([["pa", 120]]);
	});

	test("(g3) the project filter still applies", async () => {
		const t = createT();
		await seedDone(t, {
			project: "alpha",
			completedAt: at(9, 12),
			durationSource: "segments",
			workSegments: [{ start: at(9, 12, 8), end: at(9, 12, 9) }],
		});
		await seedDone(t, {
			project: "beta",
			completedAt: at(9, 12),
			durationSource: "segments",
			workSegments: [{ start: at(9, 12, 8), end: at(9, 12, 10) }],
		});
		const r = await summary(t, { project: "beta" });
		expect(r.byProject.map((p) => [p.project, p.totalMinutes])).toEqual([["beta", 120]]);
	});
});
