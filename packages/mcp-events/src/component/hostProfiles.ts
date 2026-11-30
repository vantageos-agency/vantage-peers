import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { isKnownErrorCodeSet, refuse } from "./errors";
import { resolveProfile } from "./lib/registry";
import { webhookIdMode } from "./schema";

export const profileReturns = v.object({
	hostClass: v.string(),
	webhookIdMode,
	controlEnvelopes: v.boolean(),
	errorCodeSet: v.string(),
	source: v.union(v.literal("row"), v.literal("fallback")),
});

/** Create or replace the profile of one host class. Host-side configuration. */
export const upsertHostProfile = mutation({
	args: {
		hostClass: v.string(),
		webhookIdMode,
		controlEnvelopes: v.boolean(),
		errorCodeSet: v.string(),
	},
	returns: v.object({ created: v.boolean() }),
	handler: async (ctx, args) => {
		if (args.hostClass.trim() === "") {
			refuse("InvalidParams", "hostClass must not be empty");
		}
		if (!isKnownErrorCodeSet(args.errorCodeSet)) {
			refuse("InvalidParams", `unknown errorCodeSet "${args.errorCodeSet}"`);
		}
		const existing = await ctx.db
			.query("hostProfiles")
			.withIndex("by_hostClass", (q) => q.eq("hostClass", args.hostClass))
			.first();
		const doc = {
			hostClass: args.hostClass,
			webhookIdMode: args.webhookIdMode,
			controlEnvelopes: args.controlEnvelopes,
			errorCodeSet: args.errorCodeSet,
			updatedAt: Date.now(),
		};
		if (existing === null) {
			await ctx.db.insert("hostProfiles", doc);
			return { created: true };
		}
		await ctx.db.replace(existing._id, doc);
		return { created: false };
	},
});

export const getHostProfile = query({
	args: { hostClass: v.string() },
	returns: profileReturns,
	handler: async (ctx, args) => await resolveProfile(ctx, args.hostClass),
});
