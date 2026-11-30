import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import { internalQuery, mutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { refuse } from "./errors";

async function hostRow(ctx: Pick<QueryCtx, "db">) {
	return await ctx.db
		.query("hostConfig")
		.withIndex("by_key", (q) => q.eq("key", "host"))
		.first();
}

async function upsert(
	ctx: MutationCtx,
	patch: { authorizeHandle?: string; deliveryEnabled?: boolean },
): Promise<void> {
	const row = await hostRow(ctx);
	const now = Date.now();
	if (row === null) {
		await ctx.db.insert("hostConfig", {
			key: "host",
			authorizeHandle: patch.authorizeHandle,
			deliveryEnabled: patch.deliveryEnabled ?? false,
			updatedAt: now,
		});
		return;
	}
	await ctx.db.patch(row._id, { ...patch, updatedAt: now });
}

/**
 * The host registers ONE function handle (`createFunctionHandle` of a host
 * query `({principal, tenant, eventName, argumentsJson}) => boolean`). The
 * delivery path calls it before each delivery (R67, R68, X17). Replaces any
 * earlier handle. The component never resolves identity itself.
 */
export const registerAuthorize = mutation({
	args: { handle: v.string() },
	returns: v.null(),
	handler: async (ctx, args) => {
		if (args.handle.trim() === "") {
			return refuse("InvalidParams", "handle must not be empty");
		}
		await upsert(ctx, { authorizeHandle: args.handle });
		return null;
	},
});

/** Opt in to the scheduled delivery loop: emit then wakes the sender. */
export const enableDelivery = mutation({
	args: {},
	returns: v.null(),
	handler: async (ctx) => {
		await upsert(ctx, { deliveryEnabled: true });
		return null;
	},
});

export const getAuthorizeHandle = internalQuery({
	args: {},
	returns: v.union(v.string(), v.null()),
	handler: async (ctx) => (await hostRow(ctx))?.authorizeHandle ?? null,
});

const runRef = makeFunctionReference<"action">("senderNode:run");

/**
 * Wake the sender at `atMs` unless a run is already planned at or before it.
 * Only when the host enabled delivery; otherwise nothing is scheduled.
 */
export async function kickDelivery(ctx: MutationCtx, atMs: number): Promise<void> {
	const cfg = await hostRow(ctx);
	if (cfg === null || !cfg.deliveryEnabled) return;
	const now = Date.now();
	const loop = await ctx.db
		.query("deliveryLoop")
		.withIndex("by_key", (q) => q.eq("key", "loop"))
		.first();
	if (loop !== null && loop.runAt >= now && loop.runAt <= atMs) return;
	await ctx.scheduler.runAt(Math.max(atMs, now), runRef, {});
	if (loop === null) await ctx.db.insert("deliveryLoop", { key: "loop", runAt: atMs });
	else await ctx.db.patch(loop._id, { runAt: atMs });
}
