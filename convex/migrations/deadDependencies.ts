// RED stub: the inventory door exists and answers an empty page, so the pole
// asserts behaviour, not a missing module. Replaced in the GREEN commit.
import { v } from "convex/values";
import { internalQuery } from "../_generated/server";

export const inventory = internalQuery({
	args: {
		status: v.union(v.literal("todo"), v.literal("blocked")),
		cursor: v.optional(v.union(v.string(), v.null())),
		numItems: v.optional(v.number()),
	},
	returns: v.object({
		entries: v.array(v.any()),
		deadCount: v.number(),
		scanned: v.number(),
		isDone: v.boolean(),
		continueCursor: v.string(),
	}),
	handler: async () => ({ entries: [], deadCount: 0, scanned: 0, isDone: true, continueCursor: "" }),
});
