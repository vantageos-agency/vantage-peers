// MANUAL INVOCATION REQUIRED, owner-run: dry-run first, then the real run.
//   bunx convex run "migrations/parkBacklogTodos:run" '{}'                 # dry-run (default)
//   bunx convex run "migrations/parkBacklogTodos:run" '{"dryRun":false}'   # moves them to parked
//
// Purpose: a backlog line stored as status "todo" is handed out by next_task and counted
// by the station waker. This moves every "todo" task whose title or description matches
// a stored backlog marker (taskClosureConfig "backlogMarkers", seed it first with
// taskBacklogMarkers:seedDefaults) to "parked".
//
// Pages through the todo rows (R-31): pass the returned `continueCursor` back as `cursor`
// until `isDone` is true. Idempotent: a parked row is no longer a todo row. Reversible: a
// parked task returns to todo through tasks:unpark.

import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import { findBacklogMarker, loadBacklogMarkers } from "../lib/backlogMarkers";

export const PARK_BACKLOG_PAGE = 200;

// which marker matched, so the dry-run is reviewable before the real sweep
const entryValidator = v.object({
	id: v.id("tasks"),
	title: v.string(),
	field: v.union(v.literal("title"), v.literal("description")),
	pattern: v.string(),
	marker: v.string(),
});

export const run = internalMutation({
	args: {
		dryRun: v.optional(v.boolean()),
		cursor: v.optional(v.union(v.string(), v.null())),
		numItems: v.optional(v.number()),
	},
	returns: v.object({
		dryRun: v.boolean(),
		// every todo task of this page that matches a marker (the "before" list)
		before: v.array(entryValidator),
		// the ones now parked: empty on a dry-run
		after: v.array(entryValidator),
		scanned: v.number(),
		isDone: v.boolean(),
		continueCursor: v.string(),
	}),
	handler: async (ctx, args) => {
		const dryRun = args.dryRun ?? true;
		const markers = await loadBacklogMarkers(ctx);
		const numItems = Math.min(Math.max(args.numItems ?? PARK_BACKLOG_PAGE, 1), PARK_BACKLOG_PAGE);
		const page = await ctx.db
			.query("tasks")
			.withIndex("by_status", (q) => q.eq("status", "todo"))
			.paginate({ numItems, cursor: args.cursor ?? null });
		const before: Array<{
			id: (typeof page.page)[number]["_id"];
			title: string;
			field: "title" | "description";
			pattern: string;
			marker: string;
		}> = [];
		for (const row of page.page) {
			const hit = findBacklogMarker(markers, { title: row.title, description: row.description });
			if (hit !== null) before.push({
					id: row._id,
					title: row.title,
					field: hit.field,
					pattern: hit.pattern,
					marker: hit.matched,
				});
		}
		const after: typeof before = [];
		if (!dryRun) {
			for (const entry of before) {
				await ctx.db.patch(entry.id, {
					status: "parked",
					queueRank: undefined,
					updatedAt: Date.now(),
				});
				after.push(entry);
			}
		}
		return {
			dryRun,
			before,
			after,
			scanned: page.page.length,
			isDone: page.isDone,
			continueCursor: page.continueCursor,
		};
	},
});
