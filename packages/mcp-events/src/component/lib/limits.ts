import { v } from "convex/values";
import { refuse } from "../errors";

/** Host-supplied configuration. Every field optional; defaults below. */
export const limitsValidator = v.object({
	ttlFloorMs: v.optional(v.number()),
	ttlDefaultMs: v.optional(v.number()),
	ttlCeilingMs: v.optional(v.number()),
	maxSubscriptionsPerPrincipal: v.optional(v.number()),
	secretGraceMs: v.optional(v.number()),
	pollIntervalMs: v.optional(v.number()),
	maxEventsDefault: v.optional(v.number()),
	maxEventsCeiling: v.optional(v.number()),
	replayCeilingMs: v.optional(v.number()),
	maxFanout: v.optional(v.number()),
});

export type Limits = Required<{
	[K in keyof typeof DEFAULT_LIMITS]: number;
}>;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const DEFAULT_LIMITS = {
	ttlFloorMs: MINUTE,
	ttlDefaultMs: HOUR,
	ttlCeilingMs: DAY,
	maxSubscriptionsPerPrincipal: 50,
	secretGraceMs: 10 * MINUTE,
	pollIntervalMs: 5_000,
	maxEventsDefault: 50,
	maxEventsCeiling: 100,
	replayCeilingMs: 7 * DAY,
	maxFanout: 1000,
};

/** Merge host limits over the defaults; every value must be finite and > 0. */
export function resolveLimits(
	input: Partial<Record<keyof typeof DEFAULT_LIMITS, number>> | undefined,
	codeSet: string,
): Limits {
	const merged: Limits = { ...DEFAULT_LIMITS };
	for (const key of Object.keys(DEFAULT_LIMITS) as (keyof Limits)[]) {
		const given = input?.[key];
		if (given === undefined) continue;
		if (!Number.isFinite(given) || given <= 0) {
			return refuse("InvalidParams", `limits.${key} must be a positive number`, codeSet);
		}
		merged[key] = given;
	}
	if (merged.ttlFloorMs > merged.ttlCeilingMs) {
		return refuse(
			"InvalidParams",
			"limits.ttlFloorMs must not exceed limits.ttlCeilingMs",
			codeSet,
		);
	}
	merged.ttlDefaultMs = Math.min(
		Math.max(merged.ttlDefaultMs, merged.ttlFloorMs),
		merged.ttlCeilingMs,
	);
	return merged;
}
