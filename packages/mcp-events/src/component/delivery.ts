import { type Infer, v } from "convex/values";
import {
	type Doc,
	type Id,
	internalMutation,
	internalQuery,
	type MutationCtx,
} from "./_generated/server";
import { kickDelivery } from "./config";
import { type DeliveryConfig, backoffMs, deliveryConfigValidator, resolveDeliveryConfig } from "./lib/deliveryConfig";
import { resolveProfile } from "./lib/registry";
import { failureCategory, outboxStatus } from "./schema";

const claimedRow = v.object({
	outboxId: v.id("outbox"),
	subscriptionId: v.string(),
	principal: v.string(),
	tenant: v.string(),
	url: v.string(),
	eventName: v.string(),
	argumentsJson: v.string(),
	eventId: v.string(),
	webhookId: v.string(),
	timestamp: v.number(),
	dataJson: v.string(),
	attempts: v.number(),
	createdAt: v.number(),
	controlEnvelopes: v.boolean(),
	gapPending: v.boolean(),
});

/**
 * Take the due outbox rows (R48). A row is due when pending with
 * `nextAttemptAt <= now`, or "delivering" with an expired lease (a sender that
 * crashed). Claiming sets "delivering" and leases the row until `now+leaseMs`.
 * Rows of a subscription that is inactive, expired or suspended are cancelled
 * instead of being sent; a suspended one owes a gap envelope to a profile that
 * takes control envelopes.
 */
export const claim = internalMutation({
	args: { nowMs: v.number(), limit: v.number(), leaseMs: v.number() },
	returns: v.array(claimedRow),
	handler: async (ctx, args) => {
		const due: Doc<"outbox">[] = [];
		for (const status of ["pending", "delivering"] as const) {
			due.push(
				...(await ctx.db
					.query("outbox")
					.withIndex("by_status_and_nextAttemptAt", (q) =>
						q.eq("status", status).lte("nextAttemptAt", args.nowMs),
					)
					.take(args.limit)),
			);
		}
		due.sort((a, b) => a.nextAttemptAt - b.nextAttemptAt || a._creationTime - b._creationTime);
		const out: Infer<typeof claimedRow>[] = [];
		for (const row of due.slice(0, args.limit)) {
			const sub = await ctx.db.get(row.subscription);
			if (sub === null || !sub.active || sub.refreshBefore <= args.nowMs) {
				await ctx.db.patch(row._id, { status: "cancelled" });
				continue;
			}
			const profile = await resolveProfile(ctx, sub.hostClass);
			if (sub.suspendedAt !== undefined) {
				await ctx.db.patch(row._id, { status: "cancelled" });
				if (profile.controlEnvelopes && sub.gapPending !== true) {
					await ctx.db.patch(sub._id, { gapPending: true });
				}
				continue;
			}
			await ctx.db.patch(row._id, {
				status: "delivering",
				nextAttemptAt: args.nowMs + args.leaseMs,
			});
			out.push({
				outboxId: row._id,
				subscriptionId: sub.subscriptionId,
				principal: sub.principal,
				tenant: sub.tenant,
				url: sub.url,
				eventName: row.eventName,
				argumentsJson: sub.argumentsKey,
				eventId: row.eventId,
				webhookId: row.webhookId,
				timestamp: row.timestamp,
				dataJson: row.dataJson,
				attempts: row.attempts,
				createdAt: row.createdAt,
				controlEnvelopes: profile.controlEnvelopes,
				gapPending: sub.gapPending === true,
			});
		}
		return out;
	},
});

const result = v.union(
	v.object({ kind: v.literal("delivered") }),
	v.object({
		kind: v.literal("failed"),
		category: failureCategory,
		retryable: v.boolean(),
		gone: v.boolean(),
	}),
	// the final body is over the cap: failed, not retried, no endpoint fault
	v.object({ kind: v.literal("oversize") }),
	// the delivery could not be decided this round (authorize failed): counts an attempt
	v.object({ kind: v.literal("deferred") }),
	// not attempted this round: back to pending, attempts untouched
	v.object({ kind: v.literal("release") }),
);

async function cancelOpenRows(ctx: MutationCtx, subscription: Id<"subscriptions">, except?: Id<"outbox">): Promise<number> {
	let n = 0;
	for (const status of ["pending", "delivering"] as const) {
		const rows = await ctx.db
			.query("outbox")
			.withIndex("by_subscription_and_status", (q) =>
				q.eq("subscription", subscription).eq("status", status),
			)
			.take(500);
		for (const row of rows) {
			if (row._id === except) continue;
			await ctx.db.patch(row._id, { status: "cancelled" });
			n++;
		}
	}
	return n;
}

async function recordOutcome(
	ctx: MutationCtx,
	sub: Doc<"subscriptions">,
	failed: boolean,
	error: Infer<typeof failureCategory> | null,
	cfg: DeliveryConfig,
	nowMs: number,
): Promise<boolean> {
	const ring = [...(sub.recentOutcomes ?? []), failed].slice(-cfg.suspendSample);
	const failures = ring.filter(Boolean).length;
	const suspend =
		sub.suspendedAt === undefined &&
		ring.length >= cfg.suspendMinSample &&
		failures / ring.length >= cfg.suspendFailureRate;
	await ctx.db.patch(sub._id, {
		recentOutcomes: ring,
		lastError: error,
		...(suspend ? { suspendedAt: nowMs } : {}),
	});
	return suspend || sub.suspendedAt !== undefined;
}

/**
 * Record the outcome of one attempt. Retries back off exponentially to a cap,
 * bounded in attempts and elapsed window (R48). 410 ends the subscription
 * (R49); 413 and other non-retryable failures are never retried (R50). The
 * stored error is one of six categories, never a body (R54). A sustained
 * failure rate over the sample suspends the subscription (X15).
 */
export const complete = internalMutation({
	args: {
		outboxId: v.id("outbox"),
		nowMs: v.number(),
		result,
		config: v.optional(deliveryConfigValidator),
	},
	returns: v.object({
		status: outboxStatus,
		nextAttemptAt: v.union(v.number(), v.null()),
		suspended: v.boolean(),
	}),
	handler: async (ctx, args) => {
		const cfg = resolveDeliveryConfig(args.config);
		const row = await ctx.db.get(args.outboxId);
		if (row === null || row.status !== "delivering") {
			return { status: row?.status ?? "cancelled", nextAttemptAt: null, suspended: false };
		}
		const sub = await ctx.db.get(row.subscription);
		const attempts = row.attempts + 1;
		const r = args.result;
		const profile = sub === null ? null : await resolveProfile(ctx, sub.hostClass);
		const owesGap = profile?.controlEnvelopes === true;
		const settle = async (
			status: "delivered" | "failed" | "gone" | "pending",
			extra: { lastError?: Infer<typeof failureCategory>; nextAttemptAt?: number; deliveredAt?: number },
		) => {
			await ctx.db.patch(row._id, { status, attempts, ...extra });
			return { status, nextAttemptAt: status === "pending" ? (extra.nextAttemptAt ?? null) : null };
		};

		if (r.kind === "release") {
			await ctx.db.patch(row._id, { status: "pending", nextAttemptAt: args.nowMs });
			return { status: "pending" as const, nextAttemptAt: args.nowMs, suspended: false };
		}
		if (r.kind === "delivered") {
			const s = await settle("delivered", { deliveredAt: args.nowMs });
			const suspended = sub ? await recordOutcome(ctx, sub, false, null, cfg, args.nowMs) : false;
			return { ...s, suspended };
		}
		if (r.kind === "oversize") {
			const s = await settle("failed", {});
			return { ...s, suspended: false };
		}
		if (r.kind === "failed" && r.gone) {
			const s = await settle("gone", { lastError: r.category });
			if (sub !== null) {
				await ctx.db.patch(sub._id, {
					active: false,
					secret: "",
					previousSecret: undefined,
					previousSecretExpiresAt: undefined,
					endedReason: "gone",
					lastError: r.category,
					updatedAt: args.nowMs,
				});
				await cancelOpenRows(ctx, sub._id, row._id);
			}
			return { ...s, suspended: false };
		}
		const category = r.kind === "failed" ? r.category : null;
		const retryable = r.kind === "deferred" ? true : r.kind === "failed" && r.retryable;
		const exhausted =
			attempts >= cfg.maxAttempts || args.nowMs - row.createdAt >= cfg.retryWindowMs;
		if (retryable && !exhausted) {
			const next = args.nowMs + backoffMs(attempts, cfg);
			const s = await settle("pending", {
				nextAttemptAt: next,
				...(category !== null ? { lastError: category } : {}),
			});
			const suspended =
				sub && category !== null
					? await recordOutcome(ctx, sub, true, category, cfg, args.nowMs)
					: false;
			return { ...s, suspended };
		}
		const s = await settle("failed", category !== null ? { lastError: category } : {});
		let suspended = false;
		if (sub !== null && category !== null) {
			suspended = await recordOutcome(ctx, sub, true, category, cfg, args.nowMs);
		}
		// an event is lost for good: a profile that takes control envelopes is owed a gap
		if (sub !== null && owesGap) await ctx.db.patch(sub._id, { gapPending: true });
		return { ...s, suspended };
	},
});

/** End a subscription (revoked at delivery time, R53, R68): inactive, secret dropped, open rows cancelled. */
export const endSubscription = internalMutation({
	args: { subscriptionId: v.string(), reason: v.union(v.literal("revoked"), v.literal("gone")), nowMs: v.number() },
	returns: v.object({ cancelled: v.number() }),
	handler: async (ctx, args) => {
		const sub = await ctx.db
			.query("subscriptions")
			.withIndex("by_subscriptionId", (q) => q.eq("subscriptionId", args.subscriptionId))
			.first();
		if (sub === null) return { cancelled: 0 };
		await ctx.db.patch(sub._id, {
			active: false,
			secret: "",
			previousSecret: undefined,
			previousSecretExpiresAt: undefined,
			endedReason: args.reason,
			updatedAt: args.nowMs,
		});
		return { cancelled: await cancelOpenRows(ctx, sub._id) };
	},
});

/** The owed gap envelope was delivered. */
export const clearGap = internalMutation({
	args: { subscriptionId: v.string() },
	returns: v.null(),
	handler: async (ctx, args) => {
		const sub = await ctx.db
			.query("subscriptions")
			.withIndex("by_subscriptionId", (q) => q.eq("subscriptionId", args.subscriptionId))
			.first();
		if (sub !== null && sub.gapPending === true) await ctx.db.patch(sub._id, { gapPending: false });
		return null;
	},
});

/** When the sender next has work: the earliest due time of an open row, or null. */
export const nextRunAt = internalQuery({
	args: { nowMs: v.number() },
	returns: v.union(v.number(), v.null()),
	handler: async (ctx, args) => {
		let earliest: number | null = null;
		for (const status of ["pending", "delivering"] as const) {
			const row = await ctx.db
				.query("outbox")
				.withIndex("by_status_and_nextAttemptAt", (q) => q.eq("status", status))
				.first();
			if (row !== null && (earliest === null || row.nextAttemptAt < earliest)) {
				earliest = row.nextAttemptAt;
			}
		}
		return earliest;
	},
});

/** After a run: plan the next one at the earliest open row's due time (single flight). */
export const scheduleNext = internalMutation({
	args: { nowMs: v.number() },
	returns: v.null(),
	handler: async (ctx, args) => {
		let earliest: number | null = null;
		for (const status of ["pending", "delivering"] as const) {
			const row = await ctx.db
				.query("outbox")
				.withIndex("by_status_and_nextAttemptAt", (q) => q.eq("status", status))
				.first();
			if (row !== null && (earliest === null || row.nextAttemptAt < earliest)) {
				earliest = row.nextAttemptAt;
			}
		}
		const loop = await ctx.db
			.query("deliveryLoop")
			.withIndex("by_key", (q) => q.eq("key", "loop"))
			.first();
		if (loop !== null) await ctx.db.delete(loop._id); // this run is over
		if (earliest !== null) await kickDelivery(ctx, Math.max(earliest, args.nowMs));
		return null;
	},
});
