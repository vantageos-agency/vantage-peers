// fleetVisibility — who may see agents OUTSIDE the caller's own organisation.
//
// Operator ruling 2026-11-29 (task k1782p9fnbw7n1fep52gmdktqs8k4vvj): only the
// coordinator sees every agent; every other caller sees only its own
// organisation's agents. The fleet-wide right is a DATA fact on the agent row,
// `agents.fleetReader`, set only by the internal mutation `agents:setFleetReader`.
//
// Two rules, one per exported function (a third, the refusal of an MCP-bound
// master that carries no actor, is the next change):
//   1. The right is read LIVE from the verified actor's row at each request; it is
//      never copied onto a token (`holdsFleetReader`).
//   2. An actor reads an organisation's agents only if it belongs to that
//      organisation, unless it holds the flag (`requireActorOrgAdmits`).
//
// Nothing in this file names a coordinator.

import { sameOrg } from "@vantageos/cloud-identity";
import { ConvexError } from "convex/values";
import type { ProfileAgent } from "./profileActors";

function refuse(reason: string, door: string, detail: string): never {
	throw new ConvexError(
		`RBAC_DENIED: ${detail} — ${JSON.stringify({ reason, door })}`,
	);
}

/** True when the verified actor's agent row, read now, carries the flag and is active. */
export function holdsFleetReader(actor: ProfileAgent | undefined): boolean {
	return (
		actor !== undefined &&
		actor.agent.isActive &&
		actor.agent.fleetReader === true
	);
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
