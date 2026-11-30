import { v } from "convex/values";
import { mutation } from "./_generated/server";
import { kickDelivery } from "./config";
import { type JsonObject, matchesArguments } from "./lib/args";
import { limitsValidator, resolveLimits } from "./lib/limits";
import { requireTenant } from "./lib/principal";
import { getDescriptor, resolveProfile } from "./lib/registry";

/**
 * Largest delivery body, in bytes (R50: 256 KiB). Measured on the occurrence
 * `{eventId, name, timestamp, data}`; the sender re-checks the final body
 * (which also carries the watermark cursor) and treats an overshoot as a
 * non-retryable failure of that delivery.
 */
export const MAX_BODY_BYTES = 262144;

export const emitReturns = v.object({
	status: v.union(
		v.literal("ok"),
		v.literal("unknown_event"),
		v.literal("invalid_payload"),
		v.literal("payload_too_large"),
	),
	eventId: v.string(),
	matched: v.number(),
	sizeBytes: v.number(),
	fanoutCapped: v.boolean(),
});

/**
 * Largest absolute `occurredAtMs` accepted: the range of a JS Date
 * (ECMA-262, 8.64e15 ms). Beyond it `toISOString()` throws.
 */
export const MAX_TIMESTAMP_MS = 8.64e15;

function tryParseObject(text: string): JsonObject | null {
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			return null;
		}
		return parsed as JsonObject;
	} catch {
		return null;
	}
}

/**
 * `emit(eventName, upstreamId, data, scopeArgs)` (R15). Called by the HOST, in
 * the same transaction as its own write. It reports a problem with the event
 * instead of throwing, so a bad event cannot roll back the host's write:
 *   an unknown event, a malformed payload or scope, an empty `upstreamId`, and
 *   an `occurredAtMs` that is NaN, infinite or outside the JS Date range
 *   (+/-8.64e15 ms) all come back as a status. `requireTenant` and
 *   `resolveLimits` DO raise: they are host configuration errors (no tenant,
 *   malformed limits), not a problem with the event.
 *
 * - `tenant` is required: only subscriptions of that tenant can match, so an
 *   event can never reach another tenant's subscriber.
 * - One outbox row per matching, active, unexpired subscription, whatever other
 *   subscription already received the event.
 * - `eventId` is the upstream id; `webhook-id` follows the subscriber's host
 *   profile: a fresh per-message id, or the eventId when the profile says so.
 * - A body over MAX_BODY_BYTES is REJECTED, never truncated (a truncated
 *   `data` would no longer conform to its payloadSchema).
 */
export const emit = mutation({
	args: {
		tenant: v.string(),
		eventName: v.string(),
		upstreamId: v.string(),
		dataJson: v.string(),
		scopeArgsJson: v.string(),
		occurredAtMs: v.optional(v.number()),
		limits: v.optional(limitsValidator),
	},
	returns: emitReturns,
	handler: async (ctx, args) => {
		requireTenant(args.tenant, "final");
		const limits = resolveLimits(args.limits, "final");
		const outcome = (
			status: "ok" | "unknown_event" | "invalid_payload" | "payload_too_large",
			matched: number,
			sizeBytes: number,
			fanoutCapped = false,
		) => ({ status, eventId: args.upstreamId, matched, sizeBytes, fanoutCapped });

		// A bad event is reported, never thrown: the host calls this in its own
		// transaction and a throw would roll its write back.
		if (args.upstreamId.trim() === "") return outcome("invalid_payload", 0, 0);
		if (
			args.occurredAtMs !== undefined &&
			!(Math.abs(args.occurredAtMs) <= MAX_TIMESTAMP_MS)
		) {
			// Also catches NaN (the comparison is false) and +/-Infinity.
			return outcome("invalid_payload", 0, 0);
		}

		const descriptor = await getDescriptor(ctx, args.eventName);
		if (descriptor === null) return outcome("unknown_event", 0, 0);

		let data: unknown;
		try {
			data = JSON.parse(args.dataJson);
		} catch {
			return outcome("invalid_payload", 0, 0);
		}
		const scope = tryParseObject(args.scopeArgsJson);
		if (scope === null) return outcome("invalid_payload", 0, 0);

		const now = Date.now();
		const timestamp = args.occurredAtMs ?? now;
		const body = JSON.stringify({
			eventId: args.upstreamId,
			name: args.eventName,
			timestamp: new Date(timestamp).toISOString(),
			data,
		});
		const sizeBytes = new TextEncoder().encode(body).length;
		if (sizeBytes > MAX_BODY_BYTES) {
			return outcome("payload_too_large", 0, sizeBytes);
		}

		if (descriptor.replay) {
			const last = await ctx.db
				.query("eventLog")
				.withIndex("by_tenant_and_eventName_and_seq", (q) =>
					q.eq("tenant", args.tenant).eq("eventName", args.eventName),
				)
				.order("desc")
				.first();
			await ctx.db.insert("eventLog", {
				tenant: args.tenant,
				eventName: args.eventName,
				seq: (last?.seq ?? 0) + 1,
				eventId: args.upstreamId,
				scopeArgsJson: JSON.stringify(scope),
				dataJson: args.dataJson,
				timestamp,
			});
		}
		if (!descriptor.delivery.includes("webhook")) {
			return outcome("ok", 0, sizeBytes);
		}

		const profiles = new Map<string, Awaited<ReturnType<typeof resolveProfile>>>();
		let matched = 0;
		let seen = 0;
		let fanoutCapped = false;
		for await (const sub of ctx.db
			.query("subscriptions")
			.withIndex("by_tenant_and_eventName_and_active", (q) =>
				q.eq("tenant", args.tenant).eq("eventName", args.eventName).eq("active", true),
			)) {
			seen++;
			if (seen > limits.maxFanout) {
				fanoutCapped = true;
				break;
			}
			if (sub.refreshBefore <= now) continue;
			const filter = tryParseObject(sub.argumentsKey);
			if (filter === null || !matchesArguments(filter, scope)) continue;
			const key = sub.hostClass ?? "";
			let profile = profiles.get(key);
			if (profile === undefined) {
				profile = await resolveProfile(ctx, sub.hostClass);
				profiles.set(key, profile);
			}
			await ctx.db.insert("outbox", {
				subscription: sub._id,
				subscriptionId: sub.subscriptionId,
				principal: sub.principal,
				tenant: sub.tenant,
				eventName: args.eventName,
				eventId: args.upstreamId,
				webhookId:
					profile.webhookIdMode === "eventId"
						? args.upstreamId
						: `msg_${crypto.randomUUID()}`,
				timestamp,
				dataJson: args.dataJson,
				sizeBytes,
				status: "pending",
				attempts: 0,
				nextAttemptAt: now,
				createdAt: now,
			});
			matched++;
		}
		if (matched > 0) await kickDelivery(ctx, now);
		return outcome("ok", matched, sizeBytes, fanoutCapped);
	},
});

