import { QueryCtx, MutationCtx, internalQuery } from "../_generated/server";
import type { Id } from "../_generated/dataModel";
import { ConvexError, v } from "convex/values";
import {
	type ActingPrincipal,
	type CallerFromClaimsResult,
	assertOrgAdmin,
	hasFleetRead,
	type IdentityRefusal,
	noOrganisationRefusal,
	type ResolvedOrg,
	resolveCallerFromClaims,
	sameOrg,
	scopeStanding,
} from "@vantageos/cloud-identity";
import type { UserIdentity } from "convex/server";
import { resolveAgentRef } from "./agentIdentity";
import { resolveServiceAccount } from "./serviceAccount";
import { normalizeOrchestratorId } from "../_helpers/normalizeOrchestratorId";
import {
	lookupOrgMapping,
	type OrgMappingView,
	orgMappingLookups,
	orgRefOfRow,
	orgMappingRows,
	orgRefOfScope,
} from "./authOrgMapping";
import { personPrincipalLookups } from "./actingPrincipal";
import { actingOrgOf } from "./actingOrg";
import { isTeamNamespaceAllowed } from "./teamNamespace";

// The join onto `client_org_mapping` lives in ./authOrgMapping (storage only); it is
// re-exported here because every door that reads a mapping imports it from auth.
export { lookupOrgMapping };
export type { OrgMappingView } from "./authOrgMapping";

// ─────────────────────────────────────────────────────────────────────────────
// OrgScope — resolved auth + multi-tenant scope context
// ─────────────────────────────────────────────────────────────────────────────
//
// Returned by withOrgScope. Callers use:
//   - requireScope(scope, "view-own-tasks")  → throws if scope not granted
//   - filterByOrgScope(records, scope)       → filters to allowed orchestrators
//   - scope.isMaster                         → true for Laurent / internal Alpha
//
// Master scope (no Clerk org):
//   Laurent's internal account has no Clerk org attached, so orgSlug=null and
//   isMaster=true. All data is returned unfiltered. This preserves full Alpha
//   behaviour unchanged post-Beta launch.
//
// Client scope (Clerk org present):
//   Org slug is looked up in client_org_mapping. Inactive or unknown orgs throw
//   Forbidden. Active orgs receive scoped allowedOrchestrators + scopes.

export type MasterSource = "service-account" | "internal" | "operator-admin";

export interface OrgScope {
	userId: string;
	/** The org's CURRENT slug: a renamable display label, never an identity. */
	orgSlug: string | null;
	/**
	 * The org's permanent Clerk org id (`client_org_mapping.clerkOrgId`), resolved
	 * from the credential's own `org_id` claim. Rows belong to an organisation by
	 * THIS value (see `sameOrg` in @vantageos/cloud-identity). Absent only while the mapping row's id is
	 * not filled yet (expand phase) and on every non-member scope.
	 */
	orgClerkId?: string;
	/**
	 * LEGACY NAME ROSTER (expand phase). Names are labels, not identity: no
	 * decision on an AGENT reads this field any more (those read
	 * `allowedAgentIds` through `assertPrincipalListed`). It stays only for the
	 * readers that compare a NAME stored on a data row or typed by a caller
	 * (task pilot/assignee, diary orchestrator, profile, business unit, channel
	 * string); each is owned by the module that stores the name and is listed in
	 * docs/cloud/security-multi-tenant.md. Removed by the contract PR once those
	 * rows carry IDs. It no longer carries "*": a fleet scope is `fleetWide`.
	 */
	allowedOrchestrators: string[];
	/**
	 * The ROSTER, by agent ID: `client_org_mapping.allowedAgentIds` of the
	 * caller's own organisation, verbatim. Empty when the organisation stores
	 * none (nothing is admitted) and for every fleet-wide scope (a fleet scope
	 * is not an organisation's roster). Decisions on an agent go through
	 * `assertPrincipalListed` (convex/lib/rosterIds.ts), never a comparison here.
	 */
	allowedAgentIds: string[];
	/**
	 * The explicit fleet flag that replaces the "*" sentinel: true ONLY on the
	 * scopes `withOrgScope` builds as master (service account, internal opt-in,
	 * operator admin) and on the internal system scopes. It is the same fact as
	 * `isMaster` for those scopes and is never derived from a stored list entry.
	 */
	fleetWide: boolean;
	scopes: string[];
	isMaster: boolean;
	/**
	 * The caller's VERIFIED Clerk org role claim, verbatim ("org:admin"). Set
	 * ONLY on the ordinary member scope (the final return of `withOrgScope`),
	 * and only when the claim is a string; absent otherwise. Read by the
	 * member-acting writer-role gate (`convex/memberWriterRoles.ts`); it grants
	 * nothing by itself.
	 */
	orgRole?: string;
	/**
	 * WHICH grant made this scope master. Set in EACH master branch of
	 * `withOrgScope` and nowhere else; absent on every non-master scope.
	 *
	 *   - "service-account"  the by-id fleet service account (MCP server).
	 *   - "internal"         the explicit `allowNoIdentityMaster` opt-in (no
	 *                        Clerk identity; internal call sites only).
	 *   - "operator-admin"   a HUMAN: the verified `org:admin` of the org whose
	 *                        mapping is `orgKind: "operator"`.
	 *
	 * WHY. `isMaster` answers "may this caller READ the whole fleet". It does
	 * not answer "is this caller the MCP-bound service account". The operator
	 * human is master FOR READS ONLY (see the operator branch of `withOrgScope`);
	 * a door that is service-account-only by purpose (secrets, hashes, credential
	 * oracles, the fleet "system" word) decides with `isMcpBoundMaster`, never
	 * with `isMaster` alone.
	 */
	masterSource?: MasterSource;
	/**
	 * Set ONLY when `opts.refuseWithoutThrow` was passed AND the caller has a
	 * verified identity with NO organisation attached (and is not the
	 * service-account carve-out) — the exact branch that otherwise throws
	 * `RBAC_DENIED`. Every other returned scope (anonymous, master, active
	 * org) never sets this field; callers MUST check it before trusting any
	 * other field on a `refuseWithoutThrow`-resolved scope; the accompanying
	 * fields (orgSlug=null, allowedOrchestrators=[], scopes=[], isMaster=
	 * false) are the SAME shape the anonymous no-identity branch already
	 * returns, so a caller that already special-cases "no org" (the
	 * pre-existing `!scope.isMaster && scope.orgSlug === null` idiom several
	 * queries use for the anonymous case) needs no second branch — it
	 * already renders the identical typed-empty result for this case too.
	 */
	refused?: boolean;
	/**
	 * Set ONLY by the fail-closed no-identity branch below — the caller
	 * presented NO CREDENTIAL AT ALL (no Clerk JWT, no bearer, nothing).
	 *
	 * WHY THIS FIELD EXISTS. Before it, the anonymous branch and the
	 * signed-in-no-org (`refused`) branch returned the IDENTICAL shape
	 * (orgSlug=null, allowedOrchestrators=[], scopes=[], isMaster=false), so a
	 * read could not tell "nobody is here" from "somebody is here but has no
	 * organisation yet". Those two callers need OPPOSITE refusal shapes:
	 *
	 *   - anonymous  → RAISE (see `requireResolvedCaller` below). Nothing is
	 *     subscribed: the dashboard shell is behind Clerk middleware, so an
	 *     anonymous request is a direct API probe, never a render. An empty
	 *     SUCCESS here is the defect — "you may not" and "there is nothing"
	 *     come out as identical bytes, and a guard built on top of that will
	 *     one day ALLOW on a refusal.
	 *   - signed-in, no org (`refused`) → TYPED EMPTY (R-50, unchanged). This
	 *     caller's shell IS mounted and IS subscribed; a throw crashes its
	 *     render.
	 *
	 * Never set on the master, service-account, or active-org branches.
	 */
	anonymous?: boolean;
	/**
	 * Set ONLY on the scope `withOrgScope` builds when the fleet SERVICE ACCOUNT
	 * acts for an organisation named by the reserved `__actingOrg` argument
	 * (convex/lib/actingOrg.ts, task k179y0wpsd6fv7055f4p2w6b358hdrxe). The scope
	 * is otherwise the ORDINARY MEMBER scope of that org (non-master, not
	 * fleet-wide, its own roster and scopes).
	 *
	 * WHY IT EXISTS. The transport behind such a call is still the service
	 * account, so the claims it verified for its bearer (`verifiedActor`,
	 * `verifiedPerson`, `verifiedOrg`, `seatOrgSlug`) are still believed — but
	 * only for THIS organisation: each trust check that admits the service
	 * account admits this scope only when the claim's org is the acting org
	 * (`isServiceTransport` / `actingOrgAdmits`). It grants no read, no
	 * write and no fleet standing by itself; every door's member path decides.
	 */
	serviceTransport?: true;
}

/**
 * True when the call's transport is the fleet service account: the
 * fleet-master scope itself, or the member scope it acts in for an acting org.
 * The ONE predicate a transport-verified claim's trust check reads; never a
 * grant (an acting scope is still an ordinary member).
 */
export function isServiceTransport(
	scope: Pick<OrgScope, "isMaster" | "masterSource" | "serviceTransport">,
): boolean {
	return (
		(scope.isMaster && scope.masterSource === "service-account") ||
		scope.serviceTransport === true
	);
}

/**
 * Under an acting org, a transport-verified claim must name THAT organisation:
 * the service account acting for org A cannot carry a proof of org B. True for
 * the fleet-master transport (whose proofs name their own org, as before).
 * `claimOrgId` is the permanent org ID the claim resolves to; under an acting
 * org a claim that resolves to none is never admitted. The org compare is the
 * package's `sameOrg`. Each caller refuses through its own refusal.
 */
export function actingOrgAdmits(
	scope: Pick<OrgScope, "serviceTransport" | "orgClerkId">,
	claimOrgId: string | undefined,
): boolean {
	if (scope.serviceTransport !== true) return true;
	return sameOrg({ id: claimOrgId }, { id: scope.orgClerkId });
}

/**
 * Options controlling withOrgScope's fail-open/fail-closed behaviour when no
 * Clerk identity is present on the request.
 *
 * `allowNoIdentityMaster` MUST be explicitly opted into by call sites that are
 * known-legitimate internal/back-compat surfaces (MCP server deploy-key calls,
 * Convex CLI, existing Alpha handlers migrated pre-Beta). It is a deliberate,
 * per-call-site marker — not a blanket default — so that new/unaudited call
 * sites fail closed by default (Day 108 fail-closed multi-tenant doctrine).
 *
 * `refuseWithoutThrow` governs the SEPARATE "identity present, no org
 * attached" branch (R-50/R-51: a caller who is signed in but has not yet
 * joined/created an organisation). That branch otherwise throws
 * `ConvexError("RBAC_DENIED: ...")` unconditionally — correct for an
 * imperative caller (a chosen mutation) but wrong for a reactively-subscribed
 * public query, which has no call site to catch it and instead crashes the
 * subscribing client's render. A call site opts in with
 * `refuseWithoutThrow: true` to receive a typed, non-throwing refused scope
 * (`refused: true`, the same empty shape the anonymous branch already
 * returns) on that ONE branch instead — every other throwing branch
 * (org-mapping miss/inactive, requireOrgAdmin, requireScope, etc.) is
 * UNCHANGED and keeps throwing; this option narrows exactly one branch, it
 * does not blanket-disable refusal.
 */
export interface WithOrgScopeOptions {
	allowNoIdentityMaster?: boolean;
	refuseWithoutThrow?: boolean;
	/**
	 * The ACTIVE `client_org_mapping` row of an organisation the FLEET SERVICE
	 * ACCOUNT is acting for on a read, because the MCP transport verified that
	 * org for the bearer it serves (`verifiedOrg`, convex/lib/verifiedOrg.ts).
	 * Honoured on the by-id service-account branch ONLY, where it replaces the
	 * fleet-master scope with the ordinary MEMBER scope of that org, shaped
	 * exactly like the member scope built at the end of this function. Every
	 * other identity ignores it. The caller (`resolveVerifiedOrgScope`) has
	 * already proved the transport is the service account and the row is active.
	 */
	actForOrgMapping?: OrgMappingView;
	/**
	 * Resolve an operator-org admin as an ORDINARY member of the operator org
	 * even in a read-only ctx. `resolveOrgScopeForAction` sets it: an action's
	 * scope bridge is an internalQuery (a query ctx) but the action it serves may
	 * write, and an action has no read/write split of its own.
	 */
	operatorAsMember?: boolean;
	/**
	 * The acting org (permanent Clerk org ID) handed in EXPLICITLY by an action's
	 * scope bridge, whose internal-query ctx does not carry the action's
	 * `__actingOrg` (convex/lib/actingOrg.ts). Every other call site reads it from
	 * the ctx. Same rule either way: honoured on the service-account branch only.
	 */
	actingOrgClerkId?: string;
}

/**
 * Resolves the caller's auth identity into an OrgScope.
 *
 * - No Clerk identity, opts.allowNoIdentityMaster=true → isMaster=true
 *   (legacy/internal call sites that explicitly opt in: MCP server / Convex
 *   CLI / pre-Beta Alpha handlers preserved for backwards compatibility).
 * - No Clerk identity, opts.allowNoIdentityMaster not set (default) →
 *   FAIL-CLOSED: isMaster=false, allowedOrchestrators=[], scopes=[]. This is
 *   the default for any new or client-facing call site — absence of identity
 *   on a client-facing surface must never resolve to full access.
 * - Subject is the `authSubject` of the active `kind: "service"` agents row that
 *   the operator org's mapping names (`serviceAccountAgentId`) → isMaster=true,
 *   decided BY SUBJECT FIRST and regardless of any org claim the token carries
 *   (the account is also a member of orgs; an org claim must never downgrade
 *   it). The stored chain is judged by @vantageos/cloud-identity; a broken chain
 *   refuses, and the CLERK_SERVICE_ACCOUNT_USER_ID env var is no authority.
 * - No org attached (identity present), not the service account → REFUSED with
 *   RBAC_DENIED via requireTenantId — master is a named by-id grant, never
 *   inferred from the mere absence of an org (see the service-account carve-out
 *   and the refuse-on-absence branch below; fixed in #1123).
 * - Org slug present → looks up client_org_mapping; throws if missing/inactive.
 *
 * Call this at the top of any query/mutation that serves dashboard Beta clients.
 */
export async function withOrgScope(
	ctx: QueryCtx | MutationCtx,
	opts?: WithOrgScopeOptions,
): Promise<OrgScope> {
	// The verified credential goes to @vantageos/cloud-identity and nowhere else:
	// one call resolves the organisation by its verified `org_id`, the person in
	// it, the role claim and whether it is an admin role there. The subject comes
	// back on success AND on a refusal, so the service account is still decided by
	// subject before any organisation is read; an absent credential is a refusal
	// with no subject.
	const caller = await resolveCallerFromClaims(
		await ctx.auth.getUserIdentity(),
		{
			orgLookups: orgMappingLookups(ctx),
			principalLookups: personPrincipalLookups(ctx),
		},
		{ adminRoles: ORG_ADMIN_ROLES, door: "withOrgScope" },
	);
	const subject = caller.subject;

	// No Clerk identity — behaviour depends on explicit per-call-site opt-in.
	if (subject === undefined) {
		if (opts?.allowNoIdentityMaster) {
			// Legacy/internal call sites (MCP server, Convex CLI, pre-Beta Alpha
			// handlers) that have explicitly opted into preserving full access
			// when no Clerk identity is present.
			return {
				userId: "internal",
				orgSlug: null,
				allowedOrchestrators: [],
				allowedAgentIds: [],
				fleetWide: true,
				scopes: [
					"cross-tenant-read",
					"view-own-tasks",
					"view-own-missions",
					"view-stats-aggregated",
					"view-orchestrator-summary",
				],
				isMaster: true,
				masterSource: "internal",
			};
		}

		// Fail-closed default: no identity, no explicit opt-in → deny/empty scope.
		// `anonymous: true` is the ONLY place this field is ever set — see the
		// field's doc on OrgScope for why the anonymous and the signed-in-no-org
		// caller need opposite refusal shapes.
		return {
			userId: "anonymous",
			orgSlug: null,
			allowedOrchestrators: [],
			allowedAgentIds: [],
			fleetWide: false,
			scopes: [],
			isMaster: false,
			anonymous: true,
		};
	}

	// SERVICE ACCOUNT FIRST, BY SUBJECT, DECIDED FROM DATA. The MCP server
	// authenticates to Convex as a real, dedicated Clerk user (see
	// mcp-server/src/serviceAccountAuth.ts). Whether a verified subject IS that
	// account is stored, not configured: the operator org's mapping row names an
	// `agents` row (`serviceAccountAgentId`) that carries the subject as its
	// `authSubject`, and @vantageos/cloud-identity builds and judges the `fleet`
	// principal from those ID-keyed rows (convex/lib/serviceAccount.ts). An
	// absent column, an absent or inactive row or a subject the row does not
	// carry REFUSES; the environment variable CLERK_SERVICE_ACCOUNT_USER_ID is
	// no longer read on any request path. The decision is made on the SUBJECT
	// ALONE, BEFORE any org claim is read: an org claim neither downgrades nor
	// upgrades it.
	//
	// Why subject-first (production incident): the service account is also a
	// Clerk member (org:admin) of some organisations it created through the API.
	// Once the "convex" JWT template carried org claims (org_slug/org_role, which
	// ordinary dashboard members need), a fresh service-account session
	// auto-activated one of those orgs, its token carried org_slug, and the old
	// `!orgSlug &&` condition resolved the whole fleet's MCP traffic as an
	// ordinary member of a test org: master-only reads were refused and the
	// fleet's own tasks became unreadable. A subject that is not the `authSubject`
	// of a service row is judged as an ordinary caller below.
	const serviceAccount = await resolveServiceAccount(
		ctx,
		subject,
		"withOrgScope",
	);
	if (serviceAccount.ok) {
		// ACTING ORG (task k179y0wpsd6fv7055f4p2w6b358hdrxe). The MCP attaches the
		// verified organisation of a NON-MASTER bearer to every call it makes as
		// this account (`__actingOrg`, convex/lib/actingOrg.ts). Read HERE, on the
		// by-id service-account branch and nowhere else, so the same argument from
		// any other identity changes nothing. It only narrows: the ordinary member
		// scope of that org, keyed by its permanent ID; an org no ACTIVE mapping
		// holds is REFUSED, never served as the fleet.
		const actingOrg = opts?.actingOrgClerkId ?? actingOrgOf(ctx);
		let actFor = opts?.actForOrgMapping;
		if (actingOrg !== undefined) {
			const acting =
				actingOrg === ""
					? null
					: await lookupOrgMapping(ctx, { clerkOrgId: actingOrg });
			if (acting === null || !acting.isActive) {
				throw new ConvexError(
					`RBAC_DENIED: the service account acts for an organisation no active mapping holds — ${JSON.stringify({ door: "withOrgScope", reason: "acting-org-not-active" })}`,
				);
			}
			if (actFor !== undefined && actFor._id !== acting._id) {
				throw new ConvexError(
					`RBAC_DENIED: verifiedOrg names another organisation than the one this call acts for — ${JSON.stringify({ door: "withOrgScope", reason: "claim-outside-acting-org" })}`,
				);
			}
			actFor = acting;
		}
		if (actFor !== undefined) {
			return {
				userId: subject,
				orgSlug: actFor.clerkOrgSlug,
				// The org's permanent ID, from the row, so row ownership compares IDs.
				...(actFor.clerkOrgId !== undefined
					? { orgClerkId: actFor.clerkOrgId }
					: {}),
				allowedOrchestrators: actFor.allowedOrchestrators,
				allowedAgentIds: actFor.allowedAgentIds ?? [],
				fleetWide: false,
				scopes: actFor.scopes,
				isMaster: false,
				...(actingOrg !== undefined ? { serviceTransport: true as const } : {}),
			};
		}
		return {
			userId: subject,
			orgSlug: null,
			allowedOrchestrators: [],
			allowedAgentIds: [],
			fleetWide: true,
			scopes: [
				"cross-tenant-read",
				"view-own-tasks",
				"view-own-missions",
				"view-stats-aggregated",
				"view-orchestrator-summary",
			],
			isMaster: true,
			masterSource: "service-account",
		};
	}
	if (serviceAccount.claimsServiceAccount) {
		// The subject is a service row's authSubject but the stored chain does not
		// hold (no column, inactive row, ...): refused by RAISING, never a
		// fall-through to the ordinary org path.
		throw new ConvexError(
			`RBAC_DENIED: the credential names the fleet service account but the stored service account does not admit it — ${JSON.stringify({ door: "withOrgScope", reason: serviceAccount.reason })}`,
		);
	}

	// THE ORG COMES FROM THE CREDENTIAL'S OWN ID, never from the slug it happens
	// to carry, and that decision is @vantageos/cloud-identity's: the package reads
	// the verified `org_id` claim, selects the mapping row through the adapters
	// below BY ID ONLY, and refuses (typed) on no org ID, an ID no mapping holds,
	// an inactive org or a malformed row. There is no label fallback on this
	// path (M4 ruling 2): a miss on the ID-keyed lookup is a refusal, even when a
	// mapping with the credential's slug exists, and a slug claim alone is not an
	// organisation (a token with a slug and no `org_id` is a caller with NO
	// verified organisation).
	if (!caller.ok) {
		// Signed in, no verified organisation (R-50/R-51): a REAL, ordinary state
		// (freshly onboarded) rather than a hostile caller. A reactively-subscribed
		// public query has no call site to catch a throw, so a site that opted in
		// with `refuseWithoutThrow` receives a typed refusal; every other branch
		// (an ID no active mapping holds, requireOrgAdmin, requireScope) still
		// throws, and so does this one for a site that did not opt in.
		// A token that NAMES an organisation (a slug, an id) the package cannot
		// prove is not "signed in without one": it is refused by RAISING at every
		// door, whatever the door's opt-in (a typed empty result would be the bytes
		// of an absence for a credential that claims an org).
		if (
			caller.refusal.reason === "no-verified-organisation" &&
			!caller.claimsOrg
		) {
			if (opts?.refuseWithoutThrow) {
				return {
					userId: subject,
					orgSlug: null,
					allowedOrchestrators: [],
					allowedAgentIds: [],
					fleetWide: false,
					scopes: [],
					isMaster: false,
					refused: true,
				};
			}
			throw new ConvexError(
				`RBAC_DENIED: No active organization on the verified credential — ${JSON.stringify({ orgSlug: null, reason: caller.refusal.reason })}`,
			);
		}
		throw new ConvexError(
			`RBAC_DENIED: the credential's org ID resolves no active org in client_org_mapping — ${JSON.stringify({ reason: caller.refusal.reason })}`,
		);
	}
	const org = caller.org;
	// The package decides WHICH org; the ROSTER BY AGENT ID is storage the
	// package does not carry, so it is read from that same row by the org ID the
	// package just resolved (never by the slug). The row was found one read ago;
	// its absence now is a refusal, not an empty roster.
	const rosterRow = await lookupOrgMapping(ctx, { clerkOrgId: org.id });
	if (rosterRow === null) {
		throw new ConvexError(
			`RBAC_DENIED: Org "${org.label}" not in client_org_mapping or inactive — ${JSON.stringify({ orgSlug: org.label, reason: "org-mapping-unreadable" })}`,
		);
	}

	// OPERATOR ORG ADMIN -> FLEET MASTER FOR READS ONLY. The operator's own
	// organisation is the row marked `orgKind: "operator"` (setOrgKind); its
	// verified `org:admin` is the operator human, who must see the whole fleet on
	// the dashboard. Two keys must BOTH hold, each read from a place the caller
	// cannot write: the row's orgKind (the mapping the join above just resolved
	// as ACTIVE) and the VERIFIED role claim, which the package judges
	// (`isVerifiedOrgAdmin`: resolveActingPrincipal + assertOrgAdmin by org ID).
	// A member/editor, an admin of a "client" org, an admin with no role claim
	// and an inactive mapping are NOT master. This never reads a
	// client-registration field.
	//
	// READS ONLY. The grant is made in a ctx that CANNOT write (isReadOnlyCtx);
	// in a mutation (or an action's scope bridge, `operatorAsMember`) the same
	// human falls through to the ordinary member scope below: operator org slug,
	// the mapping's REAL roster. Every write path therefore applies normal org
	// rules with no per-door patch, and the service-account-only doors need only
	// `isMcpBoundMaster` for the query side.
	if (
		org.orgKind === "operator" &&
		!opts?.operatorAsMember &&
		isReadOnlyCtx(ctx) &&
		caller.isOrgAdmin
	) {
		return {
			userId: subject,
			orgSlug: null,
			allowedOrchestrators: [],
			allowedAgentIds: [],
			fleetWide: true,
			scopes: [
				"cross-tenant-read",
				"view-own-tasks",
				"view-own-missions",
				"view-stats-aggregated",
				"view-orchestrator-summary",
			],
			isMaster: true,
			masterSource: "operator-admin",
		};
	}

	const memberRoleRaw = caller.role;
	return {
		userId: subject,
		orgSlug: org.label,
		...(org.id !== undefined ? { orgClerkId: org.id } : {}),
		allowedOrchestrators: org.allowedOrchestrators ?? [],
		allowedAgentIds: rosterRow.allowedAgentIds ?? [],
		fleetWide: false,
		scopes: org.scopes,
		// Pi ruling (PR #1224, decision b): a Clerk identity resolved through
		// client_org_mapping NEVER mints the cross-tenant isMaster bypass from
		// org membership — a `["*"]` mapping row keeps its stated roster
		// (allowedOrchestrators/scopes above) but master is reachable ONLY via
		// the master secret or the by-id service-account carve-out
		// (allowNoIdentityMaster / serviceAccountUserId branches above), never
		// via membership of a wildcard org. The ONE membership-derived master is
		// the operator-org admin branch above (orgKind + verified admin role).
		isMaster: false,
		...(memberRoleRaw !== null ? { orgRole: memberRoleRaw } : {}),
	};
}

/**
 * True when `ctx` can perform NO write. The discriminator is the WRITE
 * CAPABILITY itself, not a flag a caller could set or a name a wrapper could
 * change: a Convex QueryCtx carries a `DatabaseReader` (no `insert`/`patch`/
 * `replace`/`delete`) and no `scheduler`; a MutationCtx carries a
 * `DatabaseWriter` and a `scheduler`. Both are checked and EITHER one present
 * means "can write" (fail closed: an unrecognised ctx shape is never read-only).
 * A reading `internalQuery` reached from an action is a QueryCtx too, which is
 * why `resolveOrgScopeForAction` passes `operatorAsMember`.
 */
function isReadOnlyCtx(ctx: QueryCtx | MutationCtx): boolean {
	const c = ctx as unknown as {
		db?: { insert?: unknown; patch?: unknown; replace?: unknown; delete?: unknown };
		scheduler?: unknown;
	};
	return (
		c.db !== undefined &&
		typeof c.db.insert !== "function" &&
		typeof c.db.patch !== "function" &&
		typeof c.db.replace !== "function" &&
		typeof c.db.delete !== "function" &&
		c.scheduler === undefined
	);
}

/**
 * The MCP-bound masters only: the by-id service account and the explicit
 * internal opt-in. NEVER the operator human (`masterSource "operator-admin"`),
 * who is master for dashboard READS but is not the MCP layer. Use it for every
 * door that is service-account-only by purpose (secrets, hashes, credential
 * resolution, the fleet "system" word) instead of `scope.isMaster`.
 */
export function isMcpBoundMaster(
	scope: Pick<OrgScope, "isMaster" | "fleetWide" | "masterSource">,
): boolean {
	return scopeStanding(scope) === "fleet";
}

/**
 * Filters a list of records to those the scope may see. TWO controls apply, and
 * a record must clear BOTH:
 *
 *  1. THE TENANT GATE — `record.orgId === scope.orgSlug`. This is the
 *     multi-tenant boundary and it is the one that makes two organisations
 *     disjoint.
 *  2. THE ROSTER — the record's orchestrator (pilot ?? assignedTo) is in the
 *     scope's `allowedOrchestrators`. This is the INTRA-org delegation control.
 *     It narrows what the tenant gate admits; it never widens it.
 *
 * Master scope (isMaster=true) returns all records unmodified.
 *
 * WHY THE TENANT GATE IS HERE AND NOT ONLY IN `isRowVisibleToScope`. This
 * helper governs every COLLECTION read (`tasks.list`, `missions.list`, the
 * dashboard and stats aggregates, `recurringTasks.list`). Inverting the
 * by-id read alone would have left the product HALF-INVERTED: `tasks.get`
 * refusing an unstamped row while `tasks.list` still served that same row to
 * the same caller — the leak intact on the surface that returns rows in bulk,
 * and the two surfaces disagreeing about who owns what. The roster alone was
 * never a tenant boundary: `allowedOrchestrators.includes(...)` is a STRING
 * MEMBERSHIP, so two orgs whose rosters both carry "eta" read each other's
 * untenanted rows.
 *
 * THE COST, NAMED: a record with no `orgId` is now returned to NO org-scoped
 * caller. Legacy rows written before the write-site stamp are withheld from
 * their own org until `convex/migrations/backfillOrgIds.ts` stamps them. That
 * is a deliberate withheld grant, chosen over keeping a cross-tenant read open;
 * master still reads those rows, which is what lets the backfill find them.
 */
export function filterByOrgScope<
	T extends {
		orgId?: string;
		clerkOrgId?: string;
		pilot?: string;
		assignedTo?: string;
	},
>(records: T[], scope: OrgScope): T[] {
	if (hasFleetRead(scope)) return records;
	return records.filter((r) => {
		// 1. Tenant gate. An absent `orgId` asserts nothing and so grants
		// nothing: `undefined` never equals a resolved org slug.
		if (!sameOrg(orgRefOfRow(r), orgRefOfScope(scope))) return false;
		// 2. Roster, as a narrowing intersect on top of the tenant gate.
		const orchestrator = r.pilot ?? r.assignedTo;
		if (!orchestrator) return false;
		// Compared as the writers store it: every orchestrator label a door writes
		// is `normalizeOrchestratorId`-ed (the MCP lowercases assignedTo/createdBy),
		// while a roster holds the agent's exact stored name ("Ada"). An exact
		// string `includes` therefore never matched a mixed-case agent and locked
		// a client org out of its own rows (task k1726h1v7hqdbk818bn8s1rgdx8hy0ts).
		return isOrchestratorOnOrgRoster(scope, orchestrator);
	});
}

// ─────────────────────────────────────────────────────────────────────────────
// isRowVisibleToScope — the RESOURCE-ID class of read.
//
// THE CLASS THIS CLOSES. `filterByOrgScope` above governs COLLECTION reads: the
// handler already holds many rows and drops the ones outside the caller's
// roster. A different shape had no control at all — a public read that takes an
// OPAQUE HANDLE (a `v.id(...)`, or a token that indexes to exactly one row) and
// returns that row. There is no org argument in the request to distrust, so the
// question is not "does this caller have an organisation" but "does THIS ROW
// belong to the caller's organisation". Sites: convex/tasks.ts::get,
// convex/tasks.ts::getById, convex/missions.ts::get. (convex/iframeEmbedSessions
// .ts::getSession is the same class but keeps its own module-local
// `isTenantAllowedForScope`, because that module's rows carry `tenantId` rather
// than `orgId`/`pilot`/`assignedTo` and its WRITES already enforce exactly that
// helper — the read joins the existing authority there rather than adding one.)
//
// THE ORDER OF THE THREE LEGS, and why each is what it is:
//
//  1. master -> visible. The fleet's own callers (withOrgScope's named by-id
//     service-account carve-out / the explicit internal opt-in) are unchanged.
//
//  2. no verified organisation -> NOT visible. Covers both the anonymous
//     (no-credential) scope and the `refuseWithoutThrow` refused scope, which
//     withOrgScope returns in the identical `orgSlug === null` shape.
//
//  3. the row STATES an `orgId` that differs from the caller's own resolved org
//     -> NOT visible. This is the cross-tenant pole and it is a hard deny; it
//     mirrors the `qb.eq("orgId", scope.orgSlug)` filter convex/tasks.ts's
//     search path already applies.
//
//  4. the row states NO `orgId` -> NOT visible to an org-scoped caller. The
//     absence of a tenant stamp asserts nothing and therefore grants nothing.
//
// WHY ABSENCE NOW DENIES, AND WHY THE ROSTER IS STILL CONSULTED AFTER IT.
// The tenant gate and the roster are now BOTH required, in that order. The
// roster was never a tenant boundary and is not promoted to one here; it stays
// exactly what it was — the intra-org delegation control — and it applies on
// top of a tenant gate that did not previously exist.
// Absence used to defer to `filterByOrgScope` — the orchestrator-roster control.
// That deferral was the multi-tenant isolation hole, and it was load-bearing
// rather than theoretical: `allowedOrchestrators.includes(pilot ?? assignedTo)`
// is a STRING MEMBERSHIP, not a tenant boundary. Two organisations whose
// rosters both carry an orchestrator named "eta" reached each other's rows
// through this leg — through `get` exactly as through `list`. A product cannot
// onboard a second client onto a boundary made of name overlap.
//
// The deferral was justified at the time by the fact that leg 3 was INERT:
// `insertTask` stamped no `orgId`, so every task the product created had
// `orgId === undefined` and denying on absence would have withheld the whole
// table from its legitimate owners. That justification is now spent — the write
// paths stamp the tenant (see `convex/tasks.ts`'s `insertTask`, which now takes
// an explicit `orgId` derived from the verified scope, alongside
// `missions.create` and `briefingNotes.create` which already did). With leg 3
// live, leg 4 governs only rows written BEFORE the stamp, plus fleet/master
// rows — and neither of those belongs to a client org.
//
// ABSENCE NO LONGER MEANS MASTER. This is the doctrine inversion, and it is the
// point: an unstamped row used to READ AS a master row, which is the same
// fail-open shape as a resolver returning a master sentinel on a null identity.
// Master access is now derived ENTIRELY from leg 1 — the CALLER's own verified
// master scope (the by-id service-account carve-out or the explicit internal
// opt-in) — never inferred from a property the ROW happens to lack. A row's
// missing `orgId` is "no tenant asserted", not "owned by the fleet".
//
// THE COST, NAMED RATHER THAN IMPLIED: a legacy row created by an org caller
// before the stamp landed is now invisible to that org until it is backfilled.
// That is a WITHHELD GRANT and it is deliberate — the alternative is keeping a
// cross-tenant read open. `convex/migrations/backfillOrgIds.ts` is the
// audit-first instrument for closing it; rows whose owner cannot be derived are
// reported, never guessed.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Is a SINGLE row, fetched by an opaque handle, visible to this scope?
 *
 * See the block comment above for the four legs and for the explicit decision
 * on a row that carries no `orgId`. Returns a boolean rather than throwing: the
 * call sites are reactively-subscribed public READS, which refuse with a typed
 * `null` because a throw crashes the subscriber's render (R-50/R-51). A chosen
 * imperative WRITE still throws — see `iframeEmbedSessions.touchSession`.
 */
export function isRowVisibleToScope(
	scope: OrgScope,
	row: {
		orgId?: string;
		clerkOrgId?: string;
		pilot?: string;
		assignedTo?: string;
	},
): boolean {
	// Leg 1 — master, unchanged. Master-ness comes from the CALLER's verified
	// scope, never from anything the row does or does not state.
	if (hasFleetRead(scope)) return true;
	// Leg 2 — no verified organisation (anonymous OR refused).
	if (scope.orgSlug === null) return false;
	// Leg 3 — the TENANT GATE. The row must STATE this caller's organisation.
	// An absent `orgId` (the old leg 4) falls through this same comparison and
	// denies: `undefined` is never equal to a resolved org slug.
	//
	// THIS LINE IS DEFENCE-IN-DEPTH, NOT THE SOLE GATE, and that is deliberate.
	// Mutation testing on this exact line records it as an EQUIVALENT MUTANT:
	// replacing it with `if (false)` leaves all 1942 tests green, because leg 4
	// delegates to `filterByOrgScope`, which applies the identical
	// `orgId !== orgSlug` predicate one line below. The gate itself IS covered —
	// removing the delegation too turns 18 tests red. Keep both: stating the
	// tenant gate explicitly here is what makes the by-id read legible on its
	// own, and it keeps this function correct if `filterByOrgScope` is ever
	// narrowed to a pure roster helper again.
	if (!sameOrg(orgRefOfRow(row), orgRefOfScope(scope))) return false;
	// Leg 4 — the ROSTER, kept as a NARROWING intersect and never as a grant.
	// The tenant gate above is what makes two organisations disjoint; the roster
	// is the INTRA-org delegation control and it still applies on top. Dropping
	// it here would have widened `get`: a row of the caller's own org, assigned
	// to an orchestrator the org's own `allowedOrchestrators` does NOT admit,
	// would have become readable where it previously was not. That is the
	// unearned-grant direction of the same defect the tenant gate closes, and
	// the fleet standard is explicit — a roster may narrow what the mapping
	// grants, intersect, never widen (.claude/rules/
	// authority-attached-to-anonymous-object.md, rule 2). So both must hold:
	// the row is in my tenant AND my roster admits it.
	return filterByOrgScope([row], scope).length === 1;
}

// ─────────────────────────────────────────────────────────────────────────────
// Org-admin authority, by the verified org ID.
//
// WHO IS AN ADMIN OF WHICH ORG is @vantageos/cloud-identity's decision, made in
// one call, `resolveCallerFromClaims`, which chains the package's own steps:
// `resolveOrgFromClaim` selects the caller's organisation from the VERIFIED
// `org_id` claim (mapping read by ID only), `resolveActingPrincipal` makes the
// person a principal of THAT org ID, and `assertOrgAdmin` compares the target's
// org ID with the principal's and judges the role claim. This module only reads
// the mapping rows the package asks for (./authOrgMapping) and says the
// package's refusal in this backend's `RBAC_DENIED` shape.
//
// THE SLUG IS NOT A KEY HERE. A slug is a renamable label that can be freed and
// taken by a NEW Clerk org, so a session carrying the old slug with a different
// `org_id` resolves no mapping and is refused; a renamed org keeps its authority
// because its `org_id` is unchanged. An argument that names the target by slug
// is resolved to its mapping row, and the two organisations are compared by ID.
// ─────────────────────────────────────────────────────────────────────────────

// Clerk spells the administrator role "org:admin"; the bare "admin" is the
// spelling a custom role mapping may carry. Exact strings, no case folding.
export const ORG_ADMIN_ROLES: readonly string[] = ["org:admin", "admin"];

// The package's typed refusal, said in this backend's wire shape: its code as
// the prefix, {reason, door} as the payload, so a reader branches on content.
export function refusalError(refusal: IdentityRefusal): ConvexError<string> {
	return new ConvexError(
		`${refusal.code}: ${refusal.detail} — ${JSON.stringify({ reason: refusal.reason, door: refusal.door })}`,
	);
}

/**
 * proveOrgAdmin -- the verified session is an ADMINISTRATOR of `targetOrgSlug`,
 * proven by org ID through @vantageos/cloud-identity. `resolveCallerFromClaims`
 * resolves the caller (org by the verified `org_id`, the person stored in that
 * org, the role claim); `assertOrgAdmin` then compares the TARGET's org ID with
 * the principal's. Returns the acting principal (its `orgId` is the permanent
 * org ID) and the org the session resolved to; throws `RBAC_DENIED` otherwise.
 *
 *   ALLOW: the session's `org_id` resolves an ACTIVE mapping, the target slug
 *   names a mapping holding that SAME org ID, and the role claim is an admin
 *   role. DENY: any other org (an admin of X is never an admin of Y), a member,
 *   a session with no `org_id` (a slug is not a claim), an `org_id` no active
 *   mapping holds (a new org on a freed slug), a target that is not an active,
 *   ID-stamped mapping (an org-admin cannot bootstrap a new org: that stays
 *   operator/master-only). Neither the service account nor an agent is ever an
 *   administrator here, so there is no master carve-out.
 */
export async function proveOrgAdmin(
	ctx: QueryCtx | MutationCtx,
	identity: UserIdentity | null,
	targetOrgSlug: string,
	door: string,
): Promise<{ principal: ActingPrincipal; org: ResolvedOrg }> {
	const caller = await resolveCallerFromClaims(
		identity,
		{
			orgLookups: orgMappingLookups(ctx),
			principalLookups: personPrincipalLookups(ctx),
		},
		{ adminRoles: ORG_ADMIN_ROLES, door },
	);
	if (!caller.ok) throw refusalError(caller.refusal);
	return proveAdminOfTarget(ctx, caller, targetOrgSlug, door);
}

/**
 * The resolved caller administers `targetOrgSlug`: the target's org ID, read
 * from an active mapping, is compared with the principal's by `assertOrgAdmin`.
 * A target that is not an active, ID-stamped mapping names no organisation to
 * administer; it is refused with the same reason as another org's, so the
 * refusal is no oracle for which slugs are provisioned.
 */
async function proveAdminOfTarget(
	ctx: QueryCtx | MutationCtx,
	caller: Extract<CallerFromClaimsResult, { ok: true }>,
	targetOrgSlug: string,
	door: string,
): Promise<{ principal: ActingPrincipal; org: ResolvedOrg }> {
	const target = await lookupOrgMapping(ctx, targetOrgSlug);
	const verdict = assertOrgAdmin(
		caller.principal,
		target?.isActive === true ? target.clerkOrgId : undefined,
		{ adminRoles: ORG_ADMIN_ROLES, door },
	);
	if (!verdict.ok) throw refusalError(verdict.refusal);
	return { principal: caller.principal, org: caller.org };
}

/**
 * requireOrgAdmin -- D2 (task k17awjxrj7ggwvw277cswh314d8cx7nr).
 *
 * Authorizes an authenticated Clerk org-ADMIN to act on their OWN org, without a
 * global secret. Used by `convex/oauth.ts`'s `provisionOrganization` as an
 * ADDITIVE authority path alongside `requireMasterAuth`. The verified identity
 * goes straight to `resolveCallerFromClaims`; the target check is the one
 * `proveOrgAdmin` uses (`proveAdminOfTarget`), so both poles are the same as
 * there. `targetOrgSlug` is the value the
 * CALLING mutation validated belongs to this request (`args.clerkOrgSlug`); this
 * function proves the session's own org, by ID, is that org.
 *
 * Throws ConvexError("RBAC_DENIED: ...") on every deny branch. Returns void on
 * success.
 */
export async function requireOrgAdmin(
	ctx: QueryCtx | MutationCtx,
	targetOrgSlug: string,
): Promise<void> {
	const door = "lib/auth:requireOrgAdmin";
	// The verified credential goes to the package and nowhere else. An absent
	// credential comes back as a refusal with no subject; it keeps its own
	// message, naming the missing identity.
	const caller = await resolveCallerFromClaims(
		await ctx.auth.getUserIdentity(),
		{
			orgLookups: orgMappingLookups(ctx),
			principalLookups: personPrincipalLookups(ctx),
		},
		{ adminRoles: ORG_ADMIN_ROLES, door },
	);
	if (!caller.ok) {
		if (caller.subject === undefined) {
			throw new ConvexError(
				"RBAC_DENIED: no authenticated identity presented for org-admin provisioning",
			);
		}
		throw refusalError(caller.refusal);
	}
	await proveAdminOfTarget(ctx, caller, targetOrgSlug, door);
}

/**
 * requireOperatorAdminToCreateOrg -- the ONE authorization branch that lets the
 * OPERATOR onboard a brand-new client org from the dashboard with his own
 * verified Clerk session (no master bearer through his hands).
 *
 * ALLOW only when ALL hold, each read from the VERIFIED identity or the DB
 * (never an argument except `targetOrgSlug`, which is the thing being created):
 *   1. an authenticated identity whose `org_id` resolves an ACTIVE mapping;
 *   2. that mapping is `orgKind: "operator"`;
 *   3. its role claim is an admin role (package `assertOrgAdmin`);
 *   4. NO mapping row (active or not) exists for `targetOrgSlug` -- this
 *      branch can only CREATE, never re-provision or touch an existing org
 *      (an existing slug goes through `requireOrgAdmin`, which refuses an admin
 *      of a different org).
 * Every refusal is `RBAC_DENIED` carrying a machine-readable `reason`.
 * Returns the verified admin's subject for the audit row.
 */
export type OperatorAdminVerdict =
	| {
			ok: true;
			subject: string;
			operatorOrgSlug: string;
			/** The operator org's permanent ID, from the verified `org_id` claim. */
			operatorOrgId: string;
	  }
	| { ok: false; reason: string; detail: string };

/**
 * resolveOperatorAdmin -- the ONE predicate "the verified caller is org:admin of
 * an ACTIVE operator-kind mapping". Shared by the mutation guard below and the
 * `oauth:canCreateOrganization` query, so the UI affordance and the door can
 * never disagree. The org is resolved by the verified `org_id` (a new org that
 * took the operator's slug is not the operator) and the role is judged by the
 * package; it never reads the resolved scope (a query ctx grants the operator
 * admin a read-only master scope that would make every check here vacuous).
 * Never throws.
 */
export async function resolveOperatorAdmin(
	ctx: QueryCtx | MutationCtx,
): Promise<OperatorAdminVerdict> {
	const door = "lib/auth:resolveOperatorAdmin";
	// An absent identity is forwarded to the package, which refuses it
	// (`credential-invalid`); the refusal below says "anonymous".
	const caller = await resolveCallerFromClaims(
		await ctx.auth.getUserIdentity(),
		{
			orgLookups: orgMappingLookups(ctx),
			principalLookups: personPrincipalLookups(ctx),
		},
		{ adminRoles: ORG_ADMIN_ROLES, door },
	);
	if (!caller.ok) {
		if (caller.refusal.reason === "credential-invalid") {
			return {
				ok: false,
				reason: "anonymous",
				detail: "no authenticated identity presented",
			};
		}
		// The package says "signed in, no organisation" itself (`no-organisation`,
		// 0.32.0); it answers null for every other refusal.
		const noOrganisation = noOrganisationRefusal(caller.refusal);
		if (noOrganisation !== null) {
			return {
				ok: false,
				reason: noOrganisation.reason,
				detail: noOrganisation.detail,
			};
		}
		return {
			ok: false,
			reason: "caller-org-not-operator",
			detail: `the caller's organisation is not an active provisioned organisation (${caller.refusal.reason}); only the operator may create a new organisation`,
		};
	}
	const org = caller.org;
	if (org.orgKind !== "operator") {
		return {
			ok: false,
			reason: "caller-org-not-operator",
			detail: `organisation "${org.label}" is not the operator organisation; only the operator may create a new organisation`,
		};
	}
	if (!caller.isOrgAdmin) {
		return {
			ok: false,
			reason: "operator-member-not-admin",
			detail: `caller is not an org-admin of the operator organisation "${org.label}"`,
		};
	}
	return {
		ok: true,
		subject: caller.subject,
		operatorOrgSlug: org.label,
		operatorOrgId: org.id,
	};
}

/**
 * The operator organisation's admin, judged by `resolveOperatorAdmin` (no second
 * predicate), for a door that creates no organisation. Raises `RBAC_DENIED` with
 * the verdict's reason; returns the admin's verified subject.
 */
export async function requireOperatorAdmin(
	ctx: QueryCtx | MutationCtx,
	door: string,
): Promise<{ subject: string }> {
	const v = await resolveOperatorAdmin(ctx);
	if (!v.ok) {
		throw new ConvexError(
			`RBAC_DENIED: "${door}" admits an admin of the operator organisation only (${v.reason}) -- ${JSON.stringify({ door, reason: v.reason })}`,
		);
	}
	return { subject: v.subject };
}

const notAPerson = (door: string): ConvexError<string> =>
	new ConvexError(
		`RBAC_DENIED: "${door}" admits a signed-in person only -- ${JSON.stringify({ door, reason: "not-a-person" })}`,
	);

/**
 * A signed-in PERSON, whatever their organisation: the verified subject, for a
 * read of the caller's OWN rows. Anonymous is refused by
 * `requireResolvedCaller`; the fleet service account is not a person. No
 * organisation is resolved, so a render mounted before one exists is not crashed.
 */
export async function requireSignedInPerson(
	ctx: QueryCtx | MutationCtx,
	door: string,
): Promise<{ subject: string }> {
	const identity = await ctx.auth.getUserIdentity();
	if (!identity) {
		requireResolvedCaller(await withOrgScope(ctx), door);
		throw notAPerson(door);
	}
	const service = await resolveServiceAccount(ctx, identity.subject, door);
	if (service.ok || service.claimsServiceAccount) throw notAPerson(door);
	return { subject: identity.subject };
}

/** The organisation a verified credential names, read from its claims alone. */
type ClaimedOrganisation =
	| { kind: "none" }
	| { kind: "one"; orgId: string; slug?: string }
	| { kind: "unreadable" };

/**
 * Every ID claim present must be the same Clerk organisation ID, every slug
 * claim present the same non-empty string, and a slug never comes without an ID.
 * Anything else (contradictory or malformed) is `unreadable`.
 */
function claimedOrganisation(
	claims: Record<string, unknown>,
): ClaimedOrganisation {
	const present = (keys: string[]) =>
		keys
			.map((key) => claims[key])
			.filter((value) => value !== undefined && value !== null);
	const ids = present(["org_id", "orgId", "organizationId"]);
	const slugs = present(["organizationSlug", "org_slug"]);
	if (ids.length === 0 && slugs.length === 0) return { kind: "none" };
	const [orgId] = ids;
	const [slug] = slugs;
	if (
		typeof orgId !== "string" ||
		!/^org_[A-Za-z0-9]+$/.test(orgId) ||
		ids.some((other) => other !== orgId)
	) {
		return { kind: "unreadable" };
	}
	if (slugs.length === 0) return { kind: "one", orgId };
	if (
		typeof slug !== "string" ||
		slug === "" ||
		slugs.some((other) => other !== slug)
	) {
		return { kind: "unreadable" };
	}
	return { kind: "one", orgId, slug };
}

/**
 * A signed-in person with no MAPPED organisation: none at all, or a Clerk
 * organisation that no `client_org_mapping` row names, by ID or by slug (one
 * they created themselves, unusable here). Decided from the verified claims and
 * the mapping rows only. Refuses, by raising: anonymous, the fleet service
 * account, a member of a mapped organisation (active, or deactivated on
 * purpose), rows that make the organisation ambiguous, and contradictory or
 * malformed claims. The email is the verified claim, never an argument.
 */
export async function requirePersonWithoutMappedOrganisation(
	ctx: MutationCtx,
	door: string,
): Promise<{ subject: string; email?: string }> {
	const deny = (reason: string, detail: string): never => {
		throw new ConvexError(
			`RBAC_DENIED: "${door}" ${detail} -- ${JSON.stringify({ door, reason })}`,
		);
	};
	const identity = await ctx.auth.getUserIdentity();
	const person = identity
		? {
				subject: identity.subject,
				...(identity.email ? { email: identity.email } : {}),
			}
		: null;
	if (identity && person) {
		const service = await resolveServiceAccount(ctx, identity.subject, door);
		if (service.ok || service.claimsServiceAccount) throw notAPerson(door);
		const claimed = claimedOrganisation(identity);
		if (claimed.kind === "unreadable") {
			deny(
				"organisation-claim-unreadable",
				"cannot tell which organisation the credential names",
			);
		}
		if (claimed.kind === "one") {
			// Rows, not lookupOrgMapping: it answers null for two rows claiming one
			// key, which here would read as "no row".
			const byId = await orgMappingRows(ctx.db, { clerkOrgId: claimed.orgId });
			const bySlug =
				claimed.slug === undefined
					? []
					: await orgMappingRows(ctx.db, { slug: claimed.slug });
			if (byId.length === 0 && bySlug.length === 0) return person;
		}
	}
	// No organisation claimed, or a mapped one: `withOrgScope` judges it.
	const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
	requireResolvedCaller(scope, door);
	if (!scope.refused || !person) {
		deny(
			"already-in-organisation",
			"admits a person with no organisation only",
		);
	}
	return person as { subject: string; email?: string };
}

export async function requireOperatorAdminToCreateOrg(
	ctx: QueryCtx | MutationCtx,
	targetOrgSlug: string,
): Promise<{ subject: string; operatorOrgSlug: string }> {
	const deny = (reason: string, detail: string): never => {
		throw new ConvexError(
			`RBAC_DENIED: ${detail} -- ${JSON.stringify({ door: "oauth:provisionOrganization", reason, targetOrgSlug })}`,
		);
	};
	const v = await resolveOperatorAdmin(ctx);
	if (!v.ok) return deny(v.reason, v.detail);
	// Rows, not lookupOrgMapping: a slug two rows claim answers null there (fail
	// closed), and "null" here would read as "free to create" and mint a third row.
	const rows = await orgMappingRows(ctx.db, { slug: targetOrgSlug });
	const existing = rows.length === 1 ? rows[0] : null;
	if (rows.length > 1) {
		return deny(
			"slug-already-mapped",
			`org "${targetOrgSlug}" is claimed by more than one mapping row; an operator admin may only create, never re-provision another organisation`,
		);
	}
	if (existing !== null) {
		// The operator's own org is told apart from any other by org ID, not by name.
		if (sameOrg({ id: existing.clerkOrgId }, { id: v.operatorOrgId })) {
			return deny(
				"slug-is-operator-org",
				"target slug is the operator organisation itself",
			);
		}
		return deny(
			"slug-already-mapped",
			`org "${targetOrgSlug}" already exists; an operator admin may only create, never re-provision another organisation`,
		);
	}
	return { subject: v.subject, operatorOrgSlug: v.operatorOrgSlug };
}

/**
 * verifiedActor — the proof of the acting agent (design note
 * js76m7pxnvkbvgx7d5w7w9me358fgy69, step i). It is the MCP's own result of
 * verifying the caller's agent header: the agents ROW id and the org that row
 * was verified in. It is the ONLY carrier of an agent proof on a public door
 * (`verifiedActorValidator`); the raw credential never travels as an argument.
 */
export const verifiedActorValidator = v.object({
	agentId: v.id("agents"),
	orgSlug: v.string(),
});

export type VerifiedActor = { agentId: Id<"agents">; orgSlug: string };

/**
 * What `requireAgentCredentialMatch` needs to decide whether a `verifiedActor`
 * may be believed. `scope` is the caller's resolved scope: the argument is a
 * claim made BY the transport, so it is only as good as the transport's own
 * authentication. `declaredOrgSlug` is an org the call itself names (a
 * `sendMessage` `tenantId`), consulted ONLY on the verifiedActor path, because
 * the service account's scope carries no org of its own.
 */
export interface VerifiedActorProof {
	scope: {
		isMaster: boolean;
		masterSource?: MasterSource;
		serviceTransport?: true;
		orgClerkId?: string;
		orgSlug?: string | null;
	};
	verifiedActor: VerifiedActor | undefined;
	declaredOrgSlug?: string;
}

/**
 * The verifiedActor branch of requireAgentCredentialMatch (one helper, one
 * entry point — this is only its body, never called elsewhere).
 *
 *   a) trusted from the SERVICE ACCOUNT ONLY (`masterSource "service-account"`).
 *      NOT `isMcpBoundMaster`: that admits "internal" (the no-identity opt-in)
 *      and R3 ruled it out; "operator-admin" is a human, also out. Anyone else
 *      is refused RBAC_DENIED `verified-actor-not-trusted`, never ignored.
 *   b) the row is loaded BY ID: it must exist (VERIFIED_ACTOR_UNKNOWN), be
 *      active (VERIFIED_ACTOR_INACTIVE) and sit in the org the proof claims
 *      (ORG_MISMATCH); that org must be the call's target org when the call
 *      names one (ORG_MISMATCH); and the asserted name must resolve, in that
 *      org, to THAT SAME row (AGENT_IDENTITY_MISMATCH). Identity is the row id,
 *      never the name string, so a rename after verification keeps the proof
 *      valid for the new label and invalid for the old.
 */
async function requireVerifiedActorMatch(
	ctx: QueryCtx | MutationCtx,
	assertedName: string | undefined,
	targetOrgSlug: string | null,
	verified: VerifiedActorProof,
): Promise<string | undefined> {
	const actor = verified.verifiedActor;
	if (actor === undefined) return undefined;

	if (!isServiceTransport(verified.scope)) {
		throw new ConvexError(
			`RBAC_DENIED: verifiedActor is a transport-verified claim and is accepted only from the fleet service account — ${JSON.stringify(
				{
					reason: "verified-actor-not-trusted",
					masterSource: verified.scope.masterSource ?? null,
				},
			)}`,
		);
	}

	const row = await ctx.db.get(actor.agentId);
	if (!row) {
		throw new ConvexError(
			`VERIFIED_ACTOR_UNKNOWN: verifiedActor names agent ${actor.agentId} and no such agent exists — ${JSON.stringify({ agentId: actor.agentId, orgSlug: actor.orgSlug })}`,
		);
	}
	if (!row.isActive) {
		throw new ConvexError(
			`VERIFIED_ACTOR_INACTIVE: verifiedActor names agent "${row.name}" (${row._id}) which is deactivated — ${JSON.stringify({ agentId: row._id, orgSlug: row.orgSlug })}`,
		);
	}
	if (row.orgSlug !== actor.orgSlug) {
		throw new ConvexError(
			`ORG_MISMATCH: verifiedActor claims org "${actor.orgSlug}" but agent ${row._id} belongs to org "${row.orgSlug}" — ${JSON.stringify({ agentId: row._id, claimedOrgSlug: actor.orgSlug, rowOrgSlug: row.orgSlug })}`,
		);
	}
	// Under an acting org the agent must be that org's, by permanent ID.
	if (
		!actingOrgAdmits(
			{
				...(verified.scope.serviceTransport === true
					? { serviceTransport: true as const }
					: {}),
				...(verified.scope.orgClerkId !== undefined
					? { orgClerkId: verified.scope.orgClerkId }
					: {}),
			},
			row.clerkOrgId,
		)
	) {
		throw new ConvexError(
			`ORG_MISMATCH: verifiedActor names an agent of another organisation than the one this call acts for — ${JSON.stringify({ agentId: row._id, reason: "claim-outside-acting-org" })}`,
		);
	}
	const callOrg = targetOrgSlug ?? verified.declaredOrgSlug ?? null;
	if (callOrg !== null && callOrg !== actor.orgSlug) {
		throw new ConvexError(
			`ORG_MISMATCH: verifiedActor was verified in org "${actor.orgSlug}" but this call targets org "${callOrg}" — ${JSON.stringify({ agentId: row._id, verifiedOrgSlug: actor.orgSlug, targetOrgSlug: callOrg })}`,
		);
	}

	if (assertedName === undefined) return undefined;
	// The row is already in hand BY ID: the asserted label is compared with that
	// row's own label, no name lookup takes part.
	if (normalizeOrchestratorId(assertedName) !== normalizeOrchestratorId(row.name)) {
		throw new ConvexError(
			`AGENT_IDENTITY_MISMATCH: verifiedActor is agent "${row.name}" but the call asserts name "${assertedName}" — a verified actor may only act under its own identity — ${JSON.stringify({ verifiedAgentId: row._id, verifiedAgentName: row.name, assertedName })}`,
		);
	}
	return row.name;
}

/**
 * requireAgentCredentialMatch — [P-T5] THE LOCK. The ACTING AGENT is derived
 * from the per-agent credential the MCP resolved from its request header
 * (`agentCredentials:resolveAgentCredential`) and forwarded as the
 * transport-verified `verifiedActor`; it is never read from a caller-declared
 * name alone, and no credential travels as an argument of a public function
 * (task k17a9w20vqxe1qtn5e42nkpyh18fdz5a).
 *
 *   - `verifiedActor` present: believed from the fleet service account only,
 *     then judged by `requireVerifiedActorMatch` (row by ID, active, org, label).
 *   - `verifiedActor` absent and a name asserted: [Pi ruling
 *     k1746tn3jy22k0jphbx48vzmvd8d0y50] CONDITIONAL-PROOF — "CLOSE it for
 *     agents, TRACE it for the rest". `assertedName` is looked up against the
 *     `agents` table (`by_org_name`, scoped to `targetOrgSlug`, the SAME org
 *     the surrounding scope already derived, reused, never re-derived).
 *       - If it RESOLVES (a registered agent row exists under that name in that
 *         org), a proof is REQUIRED: omitting it is refused with
 *         `AGENT_CREDENTIAL_REQUIRED`. The absence of a proof is a refusal,
 *         never a grant.
 *       - If it does NOT resolve (a legacy orchestrator / non-agent sender),
 *         the pre-P-T5 no-op path is unchanged, until the migration task
 *         k17573xwj0g0kf1fsfntrn3h2d8d30y8 registers every sender as an agent.
 *       - `targetOrgSlug === null` (the true internal/master caller, no org to
 *         look up against) keeps the no-op path unconditionally.
 *
 * `assertedName === undefined` is a no-op unconditionally: there is no
 * declared name to compare, and none to look up in `agents` either.
 *
 * RETURNS the LABEL of the verified row (the resolved agent's own `name`) when
 * the call is proven BY ID (a verifiedActor) and a name was asserted;
 * `undefined` for every unproven call. The asserted name is only COMPARED with
 * that row's label; a door that decides on, or writes, the caller's name
 * afterwards uses the returned label, never the asserted string. A mismatch
 * refuses (`AGENT_IDENTITY_MISMATCH`), it never overwrites silently.
 *
 * ORG BIND [Pi ruling k1746tn3jy22k0jphbx48vzmvd8d0y50]: `targetOrgSlug` is the
 * org the CALL is acting in, the `orgSlug` the surrounding scope
 * (`withOrgScope`) already derived; callers MUST reuse that value. A verified
 * actor of a different org is refused `ORG_MISMATCH`, defence in depth on top
 * of the org scoping. `targetOrgSlug === null` has no target org to bind.
 */
export async function requireAgentCredentialMatch(
	ctx: QueryCtx | MutationCtx,
	assertedName: string | undefined,
	targetOrgSlug: string | null,
	verified: VerifiedActorProof,
): Promise<string | undefined> {
	if (verified.verifiedActor !== undefined) {
		return await requireVerifiedActorMatch(
			ctx,
			assertedName,
			targetOrgSlug,
			verified,
		);
	}
	if (assertedName === undefined) return undefined;

	// CONDITIONAL-PROOF (Pi ruling k1746tn3jy22): a declared sender that
	// RESOLVES to an existing `agents` row for the target org must present a
	// transport-verified proof (`verifiedActor`); a sender that does not resolve
	// keeps the legacy no-op. No credential travels as an argument: the
	// per-agent credential is resolved by the MCP from its header, and only the
	// verified result reaches this door.
	if (targetOrgSlug === null) return undefined;
	const declaredAgent = await resolveAgentRef(ctx, {
		label: assertedName,
		orgSlug: targetOrgSlug,
		door: "auth:requireAgentCredentialMatch",
		arg: "assertedName",
		measure: false,
	});
	if (declaredAgent) {
		throw new ConvexError(
			`AGENT_CREDENTIAL_REQUIRED: sender "${assertedName}" resolves to a registered agent in org "${targetOrgSlug}" — this surface requires a transport-verified agent proof (verifiedActor, from the agent credential header) once the sender is a known agent identity, no fallback — ${JSON.stringify({ assertedName, targetOrgSlug })}`,
		);
	}
	return undefined;
}

/**
 * Which identity-bearing field is being checked. "sender" (messages `from`),
 * "actor" (createdBy/author of a write), "assignee" (assignedTo/pilot: the
 * target of an assignment must also be on the caller's own roster, so a member
 * cannot assign work into another organisation). The kind names the refusal's
 * `reason` (`<kind>-not-on-roster`) and is the only thing that varies.
 */
export type RosterNameKind = "sender" | "actor" | "assignee" | "participant";

/**
 * The ONE roster-membership predicate behind requireOrchestratorOnRoster (and
 * any read that must answer without throwing): normalised on both sides, and
 * "*" names nobody.
 */
export function isOrchestratorOnOrgRoster(
	scope: Pick<OrgScope, "allowedOrchestrators">,
	name: string,
): boolean {
	const claimed = normalizeOrchestratorId(name);
	return scope.allowedOrchestrators.some(
		(entry) =>
			claimed !== "" && entry !== "*" && normalizeOrchestratorId(entry) === claimed,
	);
}

/**
 * requireOrchestratorOnRoster — the sender (and, via `kind`, the acting or
 * assigned identity) of a write is DERIVED from the verified
 * caller, never taken from the `from` argument. Previously `requireSenderOnRoster`;
 * generalised for the intra-org acting-identity sites so there is ONE helper.
 *
 * The original sender case:
 *
 * Measured on production (task k17fdch7gfak29nyvna9r3qe098fed1d): an ordinary
 * member of org B sent a message with from="eta" (and "pi"). The agent
 * credential lock is optional and a no-op when omitted, so nothing bound the
 * typed name to the caller.
 *
 * For a caller resolved into an organisation (`scope.orgSlug !== null`), the
 * claimed sender must be an orchestrator on that org's OWN roster
 * (`scope.allowedOrchestrators`), compared after `normalizeOrchestratorId` on
 * both sides. Deliberately NOT the MCP's `isInAllowList` (mcp-server/src/normalizeOrchestratorId.ts): its "*" short-circuit would
 * admit any name, and a "*" roster names nobody — it is an org's own
 * openness to READ, never licence to speak as a foreign orchestrator. The
 * true internal master (service account, `orgSlug === null`) and unresolved
 * callers are not decided here: the master is bound at the MCP layer, the
 * unresolved caller is refused by the tenant derivation in the delivery core.
 *
 * Refusal: `RBAC_DENIED`, `reason: "<kind>-not-on-roster"`, naming the door.
 */
export function requireOrchestratorOnRoster(
	scope: OrgScope,
	claimedName: string,
	registration: string,
	kind: RosterNameKind = "sender",
): void {
	if (hasFleetRead(scope) || scope.orgSlug === null) return;
	if (!isOrchestratorOnOrgRoster(scope, claimedName)) {
		throw new ConvexError(
			`RBAC_DENIED: ${kind} "${claimedName}" is not an orchestrator of org "${scope.orgSlug}" — ${JSON.stringify({ reason: `${kind}-not-on-roster`, door: registration, from: claimedName, orgSlug: scope.orgSlug })}`,
		);
	}
}

/**
 * requireSenderInstanceOfSender — the instance label of a write is bound to
 * the verified sender, never a free label.
 *
 * Companion of `requireSenderOnRoster` (Eta's finding on #1400): with `from`
 * bound, `fromInstanceId` was still free text, so a member of org B sending as
 * its own orchestrator could label the message "eta-vps".
 *
 * WHAT THE DATA SUPPORTS. The `profiles` registry (instanceId -> orchestratorId)
 * is fleet-global and written only by the fleet master (`requireFleetMaster` in
 * profiles.upsertProfile/updateDynamic): it has no organisation column, so an
 * org member's instance can never be "registered in the caller's org", and a
 * profile lookup would admit another tenant's registered instance. The only
 * org-bindable convention is the naming one: an instance id is the role
 * (`pi`) or `<role>-<suffix>` (`pi-vps`, `tau-vps-1`, `tau-client-acme`). So
 * the check is `<from>` exactly, or `<from>-` followed by something, compared
 * after `normalizeOrchestratorId` — a segment boundary, so sender "pi" does
 * not own "pigeon-vps". An omitted instance id is not decided here.
 *
 * SIBLING OWNERSHIP. Roster entries may themselves be hyphenated ("pi" and
 * "pi-x" on one roster): "pi-x-vps" is "pi" + suffix AND "pi-x" + suffix. The
 * instance therefore belongs to the LONGEST roster entry e (normalised, "*"
 * excluded) with `instance === e` or `instance.startsWith(e + "-")`; that
 * owner must equal the sender. Only when no roster entry owns the instance
 * does the plain `<sender>` / `<sender>-<suffix>` rule decide.
 *
 * SHAPE. After normalisation the instance is split on "-": every segment must
 * be non-empty and contain a letter or digit, and no whitespace, control or
 * format character (zero-width space, ...) may remain inside. This refuses
 * "bob-", "pi--x", and "bob-\u200b" (a zero-width "suffix" that is visually
 * empty).
 *
 * STORED FORM. Returns the NORMALISED instance (NFC, lowercase, trim) and the
 * caller stores THAT, never the raw string, so what was checked is what is
 * persisted. Readers do not key on `fromInstanceId` (routing keys on
 * `recipientInstanceId`; `fromInstanceId` is only echoed back), so
 * normalising breaks no routing. Rejecting raw != normalised would instead
 * refuse harmless case/whitespace variants that were accepted before.
 *
 * KNOWN LIMIT (declared): an OAuth access-token MCP caller reaches Convex as
 * the service account (master, `orgSlug === null`), so this check is skipped
 * for it here; the same rule is applied at the MCP layer
 * (`checkInstanceOfSender`, mcp-server/src/auth.ts), where `from` is also
 * validated (defineTool's acting-name gates, mcp-server/src/registerTool.ts).
 *
 * Master (`orgSlug === null`) is unchanged (returns the instance as given).
 * Refusal: `RBAC_DENIED`, `reason: "instance-not-of-sender"`, naming the door.
 */
export function requireSenderInstanceOfSender(
	scope: OrgScope,
	claimedSender: string,
	claimedInstanceId: string | undefined,
	registration: string,
): string | undefined {
	if (claimedInstanceId === undefined) return undefined;
	if (scope.orgSlug === null) return claimedInstanceId;
	const sender = normalizeOrchestratorId(claimedSender);
	const instance = normalizeOrchestratorId(claimedInstanceId);
	const wellFormed =
		!/[\p{Z}\p{C}]/u.test(instance) &&
		instance
			.split("-")
			.every((segment) => /[\p{L}\p{N}]/u.test(segment));
	let owner: string | undefined;
	for (const entry of scope.allowedOrchestrators) {
		if (entry === "*") continue;
		const e = normalizeOrchestratorId(entry);
		if (instance === e || instance.startsWith(`${e}-`)) {
			if (owner === undefined || e.length > owner.length) owner = e;
		}
	}
	const own =
		wellFormed &&
		(owner !== undefined
			? owner === sender
			: instance === sender || instance.startsWith(`${sender}-`));
	if (!own) {
		throw new ConvexError(
			`RBAC_DENIED: instance "${claimedInstanceId}" is not an instance of sender "${claimedSender}" — ${JSON.stringify({ reason: "instance-not-of-sender", door: registration, from: claimedSender, fromInstanceId: claimedInstanceId, orgSlug: scope.orgSlug })}`,
		);
	}
	return instance;
}

/**
 * Asserts that `scope` has `requiredScope` in its scopes array.
 * Master scope always passes (isMaster bypasses all scope checks).
 * Throws "Forbidden: missing scope '...'" if the check fails.
 */
export function requireScope(scope: OrgScope, requiredScope: string): void {
	if (hasFleetRead(scope)) return;
	if (!scope.scopes.includes(requiredScope)) {
		throw new ConvexError(
			`RBAC_DENIED: Missing scope "${requiredScope}" for org "${scope.orgSlug}" — ${JSON.stringify({ requiredScope, orgSlug: scope.orgSlug })}`,
		);
	}
}

/**
 * requireResolvedCaller — the ONE way a published READ refuses a caller it
 * could not resolve, in a shape the caller can tell apart from an absence.
 *
 * THE DEFECT IT CLOSES. PR #1349 closed fifteen public reads that served rows
 * to a caller with no credential. They now serve nothing — but they serve that
 * nothing as `{"status":"success","value":[]}`. "You may not" and "there is
 * nothing" come out as IDENTICAL BYTES. That is the same failure that froze
 * every fleet deployment on Day 158: the prod-deploy guard READ an empty
 * success and could not tell a refusal from an absence. `issues:getStats` was
 * the worst of them — it answered a refused reader with
 * `{open:0,...,total:0}`, a FABRICATED MEASUREMENT rather than an absent one.
 *
 * THE MECHANISM IS NOT NEW. This raises the same `ConvexError` carrying the
 * same `RBAC_DENIED:` prefix that `requireScope` above already raises, and
 * that `missions:list` already returns to an unscoped caller in production
 * (`errorData` carries the code while `errorMessage` stays the opaque
 * "[Request ID: …] Server Error"). One helper, one code, no per-function
 * variant.
 *
 * WHY THE ANONYMOUS POLE MAY RAISE WITHOUT VIOLATING R-50. R-50 says a
 * reactively-subscribed read cannot refuse by throwing, because the throw
 * surfaces as a crashed render. That is TRUE — and it is about a caller whose
 * SHELL IS MOUNTED. An anonymous caller has no mounted shell: the only
 * subscribing consumer of this backend is the vantage-peers-dashboard Next.js
 * app, whose every route is behind `clerkMiddleware` (its `middleware.ts`), so
 * no `useQuery` subscription is ever established without a Clerk session. An
 * anonymous request is a direct API probe. `missions:list` — reactively
 * subscribed at `components/missions/mission-board.tsx:25` — has raised
 * `RBAC_DENIED` at that pole in production all along, and no render has
 * crashed. See `.claude/rules/refusal-is-distinguishable-from-absence.md`.
 *
 * @param scope        the scope just resolved by `withOrgScope`
 * @param registration `"module:function"`, echoed into the error payload so a
 *                     reader can tell WHICH door refused it
 * @param opts.alsoRefusePreOrg
 *   Pass `true` ONLY for a registration with NO reactive subscriber, verified
 *   by enumerating `useQuery`/`usePaginatedQuery` call sites in the dashboard
 *   repo. Such a read may also raise for the signed-in-but-not-yet-onboarded
 *   caller (`scope.refused`), because there is no render for the throw to
 *   crash. Leave it unset for a subscribed read: that caller keeps the R-50
 *   typed-empty result, unchanged. A site passing `true` MUST carry an
 *   `isolation-contract:` marker naming its consumers, the same declared
 *   divergence `convex/orgRoster.ts` already uses.
 */
export function requireResolvedCaller(
	// Only the four resolution fields are read, so an ACTION can pass the
	// projection `resolveOrgScopeForAction` returns (it has no full OrgScope).
	scope: Pick<
		OrgScope,
		| "isMaster"
		| "fleetWide"
		| "orgSlug"
		| "anonymous"
		| "refused"
		| "masterSource"
	>,
	registration: string,
	opts?: {
		alsoRefusePreOrg?: boolean;
		masterOnly?: boolean;
		mcpBoundOnly?: boolean;
	},
): void {
	// Master / service-account / active-org callers are resolved — never their
	// business. This helper judges ONLY "could the caller be resolved at all".
	// `mcpBoundOnly`: a door that is service-account-only by purpose (a
	// credential oracle). The operator human is master for READS but is not the
	// MCP layer (`isMcpBoundMaster`), so it is refused here like any member.
	if (scope.isMaster && (!opts?.mcpBoundOnly || isMcpBoundMaster(scope))) return;

	if (opts?.mcpBoundOnly) {
		throw new ConvexError(
			`RBAC_DENIED: "${registration}" admits the MCP-bound fleet service account only — ${JSON.stringify(
				{
					registration,
					orgSlug: scope.orgSlug,
					reason: scope.anonymous ? "no-credential" : "not-mcp-bound-master",
				},
			)}`,
		);
	}

	if (scope.anonymous) {
		throw new ConvexError(
			`RBAC_DENIED: no credential presented to "${registration}" — this read refuses an unidentified caller, and refuses it by RAISING: an empty success would be indistinguishable from an absence — ${JSON.stringify(
				{ registration, orgSlug: null, reason: "no-credential" },
			)}`,
		);
	}

	if (opts?.alsoRefusePreOrg && scope.refused) {
		throw new ConvexError(
			`RBAC_DENIED: caller has no verified organisation for "${registration}" — ${JSON.stringify(
				{ registration, orgSlug: null, reason: "no-verified-organisation" },
			)}`,
		);
	}

	// A MEASUREMENT read (a count, a sum) that admits the fleet master only.
	// An ORDINARY member of an ACTIVE organisation is resolved — they are
	// somebody — and is still not the fleet master, so there is nothing to serve
	// them. Answering with a zeroed aggregate would hand that member a FALSE
	// NUMBER ("there are no open issues") that gets quoted into a report; a
	// silence is noticed, a fabricated zero is not. Same `RBAC_DENIED` code, same
	// helper, no per-function variant. Pass `masterOnly` ONLY on a read that has
	// no reactive subscriber (a throw needs no render to crash) and that returns a
	// figure rather than a list — a list read serves the typed envelope instead.
	if (opts?.masterOnly) {
		throw new ConvexError(
			`RBAC_DENIED: "${registration}" is a fleet-master measurement — an organisation member is refused, and refused by RAISING: a zeroed aggregate would be a fabricated figure, not an absent one — ${JSON.stringify(
				{ registration, orgSlug: scope.orgSlug, reason: "not-fleet-master" },
			)}`,
		);
	}
}


/**
 * isNamespaceAllowedForScope -- THE namespace-ownership predicate (one
 * implementation; `memories.ts` re-exports it, the OKF gate delegates to it).
 * It IS `isTeamNamespaceAllowed` (convex/lib/teamNamespace.ts), the single rule
 * every door that files or reads a team namespace calls: master any namespace;
 * a member `team/<clerkOrgId>` and the sub-namespaces under it (decided by the
 * package's `sameOrg` on the ID the namespace names), plus the legacy
 * `team/<current slug>` alias of that same organisation while the stored
 * namespaces are not yet re-keyed. A member whose organisation has no
 * permanent ID owns nothing; no resolved org: nothing.
 */
export function isNamespaceAllowedForScope(
	scope: Pick<
		OrgScope,
		"isMaster" | "fleetWide" | "masterSource" | "orgSlug" | "orgClerkId"
	>,
	namespace: string,
): boolean {
	return isTeamNamespaceAllowed(scope, namespace);
}


/**
 * tenantNamespaceBounds -- the SAME ownership rule as
 * `isNamespaceAllowedForScope`, said as index bounds so a read can apply it
 * INSIDE the query instead of filtering rows after an unscoped read.
 *
 * `exact` is the org's own namespace (`team/<orgSlug>`); `[from, to)` is the
 * half-open range of every sub-namespace under it. The bounds sit on a SEGMENT
 * boundary: `from` ends in "/" and `to` is the prefix followed by "0" (the
 * character right after "/"), so `team/org-ab` and `team/org-a-b` fall outside
 * the range for org-a, exactly as the predicate refuses them.
 *
 * Takes the resolved org slug of an ORG MEMBER; a caller with no resolved org
 * (null) owns no tenant namespace and gets null. The fleet master reads the
 * whole table and never asks for bounds.
 */
export function tenantNamespaceBounds(
	orgSlug: string | null,
): { exact: string; from: string; to: string } | null {
	if (orgSlug === null) return null;
	const ownPrefix = `team/${orgSlug}`;
	return { exact: ownPrefix, from: `${ownPrefix}/`, to: `${ownPrefix}0` };
}

/**
 * requireTenantNamespace -- the OKF export/import namespace gate for a
 * RESOLVED scope (an ACTIVE `client_org_mapping` row, never the raw org
 * claim). A thin wrapper: when the shared `isNamespaceAllowedForScope`
 * admits the namespace it returns; otherwise it refuses through
 * `requireResolvedCaller(..., { masterOnly: true })` -- same `RBAC_DENIED`
 * code, payload naming `door`, no second mechanism and no second copy of the
 * namespace rule. That call RAISES for every non-master scope, so reaching its
 * end means "refused".
 */
export function requireTenantNamespace(
	scope: Pick<
		OrgScope,
		"isMaster" | "fleetWide" | "masterSource" | "orgSlug" | "orgClerkId" | "anonymous" | "refused"
	>,
	namespace: string,
	door: string,
): void {
	if (isNamespaceAllowedForScope(scope, namespace)) return;
	requireResolvedCaller(scope, door, { masterOnly: true });
}


/**
 * refuseUnresolvedCredential — the SAME refusal, said at the one door whose
 * caller is identified by a SECRET rather than by an `OrgScope`
 * (`agentCredentials:resolveAgentCredential`).
 *
 * Not a second mechanism: it raises the same `ConvexError` with the same
 * `RBAC_DENIED:` prefix and the same `{ registration, orgSlug, reason }`
 * payload as `requireResolvedCaller` above, so a reader branches on content
 * exactly as it does for every other refused read. It exists beside it only
 * because `requireResolvedCaller` judges a resolved `OrgScope`, and the
 * credential door has none: the presented secret IS the credential, and
 * demanding a Clerk/bearer scope on top would defeat an agent authenticating
 * as itself.
 *
 * Two reasons, textually distinct, so "nothing was presented" and "something
 * was presented and it is wrong" are never the same bytes:
 *   - `no-credential`             the secret is empty / whitespace
 *   - `credential-not-recognised` the secret matches no ACTIVE credential of
 *                                 an ACTIVE agent (unknown, rotated-out, or
 *                                 its agent deactivated)
 */
export function refuseUnresolvedCredential(
	registration: string,
	reason:
		| "no-credential"
		| "credential-not-recognised"
		| "owner-missing"
		| "org-id-missing"
		| IdentityRefusal["reason"],
): never {
	const detail =
		reason === "no-credential"
			? `no agent credential presented to "${registration}" — an empty secret is not a credential`
			: reason === "credential-not-recognised"
				? `the presented agent credential does not resolve to an active agent for "${registration}" — refused, not "nothing found"`
				: reason === "owner-missing"
					? `the agent behind the presented credential has no human owner for "${registration}" — an owner is required for an agent credential to resolve`
					: reason === "org-id-missing"
						? `the agent behind the presented credential carries no permanent organisation id for "${registration}" — refused`
						: `the presented agent credential is not bound to a live member owner for "${registration}" (${reason}) — refused`;
	throw new ConvexError(
		`RBAC_DENIED: ${detail} — ${JSON.stringify({ registration, orgSlug: null, reason })}`,
	);
}


/**
 * refuseStorageOwnership — the SAME refusal, said at the doors that gate a
 * `_storage` handle by its ownership binding (kbUploads): validate, import,
 * claim, and the TOFU bind.
 *
 * Not a second mechanism: the same `ConvexError`, the same `RBAC_DENIED:`
 * prefix and the same `{ registration, orgSlug, reason }` payload as
 * `refuseUnresolvedCredential` above. It exists because these doors judge a
 * BLOB's binding, not an `OrgScope`. A plain `Error` here put the code only in
 * the message, which Convex prod redacts to "[Request ID] Server Error", so a
 * refused caller could not tell a refusal from a crash. The legacy
 * `AUTH_STORAGE_*` token stays inside the message for existing matchers.
 *
 *   - `storage-unbound`   no binding exists for the storageId
 *   - `storage-not-owned` the binding names another organisation
 */
export function refuseStorageOwnership(
	registration: string,
	reason: "storage-unbound" | "storage-not-owned",
	orgSlug: string | null,
): never {
	const detail =
		reason === "storage-unbound"
			? "AUTH_STORAGE_UNBOUND: storageId is not bound to any organisation; ownership is bound on upload/store/export, never by validate or import."
			: "AUTH_STORAGE_NOT_OWNED: storageId does not belong to this org.";
	throw new ConvexError(
		`RBAC_DENIED: ${detail} — ${JSON.stringify({ registration, orgSlug, reason })}`,
	);
}


// ─────────────────────────────────────────────────────────────────────────────
// resolveOrgScopeForAction — the ONE way a Convex ACTION resolves its caller's
// organisation scope.
//
// WHY THIS EXISTS. `withOrgScope` above needs a QueryCtx/MutationCtx because it
// joins `client_org_mapping` through `ctx.db`. An ACTION has no `ctx.db`, so a
// public action cannot call it directly — which is exactly how the public
// actions in convex/kb.ts and convex/search.ts came to derive "who am I" from a
// CALLER-SUPPLIED argument (`args.orgId`, `args.namespace`) instead of from the
// verified principal. `.claude/rules/authority-attached-to-anonymous-object.md`:
// the principal's own claims are the ONLY permitted key into a mapping table,
// and a client-supplied argument is not a claim.
//
// The bridge is an internalQuery: Convex propagates the caller's auth identity
// across `ctx.runQuery`, so `ctx.auth.getUserIdentity()` inside this query sees
// the SAME principal the action was invoked with. The scope stays derived from
// the verified identity, one hop away.
//
// `internalQuery` is load-bearing, not incidental: this function is registered
// ONLY under the `internal` tree (see convex/_generated/api.d.ts), so it is
// structurally unreachable from the public `api.*` surface and cannot itself
// become a new way to probe the mapping table from the open internet.
//
// It reimplements NO authority logic — it is a transport adapter over
// withOrgScope, which remains the single identity layer. `refuseWithoutThrow`
// is used so the "signed in, no organisation yet" branch comes back as a typed
// refusal instead of a throw, letting each ACTION choose its own refusal shape
// (typed empty for a read, throw for a write) — the same division the queries
// in convex/memories.ts already make.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The action-visible projection of an OrgScope. Only the three fields an action
 * needs to make a namespace decision are returned — deliberately NOT
 * `allowedOrchestrators`/`scopes`, so this bridge can never become a way to
 * WIDEN a grant: it reports who the caller is, it does not hand out rights.
 */
export const actionOrgScopeValidator = v.object({
	/** True ONLY for withOrgScope's named master grants. */
	isMaster: v.boolean(),
	/** The explicit fleet flag; with `isMaster` and `masterSource` it fixes the scope's standing. */
	fleetWide: v.boolean(),
	/** The verified org slug, or null when there is no verified organisation. */
	orgSlug: v.union(v.string(), v.null()),
	/**
	 * The organisation's permanent Clerk org ID, when the resolved mapping row
	 * carries one. Namespaces (`team/<clerkOrgId>`) are keyed by it; the slug is
	 * display text. Absent for master, for a refused caller, and while the
	 * mapping's ID is not filled in.
	 */
	orgClerkId: v.optional(v.string()),
	/**
	 * True when the caller has NO verified organisation — anonymous (no
	 * credential at all) or signed in without an org. The action MUST refuse when
	 * this is true: typed-empty for a read, throw for a write.
	 */
	refused: v.boolean(),
	/**
	 * True ONLY when the caller presented NO CREDENTIAL AT ALL (mirrors
	 * `OrgScope.anonymous`). It lets an action tell an anonymous caller from a
	 * signed-in-no-org one and refuse through `requireResolvedCaller`, the same
	 * helper every query uses, instead of open-coding a second refusal. It
	 * reports who the caller is; like the rest of this projection it hands out
	 * no right.
	 */
	anonymous: v.boolean(),
	/**
	 * WHICH grant made `isMaster` true (absent when not master). An action reads
	 * it to tell the MCP-bound masters from anything else; the operator human is
	 * never master here (resolved as a member of the operator org), so the value
	 * is only ever "service-account" or "internal".
	 */
	masterSource: v.optional(
		v.union(
			v.literal("service-account"),
			v.literal("internal"),
			v.literal("operator-admin"),
		),
	),
});

/** The resolved shape actions receive from `resolveOrgScopeForAction`. */
export interface ActionOrgScope {
	isMaster: boolean;
	fleetWide: boolean;
	orgSlug: string | null;
	orgClerkId?: string;
	refused: boolean;
	anonymous: boolean;
	masterSource?: MasterSource;
}

/**
 * Project a resolved {@link OrgScope} into the shape an action receives. Shared by
 * `resolveOrgScopeForAction` and the KB bridge that resolves under a transport
 * `verifiedOrg` (convex/kbMutations.ts), so both report a caller the same way.
 */
export function projectActionOrgScope(scope: OrgScope): ActionOrgScope {
	// Master: the fleet's own callers (the by-id service-account carve-out /
	// explicit internal opt-in inside withOrgScope). Unrestricted, unchanged.
	if (hasFleetRead(scope)) {
		return {
			isMaster: true,
			fleetWide: true,
			orgSlug: null,
			refused: false,
			anonymous: false,
			masterSource: scope.masterSource,
		};
	}

	// No verified organisation -> REFUSED. Never master. withOrgScope returns
	// this same empty shape for both the anonymous branch and the
	// signed-in-no-org branch, so one check covers both.
	if (scope.orgSlug === null) {
		return {
			isMaster: false,
			fleetWide: false,
			orgSlug: null,
			refused: true,
			anonymous: scope.anonymous === true,
		};
	}

	return {
		isMaster: false,
		fleetWide: false,
		orgSlug: scope.orgSlug,
		...(scope.orgClerkId !== undefined
			? { orgClerkId: scope.orgClerkId }
			: {}),
		refused: false,
		anonymous: false,
	};
}

export const resolveOrgScopeForAction = internalQuery({
	// `actingOrg`: the acting org the calling ACTION carries (its ctx is not this
	// query's ctx, so it is handed in; `actionScopeArgs`). Honoured on the
	// service-account branch only, exactly like `__actingOrg` on a public door.
	args: { actingOrg: v.optional(v.string()) },
	returns: actionOrgScopeValidator,
	handler: async (ctx, args): Promise<ActionOrgScope> => {
		// operatorAsMember: this bridge is a QUERY ctx, but the action it serves
		// may write. The operator human is master for READS only, so here it
		// resolves as a member of the operator org (its orgSlug), like in a mutation.
		const scope = await withOrgScope(ctx, {
			refuseWithoutThrow: true,
			operatorAsMember: true,
			...(args.actingOrg !== undefined
				? { actingOrgClerkId: args.actingOrg }
				: {}),
		});

		return projectActionOrgScope(scope);
	},
});
