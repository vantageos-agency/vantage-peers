import { v } from "convex/values";
import { internalQuery } from "./_generated/server";
import {
	acceptedReviewers,
	reviewCoordinators,
	resolveReviewer,
} from "./lib/reviewRouting";

// Internal doors for convex/http.ts (HMAC / master-bearer authenticated; no Clerk
// identity). Not reachable from the public API.

export const coordinators = internalQuery({
	args: {},
	returns: v.array(v.string()),
	handler: async (ctx) => await reviewCoordinators(ctx),
});

export const acceptedForRepo = internalQuery({
	args: { repo: v.optional(v.string()) },
	returns: v.array(v.string()),
	handler: async (ctx, args) => await acceptedReviewers(ctx, args.repo),
});
