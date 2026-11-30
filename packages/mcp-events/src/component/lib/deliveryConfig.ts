import { v } from "convex/values";
import { refuse } from "../errors";

/** Delivery tuning supplied by the host per run; every field optional. */
export const deliveryConfigValidator = v.object({
	maxAttempts: v.optional(v.number()),
	baseDelayMs: v.optional(v.number()),
	maxDelayMs: v.optional(v.number()),
	retryWindowMs: v.optional(v.number()),
	suspendSample: v.optional(v.number()),
	suspendMinSample: v.optional(v.number()),
	suspendFailureRate: v.optional(v.number()),
	challengeTtlMs: v.optional(v.number()),
	verifiedTtlMs: v.optional(v.number()),
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const DEFAULT_DELIVERY = {
	maxAttempts: 8,
	baseDelayMs: 5_000,
	maxDelayMs: HOUR,
	retryWindowMs: DAY,
	suspendSample: 20,
	suspendMinSample: 10,
	suspendFailureRate: 0.8,
	challengeTtlMs: MINUTE,
	verifiedTtlMs: 7 * DAY,
};

export type DeliveryConfig = { [K in keyof typeof DEFAULT_DELIVERY]: number };

export function resolveDeliveryConfig(
	input: Partial<Record<keyof DeliveryConfig, number>> | undefined,
): DeliveryConfig {
	const out: DeliveryConfig = { ...DEFAULT_DELIVERY };
	for (const key of Object.keys(DEFAULT_DELIVERY) as (keyof DeliveryConfig)[]) {
		const given = input?.[key];
		if (given === undefined) continue;
		if (!Number.isFinite(given) || given <= 0) {
			return refuse("InvalidParams", `delivery config ${key} must be a positive number`);
		}
		out[key] = given;
	}
	if (out.suspendFailureRate > 1) {
		return refuse("InvalidParams", "delivery config suspendFailureRate must be at most 1");
	}
	return out;
}

/** Exponential backoff after the `attempts`-th failed attempt, capped. */
export function backoffMs(attempts: number, cfg: DeliveryConfig): number {
	return Math.min(cfg.baseDelayMs * 2 ** Math.max(0, attempts - 1), cfg.maxDelayMs);
}
