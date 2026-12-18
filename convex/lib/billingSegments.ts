// Billing reads closed work segments, clipped to the period asked for.
//
// The ceiling above which a single closed segment is NOT billed (it is listed
// for correction instead) is CONFIGURATION DATA: one row of `taskClosureConfig`
// (key BILLING_SEGMENT_CEILING_MINUTES_KEY, value ["<minutes>"]). No row means no
// ceiling: nothing is flagged and the summary says `segmentCeilingMinutes: null`.
// There is no default in code, by design (a default would be an invented bound).

import type { QueryCtx } from "../_generated/server";

export const BILLING_SEGMENT_CEILING_MINUTES_KEY = "billingSegmentCeilingMinutes";

const MS_PER_MINUTE = 60_000;

/**
 * The ceiling a stored value names, or null. A value that is absent, empty,
 * non-numeric, non-finite or <= 0 is read as "no ceiling configured": a
 * malformed row must never make every segment look aberrant.
 */
export function parseBillingSegmentCeiling(value: readonly string[]): number | null {
	const raw = value[0];
	if (raw === undefined) return null;
	const minutes = Number(raw);
	return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

export async function loadBillingSegmentCeilingMinutes(ctx: QueryCtx): Promise<number | null> {
	const row = await ctx.db
		.query("taskClosureConfig")
		.withIndex("by_key", (q) => q.eq("key", BILLING_SEGMENT_CEILING_MINUTES_KEY))
		.unique();
	return row === null ? null : parseBillingSegmentCeiling(row.value);
}

/** Milliseconds of [start, end] that fall inside [from, to] (both inclusive); 0 when none. */
export function clippedOverlapMs(start: number, end: number, from: number, to: number): number {
	return Math.max(0, Math.min(end, to) - Math.max(start, from));
}

export function minutesBetween(startMs: number, endMs: number): number {
	return (endMs - startMs) / MS_PER_MINUTE;
}

export function msToMinutes(ms: number): number {
	return ms / MS_PER_MINUTE;
}
