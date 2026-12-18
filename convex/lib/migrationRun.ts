// migrationRun — the shared bookkeeping for a TRACKED prod migration: observable at any
// moment, resumable after a crash, self-driving (task k179smk9ssqq37y3fw69t80gdh8fvqqv).
//
// THE CONTRACT. A migration exposes three internal functions built on this helper:
//   start  (mutation) creates a run row, or resumes one (`resumeRunId`), and schedules
//                     the driver unless `autoDrive: false`;
//   page   (mutation) examines ONE page of the run's current table and writes that
//                     page's data AND its counters + cursor in the SAME transaction
//                     (`beginPage` ... `recordPage`), so the row can never run ahead of
//                     the data, and a page that throws changes neither;
//   drive  (action)   loops `page`. A page that throws is rolled back by Convex and the
//                     driver records the error with `failRun` in its OWN transaction
//                     (the failure cannot be written inside the transaction that rolled
//                     back). It re-schedules itself when its time budget is spent.
// A resume bumps the run's `epoch`; a page or driver holding an older epoch is
// SUPERSEDED and does nothing, so a driver that outlived its crash cannot walk the run
// beside the new one. The table is fleet-internal: nothing here is a public door.
//
// The caller-walked entry points of each migration are untouched and do not use this.

import { ConvexError, v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";

export type TableProgress = Doc<"migrationRuns">["tables"][number];

// What one page did. The invariant every migration keeps, and the tests pin:
//   examined = alreadyDone + toWrite + undecidable + skipped
export type PageCounters = {
	examined: number;
	toWrite: number;
	written: number;
	alreadyDone: number;
	undecidable: number;
	skipped: number;
};

export type PageEnd = { isDone: boolean; nextCursor: string | null };
export type PageState = "continue" | "finished" | "superseded";

export const pageStateValidator = v.union(
	v.literal("continue"),
	v.literal("finished"),
	v.literal("superseded"),
);
export const pageResultValidator = v.object({
	state: pageStateValidator,
	table: v.union(v.string(), v.null()),
	examined: v.number(),
});
export const startResultValidator = v.object({
	runId: v.string(),
	epoch: v.number(),
	resumed: v.boolean(),
});

// The arguments every migration's `start` takes (spread into its own `args`).
export const startArgs = {
	dryRun: v.optional(v.boolean()),
	pageSize: v.optional(v.number()),
	// Row counts the operator already knows, by table. Convex has no cheap count, so a
	// percentage and an ETA exist only for a table named here.
	totals: v.optional(v.record(v.string(), v.number())),
	resumeRunId: v.optional(v.string()),
	// false: create/resume the run but do not schedule the driver (step it by hand).
	autoDrive: v.optional(v.boolean()),
};

const ERROR_MAX_CHARS = 2000;
const PAGES_PER_ACTION = 25;
const ACTION_BUDGET_MS = 5 * 60 * 1000;
// A running run whose last page is older than this is read as STALLED: its driver is gone
// (action limit, deploy, a stepper that died) and nobody will advance it until a resume.
// Derived at read time, never stored. A live driver records a page every few seconds: a
// page is one mutation (Convex caps a mutation at about a second), the next page follows
// in the same action loop, and the only gap is the `reschedule(0)` hop to a fresh action
// every PAGES_PER_ACTION pages or ACTION_BUDGET_MS, a scheduler latency of seconds. Two
// minutes is more than a hundred times the longest healthy gap and well under the
// 5-minute action budget, so a live run is never called stalled and a dead one is
// flagged within two minutes. A run stepped by hand (`autoDrive: false`) reads as stalled
// two minutes after its last page, which is true: nothing is driving it.
export const STALL_AFTER_MS = 2 * 60 * 1000;

const zeroProgress = (table: string, total?: number): TableProgress => ({
	table,
	examined: 0,
	toWrite: 0,
	written: 0,
	alreadyDone: 0,
	undecidable: 0,
	skipped: 0,
	cursor: null,
	done: false,
	activeMs: 0,
	...(total === undefined ? {} : { total }),
});

async function findRun(
	ctx: { db: DatabaseReader },
	runId: string,
): Promise<Doc<"migrationRuns"> | null> {
	return await ctx.db
		.query("migrationRuns")
		.withIndex("by_runId", (q) => q.eq("runId", runId))
		.unique();
}

export function describeError(e: unknown): string {
	const text =
		e instanceof ConvexError
			? typeof e.data === "string"
				? e.data
				: JSON.stringify(e.data)
			: e instanceof Error
				? e.message
				: String(e);
	return text.slice(0, ERROR_MAX_CHARS);
}

export type StartArgs = {
	dryRun?: boolean;
	pageSize?: number;
	totals?: Record<string, number>;
	resumeRunId?: string;
};

// Create a run, or resume one. A resume keeps the stored dryRun, pageSize and cursors;
// it refuses a run that is finished, unknown, or another migration's.
export async function startOrResume(
	ctx: MutationCtx,
	opts: {
		migration: string;
		tables: readonly string[];
		maxPageSize: number;
		args: StartArgs;
	},
): Promise<{ runId: string; epoch: number; resumed: boolean }> {
	const { migration, tables, maxPageSize, args } = opts;
	const now = Date.now();
	if (args.resumeRunId !== undefined) {
		const run = await findRun(ctx, args.resumeRunId);
		if (run === null) {
			throw new ConvexError(
				`${migration}: run ${args.resumeRunId} not found; refusing to resume.`,
			);
		}
		if (run.migration !== migration) {
			throw new ConvexError(
				`${migration}: run ${run.runId} belongs to ${run.migration}; refusing to resume it here.`,
			);
		}
		if (run.status === "done") {
			throw new ConvexError(
				`${migration}: run ${run.runId} is already done; nothing to resume.`,
			);
		}
		const epoch = run.epoch + 1;
		await ctx.db.patch("migrationRuns", run._id, {
			status: "running",
			epoch,
			error: undefined,
			updatedAt: now,
			lastPageAt: now,
		});
		return { runId: run.runId, epoch, resumed: true };
	}
	if (
		args.pageSize !== undefined &&
		(!Number.isInteger(args.pageSize) ||
			args.pageSize < 1 ||
			args.pageSize > maxPageSize)
	) {
		throw new ConvexError(
			`${migration}: pageSize = ${args.pageSize} is out of expected range 1-${maxPageSize}.`,
		);
	}
	for (const name of Object.keys(args.totals ?? {})) {
		if (!tables.includes(name)) {
			throw new ConvexError(
				`${migration}: totals names ${name}, which is not a table of this migration.`,
			);
		}
	}
	const runId = crypto.randomUUID();
	await ctx.db.insert("migrationRuns", {
		runId,
		migration,
		dryRun: args.dryRun !== false,
		status: "running",
		epoch: 1,
		...(args.pageSize === undefined ? {} : { pageSize: args.pageSize }),
		tables: tables.map((t) => zeroProgress(t, args.totals?.[t])),
		startedAt: now,
		updatedAt: now,
		lastPageAt: now,
	});
	return { runId, epoch: 1, resumed: false };
}

export type PageTicket = {
	run: Doc<"migrationRuns">;
	index: number;
	table: string;
	cursor: string | null;
	pageSize: number | undefined;
};

// The first half of a page: which table, from which stored cursor. A run that is not
// this epoch's, or is not running, yields "superseded"; the page never starts.
export async function beginPage(
	ctx: MutationCtx,
	args: { migration: string; runId: string; epoch: number },
): Promise<
	| { kind: "page"; ticket: PageTicket }
	| { kind: "finished" }
	| { kind: "superseded" }
> {
	const run = await findRun(ctx, args.runId);
	if (run === null) {
		throw new ConvexError(
			`${args.migration}: run ${args.runId} not found; refusing to page.`,
		);
	}
	if (run.migration !== args.migration) {
		throw new ConvexError(
			`${args.migration}: run ${run.runId} belongs to ${run.migration}.`,
		);
	}
	if (run.epoch !== args.epoch || run.status !== "running") {
		return { kind: "superseded" };
	}
	const index = run.tables.findIndex((t) => !t.done);
	if (index === -1) {
		await ctx.db.patch("migrationRuns", run._id, {
			status: "done",
			updatedAt: Date.now(),
		});
		return { kind: "finished" };
	}
	const t = run.tables[index];
	return {
		kind: "page",
		ticket: {
			run,
			index,
			table: t.table,
			cursor: t.cursor,
			pageSize: run.pageSize,
		},
	};
}

// The second half: counters and cursor, in the SAME mutation as the page's data writes.
export async function recordPage(
	ctx: MutationCtx,
	ticket: PageTicket,
	counters: PageCounters,
	end: PageEnd,
): Promise<"continue" | "finished"> {
	const sum =
		counters.alreadyDone +
		counters.toWrite +
		counters.undecidable +
		counters.skipped;
	if (sum !== counters.examined) {
		throw new ConvexError(
			`${ticket.run.migration}: page counters do not add up on ${ticket.table} (examined ${counters.examined}, accounted ${sum}); refusing to record.`,
		);
	}
	const now = Date.now();
	const prev = ticket.run.tables[ticket.index];
	const tables = ticket.run.tables.map((t, i) =>
		i !== ticket.index
			? t
			: {
					...prev,
					examined: prev.examined + counters.examined,
					toWrite: prev.toWrite + counters.toWrite,
					written: prev.written + counters.written,
					alreadyDone: prev.alreadyDone + counters.alreadyDone,
					undecidable: prev.undecidable + counters.undecidable,
					skipped: prev.skipped + counters.skipped,
					cursor: end.isDone ? null : end.nextCursor,
					done: end.isDone,
					activeMs: prev.activeMs + Math.max(0, now - ticket.run.lastPageAt),
				},
	);
	const finished = tables.every((t) => t.done);
	await ctx.db.patch("migrationRuns", ticket.run._id, {
		tables,
		updatedAt: now,
		lastPageAt: now,
		...(finished ? { status: "done" as const } : {}),
	});
	return finished ? "finished" : "continue";
}

// Mark the run failed. Only the epoch that holds the run may; a late failure report
// from a superseded driver is ignored.
export async function failRun(
	ctx: MutationCtx,
	args: { runId: string; epoch: number; error: string },
): Promise<void> {
	const run = await findRun(ctx, args.runId);
	if (run === null || run.epoch !== args.epoch || run.status !== "running") {
		return;
	}
	await ctx.db.patch("migrationRuns", run._id, {
		status: "failed",
		error: args.error.slice(0, ERROR_MAX_CHARS),
		updatedAt: Date.now(),
	});
}

// The driver loop, run inside an internalAction. `step` runs one page mutation; `fail`
// records an error in its own transaction; `reschedule` re-queues the driver when the
// action's budget is spent (an action may run 10 minutes; this stops well before).
export async function driveRun(opts: {
	step: () => Promise<{ state: PageState }>;
	fail: (error: string) => Promise<unknown>;
	reschedule: () => Promise<unknown>;
}): Promise<null> {
	const started = Date.now();
	for (let i = 0; i < PAGES_PER_ACTION; i++) {
		if (Date.now() - started > ACTION_BUDGET_MS) break;
		let state: PageState;
		try {
			state = (await opts.step()).state;
		} catch (e) {
			await opts.fail(describeError(e));
			return null;
		}
		if (state !== "continue") return null;
	}
	await opts.reschedule();
	return null;
}

// ── status ──────────────────────────────────────────────────────────────────────────

const tableStatusValidator = v.object({
	table: v.string(),
	examined: v.number(),
	toWrite: v.number(),
	written: v.number(),
	alreadyDone: v.number(),
	undecidable: v.number(),
	skipped: v.number(),
	cursor: v.union(v.string(), v.null()),
	done: v.boolean(),
	total: v.union(v.number(), v.null()),
	percent: v.union(v.number(), v.null()),
	rowsPerMin: v.union(v.number(), v.null()),
	etaMs: v.union(v.number(), v.null()),
});

export const statusValidator = v.union(
	v.null(),
	v.object({
		runId: v.string(),
		migration: v.string(),
		dryRun: v.boolean(),
		// "stalled" is derived: status "running" with no page for STALL_AFTER_MS.
		status: v.union(
			v.literal("running"),
			v.literal("stalled"),
			v.literal("done"),
			v.literal("failed"),
		),
		epoch: v.number(),
		stalledForMs: v.union(v.number(), v.null()),
		error: v.union(v.string(), v.null()),
		startedAt: v.number(),
		updatedAt: v.number(),
		tables: v.array(tableStatusValidator),
		totals: v.object({
			examined: v.number(),
			toWrite: v.number(),
			written: v.number(),
			alreadyDone: v.number(),
			undecidable: v.number(),
			skipped: v.number(),
		}),
	}),
);

export function buildStatus(run: Doc<"migrationRuns">, now: number) {
	const sinceLastPage = now - run.lastPageAt;
	const stalled = run.status === "running" && sinceLastPage > STALL_AFTER_MS;
	const tables = run.tables.map((t) => {
		const total = t.total ?? null;
		const rowsPerMin =
			!stalled && t.examined > 0 && t.activeMs > 0
				? (t.examined * 60_000) / t.activeMs
				: null;
		const percent =
			total === null
				? null
				: t.done
					? 100
					: total === 0
						? 100
						: Math.min(100, Math.round((t.examined / total) * 1000) / 10);
		const etaMs = t.done
			? 0
			: total !== null && rowsPerMin !== null
				? Math.round((Math.max(0, total - t.examined) / rowsPerMin) * 60_000)
				: null;
		return {
			table: t.table,
			examined: t.examined,
			toWrite: t.toWrite,
			written: t.written,
			alreadyDone: t.alreadyDone,
			undecidable: t.undecidable,
			skipped: t.skipped,
			cursor: t.cursor,
			done: t.done,
			total,
			percent,
			rowsPerMin,
			etaMs,
		};
	});
	const sum = (k: keyof PageCounters) =>
		tables.reduce((acc, t) => acc + t[k], 0);
	return {
		runId: run.runId,
		migration: run.migration,
		dryRun: run.dryRun,
		status: stalled ? ("stalled" as const) : run.status,
		epoch: run.epoch,
		stalledForMs: stalled ? sinceLastPage : null,
		error: run.error ?? null,
		startedAt: run.startedAt,
		updatedAt: run.updatedAt,
		tables,
		totals: {
			examined: sum("examined"),
			toWrite: sum("toWrite"),
			written: sum("written"),
			alreadyDone: sum("alreadyDone"),
			undecidable: sum("undecidable"),
			skipped: sum("skipped"),
		},
	};
}

export async function readStatus(ctx: { db: DatabaseReader }, runId: string) {
	const run = await findRun(ctx, runId);
	return run === null ? null : buildStatus(run, Date.now());
}
