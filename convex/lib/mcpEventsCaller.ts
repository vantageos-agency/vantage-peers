import { personActorName, sameOrg } from "@vantageos/cloud-identity";
import { ConvexError, type Infer, v } from "convex/values";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import {
	requireAgentCredentialMatch,
	requireResolvedCaller,
	verifiedActorValidator,
	withOrgScope,
} from "./auth";
import { AGENT_PRINCIPAL_PREFIX } from "./mcpEventsAuthorize";
import { resolveVerifiedPerson, verifiedPersonValidator } from "./personPrincipal";
import { resolveVerifiedOrgScope, verifiedOrgValidator } from "./verifiedOrg";

// ─────────────────────────────────────────────────────────────────────────────
// Who is calling an events door, and for which tenant.
//
// Both come from the VERIFIED identity, never from an argument that says "who am
// I": the Clerk session of ctx.auth (a dashboard member), or the fleet service
// account carrying the transport's claims (`verifiedOrg`, `verifiedPerson`,
// `verifiedActor`: believed from the service account only, each resolved against
// live rows). The component keys every subscription and event by
// (principal, tenant), so this is the one place they are decided.
//
//   tenant     the permanent Clerk org ID of the resolved scope (`orgClerkId`).
//              The fleet master has no tenant and is refused: events are per
//              organisation.
//   principal  "user:<subject>"  a member or a person token, verified subject;
//              "agent:<id>"      the agent the transport verified, by agents-row
//                                ID, active and stamped with the tenant's ID.
//              A seat with neither proof is refused ("principal-required"): an
//              organisation-wide principal would let one agent end another's
//              subscription.
// ─────────────────────────────────────────────────────────────────────────────

/** The claims an events door accepts, spread from the MCP's door claim. */
export const eventsCallerArgs = {
	verifiedOrg: v.optional(verifiedOrgValidator),
	verifiedPerson: v.optional(verifiedPersonValidator),
	verifiedActor: v.optional(verifiedActorValidator),
};

export type EventsCallerArgs = {
	verifiedOrg?: Infer<typeof verifiedOrgValidator>;
	verifiedPerson?: Infer<typeof verifiedPersonValidator>;
	verifiedActor?: Infer<typeof verifiedActorValidator>;
};

export type EventsCaller = { principal: string; tenant: string };

function deny(door: string, reason: string, detail: string): never {
	throw new ConvexError(
		`RBAC_DENIED: ${detail} — ${JSON.stringify({ door, reason })}`,
	);
}

/**
 * The caller of an events door that serves a tenant's data. Raises RBAC_DENIED
 * (carrying the door) for an anonymous caller, the fleet master, a caller whose
 * organisation has no permanent ID, and a caller with no principal.
 */
export async function resolveEventsCaller(
	ctx: QueryCtx | MutationCtx,
	args: EventsCallerArgs,
	door: string,
): Promise<EventsCaller> {
	const transport = await withOrgScope(ctx);
	requireResolvedCaller(transport, door);
	const scope =
		args.verifiedPerson !== undefined
			? await resolveVerifiedPerson(ctx, transport, args.verifiedPerson, {
					door,
					agentProof: args.verifiedActor !== undefined,
				})
			: await resolveVerifiedOrgScope(ctx, transport, args.verifiedOrg, door);
	if (scope.isMaster || scope.orgClerkId === undefined) {
		return deny(
			door,
			"no-tenant",
			"events are served per organisation; the caller resolves no organisation with a permanent ID",
		);
	}
	const tenant = scope.orgClerkId;

	if (args.verifiedPerson !== undefined) {
		return { principal: personActorName(scope.userId), tenant };
	}
	if (args.verifiedActor !== undefined) {
		// Judged by the one agent-proof check: the service account only, an active
		// agent of the org the proof claims (and, under an acting org, of THAT org).
		await requireAgentCredentialMatch(ctx, undefined, undefined, scope.orgSlug, {
			scope: transport,
			verifiedActor: args.verifiedActor,
		});
		const agent = await ctx.db.get(args.verifiedActor.agentId);
		if (agent === null || !sameOrg({ id: agent.clerkOrgId }, { id: tenant })) {
			return deny(
				door,
				"agent-outside-tenant",
				"the verified agent is not an agent of the caller's organisation",
			);
		}
		return {
			principal: `${AGENT_PRINCIPAL_PREFIX}${args.verifiedActor.agentId}`,
			tenant,
		};
	}
	if (transport.isMaster || transport.serviceTransport === true) {
		return deny(
			door,
			"principal-required",
			"a seat subscribes as the agent it verified; no agent proof was carried",
		);
	}
	return { principal: personActorName(scope.userId), tenant };
}

/**
 * The caller of the descriptor list: any RESOLVED caller (descriptors are
 * catalogue data, no tenant rows). Raises RBAC_DENIED for an anonymous caller.
 */
export async function requireEventsReader(
	ctx: QueryCtx,
	args: Pick<EventsCallerArgs, "verifiedOrg">,
	door: string,
): Promise<void> {
	const transport = await withOrgScope(ctx);
	requireResolvedCaller(transport, door);
	await resolveVerifiedOrgScope(ctx, transport, args.verifiedOrg, door);
}
