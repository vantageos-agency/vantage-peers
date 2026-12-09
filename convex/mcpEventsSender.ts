"use node";
/**
 * MCP Events, the Node sender (task k17ejk3vjgqtk7qgsm06tz33ws8kr75h).
 *
 * A Convex component cannot run the Node runtime, so the sender that needs the
 * pinned DNS + TLS exchange (`mcp-server/src/pinnedRequest.ts`, SSRF-safe: every
 * address public, resolve once, no redirect, capped body) lives here, in the
 * host. Everything it decides is in `packages/mcp-events/src/sender/*`; this file
 * only wires the real network to it and reaches the component's data through
 * `components.mcpEvents`.
 *
 * Both functions are INTERNAL: `run` is woken by the component's scheduler
 * through the function handle `mcpEvents:enableDelivery` registers, and
 * `verifyEndpoint` is called by the host's own subscribe path (client.ts).
 */
import { v } from "convex/values";
import type { McpEventsComponent } from "../packages/mcp-events/src/client";
import { createSender } from "../packages/mcp-events/src/sender/host";
import {
	pinnedHttpsRequest,
	pinnedResolveHost,
} from "../mcp-server/src/pinnedRequest";
import { components } from "./_generated/api";
import { internalAction } from "./_generated/server";

/** Time budget of one exchange, and the cap on a response read (the verification echo). */
const EXCHANGE_TIMEOUT_MS = 10_000;
const ECHO_MAX_BYTES = 4096;

const sender = createSender(components.mcpEvents as unknown as McpEventsComponent, {
	resolveHost: pinnedResolveHost,
	request: pinnedHttpsRequest,
	timeoutMs: EXCHANGE_TIMEOUT_MS,
	maxBytes: ECHO_MAX_BYTES,
});

/** One sender run: claim, deliver, plan the next. Woken by the scheduler only. */
export const run = internalAction({
	args: {},
	returns: v.null(),
	handler: async (ctx) => await sender.run(ctx),
});

/**
 * Verify a callback ahead of a subscription (R59-R63) with the principal the
 * host verified. Raises CallbackEndpointError (-32027) with a category `reason`,
 * never the endpoint's body.
 */
export const verifyEndpoint = internalAction({
	args: {
		principal: v.string(),
		tenant: v.string(),
		url: v.string(),
		secret: v.string(),
		previousSecret: v.optional(v.string()),
	},
	returns: v.object({ verified: v.literal(true) }),
	handler: async (ctx, args) => await sender.verifyEndpoint(ctx, args),
});
