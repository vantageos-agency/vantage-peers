// dependencyEdges:reconcile — removes the stale edges of one task, deriving the wanted
// set from the live row (lib/dependencyEdges.ts syncEdgesDeferred schedules it).
// Internal: never client-facing. Idempotent: a row whose edges are already equal to its
// dependsOn is a no-op, and a deleted row has none.

import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { syncEdgesOfChild } from "./lib/dependencyEdges";

export const reconcile = internalMutation({
	args: { childId: v.id("tasks") },
	returns: v.null(),
	handler: async (ctx, args) => {
		const row = await ctx.db.get(args.childId);
		await syncEdgesOfChild(ctx, args.childId, row?.dependsOn);
		return null;
	},
});
