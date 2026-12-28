/**
 * OAuth 2.0 server-side storage + scope enforcement helpers.
 *
 * Shipped Day 47 (mission k578zezmnqgpb6hhfvz8kmvbfs856hz6) to replace the
 * in-memory OAuth state that lived in mcp-server/server-http.ts (Day 45 MVP).
 *
 * All tokens and client secrets are stored as SHA-256 hex hashes — raw values
 * NEVER hit Convex. The raw secret is returned exactly once by the admin
 * provisioning endpoint and must be transmitted to the client out-of-band.
 *
 * Admin-only mutations (createClient, deleteClient, listClients, seed*)
 * require the caller to be the recognised service account (the MCP server's
 * own Clerk user, whose stored agents row carries its subject); see
 * `requireServiceAccount`. No secret is carried in a request argument.
 * The fleet master provisions an organisation through
 * `provisionOrganizationAsService`, gated the same way; `provisionOrganization`
 * carries the operator-admin create and the organisation-admin identity checks.
 * During the expand step a call to it that carries `callerToken` is gated as the
 * service account (the value is never read; task k1757xw9j6cc3bkgdmnhy8gh5h8k4pgy).
 */

import {
	IdentityRefusalError,
	requireOperatorAdminStanding,
	requireServiceAccountStanding,
	resolveActingPrincipal,
	resolveCallerFromClaims,
	sha256Hex,
} from "@vantageos/cloud-identity";
import { ConvexError, type Infer, type ObjectType, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internalMutation, internalQuery } from "./_generated/server";
import {
	activeDocumentClientDenial,
	denialKey,
	documentClientRow,
	hostOfClientId,
	isDocumentClientDenied,
	registrableDomainOf,
} from "./lib/documentClientDenial";
import { mutation, query } from "./lib/functions";
import { anonymousRefusal } from "./lib/agentIdentity";
import {
	orgByIdLookups,
	orgByIdPrincipalLookups,
} from "./lib/orgIdLookups";
import { normalizeOrchestratorId } from "./_helpers/normalizeOrchestratorId";
import {
	lookupOrgMapping,
	ORG_ADMIN_ROLES,
	refusalError,
	requireOperatorAdminToCreateOrg,
	requireResolvedCaller,
	resolveOperatorAdmin,
	requireOrgAdmin,
	withOrgScope,
} from "./lib/auth";
import { isHumanActorName } from "./lib/humanActor";
import { wireIdentityRefusal } from "./lib/identityRefusalWire";
import {
	ownerMembershipLookups,
	personPrincipalLookups,
} from "./lib/actingPrincipal";
import { liveSeatAgent, resolveSeatAgent } from "./lib/seatAgent";
import {
	mintNarrowsProfile,
	personTokenRights,
	profileTokenRights,
} from "./lib/tokenRights";
import { isAgentOnScopeRoster } from "./lib/missionActors";
import { personalAgentOfToken } from "./lib/personalAgent";
import { personRefreshFamilyMaxMs } from "./lib/personRefreshConfig";
import { agentChoicesFor, applyAgentChoice } from "./lib/personalAgentChoice";
import { requireId } from "./lib/ids";
import { DEFAULT_MEMBER_SCOPES } from "./lib/memberScopes";
import { upsertAdminMembership } from "./orgMembership";
import {
	recordRequestOrganisation,
	requireRequestAwaitingSetUp,
} from "./organizationRequests";
import { clerkOrgIdForSlug, CLERK_ORG_ID_PATTERN, CLERK_SLUG_COLUMNS, type OrgStamp, orgStampOrNull, requireOrgStamp } from "./lib/orgClerkId";
import { refuseClaimlessServiceAccount } from "./lib/taskDoorClaim";
import { hasFleetStanding } from "./lib/fleetStanding";

// ─────────────────────────────────────────────────────────────────────────────
// Shared auth helper — service-account identity gate for the OAuth admin and
// token-minting registrations
//
// Fourteen public registrations in this module (seedDefaultProfiles,
// createClient, listClients, deleteClient, patchClientScopeAndRefreshTokens,
// revokeAccessTokensOnly, createAuthorizationCode, createAccessToken,
// createRefreshToken, patchScopeProfileEmergency, and the four protocol steps
// registerPublicClient, consumeAuthorizationCode, getAccessTokenByHash,
// getRefreshTokenByHash) authorise their caller by IDENTITY (ten of them used
// to carry a shared secret in the request body; the four protocol steps used
// to authorise no one): the caller must resolve, through `withOrgScope`, to the
// recognised service account -- the MCP server's own Clerk user, whose `agents`
// row the operator org's mapping names (`serviceAccountAgentId`) and carries the
// verified subject as `authSubject` (convex/lib/serviceAccount.ts, judged by
// @vantageos/cloud-identity). The id lives in data; no environment variable
// decides it. `withOrgScope` is called WITHOUT `allowNoIdentityMaster`, so an
// anonymous caller resolves to no scope at all and is refused here.
//
// The registrations stay PUBLIC on purpose: the MCP server reaches Convex
// through a ConvexHttpClient carrying a service-account JWT, which cannot call
// an `internal.*` function. The refusal, not the registration kind, is what
// keeps every other caller out.
//
// Returns the SHA-256 hex of the verified caller's identity, for the audit
// rows that record an actor (`actorTokenHash`). Nothing secret is hashed: the
// caller's user id is an identifier, and the raw value is never stored.
// ─────────────────────────────────────────────────────────────────────────────

// What the audit log records as the actor when the fleet master (the service
// account) provisioned: a fixed label. The value predates the move to identity
// and is kept so existing audit rows stay comparable.
const MASTER_ACTOR_LABEL = "credential:master-bearer";

// A caller that could not be resolved to any scope. The package judges it as
// "refused" and raises its own refusal naming the door.
const UNRESOLVED_SCOPE = { refused: true } as const;

async function requireServiceAccount(
	ctx: QueryCtx | MutationCtx,
	registration: string,
): Promise<string> {
	let scope: Awaited<ReturnType<typeof withOrgScope>> | typeof UNRESOLVED_SCOPE;
	try {
		scope = await withOrgScope(ctx);
	} catch (err: unknown) {
		// withOrgScope refuses a signed-in caller with no organisation, or with an
		// unmapped one, and a subject that names the service account but is not
		// admitted by the stored rows, by raising. That caller has no scope: the
		// package's gate refuses it naming THIS door. Anything that is not a
		// refusal (an infrastructure failure) is not swallowed.
		if (!(err instanceof ConvexError)) throw err;
		scope = UNRESOLVED_SCOPE;
	}
	// The door is the fleet SERVICE ACCOUNT, not "any master": an operator-org
	// admin is a human master (masterSource "operator-admin") and must not mint
	// access tokens or read the client registry. WHO the service account is, is
	// decided by @vantageos/cloud-identity (`requireServiceAccountStanding`) over
	// the grant `withOrgScope` made from the stored service-account rows
	// (convex/lib/serviceAccount.ts), never from an environment variable. Its
	// refusal (code, reason, door) is relayed to the wire unchanged.
	try {
		requireServiceAccountStanding(scope, registration);
	} catch (err: unknown) {
		throw wireIdentityRefusal(err);
	}
	return await sha256Hex(`identity:${(scope as { userId: string }).userId}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Scope profile shape
// ─────────────────────────────────────────────────────────────────────────────

const scopeProfileShape = v.object({
	profileId: v.string(),
	description: v.string(),
	fromAllowList: v.array(v.string()),
	namespaceReadPrefixes: v.array(v.string()),
	namespaceWritePrefixes: v.array(v.string()),
	clerkOrgSlug: v.optional(v.string()),
	selfRegistrable: v.optional(v.boolean()),
});

// ─────────────────────────────────────────────────────────────────────────────
// seedDefaultProfiles — service account only, idempotent, UPSERT semantics
// S3.4 B4 (catalog-SSOT doctrine): when a persisted row drifts from the
// catalog seed (description / fromAllowList / namespaceReadPrefixes /
// namespaceWritePrefixes), patch the differing fields in-place and write an
// `oauth_audit_log` entry with eventType=`seed_upsert` capturing before/after.
// When the persisted row already matches the catalog, the row is a true no-op
// (no DB write, no audit log). When no row exists, the seed is inserted.
//
// Rows present in the DB but NOT in the catalog (operator-created profiles,
// post-D9 rename survivors) are PRESERVED — this seed mutation is never
// destructive. This obsoletes the bespoke catalog-drift migration pattern
// that used to be needed for catalog edits.
//
// Return shape: `{ inserted, updated, skipped }` arrays of profileId strings.
// The service account preserves the full-access semantics of the former master path.
// ─────────────────────────────────────────────────────────────────────────────

export const seedDefaultProfiles = mutation({
	args: {},
	returns: v.object({
		inserted: v.array(v.string()),
		updated: v.array(v.string()),
		skipped: v.array(v.string()),
	}),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("oauth:seedDefaultProfiles", …) at mcp-server/server-http.ts:1280 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		const actorTokenHash = await requireServiceAccount(
			ctx,
			"oauth:seedDefaultProfiles",
		);

		// Only GENERIC profiles live in code (full-admin, deny-by-default
		// template, anonymous read-only). Client-specific profiles are DATA rows
		// in `oauth_scope_profiles`, written by an operator migration
		// (`migrations/seed_client_scope_profiles`) or `upsertScopeProfile`, and
		// are preserved by this seed (it never touches rows outside this list).
		const defaults = [
			{
				profileId: "master",
				description: "Full admin access — reserved for Pi and internal ops.",
				fromAllowList: ["*"],
				namespaceReadPrefixes: ["*"],
				namespaceWritePrefixes: ["*"],
			},
			{
				profileId: "client-generic",
				description:
					"Deny-by-default template for new clients. MUST be overridden before issuing tokens.",
				fromAllowList: [],
				namespaceReadPrefixes: [],
				namespaceWritePrefixes: [],
				// SECURITY: this is the ONLY profile DEFAULT_PUBLIC_DCR_PROFILE
				// (mcp-server/server-http.ts) ever requests on behalf of an
				// anonymous DCR client, and it grants nothing (empty
				// fromAllowList/prefixes) — safe to flag self-registrable in the
				// catalog itself so the seed closes the post-deploy window
				// without requiring a separate operator mutation on a fresh
				// deploy (see setProfileSelfRegistrable for the retrofit path on
				// an ALREADY-seeded row).
				selfRegistrable: true,
			},
			{
				// Day 88: minimum-read scope profile for self-registered (DCR) clients
				// that need to read PUBLIC global state without any tenant or
				// orchestrator-owned data. Used by Claude.ai "Add custom integration"
				// auto-discovery path so anonymous clients cannot reach cross-tenant
				// namespaces. Write is empty (deny). fromAllowList="external" tags
				// the impersonation source for audit trails.
				profileId: "public-readonly",
				description:
					"Minimum-read scope for anonymous DCR clients — read global/* only, no write, no tenant access.",
				fromAllowList: ["external"],
				// "global" matches both the exact namespace and any nested global/X
				// per the checkNamespacePrefix slash-boundary rule in mcp-server/auth.ts.
				// This is the "global/*" intent expressed in prefix form (no glob support).
				namespaceReadPrefixes: ["global"],
				namespaceWritePrefixes: [],
				// SECURITY: same reasoning as client-generic above — explicitly
				// named "anonymous DCR clients" in its own description and grants
				// only global/* read, so it is safe to self-register.
				selfRegistrable: true,
			},
		];

		const inserted: string[] = [];
		const updated: string[] = [];
		const skipped: string[] = [];

		const arraysEqual = (a: string[], b: string[]): boolean => {
			if (a.length !== b.length) return false;
			for (let i = 0; i < a.length; i++) {
				if (a[i] !== b[i]) return false;
			}
			return true;
		};

		for (const p of defaults) {
			const existing = await ctx.db
				.query("oauth_scope_profiles")
				.withIndex("by_profileId", (q) => q.eq("profileId", p.profileId))
				.unique();

			const now = Date.now();

			if (!existing) {
				await ctx.db.insert("oauth_scope_profiles", {
					...p,
					createdAt: now,
					updatedAt: now,
				});
				inserted.push(p.profileId);
				continue;
			}

			// Build the patch: only fields whose persisted value diverges from
			// the catalog. _creationTime + createdAt are preserved.
			const patch: Record<string, unknown> = {};
			if (existing.description !== p.description) {
				patch.description = p.description;
			}
			if (!arraysEqual(existing.fromAllowList, p.fromAllowList)) {
				patch.fromAllowList = p.fromAllowList;
			}
			if (
				!arraysEqual(existing.namespaceReadPrefixes, p.namespaceReadPrefixes)
			) {
				patch.namespaceReadPrefixes = p.namespaceReadPrefixes;
			}
			if (
				!arraysEqual(existing.namespaceWritePrefixes, p.namespaceWritePrefixes)
			) {
				patch.namespaceWritePrefixes = p.namespaceWritePrefixes;
			}
			// selfRegistrable is catalog-SSOT like every other field above: only
			// "client-generic" / "public-readonly" carry `selfRegistrable: true`
			// in `defaults`; every other entry implicitly wants `false`. A row
			// that drifted from that (an operator manually flipped a SEAT
			// profile's flag, or a stale pre-fix row) is patched back — the
			// catalog is the ceiling, never widened by drift.
			const catalogSelfRegistrable = p.selfRegistrable ?? false;
			const existingSelfRegistrable = existing.selfRegistrable ?? false;
			if (existingSelfRegistrable !== catalogSelfRegistrable) {
				patch.selfRegistrable = catalogSelfRegistrable;
			}

			if (Object.keys(patch).length === 0) {
				skipped.push(p.profileId);
				continue;
			}

			patch.updatedAt = now;
			await ctx.db.patch(existing._id, patch);

			// Audit log: capture the constrained {profileId, fromAllowList,
			// namespaceReadPrefixes, namespaceWritePrefixes} snapshots required
			// by the oauth_audit_log schema. Description drift, while patched,
			// is not part of the forensic schema and is intentionally omitted
			// from the audit row.
			const previousState = {
				profileId: existing.profileId,
				fromAllowList: existing.fromAllowList,
				namespaceReadPrefixes: existing.namespaceReadPrefixes,
				namespaceWritePrefixes: existing.namespaceWritePrefixes,
			};
			const newState = {
				profileId: p.profileId,
				fromAllowList: p.fromAllowList,
				namespaceReadPrefixes: p.namespaceReadPrefixes,
				namespaceWritePrefixes: p.namespaceWritePrefixes,
			};
			await ctx.db.insert("oauth_audit_log", {
				eventType: "seed_upsert",
				actorTokenHash,
				targetProfileId: p.profileId,
				previousState,
				newState,
				reason: "seedDefaultProfiles upsert — catalog drift patched (S3.4 B4)",
				cascadeRevokedCount: 0,
				clientsRetargeted: 0,
				createdAt: now,
			});
			updated.push(p.profileId);
		}

		return { inserted, updated, skipped };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// upsertScopeProfile — admin only, generic, idempotent, keyed UPSERT
//
// Replaces the risky `convex import --append` provisioning path for
// oauth_scope_profiles: `--append` can silently REPLACE the whole table if
// misused, wiping every sibling profile in one shot. A keyed upsert (lookup
// by `by_profileId`, patch-or-insert) cannot wipe siblings — it only ever
// touches the single targeted row.
//
// Contract:
//   - Internal: registered with internalMutation, unreachable from the public
//     API. The audit actor is a fixed label (no caller credential exists).
//   - Present  → ctx.db.patch(existing._id, { ...profile, updatedAt: now }),
//     preserving createdAt + _creationTime. Returns "updated".
//   - Absent   → ctx.db.insert(..., { ...profile, createdAt: now, updatedAt: now }).
//     Returns "inserted".
//   - Writes one oauth_audit_log row per call (eventType="scope_profile_upsert")
//     capturing before/after state, mirroring seedDefaultProfiles' discipline.
// ─────────────────────────────────────────────────────────────────────────────

export const upsertScopeProfile = internalMutation({
	args: { profile: scopeProfileShape },
	returns: v.union(v.literal("inserted"), v.literal("updated")),
	handler: async (ctx, args) => {
		const { profile } = args;
		// A profile naming an organisation is written with its permanent ID or
		// not at all. The id is derived here, never accepted from the caller
		// (scopeProfileShape has no id field). A profile naming none yields no
		// org key, so a patch leaves both stored columns as they are.
		const { clerkOrgSlug, ...profileFields } = profile;
		const orgStamp = requireOrgStamp(CLERK_SLUG_COLUMNS, clerkOrgSlug, await clerkOrgIdForSlug(ctx, clerkOrgSlug), "oauth:upsertScopeProfile");
		const now = Date.now();
		const actorTokenHash = await sha256Hex("internal:oauth:upsertScopeProfile");

		const existing = await ctx.db
			.query("oauth_scope_profiles")
			.withIndex("by_profileId", (q) => q.eq("profileId", profile.profileId))
			.unique();

		const emptyState = {
			profileId: "",
			fromAllowList: [] as string[],
			namespaceReadPrefixes: [] as string[],
			namespaceWritePrefixes: [] as string[],
		};
		const newState = {
			profileId: profile.profileId,
			fromAllowList: profile.fromAllowList,
			namespaceReadPrefixes: profile.namespaceReadPrefixes,
			namespaceWritePrefixes: profile.namespaceWritePrefixes,
		};

		if (!existing) {
			await ctx.db.insert("oauth_scope_profiles", {
				...profileFields,
				...orgStamp,
				createdAt: now,
				updatedAt: now,
			});

			await ctx.db.insert("oauth_audit_log", {
				eventType: "scope_profile_upsert",
				actorTokenHash,
				targetProfileId: profile.profileId,
				previousState: emptyState,
				newState,
				reason: `upsertScopeProfile insert — profile "${profile.profileId}" did not exist`,
				cascadeRevokedCount: 0,
				clientsRetargeted: 0,
				createdAt: now,
			});

			return "inserted" as const;
		}

		const previousState = {
			profileId: existing.profileId,
			fromAllowList: existing.fromAllowList,
			namespaceReadPrefixes: existing.namespaceReadPrefixes,
			namespaceWritePrefixes: existing.namespaceWritePrefixes,
		};

		await ctx.db.patch(existing._id, {
			...profileFields,
			...orgStamp,
			updatedAt: now,
		});

		await ctx.db.insert("oauth_audit_log", {
			eventType: "scope_profile_upsert",
			actorTokenHash,
			targetProfileId: profile.profileId,
			previousState,
			newState,
			reason: `upsertScopeProfile update — profile "${profile.profileId}" patched`,
			cascadeRevokedCount: 0,
			clientsRetargeted: 0,
			createdAt: now,
		});

		return "updated" as const;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// getScopeProfile — token-issuance path (mcp-server/server-http.ts's
// loadScopeProfile, the ONLY production caller, via internalClient() —
// the MCP server's service-account Clerk identity, which withOrgScope
// resolves to isMaster=true through the stored service-account
// carve-out).
//
// SECURITY: this query used to be reachable by ANY anonymous caller holding
// the deployment URL and disclosed a profile's `fromAllowList` +
// `namespaceReadPrefixes`/`namespaceWritePrefixes` to anyone who asked, by
// profileId, with no auth check at all. Per-seat profiles minted by
// `provisionOrganization` are named `<seat>-<org>`, so an anonymous caller
// could enumerate an organisation's seats and namespaces simply by guessing
// (or brute-forcing) profileId strings. It now resolves the CALLER via
// `withOrgScope` and refuses (RBAC_DENIED) any caller that does not resolve
// to master scope — the same refusal shape #1317 applied to
// `getClientByClientId`.
//
// Org-scoped (non-master) callers are refused ENTIRELY rather than narrowed
// to "their own org's profiles": no real org-scoped caller of this query
// exists today (the only production caller is the MCP server's service
// account, which always resolves isMaster=true), so there is nothing to
// narrow FOR — adding an org-scoped read path here would open a surface
// with zero legitimate consumers, exactly the anti-pattern #1317 rejected
// for `getClientByClientId`. If a real org-scoped consumer is ever added,
// it must derive its own org's profiles via `clerkOrgSlug` equality (never
// widen this refusal implicitly).
// ─────────────────────────────────────────────────────────────────────────────

export const getScopeProfile = query({
	args: { profileId: v.string() },
	returns: v.union(scopeProfileShape, v.null()),
	handler: async (ctx, args) => {
		// isolation-contract: no reactive subscriber exists — enumerated at /root/coding/vantage-peers-dashboard@71da625 with `grep -rn 'api\.oauth\.getScopeProfile' --include=*.tsx --include=*.ts app components hooks lib contexts providers` -> 0 matches. Only the dashboard was enumerated; other callers were not individually traced. R-50 declared divergence (a claim, verified against that enumeration).
		// Anonymous and non-fleet callers may never read an OAuth scope profile's
		// fromAllowList or namespace prefixes: the service-account standing gate
		// refuses them.
		await requireServiceAccount(ctx, "oauth:getScopeProfile");

		const row = await ctx.db
			.query("oauth_scope_profiles")
			.withIndex("by_profileId", (q) => q.eq("profileId", args.profileId))
			.unique();
		if (!row) return null;
		return {
			profileId: row.profileId,
			description: row.description,
			fromAllowList: row.fromAllowList,
			namespaceReadPrefixes: row.namespaceReadPrefixes,
			namespaceWritePrefixes: row.namespaceWritePrefixes,
			...(row.clerkOrgSlug !== undefined
				? { clerkOrgSlug: row.clerkOrgSlug }
				: {}),
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// CLIENTS
// ─────────────────────────────────────────────────────────────────────────────

const clientPublicShape = v.object({
	_id: v.id("oauth_clients"),
	clientId: v.string(),
	name: v.string(),
	scopeProfile: v.string(),
	redirectUris: v.array(v.string()),
	createdAt: v.number(),
	revokedAt: v.optional(v.number()),
});

// A registered client_id is an opaque server-generated id (POST /register and
// POST /admin/oauth/clients both use crypto.randomUUID()). A URL-shaped one would
// shadow a Client ID Metadata Document URL: the MCP looks a registered row up
// BEFORE it treats a URL as a document, so a registered "https://app.example.com/..."
// would capture that client. Both doors refuse it, whoever calls them.
function refuseUrlShapedClientId(clientId: string): void {
	// Leading whitespace, control and format characters (U+0001, U+200B...) and a
	// scheme the URL parser accepts without "//" (`https:/x`, `https:x`,
	// `https:\t//x`) are all URL-shaped: the check is on the scheme, not on "://".
	if (/^[\s\p{Cc}\p{Cf}]*https?:/iu.test(clientId)) {
		throw new ConvexError(
			`URL_CLIENT_ID_REFUSED: a registered client_id is never URL-shaped (it would shadow a Client ID Metadata Document) — ${JSON.stringify({ door: "oauth:registerClient" })}`,
		);
	}
}

export const createClient = mutation({
	args: {
		clientId: v.string(),
		clientSecretHash: v.string(),
		name: v.string(),
		redirectUris: v.array(v.string()),
		scopeProfile: v.string(),
		tokenEndpointAuthMethod: v.optional(v.string()),
	},
	returns: v.id("oauth_clients"),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("oauth:createClient", …) at mcp-server/server-http.ts:1163 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireServiceAccount(ctx, "oauth:createClient");
		refuseUrlShapedClientId(args.clientId);

		// Profile must exist
		const profile = await ctx.db
			.query("oauth_scope_profiles")
			.withIndex("by_profileId", (q) => q.eq("profileId", args.scopeProfile))
			.unique();
		if (!profile) {
			throw new Error(`Unknown scope_profile: ${args.scopeProfile}`);
		}

		// clientId must be unique
		const existing = await ctx.db
			.query("oauth_clients")
			.withIndex("by_clientId", (q) => q.eq("clientId", args.clientId))
			.unique();
		if (existing) {
			throw new Error(`clientId collision: ${args.clientId}`);
		}

		return await ctx.db.insert("oauth_clients", {
			clientId: args.clientId,
			clientSecretHash: args.clientSecretHash,
			name: args.name,
			redirectUris: args.redirectUris,
			scopeProfile: args.scopeProfile,
			createdAt: Date.now(),
			// RFC 7591 §2: default to confidential client_secret_basic when absent.
			tokenEndpointAuthMethod:
				args.tokenEndpointAuthMethod ?? "client_secret_basic",
		});
	},
});

function randomOpaqueHex(bytes = 32): string {
	const buf = new Uint8Array(bytes);
	crypto.getRandomValues(buf);
	return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

const RESERVED_ORCH_NAMES = new Set(["master", "*", ""]);

// SEAT_NAME_TAKEN — cross-org / fleet seat-name collision guard.
//
// `provisionOrganization` used to check orchestrator-name uniqueness only
// WITHIN one call and one clerkOrgSlug: the `seen` Set below, plus the
// per-slug `existing` row compare. Nothing consulted any OTHER org's
// already-provisioned seats before minting
// `namespaceReadPrefixes`/`namespaceWritePrefixes` =
// [`orchestrator/<name>`, `project/<slug>`] — `orchestrator/<name>` is NOT
// org-qualified, so two different orgs provisioning the SAME seat name both
// received read/write on the IDENTICAL namespace prefix (org X's admin
// could read/write org Y's `orchestrator/<name>` memories through MCP).
//
// This derives the "taken" set from EXISTING DATA — never a hand-maintained
// name list — via THREE sources:
//   - every OTHER org's `client_org_mapping.allowedOrchestrators` (this
//     also covers the operator's own fleet, once the operator's fleet is
//     itself represented as a `client_org_mapping` row with concrete
//     orchestrator names, e.g. orgKind "operator");
//   - every OTHER org's `oauth_scope_profiles.fromAllowList` (covers
//     legacy/catalog profiles seeded outside `provisionOrganization`, e.g.
//     `seedDefaultProfiles`, which may have no matching `client_org_mapping`
//     row at all);
//   - any EXISTING memory already stored in the `orchestrator/<name>`
//     namespace. The operator's fleet orchestrators (pi, sigma, eta, …)
//     write to that namespace but are not guaranteed to appear in either
//     table above — a brand-new org can never legitimately own a
//     pre-existing memory, so any hit here is taken, full stop, with no
//     "unless it's mine" carve-out (a brand-new org has no memories yet by
//     construction). Uses the `by_namespace` index (`["namespace",
//     "isLatest"]`) with `.first()` — an indexed existence probe, not a
//     scan, so it needs no bound.
// "Other" means `clerkOrgSlug !== ownSlug` — a profile/mapping with an
// undefined `clerkOrgSlug` (fleet/catalog rows) always counts as "other".
//
// EVERY comparison below is done on `normalizeOrchestratorId` (NFC +
// lowercase + trim) form, on BOTH sides — `name` is normalized once at the
// top, and every stored value read from `allowedOrchestrators`/
// `fromAllowList`/the memory namespace is normalized before comparing.
// `provisionOrganization` itself refuses to WRITE a non-canonical name (see
// `SEAT_NAME_NOT_CANONICAL` below), but legacy rows written before that
// refusal existed — or by a path outside `provisionOrganization` — may
// still hold a non-canonical name (e.g. "Sigma"), and MCP's own identity
// gates (`isInAllowList`, `convex/_helpers/normalizeOrchestratorId.ts`)
// already treat "sigma"/"Sigma"/"SIGMA" as the SAME identity. Comparing
// exact strings here would let a new org provision "SIGMA" right past an
// existing "sigma" — same namespace, same allow-list identity, different
// literal bytes.
//
// The two catalog scans below are bounded, FAIL-CLOSED reads: both source
// tables are small, catalog-scale data (one row per org / one row per
// provisioned seat) — never per-memory or per-message volume — so a bounded
// scan at this rare, admin-only provisioning path is the correct tool
// (there is no indexable "array contains" query in Convex for membership
// inside `allowedOrchestrators`/`fromAllowList`). A scan that returns
// EXACTLY the configured limit means rows beyond it were never inspected —
// silently returning "no collision" in that case would be fail-OPEN (a real
// collision past the bound goes unseen), so it throws
// `SEAT_NAME_CHECK_INCOMPLETE` instead of resolving `false`.
const SEAT_NAME_COLLISION_SCAN_LIMIT = 2000;

// Exported so tests can inject a small `scanLimit` and prove the
// fail-closed behaviour without seeding 2000+ rows.
export async function findSeatNameCollision(
	ctx: { db: MutationCtx["db"] },
	name: string,
	ownSlug: string,
	scanLimit: number = SEAT_NAME_COLLISION_SCAN_LIMIT,
): Promise<boolean> {
	const normalizedName = normalizeOrchestratorId(name);

	const mappings = await ctx.db.query("client_org_mapping").take(scanLimit);
	if (mappings.length === scanLimit) {
		throw new Error(
			`SEAT_NAME_CHECK_INCOMPLETE: client_org_mapping scan hit its ${scanLimit}-row bound before finishing — refusing to certify seat name "${name}" as free`,
		);
	}
	for (const mapping of mappings) {
		if (mapping.clerkOrgSlug === ownSlug) continue;
		if (
			mapping.allowedOrchestrators.some(
				(entry) => normalizeOrchestratorId(entry) === normalizedName,
			)
		) {
			return true;
		}
	}

	const profiles = await ctx.db.query("oauth_scope_profiles").take(scanLimit);
	if (profiles.length === scanLimit) {
		throw new Error(
			`SEAT_NAME_CHECK_INCOMPLETE: oauth_scope_profiles scan hit its ${scanLimit}-row bound before finishing — refusing to certify seat name "${name}" as free`,
		);
	}
	for (const profile of profiles) {
		if (profile.clerkOrgSlug === ownSlug) continue;
		if (
			profile.fromAllowList.some(
				(entry) => normalizeOrchestratorId(entry) === normalizedName,
			)
		) {
			return true;
		}
	}

	// Third source: any existing memory in orchestrator/<normalized name> —
	// an indexed existence probe (by_namespace), bounded by construction, no
	// scan limit needed. A brand-new org can never legitimately own a
	// pre-existing memory, so any hit here makes the name taken. The
	// namespace itself is looked up in CANONICAL form: `storeMemory` and
	// every other write path normalize the orchestrator id before writing
	// (B2 §6+§7), so a legacy `orchestrator/Sigma` namespace does not exist
	// — only `orchestrator/sigma` does, regardless of what case the caller
	// who provisioned that seat originally typed.
	// retirement-read: existence probe of a namespace (returns a boolean, never a row)
	const existingMemory = await ctx.db
		.query("memories")
		.withIndex("by_namespace", (q) =>
			q.eq("namespace", `orchestrator/${normalizedName}`),
		)
		.first();
	if (existingMemory) return true;

	return false;
}

// canCreateOrganization -- drives the dashboard "New organisation" affordance.
// Same predicate as the provisionOrganization operator-create branch
// (`resolveOperatorAdmin`, convex/lib/auth.ts); the new-slug checks do not
// apply. isolation-contract: a dashboard `useQuery` SUBSCRIBES to this read, so
// a signed-in caller (any org, no org, non-admin) is answered `{ allowed:
// false }` and NEVER a throw (R-50: a throw would crash a mounted render); only
// an ANONYMOUS caller, who has no render to crash, is refused by RAISING
// RBAC_DENIED via requireResolvedCaller. No cross-tenant data is read or leaked:
// the answer concerns the caller's own verified claims only.
export const canCreateOrganization = query({
	args: {},
	returns: v.object({ allowed: v.boolean() }),
	handler: async (ctx) => {
		// R-54: the answer is about a verified human session; no claim the service
		// account could carry changes it, so the service account is refused. Only
		// it reaches withOrgScope here: a session is judged below, as before.
		if (await hasFleetStanding(ctx, "oauth:canCreateOrganization")) {
			refuseClaimlessServiceAccount(await withOrgScope(ctx), {}, "oauth:canCreateOrganization");
		}
		if (!(await ctx.auth.getUserIdentity())) {
			requireResolvedCaller(
				await withOrgScope(ctx),
				"oauth:canCreateOrganization",
			);
			// requireResolvedCaller raises for an anonymous caller; this is
			// unreachable but keeps the contract fail-closed.
			return { allowed: false };
		}
		const verdict = await resolveOperatorAdmin(ctx);
		return { allowed: verdict.ok };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// ORGANISATION PROVISIONING. Two doors, one writer.
//
// AUTHORIZATION comes from the VERIFIED caller, never from the value of an
// argument (task k1757xw9j6cc3bkgdmnhy8gh5h8k4pgy). Each door decides the
// authority and hands it to `writeOrganization` as a value:
//   provisionOrganizationAsService  the fleet service account only.
//   provisionOrganization           operator-admin create of a new org, or the
//                                   admin of THIS org (convex/lib/auth.ts).
// ─────────────────────────────────────────────────────────────────────────────

const provisionOrganizationFields = {
	clerkOrgSlug: v.string(),
	// M4 ruling 1: the permanent Clerk org ID is REQUIRED. It is declared
	// optional only so a call without it reaches the handler and is refused by
	// a typed error naming this door (CLERK_ORG_ID_REQUIRED), instead of a bare
	// argument-validation failure. A call without it writes nothing.
	clerkOrgId: v.optional(v.string()),
	displayName: v.string(),
	orchestrators: v.array(v.object({ name: v.string() })),
	scopes: v.optional(v.array(v.string())),
	// Agents of this organisation that already exist and belong on the roster,
	// by ID (an agent is never picked up by its label; a seat name that
	// collides with an existing agent is refused).
	agentIds: v.optional(v.array(v.id("agents"))),
};

const provisionOrganizationReturns = v.object({
	clerkOrgSlug: v.string(),
	mappingId: v.id("client_org_mapping"),
	replay: v.boolean(),
	orchestrators: v.array(
		v.object({
			name: v.string(),
			profileId: v.string(),
			clientId: v.string(),
			clientSecret: v.union(v.string(), v.null()),
			accessToken: v.union(v.string(), v.null()),
			// SEAT_REFRESH_TOKEN (k1784cq353qpmw9fmn8me551qs8ev2z9): a
			// provisioned seat's OWN refresh token, minted alongside its
			// access token, same 30-day life the HTTP authorization_code
			// flow gives every other refresh token. Returned once, like
			// clientSecret/accessToken -- null on replay, never re-shown.
			refreshToken: v.union(v.string(), v.null()),
		}),
	),
});

type ProvisionAuthority =
	| { kind: "fleet-master" }
	| { kind: "operator-create"; subject: string }
	| { kind: "org-admin"; subject: string | null };

function requiredSlug(clerkOrgSlug: string): string {
	const slug = clerkOrgSlug.trim();
	if (!slug) {
		throw new Error("clerkOrgSlug is required");
	}
	return slug;
}

// Writes the organisation (idempotent replay / reserved-name refusal /
// all-or-nothing insert). It decides NO authorization: the door that calls it
// already has, and `door` names that door in the refusals raised here.
async function writeOrganization(
	ctx: MutationCtx,
	args: Omit<ObjectType<typeof provisionOrganizationFields>, "clerkOrgId">,
	clerkOrgId: string | undefined,
	slug: string,
	authority: ProvisionAuthority,
	door: string,
): Promise<Infer<typeof provisionOrganizationReturns>> {
	// orgMembership audit write (task k17a7t4a9d4hx11sgj2tcdf7kx8et4cp) —
	// only a human path (org-admin / operator create) has a VERIFIED human
	// subject to record here; the service account is not a person, so
	// nothing is written for it. See convex/orgMembership.ts's table/function
	// comments: this row is an AUDIT RECORD ONLY, never consulted by
	// `requireOrgAdmin` or any other authorization decision.
	const provisioningAdminSubject =
		authority.kind === "fleet-master" ? null : authority.subject;

	// M4 ruling 1: an organisation is keyed by its permanent Clerk org ID from
	// its first row. Refused (and nothing written) without it, or with a value
	// that is not shaped like one. Reached only after authorization, so an
	// unauthorized caller learns nothing about this requirement.
	const refuseOrgId = (code: string, reason: string, detail: string): never => {
		throw new ConvexError(
			`${code}: ${detail} -- ${JSON.stringify({ door, reason, clerkOrgSlug: slug })}`,
		);
	};
	if (clerkOrgId === undefined || clerkOrgId === "") {
		refuseOrgId(
			"CLERK_ORG_ID_REQUIRED",
			"clerk-org-id-missing",
			"clerkOrgId (the permanent Clerk org ID, org_...) is required to provision an organisation",
		);
	}
	if (clerkOrgId === undefined || !CLERK_ORG_ID_PATTERN.test(clerkOrgId)) {
		return refuseOrgId(
			"CLERK_ORG_ID_INVALID",
			"clerk-org-id-malformed",
			"clerkOrgId is not a Clerk org ID (expected org_ followed by alphanumerics)",
		);
	}

	if (args.displayName.trim().length === 0) {
		throw new Error("displayName is required");
	}
	if (args.orchestrators.length === 0) {
		throw new Error("orchestrators must be non-empty");
	}

	const names = args.orchestrators.map((o) => o.name.trim());
	const seen = new Set<string>();
	for (const name of names) {
		if (
			RESERVED_ORCH_NAMES.has(name) ||
			name.toLowerCase() === "master" ||
			isHumanActorName(name)
		) {
			throw new Error(`reserved orchestrator name: ${name}`);
		}
		// SEAT_NAME_NOT_CANONICAL — a stored seat name must already be its
		// own `normalizeOrchestratorId` form (NFC + lowercase + trim).
		// MCP's identity gates (`isInAllowList`, `listTasksGate`, etc.)
		// normalize every comparison, so a non-canonical stored name (e.g.
		// "SIGMA") is the SAME identity as its canonical form ("sigma") at
		// every read site downstream — refusing to write anything but the
		// canonical form here means the namespace this seat is granted
		// (`orchestrator/<name>`) and the identity MCP resolves for it can
		// never diverge by case or Unicode normalization form.
		const canonical = normalizeOrchestratorId(name);
		if (name !== canonical) {
			throw new Error(
				`SEAT_NAME_NOT_CANONICAL: seat name "${name}" must be provided in its canonical form "${canonical}"`,
			);
		}
		if (seen.has(canonical)) {
			throw new Error(`duplicate orchestrator name: ${name}`);
		}
		seen.add(canonical);
	}

	const existing = await ctx.db
		.query("client_org_mapping")
		.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", slug))
		.first();

	if (existing && !existing.isActive) {
		throw new Error(`Org "${slug}" exists and is inactive`);
	}

	// One ID, one organisation: an ID another mapping row holds is never
	// shared, and a row that already carries a different ID is not re-keyed
	// by a replay (a correction is setClerkOrgId with replace:true, on purpose).
	const idOwners = await ctx.db
		.query("client_org_mapping")
		.withIndex("by_clerk_org_id", (q) => q.eq("clerkOrgId", clerkOrgId))
		.take(2);
	if (idOwners.some((o) => !existing || o._id !== existing._id)) {
		refuseOrgId(
			"CLERK_ORG_ID_TAKEN",
			"clerk-org-id-taken",
			`${clerkOrgId} already belongs to another organisation`,
		);
	}
	if (
		existing?.clerkOrgId !== undefined &&
		existing.clerkOrgId !== clerkOrgId
	) {
		refuseOrgId(
			"CLERK_ORG_ID_CONFLICT",
			"clerk-org-id-conflict",
			`"${slug}" already carries a different clerkOrgId`,
		);
	}

	if (existing) {
		const existingSet = [...existing.allowedOrchestrators].sort().join("\0");
		const incomingSet = [...names].sort().join("\0");
		if (existingSet !== incomingSet) {
			throw new Error(
				`clerkOrgSlug "${slug}" already mapped with a different name set`,
			);
		}
		const seats = [];
		for (const name of names) {
			const profileId = `${name}-${slug}`;
			const profile = await ctx.db
				.query("oauth_scope_profiles")
				.withIndex("by_profileId", (q) => q.eq("profileId", profileId))
				.unique();
			const client = profile
				? await ctx.db
						.query("oauth_clients")
						.withIndex("by_scopeProfile", (q) =>
							q.eq("scopeProfile", profileId),
						)
						.first()
				: null;
			seats.push({
				name,
				profileId,
				clientId: client?.clientId ?? "",
				clientSecret: null,
				accessToken: null,
				refreshToken: null,
			});
		}
		// A replay never writes the mapping row: a row that carries no ID is
		// filled by the fleet-master door `clientOrgMapping:setClerkOrgId`
		// (runbook-org-clerk-id-expand), not by an org admin's replay.
		if (provisioningAdminSubject) {
			await upsertAdminMembership(
				ctx,
				slug,
				provisioningAdminSubject,
				clerkOrgId,
			);
		}
		return {
			clerkOrgSlug: slug,
			mappingId: existing._id,
			replay: true,
			orchestrators: seats,
		};
	}

	// Cross-org / fleet collision — checked for EVERY name before any row
	// for this (brand-new) org is written, so the mutation stays
	// all-or-nothing. Idempotent replay (the `existing` branch above) is
	// unaffected — a same-org, same-name-set call never reaches here.
	for (const name of names) {
		if (await findSeatNameCollision(ctx, name, slug)) {
			throw new Error(
				`SEAT_NAME_TAKEN: seat name "${name}" is already in use`,
			);
		}
	}

	const now = Date.now();
	// Default member scopes: own-org reads only; see lib/memberScopes.ts for
	// the per-scope justification (no cross-tenant-read, no fleet aggregate).
	const scopes = args.scopes ?? [...DEFAULT_MEMBER_SCOPES];
	const mappingId = await ctx.db.insert("client_org_mapping", {
		clerkOrgSlug: slug,
		displayName: args.displayName.trim(),
		allowedOrchestrators: names,
		scopes,
		isActive: true,
		createdAt: now,
		clerkOrgId,
		// Operator-created orgs are ALWAYS "client", never "operator". The
		// master path leaves the field unset exactly as before.
		...(authority.kind === "operator-create"
			? { orgKind: "client" as const }
			: {}),
	});

	// ROSTER BY AGENT ID (module M1). Each seat is an `agents` row of the
	// organisation the mapping row just written names; the roster stores those
	// IDs. The nested internal mutation runs in THIS transaction and takes the
	// mapping row's ID, so the agents' org is read from that target resource and
	// never from the argument (clientOrgMapping:seedSeatAgents). The name roster
	// above is the expand-phase copy.
	const rosterIds = await ctx.runMutation(
		internal.clientOrgMapping.seedSeatAgents,
		{
			mappingId,
			names,
			...(args.agentIds !== undefined ? { agentIds: args.agentIds } : {}),
		},
	);

	// Audit actor: a fixed label for the fleet master, else
	// hash the caller's verified Clerk subject (org-admin path) so the
	// audit trail still names an actor rather than an empty string.
	// The master path records a FIXED label for the master credential, never a
	// digest of the secret itself (an unsalted sha256 of the secret in a log row
	// is an offline-guessing oracle for it).
	const actorIdentitySource =
		authority.kind === "fleet-master"
			? MASTER_ACTOR_LABEL
			: (authority.subject ?? "org-admin:unknown");
	const actorTokenHash = await sha256Hex(actorIdentitySource);
	// The mapping row above carries the ID the caller presented, so the seat
	// rows are stamped with that same ID from their first write.
	const seatClerkOrgId = clerkOrgId;
	const seats = [];
	for (const [seatIndex, name] of names.entries()) {
		const profileId = `${name}-${slug}`;
		// seedSeatAgents returns the NEW seats' agent IDs first, in the order of
		// `names`: the seat at this position is that row, and its ID is what the
		// profile (and so every token minted from it) is bound to.
		const seatAgentId = rosterIds[seatIndex];
		await ctx.db.insert("oauth_scope_profiles", {
			profileId,
			description: `Seat ${name} in org ${slug}`,
			fromAllowList: [name],
			...(seatAgentId !== undefined ? { agentId: seatAgentId } : {}),
			namespaceReadPrefixes: [`orchestrator/${name}`, `project/${slug}`],
			namespaceWritePrefixes: [`orchestrator/${name}`, `project/${slug}`],
			createdAt: now,
			updatedAt: now,
			clerkOrgSlug: slug,
			clerkOrgId: seatClerkOrgId,
		});

		const clientId = randomOpaqueHex(16);
		const clientSecret = randomOpaqueHex(32);
		const clientSecretHash = await sha256Hex(clientSecret);
		await ctx.db.insert("oauth_clients", {
			clientId,
			clientSecretHash,
			name: profileId,
			redirectUris: ["https://localhost/dev-null"],
			scopeProfile: profileId,
			createdAt: now,
			tokenEndpointAuthMethod: "client_secret_basic",
		});

		// SEAT_REFRESH_TOKEN (k1784cq353qpmw9fmn8me551qs8ev2z9): mint the
		// refresh token BEFORE the access token so the access-token row's
		// `refreshTokenHash` can carry its hash, exactly like the /token
		// authorization_code flow links the two. Life is 30 days — the
		// same duration the HTTP path's REFRESH_TOKEN_TTL_SECONDS uses.
		// The access token's own 7-day life is UNCHANGED: a provisioned
		// seat's access token has always lived a week, and widening that
		// here would be a silent behaviour change for seats already in
		// the field. The two TTLs deliberately differ from the
		// authorization_code flow's 1 hour / 30 days — see PR body.
		const refreshToken = randomOpaqueHex(32);
		const refreshTokenHash = await sha256Hex(refreshToken);
		await ctx.db.insert("oauth_refresh_tokens", {
			tokenHash: refreshTokenHash,
			clientId,
			userId: name,
			scopeProfile: profileId,
			expiresAt: now + 30 * 24 * 3600 * 1000,
			createdAt: now,
			clerkOrgSlug: slug,
			clerkOrgId: seatClerkOrgId,
		});

		const accessToken = randomOpaqueHex(32);
		const tokenHash = await sha256Hex(accessToken);
		// Seat identity by ID: the agent row seedSeatAgents just created for this
		// seat in this transaction (the profile above carries the same ID); a seat
		// with no agent row yet starts org-level and is stamped at its first
		// refresh, once the agent is registered.
		const seatAgentRow =
			seatAgentId !== undefined ? await ctx.db.get(seatAgentId) : null;
		const seatAgent =
			seatAgentRow !== null && seatAgentRow.isActive ? seatAgentRow : null;
		await ctx.db.insert("oauth_access_tokens", {
			tokenHash,
			clientId,
			userId: name,
			scopes: ["mcp:full"],
			scopeProfile: profileId,
			fromAllowList: [name],
			namespaceReadPrefixes: [`orchestrator/${name}`, `project/${slug}`],
			namespaceWritePrefixes: [`orchestrator/${name}`, `project/${slug}`],
			expiresAt: now + 7 * 24 * 3600 * 1000,
			refreshTokenHash,
			createdAt: now,
			clerkOrgSlug: slug,
			...(seatAgent
				? { agentId: seatAgent._id, agentOrgId: seatAgent.orgSlug }
				: {}),
			clerkOrgId: seatClerkOrgId,
		});

		seats.push({
			name,
			profileId,
			clientId,
			clientSecret,
			accessToken,
			refreshToken,
		});
	}

	await ctx.db.insert("oauth_audit_log", {
		eventType: "organization_provision",
		actorTokenHash,
		targetProfileId: slug,
		previousState: {
			profileId: "",
			fromAllowList: [],
			namespaceReadPrefixes: [],
			namespaceWritePrefixes: [],
		},
		newState: {
			profileId: slug,
			fromAllowList: names,
			namespaceReadPrefixes: names.map((n) => `orchestrator/${n}`),
			namespaceWritePrefixes: names.map((n) => `orchestrator/${n}`),
		},
		reason: `provisionOrganization insert — org "${slug}" seats ${names.join(",")}`,
		cascadeRevokedCount: 0,
		clientsRetargeted: 0,
		createdAt: now,
	});

	if (provisioningAdminSubject) {
		await upsertAdminMembership(
			ctx,
			slug,
			provisioningAdminSubject,
			clerkOrgId,
		);
	}

	return {
		clerkOrgSlug: slug,
		mappingId,
		replay: false,
		orchestrators: seats,
	};
}

export const provisionOrganizationAsService = mutation({
	args: provisionOrganizationFields,
	returns: provisionOrganizationReturns,
	handler: async (ctx, args) => {
		// write-contract: imperative, never a render — issued by the MCP server's admin route through client.mutation("oauth:provisionOrganizationAsService", …) (mcp-server/server-http.ts, POST /admin/organizations). No dashboard subscriber.
		const door = "oauth:provisionOrganizationAsService";
		await requireServiceAccount(ctx, door);
		const slug = requiredSlug(args.clerkOrgSlug);
		return await writeOrganization(
			ctx,
			args,
			args.clerkOrgId,
			slug,
			{ kind: "fleet-master" },
			door,
		);
	},
});

export const provisionOrganization = mutation({
	args: {
		// EXPAND STEP (task k1757xw9j6cc3bkgdmnhy8gh5h8k4pgy): the deployed MCP
		// server still sends it. Only its PRESENCE is read, to gate the call as
		// the service account; its value authorises nothing and is never compared.
		// The contract step removes it.
		callerToken: v.optional(v.string()),
		...provisionOrganizationFields,
		// The organisation request this set-up serves. The operator
		// organisation's admin alone may name one; the organisation's ID is
		// recorded on it in this transaction.
		organizationRequestId: v.optional(v.id("organization_requests")),
	},
	returns: provisionOrganizationReturns,
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via the deployed mcp-server's client.mutation("oauth:provisionOrganization", …), and from vantage-peers-dashboard components/organisations/new-organisation.tsx:118 via useMutation(api.oauth.provisionOrganization) (measured: `git grep -nE "api\.oauth\.provisionOrganization\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit). The page sits under /dashboard, behind the server-side gate on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts): a session with no organisation is refused before it renders. A mutation hook is not a subscription, and the no-org throw is a refusal at an imperative call, never at a render.
		const slug = requiredSlug(args.clerkOrgSlug);
		const door = "oauth:provisionOrganization";
		const { organizationRequestId } = args;
		// Judged before any path below, and before the request is read: the
		// service account and the admin of the organisation being set up are
		// not admitted to a request row.
		if (organizationRequestId !== undefined) {
			const caller = await resolveCallerFromClaims(
				await ctx.auth.getUserIdentity(),
				{
					orgLookups: orgByIdLookups(ctx),
					principalLookups: orgByIdPrincipalLookups(ctx),
				},
				{ adminRoles: ORG_ADMIN_ROLES, door },
			);
			if (!caller.ok) {
				if (caller.subject === undefined) throw anonymousRefusal(door);
				throw refusalError(caller.refusal);
			}
			requireOperatorAdminStanding(caller, {
				adminRoles: ORG_ADMIN_ROLES,
				door,
				toError: refusalError,
			});
		}

		if (args.callerToken !== undefined) {
			await requireServiceAccount(ctx, door);
			return await writeOrganization(
				ctx,
				args,
				args.clerkOrgId,
				slug,
				{ kind: "fleet-master" },
				door,
			);
		}

		// OPERATOR CREATE (task k17fbbq8z7rs1bgd06gmb88x8s8fkpm3): no mapping
		// yet for this slug -> only the operator org's verified org:admin may
		// create it (requireOperatorAdminToCreateOrg refuses everyone else with
		// a reason). An EXISTING slug keeps the requireOrgAdmin path (admin of
		// THIS org only; replay returns null secrets), so another org's slug can
		// never be hijacked.
		let authority: ProvisionAuthority;
		if ((await lookupOrgMapping(ctx, slug)) === null) {
			const { subject } = await requireOperatorAdminToCreateOrg(ctx, slug);
			authority = { kind: "operator-create", subject };
		} else {
			await requireOrgAdmin(ctx, slug);
			authority = {
				kind: "org-admin",
				subject: (await ctx.auth.getUserIdentity())?.subject ?? null,
			};
		}
		if (organizationRequestId !== undefined) {
			await requireRequestAwaitingSetUp(
				ctx,
				organizationRequestId,
				args.clerkOrgId,
				door,
			);
		}
		const result = await writeOrganization(
			ctx,
			args,
			args.clerkOrgId,
			slug,
			authority,
			door,
		);
		// One transaction with the organisation's rows, so no refusal of the
		// request can land between them.
		const { clerkOrgId } = args;
		if (organizationRequestId !== undefined && clerkOrgId !== undefined) {
			await recordRequestOrganisation(ctx, organizationRequestId, clerkOrgId);
		}
		return result;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// SECURITY: public DCR self-registration accepts ONLY profiles the DATA row
// itself flags `selfRegistrable: true` (convex/schema.ts). This REPLACES the
// prior CODE denylist (`BLOCKED_PUBLIC_DCR_PROFILES = new Set(["master"])`),
// which enumerated what to refuse instead of what to allow — any OTHER
// existing `oauth_scope_profiles` row, including a per-org SEAT profile
// created by `provisionOrganization` and carrying that seat's own
// `fromAllowList`, was requestable by an anonymous caller. Absence of the
// flag is deny-by-default; only the catalog's "client-generic" /
// "public-readonly" templates ever carry it (see seedDefaultProfiles).
// Master scope is admin-only; it requires explicit Pi authorization via the
// POST /admin/oauth/clients endpoint (masterOnlyMiddleware gated).
// ─────────────────────────────────────────────────────────────────────────────

// DCR persistence step — service account only. RFC 7591 dynamic client
// registration is public at the MCP server's HTTP `POST /register`, NOT at this
// Convex mutation: the MCP server writes the row through `internalClient()`,
// which always carries its service-account identity, so the identity exists
// before this step runs. Leaving the mutation anonymous let anyone holding the
// deployment URL write unbounded client rows past the MCP server's own
// validation and rate limits. The returned clientSecret is the HTTP caller's
// responsibility to capture; we store only the hash.
//
// SECURITY: self-registration NEVER yields a profile that has not been
// explicitly data-flagged `selfRegistrable: true` — master scope, per-org seat
// profiles, and any future admin-only profile are refused by construction
// (they simply lack the flag), not by name. That in-handler defence stays as a
// second layer behind the identity gate.
export const registerPublicClient = mutation({
	args: {
		clientId: v.string(),
		clientSecretHash: v.string(),
		name: v.string(),
		redirectUris: v.array(v.string()),
		scopeProfile: v.string(),
		tokenEndpointAuthMethod: v.optional(v.string()),
	},
	returns: v.id("oauth_clients"),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("oauth:registerPublicClient", …) at mcp-server/server-http.ts:466 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireServiceAccount(ctx, "oauth:registerPublicClient");
		refuseUrlShapedClientId(args.clientId);

		// SECURITY: Defense-in-depth — reject empty redirectUris at the Convex
		// layer so that non-HTTP callers (admin scripts, direct Convex calls) also
		// cannot create zombie clients. The HTTP layer (server-http.ts POST /register)
		// already blocks this, but Convex is the last line of defense.
		if (args.redirectUris.length === 0) {
			throw new Error(
				"InvalidRedirectUris: redirectUris must be a non-empty array. " +
					"Zombie clients with empty redirectUris fail every /authorize call.",
			);
		}

		// Enforce a strict default profile for anonymous DCR — no admin required,
		// but the profile MUST exist and be DATA-flagged selfRegistrable=true.
		const profile = await ctx.db
			.query("oauth_scope_profiles")
			.withIndex("by_profileId", (q) => q.eq("profileId", args.scopeProfile))
			.unique();
		if (!profile) {
			throw new Error(`Unknown scope_profile: ${args.scopeProfile}`);
		}

		// SECURITY: the ONLY gate. A profile with no `selfRegistrable: true`
		// data flag — master, every per-org seat profile, any future
		// admin-only profile — is refused here, never by enumerating its name.
		if (profile.selfRegistrable !== true) {
			throw new Error(
				`ScopeViolation: scopeProfile="${args.scopeProfile}" is not flagged self-registrable. ` +
					"This profile requires admin authorization via POST /admin/oauth/clients, or an " +
					"operator running oauth:setProfileSelfRegistrable.",
			);
		}

		const existing = await ctx.db
			.query("oauth_clients")
			.withIndex("by_clientId", (q) => q.eq("clientId", args.clientId))
			.unique();
		if (existing) {
			throw new Error(`clientId collision: ${args.clientId}`);
		}

		return await ctx.db.insert("oauth_clients", {
			clientId: args.clientId,
			clientSecretHash: args.clientSecretHash,
			name: args.name,
			redirectUris: args.redirectUris,
			scopeProfile: args.scopeProfile,
			createdAt: Date.now(),
			// RFC 7591 §2: default confidential. Public clients ("none") may be
			// promoted later via admin/oauth/clients PATCH (out of scope here).
			tokenEndpointAuthMethod:
				args.tokenEndpointAuthMethod ?? "client_secret_basic",
		});
	},
});

// SECURITY: this query used to be reachable by ANY anonymous caller holding
// the deployment URL and disclosed `scopeProfile` (and the client's
// `clientSecretHash`) to anyone who asked, by clientId, with no auth check
// at all. It now resolves the CALLER via `withOrgScope` and refuses
// (RBAC_DENIED) any caller that does not resolve to master scope.
//
// This does NOT break the real consumer: mcp-server/server-http.ts's
// internalClient() always presents the MCP server's service-account Clerk
// identity (see mcp-server/src/auth.ts's createServiceAccountConvexClient),
// which withOrgScope resolves to isMaster=true from the stored
// service-account rows (lib/serviceAccount.ts) — every legitimate /authorize and
// /token call is unaffected. Only a caller with no identity, or a non-master
// Clerk identity, is refused.
export const getClientByClientId = query({
	args: { clientId: v.string() },
	returns: v.union(
		v.object({
			clientId: v.string(),
			clientSecretHash: v.string(),
			name: v.string(),
			redirectUris: v.array(v.string()),
			scopeProfile: v.string(),
			revokedAt: v.optional(v.number()),
			tokenEndpointAuthMethod: v.optional(v.string()),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		// isolation-contract: no reactive subscriber exists — enumerated at /root/coding/vantage-peers-dashboard@71da625 with `grep -rn 'api\.oauth\.getClientByClientId' --include=*.tsx --include=*.ts app components hooks lib contexts providers` -> 0 matches. Only the dashboard was enumerated; other callers were not individually traced. R-50 declared divergence (a claim, verified against that enumeration).
		// Anonymous and non-fleet callers may never read an OAuth client's
		// scopeProfile: the service-account standing gate refuses them.
		await requireServiceAccount(ctx, "oauth:getClientByClientId");

		const row = await ctx.db
			.query("oauth_clients")
			.withIndex("by_clientId", (q) => q.eq("clientId", args.clientId))
			.unique();
		if (!row) return null;
		return {
			clientId: row.clientId,
			clientSecretHash: row.clientSecretHash,
			name: row.name,
			redirectUris: row.redirectUris,
			scopeProfile: row.scopeProfile,
			revokedAt: row.revokedAt,
			tokenEndpointAuthMethod: row.tokenEndpointAuthMethod,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// setProfileSelfRegistrable — operator-only, post-deploy retrofit mutation.
//
// ZERO-DOWNTIME NOTE: the catalog seed (`defaults` in seedDefaultProfiles,
// above) already flags "client-generic" / "public-readonly" as
// `selfRegistrable: true` in CODE, so a deployment that runs
// `oauth:seedDefaultProfiles` as part of its normal deploy step closes the
// window automatically (the catalog-SSOT upsert loop patches any existing
// row's `selfRegistrable` to match). This mutation exists for the case where
// seedDefaultProfiles is NOT re-run immediately after deploy: an operator
// runs it directly against the target profile to flip the flag without
// waiting for (or triggering) a full catalog reseed.
//
// internalMutation: no callerToken/master-gate needed — internal functions
// are only reachable via `npx convex run` with a deploy key, never from the
// public HTTP/MCP surface.
// ─────────────────────────────────────────────────────────────────────────────

export const setProfileSelfRegistrable = internalMutation({
	args: { profileId: v.string(), value: v.boolean() },
	returns: v.null(),
	handler: async (ctx, args) => {
		const profile = await ctx.db
			.query("oauth_scope_profiles")
			.withIndex("by_profileId", (q) => q.eq("profileId", args.profileId))
			.unique();
		if (!profile) {
			throw new Error(`scope_profile not found: ${args.profileId}`);
		}
		await ctx.db.patch(profile._id, {
			selfRegistrable: args.value,
			updatedAt: Date.now(),
		});
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// SEAT_REFRESH_TOKEN_RETROFIT (k1784cq353qpmw9fmn8me551qs8ev2z9) — same class
// of post-deploy operator mutation as setProfileSelfRegistrable above: this
// PR's `provisionOrganization` fix only mints a refresh token for seats
// provisioned AFTER the deploy. Every seat already in the field was
// provisioned before `oauth_refresh_tokens` gained a row for it, and the
// replay path deliberately returns `refreshToken: null` (consistent with
// `clientSecret`/`accessToken`, never re-shown) — so nothing in the normal
// `provisionOrganization` path can ever backfill an existing seat. An
// operator runs this once per pre-deploy seat's `clientId` after the deploy.
//
// POLICY on a client that already holds a LIVE refresh token (not revoked,
// not expired): REFUSE, do not mint a second one. Minting a second live
// refresh token per seat is a live-token-count invariant this task's own
// brief asked to keep pinned by a test either way ("provisioning twice does
// not leave a seat with two live refresh tokens, or a test says so") — this
// mutation keeps that invariant true for the retrofit path too, by refusing
// rather than by silently returning the same token (silent-replace was
// explicitly ruled out: it would either re-disclose an already-consumed
// secret-shaped value or silently mint a duplicate, neither of which an
// operator re-running this against a full seat list can safely assume).
// Idempotent behaviour for an operator re-running the retrofit script over
// every seat is therefore: first call mints, every call after REFUSES.
//
// internalMutation: no callerToken/master-gate needed — internal functions
// are only reachable via `npx convex run` with a deploy key, never from the
// public HTTP/MCP surface.
// ─────────────────────────────────────────────────────────────────────────────

export const retrofitSeatRefreshToken = internalMutation({
	args: { clientId: v.string() },
	returns: v.object({
		clientId: v.string(),
		userId: v.string(),
		scopeProfile: v.string(),
		refreshToken: v.string(),
		expiresAt: v.number(),
	}),
	handler: async (ctx, args) => {
		const client = await ctx.db
			.query("oauth_clients")
			.withIndex("by_clientId", (q) => q.eq("clientId", args.clientId))
			.unique();
		if (!client || client.revokedAt !== undefined) {
			throw new Error(
				`SEAT_CLIENT_NOT_FOUND: no active oauth_clients row for clientId "${args.clientId}"`,
			);
		}

		// Identity (userId) is not stored on oauth_clients itself — every
		// legitimately provisioned seat has at least one oauth_access_tokens
		// row (provisionOrganization always inserts one), so that row is the
		// source of the seat's userId. A client with zero access-token rows
		// was never actually provisioned as a seat — refuse rather than
		// guess an identity.
		const accessRow = await ctx.db
			.query("oauth_access_tokens")
			.withIndex("by_clientId", (q) => q.eq("clientId", args.clientId))
			.first();
		if (!accessRow) {
			throw new Error(
				`SEAT_CLIENT_NOT_FOUND: clientId "${args.clientId}" has no oauth_access_tokens row — cannot derive seat identity`,
			);
		}

		// POLE REFUSE: a live (non-revoked, non-expired) refresh token
		// already exists for this client — do not mint a second one.
		// An EXISTENCE question ("is any refresh token live?"), so it is answered
		// by streaming the client's rows newest-first and stopping at the first
		// live one — exact (no cap can hide a live token behind dead ones) and
		// cheap in the usual case. Only a client whose every row is dead reads
		// them all, and that read is the same one the refusal needs to be correct.
		const now = Date.now();
		let hasLiveRefresh = false;
		for await (const r of ctx.db
			.query("oauth_refresh_tokens")
			.withIndex("by_clientId", (q) => q.eq("clientId", args.clientId))
			.order("desc")) {
			if (r.revokedAt === undefined && r.expiresAt > now) {
				hasLiveRefresh = true;
				break;
			}
		}
		if (hasLiveRefresh) {
			throw new Error(
				`SEAT_ALREADY_HAS_LIVE_REFRESH_TOKEN: clientId "${args.clientId}" already holds a live refresh token — retrofit refuses to mint a second one`,
			);
		}

		// scopeProfile from the CLIENT row (current catalog assignment),
		// same source authorization_code issuance reads via
		// loadScopeProfile(client.scopeProfile) — not from the (possibly
		// stale) access-token row's snapshot.
		const refreshToken = randomOpaqueHex(32);
		const refreshTokenHash = await sha256Hex(refreshToken);
		const expiresAt = now + 30 * 24 * 3600 * 1000;
		const profile = await ctx.db
			.query("oauth_scope_profiles")
			.withIndex("by_profileId", (q) => q.eq("profileId", client.scopeProfile))
			.unique();
		const orgStamp = profileOrgStamp(profile, "oauth:retrofitSeatRefreshToken");
		await ctx.db.insert("oauth_refresh_tokens", {
			tokenHash: refreshTokenHash,
			clientId: args.clientId,
			userId: accessRow.userId,
			scopeProfile: client.scopeProfile,
			expiresAt,
			createdAt: now,
			...orgStamp,
		});

		return {
			clientId: args.clientId,
			userId: accessRow.userId,
			scopeProfile: client.scopeProfile,
			refreshToken,
			expiresAt,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// SEAT_CLIENT_LISTING (k175v95qkm274bw2nm996kq3wd8ey1v5) — the missing input
// to retrofitSeatRefreshToken above. That mutation is keyed on a seat's
// `clientId`, and nothing exported a list of those clientIds: `npx convex
// data` is refused by the deploy hook's read-only marker (that marker
// covers `convex run` only), no internalQuery listed `oauth_clients`, and
// every client-reading query (`listClients`, `oauth:countClientGlobalUsage`,
// …) is master-or-service-account gated since #1317/#1318/#1321 — the admin
// deploy key does not satisfy that gate. This closes the gap with exactly
// the four properties the retrofit's own operator step needs, no more:
//
//   1. INTERNAL, NEVER EXPOSED. `internalQuery`, not `query` — absent from
//      the generated `api.*` namespace and never registered on the MCP tool
//      surface, same reachability class as `retrofitSeatRefreshToken`
//      itself.
//   2. IDENTIFIERS ONLY. Returns `v.array(v.string())` — bare clientIds.
//      Nothing else earns a place here: `retrofitSeatRefreshToken`'s own
//      args are `{ clientId: v.string() }`, so a clientId is the entire
//      input surface an operator needs. A `createdAt` per row was
//      considered (the #1317 audit found provisioning batches sharing one
//      `createdAt`) and DROPPED: the retrofit is idempotent-safe to run
//      against a seat that already has a live refresh token (it REFUSES
//      with SEAT_ALREADY_HAS_LIVE_REFRESH_TOKEN, never double-mints), so an
//      operator can run every returned id unconditionally — there is no
//      batching/ordering decision this query needs to inform, and every
//      field beyond the identifier is one more thing that could leak
//      (organisation membership, provisioning order) for no operational
//      gain.
//   3. SCOPED TO SEATS. A clientId qualifies only if it has BOTH an
//      `oauth_clients` row AND at least one `oauth_access_tokens` row for
//      that clientId — exactly the distinction the production probe
//      measured: a DCR self-registered client holds an `oauth_clients` row
//      and NO `oauth_access_tokens` row, while `provisionOrganization`
//      always inserts both in the same transaction. The access-token
//      existence check reuses `by_clientId`, the same index
//      `retrofitSeatRefreshToken` itself already joins through — an O(1)
//      indexed existence probe (`.first()`) per client, not a scan.
//   4. NO SILENT TRUNCATION. The `oauth_clients` scan is `.take()`-bounded
//      at `SEAT_CLIENT_LISTING_LIMIT` and refuses with
//      `SEAT_CLIENT_LISTING_INCOMPLETE` if the bound is hit — mirroring
//      `findSeatNameCollision`'s `SEAT_NAME_COLLISION_SCAN_LIMIT` and
//      `orgMembership.ts`'s `MEMBERSHIP_QUERY_LIMIT` discipline in this
//      codebase. A silently short list here is a retrofit that silently
//      skips seats, and skipping a seat means a customer loses access on a
//      date nobody chose (the same stake #1323's CHANGELOG entry names).
//
// Revocation is deliberately NOT filtered here: the join condition above is
// exactly "has both rows", nothing more — a revoked client that still has
// an access-token row (deleteClient patches `revokedAt` on tokens, it does
// not delete the rows) will appear, and `retrofitSeatRefreshToken` already
// refuses it with `SEAT_CLIENT_NOT_FOUND` (it checks `client.revokedAt !==
// undefined`). That refusal is safe — a no-op, not a wrong write — so
// filtering revocation state here would be scope this query does not need
// to own.
// ─────────────────────────────────────────────────────────────────────────────

// Exported so the test suite seeds exactly this many rows to prove the
// SEAT_CLIENT_LISTING_INCOMPLETE refusal fires, rather than hard-coding the
// bound in two places that could silently drift apart.
export const SEAT_CLIENT_LISTING_LIMIT = 2000;

export const listSeatClientIds = internalQuery({
	args: {},
	returns: v.array(v.string()),
	handler: async (ctx) => {
		const clients = await ctx.db
			.query("oauth_clients")
			.take(SEAT_CLIENT_LISTING_LIMIT);
		if (clients.length === SEAT_CLIENT_LISTING_LIMIT) {
			throw new Error(
				`SEAT_CLIENT_LISTING_INCOMPLETE: oauth_clients scan hit its ${SEAT_CLIENT_LISTING_LIMIT}-row bound before finishing — refusing to return a truncated seat clientId list`,
			);
		}

		const seatClientIds: string[] = [];
		for (const client of clients) {
			const accessRow = await ctx.db
				.query("oauth_access_tokens")
				.withIndex("by_clientId", (q) => q.eq("clientId", client.clientId))
				.first();
			if (accessRow) {
				seatClientIds.push(client.clientId);
			}
		}
		return seatClientIds;
	},
});

// returns-projection: security — clientSecretHash is never returned to any caller (secret hash, not for display); tokenEndpointAuthMethod is admin-console metadata omitted from this public listing shape
export const listClients = query({
	args: {},
	returns: v.array(clientPublicShape),
	handler: async (ctx, args) => {
		// isolation-contract: NO reactive subscriber — enumerated with
		// `git -C /root/coding/vantage-peers-dashboard grep -nE "api\.oauth\." {origin/main,0466fac} -- app components hooks lib contexts providers` -> 0 hits at both commits
		// (vantage-peers-dashboard e2dc58f and 0466fac). The refusal stays a RAISE: `requireServiceAccount` throws for any caller other than the fleet service account (the only reader is an imperative service call, never a useQuery), so no render exists for a throw to crash.
		await requireServiceAccount(ctx, "oauth:listClients");
		const rows = await ctx.db.query("oauth_clients").order("desc").collect();
		return rows.map((r) => ({
			_id: r._id,
			clientId: r.clientId,
			name: r.name,
			scopeProfile: r.scopeProfile,
			redirectUris: r.redirectUris,
			createdAt: r.createdAt,
			revokedAt: r.revokedAt,
		}));
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Bounded walks over one client's tokens (R-31)
//
// `deleteClient`, `patchClientScopeAndRefreshTokens` and `revokeAccessTokensOnly`
// used to `.collect()` every access and refresh token of the client in ONE
// transaction. They now read CLIENT_TOKEN_BATCH rows per table per transaction
// through `.paginate` (a cursor: a revoked or retargeted row STAYS in the
// `by_clientId` range, so a re-read from the start would never advance) and
// continue through `continueClientTokenWalk`, scheduled with runAfter(0).
//
// What does NOT change: the caller is authenticated and every refusal raised
// BEFORE the walk (service account, reason length, client/profile existence,
// revoked client) happens in the public mutation, exactly as before. The
// continuation is internal-only, carries only data the public mutation
// already derived, and re-applies the same per-row rules.
//
// What a reader should know: tokens past the first batch are touched a moment
// later, not in the same transaction. A client with <= CLIENT_TOKEN_BATCH
// tokens per table (every client seen in practice) is handled entirely in the
// first transaction, exactly as before. The counts a public mutation returns
// are those of its own (first) transaction.
// ─────────────────────────────────────────────────────────────────────────────

/** Token rows of one client read per table per transaction. */
export const CLIENT_TOKEN_BATCH = 500;

type TokenWalkOp = "revoke_all" | "retarget_scope" | "revoke_access_only";

const tokenWalkOpValidator = v.union(
	v.literal("revoke_all"),
	v.literal("retarget_scope"),
	v.literal("revoke_access_only"),
);

interface TokenWalkState {
	accessCursor: string | null;
	accessDone: boolean;
	refreshCursor: string | null;
	refreshDone: boolean;
}

const tokenWalkStateFields = {
	accessCursor: v.union(v.string(), v.null()),
	accessDone: v.boolean(),
	refreshCursor: v.union(v.string(), v.null()),
	refreshDone: v.boolean(),
};

interface ScopeProfileFields {
	profileId: string;
	fromAllowList: string[];
	namespaceReadPrefixes: string[];
	namespaceWritePrefixes: string[];
	clerkOrgSlug: string | undefined;
	clerkOrgId: string | undefined;
}

/**
 * One page of each table still to walk. `seen` counts rows read, `touched`
 * rows actually patched. Per-row rules are the ones the old loops had:
 *   revoke_all / revoke_access_only: patch `revokedAt` where absent.
 *   retarget_scope: skip revoked and expired rows, patch the cached scope.
 */
async function walkClientTokensPage(
	ctx: MutationCtx,
	walk: {
		op: TokenWalkOp;
		clientId: string;
		now: number;
		profile: ScopeProfileFields | null;
	},
	state: TokenWalkState,
): Promise<{
	state: TokenWalkState;
	accessSeen: number;
	accessTouched: number;
	refreshSeen: number;
	refreshTouched: number;
}> {
	const next: TokenWalkState = { ...state };
	let accessSeen = 0;
	let accessTouched = 0;
	let refreshSeen = 0;
	let refreshTouched = 0;

	// The org columns of the target profile: the ID it stores, never one found from
	// its name, which another organisation may hold by now; the label read by that
	// ID, as the mint does. Null: it names an organisation and stores no ID, so its
	// tokens are left as they are and counted.
	const target = walk.op === "retarget_scope" ? walk.profile : null;
	const targetId = target?.clerkOrgId || undefined;
	const targetMapping =
		targetId === undefined
			? null
			: await lookupOrgMapping(ctx, { clerkOrgId: targetId });
	const walkStamp =
		target === null
			? {}
			: orgStampOrNull(
					CLERK_SLUG_COLUMNS,
					targetMapping?.clerkOrgSlug ?? target.clerkOrgSlug,
					targetId,
				);
	let unstampable = 0;

	if (!state.accessDone) {
		const page = await ctx.db
			.query("oauth_access_tokens")
			.withIndex("by_clientId", (q) => q.eq("clientId", walk.clientId))
			.paginate({ numItems: CLIENT_TOKEN_BATCH, cursor: state.accessCursor });
		for (const t of page.page) {
			accessSeen++;
			if (walk.op === "retarget_scope") {
				if (walk.profile === null) continue;
				if (t.revokedAt !== undefined) continue;
				if (t.expiresAt < walk.now) continue;
				if (walkStamp === null) {
					unstampable++;
					continue;
				}
				await ctx.db.patch(t._id, {
					scopeProfile: walk.profile.profileId,
					fromAllowList: walk.profile.fromAllowList,
					namespaceReadPrefixes: walk.profile.namespaceReadPrefixes,
					namespaceWritePrefixes: walk.profile.namespaceWritePrefixes,
					// Both org columns follow the profile; a catalog profile clears both.
					clerkOrgSlug: undefined,
					clerkOrgId: undefined,
					...walkStamp,
				});
				accessTouched++;
			} else if (t.revokedAt === undefined) {
				await ctx.db.patch(t._id, { revokedAt: walk.now });
				accessTouched++;
			}
		}
		next.accessDone = page.isDone;
		next.accessCursor = page.continueCursor;
	}

	if (!state.refreshDone) {
		// NOT `.paginate`: Convex allows ONE paginated query per function and the
		// access table above already uses it, so a second one made every deleteClient
		// / retarget raise "ran multiple paginated queries" (prod 500). The refresh
		// table advances by `_creationTime` (the implicit last field of every index,
		// unique per row): the cursor is the last creation time read.
		// A cursor that is not a creation time (a continuation scheduled before this
		// change carried a paginate cursor) restarts the walk; every per-row rule is
		// idempotent, so re-reading a row it already touched changes nothing.
		const parsedCursor =
			state.refreshCursor === null ? null : Number(state.refreshCursor);
		const afterCreation =
			parsedCursor === null || Number.isNaN(parsedCursor) ? null : parsedCursor;
		const refreshRows = await ctx.db
			.query("oauth_refresh_tokens")
			.withIndex("by_clientId", (q) =>
				afterCreation === null
					? q.eq("clientId", walk.clientId)
					: q.eq("clientId", walk.clientId).gt("_creationTime", afterCreation),
			)
			.take(CLIENT_TOKEN_BATCH);
		const page = {
			page: refreshRows,
			isDone: refreshRows.length < CLIENT_TOKEN_BATCH,
			continueCursor:
				refreshRows.length === 0
					? state.refreshCursor
					: String(refreshRows[refreshRows.length - 1]._creationTime),
		};
		for (const r of page.page) {
			refreshSeen++;
			if (walk.op === "retarget_scope") {
				if (walk.profile === null) continue;
				if (r.revokedAt !== undefined) continue;
				if (r.expiresAt < walk.now) continue;
				if (walkStamp === null) {
					unstampable++;
					continue;
				}
				await ctx.db.patch(r._id, {
					scopeProfile: walk.profile.profileId,
					// A seat row's org follows the profile. A person row's org is its
					// consent record and is not the profile's to change.
					...(r.principal === "person"
						? {}
						: {
								clerkOrgSlug: undefined,
								clerkOrgId: undefined,
								...walkStamp,
							}),
				});
				refreshTouched++;
			} else if (r.revokedAt === undefined) {
				await ctx.db.patch(r._id, { revokedAt: walk.now });
				refreshTouched++;
			}
		}
		next.refreshDone = page.isDone;
		next.refreshCursor = page.continueCursor;
	}

	if (unstampable > 0) {
		console.error(
			`[walkClientTokensPage] client ${walk.clientId}: ${unstampable} token(s) not retargeted — the profile names an organisation with no permanent ID`,
		);
	}

	return { state: next, accessSeen, accessTouched, refreshSeen, refreshTouched };
}

/**
 * continueClientTokenWalk — the self-scheduled continuation of the three
 * client-token mutations above. Internal-only. For a scope retarget it
 * re-reads the target profile by id; a profile that vanished mid-drain stops
 * the walk loudly (the scheduled run fails and is logged) rather than
 * retargeting to nothing.
 */
export const continueClientTokenWalk = internalMutation({
	args: {
		op: tokenWalkOpValidator,
		clientId: v.string(),
		now: v.number(),
		newScopeProfile: v.optional(v.string()),
		...tokenWalkStateFields,
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		let profile: ScopeProfileFields | null = null;
		if (args.op === "retarget_scope") {
			const row =
				args.newScopeProfile === undefined
					? null
					: await ctx.db
							.query("oauth_scope_profiles")
							.withIndex("by_profileId", (q) =>
								q.eq("profileId", args.newScopeProfile as string),
							)
							.unique();
			if (!row) {
				console.error(
					`[continueClientTokenWalk] client ${args.clientId}: target scope_profile ${args.newScopeProfile} no longer exists — retarget stopped`,
				);
				throw new Error(
					`scope_profile not found: ${args.newScopeProfile ?? "(none)"}`,
				);
			}
			profile = {
				profileId: row.profileId,
				fromAllowList: row.fromAllowList,
				namespaceReadPrefixes: row.namespaceReadPrefixes,
				namespaceWritePrefixes: row.namespaceWritePrefixes,
				clerkOrgSlug: row.clerkOrgSlug,
				clerkOrgId: row.clerkOrgId,
			};
		}
		const r = await walkClientTokensPage(
			ctx,
			{ op: args.op, clientId: args.clientId, now: args.now, profile },
			{
				accessCursor: args.accessCursor,
				accessDone: args.accessDone,
				refreshCursor: args.refreshCursor,
				refreshDone: args.refreshDone,
			},
		);
		if (!r.state.accessDone || !r.state.refreshDone) {
			await ctx.scheduler.runAfter(0, internal.oauth.continueClientTokenWalk, {
				op: args.op,
				clientId: args.clientId,
				now: args.now,
				newScopeProfile: args.newScopeProfile,
				...r.state,
			});
		}
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Client ID Metadata Document clients: the operator's deny-list (M2).
//
// A CIMD client has no oauth_clients row, so deleteClient cannot revoke it. The
// operator lists its client_id URL: the MCP refuses it at /authorize, /token and
// refresh before any fetch (getDocumentClientDenial), the tokens it already
// holds are revoked here, and getAccessTokenByHash refuses any token row of it.
// ─────────────────────────────────────────────────────────────────────────────

const MAX_DOCUMENT_CLIENT_ID_LENGTH = 512;
const MAX_DOCUMENT_REASON_LENGTH = 500;
const MAX_DOCUMENT_OPERATOR_LENGTH = 120;

function validDocumentClientId(clientId: string): boolean {
	if (!clientId.startsWith("https://")) return false;
	if (clientId.length > MAX_DOCUMENT_CLIENT_ID_LENGTH) return false;
	if (clientId.includes("#")) return false;
	try {
		// Canonical form only: a string the URL parser rewrites (upper-case host,
		// default port, dot segments) is not what any client will present, so
		// listing it would answer "listed" while blocking nothing.
		const url = new URL(clientId);
		return url.protocol === "https:" && url.href === clientId;
	} catch {
		return false;
	}
}

export const getDocumentClientDenial = query({
	args: { clientId: v.string() },
	returns: v.union(
		v.object({
			clientId: v.string(),
			scope: v.optional(
				v.union(v.literal("url"), v.literal("host"), v.literal("domain")),
			),
			reason: v.string(),
			addedBy: v.string(),
			addedAt: v.number(),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		// isolation-contract: no reactive subscriber exists — the only reader is the MCP server's imperative service call (mcp-server/src/authorize.ts); enumerated with `grep -rn 'getDocumentClientDenial' --include=*.ts --include=*.tsx .` (this repository: mcp-server/src/authorize.ts, tests only). The refusal stays a RAISE: requireServiceAccount throws for any other caller, so an unresolved caller is never told "not listed".
		await requireServiceAccount(ctx, "oauth:getDocumentClientDenial");
		const row = await activeDocumentClientDenial(ctx, args.clientId);
		if (!row) return null;
		return {
			clientId: row.clientId,
			...(row.scope !== undefined ? { scope: row.scope } : {}),
			reason: row.reason,
			addedBy: row.addedBy,
			addedAt: row.addedAt,
		};
	},
});

export const deleteClient = mutation({
	// `reason` and `operator` are for a Client ID Metadata Document client (a URL
	// client_id with no oauth_clients row): deleting it LISTS it on the deny-list.
	args: {
		clientId: v.string(),
		reason: v.optional(v.string()),
		operator: v.optional(v.string()),
		// Unlist a Client ID Metadata Document client (needs reason and operator).
		lift: v.optional(v.boolean()),
		// What the listing covers: the exact URL (default), every URL of its host,
		// or every URL of its registrable domain. `clientId` is any URL of it.
		scope: v.optional(
			v.union(v.literal("url"), v.literal("host"), v.literal("domain")),
		),
	},
	returns: v.object({
		revokedClient: v.boolean(),
		revokedTokens: v.number(),
		revokedRefresh: v.number(),
		alreadyDenied: v.optional(v.boolean()),
		unlisted: v.optional(v.boolean()),
	}),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("oauth:deleteClient", …) at mcp-server/server-http.ts:1270 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireServiceAccount(ctx, "oauth:deleteClient");
		const client = await ctx.db
			.query("oauth_clients")
			.withIndex("by_clientId", (q) => q.eq("clientId", args.clientId))
			.unique();
		if (!client) {
			if (validDocumentClientId(args.clientId)) {
				// A Client ID Metadata Document client: deleting it LISTS it (`lift`
				// unlists it, through this same door). Written inline: a separate
				// writing function would be one more R-53 site.
				const door = JSON.stringify({ door: "oauth:deleteClient" });
				if ((args.reason ?? "").length < 20) {
					throw new ConvexError(
						`REASON_TOO_SHORT: reason must be at least 20 characters (operator audit trail) — ${door}`,
					);
				}
				if ((args.operator ?? "").trim().length === 0) {
					throw new ConvexError(
						`OPERATOR_REQUIRED: the operator who lists or unlists a client is recorded — ${door}`,
					);
				}
				if ((args.reason ?? "").length > MAX_DOCUMENT_REASON_LENGTH) {
					throw new ConvexError(
						`REASON_TOO_LONG: reason is at most ${MAX_DOCUMENT_REASON_LENGTH} characters — ${door}`,
					);
				}
				if ((args.operator ?? "").trim().length > MAX_DOCUMENT_OPERATOR_LENGTH) {
					throw new ConvexError(
						`OPERATOR_TOO_LONG: operator is at most ${MAX_DOCUMENT_OPERATOR_LENGTH} characters — ${door}`,
					);
				}
				const scope = args.scope ?? "url";
				let key = args.clientId;
				if (scope === "host" || scope === "domain") {
					const host = hostOfClientId(args.clientId);
					const domain = host === null ? null : registrableDomainOf(host);
					const value = scope === "host" ? host : domain;
					if (value === null) {
						throw new ConvexError(
							`DOMAIN_UNRESOLVABLE: this host has no ${scope} to list (a public suffix or a name that does not parse) — ${door}`,
						);
					}
					key = denialKey(scope, value);
				}
				const by = (args.operator as string).trim();
				const why = args.reason as string;
				const existing = await documentClientRow(ctx, key);
				const when = Date.now();
				if (args.lift === true && (existing === null || !existing.active)) {
					return {
						revokedClient: false,
						revokedTokens: 0,
						revokedRefresh: 0,
						unlisted: false,
					};
				}
				if (args.lift !== true && existing === null) {
					await ctx.db.insert("oauth_denied_document_clients", {
						clientId: key,
						scope,
						reason: why,
						addedBy: by,
						addedAt: when,
						active: true,
					});
					await ctx.db.insert("oauth_document_client_events", {
						clientId: key,
						action: "listed",
						by,
						at: when,
						reason: why,
					});
				} else if (args.lift !== true && existing !== null && !existing.active) {
					await ctx.db.patch(existing._id, {
						reason: why,
						addedBy: by,
						addedAt: when,
						active: true,
					});
					await ctx.db.insert("oauth_document_client_events", {
						clientId: key,
						action: "listed",
						by,
						at: when,
						reason: why,
					});
				}
				// Every live token of an exact-URL client dies now. At an unlisting too:
				// a token that appeared while the client was listed must not come back
				// to life. A host or domain listing has no single client_id to walk:
				// its tokens are DENIED, not deleted, at every reader of a token row
				// (isDocumentClientDenied, derived at request time), and a lift
				// restores them.
				let swept = {
					accessSeen: 0,
					refreshSeen: 0,
				};
				if (scope === "url") {
					const first = await walkClientTokensPage(
						ctx,
						{ op: "revoke_all", clientId: key, now: when, profile: null },
						{
							accessCursor: null,
							accessDone: false,
							refreshCursor: null,
							refreshDone: false,
						},
					);
					if (!first.state.accessDone || !first.state.refreshDone) {
						await ctx.scheduler.runAfter(
							0,
							internal.oauth.continueClientTokenWalk,
							{
								op: "revoke_all",
								clientId: key,
								now: when,
								...first.state,
							},
						);
					}
					swept = first;
				}
				if (args.lift === true && existing !== null) {
					await ctx.db.patch(existing._id, { active: false });
					await ctx.db.insert("oauth_document_client_events", {
						clientId: key,
						action: "unlisted",
						by,
						at: when,
						reason: why,
					});
					return {
						revokedClient: false,
						revokedTokens: swept.accessSeen,
						revokedRefresh: swept.refreshSeen,
						unlisted: true,
					};
				}
				return {
					revokedClient: true,
					revokedTokens: swept.accessSeen,
					revokedRefresh: swept.refreshSeen,
					alreadyDenied: existing !== null && existing.active,
				};
			}
			return { revokedClient: false, revokedTokens: 0, revokedRefresh: 0 };
		}

		const now = Date.now();
		await ctx.db.patch(client._id, { revokedAt: now });

		// Revoke the client's access and refresh tokens: the first batch of each
		// here, the rest through the scheduler (see the walk helpers above).
		const first = await walkClientTokensPage(
			ctx,
			{ op: "revoke_all", clientId: args.clientId, now, profile: null },
			{ accessCursor: null, accessDone: false, refreshCursor: null, refreshDone: false },
		);
		if (!first.state.accessDone || !first.state.refreshDone) {
			await ctx.scheduler.runAfter(0, internal.oauth.continueClientTokenWalk, {
				op: "revoke_all",
				clientId: args.clientId,
				now,
				...first.state,
			});
		}

		return {
			revokedClient: true,
			revokedTokens: first.accessSeen,
			revokedRefresh: first.refreshSeen,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// patchClientScopeAndRefreshTokens — Day 92 LIVE
//
// Re-target a client to a new scope_profile WITHOUT revoking its tokens, so
// the bearer the user already pasted into their MCP host keeps working but
// inherits the new profile's `fromAllowList` + namespace prefixes. The
// access token row caches those three fields at mint time (see
// createAccessToken); without this mutation the only way to apply a
// profile change to an in-use token was to revoke + re-mint, which forces
// the user to re-paste credentials.
//
// What this does (single transaction):
//   1. Validate the target scope_profile exists in `oauth_scope_profiles`.
//   2. Patch `oauth_clients[clientId].scopeProfile` to the new value.
//   3. Walk every non-revoked row in `oauth_access_tokens` for that
//      clientId and patch its `scopeProfile` + `fromAllowList` +
//      `namespaceReadPrefixes` + `namespaceWritePrefixes` to the values
//      from the new profile.
//   4. Refresh tokens are intentionally NOT touched — they only carry
//      clientId + userId + tokenHash, no cached scope, so the next
//      refresh-flow will naturally observe the new client.scopeProfile.
//   5. Append an `oauth_audit_log` row capturing the rename for forensic
//      traceability (eventType="patch_client_scope").
//
// Service-account gated. Idempotent on identical profile.
// ─────────────────────────────────────────────────────────────────────────────
export const patchClientScopeAndRefreshTokens = mutation({
	args: {
		clientId: v.string(),
		newScopeProfile: v.string(),
		reason: v.string(),
	},
	returns: v.object({
		clientPatched: v.boolean(),
		previousScopeProfile: v.string(),
		newScopeProfile: v.string(),
		accessTokensRefreshed: v.number(),
		refreshTokensRetargeted: v.number(),
		auditLogId: v.id("oauth_audit_log"),
	}),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("oauth:patchClientScopeAndRefreshTokens", …) at mcp-server/server-http.ts:1620 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		const actorTokenHash = await requireServiceAccount(
			ctx,
			"oauth:patchClientScopeAndRefreshTokens",
		);

		if (args.reason.length < 20) {
			throw new Error(
				"reason must be at least 20 characters (operator audit trail)",
			);
		}

		const client = await ctx.db
			.query("oauth_clients")
			.withIndex("by_clientId", (q) => q.eq("clientId", args.clientId))
			.unique();
		if (!client) {
			throw new Error(`client not found: ${args.clientId}`);
		}
		if (client.revokedAt !== undefined) {
			throw new Error(`client is revoked: ${args.clientId}`);
		}

		const newProfile = await ctx.db
			.query("oauth_scope_profiles")
			.withIndex("by_profileId", (q) => q.eq("profileId", args.newScopeProfile))
			.unique();
		if (!newProfile) {
			throw new Error(`scope_profile not found: ${args.newScopeProfile}`);
		}

		// Refused before any write: a retarget never writes a slug without its ID.
		requireOrgStamp(CLERK_SLUG_COLUMNS, newProfile.clerkOrgSlug, newProfile.clerkOrgId || undefined, "oauth:patchClientScope");

		const previousScopeProfile = client.scopeProfile;
		const now = Date.now();

		// Patch the client itself.
		await ctx.db.patch(client._id, { scopeProfile: args.newScopeProfile });

		// Retarget the client's live access tokens (cached scope + prefixes) AND
		// its live refresh tokens. CRITICAL — refresh tokens cache `scopeProfile`
		// (used by the /token refresh handler via loadScopeProfile): a stale
		// refresh row would mint a NEW access token with the OLD profile's
		// fromAllowList, silently re-introducing the stale identity. First batch
		// of each table here, the rest through the scheduler.
		const walkProfile: ScopeProfileFields = {
			profileId: args.newScopeProfile,
			fromAllowList: newProfile.fromAllowList,
			namespaceReadPrefixes: newProfile.namespaceReadPrefixes,
			namespaceWritePrefixes: newProfile.namespaceWritePrefixes,
			clerkOrgSlug: newProfile.clerkOrgSlug,
			clerkOrgId: newProfile.clerkOrgId,
		};
		const first = await walkClientTokensPage(
			ctx,
			{ op: "retarget_scope", clientId: args.clientId, now, profile: walkProfile },
			{ accessCursor: null, accessDone: false, refreshCursor: null, refreshDone: false },
		);
		if (!first.state.accessDone || !first.state.refreshDone) {
			await ctx.scheduler.runAfter(0, internal.oauth.continueClientTokenWalk, {
				op: "retarget_scope",
				clientId: args.clientId,
				now,
				newScopeProfile: args.newScopeProfile,
				...first.state,
			});
		}
		const refreshed = first.accessTouched;
		const refreshTokensRetargeted = first.refreshTouched;

		const auditLogId = await ctx.db.insert("oauth_audit_log", {
			eventType: "patch_client_scope",
			actorTokenHash,
			targetProfileId: args.newScopeProfile,
			previousState: {
				profileId: previousScopeProfile,
				fromAllowList: [],
				namespaceReadPrefixes: [],
				namespaceWritePrefixes: [],
			},
			newState: {
				profileId: args.newScopeProfile,
				fromAllowList: newProfile.fromAllowList,
				namespaceReadPrefixes: newProfile.namespaceReadPrefixes,
				namespaceWritePrefixes: newProfile.namespaceWritePrefixes,
			},
			reason: args.reason,
			cascadeRevokedCount: 0,
			clientsRetargeted: 1,
			createdAt: now,
		});

		return {
			clientPatched: true,
			previousScopeProfile,
			newScopeProfile: args.newScopeProfile,
			accessTokensRefreshed: refreshed,
			refreshTokensRetargeted,
			auditLogId,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// revokeAccessTokensOnly — Day 92 LIVE
//
// Revoke every live access token for a client WITHOUT touching its
// refresh tokens. The next API call from the connector hits 401, which
// triggers an OAuth refresh-flow that re-mints a fresh access token
// reading the CURRENT `oauth_clients.scopeProfile` + the current scope
// profile catalog (via server-http.ts L789 loadScopeProfile). Combined
// with `patchClientScopeAndRefreshTokens` (which already retargeted
// refresh_tokens.scopeProfile in commit 40413bd) this guarantees the
// next mint observes the new profile.
//
// Use case: a profile change shipped while a long-lived bearer is in
// use. The operator does NOT want to wait for the natural access-token
// expiry (24h) but ALSO does NOT want to force the customer to re-paste
// credentials (the refresh token stays alive). This mutation is the
// minimum-friction force-rotate.
//
// ONE token by its row _id: pass `tokenId` INSTEAD of `clientId`. An admin-minted
// token (`admin-mint:*` clientId) has no oauth_clients row, so the client-wide
// form cannot reach it; this sets `revokedAt` on exactly that row (its siblings
// and every refresh token are untouched). Idempotent: a token already revoked
// keeps its first timestamp and answers `alreadyRevoked: true`. The token's hash
// is never an argument or a return value. Exactly one of the two is required.
//
// Service-account gated. Returns the number of access tokens revoked.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Revoke ONE access token by its row _id (sets `revokedAt` once; a token already
 * revoked keeps its first timestamp). Coded refusals: a malformed id, or no such
 * row (TOKEN_NOT_FOUND).
 */
async function revokeOneAccessToken(
	ctx: MutationCtx,
	rawTokenId: string,
	now: number,
): Promise<{
	tokenId: Id<"oauth_access_tokens">;
	clientId: string;
	alreadyRevoked: boolean;
}> {
	const tokenId = requireId(
		ctx,
		"oauth_access_tokens",
		rawTokenId,
		"tokenId",
		"Use the access-token row _id.",
	);
	const row = await ctx.db.get(tokenId);
	if (row === null) {
		throw new ConvexError(
			`TOKEN_NOT_FOUND: no access token row ${rawTokenId} — ${JSON.stringify({ door: "oauth:revokeAccessTokensOnly" })}`,
		);
	}
	const alreadyRevoked = row.revokedAt !== undefined;
	if (!alreadyRevoked) await ctx.db.patch(tokenId, { revokedAt: now });
	return { tokenId, clientId: row.clientId, alreadyRevoked };
}

export const revokeAccessTokensOnly = mutation({
	args: {
		clientId: v.optional(v.string()),
		// The row _id of ONE access token, as a string so a malformed id is refused
		// with a coded ConvexError instead of an argument-validation error.
		tokenId: v.optional(v.string()),
		reason: v.string(),
	},
	returns: v.object({
		clientId: v.string(),
		accessTokensRevoked: v.number(),
		refreshTokensPreserved: v.number(),
		tokenId: v.optional(v.id("oauth_access_tokens")),
		alreadyRevoked: v.optional(v.boolean()),
	}),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("oauth:revokeAccessTokensOnly", …) at mcp-server/server-http.ts:1693 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireServiceAccount(ctx, "oauth:revokeAccessTokensOnly");

		// CODED ConvexErrors, never a plain Error: Convex redacts a plain Error's
		// message to "Server Error" in production, so the admin route could not tell
		// "no such client" from a crash and answered 500. The payload of a
		// ConvexError survives (`err.data`) and the route maps on its code.
		if (args.reason.length < 20) {
			throw new ConvexError(
				`REASON_TOO_SHORT: reason must be at least 20 characters (operator audit trail) — ${JSON.stringify({ door: "oauth:revokeAccessTokensOnly" })}`,
			);
		}

		const { clientId, tokenId: rawTokenId } = args;
		if ((clientId === undefined) === (rawTokenId === undefined)) {
			throw new ConvexError(
				`INVALID_TARGET: pass exactly one of clientId or tokenId — ${JSON.stringify({ door: "oauth:revokeAccessTokensOnly" })}`,
			);
		}

		const now = Date.now();
		let targetClientId: string;
		let accessTokensRevoked: number;
		let revokedTokenId: Id<"oauth_access_tokens"> | undefined;
		let alreadyRevoked: boolean | undefined;

		if (rawTokenId !== undefined) {
			// ONE token by its row _id (an admin-minted token has no client row).
			const one = await revokeOneAccessToken(ctx, rawTokenId, now);
			alreadyRevoked = one.alreadyRevoked;
			targetClientId = one.clientId;
			accessTokensRevoked = one.alreadyRevoked ? 0 : 1;
			revokedTokenId = one.tokenId;
		} else {
			// The whole client (clientId is defined: exactly one target was given).
			const wholeClientId = clientId as string;
			const client = await ctx.db
				.query("oauth_clients")
				.withIndex("by_clientId", (q) => q.eq("clientId", wholeClientId))
				.unique();
			if (!client) {
				// An admin-minted token (`admin-mint:*` clientId) has no oauth_clients
				// row: revoke one by its row _id with `tokenId`.
				throw new ConvexError(
					`CLIENT_NOT_FOUND: client not found: ${wholeClientId} — ${JSON.stringify({ door: "oauth:revokeAccessTokensOnly", clientId: wholeClientId })}`,
				);
			}
			// Access tokens: first batch here, the rest through the scheduler. The
			// refresh table is only COUNTED (never written), so it is not walked.
			const first = await walkClientTokensPage(
				ctx,
				{ op: "revoke_access_only", clientId: wholeClientId, now, profile: null },
				{ accessCursor: null, accessDone: false, refreshCursor: null, refreshDone: true },
			);
			if (!first.state.accessDone) {
				await ctx.scheduler.runAfter(0, internal.oauth.continueClientTokenWalk, {
					op: "revoke_access_only",
					clientId: wholeClientId,
					now,
					...first.state,
				});
			}
			targetClientId = wholeClientId;
			accessTokensRevoked = first.accessTouched;
		}

		// Count surviving refresh tokens (no patch). Useful in the response
		// so the operator can confirm the refresh-flow can proceed. Read to at
		// most CLIENT_TOKEN_BATCH rows: the figure is a floor if the client holds
		// more than that.
		const refreshTokens = await ctx.db
			.query("oauth_refresh_tokens")
			.withIndex("by_clientId", (q) => q.eq("clientId", targetClientId))
			.take(CLIENT_TOKEN_BATCH);
		const preserved = refreshTokens.filter(
			(r) => r.revokedAt === undefined && r.expiresAt > now,
		).length;

		return {
			clientId: targetClientId,
			accessTokensRevoked,
			refreshTokensPreserved: preserved,
			...(revokedTokenId !== undefined ? { tokenId: revokedTokenId } : {}),
			...(alreadyRevoked !== undefined ? { alreadyRevoked } : {}),
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// bindScopeProfileAgent: bind an agentId onto a seat scope profile
//
// resolveSeatAgent reads the agent a seat profile stands for BY ID
// (`oauth_scope_profiles.agentId`). No door wrote it for a profile whose label
// the legacy fallback cannot match (a seat label that differs from its
// profileId). This is that door. It refuses unless the agent exists and is
// active, and the agent and the profile each carry a stored org ID and are the
// same organisation by @vantageos/cloud-identity `sameOrg` (never by label); the
// refusal is the package's IdentityRefusalError. The seat is one agent BY ID, so the label list
// is not consulted.
//
// INTERNAL: not part of the public API, so no client or token can reach it. An
// operator runs it with the deployment's admin credential
// (`npx convex run oauth:bindScopeProfileAgent '{"profileId":..., "agentId":...}'`),
// which is the same authority as the profile backfills beside it.
// ─────────────────────────────────────────────────────────────────────────────
export const bindScopeProfileAgent = internalMutation({
	args: {
		profileId: v.string(),
		agentId: v.id("agents"),
	},
	returns: v.object({
		profileId: v.string(),
		agentId: v.id("agents"),
		previousAgentId: v.union(v.id("agents"), v.null()),
	}),
	handler: async (ctx, args) => {
		const refuse = (code: string, detail: Record<string, unknown>) =>
			new ConvexError(
				`${code}: oauth:bindScopeProfileAgent refused — ${JSON.stringify({ door: "oauth:bindScopeProfileAgent", ...detail })}`,
			);
		const profile = await ctx.db
			.query("oauth_scope_profiles")
			.withIndex("by_profileId", (q) => q.eq("profileId", args.profileId))
			.unique();
		if (profile === null) {
			throw refuse("PROFILE_NOT_FOUND", { profileId: args.profileId });
		}
		// The agent being bound is judged by the package alone: it must exist, be
		// active and belong to the profile's own organisation, by stored org ID. The
		// lookup is a plain read. A profile with no org ID fails the credential
		// schema; the refusal is the PACKAGE's, carried untouched.
		const agentId = ctx.db.normalizeId("agents", args.agentId);
		if (agentId === null) {
			throw refuse("AGENT_ID_INVALID", { agentId: args.agentId });
		}
		const orgReads = personPrincipalLookups(ctx);
		const resolved = await resolveActingPrincipal(
			{
				kind: "agent",
				agentId,
				// Cast on purpose: an absent ID must reach the package's credential
				// schema (credential-invalid), not be papered over here.
				verifiedOrgId: profile.clerkOrgId as string,
			},
			{
				agentById: async (id) => {
					const a = await ctx.db.get(id as Id<"agents">);
					return a
						? { id: a._id, orgId: a.clerkOrgId ?? null, active: a.isActive }
						: null;
				},
				// The organisation reads are the shared ID-keyed ones.
				organisationById: orgReads.organisationById,
				orgKindOf: orgReads.orgKindOf,
			},
			"oauth:bindScopeProfileAgent",
		);
		if (!resolved.ok) throw new IdentityRefusalError(resolved.refusal);
		await ctx.db.patch(profile._id, {
			agentId: args.agentId,
			updatedAt: Date.now(),
		});
		return {
			profileId: profile.profileId,
			agentId: args.agentId,
			previousAgentId: profile.agentId ?? null,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// AUTHORIZATION CODES
// ─────────────────────────────────────────────────────────────────────────────

// Gated by identity — only the HTTP server (which carries the service-account identity)
// may mint authorization codes. Closes the earlier hole where any caller with
// Convex HTTP access could forge a code row and chain it into a scoped token.
export const createAuthorizationCode = mutation({
	args: {
		code: v.string(),
		clientId: v.string(),
		redirectUri: v.string(),
		codeChallenge: v.string(),
		scope: v.string(),
		userId: v.string(),
		expiresAt: v.number(),
	},
	returns: v.id("oauth_authorization_codes"),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("oauth:createAuthorizationCode", …) at no call site remains (`grep -rn "oauth:createAuthorizationCode" mcp-server/server-http.ts mcp-server/src` -> 0 at this change; the auto-approve /authorize route that called it was removed and /token consumes oauth_person_codes instead); 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-03 with `grep -rnE "api\.oauth\.(putPersonCode|consumePersonCode|revokeAccessTokensForCode|purgeExpiredPersonCodes|createAuthorizationCode|consumeAuthorizationCode)" app components hooks lib contexts providers` at vantage-peers-dashboard 71da625 -> 0); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render. Kept only so an MCP server still running the previous release does not call a missing function during the deploy; delete in the follow-up once that release is gone.
		await requireServiceAccount(ctx, "oauth:createAuthorizationCode");
		return await ctx.db.insert("oauth_authorization_codes", {
			// Stored as a digest: the raw code is a bearer credential for the exchange
			// and is never written down.
			code: await sha256Hex(args.code),
			clientId: args.clientId,
			redirectUri: args.redirectUri,
			codeChallenge: args.codeChallenge,
			scope: args.scope,
			userId: args.userId,
			expiresAt: args.expiresAt,
		});
	},
});

// Authorization-code exchange — service account only. The presented
// single-use `code` is looked up and deleted on first consumption, but the
// caller is the MCP server's `/oauth/token` handler, which reaches Convex
// through `internalClient()` (service-account identity attached to every call).
// An anonymous caller who guessed or intercepted a code could otherwise spend
// it, denying the legitimate exchange and learning the code's client, redirect
// URI, PKCE challenge and user.
export const consumeAuthorizationCode = mutation({
	args: { code: v.string() },
	returns: v.union(
		v.object({
			clientId: v.string(),
			redirectUri: v.string(),
			codeChallenge: v.string(),
			scope: v.string(),
			userId: v.string(),
			expiresAt: v.number(),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("oauth:consumeAuthorizationCode", …) at no call site remains (`grep -rn "oauth:consumeAuthorizationCode" mcp-server/server-http.ts mcp-server/src` -> 0 at this change; the auto-approve /authorize route that called it was removed and /token consumes oauth_person_codes instead); 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-03 with `grep -rnE "api\.oauth\.(putPersonCode|consumePersonCode|revokeAccessTokensForCode|purgeExpiredPersonCodes|createAuthorizationCode|consumeAuthorizationCode)" app components hooks lib contexts providers` at vantage-peers-dashboard 71da625 -> 0); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render. Kept only so an MCP server still running the previous release does not call a missing function during the deploy; delete in the follow-up once that release is gone.
		await requireServiceAccount(ctx, "oauth:consumeAuthorizationCode");
		const codeDigest = await sha256Hex(args.code);
		const row = await ctx.db
			.query("oauth_authorization_codes")
			.withIndex("by_code", (q) => q.eq("code", codeDigest))
			.unique();
		if (!row) return null;
		// Single-use: delete before returning, whether or not it is still live
		await ctx.db.delete(row._id);
		// An expired code is spent and refused with the same null an unknown one gets.
		if (row.expiresAt < Date.now()) return null;
		return {
			clientId: row.clientId,
			redirectUri: row.redirectUri,
			codeChallenge: row.codeChallenge,
			scope: row.scope,
			userId: row.userId,
			expiresAt: row.expiresAt,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// PERSON AUTHORIZATION CODES (GET /authorize -> Clerk sign-in -> picker -> consent)
//
// The store behind @vantageos/cloud-identity's `AuthorizationCodeStore`. Both
// doors are service-account only (the MCP server's `/authorize` and `/token`
// routes); they are public registrations because a ConvexHttpClient cannot call
// an `internal.*` function, and the refusal, not the registration kind, keeps
// every other caller out. `consumePersonCode` is the ONE read-and-mark: of two
// concurrent calls for the same digest exactly one gets "ok" (Convex runs a
// mutation as a serialisable transaction), the other "already-used".
// ─────────────────────────────────────────────────────────────────────────────

/**
 * How long a consumed or expired code row is kept after `expiresAt`. A code
 * replayed within the lifetime of the access token its first redemption issued
 * must still answer "already-used" (not "unknown") so that token is revoked:
 * 60 s code + 3600 s token, doubled for margin.
 */
export const PERSON_CODE_RETENTION_MS = 2 * 60 * 60 * 1000;
const PURGE_PERSON_CODES_BATCH = 500;

const personCodeRecordShape = v.object({
	codeHash: v.string(),
	clerkUserId: v.string(),
	orgId: v.string(),
	orgSlug: v.union(v.string(), v.null()),
	orgRole: v.string(),
	clientId: v.string(),
	redirectUri: v.string(),
	codeChallenge: v.string(),
	resource: v.string(),
	scope: v.string(),
	expiresAt: v.number(),
});

/**
 * listPersonalAgentChoices — what the consent screen draws for ONE organisation
 * of a verified person: the agents they may take and whether they may create
 * one. Display only; the choice is judged again in `putPersonCode`.
 */
export const listPersonalAgentChoices = query({
	args: {
		clerkUserId: v.string(),
		orgId: v.string(),
		orgSlug: v.union(v.string(), v.null()),
		orgRole: v.string(),
	},
	returns: v.object({
		agents: v.array(
			v.object({
				agentId: v.id("agents"),
				name: v.string(),
				mine: v.boolean(),
			}),
		),
		canCreate: v.boolean(),
	}),
	handler: async (ctx, args) => {
		// isolation-contract: NO reactive subscriber — a new function named only by the MCP server's authorize page (mcp-server/src/authorize.ts, an imperative service call per page render); enumerated with `grep -rn "listPersonalAgentChoices" mcp-server/src mcp-server/server-http.ts` -> authorize.ts only. The refusal stays a RAISE: `requireServiceAccount` throws for any caller other than the fleet service account, so no render exists for a throw to crash.
		await requireServiceAccount(ctx, "oauth:listPersonalAgentChoices");
		// The key agents are filed under is the mapping row's own, found by the
		// verified org id; the Clerk slug the caller sends is a label that can
		// differ from it (the operator's own organisation). No active mapping, no list.
		const mapping = await lookupOrgMapping(ctx, { clerkOrgId: args.orgId });
		if (mapping === null || !mapping.isActive) {
			return { agents: [], canCreate: false };
		}
		return await agentChoicesFor(
			ctx,
			args.clerkUserId,
			{ id: args.orgId, key: mapping.clerkOrgSlug },
			args.orgRole,
		);
	},
});

// The agent the person picked on the consent screen, posted with Approve: an
// existing agent by ID (never a name) or a name for a NEW agent (admin only,
// judged in `applyAgentChoice`). No choice at all is today's behaviour.
const agentChoiceShape = v.union(
	v.object({ kind: v.literal("existing"), agentId: v.string() }),
	v.object({ kind: v.literal("create"), name: v.string() }),
);

/**
 * Would the consent screen offer this person a choice in this organisation: an
 * agent of its own (designated to it, active, in the org) or, for an org admin, the
 * create field? The same model the screen draws (agentChoicesFor). A roster read
 * that fails (over its cap) offers nothing here: it never refuses a consent or a
 * refresh on its own.
 */
async function agentChoiceOffered(
	ctx: MutationCtx,
	personId: string,
	org: { id: string; key: string },
	role: string,
): Promise<boolean> {
	try {
		const view = await agentChoicesFor(ctx, personId, org, role);
		return view.canCreate || view.agents.some((a) => a.mine);
	} catch (err: unknown) {
		if (err instanceof ConvexError) return false;
		throw err;
	}
}

export const putPersonCode = mutation({
	args: { record: personCodeRecordShape, choice: v.optional(agentChoiceShape) },
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("oauth:putPersonCode", …) at mcp-server/src/authorize.ts:178 (imperative); 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-03 with `grep -rnE "api\.oauth\.(putPersonCode|consumePersonCode|revokeAccessTokensForCode|purgeExpiredPersonCodes|createAuthorizationCode|consumeAuthorizationCode)" app components hooks lib contexts providers` at vantage-peers-dashboard 71da625 -> 0); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireServiceAccount(ctx, "oauth:putPersonCode");
		// The agent the person picked on the consent screen, if any, is judged and
		// bound in THIS transaction, before the code row exists: a refusal throws, so
		// no code is issued and nothing was written. The person, organisation and
		// role are the code record's own (the package took them from the verified
		// session and the live membership), never separate arguments.
		// The chosen agent's ID travels on the code row (and from it onto the token);
		// no choice is a decision too: "connect as myself", never an implicit pick.
		let chosenAgentId: Id<"agents"> | undefined;
		if (args.choice !== undefined) {
			// The organisation's mapping row, by the code's verified org id: its own
			// key is what agents are filed under (never the Clerk slug label on the
			// record). No active mapping refuses before anything is written.
			const mapping = await lookupOrgMapping(ctx, {
				clerkOrgId: args.record.orgId,
			});
			if (mapping === null || !mapping.isActive) {
				throw new ConvexError(
					"ORG_MAPPING_NOT_FOUND: no active organisation mapping for this organisation; refusing to choose or create an agent that could not write",
				);
			}
			chosenAgentId = await applyAgentChoice(
				ctx,
				{
					personId: args.record.clerkUserId,
					org: { id: args.record.orgId, key: mapping.clerkOrgSlug },
					role: args.record.orgRole,
				},
				args.choice,
			);
			if (args.choice.kind === "create") {
				// A created agent that no roster lists cannot write: it joins the org's
				// roster in this same transaction, through the one roster writer
				// (append only, idempotent). The throw above rolls back an org with no
				// active mapping. The operator org has its own
				// door (clientOrgMapping:addOperatorRosterMember) and is not edited here.
				if (mapping.orgKind !== "operator") {
					await ctx.runMutation(internal.clientOrgMapping.addRosterMembers, {
						clerkOrgSlug: mapping.clerkOrgSlug,
						agentIds: [chosenAgentId],
					});
				}
			}
		}
		// "Connect as myself" with something on offer is an explicit decline: it
		// is recorded so a refresh of this family never re-asks it. With nothing on
		// offer, nothing is recorded, and a refresh refuses once there is a choice
		// (oauth:rotateRefreshToken, agent-choice-pending).
		const declined =
			chosenAgentId === undefined &&
			(await agentChoiceOffered(
				ctx,
				args.record.clerkUserId,
				{ id: args.record.orgId, key: args.record.orgSlug ?? args.record.orgId },
				args.record.orgRole,
			));
		await ctx.db.insert("oauth_person_codes", {
			...args.record,
			...(chosenAgentId !== undefined
				? { agentId: chosenAgentId }
				: { connectedAs: "person" as const }),
			...(declined ? { agentChoiceDeclined: true as const } : {}),
		});
		return null;
	},
});

export const consumePersonCode = mutation({
	args: { codeHash: v.string() },
	returns: v.union(
		v.object({ status: v.literal("ok"), record: personCodeRecordShape }),
		v.object({ status: v.literal("unknown") }),
		v.object({ status: v.literal("already-used") }),
	),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("oauth:consumePersonCode", …) at mcp-server/src/authorize.ts:185 (imperative); 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-03 with `grep -rnE "api\.oauth\.(putPersonCode|consumePersonCode|revokeAccessTokensForCode|purgeExpiredPersonCodes|createAuthorizationCode|consumeAuthorizationCode)" app components hooks lib contexts providers` at vantage-peers-dashboard 71da625 -> 0); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireServiceAccount(ctx, "oauth:consumePersonCode");
		const row = await ctx.db
			.query("oauth_person_codes")
			.withIndex("by_codeHash", (q) => q.eq("codeHash", args.codeHash))
			.unique();
		if (!row) return { status: "unknown" as const };
		if (row.usedAt !== undefined) return { status: "already-used" as const };
		await ctx.db.patch(row._id, { usedAt: Date.now() });
		return {
			status: "ok" as const,
			record: {
				codeHash: row.codeHash,
				clerkUserId: row.clerkUserId,
				orgId: row.orgId,
				orgSlug: row.orgSlug,
				orgRole: row.orgRole,
				clientId: row.clientId,
				redirectUri: row.redirectUri,
				codeChallenge: row.codeChallenge,
				resource: row.resource,
				scope: row.scope,
				expiresAt: row.expiresAt,
			},
		};
	},
});

// A replayed code is evidence the first redemption may have been intercepted:
// every access token minted from that digest is revoked (RFC 6749 4.1.2).
export const revokeAccessTokensForCode = mutation({
	args: { codeHash: v.string() },
	returns: v.object({ revoked: v.number() }),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("oauth:revokeAccessTokensForCode", …) at mcp-server/server-http.ts:851 (imperative); 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-03 with `grep -rnE "api\.oauth\.(putPersonCode|consumePersonCode|revokeAccessTokensForCode|purgeExpiredPersonCodes|createAuthorizationCode|consumeAuthorizationCode)" app components hooks lib contexts providers` at vantage-peers-dashboard 71da625 -> 0); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireServiceAccount(ctx, "oauth:revokeAccessTokensForCode");
		const rows = await ctx.db
			.query("oauth_access_tokens")
			.withIndex("by_codeHash", (q) => q.eq("codeHash", args.codeHash))
			.take(PURGE_PERSON_CODES_BATCH);
		const now = Date.now();
		let revoked = 0;
		for (const row of rows) {
			if (row.revokedAt === undefined) {
				await ctx.db.patch(row._id, { revokedAt: now });
				revoked++;
			}
		}
		return { revoked };
	},
});

// Cron target: drops code rows older than PERSON_CODE_RETENTION_MS past expiry.
export const purgeExpiredPersonCodes = internalMutation({
	args: {},
	returns: v.object({ deleted: v.number() }),
	handler: async (ctx) => {
		const cutoff = Date.now() - PERSON_CODE_RETENTION_MS;
		const rows = await ctx.db
			.query("oauth_person_codes")
			.withIndex("by_expiresAt", (q) => q.lt("expiresAt", cutoff))
			.take(PURGE_PERSON_CODES_BATCH);
		for (const row of rows) await ctx.db.delete(row._id);
		return { deleted: rows.length };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// ACCESS TOKENS
// ─────────────────────────────────────────────────────────────────────────────

// Gated by identity — only the HTTP server may issue access tokens. Without
// this gate an attacker with Convex HTTP access could insert a row granting
// master-scope access and present the raw bearer to the MCP server.
type MintAccessTokenArgs = {
	tokenHash: string;
	clientId: string;
	userId: string;
	scopes: string[];
	scopeProfile: string;
	fromAllowList: string[];
	namespaceReadPrefixes: string[];
	namespaceWritePrefixes: string[];
	expiresAt: number;
	refreshTokenHash?: string;
	clerkOrgSlug?: string;
	/**
	 * The permanent org ID the caller already holds from a verified source (the
	 * family of a refreshed token). Internal: no door accepts it as an argument.
	 */
	clerkOrgId?: string;
	codeHash?: string;
	orgRole?: string;
	principal?: "person";
	familyId?: string;
	/**
	 * Refresh of a PERSON token only: the consent choice carried forward from the
	 * refresh row (there is no code row any more). The caller has already judged
	 * the agent live; this door stamps it and decides nothing.
	 */
	personChoice?: {
		agent: Doc<"agents"> | null;
		connectedAs?: "person";
		agentChoiceDeclined?: true;
	};
	/**
	 * PERSON only: write the person's refresh row beside the access token, under
	 * `refreshTokenHash`, stamped with the choices made at consent. First issuance
	 * gives `expiresAt` and `requestedScopes`. A ROTATION also gives `previous`
	 * (the spent row, the source of the consent record) and `orgMapping` (the
	 * organisation's CURRENT mapping row): the new token's scopes, allowed
	 * orchestrators and namespaces are then derived HERE from that live row, capped
	 * by what was consented, and the `scopes` / `fromAllowList` / prefix fields
	 * the caller passes are ignored.
	 */
	personRefresh?: {
		expiresAt: number;
		requestedScopes: string[];
		previous?: Doc<"oauth_refresh_tokens">;
		orgMapping?: NonNullable<Awaited<ReturnType<typeof lookupOrgMapping>>>;
	};
};

/** Scope the person asks for to get a refresh token. It confers nothing and is never minted onto a token. */
const OFFLINE_ACCESS = "offline_access";

/**
 * Pairs the organisation columns a profile row stores, for a refresh row, whose
 * label no reader decides from. No organisation: neither column. A profile that
 * names one by label only is refused: an ID is never derived from a label.
 */
function profileOrgStamp(
	profile: Doc<"oauth_scope_profiles"> | null,
	door: string,
) {
	const stamp = orgStampOrNull(
		CLERK_SLUG_COLUMNS,
		profile?.clerkOrgSlug,
		profile?.clerkOrgId || undefined,
	);
	if (stamp === null) {
		throw new ConvexError(
			`MINT_ORG_ID_REQUIRED: a token for organisation "${profile?.clerkOrgSlug}" needs a permanent org ID on its scope profile — ${JSON.stringify({ door })}`,
		);
	}
	return stamp;
}

/**
 * The one place an access token row is written. createAccessToken (mint) and
 * rotateRefreshToken (refresh) both come through here, so the seat agent is
 * resolved BY ID in the profile's own org on every path.
 */
async function mintAccessToken(
	ctx: MutationCtx,
	input: MintAccessTokenArgs,
): Promise<{
	id: Id<"oauth_access_tokens">;
	scope: string;
	/** What the row was stamped with, for the refresh row written beside it. */
	orgStamp: OrgStamp<"clerkOrgSlug", "clerkOrgId">;
}> {
	// A person refresh ROTATION is minted from the organisation's CURRENT mapping
	// row, capped by the scopes consented to; nothing the caller passed (and
	// nothing on the previous token) is the grant.
	const live = input.personRefresh?.orgMapping;
	const spent = input.personRefresh?.previous;
	const a: MintAccessTokenArgs =
		live !== undefined && spent !== undefined
			? {
					...input,
					scopes: (spent.grantedScopes ?? []).filter(
						(s) => spent.askedScopes?.includes(s) || live.scopes.includes(s),
					),
					fromAllowList: live.allowedOrchestrators,
					// A person READS the organisation's shared memory but WRITES only
					// team/<orgKey> (the same grant the person exchange mints).
					namespaceReadPrefixes: [
						`team/${live.clerkOrgSlug}`,
						`project/${live.clerkOrgSlug}`,
					],
					namespaceWritePrefixes: [`team/${live.clerkOrgSlug}`],
					clerkOrgSlug: live.clerkOrgSlug,
				}
			: input;
	// Seat identity by ID, resolved HERE (mint and refresh both come through
	// this door) from the profile in its own org; never from an argument.
	// The organisation's permanent ID comes from a source that carries it: the
	// caller's verified ID (a refreshed family), the organisation's live mapping
	// (a person rotation), the consent code, or the scope profile. It is NEVER
	// derived from a label: a profile's stored slug may already name another
	// organisation (task k1783fk8r6p795x9fxrzyt9evd8hcxm7).
	// The pair stored on the row: the ID from the first source that carries one and
	// the organisation's CURRENT label read by that ID. With no label passed, a
	// profile token takes its profile's organisation; a person token takes none.
	// A label with no ID-bearing source is refused (MINT_ORG_ID_REQUIRED): the ID
	// the label's current holder has would put a former holder's token under the
	// new holder.
	const labelled = a.clerkOrgSlug !== undefined;
	let orgName = a.clerkOrgSlug;
	let orgId: string | undefined;
	if (labelled) {
		orgId = a.clerkOrgId ?? a.personRefresh?.orgMapping?.clerkOrgId;
		if (orgId === undefined && a.codeHash !== undefined) {
			const codeHash = a.codeHash;
			const code = await ctx.db
				.query("oauth_person_codes")
				.withIndex("by_codeHash", (q) => q.eq("codeHash", codeHash))
				.unique();
			orgId = code?.orgId;
		}
	}
	if (orgId === undefined && (labelled || a.principal === undefined)) {
		const profile = await ctx.db
			.query("oauth_scope_profiles")
			.withIndex("by_profileId", (q) => q.eq("profileId", a.scopeProfile))
			.unique();
		orgId = profile?.clerkOrgId;
		orgName ??= profile?.clerkOrgSlug;
	}
	orgId ||= undefined;
	if (orgId === undefined && orgName !== undefined) {
		throw new ConvexError(
			`MINT_ORG_ID_REQUIRED: a token for organisation "${orgName}" needs a verified permanent org ID (consent code, scope profile or refreshed family); an ID derived from the label is refused`,
		);
	}
	const stampMapping =
		orgId === undefined ? null : await lookupOrgMapping(ctx, { clerkOrgId: orgId });
	const orgStamp = requireOrgStamp(
		CLERK_SLUG_COLUMNS,
		stampMapping?.clerkOrgSlug ?? a.clerkOrgSlug,
		orgId,
		"oauth:mintAccessToken",
	);
	const tokenClerkOrgId = orgStamp.clerkOrgId;
	const seatAgent = await resolveSeatAgent(ctx, {
		scopeProfile: a.scopeProfile,
		...(tokenClerkOrgId !== undefined ? { clerkOrgId: tokenClerkOrgId } : {}),
		principal: a.principal,
	});
	// A legacy seat profile (no agentId yet) that resolved its one agent inside its
	// own org is bound to that agent's ID now, so the next mint and refresh follow
	// the ID and the label fallback never runs again for this profile.
	if (seatAgent) {
		const seatProfile = await ctx.db
			.query("oauth_scope_profiles")
			.withIndex("by_profileId", (q) => q.eq("profileId", a.scopeProfile))
			.unique();
		if (seatProfile && seatProfile.agentId === undefined) {
			await ctx.db.patch(seatProfile._id, { agentId: seatAgent._id });
		}
	}
	// PERSON flow: the agent chosen at consent rides on the code row; it is stamped
	// on the token by ID (the field a seat token's agent uses), or the person's
	// decision to connect as themselves is. Read once here, at the one write door.
	const chosen =
		a.principal === "person" && a.personChoice !== undefined
			? a.personChoice
			: a.principal === "person" && a.codeHash !== undefined
				? await chosenAtConsent(ctx, a.codeHash)
				: null;
	// A profile token whose request is not exactly its profile's rights was NARROWED
	// by whoever minted it (an operator mint below the profile). The copy is then kept
	// as a narrowing of the live profile (tokenRights.ts), decided here from the row,
	// never from a flag the caller sends. A person token is derived from the live
	// organisation mapping and is never pinned.
	const mintProfile =
		a.principal === "person"
			? null
			: await ctx.db
					.query("oauth_scope_profiles")
					.withIndex("by_profileId", (q) => q.eq("profileId", a.scopeProfile))
					.unique();
	const pinned = mintProfile !== null && mintNarrowsProfile(a, mintProfile);
	const id = await ctx.db.insert("oauth_access_tokens", {
		tokenHash: a.tokenHash,
		clientId: a.clientId,
		userId: a.userId,
		scopes: a.scopes,
		scopeProfile: a.scopeProfile,
		fromAllowList: a.fromAllowList,
		namespaceReadPrefixes: a.namespaceReadPrefixes,
		namespaceWritePrefixes: a.namespaceWritePrefixes,
		...(pinned ? { rightsPinned: true } : {}),
		expiresAt: a.expiresAt,
		refreshTokenHash: a.refreshTokenHash,
		createdAt: Date.now(),
		// Label and permanent ID of one organisation (Pi ruling (d)).
		...orgStamp,
		...(a.codeHash !== undefined ? { codeHash: a.codeHash } : {}),
		...(a.orgRole !== undefined ? { orgRole: a.orgRole } : {}),
		...(a.principal !== undefined ? { principal: a.principal } : {}),
		// The family of an access token is the family of the refresh token it is
		// linked to: a rotation passes it explicitly; a token minted beside a first
		// refresh token (code exchange, provisioning) belongs to the family named by
		// that refresh token's own digest, so replaying it revokes this one too.
		...(familyForAccessToken(a) !== undefined
			? { familyId: familyForAccessToken(a) }
			: {}),
		...(seatAgent
			? { agentId: seatAgent._id, agentOrgId: seatAgent.orgSlug }
			: {}),
		...(chosen?.agent
			? { agentId: chosen.agent._id, agentOrgId: chosen.agent.orgSlug }
			: {}),
		...(chosen?.connectedAs !== undefined
			? { connectedAs: chosen.connectedAs }
			: {}),
	});
	if (a.personRefresh !== undefined) {
		if (
			a.principal !== "person" ||
			a.refreshTokenHash === undefined ||
			tokenClerkOrgId === undefined
		) {
			throw new ConvexError(
				"PERSON_REFRESH_REFUSED: a person refresh token needs a person token, its digest and an organisation with a permanent ID",
			);
		}
		const consented = a.personRefresh.previous;
		await ctx.db.insert("oauth_refresh_tokens", {
			tokenHash: a.refreshTokenHash,
			clientId: a.clientId,
			userId: a.userId,
			scopeProfile: a.scopeProfile,
			expiresAt: a.personRefresh.expiresAt,
			createdAt: Date.now(),
			...(a.familyId !== undefined ? { familyId: a.familyId } : {}),
			principal: "person",
			...orgStamp,
			orgRole: a.orgRole,
			...(chosen?.agent ? { agentId: chosen.agent._id } : {}),
			...(chosen?.connectedAs !== undefined
				? { connectedAs: chosen.connectedAs }
				: {}),
			...(chosen?.agentChoiceDeclined === true
				? { agentChoiceDeclined: true as const }
				: {}),
			// The consent record: what was minted at consent is the ceiling, what the
			// person asked for beyond the organisation's own is kept apart. A rotation
			// carries both forward unchanged.
			grantedScopes:
				consented?.grantedScopes ?? a.scopes.filter((s) => s !== OFFLINE_ACCESS),
			askedScopes:
				consented?.askedScopes ??
				a.personRefresh.requestedScopes.filter((s) => s !== OFFLINE_ACCESS),
		});
	}
	return { id, scope: a.scopes.join(" "), orgStamp };
}

/** What the person decided on the consent screen, read from the code row the token is minted from. */
async function chosenAtConsent(
	ctx: MutationCtx,
	codeHash: string,
): Promise<{
	agent: Doc<"agents"> | null;
	connectedAs?: "person";
	agentChoiceDeclined?: true;
} | null> {
	const code = await ctx.db
		.query("oauth_person_codes")
		.withIndex("by_codeHash", (q) => q.eq("codeHash", codeHash))
		.unique();
	if (code === null) return null;
	const agent =
		code.agentId === undefined ? null : await ctx.db.get(code.agentId);
	return {
		agent,
		...(code.connectedAs !== undefined
			? { connectedAs: code.connectedAs }
			: {}),
		...(code.agentChoiceDeclined === true
			? { agentChoiceDeclined: true as const }
			: {}),
	};
}

function familyForAccessToken(a: MintAccessTokenArgs): string | undefined {
	return a.familyId ?? a.refreshTokenHash;
}

export const createAccessToken = mutation({
	args: {
		tokenHash: v.string(),
		clientId: v.string(),
		userId: v.string(),
		scopes: v.array(v.string()),
		scopeProfile: v.string(),
		fromAllowList: v.array(v.string()),
		namespaceReadPrefixes: v.array(v.string()),
		namespaceWritePrefixes: v.array(v.string()),
		expiresAt: v.number(),
		refreshTokenHash: v.optional(v.string()),
		clerkOrgSlug: v.optional(v.string()),
		codeHash: v.optional(v.string()),
		orgRole: v.optional(v.string()),
		principal: v.optional(v.literal("person")),
		// Person exchange only: also write the person's refresh row (under
		// `refreshTokenHash`) in the same transaction. Raw token values never
		// reach Convex; only the digest does.
		personRefresh: v.optional(
			v.object({ expiresAt: v.number(), requestedScopes: v.array(v.string()) }),
		),
	},
	returns: v.id("oauth_access_tokens"),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("oauth:createAccessToken", …) at mcp-server/server-http.ts:889, mcp-server/server-http.ts:1032, mcp-server/server-http.ts:1520 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireServiceAccount(ctx, "oauth:createAccessToken");
		return (await mintAccessToken(ctx, args)).id;
	},
});

// Returned to bearer auth middleware — only the fields needed for enforcement.
const oauthContextShape = v.object({
	clientId: v.string(),
	userId: v.string(),
	scopes: v.array(v.string()),
	scopeProfile: v.string(),
	fromAllowList: v.array(v.string()),
	namespaceReadPrefixes: v.array(v.string()),
	namespaceWritePrefixes: v.array(v.string()),
	expiresAt: v.number(),
	clerkOrgSlug: v.optional(v.string()),
	// The org's permanent Clerk org ID, read live from its ACTIVE mapping row.
	orgClerkId: v.optional(v.string()),
	orgRole: v.optional(v.string()),
	principal: v.optional(v.literal("person")),
	// The agent this token acts as, by ROW ID, re-read against the live agent
	// (name = its CURRENT label). null: an org-level seat (no agent resolved in the
	// profile's own org), a person token, or a stamp whose agent is no longer
	// active. Always present, so a reader can tell "none" from "provider predates
	// the stamp" (key absent).
	seatAgent: v.union(
		v.object({
			agentId: v.id("agents"),
			orgId: v.string(),
			agentName: v.string(),
		}),
		v.null(),
	),
	// The agent a PERSON token acts as: the one active agent of the token's org whose
	// `personalAgentOf` is this person (@vantageos/cloud-identity `resolvePersonalAgent`),
	// by ROW ID with its CURRENT label. null: the person stays the person (not a person
	// token, or no / several / inactive designations). Optional so a reader built before
	// this field existed is unaffected; always emitted by this lookup.
	// `onRoster`: that agent's ID is on the org's roster by ID, read LIVE on this
	// request (false: not listed, no roster by ID, or the org is unmapped / inactive).
	// Absent only from a provider that predates it. The MCP's write gate reads it; the
	// token's minted label snapshot never decides for an agent resolved by ID.
	personalAgent: v.optional(
		v.union(
			v.object({
				agentId: v.id("agents"),
				orgId: v.string(),
				agentName: v.string(),
				onRoster: v.optional(v.boolean()),
			}),
			v.null(),
		),
	),
});

// ─────────────────────────────────────────────────────────────────────────────
// getAccessTokenByHash — service account only.
//
// `args.tokenHash` is `sha256Hex(accessToken)`, hashed CLIENT-SIDE so the raw
// bearer never crosses the wire to Convex. The caller is the MCP server's
// bearer-auth middleware (mcp-server/src/auth.ts case (2)), which reaches
// Convex through `internalClient()`: every call it makes carries the MCP
// server's service-account identity, so this lookup runs with an identity even
// though the BEARER being verified has none yet. An earlier version of this
// comment said a `ctx.auth` gate would break that caller; it does not, the
// identity that matters is the service's, not the bearer's.
//
// The lookup answers the same `null` for an unknown, revoked or expired hash,
// and never returns a stored hash or secret.
// ─────────────────────────────────────────────────────────────────────────────
export const getAccessTokenByHash = query({
	args: { tokenHash: v.string() },
	returns: v.union(oauthContextShape, v.null()),
	handler: async (ctx, args) => {
		// isolation-contract: NO reactive subscriber — enumerated with
		// `git -C /root/coding/vantage-peers-dashboard grep -nE "api\.oauth\." {origin/main,0466fac} -- app components hooks lib contexts providers` -> 0 hits at both commits
		// (vantage-peers-dashboard e2dc58f and 0466fac). The refusal stays a RAISE: `requireServiceAccount` throws for any caller other than the fleet service account (the only reader is an imperative service call, never a useQuery), so no render exists for a throw to crash.
		await requireServiceAccount(ctx, "oauth:getAccessTokenByHash");
		const row = await ctx.db
			.query("oauth_access_tokens")
			.withIndex("by_tokenHash", (q) => q.eq("tokenHash", args.tokenHash))
			.unique();
		if (!row) return null;
		if (row.revokedAt !== undefined) return null;
		if (row.expiresAt < Date.now()) return null;
		// A Client ID Metadata Document client the operator has listed holds no
		// access, whenever its token was minted (derived live, never from a copy).
		if (await isDocumentClientDenied(ctx, row.clientId)) return null;
		const agent = await liveSeatAgent(ctx, row);
		// A PERSON token acts as the agent that person designates, decided by the
		// package (convex/lib/personalAgent.ts); every other token resolves none.
		const personal = await personalAgentOfToken(
			ctx,
			row,
			"oauth:getAccessTokenByHash",
		);
		// The organisation is the permanent ID stamped on the token at mint, never the
		// slug: a slug is a renamable label another organisation can take over, so a
		// slug read hands the new holder the previous holder's token (task
		// k1783fk8r6p795x9fxrzyt9evd8hcxm7, the same class as orgRoster's
		// mappingOfAccessToken, #1624). A row that names an organisation only by its
		// label is refused: re-deriving the ID from the label's CURRENT holder would
		// be the same takeover read under another name. The mapping row read BY ID
		// supplies the permanent ID (the MCP admits that org's own `team/<id>`
		// namespace for reads on it, auth.ts checkNamespaceRead) and the org's
		// CURRENT label, which is what the MCP hands to every label-keyed door.
		if (row.clerkOrgId === undefined && row.clerkOrgSlug !== undefined) {
			return null;
		}
		const orgMapping =
			row.clerkOrgId === undefined
				? null
				: await lookupOrgMapping(ctx, { clerkOrgId: row.clerkOrgId });
		// A token that carries an organisation is only as good as that organisation's
		// mapping: a missing row or `isActive === false` is a DENY, answered like an
		// unknown / revoked / expired token, never a populated context with the org
		// fields dropped (.claude/rules/http-boundary-derives-from-principal.md,
		// rule 2; task k17fhnxz9sbqptg0tesxktv7es8hd360). A token that never
		// carried an organisation (fleet / catalog) skips this and is served as before.
		if (row.clerkOrgId !== undefined && (orgMapping === null || !orgMapping.isActive)) {
			return null;
		}
		const orgClerkId =
			orgMapping !== null && orgMapping.isActive
				? orgMapping.clerkOrgId
				: undefined;
		const orgLabel = orgClerkId === undefined ? undefined : orgMapping?.clerkOrgSlug;
		// Is the resolved personal agent's ID on its organisation's roster BY ID right
		// now? The scope is the org's own member scope built from the mapping row read
		// above (withOrgScope, actForOrgMapping), the listing is the package's
		// (isAgentOnScopeRoster -> assertPrincipalListed): no name is read and the
		// token's label snapshot is not an input. An unmapped / inactive org lists
		// nobody; so does a mapping with no roster by ID (refused by default).
		let onRoster: boolean | undefined;
		if (personal !== null) {
			if (orgMapping === null || !orgMapping.isActive) {
				onRoster = false;
			} else {
				const orgScope = await withOrgScope(ctx, {
					refuseWithoutThrow: true,
					actForOrgMapping: orgMapping,
				});
				onRoster = await isAgentOnScopeRoster(
					ctx,
					orgScope,
					personal.agentId,
					"oauth:getAccessTokenByHash",
				);
			}
		}
		// The rights are derived NOW, never read from the copy made at mint
		// (convex/lib/tokenRights.ts; task k17dhntq3m2w5x3x1jtdmkkba18hek7m). A person
		// token follows the organisation's live mapping, any other token its live
		// scope profile row. No grant source (profile gone or re-pointed to another
		// organisation, person with no active mapping) is a DENY, answered like an
		// unknown token.
		let rights: ReturnType<typeof profileTokenRights>;
		if (row.principal === "person") {
			rights =
				orgMapping !== null && orgMapping.isActive
					? personTokenRights(orgMapping)
					: null;
		} else {
			const liveProfile = await ctx.db
				.query("oauth_scope_profiles")
				.withIndex("by_profileId", (q) => q.eq("profileId", row.scopeProfile))
				.unique();
			rights = profileTokenRights(row, liveProfile);
		}
		if (rights === null) return null;
		return {
			clientId: row.clientId,
			userId: row.userId,
			scopes: row.scopes,
			scopeProfile: row.scopeProfile,
			fromAllowList: rights.fromAllowList,
			namespaceReadPrefixes: rights.namespaceReadPrefixes,
			namespaceWritePrefixes: rights.namespaceWritePrefixes,
			expiresAt: row.expiresAt,
			...(orgLabel !== undefined ? { clerkOrgSlug: orgLabel } : {}),
			...(orgClerkId !== undefined ? { orgClerkId } : {}),
			...(row.orgRole !== undefined ? { orgRole: row.orgRole } : {}),
			...(row.principal !== undefined ? { principal: row.principal } : {}),
			seatAgent: agent
				? { agentId: agent._id, orgId: agent.orgSlug, agentName: agent.name }
				: null,
			personalAgent:
				personal === null
					? null
					: {
							...personal,
							// LIVE, by ID, through the package.
							...(onRoster === undefined ? {} : { onRoster }),
						},
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// REFRESH TOKENS
// ─────────────────────────────────────────────────────────────────────────────

// Gated by identity — only the HTTP server may issue refresh tokens.
export const createRefreshToken = mutation({
	args: {
		tokenHash: v.string(),
		clientId: v.string(),
		userId: v.string(),
		scopeProfile: v.string(),
		expiresAt: v.number(),
	},
	returns: v.id("oauth_refresh_tokens"),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("oauth:createRefreshToken", …) at mcp-server/server-http.ts:1021 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireServiceAccount(ctx, "oauth:createRefreshToken");
		const profile = await ctx.db
			.query("oauth_scope_profiles")
			.withIndex("by_profileId", (q) => q.eq("profileId", args.scopeProfile))
			.unique();
		const orgStamp = profileOrgStamp(profile, "oauth:createRefreshToken");
		return await ctx.db.insert("oauth_refresh_tokens", {
			tokenHash: args.tokenHash,
			clientId: args.clientId,
			userId: args.userId,
			scopeProfile: args.scopeProfile,
			expiresAt: args.expiresAt,
			createdAt: Date.now(),
			...orgStamp,
		});
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// getRefreshTokenByHash — service account only. Same reasoning as
// `getAccessTokenByHash`: `args.tokenHash` is `sha256Hex(refreshToken)`, hashed
// client-side, and the sole caller is the MCP server's `/oauth/token`
// refresh-grant path through `internalClient()` (service-account identity on
// every call). The returned `scopeProfile` is re-resolved against the CURRENT
// `oauth_scope_profiles` row during token re-issue, never trusted verbatim.
// ─────────────────────────────────────────────────────────────────────────────
export const getRefreshTokenByHash = query({
	args: { tokenHash: v.string() },
	returns: v.union(
		v.object({
			clientId: v.string(),
			userId: v.string(),
			scopeProfile: v.string(),
			expiresAt: v.number(),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		// isolation-contract: NO reactive subscriber — enumerated with
		// `git -C /root/coding/vantage-peers-dashboard grep -nE "api\.oauth\." {origin/main,0466fac} -- app components hooks lib contexts providers` -> 0 hits at both commits
		// (vantage-peers-dashboard e2dc58f and 0466fac). The refusal stays a RAISE: `requireServiceAccount` throws for any caller other than the fleet service account (the only reader is an imperative service call, never a useQuery), so no render exists for a throw to crash.
		await requireServiceAccount(ctx, "oauth:getRefreshTokenByHash");
		const row = await ctx.db
			.query("oauth_refresh_tokens")
			.withIndex("by_tokenHash", (q) => q.eq("tokenHash", args.tokenHash))
			.unique();
		if (!row) return null;
		if (row.revokedAt !== undefined) return null;
		if (row.expiresAt < Date.now()) return null;
		// A listed Client ID Metadata Document client holds nothing, refresh included.
		if (await isDocumentClientDenied(ctx, row.clientId)) return null;
		return {
			clientId: row.clientId,
			userId: row.userId,
			scopeProfile: row.scopeProfile,
			expiresAt: row.expiresAt,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// getRefreshTokenForGrant - service account only. The refresh grant's first
// read: which client must authenticate before anything is spent. Unlike
// getRefreshTokenByHash it also answers for an already-SPENT token (`spent:
// true`), so the grant can authenticate the presenting client and then let
// rotateRefreshToken treat the presentation as a replay. An unknown token, or an
// unspent one past its expiry, answers null.
// ─────────────────────────────────────────────────────────────────────────────
export const getRefreshTokenForGrant = query({
	args: { presentedHash: v.string() },
	returns: v.union(
		v.object({
			clientId: v.string(),
			userId: v.string(),
			scopeProfile: v.string(),
			expiresAt: v.number(),
			spent: v.boolean(),
			// Present ONLY on a person row: the /token grant sends it to
			// oauth:rotateRefreshToken. A seat row carries no such key.
			principal: v.optional(v.literal("person")),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		// isolation-contract: NO reactive subscriber — enumerated with
		// `grep -rnE "api\.oauth\." app components hooks lib contexts providers` in vantage-peers-dashboard -> 0 hits. The refusal stays a RAISE: `requireServiceAccount` throws for any caller other than the fleet service account (the only reader is the MCP server's imperative /token call, never a useQuery).
		await requireServiceAccount(ctx, "oauth:getRefreshTokenForGrant");
		const row = await ctx.db
			.query("oauth_refresh_tokens")
			.withIndex("by_tokenHash", (q) => q.eq("tokenHash", args.presentedHash))
			.unique();
		if (!row) return null;
		if (await isDocumentClientDenied(ctx, row.clientId)) return null;
		const spent = row.revokedAt !== undefined;
		if (!spent && row.expiresAt < Date.now()) return null;
		return {
			clientId: row.clientId,
			userId: row.userId,
			scopeProfile: row.scopeProfile,
			expiresAt: row.expiresAt,
			spent,
			...(row.principal === "person" ? { principal: row.principal } : {}),
		};
	},
});

/** Tokens revoked per table, per transaction, when a refresh family is revoked. */
export const FAMILY_REVOKE_BATCH = 500;

/**
 * Revokes up to FAMILY_REVOKE_BATCH LIVE refresh tokens and as many live access
 * tokens of one family, reading each table through `by_familyId`
 * (familyId, revokedAt = undefined) so a batch only ever sees rows still to do.
 * Returns whether either table held more than one batch.
 */
async function revokeFamilyBatch(
	ctx: MutationCtx,
	familyId: string,
): Promise<boolean> {
	const now = Date.now();
	const refresh = await ctx.db
		.query("oauth_refresh_tokens")
		.withIndex("by_familyId", (q) =>
			q.eq("familyId", familyId).eq("revokedAt", undefined),
		)
		.take(FAMILY_REVOKE_BATCH + 1);
	for (const row of refresh.slice(0, FAMILY_REVOKE_BATCH)) {
		await ctx.db.patch(row._id, { revokedAt: now });
	}
	const access = await ctx.db
		.query("oauth_access_tokens")
		.withIndex("by_familyId", (q) =>
			q.eq("familyId", familyId).eq("revokedAt", undefined),
		)
		.take(FAMILY_REVOKE_BATCH + 1);
	for (const row of access.slice(0, FAMILY_REVOKE_BATCH)) {
		await ctx.db.patch(row._id, { revokedAt: now });
	}
	return (
		refresh.length > FAMILY_REVOKE_BATCH || access.length > FAMILY_REVOKE_BATCH
	);
}

/** Continuation of a family revoke too large for one transaction. Internal only. */
export const continueFamilyRevoke = internalMutation({
	args: { familyId: v.string() },
	returns: v.null(),
	handler: async (ctx, args) => {
		if (await revokeFamilyBatch(ctx, args.familyId)) {
			await ctx.scheduler.runAfter(0, internal.oauth.continueFamilyRevoke, args);
		}
		return null;
	},
});

/** Access tokens revoked per index, per transaction, when a removed member's tokens are revoked. */
export const MEMBER_REVOKE_BATCH = 100;

/**
 * Revokes the LIVE tokens of one person in one organisation (task
 * k17fxe8feeq1k2rb1ggj76e97s8h7m7k, half A). A person's token carries
 * `userId = <Clerk user id>` (mcp-server/server-http.ts, authorization_code
 * flow), the same key as `orgMembership.clerkUserId`; a seat's carries its NAME.
 * Reads go through `by_user_org_id` (userId, org id,
 * revokedAt = undefined), so a batch only ever sees rows still to do and a token
 * of the same person in ANOTHER org is never read. Each revoked access token's
 * refresh family is revoked with it (`revokeFamilyBatch`). Returns whether either
 * index held more than one batch.
 */
async function revokeMemberTokensBatch(
	ctx: MutationCtx,
	args: { userId: string; clerkOrgId: string },
): Promise<boolean> {
	const now = Date.now();
	const families = new Set<string>();
	let more = false;
	const revoke = async (
		rows: Array<Doc<"oauth_access_tokens">>,
	): Promise<void> => {
		if (rows.length > MEMBER_REVOKE_BATCH) more = true;
		for (const row of rows.slice(0, MEMBER_REVOKE_BATCH)) {
			await ctx.db.patch(row._id, { revokedAt: now });
			const family = row.familyId ?? row.refreshTokenHash;
			if (family !== undefined) families.add(family);
		}
	};
	const clerkOrgId = args.clerkOrgId;
	await revoke(
		await ctx.db
			.query("oauth_access_tokens")
			.withIndex("by_user_org_id", (q) =>
				q
					.eq("userId", args.userId)
					.eq("clerkOrgId", clerkOrgId)
					.eq("revokedAt", undefined),
			)
			.take(MEMBER_REVOKE_BATCH + 1),
	);
	// A PERSON refresh row names its person and organisation itself, so the
	// removal reaches it even when no access token of the family remains.
	const refreshRows = await ctx.db
		.query("oauth_refresh_tokens")
		.withIndex("by_user_org_id", (q) =>
			q
				.eq("userId", args.userId)
				.eq("clerkOrgId", clerkOrgId)
				.eq("revokedAt", undefined),
		)
		.take(MEMBER_REVOKE_BATCH + 1);
	if (refreshRows.length > MEMBER_REVOKE_BATCH) more = true;
	for (const row of refreshRows.slice(0, MEMBER_REVOKE_BATCH)) {
		families.add(row.familyId ?? row.tokenHash);
	}
	for (const familyId of families) {
		await revokeFamilyWithRoot(ctx, familyId);
	}
	return more;
}

/**
 * Revokes a whole refresh family: its FIRST refresh token (it carries no
 * familyId, its own digest is the family, so the family index does not hold it)
 * and every other live refresh and access token of the family; a family larger
 * than one batch continues on its own.
 */
async function revokeFamilyWithRoot(
	ctx: MutationCtx,
	familyId: string,
): Promise<void> {
	const first = await ctx.db
		.query("oauth_refresh_tokens")
		.withIndex("by_tokenHash", (q) => q.eq("tokenHash", familyId))
		.unique();
	if (first !== null && first.revokedAt === undefined) {
		await ctx.db.patch(first._id, { revokedAt: Date.now() });
	}
	if (await revokeFamilyBatch(ctx, familyId)) {
		await ctx.scheduler.runAfter(0, internal.oauth.continueFamilyRevoke, {
			familyId,
		});
	}
}

/**
 * Called by `orgMembership` when Clerk removed a member (webhook delete event and
 * the reconcile tombstone path). Internal only; self-schedules while a batch was
 * full.
 */
export const revokeMemberTokens = internalMutation({
	args: {
		userId: v.string(),
		clerkOrgId: v.string(),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		if (await revokeMemberTokensBatch(ctx, args)) {
			await ctx.scheduler.runAfter(0, internal.oauth.revokeMemberTokens, args);
		}
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// rotateRefreshToken - service account only. The refresh grant's ONE door
// (module M3): the presented refresh token is looked up, spent, and its
// replacement pair minted in a single transaction.
//
//   ok       the token was live and belonged to `clientId`; it is spent, a new
//            refresh token and a new access token exist, both in its FAMILY.
//   reused   the token was ALREADY spent (or revoked): somebody holds a copy, so
//            every access and refresh token of its family is revoked (RFC 6749
//            s10.4, RFC 9700 s4.14), exactly as the person-code path revokes the
//            tokens of a replayed code. Whoever redeemed first loses the pair.
//   invalid  unknown, expired, or presented by a client that is not the token's
//            own. Nothing is spent and nothing is minted.
//
// The family id is the digest of the first refresh token of the grant; each
// rotation copies it onto the pair it mints. Of two concurrent presentations the
// transaction serialises them: one is `ok`, the other `reused`.
// ─────────────────────────────────────────────────────────────────────────────
/** The package's verdict on "is this person a live member of this organisation (by permanent ID)". */
async function resolveLiveMember(
	ctx: MutationCtx,
	personId: string,
	verifiedOrgId: string,
	door: string,
) {
	return await resolveActingPrincipal(
		{ kind: "person", personId, verifiedOrgId },
		{
			...personPrincipalLookups(ctx),
			...ownerMembershipLookups(ctx),
		},
		door,
	);
}

export const rotateRefreshToken = mutation({
	args: {
		presentedHash: v.string(),
		// The client that authenticated at /token; must be the token's own.
		clientId: v.string(),
		// SEAT rows: the scope profile snapshot the pair is minted from (the grant
		// re-resolves authority from the CURRENT profile row, never from the old
		// token). Required for a seat row, ignored for a PERSON row, whose grant is
		// re-resolved here from the member, the agent and the organisation.
		scopeProfile: v.optional(v.string()),
		scopes: v.optional(v.array(v.string())),
		fromAllowList: v.optional(v.array(v.string())),
		namespaceReadPrefixes: v.optional(v.array(v.string())),
		namespaceWritePrefixes: v.optional(v.array(v.string())),
		clerkOrgSlug: v.optional(v.string()),
		accessExpiresAt: v.number(),
		refreshExpiresAt: v.number(),
	},
	returns: v.union(
		v.object({
			status: v.literal("ok"),
			// The replacement pair, generated HERE and returned once: no caller
			// chooses (or sends) the values it will be handed.
			issued: v.object({ refresh: v.string(), access: v.string() }),
			// PERSON rows only: the scopes of the NEW access token, space separated
			// (OAuth `scope`). A seat answer carries no such key.
			scope: v.optional(v.string()),
		}),
		v.object({ status: v.literal("reused") }),
		v.object({ status: v.literal("invalid") }),
		// A live token whose person, agent or organisation no longer qualifies, or
		// whose family is past its absolute lifetime; a SEAT family also lands here
		// with `organisation-inactive`, `organisation-id-missing` (a label but no
		// permanent ID in the lineage) or `organisation-mismatch` (the profile now
		// names another ID). The whole family is revoked and nothing is minted.
		v.object({ status: v.literal("refused"), reason: v.string() }),
	),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("oauth:rotateRefreshToken", …) at mcp-server/server-http.ts (the /token refresh_token grant, imperative); never from a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireServiceAccount(ctx, "oauth:rotateRefreshToken");
		const row = await ctx.db
			.query("oauth_refresh_tokens")
			.withIndex("by_tokenHash", (q) => q.eq("tokenHash", args.presentedHash))
			.unique();
		if (!row) return { status: "invalid" as const };
		// A listed Client ID Metadata Document client cannot rotate. The family is
		// NOT revoked: the denial is derived, so a lift restores it.
		if (await isDocumentClientDenied(ctx, row.clientId)) {
			return { status: "refused" as const, reason: "client-denied" };
		}
		const familyId = row.familyId ?? row.tokenHash;
		if (row.revokedAt !== undefined) {
			// REPLAY of a spent token: revoke what its descent was given.
			if (await revokeFamilyBatch(ctx, familyId)) {
				await ctx.scheduler.runAfter(0, internal.oauth.continueFamilyRevoke, {
					familyId,
				});
			}
			return { status: "reused" as const };
		}
		if (row.expiresAt < Date.now()) return { status: "invalid" as const };
		if (row.clientId !== args.clientId) return { status: "invalid" as const };
		if (row.principal === "person") {
			const door = "oauth:rotateRefreshToken";
			const now = Date.now();
			// Past this point a failure is a REFUSAL: the family is revoked (a thrown
			// error would roll the revocation back) and nothing is minted.
			const refuse = async (reason: string) => {
				await revokeFamilyWithRoot(ctx, familyId);
				return { status: "refused" as const, reason };
			};

			// C4 - absolute family expiry, measured from the first token of the family.
			const root =
				row.familyId === undefined
					? row
					: await ctx.db
							.query("oauth_refresh_tokens")
							.withIndex("by_tokenHash", (q) => q.eq("tokenHash", familyId))
							.unique();
			if (root === null) return await refuse("family-root-missing");
			const familyDeadline = root.createdAt + personRefreshFamilyMaxMs();
			if (now >= familyDeadline) return await refuse("family-expired");

			// C1 - the choices must be on the row; nothing is defaulted.
			if (
				row.clerkOrgId === undefined ||
				row.grantedScopes === undefined ||
				row.askedScopes === undefined ||
				(row.agentId === undefined && row.connectedAs !== "person")
			) {
				return await refuse("consent-record-incomplete");
			}
			const orgMapping = await lookupOrgMapping(ctx, { clerkOrgId: row.clerkOrgId });
			if (orgMapping === null || !orgMapping.isActive) {
				return await refuse("organisation-inactive");
			}
			const member = await resolveLiveMember(
				ctx,
				row.userId,
				row.clerkOrgId,
				door,
			);
			if (!member.ok) return await refuse("not-a-member");

			let choice: {
				agent: Doc<"agents"> | null;
				connectedAs?: "person";
				agentChoiceDeclined?: true;
			};
			if (row.agentId !== undefined) {
				let personal: Awaited<ReturnType<typeof personalAgentOfToken>>;
				try {
					personal = await personalAgentOfToken(
						ctx,
						{
							principal: "person",
							userId: row.userId,
							clerkOrgSlug: orgMapping.clerkOrgSlug,
							clerkOrgId: row.clerkOrgId,
							agentId: row.agentId,
							...(row.connectedAs !== undefined
								? { connectedAs: row.connectedAs }
								: {}),
						},
						door,
					);
				} catch (err: unknown) {
					if (err instanceof ConvexError && typeof err.data === "string") {
						return await refuse("agent-unavailable");
					}
					throw err;
				}
				if (personal === null || personal.agentId !== row.agentId) {
					return await refuse("agent-unavailable");
				}
				const orgScope = await withOrgScope(ctx, {
					refuseWithoutThrow: true,
					actForOrgMapping: orgMapping,
				});
				if (!(await isAgentOnScopeRoster(ctx, orgScope, personal.agentId, door))) {
					return await refuse("agent-off-roster");
				}
				const agent = await ctx.db.get(personal.agentId);
				if (agent === null) return await refuse("agent-unavailable");
				choice = { agent };
			} else {
				// An agent-less family whose consent never declined an offer (minted
				// before the screen listed the person's own agent, or when nothing was
				// on offer) is refused once the person HAS a choice: the client re-runs
				// authorization and the person meets the consent page. A refresh never
				// shows it, so without this the family would stay agent-less for its
				// whole life (task k177e8dyrnykk3c56yf2b0pgfs8hhz06).
				if (
					row.agentChoiceDeclined !== true &&
					(await agentChoiceOffered(
						ctx,
						row.userId,
						{ id: row.clerkOrgId, key: orgMapping.clerkOrgSlug },
						row.orgRole ?? "",
					))
				) {
					return await refuse("agent-choice-pending");
				}
				choice = {
					agent: null,
					connectedAs: "person",
					...(row.agentChoiceDeclined === true
						? { agentChoiceDeclined: true as const }
						: {}),
				};
			}

			const refreshToken = randomOpaqueHex(32);
			const accessToken = randomOpaqueHex(32);
			const nextRefreshHash = await sha256Hex(refreshToken);
			const nextAccessHash = await sha256Hex(accessToken);
			await ctx.db.patch(row._id, { revokedAt: now });
			// The ONE write door mints the pair. The grant (scopes, allowed
			// orchestrators, namespaces) is derived there from the organisation's
			// CURRENT mapping, capped by the scopes consented to; the empty grant
			// fields below are ignored by it for a rotation (see personRefresh).
			const minted = await mintAccessToken(ctx, {
				tokenHash: nextAccessHash,
				clientId: row.clientId,
				userId: row.userId,
				scopes: [],
				scopeProfile: row.scopeProfile,
				fromAllowList: [],
				namespaceReadPrefixes: [],
				namespaceWritePrefixes: [],
				expiresAt: args.accessExpiresAt,
				refreshTokenHash: nextRefreshHash,
				familyId,
				principal: "person",
				orgRole: row.orgRole,
				personChoice: choice,
				personRefresh: {
					// Sliding window, never past the family's absolute deadline.
					expiresAt: Math.min(args.refreshExpiresAt, familyDeadline),
					requestedScopes: [],
					previous: row,
					orgMapping,
				},
			});
			return {
				status: "ok" as const,
				issued: { refresh: refreshToken, access: accessToken },
				scope: minted.scope,
			};
		}
		// SEAT row: its grant is the scope profile snapshot the caller sends.
		if (
			args.scopeProfile === undefined ||
			args.scopes === undefined ||
			args.fromAllowList === undefined ||
			args.namespaceReadPrefixes === undefined ||
			args.namespaceWritePrefixes === undefined
		) {
			throw new ConvexError(
				"SEAT_ROTATION_ARGS_REQUIRED: a seat refresh token is rotated from its scope profile snapshot (scopeProfile, scopes, fromAllowList, namespaceReadPrefixes, namespaceWritePrefixes)",
			);
		}
		const { scopeProfile, scopes, fromAllowList } = args;
		const { namespaceReadPrefixes, namespaceWritePrefixes } = args;
		// Half B (task k17fxe8feeq1k2rb1ggj76e97s8h7m7k): a removed member's
		// refresh token is refused, before anything is spent or minted.
		//
		// A person is recognised by the family's access tokens (`principal:
		// "person"`, carried forward below on every rotation), never by the refresh
		// row, which carries none; a seat's family has none and passes untouched.
		// The package decides the rest: `resolveActingPrincipal` resolves the person
		// by (user id, the profile's permanent org id) through the live
		// `orgMembership` row (a tombstoned or absent row is no member) and its
		// refusal is carried untouched. A person whose organisation cannot be named
		// is refused by the same call, never defaulted.
		const lineage = await ctx.db
			.query("oauth_access_tokens")
			.withIndex("by_familyId", (q) => q.eq("familyId", familyId))
			.take(1);
		const personLineage =
			lineage[0]?.principal === "person" ? lineage[0] : undefined;
		// An organisation-bound family whose mapping is missing or inactive is
		// refused the way a person row is (`organisation-inactive`): the family is
		// revoked and nothing is minted (task k17fhnxz9sbqptg0tesxktv7es8hd360). The
		// key is the permanent ID stamped on the family's access token, never a label.
		const lineageOrgId = lineage[0]?.clerkOrgId;
		// The family's current label, read BY that ID (never the other way round);
		// it is what the rotated token is stamped with when the transport sent none.
		let lineageOrgLabel: string | undefined;
		if (lineageOrgId !== undefined) {
			const lineageMapping = await lookupOrgMapping(ctx, { clerkOrgId: lineageOrgId });
			if (lineageMapping === null || !lineageMapping.isActive) {
				await revokeFamilyWithRoot(ctx, familyId);
				return { status: "refused" as const, reason: "organisation-inactive" };
			}
			lineageOrgLabel = lineageMapping.clerkOrgSlug;
		}
		// Task k175gb5yzb6p7y46n63t9x987d8hes7f: a SEAT family's rotated token
		// carries the family's own permanent ID, exactly as a person's does. The ID
		// is never taken from the profile (it may have been re-pointed since mint)
		// and never derived from the label (the #1624 slug-takeover rule).
		//   lineage ID, profile names another ID -> refused, organisation-mismatch
		//   no lineage ID, a label is named        -> refused, organisation-id-missing
		//   no lineage ID, no label                -> profile-only token, as before
		if (personLineage === undefined) {
			const refuseSeat = async (reason: string) => {
				await revokeFamilyWithRoot(ctx, familyId);
				return { status: "refused" as const, reason };
			};
			if (lineageOrgId === undefined) {
				if (args.clerkOrgSlug !== undefined) {
					return await refuseSeat("organisation-id-missing");
				}
			} else {
				const seatProfile = await ctx.db
					.query("oauth_scope_profiles")
					.withIndex("by_profileId", (q) => q.eq("profileId", scopeProfile))
					.unique();
				if (
					seatProfile?.clerkOrgId !== undefined &&
					seatProfile.clerkOrgId !== lineageOrgId
				) {
					return await refuseSeat("organisation-mismatch");
				}
			}
		}
		if (personLineage !== undefined) {
			const resolvedMember = await resolveLiveMember(
				ctx,
				row.userId,
				// The family's own permanent ID, stamped on its person access token at
				// mint. `args.clerkOrgSlug` is a label the transport sends and is never
				// the key: its current holder may be another organisation (task
				// k1783fk8r6p795x9fxrzyt9evd8hcxm7). Cast on purpose: an absent ID must
				// reach the package's credential schema (credential-invalid), not be
				// papered over here.
				personLineage.clerkOrgId as string,
				"oauth:rotateRefreshToken",
			);
			if (!resolvedMember.ok) throw refusalError(resolvedMember.refusal);
		}

		const refreshToken = randomOpaqueHex(32);
		const accessToken = randomOpaqueHex(32);
		const nextRefreshHash = await sha256Hex(refreshToken);
		const nextAccessHash = await sha256Hex(accessToken);
		await ctx.db.patch(row._id, { revokedAt: Date.now() });
		const minted = await mintAccessToken(ctx, {
			tokenHash: nextAccessHash,
			clientId: row.clientId,
			userId: row.userId,
			scopes,
			scopeProfile,
			fromAllowList,
			namespaceReadPrefixes,
			namespaceWritePrefixes,
			expiresAt: args.accessExpiresAt,
			refreshTokenHash: nextRefreshHash,
			// The label only opens the mint's org branch; the stamped pair is the
			// family's ID with its current label read by that ID.
			...(args.clerkOrgSlug !== undefined || lineageOrgLabel !== undefined
				? { clerkOrgSlug: args.clerkOrgSlug ?? lineageOrgLabel }
				: {}),
			// The family's own permanent ID (seat and person alike); the mint stamps it.
			...(lineageOrgId !== undefined ? { clerkOrgId: lineageOrgId } : {}),
			familyId,
			// A person's descent stays a person's, so the next rotation still checks
			// the membership.
			...(personLineage !== undefined
				? { principal: "person" as const, orgRole: personLineage.orgRole }
				: {}),
		});
		await ctx.db.insert("oauth_refresh_tokens", {
			tokenHash: nextRefreshHash,
			clientId: row.clientId,
			userId: row.userId,
			scopeProfile,
			expiresAt: args.refreshExpiresAt,
			createdAt: Date.now(),
			familyId,
			...minted.orgStamp,
		});
		return {
			status: "ok" as const,
			issued: { refresh: refreshToken, access: accessToken },
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// PERSON REFRESH TOKENS (task k17bgdk3j5r4dns1m132xag8rh8hasmk)
//
// A person connection (ChatGPT / Claude / Grok through /authorize -> consent ->
// /token) is given a refresh token. It is NOT a seat's: a seat refresh
// re-resolves authority from a scope profile, which a person token must never be
// bound to. The refresh row records only the CHOICES made at consent (person,
// organisation, agent, scopes); every refresh re-resolves the AUTHORITY live.
//
//   createAccessToken          (personRefresh) writes the first refresh row beside
//                              the access token of the person exchange
//   rotateRefreshToken         the refresh grant's door; a person row takes its own branch
//   revokePersonRefreshTokens  internal: agent deactivated / organisation off
//
// The membership removal path (revokeMemberTokens) reaches these rows too.
// ─────────────────────────────────────────────────────────────────────────────

/** Refresh rows revoked per transaction by revokePersonRefreshTokens. */
export const PERSON_REFRESH_REVOKE_BATCH = 100;

/**
 * Revokes the live refresh tokens naming one agent (person rows), or one
 * organisation by permanent ID (person and seat rows), with their families. Internal only; one door for
 * both triggers (agent deactivated; organisation deactivated), self-scheduling
 * while a batch was full. The member-removal trigger goes through
 * revokeMemberTokens. Live re-resolution at refresh refuses the same cases even
 * when no trigger fired; this closes the window at once.
 */
export const revokePersonRefreshTokens = internalMutation({
	args: {
		agentId: v.optional(v.id("agents")),
		clerkOrgId: v.optional(v.string()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const { agentId, clerkOrgId } = args;
		if ((agentId === undefined) === (clerkOrgId === undefined)) {
			throw new ConvexError(
				"PERSON_REFRESH_REVOKE_SCOPE: name exactly one of agentId, clerkOrgId",
			);
		}
		const rows =
			agentId !== undefined
				? await ctx.db
						.query("oauth_refresh_tokens")
						.withIndex("by_agentId", (q) =>
							q.eq("agentId", agentId).eq("revokedAt", undefined),
						)
						.take(PERSON_REFRESH_REVOKE_BATCH + 1)
				: await ctx.db
						.query("oauth_refresh_tokens")
						.withIndex("by_clerkOrgId", (q) =>
							q.eq("clerkOrgId", clerkOrgId).eq("revokedAt", undefined),
						)
						.take(PERSON_REFRESH_REVOKE_BATCH + 1);
		for (const row of rows.slice(0, PERSON_REFRESH_REVOKE_BATCH)) {
			await ctx.db.patch(row._id, { revokedAt: Date.now() });
			await revokeFamilyWithRoot(ctx, row.familyId ?? row.tokenHash);
		}
		if (rows.length > PERSON_REFRESH_REVOKE_BATCH) {
			await ctx.scheduler.runAfter(
				0,
				internal.oauth.revokePersonRefreshTokens,
				args,
			);
		}
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// patchScopeProfileEmergency — S1.2-mutation
//
// Emergency mutation for administrative scope profile remediation.
// Security properties:
//   - Service-account identity guard (same requireServiceAccount as createClient)
//   - reason ≥ 40 chars required (audit trail hygiene)
//   - D4 enforcement: `global` and `*` forbidden in read/write prefixes unless
//     the target profileId is "master" (after optional rename applied)
//   - Cascade revoke: deletes all oauth_access_tokens + oauth_refresh_tokens
//     where scopeProfile = oldName OR newName
//   - Append-only audit log: previousState + newState + actorTokenHash + reason
//
// Day 90 use-case: drops `global` from the onboarding-client scope profile,
// renamed per D9 workspace-level naming (see the operator profile migrations).
// ─────────────────────────────────────────────────────────────────────────────

/** Clients retargeted per transaction when a scope profile is renamed. */
export const CLIENT_RETARGET_BATCH = 500;

async function retargetClientsBatch(
	ctx: MutationCtx,
	fromProfile: string,
	toProfile: string,
): Promise<{ count: number; more: boolean }> {
	const clients = await ctx.db
		.query("oauth_clients")
		.withIndex("by_scopeProfile", (q) => q.eq("scopeProfile", fromProfile))
		.take(CLIENT_RETARGET_BATCH);
	for (const client of clients) {
		await ctx.db.patch(client._id, { scopeProfile: toProfile });
	}
	return {
		count: clients.length,
		more: clients.length === CLIENT_RETARGET_BATCH,
	};
}

/**
 * continueClientRetarget — the self-scheduled continuation of
 * patchScopeProfileEmergency's client retarget. Internal-only.
 */
export const continueClientRetarget = internalMutation({
	args: { fromProfile: v.string(), toProfile: v.string() },
	returns: v.null(),
	handler: async (ctx, args) => {
		const drained = await retargetClientsBatch(ctx, args.fromProfile, args.toProfile);
		if (drained.more) {
			await ctx.scheduler.runAfter(0, internal.oauth.continueClientRetarget, args);
		}
		return null;
	},
});

// Max token rows deleted per table, per profile name, per transaction by the
// emergency cascade revoke. 2 tables x 2 names x 500 = 2000 deletes worst case
// per transaction, well inside Convex's per-mutation write budget.
const CASCADE_REVOKE_BATCH = 500;

/**
 * Deletes up to CASCADE_REVOKE_BATCH access + refresh tokens whose scopeProfile
 * is `profileName`, reading through each table's `by_scopeProfile` index.
 * `more` is true when a table still held rows beyond the batch.
 */
async function revokeTokenBatch(
	ctx: MutationCtx,
	profileName: string,
): Promise<{ deleted: number; more: boolean }> {
	let deleted = 0;
	let more = false;

	const accessTokens = await ctx.db
		.query("oauth_access_tokens")
		.withIndex("by_scopeProfile", (q) => q.eq("scopeProfile", profileName))
		.take(CASCADE_REVOKE_BATCH + 1);
	for (const t of accessTokens.slice(0, CASCADE_REVOKE_BATCH)) {
		await ctx.db.delete(t._id);
		deleted++;
	}
	if (accessTokens.length > CASCADE_REVOKE_BATCH) more = true;

	const refreshTokens = await ctx.db
		.query("oauth_refresh_tokens")
		.withIndex("by_scopeProfile", (q) => q.eq("scopeProfile", profileName))
		.take(CASCADE_REVOKE_BATCH + 1);
	for (const t of refreshTokens.slice(0, CASCADE_REVOKE_BATCH)) {
		await ctx.db.delete(t._id);
		deleted++;
	}
	if (refreshTokens.length > CASCADE_REVOKE_BATCH) more = true;

	return { deleted, more };
}

/**
 * Continuation of patchScopeProfileEmergency's cascade revoke when more than
 * CASCADE_REVOKE_BATCH tokens cite the profile. Internal-only (scheduled by the
 * parent, never client-reachable; the parent already authenticated the
 * service account). The audit log stays append-only: every continuation batch
 * appends its OWN row (eventType "scope_profile_emergency_cascade_continuation")
 * copying the parent row's actor, states and reason, rather than patching the
 * parent.
 */
export const continueCascadeRevoke = internalMutation({
	args: {
		profileNames: v.array(v.string()),
		parentAuditLogId: v.id("oauth_audit_log"),
	},
	returns: v.object({ deleted: v.number(), isDone: v.boolean() }),
	handler: async (ctx, args) => {
		const parent = await ctx.db.get(args.parentAuditLogId);
		if (!parent) {
			throw new Error(
				`continueCascadeRevoke: parent audit row ${args.parentAuditLogId} not found`,
			);
		}
		let deleted = 0;
		let more = false;
		for (const profileName of args.profileNames) {
			const drained = await revokeTokenBatch(ctx, profileName);
			deleted += drained.deleted;
			if (drained.more) more = true;
		}
		await ctx.db.insert("oauth_audit_log", {
			eventType: "scope_profile_emergency_cascade_continuation",
			actorTokenHash: parent.actorTokenHash,
			targetProfileId: parent.targetProfileId,
			previousState: parent.previousState,
			newState: parent.newState,
			reason: parent.reason,
			cascadeRevokedCount: deleted,
			createdAt: Date.now(),
		});
		if (more) {
			await ctx.scheduler.runAfter(
				0,
				internal.oauth.continueCascadeRevoke,
				args,
			);
		}
		return { deleted, isDone: !more };
	},
});

export const patchScopeProfileEmergency = mutation({
	args: {
		profileId: v.string(),
		rename: v.optional(v.string()),
		fromAllowList: v.optional(v.array(v.string())),
		namespaceReadPrefixes: v.optional(v.array(v.string())),
		namespaceWritePrefixes: v.optional(v.array(v.string())),
		cascadeRevokeTokens: v.boolean(),
		reason: v.string(),
	},
	returns: v.object({
		patchedProfileId: v.string(),
		cascadeRevokedCount: v.number(),
		clientsRetargeted: v.number(),
		auditLogId: v.id("oauth_audit_log"),
	}),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("oauth:patchScopeProfileEmergency", …) at mcp-server/server-http.ts:1383 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		// ── Service-account identity guard ────────────────────────────────────
		const actorTokenHash = await requireServiceAccount(
			ctx,
			"oauth:patchScopeProfileEmergency",
		);

		// ── Reason length guard ───────────────────────────────────────────────
		if (args.reason.length < 40) {
			throw new Error(
				"reason must be at least 40 characters for audit trail hygiene",
			);
		}

		// ── Lookup existing profile ───────────────────────────────────────────
		const existing = await ctx.db
			.query("oauth_scope_profiles")
			.withIndex("by_profileId", (q) => q.eq("profileId", args.profileId))
			.unique();
		if (!existing) {
			throw new Error(`profile not found: ${args.profileId}`);
		}

		// ── Determine final profileId after optional rename ───────────────────
		const newProfileId = args.rename ?? args.profileId;

		// ── Rename target must be free ────────────────────────────────────────
		// profileId is the lookup key (`.unique()` on by_profileId): a rename onto
		// another profile's id would leave two rows sharing it.
		if (newProfileId !== args.profileId) {
			const holder = await ctx.db
				.query("oauth_scope_profiles")
				.withIndex("by_profileId", (q) => q.eq("profileId", newProfileId))
				.first();
			if (holder !== null) {
				throw new Error(
					`rename target already exists: profile "${newProfileId}" is taken`,
				);
			}
		}

		// ── D4 enforcement ────────────────────────────────────────────────────
		// If target profile name is NOT "master", forbid "global" and "*" in
		// any submitted prefix list.
		// A RENAME carries the profile's stored prefixes to the new name, so the
		// check runs on the prefixes the profile will hold (a submitted list, else the
		// stored one): renaming a wildcard profile away from "master" without
		// restating its prefixes is refused. A patch that does not rename checks only
		// what it submits, so a cascade revoke of a leaked profile still goes through.
		const renames = newProfileId !== args.profileId;
		if (newProfileId !== "master") {
			const allPrefixes = [
				...(args.namespaceReadPrefixes ??
					(renames ? existing.namespaceReadPrefixes : [])),
				...(args.namespaceWritePrefixes ??
					(renames ? existing.namespaceWritePrefixes : [])),
			];
			for (const p of allPrefixes) {
				if (p === "global" || p === "*") {
					throw new Error(
						`D4 violation: profile "${newProfileId}" cannot include "${p}" in namespace prefixes`,
					);
				}
			}
		}

		// ── Capture previous state for audit log ──────────────────────────────
		const previousState = {
			profileId: existing.profileId,
			fromAllowList: existing.fromAllowList,
			namespaceReadPrefixes: existing.namespaceReadPrefixes,
			namespaceWritePrefixes: existing.namespaceWritePrefixes,
		};

		// ── Apply selective patch ─────────────────────────────────────────────
		const patchPayload: {
			profileId?: string;
			fromAllowList?: string[];
			namespaceReadPrefixes?: string[];
			namespaceWritePrefixes?: string[];
			updatedAt: number;
		} = { updatedAt: Date.now() };

		if (args.rename !== undefined) {
			patchPayload.profileId = args.rename;
		}
		if (args.fromAllowList !== undefined) {
			patchPayload.fromAllowList = args.fromAllowList;
		}
		if (args.namespaceReadPrefixes !== undefined) {
			patchPayload.namespaceReadPrefixes = args.namespaceReadPrefixes;
		}
		if (args.namespaceWritePrefixes !== undefined) {
			patchPayload.namespaceWritePrefixes = args.namespaceWritePrefixes;
		}

		await ctx.db.patch(existing._id, patchPayload);

		// ── Cascade-update oauth_clients (S2.1-D9) ───────────────────────────
		// When renamed, retarget every oauth_clients row that pointed at the old
		// profile name so no client orphans after rename.
		// This step runs BEFORE cascade revoke so revoke logic covers both names.
		let clientsRetargeted = 0;

		if (args.rename !== undefined && args.rename !== args.profileId) {
			// Bounded (R-31): a retargeted client leaves the old name's index range,
			// so each batch reads the next clients; the rest is scheduled. Clients
			// still on the old name for that moment are covered by the cascade
			// revoke below, which names both profiles.
			const drained = await retargetClientsBatch(ctx, args.profileId, args.rename);
			clientsRetargeted = drained.count;
			if (drained.more) {
				await ctx.scheduler.runAfter(0, internal.oauth.continueClientRetarget, {
					fromProfile: args.profileId,
					toProfile: args.rename,
				});
			}
		}

		// ── Cascade revoke tokens ─────────────────────────────────────────────
		// Bounded (R-31): read through the `by_scopeProfile` index of each token
		// table, at most CASCADE_REVOKE_BATCH rows per table per profile name per
		// transaction. If rows remain, `continueCascadeRevoke` is scheduled and
		// drains the rest in further bounded batches.
		let cascadeRevokedCount = 0;
		let cascadeRevokeContinues = false;
		let profileNamesToRevoke: string[] = [];

		if (args.cascadeRevokeTokens) {
			// Profile names to revoke (old name + new name if renamed)
			const names = new Set<string>([args.profileId]);
			if (newProfileId !== args.profileId) {
				names.add(newProfileId);
			}
			profileNamesToRevoke = [...names];

			for (const profileName of profileNamesToRevoke) {
				const drained = await revokeTokenBatch(ctx, profileName);
				cascadeRevokedCount += drained.deleted;
				if (drained.more) cascadeRevokeContinues = true;
			}
		}

		// ── Re-read new state ─────────────────────────────────────────────────
		const updated = await ctx.db.get(existing._id);
		const newState = {
			profileId: updated?.profileId ?? newProfileId,
			fromAllowList: updated?.fromAllowList ?? existing.fromAllowList,
			namespaceReadPrefixes:
				updated?.namespaceReadPrefixes ?? existing.namespaceReadPrefixes,
			namespaceWritePrefixes:
				updated?.namespaceWritePrefixes ?? existing.namespaceWritePrefixes,
		};

		// ── Append audit log ──────────────────────────────────────────────────
		const auditLogId = await ctx.db.insert("oauth_audit_log", {
			eventType: "scope_profile_emergency_patch",
			actorTokenHash,
			targetProfileId: args.profileId, // original profileId for stable index key
			previousState,
			newState,
			reason: args.reason,
			cascadeRevokedCount,
			clientsRetargeted,
			createdAt: Date.now(),
		});

		if (cascadeRevokeContinues) {
			await ctx.scheduler.runAfter(
				0,
				internal.oauth.continueCascadeRevoke,
				{ profileNames: profileNamesToRevoke, parentAuditLogId: auditLogId },
			);
		}

		return {
			patchedProfileId: newProfileId,
			cascadeRevokedCount,
			clientsRetargeted,
			auditLogId,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// seedTestTenantTrio — Day 92 A0 persistent test infrastructure
//
// Creates 3 scope_profiles for the alpha/beta/gamma test orchestrator trio.
// IDEMPOTENT: skips any profile that already exists by profileId.
// Internal-only. Each profile grants symmetric read access to all 3 orchestrator
// namespaces + project/mcp-test, and write access scoped to its own namespace.
//
// Profiles:
//   alpha-test-trio — write: orchestrator/Alpha + orchestrator/alpha + project/mcp-test
//   beta-test-trio  — write: orchestrator/Beta  + orchestrator/beta  + project/mcp-test
//   gamma-test-trio — write: orchestrator/Gamma + orchestrator/gamma + project/mcp-test
// All three share the same read prefixes (full trio + project/mcp-test).
// fromAllowList includes all case variants of Alpha, Beta, Gamma for robustness.
// ─────────────────────────────────────────────────────────────────────────────

export const seedTestTenantTrio = internalMutation({
	args: {},
	returns: v.object({
		inserted: v.array(v.string()),
		skipped: v.array(v.string()),
	}),
	handler: async (ctx) => {
		const trioReadPrefixes = [
			"orchestrator/Alpha",
			"orchestrator/alpha",
			"orchestrator/Beta",
			"orchestrator/beta",
			"orchestrator/Gamma",
			"orchestrator/gamma",
			"project/mcp-test",
		];

		const trioFromAllowList = [
			"Alpha",
			"alpha",
			"Beta",
			"beta",
			"Gamma",
			"gamma",
			"ALPHA",
			"BETA",
			"GAMMA",
		];

		const profiles = [
			{
				profileId: "alpha-test-trio",
				description:
					"Alpha test orchestrator — day92 persistent test trio. Write: Alpha namespace. Read: full trio + project/mcp-test.",
				fromAllowList: trioFromAllowList,
				namespaceReadPrefixes: trioReadPrefixes,
				namespaceWritePrefixes: [
					"orchestrator/Alpha",
					"orchestrator/alpha",
					"project/mcp-test",
				],
			},
			{
				profileId: "beta-test-trio",
				description:
					"Beta test orchestrator — day92 persistent test trio. Write: Beta namespace. Read: full trio + project/mcp-test.",
				fromAllowList: trioFromAllowList,
				namespaceReadPrefixes: trioReadPrefixes,
				namespaceWritePrefixes: [
					"orchestrator/Beta",
					"orchestrator/beta",
					"project/mcp-test",
				],
			},
			{
				profileId: "gamma-test-trio",
				description:
					"Gamma test orchestrator — day92 persistent test trio. Write: Gamma namespace. Read: full trio + project/mcp-test.",
				fromAllowList: trioFromAllowList,
				namespaceReadPrefixes: trioReadPrefixes,
				namespaceWritePrefixes: [
					"orchestrator/Gamma",
					"orchestrator/gamma",
					"project/mcp-test",
				],
			},
		];

		const inserted: string[] = [];
		const skipped: string[] = [];
		const now = Date.now();
		const actorTokenHash = await sha256Hex("internal:oauth:seedTestTenantTrio");

		for (const p of profiles) {
			const existing = await ctx.db
				.query("oauth_scope_profiles")
				.withIndex("by_profileId", (q) => q.eq("profileId", p.profileId))
				.unique();

			if (existing) {
				skipped.push(p.profileId);
				continue;
			}

			await ctx.db.insert("oauth_scope_profiles", {
				...p,
				createdAt: now,
				updatedAt: now,
			});

			await ctx.db.insert("oauth_audit_log", {
				eventType: "create_test_tenant_trio",
				actorTokenHash,
				targetProfileId: p.profileId,
				previousState: {
					profileId: "",
					fromAllowList: [],
					namespaceReadPrefixes: [],
					namespaceWritePrefixes: [],
				},
				newState: {
					profileId: p.profileId,
					fromAllowList: p.fromAllowList,
					namespaceReadPrefixes: p.namespaceReadPrefixes,
					namespaceWritePrefixes: p.namespaceWritePrefixes,
				},
				reason:
					"day92-mcp-quality-overhaul-mission-k57a36y8 — test tenant + 3 OAuth clients minted for persistent fleet-wide testing per Laurent doctrine 2026-06-05",
				cascadeRevokedCount: 0,
				clientsRetargeted: 0,
				createdAt: now,
			});

			inserted.push(p.profileId);
		}

		return { inserted, skipped };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// createTestTenantTrioClients — Day 92 A0 persistent test infrastructure
//
// Creates 3 confidential OAuth clients, one per test-trio scope profile.
// IDEMPOTENT: if a client with the given clientId already exists, skips it
// and returns clientSecret=null for that entry (raw secret is a one-time value
// returned at creation time — if you lost it, delete the client and recreate).
//
// Returns: array of { name, clientId, clientSecret | null } — clientSecret is
// the raw secret for newly created clients, null for already-existing ones.
// The caller MUST persist clientSecret before this call returns.
// Internal-only.
// ─────────────────────────────────────────────────────────────────────────────

export const createTestTenantTrioClients = internalMutation({
	args: {},
	returns: v.array(
		v.object({
			name: v.string(),
			clientId: v.string(),
			clientSecret: v.union(v.string(), v.null()),
			scopeProfile: v.string(),
			existed: v.boolean(),
		}),
	),
	handler: async (ctx) => {
		const clientDefs = [
			{
				name: "alpha-test-client",
				clientId: "alpha-test-client",
				scopeProfile: "alpha-test-trio",
			},
			{
				name: "beta-test-client",
				clientId: "beta-test-client",
				scopeProfile: "beta-test-trio",
			},
			{
				name: "gamma-test-client",
				clientId: "gamma-test-client",
				scopeProfile: "gamma-test-trio",
			},
		];

		const results: Array<{
			name: string;
			clientId: string;
			clientSecret: string | null;
			scopeProfile: string;
			existed: boolean;
		}> = [];

		for (const def of clientDefs) {
			// Verify scope profile exists
			const profile = await ctx.db
				.query("oauth_scope_profiles")
				.withIndex("by_profileId", (q) => q.eq("profileId", def.scopeProfile))
				.unique();
			if (!profile) {
				throw new Error(
					`scope_profile not found: ${def.scopeProfile} — run seedTestTenantTrio first`,
				);
			}

			// IDEMPOTENT: skip if already exists
			const existing = await ctx.db
				.query("oauth_clients")
				.withIndex("by_clientId", (q) => q.eq("clientId", def.clientId))
				.unique();

			if (existing) {
				results.push({
					name: def.name,
					clientId: def.clientId,
					clientSecret: null,
					scopeProfile: def.scopeProfile,
					existed: true,
				});
				continue;
			}

			// Generate a 32-byte random secret (64 hex chars)
			const secretBytes = new Uint8Array(32);
			crypto.getRandomValues(secretBytes);
			const rawSecret = Array.from(secretBytes)
				.map((b) => b.toString(16).padStart(2, "0"))
				.join("");

			const secretHash = await sha256Hex(rawSecret);

			await ctx.db.insert("oauth_clients", {
				clientId: def.clientId,
				clientSecretHash: secretHash,
				name: def.name,
				redirectUris: ["http://localhost:8000/oauth/callback"],
				scopeProfile: def.scopeProfile,
				createdAt: Date.now(),
				tokenEndpointAuthMethod: "client_secret_basic",
			});

			results.push({
				name: def.name,
				clientId: def.clientId,
				clientSecret: rawSecret,
				scopeProfile: def.scopeProfile,
				existed: false,
			});
		}

		return results;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listScopeProfiles — internal query to enumerate all profiles
// ─────────────────────────────────────────────────────────────────────────────

// Own output shape: scopeProfileShape is also the ARGS of upsertScopeProfile and the
// return of getScopeProfile, so the two read-only identity fields are added here only.
const listedScopeProfileShape = v.object({
	...scopeProfileShape.fields,
	agentId: v.optional(v.id("agents")),
	clerkOrgId: v.optional(v.string()),
});

export const listScopeProfiles = internalQuery({
	args: {},
	returns: v.array(listedScopeProfileShape),
	handler: async (ctx) => {
		// JUSTIFIED: R-32 bounded — internalQuery for operator scripts only (no client, no
		// subscriber); cardinality source is one row per scope profile: the seeded
		// templates plus one seat profile per provisioned seat agent
		// (upsertScopeProfile), never one per OAuth client or per request. R-32 has no
		// per-site marker; R-47 reads the JUSTIFIED: token, a written reason, not a proof.
		const rows = await ctx.db
			.query("oauth_scope_profiles")
			.order("asc")
			.collect();
		return rows.map((r) => ({
			profileId: r.profileId,
			description: r.description,
			fromAllowList: r.fromAllowList,
			namespaceReadPrefixes: r.namespaceReadPrefixes,
			namespaceWritePrefixes: r.namespaceWritePrefixes,
			// The org a seat profile is bound to: the operator script
			// scripts/seat-profile-agent-namespace.mjs selects client-org profiles by it.
			...(r.clerkOrgSlug !== undefined ? { clerkOrgSlug: r.clerkOrgSlug } : {}),
			// The permanent identities: the agent a seat profile stands for and its org id.
			// Absent (not null) when the row has none yet (expand phase).
			...(r.agentId !== undefined ? { agentId: r.agentId } : {}),
			...(r.clerkOrgId !== undefined ? { clerkOrgId: r.clerkOrgId } : {}),
		}));
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// countClientGlobalUsage — read-only measurement gate (Day-N rework of a
// client scope profile's global-prefix leak fix, task k173wamy80xmz2z9761d616ybh87zhf7)
//
// Before patching prod, the orchestrator needs to know how much LIVE usage
// actually depends on the `global` namespace for a given scope profile, so
// the drop can be sized/communicated rather than sprung on the client blind.
//
// Scope: only `memories` is namespaced in this schema (see convex/schema.ts —
// `messages` is keyed by `from`/`channel`/`tenantId`, not `namespace`; there
// is no `documents` table). So this counts memories rows with
// `namespace === "global"` whose `createdBy` is one of the target profile's
// `fromAllowList` identities.
//
// Streamed via the `by_namespace` index + `for await` (no unbounded
// `.collect()`), per Convex query guidelines. Read-only — no writes.
// ─────────────────────────────────────────────────────────────────────────────

export const countClientGlobalUsage = internalQuery({
	args: { scopeProfileId: v.string() },
	returns: v.object({
		scopeProfileId: v.string(),
		fromAllowList: v.array(v.string()),
		globalMemoriesByClient: v.number(),
		globalMemoriesInspected: v.number(),
		note: v.string(),
	}),
	handler: async (ctx, args) => {
		const profile = await ctx.db
			.query("oauth_scope_profiles")
			.withIndex("by_profileId", (q) => q.eq("profileId", args.scopeProfileId))
			.unique();
		if (!profile) {
			throw new Error(`scope_profile not found: ${args.scopeProfileId}`);
		}

		const fromAllowSet = new Set(profile.fromAllowList);

		let globalMemoriesInspected = 0;
		let globalMemoriesByClient = 0;

		const memoriesQuery = ctx.db
			.query("memories")
			.withIndex("by_namespace", (q) =>
				q.eq("namespace", "global").eq("isLatest", true),
			);

		for await (const memory of memoriesQuery) {
			globalMemoriesInspected++;
			if (fromAllowSet.has(memory.createdBy)) {
				globalMemoriesByClient++;
			}
		}

		return {
			scopeProfileId: args.scopeProfileId,
			fromAllowList: profile.fromAllowList,
			globalMemoriesByClient,
			globalMemoriesInspected,
			note: "Only `memories` is namespaced in this schema (verified against convex/schema.ts): `messages` has no `namespace` field and there is no `documents` table, so this count covers memories only.",
		};
	},
});
