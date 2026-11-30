import { resolveOrgFromClaim, sameOrg } from "@vantageos/cloud-identity";
import type { QueryCtx } from "../_generated/server";
import { orgMappingLookups } from "./authOrgMapping";

// ─────────────────────────────────────────────────────────────────────────────
// The host's authorize decision for the shared MCP Events component
// (packages/mcp-events). The component never resolves identity or rights: the
// host decides, from DATA it holds, whether a principal of a tenant may use an
// event with given arguments. The same function answers at subscribe time and
// poll time (through the typed client) AND at delivery time (the function handle
// the component calls before every delivery, convex/mcpEvents.ts
// `authorizeDelivery`). For an AGENT principal a grant revoked after the
// subscription was made stops the delivery on the next round (the agents row is
// read by ID). For a `user:` principal only the tenant's live organisation
// mapping is re-checked: a removed member's subscription keeps delivering until
// it expires (the TTL ceiling). Event rules registered for person events (E2)
// must re-check the person themselves.
//
// rights-derivation: every answer is derived at request time from the live
// organisation mapping and the live agents row; no grant is copied onto the
// subscription.
//
// DENY BY DEFAULT. An event with no registered rule is refused: the component
// lists descriptors as data, the host says who may use each one. This delivery
// ships no VantagePeers event type (task E2 k177gc03y7ch2v7sey4d6gtvmx8fjc90),
// so the rule table is empty and nothing is subscribable until E2 registers a
// rule beside its descriptor.
// ─────────────────────────────────────────────────────────────────────────────

export type EventAuthorizeRequest = {
	principal: string;
	tenant: string;
	eventName: string;
	arguments: Record<string, unknown>;
};

/** One event's rule: may this (already tenant-checked) principal use these arguments? */
export type EventRule = (
	ctx: QueryCtx,
	request: EventAuthorizeRequest,
) => boolean | Promise<boolean>;

const RULES = new Map<string, EventRule>();

/** Register the rule of one event name. Called by the module that owns the event type. */
export function registerEventRule(eventName: string, rule: EventRule): void {
	RULES.set(eventName, rule);
}

/** Remove a rule (tests; a retired event type). */
export function unregisterEventRule(eventName: string): void {
	RULES.delete(eventName);
}

export const AGENT_PRINCIPAL_PREFIX = "agent:";

/**
 * Does the principal still belong to the tenant? An agent principal is read BY
 * ID from the agents row: active and stamped with the tenant's permanent org ID.
 * A person principal ("user:<subject>") was verified from a live session or a
 * live person token when the door resolved it; the delivery path has no session,
 * so for a person the live organisation mapping (checked by the caller of this
 * function) is the standing check, and the subscription is bound to that tenant.
 */
async function principalBelongsToTenant(
	ctx: QueryCtx,
	principal: string,
	tenant: string,
): Promise<boolean> {
	if (principal.startsWith(AGENT_PRINCIPAL_PREFIX)) {
		const id = ctx.db.normalizeId(
			"agents",
			principal.slice(AGENT_PRINCIPAL_PREFIX.length),
		);
		if (id === null) return false;
		const row = await ctx.db.get(id);
		return (
			row !== null &&
			row.isActive &&
			sameOrg({ id: row.clerkOrgId }, { id: tenant })
		);
	}
	return principal.startsWith("user:") && principal.length > "user:".length;
}

/** The host's decision. Never throws to allow: any doubt is a refusal. */
export async function authorizeEvent(
	ctx: QueryCtx,
	request: EventAuthorizeRequest,
): Promise<boolean> {
	if (request.tenant.trim() === "") return false;
	// The tenant's permanent ID resolved through the package (the mapping row must
	// exist and be active); a refusal, or an ID that names nothing, is a no.
	const org = await resolveOrgFromClaim(
		{ org_id: request.tenant },
		orgMappingLookups(ctx),
		{ door: "mcpEvents:authorize" },
	);
	if (!org.ok) return false;
	if (!(await principalBelongsToTenant(ctx, request.principal, request.tenant))) {
		return false;
	}
	const rule = RULES.get(request.eventName);
	if (rule === undefined) return false;
	return (await rule(ctx, request)) === true;
}
