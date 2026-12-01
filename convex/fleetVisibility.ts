// The claimless-master refusal switch of convex/lib/fleetVisibility.ts, as DATA.
//
// One row in `taskClosureConfig` (key CLAIMLESS_MASTER_REFUSED_KEY, value
// ["true"] = ON). No row = OFF. Internal only: set by the operator with
// `convex run` under a data token, after the MCP that forwards `verifiedActor`
// is live. No client reaches it, so it has no public gate to forget.

import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import {
	CLAIMLESS_MASTER_REFUSED_KEY,
	claimlessMasterIsRefused,
} from "./lib/fleetVisibility";

export const setClaimlessMasterRefused = internalMutation({
	args: { refused: v.boolean() },
	returns: v.object({
		previous: v.boolean(),
		current: v.boolean(),
		changed: v.boolean(),
	}),
	handler: async (ctx, args) => {
		const previous = await claimlessMasterIsRefused(ctx);
		const row = await ctx.db
			.query("taskClosureConfig")
			.withIndex("by_key", (q) => q.eq("key", CLAIMLESS_MASTER_REFUSED_KEY))
			.unique();
		const value = [args.refused ? "true" : "false"];
		if (row === null) {
			await ctx.db.insert("taskClosureConfig", {
				key: CLAIMLESS_MASTER_REFUSED_KEY,
				value,
				updatedAt: Date.now(),
			});
		} else if (previous !== args.refused) {
			await ctx.db.patch(row._id, { value, updatedAt: Date.now() });
		}
		return {
			previous,
			current: args.refused,
			changed: previous !== args.refused,
		};
	},
});
