import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { constantTimeEqual } from "./lib/constantTime";
import { deliveryConfigValidator, resolveDeliveryConfig } from "./lib/deliveryConfig";

async function sha256Hex(text: string): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
	);
	return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

function newChallenge(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(24));
	return btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

/**
 * Start (or short-circuit) the endpoint handshake for one (principal, url)
 * (R59, R61). A verified, unexpired row answers `verified: true`. Otherwise a
 * fresh single-use challenge is issued; only its SHA-256 is stored, and a new
 * call replaces any open one.
 */
export const begin = internalMutation({
	args: {
		principal: v.string(),
		tenant: v.string(),
		url: v.string(),
		nowMs: v.number(),
		config: v.optional(deliveryConfigValidator),
	},
	returns: v.union(
		v.object({ verified: v.literal(true) }),
		v.object({ verified: v.literal(false), challenge: v.string(), webhookId: v.string() }),
	),
	handler: async (ctx, args) => {
		const cfg = resolveDeliveryConfig(args.config);
		const row = await ctx.db
			.query("verifications")
			.withIndex("by_principal_and_url", (q) =>
				q.eq("principal", args.principal).eq("url", args.url),
			)
			.first();
		if (
			row !== null &&
			row.status === "verified" &&
			row.verifiedAt !== undefined &&
			args.nowMs - row.verifiedAt < cfg.verifiedTtlMs
		) {
			return { verified: true as const };
		}
		const challenge = newChallenge();
		const patch = {
			tenant: args.tenant,
			status: "pending" as const,
			challengeHash: await sha256Hex(challenge),
			challengeExpiresAt: args.nowMs + cfg.challengeTtlMs,
			verifiedAt: undefined,
			updatedAt: args.nowMs,
		};
		if (row === null) {
			await ctx.db.insert("verifications", {
				principal: args.principal,
				url: args.url,
				...patch,
			});
		} else {
			await ctx.db.patch(row._id, patch);
		}
		return {
			verified: false as const,
			challenge,
			webhookId: `msg_${crypto.randomUUID()}`,
		};
	},
});

/**
 * Settle the handshake with the challenge the endpoint echoed. Single use: the
 * open challenge is consumed whatever the outcome. The compare is constant time
 * and runs on digests, so the plaintext challenge is never read back.
 */
export const complete = internalMutation({
	args: {
		principal: v.string(),
		url: v.string(),
		echoed: v.string(),
		nowMs: v.number(),
	},
	returns: v.object({ verified: v.boolean() }),
	handler: async (ctx, args) => {
		const row = await ctx.db
			.query("verifications")
			.withIndex("by_principal_and_url", (q) =>
				q.eq("principal", args.principal).eq("url", args.url),
			)
			.first();
		if (row === null || !row.challengeHash) return { verified: false };
		const fresh =
			row.challengeExpiresAt !== undefined && args.nowMs <= row.challengeExpiresAt;
		const match = constantTimeEqual(await sha256Hex(args.echoed), row.challengeHash);
		const ok = fresh && match;
		await ctx.db.patch(row._id, {
			status: ok ? "verified" : "pending",
			challengeHash: undefined,
			challengeExpiresAt: undefined,
			verifiedAt: ok ? args.nowMs : undefined,
			updatedAt: args.nowMs,
		});
		return { verified: ok };
	},
});

/** Is this (principal, url) verified and unexpired? Read-only; never starts a handshake. */
export const isVerified = internalQuery({
	args: {
		principal: v.string(),
		url: v.string(),
		nowMs: v.number(),
		config: v.optional(deliveryConfigValidator),
	},
	returns: v.boolean(),
	handler: async (ctx, args) => {
		const cfg = resolveDeliveryConfig(args.config);
		const row = await ctx.db
			.query("verifications")
			.withIndex("by_principal_and_url", (q) =>
				q.eq("principal", args.principal).eq("url", args.url),
			)
			.first();
		return (
			row !== null &&
			row.status === "verified" &&
			row.verifiedAt !== undefined &&
			args.nowMs - row.verifiedAt < cfg.verifiedTtlMs
		);
	},
});
