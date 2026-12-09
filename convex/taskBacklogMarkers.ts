// The backlog-marker list of the "parked" task status (convex/lib/backlogMarkers.ts),
// written by the operator with `convex run` under a data token. Internal only: no
// client reaches it, so it has no public gate to forget.

import { ConvexError, v } from "convex/values";
import { internalMutation } from "./_generated/server";
import {
	BACKLOG_MARKERS_KEY,
	compileMarker,
	DEFAULT_BACKLOG_MARKERS,
	loadBacklogMarkers,
} from "./lib/backlogMarkers";

const resultValidator = v.object({
	seeded: v.boolean(),
	patterns: v.array(v.string()),
});

/** Writes the default markers when no list is stored; never overwrites an edited list. */
export const seedDefaults = internalMutation({
	args: {},
	returns: resultValidator,
	handler: async (ctx) => {
		const row = await ctx.db
			.query("taskClosureConfig")
			.withIndex("by_key", (q) => q.eq("key", BACKLOG_MARKERS_KEY))
			.unique();
		if (row !== null) {
			return { seeded: false, patterns: await loadBacklogMarkers(ctx) };
		}
		const patterns = [...DEFAULT_BACKLOG_MARKERS];
		await ctx.db.insert("taskClosureConfig", {
			key: BACKLOG_MARKERS_KEY,
			value: patterns,
			updatedAt: Date.now(),
		});
		return { seeded: true, patterns };
	},
});

/** Replaces the whole list. Every pattern must compile; a bad one refuses the call and writes nothing. */
export const setMarkers = internalMutation({
	args: { patterns: v.array(v.string()) },
	returns: resultValidator,
	handler: async (ctx, args) => {
		const bad = args.patterns.filter((p) => compileMarker(p) === null);
		if (bad.length > 0) {
			throw new ConvexError(
				`INVALID_BACKLOG_MARKER: not a valid regular expression: ${JSON.stringify(bad)} — ${JSON.stringify({ invalid: bad })}`,
			);
		}
		const row = await ctx.db
			.query("taskClosureConfig")
			.withIndex("by_key", (q) => q.eq("key", BACKLOG_MARKERS_KEY))
			.unique();
		if (row === null) {
			await ctx.db.insert("taskClosureConfig", {
				key: BACKLOG_MARKERS_KEY,
				value: args.patterns,
				updatedAt: Date.now(),
			});
		} else {
			await ctx.db.patch(row._id, { value: args.patterns, updatedAt: Date.now() });
		}
		return { seeded: false, patterns: args.patterns };
	},
});
