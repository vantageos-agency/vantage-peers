/**
 * The sender, as a factory a HOST instantiates inside its own `"use node"` file.
 *
 * A Convex component cannot run the Node runtime (`"use node"` is refused in a
 * component directory), and the sender needs Node for the pinned DNS and TLS
 * exchange. So the component keeps only the data (outbox, verification state,
 * schedule) and the host runs the network: it passes the pinned transport in as
 * `deps`, and reaches the component through `components.mcpEvents`. Nothing here
 * imports a Node module; the host file does that.
 *
 *   // convex/mcpEventsSender.ts
 *   "use node";
 *   const sender = createSender(components.mcpEvents, { resolveHost, request, ... });
 *   export const run = internalAction({ args: {}, returns: v.null(),
 *     handler: (ctx) => sender.run(ctx) });
 *
 * The loop is scheduler-based: `emit` wakes the host action through the function
 * handle the host registered (`config:registerSender`), and each run ends by
 * planning the next one at the earliest due time (`delivery:scheduleNext`).
 */
import type { PinnedDeps } from "../../../../mcp-server/src/pinnedRequest";
import type { McpEventsComponent, VerifyEndpointArgs } from "../client";
import { refuse } from "../component/errors";
import { runDelivery, verifyCallback } from "./delivery";
import { makePort, type PortRefs, type Runner } from "./port";

/** Rows per run x worst case 10 s each stays inside the 5 minute lease. */
const BATCH = 25;
const LEASE_MS = 300_000;

/** What a host action context offers the sender: the two runners and nothing else. */
export type SenderCtx = Runner;

/** The component references the sender reads, from `components.mcpEvents`. */
export type SenderComponent = Pick<
	McpEventsComponent,
	"delivery" | "verification" | "subscriptions" | "config"
>;

export function portRefsOf(component: SenderComponent): PortRefs {
	return {
		claim: component.delivery.claim,
		complete: component.delivery.complete,
		endSubscription: component.delivery.endSubscription,
		clearGap: component.delivery.clearGap,
		begin: component.verification.begin,
		verify: component.verification.complete,
		isVerified: component.verification.isVerified,
		secrets: component.subscriptions.signingSecrets,
		handle: component.config.getAuthorizeHandle,
	};
}

export function createSender(component: SenderComponent, deps: PinnedDeps) {
	const refs = portRefsOf(component);
	return {
		/** One sender run: claim, deliver, plan the next. Wire it as an INTERNAL action. */
		async run(ctx: SenderCtx): Promise<null> {
			const port = makePort(ctx, refs);
			await runDelivery(port, deps, { now: Date.now(), limit: BATCH, leaseMs: LEASE_MS });
			await ctx.runMutation(component.delivery.scheduleNext, { nowMs: Date.now() });
			return null;
		},

		/**
		 * Verify a callback ahead of a subscription (R59-R63). The host calls this
		 * with the principal it verified; the component never resolves identity.
		 * Raises CallbackEndpointError (-32027) with a category `reason`, never the
		 * endpoint's body.
		 */
		async verifyEndpoint(ctx: SenderCtx, args: VerifyEndpointArgs): Promise<{ verified: true }> {
			if (args.principal.trim() === "" || args.tenant.trim() === "") {
				return refuse("Forbidden", "a verified principal and tenant are required");
			}
			return await verifyCallback(makePort(ctx, refs), deps, {
				principal: args.principal,
				tenant: args.tenant,
				url: args.url,
				secrets:
					args.previousSecret === undefined ? [args.secret] : [args.secret, args.previousSecret],
				now: Date.now(),
			});
		},
	};
}
