// migrationRuns — the operator's window onto a tracked migration run, readable at any
// moment while it is running (task k179smk9ssqq37y3fw69t80gdh8fvqqv). The bookkeeping is
// convex/lib/migrationRun.ts; each tracked migration exposes its own start/page/drive.
//
//   npx convex run migrations/migrationRuns:status '{"runId":"<runId>"}'
//   -> per table: examined / toWrite / written / alreadyDone / undecidable / skipped,
//      the stored cursor, percent and ETA (only for a table whose `totals` were given at
//      start), rows per minute. null when no such run.
//   npx convex run migrations/migrationRuns:latest '{"migration":"backfill_org_stamp"}'
//   -> the runId of the migration's newest run, for an operator who lost it.
//
// Internal: reachable only with the deployment admin credential, so no per-caller auth
// check exists here by design. `fail` is the driver's own error report.

import { v } from "convex/values";
import { internalMutation, internalQuery } from "../_generated/server";
import { failRun, readStatus, statusValidator } from "../lib/migrationRun";

export const status = internalQuery({
	args: { runId: v.string() },
	returns: statusValidator,
	handler: async (ctx, args) => await readStatus(ctx, args.runId),
});

export const latest = internalQuery({
	args: { migration: v.string() },
	returns: v.union(v.string(), v.null()),
	handler: async (ctx, args) => {
		const row = await ctx.db
			.query("migrationRuns")
			.withIndex("by_migration_and_startedAt", (q) =>
				q.eq("migration", args.migration),
			)
			.order("desc")
			.first();
		return row === null ? null : row.runId;
	},
});

export const fail = internalMutation({
	args: { runId: v.string(), epoch: v.number(), error: v.string() },
	returns: v.null(),
	handler: async (ctx, args) => {
		await failRun(ctx, args);
		return null;
	},
});
