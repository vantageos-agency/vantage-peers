// The task coordinators of the cancel right (convex/lib/reviewRouting.ts), written
// by the operator with `convex run`. Internal only: no client reaches it.

import { ConvexError, v } from "convex/values";
import {
	internalMutation,
	internalQuery,
	type QueryCtx,
} from "./_generated/server";
import { TASK_CANCEL_COORDINATORS_KEY } from "./lib/reviewRouting";

const MAX_COORDINATORS = 20;

async function storedRow(ctx: QueryCtx) {
	return await ctx.db
		.query("taskClosureConfig")
		.withIndex("by_key", (q) => q.eq("key", TASK_CANCEL_COORDINATORS_KEY))
		.unique();
}

/** Replaces the whole list; one bad ID refuses the call and writes nothing. */
export const set = internalMutation({
	args: { agentIds: v.array(v.id("agents")) },
	returns: v.object({
		previous: v.array(v.string()),
		current: v.array(v.string()),
	}),
	handler: async (ctx, args) => {
		const refuse = (reason: string, agentId?: string): never => {
			throw new ConvexError(
				`INVALID_CANCEL_COORDINATORS: ${reason} — ${JSON.stringify({ reason, agentId: agentId ?? null })}`,
			);
		};
		if (args.agentIds.length > MAX_COORDINATORS) {
			refuse(`at most ${MAX_COORDINATORS} agents`);
		}
		if (new Set(args.agentIds).size !== args.agentIds.length) {
			refuse("an agent is listed twice");
		}
		for (const agentId of args.agentIds) {
			const agent = await ctx.db.get(agentId);
			if (agent === null) refuse("no such agent", agentId);
			else if (!agent.isActive) refuse("the agent is inactive", agentId);
			else if (agent.clerkOrgId === undefined) {
				refuse("the agent carries no organisation ID", agentId);
			}
		}
		const row = await storedRow(ctx);
		const value = { value: args.agentIds, updatedAt: Date.now() };
		if (row === null) {
			await ctx.db.insert("taskClosureConfig", {
				key: TASK_CANCEL_COORDINATORS_KEY,
				...value,
			});
		} else {
			await ctx.db.patch(row._id, value);
		}
		return { previous: row?.value ?? [], current: args.agentIds };
	},
});

/** Who holds the right; null fields for an entry that names no agent. */
export const get = internalQuery({
	args: {},
	returns: v.array(
		v.object({
			agentId: v.string(),
			name: v.union(v.string(), v.null()),
			isActive: v.union(v.boolean(), v.null()),
			clerkOrgId: v.union(v.string(), v.null()),
		}),
	),
	handler: async (ctx) => {
		const row = await storedRow(ctx);
		return await Promise.all(
			(row?.value ?? []).map(async (agentId) => {
				const id = ctx.db.normalizeId("agents", agentId);
				const agent = id === null ? null : await ctx.db.get(id);
				return {
					agentId,
					name: agent?.name ?? null,
					isActive: agent?.isActive ?? null,
					clerkOrgId: agent?.clerkOrgId ?? null,
				};
			}),
		);
	},
});
