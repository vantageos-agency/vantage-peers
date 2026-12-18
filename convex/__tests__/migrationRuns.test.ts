/// <reference types="vite/client" />
//
// migrationRuns — a prod migration is observable at any moment and resumable after a
// crash (task k179smk9ssqq37y3fw69t80gdh8fvqqv). Poles:
//   CRASH+RESUME   a run killed after N pages resumes from its stored cursor and does
//                  not re-examine the first N pages (the counters would overshoot).
//   SUM            the counters of the finished run equal the dry-run inventory taken
//                  by the caller-walked entry point on the same data.
//   STATUS         the status query is correct mid-run (progress, percent, rows/min,
//                  ETA, cursor) and at the end.
//   ATOMIC         a page that throws leaves the counters where the data is: the
//                  status never runs ahead of the writes. The run is marked failed
//                  with the error, and a resume finishes it.
//   SELF-DRIVING   a started run drives itself through the scheduler; a driver that
//                  hits a throwing page marks the run failed instead of dying silently.
//   BOTH           the same helper serves backfill_org_stamp and
//                  clerkOrgIdCoverage:backfill.
// Hermetic. Fictitious identifiers only.

import type { FunctionReturnType } from "convex/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { internal } from "../_generated/api";
import { STALL_AFTER_MS } from "../lib/migrationRun";
import { TABLE_ORDER } from "../migrations/backfill_org_stamp";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")),
);
const createT = () => convexTest({ schema, modules });
type T = ReturnType<typeof createT>;

const STAMP = internal.migrations.backfill_org_stamp;
// One page of a tracked org-stamp run: the same registered door as the caller-walked walk.
const stampPage = async (
	t: T,
	args: { runId: string; epoch: number },
): Promise<{ state: string; table: string | null; examined: number }> => {
	const r = await t.mutation(STAMP.run, { tracked: args });
	if (r.tracked === undefined) throw new Error("no tracked result");
	return r.tracked;
};
const COVERAGE = internal.migrations.clerkOrgIdCoverage;
const RUNS = internal.migrations.migrationRuns;
const NOW = 1_700_000_000_000;
const T0 = 1_800_000_000_000;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(T0);
});
afterEach(() => {
	vi.useRealTimers();
});

type Inventory = Record<
	string,
	{
		examined: number;
		alreadyDone: number;
		toWrite: number;
		undecidable: number;
		skipped: number;
	}
>;

// The caller-walked, dry-run inventory: what an operator reads today.
async function stampInventory(t: T): Promise<Inventory> {
	const out: Inventory = {};
	let table: (typeof TABLE_ORDER)[number] | null = TABLE_ORDER[0];
	let cursor: string | null = null;
	let guard = 0;
	while (table !== null) {
		if (++guard > 200) throw new Error("walk did not terminate");
		const r: FunctionReturnType<typeof STAMP.run> = await t.mutation(
			STAMP.run,
			{ table, dryRun: true, cursor, pageSize: 2 },
		);
		const o = (out[table] ??= {
			examined: 0,
			alreadyDone: 0,
			toWrite: 0,
			undecidable: 0,
			skipped: 0,
		});
		o.examined += r.examined;
		o.alreadyDone += r.alreadyStamped;
		o.toWrite += r.toStampOrg + r.toStampFleet;
		o.undecidable += r.undecidable;
		o.skipped += r.oversize;
		table = r.nextTable;
		cursor = r.nextCursor;
	}
	return out;
}

async function seedStamp(t: T) {
	await t.run(async (ctx) => {
		const mapping = (slug: string, isActive: boolean, operator: boolean) =>
			ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [],
				scopes: [],
				displayName: slug,
				isActive,
				createdAt: NOW,
				...(operator ? { orgKind: "operator" as const } : {}),
			});
		await mapping("fleet-org", true, true);
		await mapping("acme-hr", true, false);
		await mapping("dormant", false, false);
		const agent = (name: string, orgSlug: string) =>
			ctx.db.insert("agents", {
				orgSlug,
				clerkOrgId: testClerkOrgId(orgSlug),
				name,
				normalizedName: name.toLowerCase(),
				isActive: true,
				createdAt: NOW,
			});
		await agent("sigma", "fleet-org");
		await agent("nadia", "acme-hr");
		await agent("twin", "fleet-org");
		await agent("twin", "acme-hr");
		await agent("ghost", "dormant");
		// 8 missions: 2 fleet, 2 org, 1 unknown, 1 ambiguous, 1 unmapped, 1 already stamped.
		const mission = (createdBy: string, orgId?: string) =>
			ctx.db.insert("missions", {
				name: `m-${createdBy}`,
				project: "p",
				status: "execute" as const,
				priority: "medium" as const,
				pilot: "x",
				agents: [],
				createdBy,
				...(orgId === undefined ? {} : { orgId }),
				createdAt: NOW,
				updatedAt: NOW,
			});
		await mission("sigma");
		await mission("nadia");
		await mission("sigma");
		await mission("nadia");
		await mission("stranger");
		await mission("twin");
		await mission("ghost");
		await mission("sigma", "keep-org");
		for (const from of ["sigma", "nadia", "stranger"]) {
			await ctx.db.insert("messages", {
				from,
				channel: "c",
				content: "hi",
				createdAt: NOW,
			});
		}
		for (const createdBy of ["sigma", "nadia", "stranger"]) {
			await ctx.db.insert("tasks", {
				title: "t",
				assignedTo: "x",
				priority: "medium" as const,
				status: "todo" as const,
				createdBy,
				createdAt: NOW,
				updatedAt: NOW,
			});
		}
	});
}

const setOperatorActive = (t: T, isActive: boolean) =>
	t.run(async (ctx) => {
		const op = await ctx.db
			.query("client_org_mapping")
			.collect()
			.then((rows) => rows.find((r) => r.orgKind === "operator"));
		if (op === undefined) throw new Error("no operator mapping seeded");
		await ctx.db.patch(op._id, { isActive });
	});

type Status = NonNullable<FunctionReturnType<typeof RUNS.status>>;
const byTable = (s: Status, table: string) => {
	const row = s.tables.find((x) => x.table === table);
	if (row === undefined) throw new Error(`no table ${table} in status`);
	return row;
};

function expectSumsEqual(s: Status, inv: Inventory) {
	for (const [table, want] of Object.entries(inv)) {
		const got = byTable(s, table);
		expect({ table, ...pick(got) }).toEqual({ table, ...want });
		expect(got.done).toBe(true);
	}
}
const pick = (g: {
	examined: number;
	alreadyDone: number;
	toWrite: number;
	undecidable: number;
	skipped: number;
}) => ({
	examined: g.examined,
	alreadyDone: g.alreadyDone,
	toWrite: g.toWrite,
	undecidable: g.undecidable,
	skipped: g.skipped,
});

async function stepToEnd(t: T, runId: string, epoch: number) {
	for (let i = 0; i < 100; i++) {
		const r = await stampPage(t, { runId, epoch });
		if (r.state !== "continue") return r;
	}
	throw new Error("run did not terminate");
}

describe("migrationRuns: backfill_org_stamp", () => {
	test("CRASH+RESUME: killed after 3 pages, the resume does not re-examine them; SUM equals the dry-run inventory; STATUS right mid-run and at the end", async () => {
		const t = createT();
		await seedStamp(t);
		const inv = await stampInventory(t);
		expect(inv.missions.examined).toBe(8);

		const started = await t.mutation(STAMP.start, {
			dryRun: false,
			pageSize: 2,
			autoDrive: false,
			totals: { missions: 8 },
		});
		vi.setSystemTime(T0 + 60_000);
		for (let i = 0; i < 3; i++) {
			const r = await stampPage(t, {
				runId: started.runId,
				epoch: started.epoch,
			});
			expect(r.state).toBe("continue");
		}

		const mid = await t.query(RUNS.status, { runId: started.runId });
		if (mid === null) throw new Error("status is null mid-run");
		expect(mid.status).toBe("running");
		expect(mid.dryRun).toBe(false);
		const m = byTable(mid, "missions");
		expect(m.examined).toBe(6);
		expect(m.done).toBe(false);
		expect(m.cursor).not.toBeNull();
		expect(m.percent).toBe(75);
		expect(m.rowsPerMin).toBe(6);
		expect(m.etaMs).toBe(20_000);
		expect(byTable(mid, "messages").examined).toBe(0);
		expect(byTable(mid, "messages").percent).toBeNull();

		// The process dies here. Nothing is driving the run any more.
		const resumed = await t.mutation(STAMP.start, {
			resumeRunId: started.runId,
			autoDrive: false,
		});
		expect(resumed.runId).toBe(started.runId);
		expect(resumed.epoch).toBeGreaterThan(started.epoch);

		// The superseded driver is refused: it cannot run beside the new one.
		const zombie = await stampPage(t, {
			runId: started.runId,
			epoch: started.epoch,
		});
		expect(zombie.state).toBe("superseded");

		const first = await stampPage(t, {
			runId: resumed.runId,
			epoch: resumed.epoch,
		});
		expect(first.table).toBe("missions");
		expect(first.examined).toBe(2);
		expect(
			byTable(
				(await t.query(RUNS.status, { runId: started.runId })) as Status,
				"missions",
			).examined,
		).toBe(8);

		const last = await stepToEnd(t, resumed.runId, resumed.epoch);
		expect(last.state).toBe("finished");

		const end = (await t.query(RUNS.status, {
			runId: started.runId,
		})) as Status;
		expect(end.status).toBe("done");
		expectSumsEqual(end, inv);
		expect(byTable(end, "missions").percent).toBe(100);
		expect(byTable(end, "missions").etaMs).toBe(0);
		for (const table of TABLE_ORDER) {
			expect(byTable(end, table).written).toBe(inv[table].toWrite);
		}
		const unstamped = await t.run(
			async (ctx) =>
				(await ctx.db.query("missions").collect()).filter(
					(r) => r.orgId === undefined,
				).length,
		);
		expect(unstamped).toBe(inv.missions.undecidable);
	});

	test("STALLED: a run whose driver died is read as stalled with no live ETA, an hour later; a resume makes it running again and finishes it", async () => {
		const t = createT();
		await seedStamp(t);
		const inv = await stampInventory(t);
		const started = await t.mutation(STAMP.start, {
			dryRun: false,
			pageSize: 2,
			autoDrive: false,
			totals: { missions: 8 },
		});
		vi.setSystemTime(T0 + 60_000);
		for (let i = 0; i < 3; i++) {
			await stampPage(t, { runId: started.runId, epoch: started.epoch });
		}
		// Healthy: just paged, live ETA.
		const live = (await t.query(RUNS.status, {
			runId: started.runId,
		})) as Status;
		expect(live.status).toBe("running");
		expect(live.stalledForMs).toBeNull();
		expect(byTable(live, "missions").etaMs).toBe(20_000);
		// Just inside the threshold: still running.
		vi.setSystemTime(T0 + 60_000 + STALL_AFTER_MS);
		const edge = (await t.query(RUNS.status, {
			runId: started.runId,
		})) as Status;
		expect(edge.status).toBe("running");

		// The driver dies. An hour passes.
		vi.setSystemTime(T0 + 60_000 + 3_600_000);
		const stalled = (await t.query(RUNS.status, {
			runId: started.runId,
		})) as Status;
		expect(stalled.status).toBe("stalled");
		expect(stalled.error).toBeNull();
		expect(stalled.stalledForMs).toBe(3_600_000);
		const m = byTable(stalled, "missions");
		expect(m.examined).toBe(6);
		expect(m.percent).toBe(75);
		expect(m.etaMs).toBeNull();
		expect(m.rowsPerMin).toBeNull();

		// Resume: running again, the zombie is superseded, the run finishes.
		const resumed = await t.mutation(STAMP.start, {
			resumeRunId: started.runId,
		});
		const after = (await t.query(RUNS.status, {
			runId: started.runId,
		})) as Status;
		expect(after.status).toBe("running");
		expect(after.stalledForMs).toBeNull();
		const zombie = await stampPage(t, {
			runId: started.runId,
			epoch: started.epoch,
		});
		expect(zombie.state).toBe("superseded");
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		const end = (await t.query(RUNS.status, {
			runId: started.runId,
		})) as Status;
		expect(resumed.epoch).toBeGreaterThan(started.epoch);
		expect(end.status).toBe("done");
		expectSumsEqual(end, inv);
	});

	test("ATOMIC: a page that throws leaves the counters where the data is; the run is marked failed with the error; a resume finishes it", async () => {
		const t = createT();
		await seedStamp(t);
		const inv = await stampInventory(t);
		const started = await t.mutation(STAMP.start, {
			dryRun: false,
			pageSize: 2,
			autoDrive: false,
		});
		for (let i = 0; i < 2; i++) {
			await stampPage(t, {
				runId: started.runId,
				epoch: started.epoch,
			});
		}
		await setOperatorActive(t, false);
		await expect(
			stampPage(t, { runId: started.runId, epoch: started.epoch }),
		).rejects.toThrow(/operator/);

		const afterThrow = (await t.query(RUNS.status, {
			runId: started.runId,
		})) as Status;
		expect(byTable(afterThrow, "missions").examined).toBe(4);
		const stampedRows = await t.run(
			async (ctx) =>
				(await ctx.db.query("missions").collect()).filter(
					(r) => r.orgId !== undefined,
				).length,
		);
		// 4 rows examined = the data written for 4 rows, no more: 1 pre-stamped + the
		// stampable ones among the first four (sigma, nadia, sigma, nadia).
		expect(stampedRows).toBe(1 + 4);

		await t.mutation(RUNS.fail, {
			runId: started.runId,
			epoch: started.epoch,
			error: "operator org unreadable",
		});
		const failed = (await t.query(RUNS.status, {
			runId: started.runId,
		})) as Status;
		expect(failed.status).toBe("failed");
		expect(failed.error).toContain("operator org unreadable");
		expect(byTable(failed, "missions").examined).toBe(4);

		await setOperatorActive(t, true);
		const resumed = await t.mutation(STAMP.start, {
			resumeRunId: started.runId,
			autoDrive: false,
		});
		const last = await stepToEnd(t, resumed.runId, resumed.epoch);
		expect(last.state).toBe("finished");
		const end = (await t.query(RUNS.status, {
			runId: started.runId,
		})) as Status;
		expect(end.status).toBe("done");
		expect(end.error).toBeNull();
		expectSumsEqual(end, inv);
	});

	test("SELF-DRIVING: a started run finishes through the scheduler with no external walker; a dry run writes nothing", async () => {
		const t = createT();
		await seedStamp(t);
		const inv = await stampInventory(t);

		const dry = await t.mutation(STAMP.start, { dryRun: true, pageSize: 2 });
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		const dryEnd = (await t.query(RUNS.status, { runId: dry.runId })) as Status;
		expect(dryEnd.status).toBe("done");
		expectSumsEqual(dryEnd, inv);
		for (const table of TABLE_ORDER) {
			expect(byTable(dryEnd, table).written).toBe(0);
		}
		const untouched = await t.run(
			async (ctx) =>
				(await ctx.db.query("missions").collect()).filter(
					(r) => r.orgId === undefined,
				).length,
		);
		expect(untouched).toBe(inv.missions.toWrite + inv.missions.undecidable);

		const real = await t.mutation(STAMP.start, { dryRun: false, pageSize: 2 });
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		const end = (await t.query(RUNS.status, { runId: real.runId })) as Status;
		expect(end.status).toBe("done");
		expect(byTable(end, "missions").written).toBe(inv.missions.toWrite);
	});

	test("SELF-DRIVING FAILURE: a driver that meets a throwing page marks the run failed with the error; a resume finishes it", async () => {
		const t = createT();
		await seedStamp(t);
		const inv = await stampInventory(t);
		await setOperatorActive(t, false);

		const started = await t.mutation(STAMP.start, {
			dryRun: false,
			pageSize: 2,
		});
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		const failed = (await t.query(RUNS.status, {
			runId: started.runId,
		})) as Status;
		expect(failed.status).toBe("failed");
		expect(failed.error).toMatch(/operator/);
		expect(byTable(failed, "missions").examined).toBe(0);

		await setOperatorActive(t, true);
		await t.mutation(STAMP.start, { resumeRunId: started.runId });
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		const end = (await t.query(RUNS.status, {
			runId: started.runId,
		})) as Status;
		expect(end.status).toBe("done");
		expectSumsEqual(end, inv);
	});

	test("REFUSED: resuming a finished run, an unknown run, or another migration's run is refused; an unknown run has no status", async () => {
		const t = createT();
		await seedStamp(t);
		const run = await t.mutation(STAMP.start, { dryRun: true, pageSize: 50 });
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		await expect(
			t.mutation(STAMP.start, { resumeRunId: run.runId }),
		).rejects.toThrow(/already done/);
		await expect(
			t.mutation(STAMP.start, { resumeRunId: "no-such-run" }),
		).rejects.toThrow(/not found/);
		await expect(
			t.mutation(COVERAGE.start, { resumeRunId: run.runId }),
		).rejects.toThrow(/belongs to/);
		expect(await t.query(RUNS.status, { runId: "no-such-run" })).toBeNull();
	});
});

describe("migrationRuns: clerkOrgIdCoverage:backfill", () => {
	async function seedCoverage(t: T) {
		await t.run(async (ctx) => {
			const mapping = (slug: string, clerkOrgId?: string) =>
				ctx.db.insert("client_org_mapping", {
					clerkOrgSlug: slug,
					allowedOrchestrators: [],
					scopes: [],
					displayName: slug,
					isActive: true,
					createdAt: NOW,
					...(clerkOrgId !== undefined ? { clerkOrgId } : {}),
				});
			await mapping("acme-hr", "org_ACME1");
			await mapping("no-id-yet");
			for (const [profileId, slug, id] of [
				["p1", "acme-hr", undefined],
				["p2", "acme-hr", "org_ACME1"],
				["p3", "ghost-org", undefined],
			] as const) {
				await ctx.db.insert("oauth_scope_profiles", {
					profileId,
					description: profileId,
					fromAllowList: [],
					namespaceReadPrefixes: [],
					namespaceWritePrefixes: [],
					createdAt: NOW,
					updatedAt: NOW,
					clerkOrgSlug: slug,
					...(id !== undefined ? { clerkOrgId: id } : {}),
				});
			}
			for (const orgId of [
				"acme-hr",
				"acme-hr",
				"acme-hr",
				"ghost-org",
				"no-id-yet",
				undefined,
			]) {
				await ctx.db.insert("tasks", {
					title: "t",
					status: "todo" as const,
					priority: "low" as const,
					assignedTo: "seat-x",
					createdBy: "seat-x",
					createdAt: NOW,
					updatedAt: NOW,
					...(orgId !== undefined ? { orgId } : {}),
				});
			}
		});
	}

	async function coverageInventory(t: T): Promise<Inventory> {
		const out: Inventory = {};
		for (const table of ["oauth_scope_profiles", "tasks"] as const) {
			let cursor: string | null = null;
			const o = (out[table] = {
				examined: 0,
				alreadyDone: 0,
				toWrite: 0,
				undecidable: 0,
				skipped: 0,
			});
			for (let i = 0; i < 50; i++) {
				const r: FunctionReturnType<typeof COVERAGE.backfill> =
					await t.mutation(COVERAGE.backfill, {
						table,
						dryRun: true,
						cursor,
						pageSize: 2,
					});
				o.examined += r.examined;
				o.alreadyDone += r.alreadyFilled;
				o.toWrite += r.toFill;
				o.undecidable += r.unresolved;
				o.skipped += r.noSlug;
				cursor = r.cursor;
				if (r.done) break;
			}
		}
		return out;
	}

	test("CRASH+RESUME and SUM on the second migration through the same helper", async () => {
		const t = createT();
		await seedCoverage(t);
		const inv = await coverageInventory(t);
		expect(inv.tasks.examined).toBe(6);

		const started = await t.mutation(COVERAGE.start, {
			dryRun: false,
			pageSize: 2,
			autoDrive: false,
		});
		const p1 = await t.mutation(COVERAGE.page, {
			runId: started.runId,
			epoch: started.epoch,
		});
		expect(p1.table).toBe("oauth_scope_profiles");
		const mid = (await t.query(RUNS.status, {
			runId: started.runId,
		})) as Status;
		expect(mid.status).toBe("running");
		expect(byTable(mid, "oauth_scope_profiles").examined).toBe(2);

		const resumed = await t.mutation(COVERAGE.start, {
			resumeRunId: started.runId,
			autoDrive: false,
		});
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		for (let i = 0; i < 50; i++) {
			const r = await t.mutation(COVERAGE.page, {
				runId: resumed.runId,
				epoch: resumed.epoch,
			});
			if (r.state !== "continue") break;
		}
		const end = (await t.query(RUNS.status, {
			runId: started.runId,
		})) as Status;
		expect(end.status).toBe("done");
		expectSumsEqual(end, inv);
		expect(byTable(end, "tasks").written).toBe(inv.tasks.toWrite);
		const withoutId = await t.run(
			async (ctx) =>
				(await ctx.db.query("tasks").collect()).filter(
					(r) => r.clerkOrgId === undefined,
				).length,
		);
		expect(withoutId).toBe(inv.tasks.undecidable + inv.tasks.skipped);
	});
});
