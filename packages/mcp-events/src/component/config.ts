import type { FunctionReference } from "convex/server";
import { v } from "convex/values";
import { mutation, type MutationCtx, query, type QueryCtx } from "./_generated/server";
import { refuse } from "./errors";

async function hostRow(ctx: Pick<QueryCtx, "db">) {
	return await ctx.db
		.query("hostConfig")
		.withIndex("by_key", (q) => q.eq("key", "host"))
		.first();
}

async function upsert(
	ctx: MutationCtx,
	patch: { authorizeHandle?: string; senderHandle?: string; deliveryEnabled?: boolean },
): Promise<void> {
	const row = await hostRow(ctx);
	const now = Date.now();
	if (row === null) {
		await ctx.db.insert("hostConfig", {
			key: "host",
			authorizeHandle: patch.authorizeHandle,
			senderHandle: patch.senderHandle,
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

/**
 * The host registers the function handle of its Node sender action
 * (`createFunctionHandle` of an internal action taking no arguments). A Convex
 * component cannot run the Node runtime, so the sender lives in the host and
 * the scheduler wakes it through this handle. Replaces any earlier handle.
 * With none registered nothing is ever scheduled (fail closed).
 */
export const registerSender = mutation({
	args: { handle: v.string() },
	returns: v.null(),
	handler: async (ctx, args) => {
		if (args.handle.trim() === "") {
			return refuse("InvalidParams", "handle must not be empty");
		}
		await upsert(ctx, { senderHandle: args.handle });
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

/**
 * Read by the host's sender. A component function is reachable from its parent
 * app only, never from a client. Returns the registered authorize handle, if any.
 */
export const getAuthorizeHandle = query({
	args: {},
	returns: v.union(v.string(), v.null()),
	handler: async (ctx) => (await hostRow(ctx))?.authorizeHandle ?? null,
});

/**
 * Wake the sender at `atMs` unless a run is already planned at or before it.
 * Only when the host enabled delivery AND registered its sender handle;
 * otherwise nothing is scheduled.
 */
export async function kickDelivery(ctx: MutationCtx, atMs: number): Promise<void> {
	const cfg = await hostRow(ctx);
	if (cfg === null || !cfg.deliveryEnabled) return;
	if (cfg.senderHandle === undefined || cfg.senderHandle === "") return;
	const now = Date.now();
	const loop = await ctx.db
		.query("deliveryLoop")
		.withIndex("by_key", (q) => q.eq("key", "loop"))
		.first();
	if (loop !== null && loop.runAt >= now && loop.runAt <= atMs) return;
	// A function handle is a string standing for an (internal) function reference.
	const sender = cfg.senderHandle as unknown as FunctionReference<"action", "internal">;
	await ctx.scheduler.runAt(Math.max(atMs, now), sender, {});
	if (loop === null) await ctx.db.insert("deliveryLoop", { key: "loop", runAt: atMs });
	else await ctx.db.patch(loop._id, { runAt: atMs });
}
