import { v } from "convex/values";
import {
	mutation,
	query,
	type MutationCtx,
} from "./_generated/server";
import { refuse } from "./errors";
import { parseArguments } from "./lib/args";
import { formatCursor } from "./lib/cursor";
import { type Limits, limitsValidator, resolveLimits } from "./lib/limits";
import { deriveSubscriptionId, requirePrincipal, requireTenant } from "./lib/principal";
import { getDescriptor, resolveProfile, visibleTo } from "./lib/registry";
import { failureCategory } from "./schema";

/** `whsec_` + base64 of 24 to 64 bytes (R31). */
function requireSecretShape(secret: string, codeSet: string): void {
	const m = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
	let bytes = -1;
	if (m !== null) {
		try {
			bytes = atob(m[1]).length;
		} catch {
			bytes = -1;
		}
	}
	if (bytes < 24 || bytes > 64) {
		refuse(
			"InvalidParams",
			"delivery.secret must be whsec_ followed by base64 of 24 to 64 bytes",
			codeSet,
		);
	}
}

/** Callback URLs are https only (R32). Returns the normalised form. */
function requireHttpsUrl(url: string, codeSet: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return refuse("InvalidParams", "delivery.url is not a valid URL", codeSet);
	}
	if (parsed.protocol !== "https:") {
		return refuse("InvalidParams", "delivery.url must use https", codeSet);
	}
	return parsed.href;
}

/**
 * Granted lifetime (R36, R37, X06, X07): the suggestion clamped to the
 * configured floor and ceiling; absent means the default; `null` (the client
 * asked for no expiry) is answered with the ceiling. A finite grant, always.
 */
function grantTtl(
	suggestion: number | null | undefined,
	limits: Limits,
	codeSet: string,
): number {
	if (suggestion === null) return limits.ttlCeilingMs;
	const wanted = suggestion ?? limits.ttlDefaultMs;
	if (!Number.isFinite(wanted) || wanted <= 0) {
		return refuse("InvalidParams", "ttlMs must be a positive number or null", codeSet);
	}
	return Math.min(Math.max(wanted, limits.ttlFloorMs), limits.ttlCeilingMs);
}

async function headSeq(
	ctx: Pick<MutationCtx, "db">,
	tenant: string,
	eventName: string,
): Promise<number> {
	const last = await ctx.db
		.query("eventLog")
		.withIndex("by_tenant_and_eventName_and_seq", (q) =>
			q.eq("tenant", tenant).eq("eventName", eventName),
		)
		.order("desc")
		.first();
	return last?.seq ?? 0;
}

export const subscribeArgs = {
	// Verified by the HOST (its ctx.auth / actor); the component never resolves it.
	principal: v.string(),
	tenant: v.string(),
	// The host's own decision, computed for THIS (principal, event, arguments).
	authorized: v.boolean(),
	hostClass: v.optional(v.string()),
	url: v.string(),
	eventName: v.string(),
	argumentsJson: v.string(),
	secret: v.string(),
	ttlMs: v.optional(v.union(v.number(), v.null())),
	limits: v.optional(limitsValidator),
};

export const subscribeReturns = v.object({
	id: v.string(),
	refreshBefore: v.number(),
	cursor: v.union(v.string(), v.null()),
	created: v.boolean(),
});

/** `events/subscribe` (R31-R37, R40, R67): idempotent upsert on the scoped key. */
export const subscribe = mutation({
	args: subscribeArgs,
	returns: subscribeReturns,
	handler: async (ctx, args) => {
		const profile = await resolveProfile(ctx, args.hostClass);
		const codeSet = profile.errorCodeSet;
		requirePrincipal(args.principal, codeSet);
		requireTenant(args.tenant, codeSet);
		const limits = resolveLimits(args.limits, codeSet);
		const url = requireHttpsUrl(args.url, codeSet);
		requireSecretShape(args.secret, codeSet);
		const { canonical } = parseArguments(args.argumentsJson, codeSet);

		const descriptor = await getDescriptor(ctx, args.eventName);
		if (descriptor === null || !visibleTo(descriptor, args.hostClass)) {
			return refuse("NotFound", `unknown event "${args.eventName}"`, codeSet);
		}
		if (!descriptor.delivery.includes("webhook")) {
			return refuse(
				"Unsupported",
				`event "${args.eventName}" does not offer webhook delivery`,
				codeSet,
			);
		}
		if (!args.authorized) {
			return refuse("Forbidden", "not authorized to subscribe to this event", codeSet);
		}

		const ttl = grantTtl(args.ttlMs, limits, codeSet);
		const now = Date.now();
		const refreshBefore = now + ttl;
		const subscriptionId = await deriveSubscriptionId(
			args.principal,
			url,
			args.eventName,
			canonical,
		);
		const existing = await ctx.db
			.query("subscriptions")
			.withIndex("by_subscriptionId", (q) => q.eq("subscriptionId", subscriptionId))
			.first();
		if (existing !== null && existing.principal !== args.principal) {
			return refuse("Forbidden", "subscription belongs to another principal", codeSet);
		}
		const live = existing !== null && existing.active && existing.refreshBefore > now;

		if (!live) {
			const open = await ctx.db
				.query("subscriptions")
				.withIndex("by_principal_and_active_and_refreshBefore", (q) =>
					q.eq("principal", args.principal).eq("active", true).gt("refreshBefore", now),
				)
				.take(limits.maxSubscriptionsPerPrincipal);
			if (open.length >= limits.maxSubscriptionsPerPrincipal) {
				return refuse(
					"ResourceExhausted",
					"subscription limit reached for this principal",
					codeSet,
				);
			}
		}

		const cursor = descriptor.replay
			? formatCursor(await headSeq(ctx, args.tenant, args.eventName))
			: null;

		if (existing === null) {
			await ctx.db.insert("subscriptions", {
				subscriptionId,
				principal: args.principal,
				tenant: args.tenant,
				hostClass: args.hostClass,
				url,
				eventName: args.eventName,
				argumentsKey: canonical,
				secret: args.secret,
				active: true,
				refreshBefore,
				createdAt: now,
				updatedAt: now,
			});
			return { id: subscriptionId, refreshBefore, cursor, created: true };
		}

		// Rotation (R40, X08): a different secret on a live subscription keeps the
		// old one for a grace window so the sender can sign with both.
		const rotating = existing.active && existing.secret !== "" && existing.secret !== args.secret;
		await ctx.db.patch(existing._id, {
			tenant: args.tenant,
			hostClass: args.hostClass,
			secret: args.secret,
			active: true,
			refreshBefore,
			updatedAt: now,
			// a successful refresh reactivates a suspended or ended subscription (R56)
			suspendedAt: undefined,
			recentOutcomes: undefined,
			endedReason: undefined,
			...(rotating
				? {
						previousSecret: existing.secret,
						previousSecretExpiresAt: now + limits.secretGraceMs,
					}
				: {}),
			...(existing.active ? {} : { previousSecret: undefined, previousSecretExpiresAt: undefined }),
		});
		return { id: subscriptionId, refreshBefore, cursor, created: false };
	},
});

export const unsubscribeArgs = {
	principal: v.string(),
	url: v.string(),
	eventName: v.string(),
	argumentsJson: v.string(),
};

/**
 * `events/unsubscribe` (R42): resolved by the same key. The id is derived from
 * the CALLER's principal, so another principal's subscription is unreachable;
 * the principal is checked on the row as well.
 */
export const unsubscribe = mutation({
	args: unsubscribeArgs,
	returns: v.object({ removed: v.boolean() }),
	handler: async (ctx, args) => {
		requirePrincipal(args.principal, "final");
		const url = requireHttpsUrl(args.url, "final");
		const { canonical } = parseArguments(args.argumentsJson, "final");
		const subscriptionId = await deriveSubscriptionId(
			args.principal,
			url,
			args.eventName,
			canonical,
		);
		const row = await ctx.db
			.query("subscriptions")
			.withIndex("by_subscriptionId", (q) => q.eq("subscriptionId", subscriptionId))
			.first();
		if (row === null || row.principal !== args.principal || !row.active) {
			return { removed: false };
		}
		await ctx.db.patch(row._id, {
			active: false,
			secret: "",
			previousSecret: undefined,
			previousSecretExpiresAt: undefined,
			updatedAt: Date.now(),
		});
		return { removed: true };
	},
});

export const getSubscription = query({
	args: unsubscribeArgs,
	returns: v.union(
		v.null(),
		v.object({
			id: v.string(),
			eventName: v.string(),
			url: v.string(),
			argumentsJson: v.string(),
			hostClass: v.union(v.string(), v.null()),
			active: v.boolean(),
			refreshBefore: v.number(),
			createdAt: v.number(),
			updatedAt: v.number(),
		}),
	),
	handler: async (ctx, args) => {
		requirePrincipal(args.principal, "final");
		const url = requireHttpsUrl(args.url, "final");
		const { canonical } = parseArguments(args.argumentsJson, "final");
		const subscriptionId = await deriveSubscriptionId(
			args.principal,
			url,
			args.eventName,
			canonical,
		);
		const row = await ctx.db
			.query("subscriptions")
			.withIndex("by_subscriptionId", (q) => q.eq("subscriptionId", subscriptionId))
			.first();
		if (row === null || row.principal !== args.principal) return null;
		return {
			id: row.subscriptionId,
			eventName: row.eventName,
			url: row.url,
			argumentsJson: row.argumentsKey,
			hostClass: row.hostClass ?? null,
			active: row.active,
			refreshBefore: row.refreshBefore,
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
		};
	},
});

/** `deliveryStatus` (R55, X15), read from outbox data. Null for an unknown key. */
export const deliveryStatus = query({
	args: { ...unsubscribeArgs, nowMs: v.number() },
	returns: v.union(
		v.null(),
		v.object({
			active: v.boolean(),
			pending: v.number(),
			lastDeliveryAt: v.union(v.number(), v.null()),
			lastError: v.union(failureCategory, v.null()),
			throttled: v.boolean(),
			retryAfterMs: v.union(v.number(), v.null()),
		}),
	),
	handler: async (ctx, args) => {
		requirePrincipal(args.principal, "final");
		const url = requireHttpsUrl(args.url, "final");
		const { canonical } = parseArguments(args.argumentsJson, "final");
		const subscriptionId = await deriveSubscriptionId(
			args.principal,
			url,
			args.eventName,
			canonical,
		);
		const sub = await ctx.db
			.query("subscriptions")
			.withIndex("by_subscriptionId", (q) => q.eq("subscriptionId", subscriptionId))
			.first();
		if (sub === null || sub.principal !== args.principal) return null;
		const byStatus = (status: "pending" | "delivered" | "failed") =>
			ctx.db
				.query("outbox")
				.withIndex("by_subscription_and_status", (q) =>
					q.eq("subscription", sub._id).eq("status", status),
				);
		const pending = await byStatus("pending").take(100);
		const lastDelivered = await byStatus("delivered").order("desc").first();
		const lastFailed = await byStatus("failed").order("desc").first();
		const suspended = sub.suspendedAt !== undefined;
		// sub.lastError: a category, null once a later delivery succeeded; undefined
		// (never written) falls back to the newest failed outbox row.
		const lastError =
			sub.lastError !== undefined ? sub.lastError : (lastFailed?.lastError ?? null);
		return {
			active: sub.active && sub.refreshBefore > args.nowMs && !suspended,
			pending: pending.length,
			lastDeliveryAt: lastDelivered?.deliveredAt ?? null,
			lastError,
			throttled: suspended,
			retryAfterMs: null,
		};
	},
});

/**
 * Secrets the sender signs with: the current one, plus the previous one while
 * its grace window is open (R40). The only reader of a secret. Public inside
 * the component because the host's Node sender (a component cannot run Node)
 * calls it as `components.mcpEvents.subscriptions.signingSecrets`; a component
 * function is reachable from its parent app only, never from a client, and the
 * host must never wrap it in a public function.
 */
export const signingSecrets = query({
	args: { subscriptionId: v.string(), nowMs: v.number() },
	returns: v.object({ secrets: v.array(v.string()) }),
	handler: async (ctx, args) => {
		const row = await ctx.db
			.query("subscriptions")
			.withIndex("by_subscriptionId", (q) => q.eq("subscriptionId", args.subscriptionId))
			.first();
		if (row === null || !row.active || row.secret === "") return { secrets: [] };
		const secrets = [row.secret];
		if (
			row.previousSecret !== undefined &&
			row.previousSecretExpiresAt !== undefined &&
			args.nowMs < row.previousSecretExpiresAt
		) {
			secrets.push(row.previousSecret);
		}
		return { secrets };
	},
});
