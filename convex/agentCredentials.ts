import {
	assertOrgAdmin,
	resolveCallerFromClaims,
	sha256Hex,
} from "@vantageos/cloud-identity";
import { ConvexError, v } from "convex/values";
import { mutation, query } from "./lib/functions";
import {
	ORG_ADMIN_ROLES,
	lookupOrgMapping,
	refuseUnresolvedCredential,
	refusalError,
	requireResolvedCaller,
	withOrgScope,
} from "./lib/auth";
import {
	anonymousRefusal,
	loadAgentOfPrincipalOrg,
	resolveSessionCaller,
	resolveOwnedAgentOfPresentedSecret,
	revokeActiveCredentialRows,
} from "./lib/agentIdentity";
import { orgByIdLookups, orgByIdPrincipalLookups } from "./lib/orgIdLookups";

// ─────────────────────────────────────────────────────────────────────────────
// [P-T4] agentCredentials — the per-agent CREDENTIAL, on top of P-T2's
// `agents` entity table.
// ─────────────────────────────────────────────────────────────────────────────
//
// Governing cap analysis/le-cap/le-cap.md @ e3c1ffd6 §6 VP.4 (first half):
// today the token identifies the ORGANISATION and the agent writes its own
// name into the call, so agents of one client share a token and nothing
// compares the declared name to the token presented — a right written "this
// specialist only" is a label, not a lock. Each agent being its own
// deployment, it can carry its own key. This file issues that key; P-T5 turns
// it into the lock (the resolution below is the piece the lock consumes).
//
// Hashing and validation belong to @vantageos/cloud-identity: `sha256Hex`
// produces the digest stored at mint, and `validatePresentedBearer` recomputes
// and compares it at resolution (convex/lib/agentIdentity.ts). This file keeps
// no hashing or bearer-validation code of its own.
//
// Authorization split (two DIFFERENT identities, deliberately):
//   - MINT, REVOKE and STATUS are addressed by `agentId` and gated by the org
//     administrator proof (`resolveSessionCaller`, the SAME gate `agents.ts` and
//     `agentRelations.ts` use). Only an org:admin of the agent's OWN org may
//     mint/rotate its credential; an ID naming another organisation's agent is
//     refused RBAC_DENIED. A name never selects the agent.
//   - RESOLUTION trusts NO caller-declared name. `resolveAgentCredential`
//     takes only the presented secret; the identity it returns comes SOLELY
//     from which row's digest matches — never from an argument the caller could
//     set. This is the property P-T5's lock depends on: the credential HOLDER
//     is authenticated by presenting the secret, not by declaring who it is.

const mintResultValidator = v.object({
	secret: v.string(),
	mintedAt: v.number(),
});

const resolvedIdentityValidator = v.object({
	orgSlug: v.string(),
	agentName: v.string(),
	// The `agents` ROW id: the identity. The name above is its current label.
	agentId: v.id("agents"),
	// The PERMANENT Clerk org ID of the credential's own organisation, read live
	// off the active `client_org_mapping` row its slug names. Additive and
	// optional. A missing, inactive or mismatched mapping is already refused
	// upstream (the owner binding), so the handler's own check is a second guard:
	// the field is left absent, never filled from another row.
	orgId: v.optional(v.string()),
});

/**
 * mintAgentCredential — mints a fresh, high-entropy secret for ONE agent in
 * the CALLER'S OWN org, stores only its sha256 hash, and returns the
 * plaintext EXACTLY ONCE (in this mutation's result — never re-derivable
 * from the DB afterward).
 *
 * Gated to the organisation ADMINISTRATOR via `resolveSessionCaller`, identical
 * to `agents.ts`'s `registerAgent`. The agent is named by its `agentId`: an ID
 * naming no `agents` row raises AGENT_NOT_FOUND — a credential is issued to an
 * agent that already EXISTS as an entity — and an ID naming another
 * organisation's agent is refused RBAC_DENIED.
 *
 * ROTATION: every prior row of the agent (by `agentId`) is marked
 * `isActive: false` (never deleted — audit trail preserved) before the new
 * active row is inserted. Only the LATEST mint's plaintext resolves
 * afterward; the previous plaintext stops authenticating immediately.
 */
export const mintAgentCredential = mutation({
	args: {
		// deprecated, ignored: removed at the contract step after the dashboard stops sending it (task k17dcydcvcdzh1gp1zd1ebt23s8fyjde)
		orgSlug: v.optional(v.string()),
		agentId: v.id("agents"),
	},
	returns: mintResultValidator,
	handler: async (ctx, args) => {
		// write-contract: operator script only — scripts/mint-station-agents.mjs:153 calls client.mutation(api.agentCredentials.mintAgentCredential) (imperative); 0 call sites in mcp-server/src and mcp-server/server-http.ts and 0 dashboard hits for api.agentCredentials.mintAgentCredential (measured 2026-10-03 with `grep -rn "mintAgentCredential" scripts mcp-server/src mcp-server/server-http.ts` and `git -C <dashboard> grep -n "mintAgentCredential" origin/main -- app components hooks lib contexts providers`, dashboard origin/main 00a43cf); also convex/__tests__. No subscribing pre-org client shell can reach it; the no-org throw is a refusal at an imperative SDK call, never at a render. Operator-run via `convex run` per docs/cloud/protocol/deployment-runbook.md:24 (imperative).
		const door = "agentCredentials:mintAgentCredential";
		const identity = await ctx.auth.getUserIdentity();
		const caller = await resolveCallerFromClaims(
			identity,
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
		const admin = assertOrgAdmin(caller.principal, caller.org.id, {
			adminRoles: ORG_ADMIN_ROLES,
			door: door,
		});
		if (!admin.ok) throw refusalError(admin.refusal);

		const agent = await loadAgentOfPrincipalOrg(ctx, caller.principal, args.agentId, door);
		if (!agent) {
			throw new ConvexError(
				`AGENT_NOT_FOUND: no agent ${args.agentId} in org "${caller.org.label}" — ${JSON.stringify(
					{ orgSlug: caller.org.label, agentId: args.agentId },
				)}`,
			);
		}

		// The organisation the verified session resolves to (the agent belongs to it:
		// the stored-ID check above): the row is stamped with its id and label.
		const stamp = { orgSlug: caller.org.label, clerkOrgId: caller.org.id };

		// Rotation: invalidate every PRIOR row for this agent (by ID) before
		// minting the new one. Rows are patched, never deleted — the audit trail
		// of past mints is preserved.
		await revokeActiveCredentialRows(ctx, agent._id);

		// 32 random bytes → 64-char hex — same shape as oauth.ts's client
		// secrets and credentials.ts's Bearer tokens.
		const secretBytes = new Uint8Array(32);
		crypto.getRandomValues(secretBytes);
		const rawSecret = Array.from(secretBytes)
			.map((b) => b.toString(16).padStart(2, "0"))
			.join("");

		const secretHash = await sha256Hex(rawSecret);
		const mintedAt = Date.now();

		await ctx.db.insert("agent_credentials", {
			...stamp,
			agentId: agent._id,
			agentName: agent.name,
			secretHash,
			isActive: true,
			createdAt: mintedAt,
		});

		// Plaintext returned EXACTLY ONCE — never written to the DB, never
		// re-derivable afterward.
		return { secret: rawSecret, mintedAt };
	},
});

/**
 * revokeAgentCredential — retires EVERY active credential row of ONE agent in
 * the caller's own org (`isActive: false`; rows are patched, never deleted,
 * same audit-trail rule as rotation in `mintAgentCredential`). Addressed by
 * `agentId` and gated by `resolveSessionCaller`, no master carve-out.
 *
 * RETURNS `{ revoked: number }`, the count of rows this call flipped. Load
 * bearing, not style: `.claude/rules/refusal-is-distinguishable-from-absence.md`
 * requires "revoked 1" and "there was nothing to revoke" to be different
 * bytes; a bare success collapses them.
 *
 * FOUR OUTCOMES. The reviewer named three: refused (`RBAC_DENIED`),
 * `{ revoked: N >= 1 }`, and `{ revoked: 0 }` (idempotent, not an error).
 * The fourth is this file's own, beyond the reviewer's three:
 * NONEXISTENT AGENT -> `AGENT_NOT_FOUND`, not `{ revoked: 0 }`. Agents are
 * never deleted, so a missing `agents` row can only mean a mistyped ID, and
 * answering it with a zero would let the operator believe a credential was
 * retired when nothing was addressed. `{ revoked: 0 }` is reserved for an
 * EXISTING agent with no active credential (a true absence).
 *
 * The loop is shared with `deactivateAgent` via `revokeActiveCredentialRows`
 * (convex/lib/agentIdentity.ts), keyed on the agent's ID.
 */
export const revokeAgentCredential = mutation({
	// deprecated, ignored: removed at the contract step after the dashboard stops sending it (task k17dcydcvcdzh1gp1zd1ebt23s8fyjde)
	args: { orgSlug: v.optional(v.string()), agentId: v.id("agents") },
	returns: v.object({ revoked: v.number() }),
	handler: async (ctx, args) => {
		// write-contract: no mcp-server/src/tools.ts wiring and no dashboard reference exists for "agentCredentials:revokeAgentCredential" (same grep, 0 hits). Its only callers are convex-test direct mutations; a pre-organisation client has no render path to a credential revoke, and resolveSessionCaller refuses it RBAC_DENIED at an imperative call, an R-16 refusal, never an uncaught Server Error.
		const door = "agentCredentials:revokeAgentCredential";
		const caller = await resolveSessionCaller(ctx, door);
		const admin = assertOrgAdmin(caller.principal, caller.org.id, {
			adminRoles: ORG_ADMIN_ROLES,
			door: door,
		});
		if (!admin.ok) throw refusalError(admin.refusal);

		const agent = await loadAgentOfPrincipalOrg(ctx, caller.principal, args.agentId, door);
		if (!agent) {
			throw new ConvexError(
				`AGENT_NOT_FOUND: no agent ${args.agentId} in org "${caller.org.label}" — ${JSON.stringify(
					{ orgSlug: caller.org.label, agentId: args.agentId },
				)}`,
			);
		}

		const revoked = await revokeActiveCredentialRows(ctx, agent._id);
		return { revoked };
	},
});

/**
 * resolveAgentCredential — resolves a PRESENTED secret to its agent's (orgSlug,
 * current agentName) — read off the agents ROW the credential belongs to, so it
 * follows a rename — or REFUSES it with a code. It never answers "no match" with
 * `null`.
 *
 * THE SHAPE, AND WHY. This read used to return `null` for a wrong secret — the
 * same bytes as "there is no such credential". That is an absence-shaped
 * answer to a refusal (.claude/rules/refusal-is-distinguishable-from-absence.md):
 * any guard reading it could not tell "this secret is wrong" from "nothing
 * there". It now RAISES `RBAC_DENIED` (via `refuseUnresolvedCredential`, the
 * same code `requireResolvedCaller` carries), naming this door in `errorData`.
 *
 * RAISE, not a typed envelope, because no mounted render subscribes to it —
 * measured: `grep -rnE "agentCredentials|resolveAgentCredential"
 * /root/coding/vantage-peers-dashboard --include=*.ts --include=*.tsx
 * --exclude-dir=node_modules --exclude-dir=.next` -> 0 hits; the only
 * consumer is mcp-server/src/auth.ts `resolveActorFromRequest`, a server-side
 * one-shot call that already treats a throw as a DENY. A throw needs no render
 * to crash (R-50 is about a mounted shell). The caller here is presenting a
 * credential, not an unresolved principal, so the envelope shape reserved for
 * a subscribed list does not apply.
 *
 * OWNER BINDING. The agent row must carry `ownerPersonId` and `clerkOrgId`, and
 * the package (`resolveCallerFromAgentCredential`) must prove the owner is a live
 * (non-tombstoned) `orgMembership` of that organisation: otherwise RAISES with
 * reason `owner-missing`, `org-id-missing`, or the package's own reason
 * (`agent-owner-not-member`, ...).
 *
 * THREE OUTCOMES, never two (a resolved identity also carries `orgId`, the
 * permanent Clerk org ID of the active mapping its slug names, when there is one):
 *   - resolves            -> { orgSlug, agentName, agentId, orgId? }
 *   - empty secret        -> RAISES reason "no-credential"
 *   - wrong / rotated-out / inactive agent
 *                         -> RAISES reason "credential-not-recognised"
 * A legitimate ABSENCE ("does this agent hold a credential?") is a different
 * question with its own door, `getAgentCredentialStatus`, which answers a
 * plain success `{ hasActiveCredential: false }`.
 *
 * Trusts NO caller-declared name: the only argument is the presented secret
 * itself; the identity returned comes solely from which row's `secretHash`
 * matches.
 *
 * WHO MAY ASK — THE FLEET'S SERVICE ACCOUNT ONLY. This door used to serve any
 * caller, anonymous included: whoever held a secret could ask "is it live, and
 * whose is it". Its sole consumer is the MCP server (`resolveActorFromRequest`,
 * mcp-server/src/auth.ts), which always calls through its service-account
 * identity (`createServiceAccountConvexClient`) — that account resolves as
 * master. So the caller is resolved FIRST (`withOrgScope` +
 * `requireResolvedCaller(..., { masterOnly: true })`) and everyone else is
 * refused BEFORE the secret is examined: a made-up secret and a live one are
 * the same bytes to a non-service caller, so the door is no validity oracle.
 * The refusal keeps the `RBAC_DENIED` code and names this door, so the MCP
 * reader (which branches on both) still maps it to a 401.
 */
// @credential presentedSecret agent-credential: the presented agent secret is hashed and resolved against stored agent credentials
export const resolveAgentCredential = query({
	args: { presentedSecret: v.string() },
	returns: resolvedIdentityValidator,
	handler: async (ctx, args) => {
		// isolation-contract: server-side only, no reactive subscriber — enumerated 2026-09-30 with: grep -rnE "agentCredentials|resolveAgentCredential" /root/coding/vantage-peers-dashboard --exclude-dir=node_modules --exclude-dir=.next --exclude-dir=.git -> 0 hits. R-50 declared divergence.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		requireResolvedCaller(scope, "agentCredentials:resolveAgentCredential", {
			alsoRefusePreOrg: true,
			masterOnly: true,
			mcpBoundOnly: true,
		});
		if (args.presentedSecret.trim() === "") {
			return refuseUnresolvedCredential(
				"agentCredentials:resolveAgentCredential",
				"no-credential",
			);
		}
		// An agent credential is bound to its human OWNER (task
		// k1778c2hvae8e8vz9f5bbbbbb98g62hw, item 4b): one shared composition,
		// lib/agentIdentity.ts resolveOwnedAgentOfPresentedSecret, decided by
		// @vantageos/cloud-identity.
		const owned = await resolveOwnedAgentOfPresentedSecret(
			ctx,
			args.presentedSecret,
			"agentCredentials:resolveAgentCredential",
		);
		if (!owned.ok) {
			return refuseUnresolvedCredential(
				"agentCredentials:resolveAgentCredential",
				owned.reason,
			);
		}
		const agent = owned.agent;
		// The permanent org ID, read live off the mapping row the slug names, never
		// an argument. Only an ACTIVE row whose ID is the one stamped on the agent
		// (the ID the owner binding was just proven against) is reported; anything
		// else leaves the field absent, never a different row's ID.
		const mapping = await lookupOrgMapping(ctx, agent.orgSlug);
		const orgId =
			mapping !== null &&
			mapping.isActive &&
			mapping.clerkOrgId !== undefined &&
			mapping.clerkOrgId === agent.clerkOrgId
				? mapping.clerkOrgId
				: undefined;
		return {
			orgSlug: agent.orgSlug,
			agentName: agent.name,
			agentId: agent._id,
			...(orgId !== undefined ? { orgId } : {}),
		};
	},
});

/**
 * getAgentCredentialStatus — the legitimate-absence door. An org-admin of the
 * agent's OWN org asks, BY `agentId`, whether an agent holds an active
 * credential; "no" is a plain SUCCESS, distinguishable from every refusal above
 * because it is a value, not a raise. The credential value never appears: only
 * a boolean and the active-row count. An ID naming another organisation's agent
 * is refused RBAC_DENIED; an ID naming no row is an absence (zero rows,
 * `agentName: null`).
 */
export const getAgentCredentialStatus = query({
	// deprecated, ignored: removed at the contract step after the dashboard stops sending it (task k17dcydcvcdzh1gp1zd1ebt23s8fyjde)
	args: { orgSlug: v.optional(v.string()), agentId: v.id("agents") },
	returns: v.object({
		orgSlug: v.string(),
		agentId: v.id("agents"),
		// The agent's CURRENT display label; null when the ID names no row.
		agentName: v.union(v.string(), v.null()),
		hasActiveCredential: v.boolean(),
		activeRows: v.number(),
	}),
	handler: async (ctx, args) => {
		// isolation-contract: no reactive subscriber — enumerated 2026-10-03 with: `git -C <dashboard> grep -nE "api\.(agents|agentCredentials)\." origin/main -- app components hooks lib contexts providers` (dashboard origin/main 00a43cf, measured 2026-10-03) -> the only reader is components/agents/agents-admin.tsx:68, an imperative convex.query (no useQuery/useSubscription); server-side callers: grep -rnE "agentCredentials|resolveAgentCredential" convex mcp-server/src scripts. R-50 declared divergence.
		const door = "agentCredentials:getAgentCredentialStatus";
		const caller = await resolveSessionCaller(ctx, door);
		const admin = assertOrgAdmin(caller.principal, caller.org.id, {
			adminRoles: ORG_ADMIN_ROLES,
			door: door,
		});
		if (!admin.ok) throw refusalError(admin.refusal);
		const agent = await loadAgentOfPrincipalOrg(ctx, caller.principal, args.agentId, door);
		const rows = agent
			? await ctx.db
					.query("agent_credentials")
					.withIndex("by_agent", (q) => q.eq("agentId", agent._id))
					.collect()
			: [];
		const activeRows = rows.filter((r) => r.isActive).length;
		return {
			orgSlug: caller.org.label,
			agentId: args.agentId,
			agentName: agent ? agent.name : null,
			hasActiveCredential: activeRows > 0,
			activeRows,
		};
	},
});
