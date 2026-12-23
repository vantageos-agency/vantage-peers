import { assertOrgAdmin, assertTargetBelongsTo } from "@vantageos/cloud-identity";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery } from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import { mutation, query } from "./lib/functions";
import { lookupOrgMapping, ORG_ADMIN_ROLES, refusalError, withOrgScope } from "./lib/auth";
import { requireServiceAccount } from "./lib/eraseRow";
import { requireFleetDoor } from "./lib/fleetStanding";
import { orgMappingRows } from "./lib/authOrgMapping";
import { findOperatorOrg } from "./lib/operatorOrg";
import {
	GITHUB_REVIEW_TASKS_KEY,
	REVIEW_ROUTING_ADOPTED_KEY,
	adoptionEntryOf,
	rewriteAdoptionKey,
} from "./lib/reviewRouting";
import { appendAgentsToRoster } from "./lib/rosterAppend";
import { resolveProvisioningMapping } from "./lib/provisioningMapping";
import { normalizeOrchestratorId } from "./_helpers/normalizeOrchestratorId";
import { assertAgentNameFree, resolveSessionCaller } from "./lib/agentIdentity";
import { orgByIdPrincipalLookups } from "./lib/orgIdLookups";
import { requireAgentsOfOrg } from "./lib/rosterIds";
import {
	CLERK_ORG_ID_PATTERN,
	ORG_SLUG_COLUMNS,
	requireOrgStamp,
} from "./lib/orgClerkId";

// ─────────────────────────────────────────────────────────────────────────────
// getByClerkSlug — the HTTP-layer accessor onto client_org_mapping.
//
// Backs mcp-server/src/auth.ts's Path B (the Clerk-JWT-as-bearer branch,
// bearerAuthMiddleware case 2.5). That branch verifies the caller's Clerk
// session JWT itself (JWKS, issuer, audience) BEFORE any Convex round-trip —
// there is no `ctx.auth.getUserIdentity()` for Convex to resolve on this
// path, so `withOrgScope` cannot be reused directly. This query exposes the
// SAME join (`lookupOrgMapping`, convex/lib/auth.ts) that withOrgScope calls,
// so the client_org_mapping join logic is never duplicated (task
// k17bf7bsfrm255x4pr5r96q5g58cw691 deliverable 1).
//
// `orgSlug` here is the verified `org_id` claim lifted from a Clerk JWT that
// the CALLER (mcp-server) has already cryptographically verified against
// Clerk's JWKS — it is not an attacker-controlled free-form string reaching
// this query from an unauthenticated request, PROVIDED the request itself
// reaches Convex over the MCP server's own identity (below), not as a
// direct anonymous call against Convex's public query API.
//
// SECURITY (CLASS sweep, task following k17bf7bsfrm255x4pr5r96q5g58cw691):
// this query used to have no guard at all — an anonymous caller holding
// only the deployment URL could enumerate `allowedOrchestrators` for ANY
// org by guessing `orgSlug`, without ever presenting a Clerk JWT. It is
// called EXCLUSIVELY via `internalClient()` (mcp-server/src/auth.ts case
// 2.5), which always attaches the MCP server's own service-account Clerk
// identity (`createServiceAccountConvexClient`) — `withOrgScope` resolves
// that identity's `ctx.auth` to `isMaster=true` from the stored
// service-account rows (see convex/lib/serviceAccount.ts). The
// `orgSlug` ARGUMENT is the verified end-caller's org (mcp-server's own
// JWKS check, not Convex's `ctx.auth`) — Convex cannot re-derive it from
// `ctx.auth` here, because `ctx.auth` on this path is the SERVICE
// ACCOUNT'S identity, not the end caller's. So the gate below authenticates
// WHO is allowed to ask this question (master/service-account only,
// mirroring the #1318 `getScopeProfile` pattern) — it does not, and cannot,
// re-verify the JWT the argument was extracted from; that verification
// already happened at the transport boundary
// (.claude/rules/http-boundary-derives-from-principal.md) before this call
// was ever made.
//
// Returns null when no row exists for `orgSlug`, or `isActive: false` when
// the row exists but the org has been disabled. The caller (auth.ts) MUST
// treat BOTH as a refusal — a populated default is never synthesized here.
// ─────────────────────────────────────────────────────────────────────────────
/** What getByClerkSlug answers: the grant fields of the row, no more. */
const mappingGrantValidator = {
	allowedOrchestrators: v.array(v.string()),
	allowedAgentIds: v.optional(v.array(v.id("agents"))),
	fleetWide: v.optional(v.boolean()),
	scopes: v.array(v.string()),
	isActive: v.boolean(),
};

/**
 * The ONE grant projection of the two service doors (getByClerkSlug,
 * getByClerkOrgId). `allowedAgentIds` / `fleetWide` are the ID roster and the
 * explicit fleet flag (module M1), additive optional.
 */
function mappingGrantRow(mapping: Doc<"client_org_mapping">) {
	return {
		allowedOrchestrators: mapping.allowedOrchestrators,
		...(mapping.allowedAgentIds !== undefined
			? { allowedAgentIds: mapping.allowedAgentIds }
			: {}),
		...(mapping.fleetWide !== undefined
			? { fleetWide: mapping.fleetWide }
			: {}),
		scopes: mapping.scopes,
		isActive: mapping.isActive,
	};
}

export const getByClerkSlug = query({
	args: { orgSlug: v.string() },
	returns: v.union(v.object(mappingGrantValidator), v.null()),
	handler: async (ctx, args) => {
		// isolation-contract: no reactive subscriber exists — enumerated at /root/coding/vantage-peers-dashboard@71da625 with `grep -rn 'api\.clientOrgMapping\.getByClerkSlug' --include=*.tsx --include=*.ts app components hooks lib contexts providers` -> 0 matches. Its caller is the MCP transport via imperative convex query (mcp-server/src/auth.ts:1194), not a subscription. R-50 declared divergence (a claim, verified against that enumeration).
		// Master or service account only; every other caller is REFUSED (RBAC_DENIED)
		// through the shared fleet door, never hand-built here.
		await requireFleetDoor(
			ctx,
			await withOrgScope(ctx),
			"clientOrgMapping:getByClerkSlug",
			{ masterOnly: true },
		);
		const mapping = await lookupOrgMapping(ctx, args.orgSlug);
		return mapping === null ? null : mappingGrantRow(mapping);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// getByClerkOrgId — the mapping row of an organisation, read by its VERIFIED
// permanent Clerk org id (task k1788jk9k6fprrvrmvhqagwsyx8hspmy). The consent
// picker and the /token exchange hold the id of an organisation the person is a
// member of (Clerk's own membership list); the row is keyed under a label that
// need not be the organisation's Clerk slug (the operator's own organisation is
// not), so a lookup by slug dropped it. The id is the only key: no slug, no
// fallback to a label. Two rows claiming one id, or none, answer null (fail
// closed, `lookupOrgMapping`).
//
// Gated to the fleet service account (and, behind it, the shared guard), because the
// id argument is read from Clerk's verified membership by the MCP server, whose
// own identity is what Convex sees. Beyond the grant fields it answers the
// row's own key (`clerkOrgSlug`, the label namespaces are filed under) and
// `orgKind`, which the picker orders by.
// ─────────────────────────────────────────────────────────────────────────────
export const getByClerkOrgId = query({
	args: { clerkOrgId: v.string() },
	returns: v.union(
		v.object({
			clerkOrgId: v.string(),
			clerkOrgSlug: v.string(),
			orgKind: v.optional(v.union(v.literal("operator"), v.literal("client"))),
			...mappingGrantValidator,
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		// isolation-contract: no reactive subscriber exists — enumerated at /root/coding/vantage-peers-dashboard with `grep -rn 'api\.clientOrgMapping\.getByClerkOrgId' --include=*.tsx --include=*.ts app components hooks lib contexts providers` -> 0 matches (a new function, named only by mcp-server/src/authorize.ts and mcp-server/server-http.ts, imperative service calls). R-50 declared divergence: the refusal stays a RAISE, no render exists for it to crash.
		// The id door is the fleet SERVICE ACCOUNT's alone (the one shared refusal,
		// convex/lib/eraseRow.ts), narrower than the slug door's master-or-service.
		requireServiceAccount(
			await withOrgScope(ctx),
			"clientOrgMapping:getByClerkOrgId",
		);
		const mapping = await lookupOrgMapping(ctx, {
			clerkOrgId: args.clerkOrgId,
		});
		if (mapping === null || mapping.clerkOrgId === undefined) return null;
		return {
			clerkOrgId: mapping.clerkOrgId,
			clerkOrgSlug: mapping.clerkOrgSlug,
			...(mapping.orgKind !== undefined ? { orgKind: mapping.orgKind } : {}),
			...mappingGrantRow(mapping),
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// setOrgKind — the ONE instrument for marking a client_org_mapping row as the
// operator's own organisation ("operator") vs a customer ("client"). Run
// once per row in production via `npx convex run clientOrgMapping:setOrgKind
// '{"clerkOrgSlug":"...","orgKind":"operator"}'` — never wired to any MCP
// tool or client-facing surface (internalMutation).
//
// Looked up by the `by_clerk_slug` index with `.unique()` — throws if the
// slug is ambiguous (more than one row), same discipline as the rest of this
// module's index reads. Patches ONLY `orgKind`; isActive, allowedOrchestrators
// and scopes are untouched, so this instrument can never silently widen or
// narrow a row's live auth grant while marking its kind.
// ─────────────────────────────────────────────────────────────────────────────
export const setOrgKind = internalMutation({
	args: {
		clerkOrgSlug: v.string(),
		orgKind: v.union(v.literal("operator"), v.literal("client")),
	},
	returns: v.object({
		clerkOrgSlug: v.string(),
		previous: v.union(v.literal("operator"), v.literal("client"), v.null()),
		current: v.union(v.literal("operator"), v.literal("client")),
	}),
	handler: async (ctx, args) => {
		const provisioned = await resolveProvisioningMapping(ctx, args.clerkOrgSlug);
		const row = provisioned.kind === "row" ? provisioned.row : null;

		if (!row) {
			throw new ConvexError(
				`ORG_MAPPING_NOT_FOUND: no client_org_mapping row for clerkOrgSlug "${args.clerkOrgSlug}"`,
			);
		}

		const previous = row.orgKind ?? null;
		await ctx.db.patch(row._id, { orgKind: args.orgKind });

		return {
			clerkOrgSlug: args.clerkOrgSlug,
			previous,
			current: args.orgKind,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// setActive — the ONE instrument that switches a client_org_mapping row off (or
// back on) by its label. Run by the operator via `bash .claude/scripts/
// convex-prod.sh run clientOrgMapping:setActive
// '{"clerkOrgSlug":"...","isActive":false}'` — internalMutation, never wired to
// an MCP tool or client surface. Patches ONLY `isActive`.
//
// A deactivated mapping is refused by `withOrgScope` for every member of the
// org (the credential's org ID resolves no active org). Rows keyed by the org
// (agents, tokens, ...) are NOT touched: they stay, unreachable.
//
// The row is read by label with `orgMappingRows` (not
// `resolveProvisioningMapping`): re-activating an inactive org must find the row
// the provisioning resolver may judge unusable. Two rows -> refuse, both _ids
// named. Deactivating a row that carries a permanent Clerk org ID is a real
// organisation's offboarding: refused unless `force: true`. Re-activating needs
// no force. Same value -> no write (`changed: false`).
//
// The destructive step prints its inventory first: the return carries the full
// row before and after.
// ─────────────────────────────────────────────────────────────────────────────
const mappingRowValidator = v.object({
	clerkOrgSlug: v.string(),
	clerkOrgId: v.optional(v.string()),
	allowedOrchestrators: v.array(v.string()),
	scopes: v.array(v.string()),
	displayName: v.string(),
	isActive: v.boolean(),
	createdAt: v.number(),
	orgKind: v.optional(v.union(v.literal("operator"), v.literal("client"))),
	addressableFleetCoordinators: v.optional(v.array(v.string())),
	allowedAgentIds: v.optional(v.array(v.id("agents"))),
	addressableFleetCoordinatorIds: v.optional(v.array(v.id("agents"))),
	fleetWide: v.optional(v.boolean()),
	serviceAccountAgentId: v.optional(v.id("agents")),
	_id: v.id("client_org_mapping"),
	_creationTime: v.number(),
});

export const setActive = internalMutation({
	args: {
		clerkOrgSlug: v.string(),
		isActive: v.boolean(),
		force: v.optional(v.boolean()),
	},
	returns: v.object({
		clerkOrgSlug: v.string(),
		changed: v.boolean(),
		before: mappingRowValidator,
		after: mappingRowValidator,
	}),
	handler: async (ctx, args) => {
		const rows = await orgMappingRows(ctx.db, { slug: args.clerkOrgSlug });
		if (rows.length > 1) {
			throw new ConvexError(
				`ORG_MAPPING_AMBIGUOUS: more than one client_org_mapping row carries the label "${args.clerkOrgSlug}": ${rows.map((r) => r._id).join(", ")}`,
			);
		}
		const before = rows[0];
		if (!before) {
			throw new ConvexError(
				`ORG_MAPPING_NOT_FOUND: no client_org_mapping row for clerkOrgSlug "${args.clerkOrgSlug}"`,
			);
		}
		if (before.isActive === args.isActive) {
			return {
				clerkOrgSlug: args.clerkOrgSlug,
				changed: false,
				before,
				after: before,
			};
		}
		if (
			args.isActive === false &&
			before.clerkOrgId !== undefined &&
			args.force !== true
		) {
			throw new ConvexError(
				`ORG_DEACTIVATE_NEEDS_FORCE: "${args.clerkOrgSlug}" (${before._id}) carries the Clerk org ID ${before.clerkOrgId}; deactivating a real organisation is deliberate, pass force:true.`,
			);
		}
		await ctx.db.patch(before._id, { isActive: args.isActive });
		const after = await ctx.db.get(before._id);
		if (!after) {
			throw new ConvexError(
				`ORG_MAPPING_UNREADABLE: row ${before._id} vanished during setActive`,
			);
		}
		return { clerkOrgSlug: args.clerkOrgSlug, changed: true, before, after };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// setAddressableFleetCoordinators — the ONE write path for a client org's
// allow-list of fleet coordinators it may message directly (Pi ruling (b),
// task k17axar1dx4k6grekykm9tzz098frfm3). Run by the operator via
// `npx convex run clientOrgMapping:setAddressableFleetCoordinators
// '{"clerkOrgSlug":"...","agentIds":["<agents id of the operator agent>"]}'` —
// internalMutation, never wired to an MCP tool or client surface.
//
// BY AGENT ID (module M1). Every entry is the `_id` of an ACTIVE `agents` row
// stamped with an ACTIVE org marked orgKind "operator" (never a client's agent,
// never a name, never "*"). Entries are de-duplicated; an empty list clears the
// grant. Audited like setOrgKind: the return carries {previous, current} as ID
// lists. `addressableFleetCoordinatorIds` is patched; roster, scopes and
// isActive are untouched.
//
// EXPAND-PHASE DUAL WRITE (M1a). The channel-NAME path in messages:sendMessage
// still reads `addressableFleetCoordinators`, so this setter REWRITES that
// name list to exactly the labels (agents.name, normalized as the reader
// compares) of the listed agents. Removing an ID removes its label, so a name
// grant stays revocable. The name list is a label snapshot, never an authority;
// M1b removes the field. Read by messages:sendMessage (recipientAgentIds) and
// the agent directory through assertPrincipalListed.
// ─────────────────────────────────────────────────────────────────────────────
export const setAddressableFleetCoordinators = internalMutation({
	args: {
		clerkOrgSlug: v.string(),
		agentIds: v.array(v.id("agents")),
	},
	returns: v.object({
		clerkOrgSlug: v.string(),
		previous: v.array(v.id("agents")),
		current: v.array(v.id("agents")),
	}),
	handler: async (ctx, args) => {
		const provisioned = await resolveProvisioningMapping(ctx, args.clerkOrgSlug);
		const row = provisioned.kind === "row" ? provisioned.row : null;
		if (!row) {
			throw new ConvexError(
				`ORG_MAPPING_NOT_FOUND: no client_org_mapping row for clerkOrgSlug "${args.clerkOrgSlug}"`,
			);
		}
		if (row.orgKind === "operator") {
			throw new ConvexError(
				`OPERATOR_ORG_HAS_NO_ALLOW_LIST: "${args.clerkOrgSlug}" is the operator org; the allow-list applies to client orgs only`,
			);
		}

		const current: Id<"agents">[] = [];
		const labels: string[] = [];
		for (const id of args.agentIds) {
			const agent = await ctx.db.get(id);
			const mapping =
				agent === null ? null : await lookupOrgMapping(ctx, agent.orgSlug);
			if (
				agent === null ||
				!agent.isActive ||
				mapping === null ||
				!mapping.isActive ||
				mapping.orgKind !== "operator"
			) {
				throw new ConvexError(
					`NOT_OPERATOR_AGENT: "${id}" is not an active agent of an active operator org; only operator agents may be made addressable`,
				);
			}
			if (!current.includes(id)) current.push(id);
			const label = normalizeOrchestratorId(agent.name);
			if (!labels.includes(label)) labels.push(label);
		}

		const previous = row.addressableFleetCoordinatorIds ?? [];
		await ctx.db.patch(row._id, {
			addressableFleetCoordinatorIds: current,
			addressableFleetCoordinators: labels,
		});
		return { clerkOrgSlug: args.clerkOrgSlug, previous, current };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// addRosterMembers — the ONE write path that edits a client org's roster after
// creation (task k173nws3xcp969t7dtvet5zqd58fr8gr). Run by the operator via
// `npx convex run clientOrgMapping:addRosterMembers
// '{"clerkOrgSlug":"...","agentIds":["<agents id>"]}'` — internalMutation,
// never wired to an MCP tool or client surface.
//
// BY AGENT ID (module M1): the roster is `client_org_mapping.allowedAgentIds`.
// Every entry is the `_id` of an ACTIVE `agents` row stamped with THIS org's
// own `clerkOrgSlug`, so a client org structurally cannot list a fleet agent or
// another org's agent (the old "name on the operator roster" refusal is now
// impossible by construction, not by a name scan). APPEND ONLY: existing
// entries are never removed or reordered, and an ID already present is a no-op.
// Client orgs only — the operator org is refused, as is an inactive org. The
// whole call is validated before the single patch, so a refusal leaves the
// roster untouched. Audited like setOrgKind: the return carries {previous,
// current} as ID lists.
//
// EXPAND-PHASE DUAL WRITE. The legacy NAME roster (`allowedOrchestrators`) still
// feeds the readers that compare a stored name (tasks, diary, ...), so the
// agent's current label is appended there too. That copy is a label snapshot,
// never an authority: nothing that decides on an agent reads it, and the
// contract PR removes the field.
// ─────────────────────────────────────────────────────────────────────────────
export const addRosterMembers = internalMutation({
	args: {
		clerkOrgSlug: v.string(),
		agentIds: v.array(v.id("agents")),
	},
	returns: v.object({
		clerkOrgSlug: v.string(),
		previous: v.array(v.id("agents")),
		current: v.array(v.id("agents")),
	}),
	handler: async (ctx, args) => {
		const provisioned = await resolveProvisioningMapping(ctx, args.clerkOrgSlug);
		const row = provisioned.kind === "row" ? provisioned.row : null;
		if (!row) {
			throw new ConvexError(
				`ORG_MAPPING_NOT_FOUND: no client_org_mapping row for clerkOrgSlug "${args.clerkOrgSlug}"`,
			);
		}
		if (row.orgKind === "operator") {
			throw new ConvexError(
				`OPERATOR_ORG_ROSTER_OUT_OF_SCOPE: "${args.clerkOrgSlug}" is the operator org; this path appends to client org rosters only`,
			);
		}
		if (!row.isActive) {
			throw new ConvexError(
				`ORG_MAPPING_INACTIVE: "${args.clerkOrgSlug}" is inactive; refusing to edit its roster`,
			);
		}

		const { previous, current } = await appendAgentsToRoster(ctx, row, args.agentIds);
		return { clerkOrgSlug: args.clerkOrgSlug, previous, current };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// addOperatorRosterMember — the append-only door for the OPERATOR org's roster
// (task k172caqyjb46az1fhbd4vcn9sx8hdr4f). addRosterMembers refuses the operator
// org and setOrgRoster replaces whole lists; station onboarding needs neither
// "any org" nor "replace": one agent of the operator org, appended once.
// Run by the operator: `clientOrgMapping:addOperatorRosterMember '{"agentId":"…"}'`.
// internalMutation, never wired to an MCP tool or client surface, so the backend
// manifest (public functions only) and the MCP contract are untouched.
//
// The organisation is DERIVED (findOperatorOrg: the one active operator-kind
// mapping), never typed. The agent must be an ACTIVE agent stamped with that
// org's slug, so a client org's agent cannot be listed here. APPEND ONLY and
// idempotent: the id is added if absent, the agent's exact stored name is added
// if no entry matches it under normalizeOrchestratorId; nothing is removed or
// reordered, and `added: false` means nothing was written. Every check precedes
// the single patch.
// ─────────────────────────────────────────────────────────────────────────────
export const addOperatorRosterMember = internalMutation({
	args: { agentId: v.id("agents") },
	returns: v.object({
		clerkOrgSlug: v.string(),
		added: v.boolean(),
		previous: v.array(v.id("agents")),
		current: v.array(v.id("agents")),
	}),
	handler: async (ctx, args) => {
		const operator = await findOperatorOrg(ctx.db);
		if (operator.kind !== "one") {
			throw new ConvexError(
				`OPERATOR_ORG_NOT_FOUND: the operator org is not settled to exactly one active mapping (${operator.kind})`,
			);
		}
		const provisioned = await resolveProvisioningMapping(ctx, operator.slug);
		const row = provisioned.kind === "row" ? provisioned.row : null;
		if (!row || row.orgKind !== "operator" || !row.isActive) {
			throw new ConvexError(
				`OPERATOR_ORG_NOT_FOUND: no active operator mapping row for "${operator.slug}"`,
			);
		}
		const { previous, current, added } = await appendAgentsToRoster(ctx, row, [
			args.agentId,
		]);
		return { clerkOrgSlug: row.clerkOrgSlug, added, previous, current };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// seedSeatAgents — gives a BRAND-NEW org's roster its agent IDs (module M1).
// Called only by oauth:provisionOrganization, as a nested internal mutation in
// the provisioning transaction. It takes the mapping row's ID and reads the
// organisation from THAT ROW, so the `agents` rows it writes are stamped with
// the org the mapping names, never with a caller argument.
//
// A seat NAME only ever creates a NEW active `agents` row. A name is a label,
// not an identity: if the org already holds an agent row under that label
// (normalizeOrchestratorId) the call is REFUSED by assertAgentNameFree
// (AGENT_NAME_TAKEN, or AGENT_INACTIVE for a retired holder; the holder is named
// by ID) and nothing is reused. An agent that already
// exists joins the roster solely by its ID (`agentIds`), validated by
// requireAgentsOfOrg through @vantageos/cloud-identity. The roster is stored as
// the new seats' IDs in the order of `names`, then `agentIds`, de-duplicated.
// The mutation is all-or-nothing: a refusal rolls the provisioning back.
// ─────────────────────────────────────────────────────────────────────────────
export const seedSeatAgents = internalMutation({
	args: {
		mappingId: v.id("client_org_mapping"),
		names: v.array(v.string()),
		agentIds: v.optional(v.array(v.id("agents"))),
	},
	returns: v.array(v.id("agents")),
	handler: async (ctx, args) => {
		const mapping = await ctx.db.get(args.mappingId);
		if (mapping === null) {
			throw new ConvexError(
				`ORG_MAPPING_NOT_FOUND: no client_org_mapping row "${args.mappingId}"`,
			);
		}
		// The seats carry the organisation's slug, so they need its permanent ID.
		const seatStamp = requireOrgStamp(ORG_SLUG_COLUMNS, mapping.clerkOrgSlug, mapping.clerkOrgId, "clientOrgMapping:seedSeatAgents");
		const clerkOrgId = seatStamp.clerkOrgId;
		const ids: Id<"agents">[] = [];
		for (const name of args.names) {
			// The org's own conflict check (the one agents:registerAgent runs): a
			// label already held by ANY agent of this org refuses, naming the holder
			// by ID. Nothing is selected or reused.
			await assertAgentNameFree(ctx, { id: clerkOrgId, label: mapping.clerkOrgSlug }, name);
			const id = await ctx.db.insert("agents", {
				...seatStamp,
				name,
				normalizedName: normalizeOrchestratorId(name),
				isActive: true,
				createdAt: Date.now(),
			});
			if (!ids.includes(id)) ids.push(id);
		}
		const existing = await requireAgentsOfOrg(
			ctx,
			mapping.clerkOrgSlug,
			args.agentIds ?? [],
			clerkOrgId,
		);
		for (const id of existing) {
			if (!ids.includes(id)) ids.push(id);
		}
		await ctx.db.patch(mapping._id, { allowedAgentIds: ids });
		return ids;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Clerk org id on the mapping (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
// `client_org_mapping.clerkOrgId` is the SOURCE OF TRUTH for org identity; the
// slug is a renamable label. Both are internal (admin credential only), run by
// scripts/fill-mapping-clerk-org-id.mjs at deploy time.
// ─────────────────────────────────────────────────────────────────────────────
const MAPPING_FILL_READ_CAP = 1000;

export const listMappingsForClerkIdFill = internalQuery({
	args: {},
	returns: v.array(
		v.object({
			clerkOrgSlug: v.string(),
			clerkOrgId: v.union(v.string(), v.null()),
			isActive: v.boolean(),
			orgKind: v.union(v.literal("operator"), v.literal("client")),
		}),
	),
	handler: async (ctx) => {
		const rows = await orgMappingRows(ctx.db, {
			allLimit: MAPPING_FILL_READ_CAP + 1,
		});
		if (rows.length > MAPPING_FILL_READ_CAP) {
			throw new ConvexError(
				`MAPPING_FILL_OVER_CAP: client_org_mapping holds more than ${MAPPING_FILL_READ_CAP} rows; refusing to list a truncated set.`,
			);
		}
		return rows.map((m) => ({
			clerkOrgSlug: m.clerkOrgSlug,
			clerkOrgId: m.clerkOrgId ?? null,
			isActive: m.isActive,
			orgKind: m.orgKind ?? "client",
		}));
	},
});

export const setClerkOrgId = internalMutation({
	args: {
		clerkOrgSlug: v.string(),
		clerkOrgId: v.string(),
		// A row that already carries a DIFFERENT id is refused unless this is set:
		// an org id is permanent, so a change is a correction made on purpose.
		replace: v.optional(v.boolean()),
	},
	returns: v.object({
		clerkOrgSlug: v.string(),
		previous: v.union(v.string(), v.null()),
		current: v.string(),
	}),
	handler: async (ctx, args) => {
		if (!CLERK_ORG_ID_PATTERN.test(args.clerkOrgId)) {
			throw new ConvexError(
				`CLERK_ORG_ID_INVALID: "${args.clerkOrgId}" is not a Clerk org id (expected org_ followed by alphanumerics).`,
			);
		}
		const provisioned = await resolveProvisioningMapping(ctx, args.clerkOrgSlug);
		const row = provisioned.kind === "row" ? provisioned.row : null;
		if (!row) {
			throw new ConvexError(
				`ORG_MAPPING_NOT_FOUND: no client_org_mapping row for clerkOrgSlug "${args.clerkOrgSlug}"`,
			);
		}
		const owners = await orgMappingRows(ctx.db, {
			clerkOrgId: args.clerkOrgId,
		});
		if (owners.some((o) => o._id !== row._id)) {
			throw new ConvexError(
				`CLERK_ORG_ID_TAKEN: ${args.clerkOrgId} already belongs to another client_org_mapping row; two organisations cannot share an id.`,
			);
		}
		const previous = row.clerkOrgId ?? null;
		if (
			previous !== null &&
			previous !== args.clerkOrgId &&
			args.replace !== true
		) {
			throw new ConvexError(
				`CLERK_ORG_ID_CONFLICT: "${args.clerkOrgSlug}" already carries ${previous}; pass replace:true to correct it on purpose.`,
			);
		}
		if (previous !== args.clerkOrgId) {
			await ctx.db.patch(row._id, { clerkOrgId: args.clerkOrgId });
			// An adopted org keeps its adoption under its new permanent id (from a
			// slug entry, or from the id it replaces).
			await rewriteAdoptionKey(
				ctx,
				{ clerkOrgSlug: row.clerkOrgSlug, previousClerkOrgId: row.clerkOrgId },
				args.clerkOrgId,
			);
		}
		return {
			clerkOrgSlug: args.clerkOrgSlug,
			previous,
			current: args.clerkOrgId,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// setQueueCoordinators — who, besides an assignee and the org's admins, may reorder
// ANY assignee's task queue of this organisation (tasks:reorderQueue, task
// k174gp4nejkdmh4wt6zb7tgy1x8jvhpc). A whole-list REPLACEMENT of the organisation's
// `queue_coordinators` rows; [] removes every coordinator.
//
// PUBLIC door, gated on the verified session through @vantageos/cloud-identity
// (`resolveSessionCaller` + `assertOrgAdmin`): the caller must be an ADMINISTRATOR
// of the organisation named by its PERMANENT ID, compared by ID. Another
// organisation's admin, a plain member, an agent, the fleet service account and an
// unauthenticated caller are refused RBAC_DENIED: no conformant admission exists
// for the fleet account, so there is no fleet branch. Every ID must be an ACTIVE
// agent of that organisation (judged by the package against the agent row's stored
// organisation ID), so a coordinator can never be a foreign or fleet agent. The list is read live by reorderQueue; nothing is copied
// onto a token (rights-derivation).
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// setReviewRoutingAdopted — an org ADOPTS explicit review routing, as data
// (mission k577f8ksjx5ec3gq9bggc1brqd8jwkbh, S1). The flag lives in the
// taskClosureConfig list REVIEW_ROUTING_ADOPTED_KEY, keyed by the org's permanent
// clerkOrgId (slug only for a mapping row with no id) — NOT in the mapping's
// `scopes`, which is copied into every caller's authority. An adopted org's
// repositories are routed ONLY by their own githubRepoMapping rows
// (convex/lib/reviewRouting.ts) and `githubRepoMapping:add` requires a reviewer.
// Idempotent: `changed: false` means nothing was written. internalMutation, run
// by the operator: `clientOrgMapping:setReviewRoutingAdopted '{"clerkOrgSlug":"…","adopted":true}'`.
// ─────────────────────────────────────────────────────────────────────────────
export const setReviewRoutingAdopted = internalMutation({
	args: { clerkOrgSlug: v.string(), adopted: v.boolean() },
	returns: v.object({
		clerkOrgSlug: v.string(),
		adopted: v.boolean(),
		changed: v.boolean(),
		previous: v.array(v.string()),
		current: v.array(v.string()),
	}),
	handler: async (ctx, args) => {
		const rows = await orgMappingRows(ctx.db, { slug: args.clerkOrgSlug });
		if (rows.length > 1) {
			throw new ConvexError(
				`ORG_MAPPING_AMBIGUOUS: more than one client_org_mapping row carries the label "${args.clerkOrgSlug}": ${rows.map((r) => r._id).join(", ")}`,
			);
		}
		const row = rows[0];
		if (!row) {
			throw new ConvexError(
				`ORG_MAPPING_NOT_FOUND: no client_org_mapping row for clerkOrgSlug "${args.clerkOrgSlug}"`,
			);
		}
		const config = await ctx.db
			.query("taskClosureConfig")
			.withIndex("by_key", (q) => q.eq("key", REVIEW_ROUTING_ADOPTED_KEY))
			.unique();
		const previous = config?.value ?? [];
		const entry = adoptionEntryOf(row);
		// Removal also drops the slug form: an org that gained its id after adopting.
		const own = new Set([entry, `slug:${row.clerkOrgSlug}`]);
		const others = previous.filter((e) => !own.has(e));
		const current = args.adopted ? [...others, entry] : others;
		if (
			current.length === previous.length &&
			current.every((e) => previous.includes(e))
		) {
			return {
				clerkOrgSlug: args.clerkOrgSlug,
				adopted: args.adopted,
				changed: false,
				previous,
				current: previous,
			};
		}
		if (config === null) {
			await ctx.db.insert("taskClosureConfig", {
				key: REVIEW_ROUTING_ADOPTED_KEY,
				value: current,
				updatedAt: Date.now(),
			});
		} else {
			await ctx.db.patch(config._id, { value: current, updatedAt: Date.now() });
		}
		return {
			clerkOrgSlug: args.clerkOrgSlug,
			adopted: args.adopted,
			changed: true,
			previous,
			current,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// setGithubReviewTasks — does a pull request of this organisation's repositories
// create a review task and message its reviewer? OFF unless switched on here.
// Same storage and authority as setReviewRoutingAdopted: a taskClosureConfig list
// keyed by the org's permanent ID, changed by an internalMutation the operator
// runs. A mapping with no permanent ID cannot be switched on.
// ─────────────────────────────────────────────────────────────────────────────
export const setGithubReviewTasks = internalMutation({
	args: { clerkOrgSlug: v.string(), enabled: v.boolean() },
	returns: v.object({
		clerkOrgSlug: v.string(),
		clerkOrgId: v.string(),
		enabled: v.boolean(),
		changed: v.boolean(),
	}),
	handler: async (ctx, args) => {
		const rows = await orgMappingRows(ctx.db, { slug: args.clerkOrgSlug });
		if (rows.length > 1) {
			throw new ConvexError(
				`ORG_MAPPING_AMBIGUOUS: more than one client_org_mapping row carries the label "${args.clerkOrgSlug}": ${rows.map((r) => r._id).join(", ")}`,
			);
		}
		const clerkOrgId = rows[0]?.clerkOrgId;
		if (clerkOrgId === undefined) {
			throw new ConvexError(
				`ORG_MAPPING_NOT_FOUND: no client_org_mapping row with a permanent org ID for clerkOrgSlug "${args.clerkOrgSlug}"`,
			);
		}
		const config = await ctx.db
			.query("taskClosureConfig")
			.withIndex("by_key", (q) => q.eq("key", GITHUB_REVIEW_TASKS_KEY))
			.unique();
		const previous = config?.value ?? [];
		const entry = `id:${clerkOrgId}`;
		const changed = previous.includes(entry) !== args.enabled;
		const out = {
			clerkOrgSlug: args.clerkOrgSlug,
			clerkOrgId,
			enabled: args.enabled,
			changed,
		};
		if (!changed) return out;
		const value = args.enabled
			? [...previous, entry]
			: previous.filter((e) => e !== entry);
		if (config === null) {
			await ctx.db.insert("taskClosureConfig", {
				key: GITHUB_REVIEW_TASKS_KEY,
				value,
				updatedAt: Date.now(),
			});
		} else {
			await ctx.db.patch(config._id, { value, updatedAt: Date.now() });
		}
		return out;
	},
});

/** Most coordinators one organisation may list. */
export const QUEUE_COORDINATORS_MAX = 50;

export const setQueueCoordinators = mutation({
	args: {
		// The organisation's PERMANENT id. It selects nothing: it must be the caller's own.
		clerkOrgId: v.optional(v.string()),
		agentIds: v.array(v.id("agents")),
	},
	// A caller that names no organisation is answered with a TYPED refusal, never a
	// throw a pre-org shell cannot render; it carries its own `unauthorized` key so
	// it is never the bytes of an absence. Every other refusal stays RBAC_DENIED.
	returns: v.union(
		v.object({
			clerkOrgId: v.string(),
			previous: v.array(v.id("agents")),
			current: v.array(v.id("agents")),
		}),
		v.object({
			unauthorized: v.literal(true),
			reason: v.literal("org-required"),
			door: v.string(),
		}),
	),
	handler: async (ctx, args) => {
		const door = "clientOrgMapping:setQueueCoordinators";
		if (args.clerkOrgId === undefined) {
			return { unauthorized: true as const, reason: "org-required" as const, door };
		}
		const caller = await resolveSessionCaller(ctx, door);
		// The named organisation, the principal's own and an admin role are all judged
		// by the package, by ID: an admin of another organisation is refused.
		const admin = assertOrgAdmin(caller.principal, args.clerkOrgId, {
			adminRoles: ORG_ADMIN_ROLES,
			door: door,
		});
		if (!admin.ok) throw refusalError(admin.refusal);
		if (args.agentIds.length > QUEUE_COORDINATORS_MAX) {
			throw new ConvexError(
				`QUEUE_COORDINATORS_TOO_MANY: ${args.agentIds.length} agents given, at most ${QUEUE_COORDINATORS_MAX}`,
			);
		}
		// Each listed agent is an ACTIVE agent of the principal's organisation, judged by
		// the package against the agent row's stored organisation ID. A foreign, fleet,
		// unknown or retired agent is refused AGENT_NOT_IN_ORG, so a coordinator can
		// never be listed from outside the organisation.
		const current: Id<"agents">[] = [];
		for (const agentId of args.agentIds) {
			const agent = await ctx.db.get(agentId);
			const verdict =
				agent === null
					? null
					: await assertTargetBelongsTo(
							caller.principal,
							{ orgId: agent.clerkOrgId ?? null },
							orgByIdPrincipalLookups(ctx),
							{ door },
						);
			if (agent === null || verdict === null || !verdict.ok || !agent.isActive) {
				throw new ConvexError(
					`AGENT_NOT_IN_ORG: "${agentId}" is not an active agent of the caller's organisation; a coordinator list names the agents of its own organisation only`,
				);
			}
			if (!current.includes(agentId)) current.push(agentId);
		}
		const rows = await ctx.db
			.query("queue_coordinators")
			.withIndex("by_clerk_org_id", (q) => q.eq("clerkOrgId", caller.org.id))
			.take(QUEUE_COORDINATORS_MAX + 1);
		for (const row of rows) await ctx.db.delete(row._id);
		for (const agentId of current) {
			await ctx.db.insert("queue_coordinators", {
				clerkOrgId: caller.org.id,
				agentId,
				createdAt: Date.now(),
			});
		}
		return {
			clerkOrgId: caller.org.id,
			previous: rows.map((row) => row.agentId),
			current,
		};
	},
});

// getQueueCoordinators — the read twin of setQueueCoordinators: the agents currently
// listed as queue coordinators of the CALLER'S organisation, so the dashboard form can
// pre-select them. It admits exactly the population the writer admits (an administrator
// of the organisation, by the same resolveSessionCaller + assertOrgAdmin) and takes NO
// organisation argument: the organisation is the verified principal's own, so one
// organisation's admin can never read another's list. An organisation with no row is a
// genuine absence ([]); every refusal raises RBAC_DENIED naming this door.
export const getQueueCoordinators = query({
	args: {},
	returns: v.object({
		clerkOrgId: v.string(),
		coordinatorAgentIds: v.array(v.id("agents")),
	}),
	handler: async (ctx) => {
		// isolation-contract: NO reactive subscriber yet — the dashboard adds one, and its
		// org gate (lib/auth/dashboardGate.ts) refuses a no-organisation session before any
		// page mounts. The refusal stays a RAISE: `resolveSessionCaller` throws RBAC_DENIED
		// for the anonymous and the no-organisation caller, `assertOrgAdmin` for a member
		// without the administrator role; no render exists for a throw to crash.
		const door = "clientOrgMapping:getQueueCoordinators";
		const caller = await resolveSessionCaller(ctx, door);
		const admin = assertOrgAdmin(caller.principal, caller.org.id, {
			adminRoles: ORG_ADMIN_ROLES,
			door: door,
		});
		if (!admin.ok) throw refusalError(admin.refusal);
		const rows = await ctx.db
			.query("queue_coordinators")
			.withIndex("by_clerk_org_id", (q) => q.eq("clerkOrgId", caller.org.id))
			.take(QUEUE_COORDINATORS_MAX + 1);
		return {
			clerkOrgId: caller.org.id,
			coordinatorAgentIds: rows.map((row) => row.agentId),
		};
	},
});
