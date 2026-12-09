// The backlog markers of the "parked" task status, held as DATA.
//
// A task whose title or description carries a backlog marker ("[BACKLOG ...]",
// "do NOT execute now") must not be stored as "todo": next_task would hand it out
// and the station waker would count it as work. tasks:create and tasks:update refuse
// that write (TASK_BACKLOG_MARKER_REQUIRES_PARKED) and name the status to use.
//
// The pattern list is one row of `taskClosureConfig` (key BACKLOG_MARKERS_KEY, one
// case-insensitive regular expression per element), written by
// convex/taskBacklogMarkers.ts. No row, or an empty list, means no marker: the guard
// is OFF until the defaults are seeded, exactly like the claimless-master switch.
// DEFAULT_BACKLOG_MARKERS is the SEED only; the write path reads the table.

import { ConvexError } from "convex/values";
import type { QueryCtx } from "../_generated/server";

export const BACKLOG_MARKERS_KEY = "backlogMarkers";

// "backlog" in a bracketed tag is a marker only when it MEANS "not now":
//   1. it is the tag's FIRST word and the tag ends or a separator/deferral qualifier follows
//      ("[BACKLOG]", "[BACKLOG — stats]", "[BACKLOG product-first]");
//   2. a deferral qualifier follows it inside the tag ("[Chi backlog post-V1.0]").
// It is NOT a marker when it is the object of the work ("[backlog hygiene]", "[META] Gamma
// backlog report") or part of a compound tag ("[REVIEW-BACKLOG]": a hyphen-joined word is
// not a first word, the lookbehind refuses it). The bare word in a sentence ("reap the
// backlog") is not a marker either. The other defaults are the explicit "not now" phrasings
// ("[PARKED ...]", "[DEFERRED ...]", "parked until ...", "do not execute now").
// Qualifier words: product-first, post-..., later, deferred, parked, someday.
export const DEFAULT_BACKLOG_MARKERS: readonly string[] = [
	"\\[\\s*backlog(?=\\s*\\]|\\s*[—–:;,|]|\\s+-\\s|\\s+(?:product-first|post[-\\s]\\S+|later|deferred|parked|someday)(?![\\w-]))[^\\]]*\\]",
	"\\[[^\\]]*(?<![\\w-])backlog\\s+(?:product-first|post[-\\s]\\S+|later|deferred|parked|someday)(?![\\w-])[^\\]]*\\]",
	"\\bdo\\s+not\\s+(?:execute|work\\s+on|start)\\s+(?:this\\s+)?now\\b",
	"\\[\\s*parked\\b[^\\]]*\\]",
	"\\btraced\\s+backlog\\b",
	"\\[\\s*deferred\\b[^\\]]*\\]",
	"\\bparked\\s+until\\b",
];

/** The regular expression a stored pattern compiles to, or null when it is not valid. */
export function compileMarker(pattern: string): RegExp | null {
	try {
		return new RegExp(pattern, "iu");
	} catch {
		return null;
	}
}

export async function loadBacklogMarkers(ctx: QueryCtx): Promise<string[]> {
	const row = await ctx.db
		.query("taskClosureConfig")
		.withIndex("by_key", (q) => q.eq("key", BACKLOG_MARKERS_KEY))
		.unique();
	return row === null ? [] : row.value.filter((p) => p.trim().length > 0);
}

export type BacklogMarkerHit = {
	field: "title" | "description";
	pattern: string;
	matched: string;
};

/** First marker found in the title, then the description. Pure. */
export function findBacklogMarker(
	patterns: readonly string[],
	text: { title: string; description?: string },
): BacklogMarkerHit | null {
	for (const field of ["title", "description"] as const) {
		const value = field === "title" ? text.title : text.description;
		if (value === undefined) continue;
		for (const pattern of patterns) {
			const re = compileMarker(pattern);
			if (re === null) continue;
			const m = re.exec(value);
			if (m !== null) return { field, pattern, matched: m[0] };
		}
	}
	return null;
}

export const TASK_BACKLOG_MARKER_CODE = "TASK_BACKLOG_MARKER_REQUIRES_PARKED";

/**
 * Refuses a "todo" whose title/description carries a backlog marker. Every other
 * status passes (parked is the point; the marker is not a problem there).
 */
export async function requireNoBacklogMarkerAsTodo(
	ctx: QueryCtx,
	input: {
		status: string;
		title: string;
		description?: string;
		door: string;
	},
): Promise<void> {
	if (input.status !== "todo") return;
	const hit = findBacklogMarker(await loadBacklogMarkers(ctx), input);
	if (hit === null) return;
	throw new ConvexError(
		`TASK_BACKLOG_MARKER_REQUIRES_PARKED: ${input.door} refused status "todo" — the ${hit.field} carries the backlog marker "${hit.matched}" (pattern ${hit.pattern}). A task that must not be worked now is not todo: use status "parked", and unpark_task it when it should run — ${JSON.stringify({ code: TASK_BACKLOG_MARKER_CODE, door: input.door, field: hit.field, marker: hit.matched, use: "parked" })}`,
	);
}
