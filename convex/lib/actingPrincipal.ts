import {
	type ActingPrincipal,
	assertRecipientAddressable,
	assertTargetBelongsTo,
	type IdentityRefusal,
	IdentityRefusalError,
	membershipPersonLookups,
	type OrgKind,
	type PrincipalLookups,
	type RecipientLookups,
	requireServiceAccountStanding,
	resolveActingPrincipal,
	resolveAgentWriterFromIdentity,
	sameOrg,
} from "@vantageos/cloud-identity";
import { ConvexError } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { lookupOrgMapping, type OrgScope, type VerifiedActor } from "./auth";
import { orgMappingLookups } from "./authOrgMapping";
import { requireOperatorOrgId } from "./operatorOrg";
import {
	orgByIdLookups,
	orgByIdPrincipalLookups,
	serviceAccountIdentityLookups,
} from "./orgIdLookups";

// ─────────────────────────────────────────────────────────────────────────────
// actingPrincipal — the vantage-peers ADAPTER onto @vantageos/cloud-identity's
// principal-by-id resolver (backend standard R-53). It decides nothing about
// identity: it performs the indexed reads BY ID the package asks for, hands the
// package a credential built only from what the transport verified, and turns
// the package's typed refusal into this backend's RBAC_DENIED ConvexError.
//
// THE ORGANISATION ID. The package's `orgId` is the organisation's PERMANENT ID
// (`client_org_mapping.clerkOrgId`, stamped on a row as `agents.clerkOrgId`),
// never its slug. A slug is a renamable label another organisation can take
// over after its holder releases it; an `orgId` that is a slug lets the new
// holder pass the previous holder's agent ID and be judged "stamped with the org
// the credential names" (task k178kcdj17bd0vmxce295aw19s8hdsq4, same class as
// findAgentByName, task k1768vtsgr0cg8jb6z5bkgnzts8hchbe). So `agentById`
// answers the row's `clerkOrgId` (null when the row has none, which the package
// refuses: a row is never matched by slug), `organisationById` / `orgKindOf` /
// `recipientLookups` read the mapping by that ID, and a door that holds only a
// slug converts it ONCE at its edge (`permanentOrgIdOfSlug`, the ID the slug's
// mapping row stores now, ambiguity or absence fails closed).
//
// ORG KIND. `orgKindOf` answers "operator" only for an ACTIVE mapping marked
// `orgKind: "operator"`; any other ACTIVE mapping (including the rows whose
// `orgKind` is unset) is "client"; a missing or inactive mapping is null (not
// the fleet, and `organisationById` refuses it anyway).
// ─────────────────────────────────────────────────────────────────────────────

type Ctx = QueryCtx | MutationCtx;

export function principalLookups(ctx: Ctx): PrincipalLookups {
	return {
		agentById: async (agentId) => {
			const id = ctx.db.normalizeId("agents", agentId);
			if (id === null) return null;
			// Read through the primary-key index (one row by ID): the same read as
			// `db.get`, but a keyed probe, so a list door that proves its pilots
			// stays a list in the tool inventory instead of a list-and-get mix.
			const row = await ctx.db
				.query("agents")
				.withIndex("by_id", (q) => q.eq("_id", id))
				.unique();
			if (row === null) return null;
			return {
				id: row._id,
				orgId: row.clerkOrgId ?? null,
				active: row.isActive,
			};
		},
		organisationById: async (orgId) => {
			const mapping = await lookupOrgMapping(ctx, { clerkOrgId: orgId });
			if (mapping === null) return null;
			return { id: orgId, active: mapping.isActive };
		},
		orgKindOf: async (orgId): Promise<OrgKind | null> =>
			orgKindOfMapping(await lookupOrgMapping(ctx, { clerkOrgId: orgId })),
	};
}

/**
 * The permanent ID of the organisation a SLUG names NOW, or undefined (no
 * mapping, two mappings claiming the slug, or a mapping with no ID). The one
 * conversion for a door whose caller hands it a label; the result is what the
 * package compares against the agent row's stored `clerkOrgId`.
 */
export async function permanentOrgIdOfSlug(
	ctx: Ctx,
	slug: string | null | undefined,
): Promise<string | undefined> {
	if (slug === null || slug === undefined || slug === "") return undefined;
	// The package's own org-by-label read over the mapping adapter; a label
	// two mappings claim, or one that names none, answers null (fail closed).
	const org = await orgMappingLookups(ctx).orgByLabel(slug);
	return org?.id ?? undefined;
}

/**
 * The lookups for a reader that has ALREADY read a page of `agents` rows (one
 * indexed list of an organisation's agents) and judges several of them: the
 * agent is answered from that page instead of one `ctx.db.get` per ID. The
 * decision is the same as `principalLookups` (active row, stamped with the org
 * the credential names, in an active organisation); only the read differs.
 */
export function principalLookupsOverAgents(
	ctx: Ctx,
	agents: readonly Doc<"agents">[],
): PrincipalLookups {
	const byId = new Map<string, Doc<"agents">>(agents.map((a) => [a._id, a]));
	return {
		agentById: async (agentId) => {
			const row = byId.get(agentId);
			if (row === undefined) return null;
			return {
				id: row._id,
				orgId: row.clerkOrgId ?? null,
				active: row.isActive,
			};
		},
		organisationById: async (orgId) => {
			const mapping = await lookupOrgMapping(ctx, { clerkOrgId: orgId });
			if (mapping === null) return null;
			return { id: orgId, active: mapping.isActive };
		},
		orgKindOf: async (orgId): Promise<OrgKind | null> =>
			orgKindOfMapping(await lookupOrgMapping(ctx, { clerkOrgId: orgId })),
	};
}

/**
 * The stored-orgKind -> OrgKind translation both lookup variants share (see ORG
 * KIND above): null for a missing or inactive mapping.
 */
function orgKindOfMapping(
	mapping: { isActive: boolean; orgKind?: string } | null,
): OrgKind | null {
	if (mapping === null || !mapping.isActive) return null;
	return mapping.orgKind === "operator" ? "operator" : "client";
}

/**
 * The lookups for a PERSON whose session a door has verified, every organisation
 * read keyed by the permanent org ID (the ID-keyed sibling of `principalLookups`).
 * The person row is the verified session itself (this backend keeps no separate
 * person table), so `personById` answers only for the verified subject. An org
 * ID that two mapping rows claim is undecidable (`lookupOrgMapping` answers
 * null), hence not an organisation here.
 */
export function personPrincipalLookups(
	ctx: Pick<Ctx, "db">,
	verifiedSubject?: string,
): PrincipalLookups {
	return {
		// With a subject, only that subject is a member. Without one, the id the
		// package asks about is the VERIFIED claim's own subject (it is the
		// argument `resolveCallerFromClaims` passes), so there is nothing to
		// compare it with.
		personById: (personId, orgId) =>
			verifiedSubject === undefined || personId === verifiedSubject
				? { id: personId, orgId, active: true }
				: null,
		organisationById: async (orgId) => {
			const mapping = await lookupOrgMapping(ctx, { clerkOrgId: orgId });
			return mapping === null ? null : { id: orgId, active: mapping.isActive };
		},
		orgKindOf: async (orgId): Promise<OrgKind | null> =>
			orgKindOfMapping(await lookupOrgMapping(ctx, { clerkOrgId: orgId })),
	};
}

/**
 * The lookup `resolveCallerFromAgentCredential` reads to prove an agent's OWNER
 * is a member of the agent's organisation: `personById(personId, orgId)` where
 * `orgId` is the permanent Clerk org id. Storage adapter only: it reads the
 * `orgMembership` row keyed (clerkOrgId, clerkUserId) — kept live by the Clerk
 * webhook `POST /clerk/webhook` and `orgMembership:backfillFromClerk` — and
 * answers the row's existence. No role logic, no fallback, no name; a miss is
 * null.
 */
export function ownerMembershipLookups(
	ctx: Pick<Ctx, "db">,
): Pick<PrincipalLookups, "personById"> {
	return membershipPersonLookups((orgId, personId) =>
		// retirement-read: membershipPersonLookups (@vantageos/cloud-identity) answers "a tombstone is not active"
		ctx.db
			.query("orgMembership")
			.withIndex("by_org_user_clerk_id", (q) =>
				q.eq("clerkOrgId", orgId).eq("clerkUserId", personId),
			)
			.unique(),
	);
}

/**
 * The lookups `resolveCallerFromAgentCredential` reads for an AGENT credential,
 * every one keyed by the permanent Clerk org id (`clerkOrgId`), the ID the
 * package resolves the organisation to:
 *   - `agentById`: the `agents` row by its ID, answered with the org id the ROW
 *     is stamped with (`clerkOrgId`, never the slug label) and its stored
 *     `ownerPersonId`; a row not yet stamped with a `clerkOrgId` carries no org
 *     and is refused by the package.
 *   - `organisationById` / `orgKindOf`: the same ID-keyed mapping reads the
 *     person path uses (`personPrincipalLookups`).
 *   - `personById`: the owner's live `orgMembership` row (`ownerMembershipLookups`);
 *     a tombstoned or absent row is not a member.
 * Storage adapter only: it decides nothing about the owner or the membership.
 */
export function agentCredentialPrincipalLookups(ctx: Ctx): PrincipalLookups {
	const { organisationById, orgKindOf } = personPrincipalLookups(ctx);
	return {
		agentById: async (agentId) => {
			const id = ctx.db.normalizeId("agents", agentId);
			if (id === null) return null;
			const row = await ctx.db
				.query("agents")
				.withIndex("by_id", (q) => q.eq("_id", id))
				.unique();
			if (row === null) return null;
			return {
				id: row._id,
				orgId: row.clerkOrgId ?? null,
				active: row.isActive,
				ownerPersonId: row.ownerPersonId ?? null,
			};
		},
		organisationById,
		orgKindOf,
		...ownerMembershipLookups(ctx),
	};
}

/**
 * The lookups for the FLEET SERVICE ACCOUNT: the `agents` row the operator org's
 * mapping names, read by ID. The row answers only when it is a `kind: "service"`
 * row that carries exactly the verified subject as its `authSubject`; any other
 * row, kind or subject is a miss, which the package turns into a typed refusal.
 * The organisation reads are the same ID-keyed ones the person path uses.
 */
export function serviceAccountPrincipalLookups(
	ctx: Pick<Ctx, "db">,
	verifiedSubject: string,
): PrincipalLookups {
	const { organisationById, orgKindOf } = personPrincipalLookups(
		ctx,
		verifiedSubject,
	);
	return {
		organisationById,
		orgKindOf,
		serviceAccountById: async (serviceAccountId) => {
			const agentId = ctx.db.normalizeId("agents", serviceAccountId);
			if (agentId === null) return null;
			const row = await ctx.db.get(agentId);
			if (row === null) return null;
			if (row.kind !== "service" || row.authSubject !== verifiedSubject) {
				return null;
			}
			return {
				id: row._id,
				orgId: row.clerkOrgId ?? null,
				active: row.isActive,
			};
		},
	};
}

// The verifiedActor refusals already carry stable codes every door shares
// (convex/__tests__/verifiedActorProof.test.ts pins them across the task doors
// and sendMessage). R-16: a code never changes meaning between versions, so the
// package's refusal is surfaced under that same code, with the package's own
// `reason` carried beside it. Every other refusal keeps the package's code.
const STABLE_CODE: Partial<Record<IdentityRefusal["reason"], string>> = {
	"principal-not-found": "VERIFIED_ACTOR_UNKNOWN",
	"principal-inactive": "VERIFIED_ACTOR_INACTIVE",
	"other-organisation": "ORG_MISMATCH",
	"target-other-organisation": "ORG_MISMATCH",
};

export function refuseWith(refusal: IdentityRefusal): never {
	const code = STABLE_CODE[refusal.reason] ?? refusal.code;
	throw new ConvexError(
		`${code}: ${refusal.detail} — ${JSON.stringify({ reason: refusal.reason, door: refusal.door })}`,
	);
}

// The wire reason of the two transport-verified claims the fleet service
// account alone is believed on. Pinned by convex/__tests__/verifiedActorProof
// and verifiedPersonBridge (R-16: a reason never changes meaning).
const CLAIM_NOT_TRUSTED_REASON = {
	verifiedActor: "verified-actor-not-trusted",
	verifiedPerson: "verified-person-not-trusted",
} as const;

/**
 * A transport-verified claim (`verifiedActor`, `verifiedPerson`) is believed from
 * the fleet service account only. WHO the service account is, is the package's
 * decision (`requireServiceAccountStanding`: master, fleet-wide and a
 * service-account source, all three agreeing); this function only says its
 * refusal in the wire reason these doors have always carried. It compares no
 * field of the scope itself.
 */
export function requireServiceAccountForClaim(
	transportScope: OrgScope,
	claim: keyof typeof CLAIM_NOT_TRUSTED_REASON,
	door: string,
): void {
	// The service account acting for an organisation (`__actingOrg`) is still the
	// transport that verified the claim; each caller binds the claim's org to the
	// acting org (the package's target check, below).
	if (transportScope.serviceTransport === true) return;
	try {
		requireServiceAccountStanding(transportScope, door);
	} catch (err) {
		if (!(err instanceof IdentityRefusalError)) throw err;
		throw new ConvexError(
			`${err.refusal.code}: ${claim} is a transport-verified claim and is accepted only from the fleet service account — ${JSON.stringify({ reason: CLAIM_NOT_TRUSTED_REASON[claim], door })}`,
		);
	}
}

/**
 * The acting AGENT behind a `verifiedActor` the MCP transport forwarded, resolved
 * BY ID through the package, or a thrown RBAC_DENIED.
 *
 *   - Believed from the fleet service account only (the transport that verified
 *     it); any other caller presenting it is refused, never ignored.
 *   - The credential is `{ kind: "agent", agentId, verifiedOrgId }`: the agent
 *     row is read by its ID and must be ACTIVE, stamped with the org the
 *     transport verified it in, and that org must be an active organisation.
 *     No name is read.
 */
export async function requireVerifiedActorPrincipal(
	ctx: Ctx,
	transportScope: OrgScope,
	verifiedActor: VerifiedActor,
	door: string,
): Promise<ActingPrincipal> {
	requireServiceAccountForClaim(transportScope, "verifiedActor", door);
	// The transport names the org by label; the package judges by permanent ID.
	// A label naming no organisation with an ID is a refusal, never a pass.
	const verifiedOrgId = await permanentOrgIdOfSlug(ctx, verifiedActor.orgSlug);
	if (verifiedOrgId === undefined) {
		throw orgHasNoPermanentIdRefusal(verifiedActor.orgSlug, door);
	}
	const resolved = await resolveActingPrincipal(
		{
			kind: "agent",
			agentId: verifiedActor.agentId,
			verifiedOrgId,
		},
		principalLookups(ctx),
		door,
	);
	if (!resolved.ok) return refuseWith(resolved.refusal);
	// Under an acting org the agent must belong to THAT organisation, judged by
	// the package against its permanent ID (assertTargetBelongsTo).
	if (transportScope.serviceTransport === true) {
		await requireTargetOrgOfPrincipal(
			ctx,
			resolved.principal,
			transportScope.orgSlug,
			door,
			transportScope.orgClerkId,
		);
	}
	return resolved.principal;
}

/**
 * The target organisation of a call checked against the resolved principal BY
 * the stored org ID, through the package (`assertTargetBelongsTo`). An absent
 * org, another org, or the fleet's org for a client principal is refused.
 */
export async function requireTargetOrgOfPrincipal(
	ctx: Ctx,
	principal: ActingPrincipal,
	targetOrgSlug: string | null | undefined,
	door: string,
	targetOrgClerkId?: string,
): Promise<void> {
	// The target is compared by permanent ID: the ID the caller holds, else the
	// one the target's label names now. A target with no ID is an absent org,
	// which the package refuses.
	const targetOrgId =
		targetOrgClerkId ?? (await permanentOrgIdOfSlug(ctx, targetOrgSlug));
	const verdict = await assertTargetBelongsTo(
		principal,
		{ orgId: targetOrgId },
		principalLookups(ctx),
		{ door },
	);
	if (!verdict.ok) refuseWith(verdict.refusal);
}

/**
 * The recipient scope of a resolved agent principal: its OWN organisation's
 * roster, read from the mapping row of the principal's org ID. A message sent by
 * an agent of a client org therefore reaches only that org (and the coordinators
 * that org's mapping names), never the fleet-wide set the service-account
 * transport would otherwise carry.
 */
export async function recipientScopeOfPrincipal(
	ctx: Ctx,
	transportScope: OrgScope,
	principal: ActingPrincipal,
	door: string,
): Promise<OrgScope> {
	const mapping = await lookupOrgMapping(ctx, { clerkOrgId: principal.orgId });
	if (mapping === null || !mapping.isActive) {
		throw new ConvexError(
			`RBAC_DENIED: the acting agent's organisation is not an active organisation — ${JSON.stringify({ reason: "organisation-not-active", door })}`,
		);
	}
	return {
		userId: transportScope.userId,
		// The org's label NOW (display), read from the mapping the principal's
		// permanent ID names; ownership compares the ID beside it.
		orgSlug: mapping.clerkOrgSlug,
		orgClerkId: principal.orgId,
		allowedOrchestrators: mapping.allowedOrchestrators,
		allowedAgentIds: mapping.allowedAgentIds ?? [],
		fleetWide: false,
		scopes: mapping.scopes,
		isMaster: false,
	};
}

/**
 * The refusal for an ASSIGNMENT target that is not an agent of the organisation
 * the task row lives in (unknown, or registered only in another organisation).
 * Same RBAC_DENIED code and `{reason, door}` payload shape as every other
 * identity refusal of this module; the target is named so the caller can fix it.
 */
export function assigneeNotInOrgRefusal(
	assignee: string,
	orgId: string | undefined,
	door: string,
): ConvexError<string> {
	return new ConvexError(
		`RBAC_DENIED: assignee "${assignee}" has no agent row in this organisation — an assignment resolves to an agents-row ID of the task's own org, a label that names no agent there (or only in another org) is refused — ${JSON.stringify({ reason: "assignee-not-an-agent-of-org", orgId: orgId ?? null, door })}`,
	);
}

/**
 * The refusal for an organisation named by a label that resolves to no permanent
 * ID (no mapping, two mappings claiming the label, or a mapping not yet stamped
 * with its ID). Same RBAC_DENIED code and `{reason, door}` payload shape as every
 * other identity refusal of this module.
 */
export function orgHasNoPermanentIdRefusal(
	orgSlug: string,
	door: string,
): ConvexError<string> {
	return new ConvexError(
		`ORG_MISMATCH: the organisation "${orgSlug}" resolves to no permanent organisation ID, so no agent is judged to belong to it — ${JSON.stringify({ reason: "organisation-has-no-permanent-id", door })}`,
	);
}

/**
 * An assignee agent row already resolved by ID, checked through the package
 * (active, stamped with the org, in an active organisation). The package's
 * refusal is surfaced under this backend's stable codes.
 */
export async function requireAssigneeAgentActive(
	ctx: Ctx,
	agentId: string,
	orgSlug: string,
	door: string,
	orgClerkId?: string,
): Promise<void> {
	// The organisation is its permanent ID: the one the caller verified, else the
	// one the label names now. A label that names no organisation with an ID is a
	// refusal in the door's own code, and the agent row is judged against the ID.
	const verifiedOrgId =
		orgClerkId ?? (await permanentOrgIdOfSlug(ctx, orgSlug));
	if (verifiedOrgId === undefined)
		throw orgHasNoPermanentIdRefusal(orgSlug, door);
	const resolved = await resolveActingPrincipal(
		{ kind: "agent", agentId, verifiedOrgId },
		principalLookups(ctx),
		door,
	);
	if (!resolved.ok) refuseWith(resolved.refusal);
}

/**
 * The lookups `assertRecipientAddressable` reads, both keyed by the stored org:
 * the organisation kind (operator or client, from the mapping row) and the
 * roster of OPERATOR-org agent IDs the client organisation stores
 * (`addressableFleetCoordinatorIds`). No roster stored answers null, which the
 * package refuses (`list-absent`).
 */
export function recipientLookups(ctx: Ctx): RecipientLookups {
	return {
		orgKindOf: async (orgId): Promise<OrgKind | null> =>
			orgKindOfMapping(await lookupOrgMapping(ctx, { clerkOrgId: orgId })),
		rosterOf: async (orgId) => {
			const mapping = await lookupOrgMapping(ctx, { clerkOrgId: orgId });
			if (
				mapping === null ||
				mapping.addressableFleetCoordinatorIds === undefined
			) {
				return null;
			}
			return { orgId, principalIds: mapping.addressableFleetCoordinatorIds };
		},
	};
}

export type RecipientAddress =
	| {
			ok: true;
			/**
			 * Where the recipient stands relative to the sender, decided by the
			 * package from the two stored org IDs and their stored kinds.
			 */
			direction:
				| "same-organisation"
				| "client-to-operator"
				| "operator-to-client";
	  }
	| { ok: false; refusal: IdentityRefusal };

/**
 * May the resolved AGENT `sender` address the agents row `recipient`, in either
 * direction across organisations, by ID only? The recipient is first resolved
 * through the package from its own stored row (active, stamped with the org it
 * is judged in, that org active); the address decision is then
 * `assertRecipientAddressable`, which owns every rule: same organisation,
 * client to a listed operator agent, operator agent to a client that lists it,
 * and nothing else. This function reads no name and decides nothing itself.
 */
export async function addressRecipientById(
	ctx: Ctx,
	sender: ActingPrincipal,
	recipient: { _id: string; clerkOrgId?: string },
	door: string,
): Promise<RecipientAddress> {
	const lookups = principalLookups(ctx);
	// The recipient's own stored org ID; a row with none judges against "", which
	// no organisation has, so it is refused (never matched by slug).
	const resolved = await resolveActingPrincipal(
		{
			kind: "agent",
			agentId: recipient._id,
			verifiedOrgId: recipient.clerkOrgId ?? "",
		},
		lookups,
		door,
	);
	if (!resolved.ok) return resolved;
	const verdict = await assertRecipientAddressable(
		sender,
		{
			agentId: resolved.principal.principalId,
			orgId: resolved.principal.orgId,
		},
		recipientLookups(ctx),
		{ door },
	);
	if (!verdict.ok) return verdict;
	if (resolved.principal.orgId === sender.orgId) {
		return { ok: true, direction: "same-organisation" };
	}
	const senderKind = await lookups.orgKindOf?.(sender.orgId);
	return {
		ok: true,
		direction:
			senderKind === "operator" ? "operator-to-client" : "client-to-operator",
	};
}

/**
 * The agent `agentId` as a principal of the organisation `orgId`, resolved by the
 * package from the agent's own stored row (active, stamped with that org, the org
 * active). Undefined when it does not resolve: the caller treats that as "no
 * principal", never as a grant. Used where a door has the sender's agent ID from
 * the stored row but no forwarded proof (a presented agent credential).
 */
export async function principalOfAgentRow(
	ctx: Ctx,
	agentId: string,
	orgId: string,
	door: string,
): Promise<ActingPrincipal | undefined> {
	const resolved = await resolveActingPrincipal(
		{ kind: "agent", agentId, verifiedOrgId: orgId },
		principalLookups(ctx),
		door,
	);
	return resolved.ok ? resolved.principal : undefined;
}

/** Is `mapping` an ACTIVE operator organisation (stored `orgKind`, never a typed slug)? */
export function isActiveOperatorMapping(
	mapping: { isActive: boolean; orgKind?: string } | null,
): boolean {
	return orgKindOfMapping(mapping) === "operator";
}

/**
 * The organisation a forwarded agent must belong to for one write: the verified
 * organisation of the call when it carries one. With none (a fleet write), the
 * operator organisation, read from stored data, except when the row written is
 * already the agent's own organisation's: that is an agent writing in its own
 * organisation. Fails closed when there is not exactly one operator organisation.
 */
export async function writerTargetOrgId(
	ctx: QueryCtx | MutationCtx,
	input: {
		verifiedOrgId: string | undefined;
		writtenOrgId?: string;
		claimOrgSlug: string;
		door: string;
	},
): Promise<string> {
	if (input.verifiedOrgId !== undefined) return input.verifiedOrgId;
	if (input.writtenOrgId !== undefined) {
		const claimOrgId = await permanentOrgIdOfSlug(ctx, input.claimOrgSlug);
		if (sameOrg({ id: input.writtenOrgId }, { id: claimOrgId })) {
			return input.writtenOrgId;
		}
	}
	return await requireOperatorOrgId(ctx.db, input.door);
}

/**
 * Binds a forwarded `verifiedActor` to the organisation a write is made in. The
 * decision is the package's (`resolveAgentWriterFromIdentity`, the form of
 * `resolveAgentWriter` that reads the service account from the transport, so it
 * holds when that account also acts for an org): the caller is the fleet service
 * account, the agent is active, of the claimed organisation, and that
 * organisation is `targetOrgId` (see `writerTargetOrgId`). This adapter converts
 * the wire's org label to the permanent ID the mapping row stores and says the
 * refusal under the stable codes (`STABLE_CODE`).
 */
export async function requireForwardedAgentOfOrg(
	ctx: QueryCtx | MutationCtx,
	verifiedActor: VerifiedActor,
	targetOrgId: string,
	door: string,
): Promise<ActingPrincipal> {
	const orgId = await permanentOrgIdOfSlug(ctx, verifiedActor.orgSlug);
	const writer = await resolveAgentWriterFromIdentity(
		ctx.auth,
		{
			verifiedActor:
				orgId === undefined ? null : { agentId: verifiedActor.agentId, orgId },
			targetOrgId,
		},
		{
			principalLookups: orgByIdPrincipalLookups(ctx),
			orgLookups: orgByIdLookups(ctx),
			serviceAccountLookups: serviceAccountIdentityLookups(ctx),
		},
		{ door },
	);
	if (!writer.ok) return refuseWith(writer.refusal);
	return writer.principal;
}
