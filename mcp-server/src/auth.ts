/**
 * Bearer token authentication middleware for VantagePeers HTTP MCP server.
 *
 * Code paths, in order:
 *   1. Master-token shortcut — BEARER_SECRET_MASTER matches raw token.
 *      Used by Pi admin + Claude.ai connector during the MVP transition and
 *      by the new /admin/* endpoints. Routes to the internal deployment with
 *      scopeProfile="master" (full access, no scope enforcement).
 *   2. OAuth scoped token — token hashed (SHA-256 hex), looked up in
 *      oauth_access_tokens. If found and valid (non-revoked, non-expired),
 *      the resolved OAuth context is attached to c.set("oauthContext"). The
 *      middleware also sets the tenant to the internal deployment because
 *      OAuth tokens always target the VantagePeers core deployment.
 *   2.5. Clerk JWT — verified against Clerk's JWKS, then resolved against
 *      client_org_mapping (see the (2.5) branch below for the full doctrine).
 *
 * The two legacy fall-through branches that used to sit after (2.5): a DCR-token path (oauthTokens/
 * oauthClients tables, owned by the now-deleted convex/oauthDcr.ts) and a
 * legacy-bearer path (mcpTenants table, owned by the now-deleted
 * convex/mcpTenants.ts). Both tables were empty on every deployment
 * inspected before removal. A bearer token that matches none of the
 * branches above is now refused outright (401) rather than falling through
 * to either removed path.
 *
 * 401 is returned with a WWW-Authenticate header per RFC 6750 §3 so Claude.ai's
 * OAuth connector can bootstrap discovery.
 */

import {
	type ActingCaller,
	type ActingClaimMode,
	type ActingClaimResult,
	PERSON_ACTOR_PREFIX as CI_PERSON_ACTOR_PREFIX,
	decideActingClaim,
	type OAuthCtx as PackageOAuthCtx,
	isMasterScope as packageIsMasterScope,
	sha256Hex as packageSha256Hex,
	personActorName,
	validateMasterBearer,
	validatePresentedBearer,
} from "@vantageos/cloud-identity";
import type { ConvexHttpClient } from "convex/browser";
import type { Context, MiddlewareHandler, Next } from "hono";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { createServiceAccountConvexClient } from "./authenticatedConvexClient.js";
import { lookupOrgMappingByOrgId, type OrgMappingById } from "./authorize.js";
import { normalizeOrchestratorId } from "./normalizeOrchestratorId.js";
import { setting } from "./settings.js";
import { UPSTREAM_TIMEOUT_MS } from "./upstreamFetch.js";

// ─────────────────────────────────────────────────────────────────────────────
// Context types attached to Hono request
// ─────────────────────────────────────────────────────────────────────────────

export type TenantContext = {
	tenantName: string;
	convexUrl: string;
};

export type OAuthContext = {
	clientId: string;
	userId: string;
	scopes: string[];
	scopeProfile: string;
	fromAllowList: string[];
	namespaceReadPrefixes: string[];
	namespaceWritePrefixes: string[];
	expiresAt: number;
	/** True when this request came in on the master bearer token (admin path). */
	isMaster: boolean;
	/**
	 * True ONLY on auth branch (1): the request presented the HTTP master bearer
	 * (the fleet service account). Distinguishes it from LOCAL_STDIO_TRUST_CTX
	 * (also master scope, but no network bearer and no header to present).
	 * the package's `master-bearer` row is STRICT for this population whatever
	 * VANTAGE_ACTOR_CREDENTIAL_MODE says: a fleet caller that types an acting
	 * name must present the per-agent credential header.
	 */
	viaMasterBearer?: true;
	/**
	 * The raw, already-verified Clerk session JWT presented by the caller —
	 * set ONLY on the Clerk-team path (2.5, tryVerifyClerkJwt succeeded).
	 * server-http.ts forwards this exact token to Convex via
	 * ConvexHttpClient.setAuth() so `ctx.auth.getUserIdentity()` resolves to
	 * THIS caller's own org, never the MCP server's service-account identity.
	 * Every other path (master / OAuth) leaves this undefined
	 * and gets the service-account (master) Convex identity instead — see
	 * server-http.ts's per-request client selection and the P0 fix note
	 * there for why that is fail-closed-safe.
	 */
	clerkJwt?: string;
	/**
	 * SHA-256 hex of the OAuth access token presented on this request —
	 * set ONLY on auth path (2) after oauth:getAccessTokenByHash hits.
	 * The roster query derives the organisation from the token ROW keyed
	 * by this hash. It is a credential locator, not an organisation id.
	 */
	accessTokenHash?: string;
	/**
	 * Organisation slug snapshotted onto the access-token row at mint.
	 * Presence selects the token-derived roster path; absence on a
	 * non-Clerk caller is the #1215 refuse. Never passed as a Convex
	 * query argument.
	 */
	clerkOrgSlug?: string;
	/**
	 * The permanent Clerk org ID of the organisation the token's `clerkOrgSlug`
	 * names, read LIVE from its ACTIVE `client_org_mapping` row by
	 * `oauth:getAccessTokenByHash` (never from the token row, never from an
	 * argument). It is the key every team namespace is filed under
	 * (`team/<orgClerkId>/<docId>`), and the only thing that lets
	 * {@link checkNamespaceRead} admit that org's own team namespace beside the
	 * prefix lists. Absent: the org has no ID yet, is inactive, or the Convex
	 * predates the field; absence grants nothing.
	 */
	orgClerkId?: string;
	/**
	 * True ONLY on the Clerk-team path (2.5) when the caller's own
	 * `client_org_mapping` row carries the explicit `fleetWide` flag (module M1).
	 * It replaces the "*" entry the delegation check used to read out of the
	 * roster: the flag is data on the verified caller's own row, never inferred
	 * from a name in a list. Absent means "not fleet-wide".
	 */
	orgFleetWide?: true;
	/**
	 * Verified Clerk org role the PERSON token was minted with (OAuth person
	 * flow, token-row path only). Read by the writer-role gate in defineTool
	 * (src/registerTool.ts). Absent on a seat token.
	 */
	orgRole?: string;
	/**
	 * "person" when this token acts for a signed-in person (set at mint from
	 * the authorization-code flow); absent on a seat token. A person token's
	 * WRITES pass the writer-role gate; a seat token's do not change.
	 * Also read by {@link actingClaimDecision}: ANY present value withholds
	 * the seat exemption, so a principal kind added later is not exempt by
	 * default.
	 */
	principal?: "person";
	/**
	 * The ACTING AGENT, resolved ONCE at the bearer-auth boundary from the
	 * per-agent credential presented in {@link AGENT_CREDENTIAL_HEADER}, via
	 * `agentCredentials:resolveAgentCredential` (the Convex core in
	 * convex/lib/agentIdentity.ts — the one hashing+lookup, not a second
	 * identity layer). Its `orgSlug` is bound to the verified principal's own
	 * org before this field is ever set, so an actor never names another
	 * tenant.
	 *
	 * Absent means "no agent credential was presented" — an org-only caller.
	 * Absence is NEVER defaulted into a name: every acting-name surface
	 * (`decideActingClaim`, via `actingClaimRefusal`) refuses a non-master caller that claims a name
	 * without one. Only the master bearer / local-stdio trust context may act
	 * on a declared name, and that is that identity's own all-authority, not a
	 * widening.
	 */
	actor?: {
		orgSlug: string;
		agentName: string;
		agentId?: string;
		/**
		 * The permanent Clerk org ID of the actor's organisation, when Convex's
		 * `agentCredentials:resolveAgentCredential` returns it (additive; absent
		 * from a Convex that predates it). Read from that resolution only.
		 */
		orgId?: string;
	};
	/**
	 * The agent a one-agent SEAT token acts as, by `agents` ROW ID, stamped by
	 * Convex at mint and at refresh and re-read live on every request
	 * (`oauth:getAccessTokenByHash`). The MCP forwards IDs
	 * only.
	 *
	 *   - object    : the seat acts as this agent. `agentName` is the agent's
	 *                 CURRENT label (what a typed name is compared to); `orgId` is
	 *                 the org key the agent was resolved in and must equal the
	 *                 token's own `clerkOrgSlug`.
	 *   - null      : Convex resolved no single agent of the profile's own org:
	 *                 an ORG-LEVEL seat that cannot act as an agent.
	 *   - undefined : the provider predates the stamp (older Convex than this
	 *                 server, reader-first deploy). The legacy single-name rule
	 *                 applies until Convex is deployed; see {@link actingClaimDecision}.
	 */
	seatAgent?: { agentId: string; orgId: string; agentName: string } | null;
	/**
	 * `orchestrator/<verified agent ID>`: the seat's own agent namespace, set at the
	 * bearer boundary from the verified seat stamp only ((bearerAuthMiddleware)).
	 * The namespace ceiling admits it besides the mint-time prefix snapshot, which
	 * predates `orchestrator/<agentId>` for older seat tokens. Absent: no verified agent.
	 */
	ownAgentNamespace?: string;
	/**
	 * `project/<the caller's own org slug>`: set together with
	 * {@link OAuthContext.ownAgentNamespace} at the same place, for a caller that has
	 * a verified agent. Absent: no verified agent.
	 */
	ownProjectNamespace?: string;
	/**
	 * The agent a PERSON token designates (see {@link personalActorOf}); already
	 * folded into {@link OAuthContext.actor} at the bearer boundary. Kept for
	 * diagnosis only: no decision reads it.
	 */
	personalAgent?: {
		agentId: string;
		orgId: string;
		agentName: string;
		/** Live: that agent's ID is on the org's roster by ID (Convex). Absent: unknown. */
		onRoster?: boolean;
	} | null;
};

declare module "hono" {
	interface ContextVariableMap {
		tenant: TenantContext;
		oauthContext: OAuthContext;
	}
}

/**
 * Local-machine-trust context for the stdio transport (server.ts).
 *
 * The stdio server runs on the OPERATOR'S OWN machine (Self-host / local Claude
 * Code via `npx vantage-peers-mcp`) against a CONVEX_URL the operator already
 * holds. There is no network-facing bearer to scope on this transport, so the
 * caller is trusted with full local authority.
 *
 * The point of naming it: this authority is now PRESENT and greppable, not
 * inferred from an ABSENT oauthContext. server.ts passes it EXPLICITLY (see
 * `.claude/rules/one-identity-layer.md` clause 3 — "a right is presented, never
 * inferred from an absence"). Every guard below now REFUSES on undefined; the
 * stdio full-access path keeps working only because this named context is
 * handed in, never because a missing argument is read as master.
 */
export const LOCAL_STDIO_TRUST_CTX: OAuthContext = {
	clientId: "local-stdio",
	userId: "local-stdio",
	scopes: ["vantage:read", "vantage:write"],
	scopeProfile: "local-machine-trust",
	fromAllowList: ["*"],
	namespaceReadPrefixes: ["*"],
	namespaceWritePrefixes: ["*"],
	expiresAt: Number.MAX_SAFE_INTEGER,
	isMaster: true,
};

/**
 * The single refusal returned by every scope predicate when it is handed NO
 * identity context. Absence of a claim must never be broader than its
 * presence: a missing oauthContext REFUSES here rather than falling through to
 * a permissive `return null`. In production no path reaches these predicates
 * without a context (bearerAuthMiddleware always sets one; stdio passes
 * LOCAL_STDIO_TRUST_CTX), so this branch fires only for a misconfigured/future
 * caller — and it fails closed.
 */
export const NO_CONTEXT_REFUSAL =
	"Forbidden: no authorization context on this request — a scope predicate " +
	"was reached without an identity. Refusing (absence is never master).";

// Shape returned by oauth:getAccessTokenByHash
type OAuthLookupResult = {
	clientId: string;
	userId: string;
	scopes: string[];
	scopeProfile: string;
	fromAllowList: string[];
	namespaceReadPrefixes: string[];
	namespaceWritePrefixes: string[];
	expiresAt: number;
	/** Org slug snapshotted onto the token row at mint (see OAuthContext). */
	clerkOrgSlug?: string;
	/** The org's live permanent Clerk org ID (see OAuthContext.orgClerkId). */
	orgClerkId?: string;
	orgRole?: string;
	principal?: "person";
	/** Absent from a Convex that predates the stamp; null when none resolved. */
	seatAgent?: { agentId: string; orgId: string; agentName: string } | null;
	/**
	 * The agent a PERSON token acts as (the one active agent of the token's org
	 * that designates the person), decided by Convex through
	 * `@vantageos/cloud-identity` `resolvePersonalAgent`. Absent from a Convex that
	 * predates the field; null when the person stays the person.
	 */
	personalAgent?: {
		agentId: string;
		orgId: string;
		agentName: string;
		/** Live: that agent's ID is on the org's roster by ID (Convex). Absent: unknown. */
		onRoster?: boolean;
	} | null;
} | null;

// ─────────────────────────────────────────────────────────────────────────────
// Internal Convex client (reads oauth_* tables + client_org_mapping)
// ─────────────────────────────────────────────────────────────────────────────

function buildInternalClient(): ConvexHttpClient {
	const url = setting("CONVEX_URL_INTERNAL");
	if (!url) {
		throw new Error(
			"CONVEX_URL_INTERNAL is required for HTTP transport. " +
				"Set it to your internal VantagePeers Convex deployment URL.",
		);
	}
	// Every outgoing call from this client carries the MCP server's
	// service-account Clerk identity (see authenticatedConvexClient.ts /
	// serviceAccountAuth.ts). It never proceeds unauthenticated: if the
	// identity cannot be minted, the call throws instead of silently
	// falling back to an anonymous request that Convex's withOrgScope()
	// would treat as master/unfiltered.
	return createServiceAccountConvexClient(url);
}

// Lazily instantiated so the module can be imported without env vars in tests
let _internalClient: ConvexHttpClient | null = null;

export function internalClient(): ConvexHttpClient {
	_internalClient ??= buildInternalClient();
	return _internalClient;
}

// Allow injection for testing
export function _setInternalClientForTest(
	client: ConvexHttpClient | null,
): void {
	_internalClient = client;
}

// ─────────────────────────────────────────────────────────────────────────────
// SHA-256 helpers (Web Crypto API — available in Bun and Node 18+)
// ─────────────────────────────────────────────────────────────────────────────

export const sha256Hex: (input: string) => Promise<string> = packageSha256Hex;

/**
 * Computes base64url(SHA256(input)) per RFC 4648 §5 (no padding).
 * Used for PKCE S256 code_challenge verification (RFC 7636).
 */
export async function sha256Base64Url(input: string): Promise<string> {
	const encoder = new TextEncoder();
	const data = encoder.encode(input);
	const hashBuffer = await crypto.subtle.digest("SHA-256", data);
	const bytes = new Uint8Array(hashBuffer);
	let binary = "";
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

// ─────────────────────────────────────────────────────────────────────────────
// Scope enforcement helpers — used by MCP tool guards
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The roster the package judges an ACTING NAME against (the write gate:
 * `from` / `createdBy` and their siblings, passed as `{ actingName: true }`
 * to {@link toPackageOAuthCtx}). For a PERSON token acting as the agent Convex
 * resolved by ID (`personalAgent`, the same agent the request's `actor` carries)
 * with a live `onRoster` answer, the roster is that agent's own stored name when
 * its ID is on the organisation's roster by ID right now, and nothing otherwise:
 * the label snapshot minted onto the token never decides, in either direction,
 * and the package still makes the membership decision. `undefined` for every
 * other caller (legacy bearer, seat, master, a provider that predates the
 * field, a mapping with no roster by ID): the label roster applies, unchanged.
 */
function liveActingRoster(ctx: OAuthContext): string[] | undefined {
	const agent = ctx.personalAgent;
	if (
		ctx.principal !== "person" ||
		agent === undefined ||
		agent === null ||
		agent.onRoster === undefined ||
		ctx.actor?.agentId !== agent.agentId
	) {
		return undefined;
	}
	return agent.onRoster ? [agent.agentName] : [];
}

/**
 * Adapts this module's local `OAuthContext` shape onto the package's
 * framework-agnostic `OAuthCtx` (`@vantageos/cloud-identity`). This is a
 * field-renaming adapter only — no master/wildcard DECISION is made here,
 * that decision is entirely delegated to the package's `isMasterScope`. Local
 * `OAuthContext` carries an extra `isMaster` boolean (set explicitly by the
 * master-bearer-token middleware branch) alongside `scopeProfile`; the
 * package's `OAuthCtx.scope` field consolidates both prior conditions
 * (`ctx.isMaster || ctx.scopeProfile === "master"`) into the single `scope`
 * field the package checks — the union of conditions is preserved exactly,
 * only the representation changes.
 */
export function toPackageOAuthCtx(
	ctx: OAuthContext,
	opts?: { actingName?: true },
): PackageOAuthCtx {
	return {
		scope: ctx.isMaster ? "master" : ctx.scopeProfile,
		fromAllowList:
			(opts?.actingName ? liveActingRoster(ctx) : undefined) ??
			ctx.fromAllowList,
		namespaceReadPrefixes: ctx.namespaceReadPrefixes,
		namespaceWritePrefixes: ctx.namespaceWritePrefixes,
	};
}

/**
 * Returns true when the scope profile grants full, wildcard access. Master
 * admin sessions skip every downstream enforcement check.
 *
 * Delegates the actual master/wildcard decision to
 * `@vantageos/cloud-identity`'s `isMasterScope` (0.3.0+) via `toPackageOAuthCtx`
 * above — this repo no longer reimplements that check locally. `undefined`
 * returns FALSE here (absence is never master): callers pass an optional
 * `OAuthContext`, and the package's own guard requires a non-null `OAuthCtx`
 * and throws otherwise (0.3.0's "never grant by absence" contract), so the
 * undefined check must happen before delegating, not be silently absorbed by
 * the package call. Note the direction: undefined → NOT master (this fn) AND
 * undefined → REFUSE (the check* predicates above); never undefined → grant.
 */
export function isMasterScope(ctx: OAuthContext | undefined): boolean {
	if (!ctx) return false;
	return packageIsMasterScope(toPackageOAuthCtx(ctx));
}

/**
 * The header carrying the per-agent credential (the plaintext returned once by
 * `agentCredentials:mintAgentCredential`). It is presented ALONGSIDE the
 * org-level bearer: the bearer authenticates the ORGANISATION, this header
 * authenticates the AGENT inside it.
 */
export const AGENT_CREDENTIAL_HEADER = "x-vantage-agent-credential";

/**
 * The ONE switch for the credential cutover (two deployments, never one).
 *
 *   strict (DEFAULT) — a typed acting name from a non-master caller with NO
 *     presented credential is REFUSED with AGENT_CREDENTIAL_REQUIRED, except
 *     a seat token naming itself ({@link actingClaimDecision}).
 *   permissive (explicit opt-in only) — that same call is accepted and
 *     RECORDED as unattributed (see {@link recordUnattributedClaim}). A
 *     presented credential is still authoritative: a typed name that disagrees
 *     with it is AGENT_IDENTITY_MISMATCH in both modes.
 *
 * Read in exactly ONE place ({@link resolveActorCredentialMode}), shared by
 * {@link actorCredentialMode} — which {@link actingClaimRefusal} passes to the
 * package as `mode` to ENFORCE — and by /health, which only PUBLISHES it. One read, so the mode
 * that is published can never disagree with the mode that is applied.
 * There is no per-tool flag. Unset or empty means STRICT (a fail-closed
 * default lives in code, railway-mcp-redeploy.md): permissive is reached only
 * by writing "permissive". Any other value also fails CLOSED to strict and is
 * logged once, so a typo can only tighten, never silently loosen.
 */
export const ACTOR_CREDENTIAL_MODE_ENV = "VANTAGE_ACTOR_CREDENTIAL_MODE";
export type ActorCredentialMode = "permissive" | "strict";

let warnedUnknownMode: string | null = null;

/**
 * Where the effective mode came from. A CLASSIFICATION of the variable, never
 * an echo of its value (the /health document is unauthenticated):
 *   configured — set to a value this file recognises ("permissive" | "strict")
 *   unset      — the variable is absent; resolves to strict
 *   empty      — set, but empty after trimming; resolves to strict
 *   coerced    — set to an unrecognised value; failed CLOSED to strict
 * "strict"+configured and "strict"+unset are the same behaviour and
 * different facts; publishing only the mode collapses them.
 */
export type ActorCredentialModeSource =
	| "configured"
	| "unset"
	| "empty"
	| "coerced";

export interface ActorCredentialResolution {
	mode: ActorCredentialMode;
	source: ActorCredentialModeSource;
	/** Raw value, present only when source is "coerced". Internal: used for the
	 *  one-shot warning. MUST NOT be serialised into any response. */
	unrecognisedRaw?: string;
}

/**
 * The ONE read of the switch and the ONE decision. Both
 * {@link actorCredentialMode} (enforcement) and /health (publication) go
 * through here, so the published mode can never disagree with the enforced one.
 * Pure: no logging, no state.
 */
export function resolveActorCredentialMode(): ActorCredentialResolution {
	const raw = setting("VANTAGE_ACTOR_CREDENTIAL_MODE");
	if (raw === undefined) return { mode: "strict", source: "unset" };
	const t = raw.trim();
	if (t === "") return { mode: "strict", source: "empty" };
	if (t === "permissive") return { mode: "permissive", source: "configured" };
	if (t === "strict") return { mode: "strict", source: "configured" };
	return { mode: "strict", source: "coerced", unrecognisedRaw: raw };
}

export function actorCredentialMode(): ActorCredentialMode {
	const r = resolveActorCredentialMode();
	if (
		r.unrecognisedRaw !== undefined &&
		warnedUnknownMode !== r.unrecognisedRaw
	) {
		warnedUnknownMode = r.unrecognisedRaw;
		console.error(
			`[auth] ${ACTOR_CREDENTIAL_MODE_ENV} has an unrecognised value; ` +
				'treating it as "strict" (expected "permissive" or "strict")',
		);
	}
	return r.mode;
}

/** The door this module names on every acting-claim refusal. */
export const ACTING_CLAIM_DOOR = "mcp:acting-claim";

/**
 * The ONE place a name a caller TYPED into a call is judged (with {@link actingClaimRefusal}
 * as its string form): a delegation to
 * `decideActingClaim` (@vantageos/cloud-identity). A typed name is a CLAIM,
 * never an authority over a presented credential. The deployment's cutover
 * switch ({@link actorCredentialMode}) is read here and passed EXPLICITLY as
 * the package's `mode`; it is never defaulted to permissive.
 *
 * Returns null when the claim is admitted, else the refusal as the string the
 * callers return, CODE FIRST (`AGENT_IDENTITY_MISMATCH: ...`,
 * `AGENT_CREDENTIAL_REQUIRED: ...`, `RBAC_DENIED: ...`).
 *
 * The context is mapped onto the package's `ActingCaller` INLINE: field mapping
 * only, the kind chosen from the same context fields in the same order, nothing
 * decided here. (A separate mapping function counts as a second R-53 site under
 * backend-doctor 0.4.8; the mapping is kept in this one body.)
 *
 *   ctx absent                              -> null
 *   ctx.actor                               -> agent-credential (agentId, label, orgSlug)
 *   seatAgentOf(ctx) set                    -> seat (agentId, label, orgId)
 *   ctx.viaMasterBearer                     -> master-bearer
 *   isMasterScope(ctx)                      -> master-scope
 *   opaque-token seat, no principal, not a
 *     master, stamp ABSENT (transitional)   -> seat-unresolved (its allowlist)
 *   anything else                           -> org-member
 */
export function actingClaimDecision(
	ctx: OAuthContext | undefined,
	claimedName: string,
	mode: ActingClaimMode,
): ActingClaimResult {
	const seat = ctx ? seatAgentOf(ctx) : undefined;
	let caller: ActingCaller | null = null;
	if (ctx?.actor) {
		caller = {
			kind: "agent-credential",
			agentId: ctx.actor.agentId ?? "",
			agentLabel: ctx.actor.agentName,
			orgSlug: ctx.actor.orgSlug,
		};
	} else if (ctx && seat !== undefined) {
		caller = {
			kind: "seat",
			agentId: seat.agentId,
			agentLabel: seat.agentName,
			orgId: seat.orgId,
		};
	} else if (ctx?.viaMasterBearer) {
		caller = { kind: "master-bearer" };
	} else if (ctx && isMasterScope(ctx)) {
		caller = { kind: "master-scope" };
	} else if (
		ctx &&
		ctx.seatAgent === undefined &&
		ctx.accessTokenHash !== undefined &&
		ctx.principal === undefined
	) {
		caller = {
			kind: "seat-unresolved",
			allowlist: ctx.fromAllowList,
		};
	} else if (ctx) {
		caller = { kind: "org-member" };
	}
	return decideActingClaim({
		claimed: claimedName,
		caller,
		mode,
		door: ACTING_CLAIM_DOOR,
	});
}

/**
 * {@link actingClaimDecision} at the deployment's cutover mode, as the string
 * the callers return: null when admitted, else `CODE: detail (reason, door ...)`.
 */
export function actingClaimRefusal(
	ctx: OAuthContext | undefined,
	claimedName: string,
): string | null {
	const decision = actingClaimDecision(ctx, claimedName, actorCredentialMode());
	if (decision.ok) return null;
	const { code, reason, detail, door } = decision.refusal;
	// The package's sentence is deployment-neutral; this transport knows the
	// header a caller must present, so it is named here (text only, no decision).
	const hint =
		code === "AGENT_CREDENTIAL_REQUIRED"
			? ` Present the per-agent credential in the ${AGENT_CREDENTIAL_HEADER} header.`
			: "";
	return `${code}: ${detail} (${reason}, door ${door}).${hint}`;
}

/**
 * The agent a seat token resolved to BY ID, or undefined when it resolved none.
 * Believed only when the stamp's org is the token's OWN org: a stamp that names
 * another org's agent is never an identity for this token.
 */
export function seatAgentOf(
	ctx: Pick<OAuthContext, "seatAgent" | "clerkOrgSlug">,
): { agentId: string; orgId: string; agentName: string } | undefined {
	const seat = ctx.seatAgent;
	if (seat === undefined || seat === null) return undefined;
	if (seat.agentId === "" || seat.agentName === "") return undefined;
	if (ctx.clerkOrgSlug === undefined || seat.orgId !== ctx.clerkOrgSlug) {
		return undefined;
	}
	return seat;
}

/**
 * The prefix that records a PERSON as the actor of a row ("user:<Clerk
 * subject>"), the same prefix the Convex human doors write
 * (convex/lib/humanActor.ts MEMBER_ACTOR_PREFIX). Agent registration and seat
 * provisioning refuse a name with this prefix, so it never names an agent.
 */
export const PERSON_ACTOR_PREFIX = CI_PERSON_ACTOR_PREFIX;

/**
 * The acting identity of a PERSON token, read from the token row the bearer
 * resolved (`userId` is the verified Clerk subject the token was minted for).
 * `undefined` for every other caller (seat, master, Clerk-JWT session) and for
 * a person that presented an agent credential (it then acts as that agent).
 * Never derived from a tool argument.
 */
export function personActorOf(
	ctx: OAuthContext | undefined,
): string | undefined {
	if (ctx?.principal !== "person" || ctx.actor !== undefined) return undefined;
	if (ctx.accessTokenHash === undefined || ctx.userId === "") return undefined;
	return personActorName(ctx.userId);
}

/**
 * The acting agent of a PERSON token that designates one (`personalAgent`),
 * shaped as the `actor` of a person that presented an agent credential, so every
 * downstream surface (acting-name binding, `verifiedActor`, whoami) takes the one
 * path it already has. WHICH agent, and that it belongs to the token's own
 * organisation, is decided by Convex through `@vantageos/cloud-identity`
 * `resolvePersonalAgent` (agent and organisation by stored ID); this function
 * compares no identity and only maps the answer. The writer-role gate is
 * unchanged. An explicit agent credential presented on the request replaces it
 * (attachContextAndProceed).
 */
export function personalActorOf(
	oauth:
		| {
				principal?: "person";
				personalAgent?: {
					agentId: string;
					orgId: string;
					agentName: string;
					onRoster?: boolean;
				} | null;
		  }
		| null
		| undefined,
): { orgSlug: string; agentName: string; agentId: string } | undefined {
	if (oauth?.principal !== "person") return undefined;
	const agent = oauth.personalAgent;
	if (agent === undefined || agent === null) return undefined;
	if (agent.agentId === "" || agent.agentName === "" || agent.orgId === "") {
		return undefined;
	}
	return {
		orgSlug: agent.orgId,
		agentName: agent.agentName,
		agentId: agent.agentId,
	};
}

/**
 * The organisation an MCP SEAT acts for, derived ONLY from the verified
 * principal the bearer middleware resolved — the token row's snapshotted org
 * (`clerkOrgSlug`) and/or the credential-bound actor's org — never from a tool
 * argument.
 *
 * Why it exists: a non-master seat reaches Convex as the fleet SERVICE ACCOUNT
 * (master, no org), so a Convex door that scopes recipients by the caller's org
 * cannot see the seat's org unless the MCP forwards it. The Convex door
 * believes the forwarded value from the service account only.
 *
 * Outcomes:
 *   - `{ kind: "none" }`  nothing to forward: the master caller (fleet reach is
 *     its own), or a Clerk-JWT session (the caller's own JWT is forwarded and
 *     Convex resolves its org itself).
 *   - `{ kind: "org" }`   the seat's verified org.
 *   - `{ kind: "refused" }` no resolvable org (SEAT_ORG_UNRESOLVED), or the two
 *     verified sources name different orgs (SEAT_ORG_CONFLICT): never fleet
 *     reach by default.
 */
export type SeatOrgResolution =
	| { kind: "none" }
	| { kind: "org"; orgSlug: string; orgClerkId?: string }
	| { kind: "refused"; error: string };

export function resolveSeatOrg(
	ctx: OAuthContext | undefined,
): SeatOrgResolution {
	if (ctx === undefined) {
		return {
			kind: "refused",
			error:
				"SEAT_ORG_UNRESOLVED: no authorization context on this request — refusing rather than granting fleet reach.",
		};
	}
	if (isMasterScope(ctx) || ctx.clerkJwt !== undefined) return { kind: "none" };
	const fromToken = ctx.clerkOrgSlug;
	const fromActor = ctx.actor?.orgSlug;
	if (
		fromToken !== undefined &&
		fromActor !== undefined &&
		fromToken !== fromActor
	) {
		return {
			kind: "refused",
			error: `SEAT_ORG_CONFLICT: the bearer's organisation ("${fromToken}") and the agent credential's organisation ("${fromActor}") differ — refusing.`,
		};
	}
	const orgSlug = fromToken ?? fromActor;
	if (orgSlug === undefined || orgSlug === "") {
		return {
			kind: "refused",
			error:
				"SEAT_ORG_UNRESOLVED: this seat carries no verified organisation, so its recipients cannot be scoped — refusing rather than granting fleet reach.",
		};
	}
	// The permanent ID of the same org, from the token row's live mapping join
	// (`oauth:getAccessTokenByHash`), never from an argument. Forwarded so the
	// Convex door keys the seat by ID, not by the reusable label. Only the token
	// path carries it; an agent-credential-only seat forwards the label alone.
	const orgClerkId =
		fromToken !== undefined &&
		ctx.orgClerkId !== undefined &&
		ctx.orgClerkId !== ""
			? ctx.orgClerkId
			: undefined;
	return {
		kind: "org",
		orgSlug,
		...(orgClerkId !== undefined ? { orgClerkId } : {}),
	};
}

/**
 * True when a call is served on a TYPED name alone: the package decision admits
 * it only as `permissive-unattributed` (a real, non-master caller with no
 * resolved agent, not a seat naming itself). Exactly the population strict mode
 * would refuse, so counting it is the measurement of the cutover. It reads the
 * SAME decision as {@link actingClaimRefusal}, with `mode: "permissive"` passed
 * explicitly because the question is "would it be served unattributed", which
 * is mode-independent; the answer is never used to admit anything.
 */
export function isUnattributedClaim(
	ctx: OAuthContext | undefined,
	claimedName: string,
): boolean {
	const decision = actingClaimDecision(ctx, claimedName, "permissive");
	return decision.ok && decision.via === "permissive-unattributed";
}

const unattributedCounts = new Map<string, number>();

/**
 * Records one unattributed call. Two outputs, no Convex dependency (the MCP
 * reader deploys before Convex; a new Convex table here would put the reader
 * ahead of its provider): a structured line on stderr — greppable in the
 * Railway logs by `"event":"actor.unattributed"` — and an in-process counter.
 * Identifiers only: never a credential, never a bearer.
 */
export function recordUnattributedClaim(
	ctx: OAuthContext,
	toolName: string,
	argName: string,
	claimedName: string,
): void {
	const key = `${ctx.clientId}\u0000${claimedName}`;
	unattributedCounts.set(key, (unattributedCounts.get(key) ?? 0) + 1);
	console.error(
		JSON.stringify({
			event: "actor.unattributed",
			tool: toolName,
			arg: argName,
			claimed: claimedName,
			clientId: ctx.clientId,
			userId: ctx.userId,
			scopeProfile: ctx.scopeProfile,
		}),
	);
}

/** Snapshot: `{ clientId, claimed, count }[]` of unattributed calls since start. */
export function unattributedClaimCounts(): {
	clientId: string;
	claimed: string;
	count: number;
}[] {
	return [...unattributedCounts.entries()].map(([k, count]) => {
		const [clientId, claimed] = k.split("\u0000");
		return { clientId, claimed, count };
	});
}

/**
 * The window the counter covers. `unattributedCounts` lives in process memory,
 * so its window is "since this process started" (module load). A count with no
 * window is not a measurement: zero over four minutes and zero over four weeks
 * are different facts, so the window is always published beside the number.
 */
let unattributedSince = new Date();

/**
 * The aggregate the cutover decision needs, and nothing more: how many calls
 * `strict` would have refused since `since`. Total only — no clientId, no
 * claimed name — so it is safe on the unauthenticated /health document. The
 * per-client breakdown is {@link unattributedClaimCounts}, served only behind
 * the master-only /admin surface.
 *
 * `strict_would_refuse` is always a NUMBER (0 when nothing was recorded), never
 * absent: a reader must be able to tell "measured zero" from "not published".
 * Note the counter only grows while the mode is permissive; under strict those
 * calls are refused instead of recorded, so the number then freezes.
 */
export function unattributedClaimSummary(now: Date = new Date()): {
	strict_would_refuse: number;
	since: string;
	window_seconds: number;
} {
	let total = 0;
	for (const n of unattributedCounts.values()) total += n;
	return {
		strict_would_refuse: total,
		since: unattributedSince.toISOString(),
		window_seconds: Math.max(
			0,
			Math.floor((now.getTime() - unattributedSince.getTime()) / 1000),
		),
	};
}

export function _resetUnattributedClaimsForTest(): void {
	unattributedCounts.clear();
	unattributedSince = new Date();
	warnedUnknownMode = null;
}

/**
 * Tenant gate for ONE row, keyed on the resolved actor's own org.
 *
 * A caller with a resolved actor reaches only rows that STATE its org
 * (`row.orgId === actor.orgSlug`). A row that states a different org is
 * another tenant's; a row that states NONE asserts nothing and therefore
 * grants nothing — the same reading convex/lib/auth.ts's `isRowVisibleToScope`
 * applies on the Convex side, so the two layers cannot disagree about who owns
 * a row. Master passes (it is the identity that finds unstamped rows to
 * backfill). A caller with no actor is unchanged here: this gate is keyed on
 * the actor's org, and there is none to key on.
 */
export function rowVisibleToActorTenant(
	ctx: OAuthContext | undefined,
	row: { orgId?: unknown } | null | undefined,
): boolean {
	if (!ctx) return false;
	if (isMasterScope(ctx)) return true;
	if (!ctx.actor) return true;
	// `row.orgId` absent is `undefined`, which never equals a resolved org slug:
	// the comparison itself is what makes an unstamped row deny. (An explicit
	// `typeof === "string"` leg here was measured as an EQUIVALENT mutant — its
	// removal left every pole green — so it is not kept as a dead guard.)
	return row != null && row.orgId === ctx.actor.orgSlug;
}

/**
 * Tenant gate for a COLLECTION of rows — the same predicate as
 * {@link rowVisibleToActorTenant}, applied per row, so the by-id read and the
 * collection read can never disagree.
 */
export function filterRowsToActorTenant<T extends { orgId?: unknown }>(
	ctx: OAuthContext | undefined,
	rows: readonly T[],
): T[] {
	return rows.filter((r) => rowVisibleToActorTenant(ctx, r));
}

/**
 * The instance label of a message is bound to the sender (mirror of
 * `requireSenderInstanceOfSender`, convex/lib/auth.ts). An OAuth access-token
 * caller reaches Convex as the service account (master), so the Convex check
 * never sees it; this is where its `fromInstanceId` is judged, beside the
 * `from` gates of defineTool (registerTool.ts), which judge only `from`.
 *
 * The roster used for sibling ownership is `ctx.fromAllowList` (the only
 * roster this layer holds synchronously): the instance belongs to the LONGEST
 * allow-list entry e with `instance === e` or `instance` starting `e-`; that
 * owner must be `from`. With no owner, `<from>` or `<from>-<suffix>`. Every
 * "-" segment must be non-empty with a letter/digit and no whitespace /
 * control / format character. Master (or an omitted instance) is not decided
 * here. Returns `{ error, instance }`: `instance` is the NORMALISED label to
 * forward (the checked form), `error` a refusal string or null.
 * DECLARED LIMIT: a sibling absent from `fromAllowList` cannot be seen here.
 */
export function checkInstanceOfSender(
	ctx: OAuthContext | undefined,
	from: string,
	fromInstanceId: string | undefined,
): { error: string | null; instance: string | undefined } {
	if (fromInstanceId === undefined) return { error: null, instance: undefined };
	if (!ctx) return { error: NO_CONTEXT_REFUSAL, instance: undefined };
	if (isMasterScope(ctx)) return { error: null, instance: fromInstanceId };
	const sender = normalizeOrchestratorId(from);
	const instance = normalizeOrchestratorId(fromInstanceId);
	const wellFormed =
		!/[\p{Z}\p{C}]/u.test(instance) &&
		instance.split("-").every((segment) => /[\p{L}\p{N}]/u.test(segment));
	let owner: string | undefined;
	for (const entry of ctx.fromAllowList) {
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
		return {
			error: `Forbidden: fromInstanceId='${fromInstanceId}' is not an instance of from='${from}'.`,
			instance: undefined,
		};
	}
	return { error: null, instance };
}

/**
 * Answers the DELEGATION question — is `assignedTo` a member of the CALLER'S
 * own organisation? — as distinct from the acting-name gates of defineTool
 * (registerTool.ts: the actor binding and the `from` roster), which answer a
 * different question (may this client SPEAK AS `from`). Conflating the two
 * meant every non-master client could only delegate to the one identity in
 * its own `fromAllowList`, making cross-station dispatch impossible for any
 * non-master client (Day-... delegation-same-org-predicate incident).
 *
 * Rules:
 *   - master scope (isMasterScope) → allowed (null), no roster read needed.
 *   - non-master AND `ctx.clerkJwt` present (the Clerk-team org-scoped path,
 *     auth.ts case 2.5, ~line 507) → `getOrgRoster` is called and resolves
 *     via Convex `withOrgScope`/`client_org_mapping`, forwarding THIS
 *     caller's own verified Clerk JWT (`selectConvexClientForRequest`,
 *     authenticatedConvexClient.ts). This is a genuine per-caller org lookup.
 *     Allowed iff `assignedTo` is in that roster, OR the caller's own
 *     `client_org_mapping` row carries the explicit
 *     `fleetWide` flag (`ctx.orgFleetWide`, module M1). A "*" entry in a
 *     roster is an ordinary string and no longer means "everyone".
 *   - non-master AND `ctx.clerkJwt` ABSENT AND the access token carries
 *     `accessTokenHash` + `clerkOrgSlug` → `getOrgRoster` MUST resolve via
 *     `orgRoster:getForAccessToken({ tokenHash })` (org derived inside
 *     Convex from that token row). Never `getMyOrgRoster` (service-account
 *     `["*"]` is ETA-M15).
 *   - non-master AND `ctx.clerkJwt` ABSENT AND no token org claim
 *     (unattached OAuth profiles)
 *     → REFUSE LOUDLY, `getOrgRoster` is NEVER called. ETA-M15: these paths
 *     route Convex through the MCP service-account; treating its `["*"]`
 *     as the caller org is the leak.
 *
 * Async because it performs a data read (clerkJwt path or token-hash path).
 * `ctx` undefined REFUSES (returns the refusal string), matching the other
 * check* predicates' fail-closed no-context convention — an absent identity
 * is never allowed to delegate.
 */
export async function checkDelegationAllowed(
	ctx: OAuthContext | undefined,
	assignedTo: string,
	getOrgRoster: () => Promise<string[]>,
	/** The argument name quoted in the refusal (pilot, fulfilledBy, ...). */
	field = "assignedTo",
): Promise<string | null> {
	if (!ctx) return NO_CONTEXT_REFUSAL;
	if (isMasterScope(ctx)) return null;
	if (!ctx.clerkJwt) {
		if (!ctx.accessTokenHash || !ctx.clerkOrgSlug) {
			return (
				`Forbidden: cannot authorize delegation to ${field}='${assignedTo}' ` +
				`(scope_profile=${ctx.scopeProfile}) — this caller has no verified ` +
				"Clerk session attached, so its own organisation cannot be resolved " +
				"from data. Refusing rather than granting an unresolved roster " +
				"(ETA-M15: the service-account's wildcard roster is not the caller's)."
			);
		}
	}
	const roster = await getOrgRoster();
	// Fleet-wide allow is Clerk-JWT only and rests on the EXPLICIT `fleetWide`
	// flag of the caller's own mapping row, carried on the verified context. A
	// "*" entry in a roster is an ordinary string and admits nobody. On the
	// token-hash path nothing is fleet-wide (Eta ETA-M18).
	if (ctx.clerkJwt && ctx.orgFleetWide === true) return null;
	const wanted = normalizeOrchestratorId(assignedTo);
	if (roster.some((name) => normalizeOrchestratorId(name) === wanted)) {
		return null;
	}
	const allowed =
		roster.length === 0
			? "(none — this client's organisation has no roster on record)"
			: roster.join(", ");
	return `Forbidden: ${field}='${assignedTo}' is not a member of the caller's organisation (scope_profile=${ctx.scopeProfile}). Org roster: ${allowed}.`;
}

/**
 * Checks namespace against prefix list. A prefix of "*" means any namespace.
 * Otherwise the target namespace must start with one of the prefixes.
 */
export function checkNamespacePrefix(
	prefixes: string[],
	namespace: string,
): boolean {
	if (prefixes.includes("*")) return true;
	for (const p of prefixes) {
		if (namespace === p) return true;
		if (namespace.startsWith(`${p}/`)) return true;
	}
	return false;
}

/**
 * The caller's own namespaces, set by {@link ownNamespacesOf} at the bearer
 * boundary from a verified identity: `orchestrator/<agent ID>` and
 * `project/<org slug>`. Admitted in read and write besides the prefix list.
 */
function checkOwnNamespaces(ctx: OAuthContext, namespace: string): boolean {
	const own = [ctx.ownAgentNamespace, ctx.ownProjectNamespace].filter(
		(p): p is string => p !== undefined,
	);
	return own.length > 0 && checkNamespacePrefix(own, namespace);
}

/**
 * THE one derivation of a client agent's own namespaces, applied after EVERY
 * bearer branch (attachContextAndProceed), so no path carries its own carve-out.
 * The agent ID is the one the path VERIFIED: the credential Convex resolved
 * (`actor`, which also covers a person's resolved personal agent), else the seat
 * stamp. Never a name, never an argument. The acting agent's org is judged where the
 * actor is resolved (resolveActorFromRequest, the personal-agent resolver), not here. A caller with no verified agent
 * owns no agent namespace and no extra project namespace.
 */
export function ownNamespacesOf(
	agentId: string | undefined,
	principalOrgSlug: string | null,
): Pick<OAuthContext, "ownAgentNamespace" | "ownProjectNamespace"> {
	// The master bearer arrives with no principal org (null) and owns everything by
	// its "*" prefixes: it derives nothing here.
	if (principalOrgSlug === null || principalOrgSlug === "") return {};
	if (agentId === undefined || agentId === "") return {};
	return {
		ownAgentNamespace: `orchestrator/${agentId}`,
		ownProjectNamespace: `project/${principalOrgSlug}`,
	};
}

export function checkNamespaceRead(
	ctx: OAuthContext | undefined,
	namespace: string | undefined,
): string | null {
	if (!ctx) return NO_CONTEXT_REFUSAL;
	if (isMasterScope(ctx)) return null;
	if (!namespace) {
		// P0 fix: a list-across (namespace undefined) call from a
		// non-master scope cannot be served safely — the underlying query
		// returns rows across every tenant. Reject with an explicit message
		// telling the caller to pass a namespace they own. Previously this
		// returned null and leaked the whole memories/profiles/etc. table
		// to any DCR-issued client.
		const allowed =
			ctx.namespaceReadPrefixes.length > 0
				? ctx.namespaceReadPrefixes.join(", ")
				: "(none — your client has no read scope)";
		return (
			"Forbidden: this tool requires an explicit namespace argument when " +
			`called with a non-master scope (current: ${ctx.scopeProfile}). ` +
			`Pass namespace= one of: ${allowed}.`
		);
	}
	if (checkNamespacePrefix(ctx.namespaceReadPrefixes, namespace)) return null;
	// The org's OWN team namespace (`team/<orgClerkId>` and the document
	// namespaces under it, segment-bounded) is readable by a caller whose
	// verified org resolved to that ID, whatever its prefix list says: a seat's
	// list names its agent and project, but a document it ingested lives under
	// its org's team namespace. Derived from the verified org only; another
	// org's ID, a slug alias and a bare `team` never match.
	if (
		ctx.orgClerkId !== undefined &&
		ctx.orgClerkId !== "" &&
		checkNamespacePrefix([`team/${ctx.orgClerkId}`], namespace)
	) {
		return null;
	}
	if (checkOwnNamespaces(ctx, namespace)) return null;
	return `Forbidden: namespace='${namespace}' is not readable by scope_profile=${ctx.scopeProfile}.`;
}

/**
 * What a session may write, as values: the live write prefixes of the request
 * context and the caller's own namespaces ({@link ownNamespacesOf}). Built from
 * the context only where the context is already read ({@link checkNamespaceWrite}
 * and registerTools); every function below is a pure function of it, so the
 * write ceiling keeps one reader. Undefined for master (wildcard) and for a
 * request with no context: neither has a writable list to name.
 */
export type WriteSpace = {
	readonly writePrefixes: readonly string[];
	readonly ownAgentNamespace?: string;
	readonly ownProjectNamespace?: string;
	/** "person" for a signed-in person's token; absent on a seat. */
	readonly principal?: "person";
};

/**
 * The namespaces a session may write, as {@link checkNamespaceWrite} admits
 * them: the write prefixes, then the own agent and project namespaces,
 * deduplicated, in that order. Each entry also admits its sub-namespaces.
 * Text for the caller only: the decision stays in checkNamespaceWrite.
 */
export function writableNamespacesOf(space: WriteSpace | undefined): string[] {
	if (space === undefined) return [];
	const out: string[] = [];
	for (const ns of [
		...space.writePrefixes,
		space.ownAgentNamespace,
		space.ownProjectNamespace,
	]) {
		if (ns === undefined || ns === "" || ns === "*") continue;
		if (!out.includes(ns)) out.push(ns);
	}
	return out;
}

/**
 * The namespace a write lands in when the caller names none, or undefined when
 * the session has no single natural one (the caller must then name it):
 *   - a person: its single write prefix (`team/<org key>`, personTokenRights);
 *   - a seat: its own `orchestrator/<agent ID>` (ownNamespacesOf);
 *   - master, no context, or anything else: undefined, never guessed.
 * Chosen only among namespaces {@link checkNamespaceWrite} already admits, so it
 * grants nothing; the caller still runs the write check on the result.
 */
export function defaultWriteNamespace(
	space: WriteSpace | undefined,
): string | undefined {
	if (space === undefined) return undefined;
	if (space.principal === "person") {
		const prefixes = space.writePrefixes.filter((p) => p !== "" && p !== "*");
		return prefixes.length === 1 ? prefixes[0] : undefined;
	}
	if (space.ownAgentNamespace !== undefined && space.ownAgentNamespace !== "") {
		return space.ownAgentNamespace;
	}
	return undefined;
}

/** The sentence a write refusal ends with: what the caller may write instead. */
function writableNamespacesHint(space: WriteSpace): string {
	const writable = writableNamespacesOf(space);
	if (writable.length === 0) {
		return " This session has no writable namespace.";
	}
	const fallback = defaultWriteNamespace(space);
	return (
		` Writable namespaces (and their sub-namespaces): ${writable.join(", ")}.` +
		(fallback !== undefined
			? ` Omit namespace to write in your own space (${fallback}).`
			: "")
	);
}

/**
 * Refusal for a write tool called with no namespace by a session that has no
 * natural default ({@link defaultWriteNamespace} undefined). `space` undefined
 * means master or no context: the caller must name the namespace.
 */
export function namespaceRequiredRefusal(
	toolName: string,
	scopeProfile: string | undefined,
	space: WriteSpace | undefined,
): string {
	const base = `Forbidden: ${toolName} needs a namespace for this session`;
	if (space === undefined) {
		return `${base} (scope_profile=${scopeProfile ?? "none"}; no default namespace). Pass namespace= explicitly.`;
	}
	return `${base} (scope_profile=${scopeProfile ?? "none"}).${writableNamespacesHint(space)}`;
}

export function checkNamespaceWrite(
	ctx: OAuthContext | undefined,
	namespace: string,
): string | null {
	if (!ctx) return NO_CONTEXT_REFUSAL;
	if (isMasterScope(ctx)) return null;
	if (checkNamespacePrefix(ctx.namespaceWritePrefixes, namespace)) return null;
	// The seat's own agent namespace by its verified agent ID (see ownNamespacesOf).
	if (checkOwnNamespaces(ctx, namespace)) return null;
	const space: WriteSpace = {
		writePrefixes: ctx.namespaceWritePrefixes,
		ownAgentNamespace: ctx.ownAgentNamespace,
		ownProjectNamespace: ctx.ownProjectNamespace,
		principal: ctx.principal,
	};
	return `Forbidden: namespace='${namespace}' is not writable by scope_profile=${ctx.scopeProfile}.${writableNamespacesHint(space)}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Clerk JWT verification — JWKS cache with 10-min TTL
//
// Architectural choice: Option A (direct Clerk JWT verification here) over
// Option B (DCR→Clerk join via Convex query). Rationale: Clerk JWTs are
// self-contained — no extra Convex round-trip needed. Option B would only be
// required if DCR clients were the sole entry point, which they are not.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The Clerk frontend API domain of THIS deployment, from the environment or null.
 * No default: a built-in domain would be the dev instance, and a deployment that
 * forgot CLERK_DOMAIN would verify tokens against the wrong Clerk instance instead
 * of refusing. Read per call (not at import) so the refusal tracks the live env.
 */
export function resolveClerkDomain(
	env: Record<string, string | undefined> = process.env,
): string | null {
	const domain = (env.CLERK_DOMAIN ?? "").trim();
	if (domain === "") return null;
	try {
		const u = new URL(domain);
		if (u.protocol !== "https:" && u.protocol !== "http:") return null;
	} catch {
		return null;
	}
	return domain;
}

// Expected `aud` claim for Clerk session JWTs accepted at this call site.
// Default "convex" mirrors convex/auth.config.ts (`applicationID: "convex"`)
// and src/serviceAccountAuth.ts's CLERK_JWT_TEMPLATE default ("convex") — the
// verified token here is forwarded verbatim to Convex as `clerkJwt` below,
// and Convex's own auth.config already requires aud === "convex", so binding
// the same value here (Critical Rule 14 element 5: aud + iss binding) closes
// the cross-tenant/cross-resource replay gap without rejecting any token a
// correctly-configured Clerk "convex" JWT template mints.
//
// `||`, not `??`: an empty value must mean the default, because jose skips the
// audience comparison when the expected audience is an empty string. Read
// directly, not through setting(): backend-doctor R-34 must see a non-empty
// audience here. The setting stays declared in settings.ts.
const CLERK_JWT_AUDIENCE = process.env.CLERK_JWT_AUDIENCE || "convex";

// Lazy singleton per domain — createRemoteJWKSet caches JWKS in-process (10-min TTL).
let _clerkJwks: {
	domain: string;
	jwks: ReturnType<typeof createRemoteJWKSet>;
} | null = null;
function clerkJwks(domain: string): ReturnType<typeof createRemoteJWKSet> {
	if (_clerkJwks?.domain !== domain) {
		_clerkJwks = {
			domain,
			jwks: createRemoteJWKSet(new URL(`${domain}/.well-known/jwks.json`), {
				cacheMaxAge: 10 * 60 * 1000,
				// S-13: a declared time budget on the JWKS request.
				timeoutDuration: UPSTREAM_TIMEOUT_MS,
			}),
		};
	}
	return _clerkJwks.jwks;
}

type ClerkPayload = { sub: string; org_id: string; exp: number };

/**
 * Discriminated result of {@link tryVerifyClerkJwt}. Three outcomes, not two:
 * the prior shape (`ClerkPayload | null`) collapsed "this is not a Clerk JWT
 * at all" (bad signature / wrong issuer / wrong audience / expired) and
 * "this IS a JWKS-verified Clerk JWT but carries no org_id claim" into the
 * SAME `null` — a genuinely-authenticated, pre-organisation human became
 * indistinguishable from an attacker presenting noise, and both fell through
 * to the exact same generic terminal 401. Property 4 (public-write-boundary
 * delivery): a caller with no organisation gets a TYPED refusal, never a
 * throw and never folded into that generic 401.
 *   - `{ ok: true, ... }`        — verified AND carries an org_id claim.
 *   - `{ ok: false, reason: "not-clerk" }` — signature/issuer/audience/exp
 *     failed verification, OR `sub`/`exp` themselves are absent from an
 *     otherwise-verified payload (session-token shape violation) — genuinely
 *     "try the next auth layer", never a Clerk-authenticated caller.
 *   - `{ ok: false, reason: "no-org" }` — JWKS verification SUCCEEDED (this
 *     IS the caller's own Clerk identity) but the session carries no org_id
 *     (a personal-session token, not an org-session token).
 */
export type ClerkJwtResult =
	| ({ ok: true } & ClerkPayload)
	| { ok: false; reason: "not-clerk" }
	| { ok: false; reason: "no-org" }
	| { ok: false; reason: "not-configured" };

/**
 * Attempts to verify `token` as a Clerk JWT.
 * Returns the relevant claims on success, a typed `no-org` result when the
 * signature verifies but no org_id claim is present, or a typed `not-clerk`
 * result when the token fails Clerk JWKS verification outright (wrong
 * issuer, bad signature, expired) or lacks the base session-token shape
 * (`sub`/`exp`).
 * Never throws — failures are treated as "not a Clerk token, try next layer"
 * (`not-clerk`) or "typed refusal" (`no-org`), the caller (bearerAuthMiddleware)
 * decides what each means.
 *
 * CASING CLASSIFICATION (enumeration item, symmetric-casing sweep, PR #1230):
 * `payload.org_id` here is read from the RAW `jwtVerify()` output — Clerk's
 * OWN native JWT payload, verified directly against Clerk's JWKS in this
 * function, BEFORE any Convex OIDC identity mapping exists. This is a
 * DIFFERENT claim source than `convex/lib/auth.ts`'s `withOrgScope`, which
 * reads `ctx.auth.getUserIdentity()` — a Convex-mapped OIDC identity object
 * whose custom-claim casing depends on Convex's provider configuration
 * (hence that code's `organizationSlug ?? org_slug` fallback chain).
 *
 * Clerk's own session-token specification fixes the organization-context
 * claims as snake_case unconditionally: `org_id` / `org_slug` / `org_role`
 * (https://clerk.com/docs/backend-requests/resources/session-tokens —
 * "Claims for JWT templates" / default session-claims shape). A custom JWT
 * template COULD rename the claim key entirely (a template author's own
 * choice, e.g. to `orgId`), but that is a template-level identifier swap
 * requiring its own explicit adoption, not a spontaneous camelCase variant
 * of the SAME claim arriving at this raw, template-fixed layer. Verdict:
 * DOCUMENTED-NOT-A-DEFECT — no camelCase fallback is added here; this is a
 * different claim source than the OIDC-identity casing class this sweep
 * otherwise closes (see `convex/lib/auth.ts` §withOrgScope for the class
 * that DOES require the fallback).
 */
async function tryVerifyClerkJwt(token: string): Promise<ClerkJwtResult> {
	// `not-configured`: CLERK_DOMAIN is unset/blank/not a URL. Nothing is fetched
	// and nothing is verified: there is no instance to verify against.
	const clerkDomain = resolveClerkDomain();
	if (clerkDomain === null) return { ok: false, reason: "not-configured" };
	try {
		const { payload } = await jwtVerify(token, clerkJwks(clerkDomain), {
			issuer: clerkDomain,
			audience: CLERK_JWT_AUDIENCE,
		});
		// Verification succeeded — this IS the caller's own Clerk identity.
		// `sub`/`exp` absence here would be a session-token shape violation
		// (not the org concern this function types), so it is still
		// "not-clerk" (try next layer) rather than "no-org".
		const sub = payload.sub;
		const exp = payload.exp;
		if (!sub || !exp) return { ok: false, reason: "not-clerk" };
		// Org-session JWTs carry org_id; personal-session JWTs do not. See the
		// CASING CLASSIFICATION doc comment above this function — no
		// camelCase fallback: this raw Clerk-JWKS-verified payload is not the
		// Convex OIDC identity mapping the sibling withOrgScope fallback
		// exists for.
		const orgId = payload.org_id as string | undefined;
		if (!orgId) return { ok: false, reason: "no-org" };
		return { ok: true, sub, org_id: orgId, exp };
	} catch {
		// Not a valid Clerk JWT (bad signature / wrong issuer / wrong
		// audience / expired) — fall through to next auth layer.
		return { ok: false, reason: "not-clerk" };
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Auth middleware
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// Actor resolution — the acting AGENT, resolved once, at this boundary
// ─────────────────────────────────────────────────────────────────────────────

// Shape returned by agentCredentials:resolveAgentCredential
type ResolvedAgentLookup = {
	orgSlug: string;
	agentName: string;
	/** The agents ROW id. Absent from a Convex that predates it. */
	agentId?: string;
	/** The agent's organisation's permanent Clerk org ID. Additive; absent from a Convex that predates it. */
	orgId?: string;
} | null;

type ActorResolution =
	| { ok: true; actor: OAuthContext["actor"] }
	| { ok: false; status: 401 | 403; error: string };

/**
 * The reason code a Convex RBAC_DENIED refusal carries in its trailing JSON
 * (`{"registration":...,"reason":"owner-missing"}`), or null. Accepts only a plain
 * kebab-case token, so nothing but a code can reach a client body.
 */
function refusalReasonCode(data: string): string | null {
	const match = /"reason"\s*:\s*"([a-z][a-z0-9-]{0,63})"\s*\}\s*$/.exec(data);
	return match === null ? null : match[1];
}

/**
 * resolveActorFromRequest — turns the per-agent credential presented in
 * {@link AGENT_CREDENTIAL_HEADER} into the acting agent, or REFUSES.
 *
 * KEY INTO THE JOIN (http-boundary-derives-from-principal.md): the ONLY input
 * is the presented secret. The (orgSlug, agentName) that comes back is derived
 * by Convex from which `agent_credentials` row's hash matched
 * (`resolveAgentOfPresentedSecret`); no name a caller typed participates. The
 * secret is never logged and never stored on the context.
 *
 * REFUSE, never default:
 *   - header absent            → no actor (an org-only caller). Not a refusal
 *                                here: every acting-name surface refuses a
 *                                non-master claim without one (decideActingClaim).
 *   - header present but empty → 401. A malformed credential is not absence.
 *   - lookup throws            → 401. A failure is a DENY, never a fall-through
 *                                to the org-only grant the caller already holds.
 *   - lookup misses            → 401 (unknown / rotated-out / inactive agent —
 *                                the Convex core returns null for all three).
 *   - resolved org ≠ the verified principal's org → 403 ORG_MISMATCH. A
 *     same-named agent of ANOTHER tenant never rides this caller's session.
 *     A non-master caller whose principal org cannot be established cannot be
 *     bound and is refused rather than trusted.
 */
async function resolveActorFromRequest(
	c: Context,
	principal: { isMaster: boolean; orgSlug: string | null },
): Promise<ActorResolution> {
	const presented = c.req.header(AGENT_CREDENTIAL_HEADER);
	if (presented === undefined) return { ok: true, actor: undefined };
	if (presented.trim() === "") {
		return {
			ok: false,
			status: 401,
			error: `AGENT_CREDENTIAL_INVALID: header ${AGENT_CREDENTIAL_HEADER} is present but empty`,
		};
	}

	let resolved: ResolvedAgentLookup = null;
	try {
		resolved = (await internalClient().query(
			// biome-ignore lint/suspicious/noExplicitAny: Convex string API
			"agentCredentials:resolveAgentCredential" as any,
			{ presentedSecret: presented.trim() },
		)) as ResolvedAgentLookup;
	} catch (err: unknown) {
		// The door RAISES `RBAC_DENIED` (data carries reason + registration) for a
		// wrong or empty secret — a REFUSAL, not a lookup failure. Say so.
		const data = (err as { data?: unknown } | null)?.data;
		if (
			typeof data === "string" &&
			data.startsWith("RBAC_DENIED") &&
			data.includes("agentCredentials:resolveAgentCredential")
		) {
			// Name the Convex reason code when the data carries one, and ONLY the code:
			// a plain kebab-case token, never the registration, an id or free text.
			const reason = refusalReasonCode(data);
			return {
				ok: false,
				status: 401,
				error:
					`AGENT_CREDENTIAL_INVALID${reason === null ? "" : ` (${reason})`}: ` +
					"the presented agent credential is not " +
					"accepted (unknown, rotated out, inactive agent, or an agent with no " +
					"live member owner)",
			};
		}
		const message = err instanceof Error ? err.message : String(err);
		console.error("[auth] agent credential lookup failed:", message);
		return {
			ok: false,
			status: 401,
			error:
				"AGENT_CREDENTIAL_LOOKUP_FAILED: the presented agent credential " +
				"could not be verified — refusing rather than proceeding as an org-only caller",
		};
	}

	if (
		!resolved ||
		typeof resolved.orgSlug !== "string" ||
		typeof resolved.agentName !== "string"
	) {
		return {
			ok: false,
			status: 401,
			error:
				"AGENT_CREDENTIAL_INVALID: the presented agent credential does not " +
				"resolve to an active agent",
		};
	}

	if (!principal.isMaster && resolved.orgSlug !== principal.orgSlug) {
		return {
			ok: false,
			status: 403,
			error:
				`ORG_MISMATCH: the presented agent credential belongs to agent "${resolved.agentName}" ` +
				"of a different organisation than the session it was presented with",
		};
	}

	return {
		ok: true,
		actor: {
			orgSlug: resolved.orgSlug,
			agentName: resolved.agentName,
			...(typeof resolved.agentId === "string" && resolved.agentId !== ""
				? { agentId: resolved.agentId }
				: {}),
			...(typeof resolved.orgId === "string" && resolved.orgId !== ""
				? { orgId: resolved.orgId }
				: {}),
		},
	};
}

export function bearerAuthMiddleware(): MiddlewareHandler {
	return async (c: Context, next: Next) => {
		// MCP spec §"Protected Resource Metadata Discovery Requirements" + RFC 6750 §3 —
		// the param MUST be `resource_metadata=` (not `resource=`). Claude.ai's OAuth
		// connector looks for `resource_metadata=` to bootstrap PRM discovery; with
		// `resource=` the entire DCR chain breaks before any token is issued.
		//
		// Root cause of a Self-host BLOCKER: a hardcoded fallback to the
		// VantagePeers Cloud production URL ("vantage-peers-production.up.railway.app")
		// meant Self-host deploys that forgot PUBLIC_BASE_URL silently advertised
		// Sigma's PRM endpoint, breaking every Self-host customer's DCR chain with
		// `invalid_client`. Fix: derive from the incoming request (RFC 8414 §2 —
		// issuer MUST be the URL the client used). Fall back to PUBLIC_BASE_URL env
		// only if Host header is absent (curl smoke). Fail closed if neither is set.
		const host = c.req.header("host");
		const xfProto = c.req.header("x-forwarded-proto");
		const proto =
			xfProto ??
			(host?.startsWith("localhost") || host?.startsWith("127.")
				? "http"
				: "https");
		const publicBaseUrl = host
			? `${proto}://${host}`
			: (setting("PUBLIC_BASE_URL") ?? null);
		if (!publicBaseUrl) {
			return c.json(
				{
					error:
						"Server misconfigured: cannot determine public base URL (no Host header and PUBLIC_BASE_URL env var unset).",
				},
				500,
			);
		}
		// RFC 9728 §3.1 path-inserted metadata URL for the /mcp resource — the
		// only route this middleware guards (server-http.ts serves both forms).
		const wwwAuthHeader = `Bearer resource_metadata="${publicBaseUrl}/.well-known/oauth-protected-resource/mcp"`;

		// THE one place the acting agent is resolved. Every branch that attaches
		// an oauthContext below ends here — no branch sets the context itself, and
		// no tool resolves an identity of its own. Returns the refusal Response,
		// or undefined after the request has been passed on.
		const attachContextAndProceed = async (
			base: OAuthContext,
			principalOrgSlug: string | null,
		): Promise<Response | undefined> => {
			const resolution = await resolveActorFromRequest(c, {
				isMaster: base.isMaster,
				orgSlug: principalOrgSlug,
			});
			if (!resolution.ok) {
				c.header("WWW-Authenticate", wwwAuthHeader);
				return c.json({ error: resolution.error }, resolution.status);
			}
			const withActor = resolution.actor
				? { ...base, actor: resolution.actor }
				: base;
			c.set("oauthContext", {
				...withActor,
				// The agent ID this path verified: the credential Convex resolved (also a
				// person's resolved personal agent), else the seat stamp. The actor's org
				// was judged where it was resolved (a credential of another org is a 403
				// in resolveActorFromRequest); no local comparison here.
				...ownNamespacesOf(
					withActor.actor?.agentId ?? seatAgentOf(withActor)?.agentId,
					principalOrgSlug,
				),
			});
			await next();
			return undefined;
		};

		const authHeader = c.req.header("Authorization");

		if (!authHeader?.startsWith("Bearer ")) {
			c.header("WWW-Authenticate", wwwAuthHeader);
			return c.json(
				{ error: "Missing Authorization header. Expected: Bearer <token>" },
				401,
			);
		}

		const token = authHeader.slice("Bearer ".length).trim();

		if (!token) {
			c.header("WWW-Authenticate", wwwAuthHeader);
			return c.json({ error: "Empty bearer token" }, 401);
		}

		// ── (1) Master-token shortcut — admin / backward-compat path ────────────
		// Use the constant-time comparator from @vantageos/cloud-identity (the
		// SAME one masterOnlyMiddleware uses below) instead of a plain
		// `token === masterToken` string compare, which is timing-variant and
		// leaks the secret one byte at a time. One secret, one comparator.
		const masterToken = setting("BEARER_SECRET_MASTER");
		const masterCheck = masterToken
			? await validateMasterBearer(authHeader, masterToken)
			: ({ ok: false, error: "malformed" } as const);
		if (masterCheck.ok) {
			const internalUrl = setting("CONVEX_URL_INTERNAL");
			if (!internalUrl) {
				console.error(
					"[auth] CONVEX_URL_INTERNAL not set — cannot route master token",
				);
				return c.json(
					{ error: "Server misconfigured: internal deployment URL missing" },
					500,
				);
			}
			c.set("tenant", {
				tenantName: "master",
				convexUrl: internalUrl,
			});
			return await attachContextAndProceed(
				{
					clientId: "master",
					userId: "master",
					scopes: ["vantage:read", "vantage:write"],
					scopeProfile: "master",
					fromAllowList: ["*"],
					namespaceReadPrefixes: ["*"],
					namespaceWritePrefixes: ["*"],
					expiresAt: Date.now() + 3600 * 1000,
					isMaster: true,
					viaMasterBearer: true,
				},
				null,
			);
		}

		// Hash client-side so raw token never hits Convex
		const tokenHash = await sha256Hex(token);

		// ── (2) OAuth scoped access token — check oauth_access_tokens ───────────
		// The bearer is judged by @vantageos/cloud-identity `validatePresentedBearer`
		// (header parse, digest, constant-time digest compare, revoked / expired
		// refusal collapsed to one answer). This server supplies the one indexed read
		// by digest; the row it returns names the AGENT BY ID (`seatAgent.agentId`),
		// which the package reports as the identity's agent presence.
		const lookup: { found: OAuthLookupResult } = { found: null };
		const presented = await validatePresentedBearer(authHeader, {
			lookupBySecretHash: async (digest) => {
				try {
					lookup.found = (await internalClient().query(
						// biome-ignore lint/suspicious/noExplicitAny: Convex string API
						"oauth:getAccessTokenByHash" as any,
						{ tokenHash: digest },
					)) as OAuthLookupResult;
				} catch (err: unknown) {
					// A failed lookup is a refusal (fail closed): the error is rethrown to
					// the package validator, which answers the caller with an invalid-token
					// refusal. It never falls through to a populated default.
					const message = err instanceof Error ? err.message : String(err);
					console.warn("[auth] OAuth lookup skipped:", message);
					throw err;
				}
				const row = lookup.found;
				if (!row) return null;
				return {
					tenantId: row.clerkOrgSlug ?? `profile:${row.scopeProfile}`,
					secretHash: digest,
					agentId: row.seatAgent?.agentId ?? null,
					expiresAt: row.expiresAt,
					scopes: row.scopes,
				};
			},
		});
		const oauth: OAuthLookupResult = presented.ok ? lookup.found : null;

		if (oauth) {
			const internalUrl = setting("CONVEX_URL_INTERNAL");
			if (!internalUrl) {
				console.error(
					"[auth] CONVEX_URL_INTERNAL not set — cannot route OAuth token",
				);
				return c.json(
					{ error: "Server misconfigured: internal deployment URL missing" },
					500,
				);
			}
			c.set("tenant", {
				tenantName: `oauth:${oauth.clientId}`,
				convexUrl: internalUrl,
			});
			// The token row's snapshotted org (`clerkOrgSlug`) is the principal's
			// org for binding an agent credential; an unattached profile has none,
			// so a credential presented with it cannot be bound and is refused.
			// A person that designates one agent acts as it (see personalActorOf).
			const personalActor = personalActorOf(oauth);
			return await attachContextAndProceed(
				{
					...oauth,
					isMaster: false,
					accessTokenHash: tokenHash,
					...(personalActor !== undefined ? { actor: personalActor } : {}),
				},
				oauth.clerkOrgSlug ?? null,
			);
		}

		// ── (2.5) Clerk JWT — org-authority-from-mapping scoped access ──────────
		// Verify against Clerk JWKS. On success, the verified (sub, org_id) pair
		// is resolved against `client_org_mapping` (the SAME principal join, by permanent Clerk org id,
		// convex/lib/auth.ts's `withOrgScope` uses, exposed here via the public
		// `clientOrgMapping:getByClerkOrgId` query — see convex/clientOrgMapping.ts)
		// so a registered/anonymous client can never widen what the mapping
		// grants. Falls through silently if the token is not a valid Clerk JWT.
		//
		// PATH B REWIRE: this branch used
		// to hardcode scopeProfile="team-member", fromAllowList=[] regardless of
		// which org the verified JWT carried ("two authorities, one wins
		// silently" — the mapping was consulted nowhere on this path). The fix
		// below makes `client_org_mapping` the ONLY source of authority: no
		// mapping row, or an inactive one, REFUSES outright rather than falling
		// back to a populated default.
		const clerkVerification = await tryVerifyClerkJwt(token);

		// CLERK_DOMAIN unset: this layer cannot verify anything. Refuse with a
		// named reason (never verify against a built-in instance). The layers
		// above (master, OAuth access token) are unaffected.
		if (
			!clerkVerification.ok &&
			clerkVerification.reason === "not-configured"
		) {
			c.header("WWW-Authenticate", wwwAuthHeader);
			return c.json(
				{
					error:
						"CLERK_DOMAIN_NOT_CONFIGURED: this deployment has no CLERK_DOMAIN " +
						"set, so Clerk JWTs cannot be verified. The operator must set " +
						"CLERK_DOMAIN to the Clerk frontend API URL of this environment.",
				},
				401,
			);
		}

		// Property 4 (public-write-boundary delivery) — TYPED refusal for a
		// verified-but-org-less Clerk identity. This is NOT the same case as
		// "not a Clerk JWT at all" below: the signature/issuer/audience
		// verified successfully, so this genuinely IS the caller's own
		// identity — it just has no organisation yet (a personal-session
		// token). Folding this into the generic terminal 401 would make a
		// correctly-authenticated, pre-organisation human indistinguishable
		// from an attacker presenting a garbage bearer value. REFUSE here,
		// distinctly, rather than falling through — there is no "next auth
		// layer" that accepts a Clerk JWT, so falling through would only
		// reach the same terminal 401 anyway, but with the wrong error code.
		if (!clerkVerification.ok && clerkVerification.reason === "no-org") {
			c.header("WWW-Authenticate", wwwAuthHeader);
			return c.json(
				{
					error:
						"NO_ORGANIZATION: Clerk session has no active organization " +
						"(org_id claim absent) — select or create an organization " +
						"before using this client.",
				},
				403,
			);
		}

		if (clerkVerification.ok) {
			const clerkResult = clerkVerification;
			const internalUrl = setting("CONVEX_URL_INTERNAL");
			if (!internalUrl) {
				console.error(
					"[auth] CONVEX_URL_INTERNAL not set — cannot route Clerk JWT",
				);
				return c.json(
					{ error: "Server misconfigured: internal deployment URL missing" },
					500,
				);
			}
			// `clerkResult.org_id` — same claim source and same
			// DOCUMENTED-NOT-A-DEFECT disposition as the CASING CLASSIFICATION
			// doc comment on `tryVerifyClerkJwt` above: this is the raw,
			// template-fixed Clerk JWT claim (always snake_case org_id per
			// Clerk's session-token spec), not the Convex OIDC identity object
			// that requires the organizationId ?? org_id fallback elsewhere.
			const orgId = clerkResult.org_id;

			// Resolve authority FROM THE MAPPING — the verified org_id claim is
			// the only input; the mapping row is the only source of grants.
			// A lookup failure (query missing pre-migration, network error, etc.)
			// is treated as a DENY, never as "fall through to a default grant" —
			// fail-closed matches the (2) OAuth-lookup try/catch convention above
			// EXCEPT that a lookup failure here refuses instead of falling
			// through, because falling through on this path would mean
			// re-verifying the same JWT against layer (3)/(4), which cannot
			// happen (those layers do not accept Clerk JWTs) — a swallowed
			// error here must not silently grant.
			//
			// The key is the PERMANENT Clerk org id (`org_…`), joined through
			// `clientOrgMapping:getByClerkOrgId` — the one helper authorize.ts
			// already uses (`lookupOrgMappingByOrgId`). No slug door and no slug
			// fallback: a slug is a label, the verified id is the key (the id
			// was once handed to the slug door, which refused every client org).
			let mapping: OrgMappingById = null;
			try {
				mapping = await lookupOrgMappingByOrgId(orgId);
			} catch (err: unknown) {
				const message = err instanceof Error ? err.message : String(err);
				console.error(
					"[auth] client_org_mapping lookup failed for Clerk JWT path:",
					message,
				);
				mapping = null;
			}

			// BOUNDING GUARD (POLE DENY): no mapping row, or an inactive one, →
			// REFUSE. Never synthesize a populated default from a
			// client-registration profile — this is exactly the defect class
			// this task closes.
			if (!mapping?.isActive) {
				c.header("WWW-Authenticate", wwwAuthHeader);
				return c.json(
					{
						error: `RBAC_DENIED: org "${orgId}" not in client_org_mapping or inactive`,
					},
					403,
				);
			}

			// POLE ALLOW: the mapping grants authority — fromAllowList/scopes are
			// derived FROM THAT MAPPING, never from a hardcoded literal. Two
			// different clientIds resolving to the same (sub, org_id) reach this
			// exact branch and read the exact same mapping row, so they receive
			// identical authority (fromAllowList/scopes) by construction — there
			// is no separate "registered client" ceiling to intersect against on
			// this path (no client-registration row is consulted at all here),
			// so the resolved roster IS the mapping, exactly, never wider.
			//
			// Pi ruling (PR #1224, decision b): Path B (Clerk-JWT-as-bearer)
			// NEVER mints master. A `["*"]` mapping row KEEPS its stated roster
			// (fromAllowList/scopes below) but never derives the cross-tenant
			// isMaster bypass from org membership — an org-admin inviting a
			// member must never turn that invite into a master-minting
			// primitive. Master is reachable ONLY via the master secret
			// (requireMasterAuth) or the by-id service-account carve-out, never
			// via a Clerk identity resolved through client_org_mapping.
			// The namespace LABEL is the mapping row's own `clerkOrgSlug` (what
			// namespaces and agents are filed under), never the org id.
			const orgLabel = mapping.clerkOrgSlug;
			c.set("tenant", {
				tenantName: `clerk:${orgId}`,
				convexUrl: internalUrl,
			});
			return await attachContextAndProceed(
				{
					clientId: `dcr-clerk-${orgId}`,
					userId: clerkResult.sub,
					scopes: mapping.scopes,
					scopeProfile: "team-member",
					fromAllowList: mapping.allowedOrchestrators,
					// A Clerk session JWT is a signed-in person, so it reads the same
					// as a person's OAuth token: project/<org label> read-only, writes
					// stay team/<org label>.
					namespaceReadPrefixes: [`team/${orgLabel}`, `project/${orgLabel}`],
					namespaceWritePrefixes: [`team/${orgLabel}`],
					expiresAt: clerkResult.exp * 1000,
					isMaster: false,
					// Forward the caller's own verified Clerk JWT to Convex — see
					// OAuthContext.clerkJwt doc comment. This is the P0 fix: without
					// this, server-http.ts had no way to attach any identity to the
					// per-request Convex client for this path.
					clerkJwt: token,
					clerkOrgSlug: orgLabel,
					...(mapping.fleetWide === true
						? { orgFleetWide: true as const }
						: {}),
				},
				// The verified org_id claim — the key an agent credential's org is
				// bound to.
				orgId,
			);
		}

		// ── (terminal) No matching auth path — REFUSE ───────────────────────────
		// Two legacy bearer branches that used to sit here were removed:
		//   (3) DCR OAuth token   — oauthTokens/oauthClients tables + oauthDcr.ts
		//   (4) Legacy internal bearer — mcpTenants table + mcpTenants.ts
		// Both tables were empty on every deployment inspected before removal —
		// no live credential depended on either path. A token that reaches this
		// point matched none of (1) master, (2) OAuth scoped access token, or
		// (2.5) Clerk JWT — it is refused outright, never silently granted. This
		// mirrors the DENY discipline of every branch above: an unresolved
		// credential is a 401, not a fall-through to a populated default.
		c.header("WWW-Authenticate", wwwAuthHeader);
		return c.json({ error: "Invalid bearer token" }, 401);
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Admin-only middleware — master token ONLY
// Used to gate /admin/oauth/* endpoints.
// ─────────────────────────────────────────────────────────────────────────────

export function masterOnlyMiddleware(): MiddlewareHandler {
	return async (c: Context, next: Next) => {
		const masterToken = setting("BEARER_SECRET_MASTER");
		if (!masterToken) {
			return c.json(
				{ error: "Server misconfigured: BEARER_SECRET_MASTER not set" },
				500,
			);
		}
		// SECURITY UPGRADE (S2.3 D8): validateMasterBearer from
		// @vantageos/cloud-identity sha256-hashes both the presented token and
		// the configured master secret, then constant-time-compares the digests.
		// Replaces the previous non-constant-time `token !== masterToken`
		// string compare.
		const authHeader = c.req.header("Authorization");
		const result = await validateMasterBearer(authHeader, masterToken);
		if (!result.ok) {
			if (result.error === "missing" || result.error === "malformed") {
				return c.json({ error: "Missing Authorization header" }, 401);
			}
			// "mismatch"
			return c.json(
				{ error: "Forbidden: admin endpoints require master token" },
				403,
			);
		}
		await next();
	};
}
