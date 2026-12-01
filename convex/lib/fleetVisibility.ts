// fleetVisibility — who may see agents OUTSIDE the caller's own organisation.
//
// Operator ruling 2026-11-29 (task k1782p9fnbw7n1fep52gmdktqs8k4vvj): only the
// coordinator sees every agent; every other caller sees only its own
// organisation's agents. The fleet-wide right is a DATA fact on the agent row,
// `agents.fleetReader`, set only by the internal mutation `agents:setFleetReader`.
//
// Three rules, one per exported function:
//   1. The right is read LIVE from the verified actor's row at each request; it is
//      never copied onto a token (`holdsFleetReader`).
//   2. An MCP-bound master (service account, internal) that carries NO verified
//      actor is REFUSED, typed and fail-closed (`requireActorFromMcpMaster`): an
//      empty success would be byte-identical to "no agents exist". The
//      operator-admin Clerk session is the operator and is not judged here.
//      The refusal is gated by a DATA switch (`taskClosureConfig` row
//      CLAIMLESS_MASTER_REFUSED_KEY, value ["true"]); no row = OFF = the claimless
//      master is served as before the refusal existed, so a backend deployed
//      ahead of an MCP that forwards `verifiedActor` does not break list_peers.
//      Set by `internal.fleetVisibility.setClaimlessMasterRefused`.
//   3. An actor reads an organisation's agents only if it belongs to that
//      organisation, unless it holds the flag (`requireActorOrgAdmits`).
//
// Nothing in this file names a coordinator.

import { sameOrg } from "@vantageos/cloud-identity";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { isMcpBoundMaster, type OrgScope } from "./auth";
import { rbacDenied } from "./inboxReader";
import type { ProfileAgent } from "./profileActors";

function refuse(reason: string, door: string, detail: string): never {
	throw rbacDenied(door, reason, detail);
}

/** True when the verified actor's agent row, read now, carries the flag and is active. */
export function holdsFleetReader(actor: ProfileAgent | undefined): boolean {
	return (
		actor !== undefined &&
		actor.agent.isActive &&
		actor.agent.fleetReader === true
	);
}

/** `taskClosureConfig` key of the claimless-master refusal switch. */
export const CLAIMLESS_MASTER_REFUSED_KEY = "claimlessMasterRefused";

/** True when the switch row exists and reads "true". No row = OFF. */
export async function claimlessMasterIsRefused(
	ctx: QueryCtx | MutationCtx,
): Promise<boolean> {
	const row = await ctx.db
		.query("taskClosureConfig")
		.withIndex("by_key", (q) => q.eq("key", CLAIMLESS_MASTER_REFUSED_KEY))
		.unique();
	return row !== null && row.value[0] === "true";
}

/**
 * Refuses an MCP-bound master that carries no verified actor, while the switch
 * is ON. With the switch OFF (the default) the claimless master is served as it
 * was before the refusal existed. An actor-carrying caller is never affected.
 */
export async function requireActorFromMcpMaster(
	ctx: QueryCtx | MutationCtx,
	scope: Pick<OrgScope, "isMaster" | "fleetWide" | "masterSource">,
	actor: ProfileAgent | undefined,
	door: string,
): Promise<void> {
	if (
		isMcpBoundMaster(scope) &&
		actor === undefined &&
		(await claimlessMasterIsRefused(ctx))
	) {
		refuse(
			"actor-required",
			door,
			`"${door}" lists agents and the fleet service account must carry the verified acting agent; this call carries none`,
		);
	}
}

/**
 * Refuses an actor reading the agents of an organisation that is not its own,
 * unless it holds the flag. `targetOrgClerkId` is the permanent ID of the
 * organisation whose agents are asked for.
 */
export function requireActorOrgAdmits(
	actor: ProfileAgent,
	targetOrgClerkId: string | undefined,
	door: string,
): void {
	if (holdsFleetReader(actor)) return;
	if (
		targetOrgClerkId === undefined ||
		!sameOrg({ id: actor.agent.clerkOrgId }, { id: targetOrgClerkId })
	) {
		refuse(
			"actor-outside-org",
			door,
			`"${door}" serves an agent its own organisation's agents only; the organisation asked for is another`,
		);
	}
}
