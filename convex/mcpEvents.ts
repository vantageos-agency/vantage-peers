import {
	createFunctionHandle,
	makeFunctionReference,
	paginationOptsValidator,
} from "convex/server";
import { ConvexError, v } from "convex/values";
import {
	McpEvents,
	type McpEventsComponent,
	type VerifyEndpointArgs,
	type VerifyEndpointRef,
} from "../packages/mcp-events/src/client";
import { components, internal } from "./_generated/api";
import type { QueryCtx } from "./_generated/server";
import { internalMutation, internalQuery } from "./_generated/server";
import { authorizeEvent } from "./lib/mcpEventsAuthorize";
import {
	requireResolvedCaller,
	verifiedActorValidator,
	withOrgScope,
} from "./lib/auth";
import { eventsCallerOf, requireEventsClaim } from "./lib/mcpEventsCaller";
import {
	resolveVerifiedPerson,
	verifiedPersonValidator,
} from "./lib/personPrincipal";
import { resolveVerifiedOrgScope, verifiedOrgValidator } from "./lib/verifiedOrg";
import { mutation, query } from "./lib/functions";

// ─────────────────────────────────────────────────────────────────────────────
// MCP Events, host side (task k1764xw6f0gt278k1ew4r1nqcn8fjach, slice 3).
//
// The shared component (packages/mcp-events) owns descriptors, subscriptions, the
// outbox and the sender. It never resolves identity: THIS module does, from the
// verified caller (convex/lib/mcpEventsCaller.ts), and hands the component the
// principal and tenant. The four public doors below are the ones the MCP wire
// adapter (mcp-server/src/events/adapter.ts) calls, each through the door call
// path with the caller's verified claim (S-28). No argument names who the caller
// is; `hostClass` only selects a delivery profile (webhook-id form, error-code
// set) and grants nothing.
//
// No VantagePeers event type exists yet (task E2 k177gc03y7ch2v7sey4d6gtvmx8fjc90):
// the descriptor table is empty and `authorizeEvent` refuses an event with no
// registered rule, so these doors serve an empty catalogue and refuse every
// subscription until E2 adds descriptors and rules.
//
// DEPLOY DATA STEP (once per deployment, after the Convex deploy and before the
// MCP rollout): `npx convex run mcpEvents:enableDelivery`. It registers the
// delivery-time authorize handle (`authorizeDelivery`) and the function handle of
// the Node sender (convex/mcpEventsSender.ts `run`) with the component and turns
// the scheduled sender on. With no sender handle registered nothing is scheduled.
// Until it runs, subscriptions are accepted and events are logged, but no
// webhook is sent. Re-running it is safe (idempotent).
// ─────────────────────────────────────────────────────────────────────────────

const events = new McpEvents<QueryCtx>(
	components.mcpEvents as unknown as McpEventsComponent,
	{
		authorize: (ctx, request) => authorizeEvent(ctx, request),
		// The Node sender lives in the host (a component cannot run Node). A named,
		// explicitly typed reference rather than `internal.mcpEventsSender...`: the
		// generated `internal` type depends on this module's own type, which would
		// make `events` circular (TS7022).
		verifyEndpoint: makeFunctionReference<
			"action",
			VerifyEndpointArgs,
			{ verified: true }
		>("mcpEventsSender:verifyEndpoint") as unknown as VerifyEndpointRef,
	},
);

const descriptorValidator = v.object({
	name: v.string(),
	description: v.string(),
	descriptionI18n: v.optional(v.record(v.string(), v.string())),
	delivery: v.array(
		v.union(v.literal("poll"), v.literal("push"), v.literal("webhook")),
	),
	inputSchemaJson: v.string(),
	payloadSchemaJson: v.string(),
	replay: v.boolean(),
});

/** The caller's arguments are JSON text (a Convex value cannot carry an arbitrary JSON object). */
function parseArguments(argumentsJson: string): Record<string, unknown> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(argumentsJson);
	} catch {
		parsed = undefined;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new ConvexError({
			code: -32602,
			kind: "InvalidParams",
			message: "arguments must be a JSON object",
		});
	}
	return parsed as Record<string, unknown>;
}

/** `events/list`: the descriptors visible to the caller's host class, one page. */
export const listEvents = query({
	args: {
		paginationOpts: paginationOptsValidator,
		hostClass: v.optional(v.string()),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({
		page: v.array(descriptorValidator),
		isDone: v.boolean(),
		continueCursor: v.string(),
		splitCursor: v.optional(v.union(v.string(), v.null())),
		pageStatus: v.optional(
			v.union(
				v.literal("SplitRecommended"),
				v.literal("SplitRequired"),
				v.null(),
			),
		),
	}),
	handler: async (ctx, args) => {
		// Descriptors are catalogue data (no tenant rows): any RESOLVED caller reads
		// them, and a claim, when carried, is resolved like at every events door.
		const transport = await withOrgScope(ctx);
		requireResolvedCaller(transport, "mcpEvents:listEvents");
		requireEventsClaim(transport, args, "mcpEvents:listEvents");
		await resolveVerifiedOrgScope(
			ctx,
			transport,
			args.verifiedOrg,
			"mcpEvents:listEvents",
		);
		return await events.listEvents(ctx, {
			paginationOpts: args.paginationOpts,
			hostClass: args.hostClass,
		});
	},
});

/** `events/subscribe`: idempotent upsert on (principal, url, event, arguments). */
export const subscribe = mutation({
	args: {
		url: v.string(),
		eventName: v.string(),
		argumentsJson: v.string(),
		secret: v.string(),
		ttlMs: v.optional(v.union(v.number(), v.null())),
		hostClass: v.optional(v.string()),
		// The transport's verified claims (door call path, S-28): believed from the
		// service account only, resolved against live rows; never "who am I" by argument.
		verifiedOrg: v.optional(verifiedOrgValidator),
		verifiedPerson: v.optional(verifiedPersonValidator),
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: v.object({
		id: v.string(),
		refreshBefore: v.number(),
		cursor: v.union(v.string(), v.null()),
		created: v.boolean(),
	}),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — called by mcp-server/src/events/adapter.ts (imperative events/subscribe), no dashboard subscriber; a refusal is a coded RBAC_DENIED or a component error (data.code), never a render crash.
		const transport = await withOrgScope(ctx);
		requireResolvedCaller(transport, "mcpEvents:subscribe");
		requireEventsClaim(transport, args, "mcpEvents:subscribe");
		const scope =
			args.verifiedPerson !== undefined
				? await resolveVerifiedPerson(ctx, transport, args.verifiedPerson, {
						door: "mcpEvents:subscribe",
						agentProof: args.verifiedActor !== undefined,
					})
				: await resolveVerifiedOrgScope(
						ctx,
						transport,
						args.verifiedOrg,
						"mcpEvents:subscribe",
					);
		const caller = await eventsCallerOf(
			ctx,
			transport,
			scope,
			args,
			"mcpEvents:subscribe",
		);
		return await events.subscribe(
			ctx,
			{ ...caller, hostClass: args.hostClass },
			{
				url: args.url,
				eventName: args.eventName,
				arguments: parseArguments(args.argumentsJson),
				secret: args.secret,
				ttlMs: args.ttlMs,
			},
		);
	},
});

/** `events/unsubscribe`: ends the caller's own subscription; another principal's is unreachable. */
export const unsubscribe = mutation({
	args: {
		url: v.string(),
		eventName: v.string(),
		argumentsJson: v.string(),
		// The transport's verified claims (door call path, S-28): believed from the
		// service account only, resolved against live rows; never "who am I" by argument.
		verifiedOrg: v.optional(verifiedOrgValidator),
		verifiedPerson: v.optional(verifiedPersonValidator),
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: v.object({ removed: v.boolean() }),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — called by mcp-server/src/events/adapter.ts (imperative events/unsubscribe), no dashboard subscriber; a refusal is a coded RBAC_DENIED, never a render crash.
		const transport = await withOrgScope(ctx);
		requireResolvedCaller(transport, "mcpEvents:unsubscribe");
		requireEventsClaim(transport, args, "mcpEvents:unsubscribe");
		const scope =
			args.verifiedPerson !== undefined
				? await resolveVerifiedPerson(ctx, transport, args.verifiedPerson, {
						door: "mcpEvents:unsubscribe",
						agentProof: args.verifiedActor !== undefined,
					})
				: await resolveVerifiedOrgScope(
						ctx,
						transport,
						args.verifiedOrg,
						"mcpEvents:unsubscribe",
					);
		const caller = await eventsCallerOf(
			ctx,
			transport,
			scope,
			args,
			"mcpEvents:unsubscribe",
		);
		return await events.unsubscribe(ctx, caller, {
			url: args.url,
			eventName: args.eventName,
			arguments: parseArguments(args.argumentsJson),
		});
	},
});

/** `events/poll`: one stateless read of the replay log for the caller's tenant. */
export const poll = query({
	args: {
		eventName: v.string(),
		argumentsJson: v.string(),
		cursor: v.optional(v.union(v.string(), v.null())),
		maxEvents: v.optional(v.number()),
		maxAgeMs: v.optional(v.number()),
		// Passed in: a query must be deterministic.
		nowMs: v.number(),
		hostClass: v.optional(v.string()),
		// The transport's verified claims (door call path, S-28): believed from the
		// service account only, resolved against live rows; never "who am I" by argument.
		verifiedOrg: v.optional(verifiedOrgValidator),
		verifiedPerson: v.optional(verifiedPersonValidator),
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: v.object({
		events: v.array(
			v.object({
				eventId: v.string(),
				name: v.string(),
				timestamp: v.string(),
				dataJson: v.string(),
				cursor: v.string(),
			}),
		),
		cursor: v.union(v.string(), v.null()),
		hasMore: v.boolean(),
		truncated: v.boolean(),
		nextPollMs: v.number(),
	}),
	handler: async (ctx, args) => {
		const transport = await withOrgScope(ctx);
		requireResolvedCaller(transport, "mcpEvents:poll");
		requireEventsClaim(transport, args, "mcpEvents:poll");
		const scope =
			args.verifiedPerson !== undefined
				? await resolveVerifiedPerson(ctx, transport, args.verifiedPerson, {
						door: "mcpEvents:poll",
						agentProof: args.verifiedActor !== undefined,
					})
				: await resolveVerifiedOrgScope(
						ctx,
						transport,
						args.verifiedOrg,
						"mcpEvents:poll",
					);
		const caller = await eventsCallerOf(
			ctx,
			transport,
			scope,
			args,
			"mcpEvents:poll",
		);
		return await events.pollRaw(
			ctx,
			{ ...caller, hostClass: args.hostClass },
			{
				eventName: args.eventName,
				arguments: parseArguments(args.argumentsJson),
				cursor: args.cursor,
				maxEvents: args.maxEvents,
				maxAgeMs: args.maxAgeMs,
				nowMs: args.nowMs,
			},
		);
	},
});

/**
 * The delivery-time authorize the component calls before every delivery (X17),
 * through the function handle `enableDelivery` registers. Internal: not
 * reachable from a client. Any doubt, including unreadable arguments, is false.
 */
export const authorizeDelivery = internalQuery({
	args: {
		principal: v.string(),
		tenant: v.string(),
		eventName: v.string(),
		argumentsJson: v.string(),
	},
	returns: v.boolean(),
	handler: async (ctx, args) => {
		let parsed: Record<string, unknown>;
		try {
			parsed = parseArguments(args.argumentsJson);
		} catch {
			return false;
		}
		return await authorizeEvent(ctx, {
			principal: args.principal,
			tenant: args.tenant,
			eventName: args.eventName,
			arguments: parsed,
		});
	},
});

/**
 * The deploy data step: register the delivery-time authorize handle and the
 * Node sender's handle with the component, then turn the scheduled sender on. Run once per deployment with
 * `npx convex run mcpEvents:enableDelivery`; internal, so a client cannot call it.
 */
export const enableDelivery = internalMutation({
	args: {},
	returns: v.null(),
	handler: async (ctx) => {
		const handle = await createFunctionHandle(internal.mcpEvents.authorizeDelivery);
		await events.registerAuthorize(ctx, handle);
		const senderHandle = await createFunctionHandle(internal.mcpEventsSender.run);
		await events.registerSender(ctx, senderHandle);
		await events.enableDelivery(ctx);
		return null;
	},
});
