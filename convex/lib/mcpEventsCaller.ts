import { personActorName, sameOrg } from "@vantageos/cloud-identity";
import type { Infer } from "convex/values";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import {
	isMcpBoundMaster,
	isServiceTransport,
	type OrgScope,
	requireAgentCredentialMatch,
	verifiedActorValidator,
} from "./auth";
import { rbacDenied } from "./inboxReader";
import { AGENT_PRINCIPAL_PREFIX } from "./mcpEventsAuthorize";
import { verifiedPersonValidator } from "./personPrincipal";
import { verifiedOrgValidator } from "./verifiedOrg";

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
// The doors resolve the transport scope and the claimed scope THEMSELVES
// (`withOrgScope`, `resolveVerifiedPerson` / `resolveVerifiedOrgScope`, the
// door pattern of convex/diary.ts): a helper here that consumed those resolvers'
// results would be a second identity layer (R-53 (d)). This module only refuses
// the claimless service account and turns the resolved scope into the key.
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

export type EventsCallerArgs = {
	verifiedOrg?: Infer<typeof verifiedOrgValidator>;
	verifiedPerson?: Infer<typeof verifiedPersonValidator>;
	verifiedActor?: Infer<typeof verifiedActorValidator>;
};

export type EventsCaller = { principal: string; tenant: string };

/**
 * R-54: the fleet service account that carries no verified claim at all is
 * refused, never served as master. Every other caller is untouched here.
 */
export function requireEventsClaim(
	transport: OrgScope,
	args: EventsCallerArgs,
	door: string,
): void {
	if (
		isMcpBoundMaster(transport) &&
		args.verifiedOrg === undefined &&
		args.verifiedPerson === undefined &&
		args.verifiedActor === undefined
	) {
		throw rbacDenied(
			door,
			"verified-claim-required",
			"the service account must carry a verified organisation, person or agent claim",
		);
	}
}

/**
 * The (principal, tenant) key of an events door that serves a tenant's data, from
 * the scope the door resolved (`transport` from `withOrgScope`, `scope` from the
 * claim). Raises RBAC_DENIED (carrying the door) for a caller whose scope has no
 * organisation with a permanent ID (the fleet master has none), and for a seat
 * with no principal proof.
 */
export async function eventsCallerOf(
	ctx: QueryCtx | MutationCtx,
	transport: OrgScope,
	scope: OrgScope,
	args: EventsCallerArgs,
	door: string,
): Promise<EventsCaller> {
	const tenant = scope.orgClerkId;
	if (tenant === undefined) {
		throw rbacDenied(
			door,
			"no-tenant",
			"events are served per organisation; the caller resolves no organisation with a permanent ID",
		);
	}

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
			throw rbacDenied(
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
	if (isServiceTransport(transport)) {
		throw rbacDenied(
			door,
			"principal-required",
			"a seat subscribes as the agent it verified; no agent proof was carried",
		);
	}
	return { principal: personActorName(scope.userId), tenant };
}
