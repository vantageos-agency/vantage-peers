// STUB (RED commit) — replaced by the real migration in the GREEN commit.
import { v } from "convex/values";
import { internalMutation } from "../_generated/server";

const rowView = v.object({
	_id: v.id("githubRepoMapping"),
	repo: v.string(),
	orchestrator: v.optional(v.string()),
	reviewer: v.optional(v.string()),
	active: v.boolean(),
});

export const run = internalMutation({
	args: { dryRun: v.optional(v.boolean()) },
	returns: v.object({
		dryRun: v.boolean(),
		clerkOrgId: v.string(),
		listed: v.array(rowView),
		changed: v.array(rowView),
	}),
	handler: async (_ctx, args) => ({
		dryRun: args.dryRun ?? true,
		clerkOrgId: "",
		listed: [],
		changed: [],
	}),
});
