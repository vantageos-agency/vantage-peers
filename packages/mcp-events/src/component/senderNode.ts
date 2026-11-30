"use node";
/**
 * The only Node file of the component: the sender action. Everything it decides
 * is in `../sender/*` and in the component's mutations; this file wires the
 * real network (pinned DNS + TLS, `mcp-server/src/pinnedRequest.ts`) to them.
 *
 * Runs inside the component (a Convex component may host a "use node" file;
 * the host does not need to configure anything beyond installing the
 * component). The loop is scheduler-based: `emit` wakes it (when the host called
 * `config:enableDelivery`), each run ends by planning the next one at the
 * earliest due time (`delivery:scheduleNext`).
 */
import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import {
	pinnedHttpsRequest,
	pinnedResolveHost,
} from "../../../../mcp-server/src/pinnedRequest";
import { runDelivery, verifyCallback } from "../sender/delivery";
import { makePort } from "../sender/port";
import { action, internalAction } from "./_generated/server";
import { refuse } from "./errors";

const scheduleNext = makeFunctionReference<"mutation">("delivery:scheduleNext");

/** Time budget of one exchange, and the cap on a response read (the verification echo). */
const EXCHANGE_TIMEOUT_MS = 10_000;
const ECHO_MAX_BYTES = 4096;
/** Rows per run x worst case 10 s each stays inside the 5 minute lease. */
const BATCH = 25;

const realDeps = {
	resolveHost: pinnedResolveHost,
	request: pinnedHttpsRequest,
	timeoutMs: EXCHANGE_TIMEOUT_MS,
	maxBytes: ECHO_MAX_BYTES,
};

/** One sender run: claim, deliver, plan the next. Internal: woken by the scheduler only. */
export const run = internalAction({
	args: {},
	returns: v.null(),
	handler: async (ctx) => {
		const port = makePort({
			runMutation: (ref, args) => ctx.runMutation(ref, args),
			runQuery: (ref, args) => ctx.runQuery(ref, args),
		});
		await runDelivery(port, realDeps, { now: Date.now(), limit: BATCH, leaseMs: 300_000 });
		await ctx.runMutation(scheduleNext, { nowMs: Date.now() });
		return null;
	},
});

/**
 * Verify a callback ahead of a subscription (R59-R63). The HOST calls this from
 * its own subscribe action with the principal it verified; the component never
 * resolves identity. Raises CallbackEndpointError (-32027) with a category
 * `reason`, never the endpoint's body.
 */
export const verifyEndpoint = action({
	args: {
		principal: v.string(),
		tenant: v.string(),
		url: v.string(),
		secret: v.string(),
		previousSecret: v.optional(v.string()),
	},
	returns: v.object({ verified: v.literal(true) }),
	handler: async (ctx, args) => {
		if (args.principal.trim() === "" || args.tenant.trim() === "") {
			return refuse("Forbidden", "a verified principal and tenant are required");
		}
		const port = makePort({
			runMutation: (ref, a) => ctx.runMutation(ref, a),
			runQuery: (ref, a) => ctx.runQuery(ref, a),
		});
		return await verifyCallback(port, realDeps, {
			principal: args.principal,
			tenant: args.tenant,
			url: args.url,
			secrets:
				args.previousSecret === undefined ? [args.secret] : [args.secret, args.previousSecret],
			now: Date.now(),
		});
	},
});
