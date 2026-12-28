/**
 * convex/kbMutations.ts — B5 Knowledge Base ingest (V8 runtime).
 * M1 addition: bindOrAssertStorageOwnership — TOFU org-binding guard (PR #992 follow-up),
 * now called only by the OKF export path (okfBundleNode.ts), not by kb:storeDocumentChunked,
 * whose gate is assertStorageClaimedBy.
 *
 * Runtime split (matches okfBundle.ts / okfBundleNode.ts pattern — see Eta
 * fix-pattern m9781h39qvcyy4hsphthz7eg5s88yc1f):
 *   - This file hosts internalQuery + internalMutation functions (V8 runtime).
 *   - convex/kb.ts hosts the public actions (Node runtime, "use node").
 *     The actions call these via ctx.runQuery / ctx.runMutation.
 *
 * Convex rule: internalQuery and internalMutation CANNOT be co-exported in a
 * "use node" file. Splitting into two files is mandatory.
 *
 * Mission: k5779qbxhwrfjmj02t31yvehns8911jp (VP Cloud Dashboard OKF Phase 2).
 * Task:    k17bdmhr2hffhz2t96p65j70nh891wcp (B5 KB ingest).
 *
 * Orchestrator: Sigma — VantagePeers | 2026-06-27
 */

import { hasFleetRead, sameOrg, sha256Hex } from "@vantageos/cloud-identity";
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import {
	internalMutation,
	internalQuery,
	type MutationCtx,
} from "./_generated/server";
import { assertOrgArgs } from "./kbShared";
import {
	actionOrgScopeValidator,
	isNamespaceAllowedForScope,
	projectActionOrgScope,
	refuseStorageOwnership,
	requireResolvedCaller,
	requireTenantNamespace,
	verifiedActorValidator,
	withOrgScope,
} from "./lib/auth";
import { lookupOrgMapping } from "./lib/authOrgMapping";
import { mutation } from "./lib/functions";
import { rbacDenied } from "./lib/inboxReader";
import {
	memoryVisibleToScope,
	operatorReadsRowWithoutOrg,
	rowReaderValidator,
	stampOfNamespace,
	teamLabelOfNamespace,
} from "./lib/memoryTenant";
import { ORG_ID_COLUMNS, requireOrgStamp } from "./lib/orgClerkId";
import {
	refuseClaimlessServiceAccount,
	requireClaimedCaller,
} from "./lib/taskDoorClaim";
import {
	requireVerifiedOrgFromServiceAccount,
	resolveVerifiedOrgScope,
	verifiedOrgValidator,
} from "./lib/verifiedOrg";

// ─────────────────────────────────────────────────────────────────────────────
// resolveKbCallerScope -- the scope bridge of the KB actions when the MCP
// transport carries the bearer's `verifiedOrg`.
//
// A client seat reaches Convex as the fleet service account, so the plain
// bridge (`resolveOrgScopeForAction`) resolves it master with no organisation
// and a KB action could not tell which org the seat is. With the transport's
// `verifiedOrg` the bridge answers with the ORDINARY MEMBER scope of that
// (active) organisation, exactly as the mutation doors below do through
// `resolveVerifiedOrgScope`: believed from the service account only, refused
// (RBAC_DENIED) from anyone else or for an inactive org. It widens nothing.
// ─────────────────────────────────────────────────────────────────────────────

export const resolveKbCallerScope = internalQuery({
	args: {
		verifiedOrg: verifiedOrgValidator,
		door: v.string(),
		// The calling action's acting org (convex/lib/actingOrg.ts).
		actingOrg: v.optional(v.string()),
	},
	returns: actionOrgScopeValidator,
	handler: async (ctx, args) => {
		const transport = await withOrgScope(ctx, {
			refuseWithoutThrow: true,
			operatorAsMember: true,
			...(args.actingOrg !== undefined
				? { actingOrgClerkId: args.actingOrg }
				: {}),
		});
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transport,
			args.verifiedOrg,
			args.door,
		);
		return projectActionOrgScope(scope);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Is an upload row (kbUploads, uploadTickets) the caller's? A row with a
// permanent ID is decided by that ID only, never by the name beside it.
// TEMPORARY: a row with no ID (empty counts as none) keeps the door's own name
// comparison (`sameName`), so whoever takes a released name is served it. The
// fallback goes, in a later change, once no row is name-only:
// migrations/backfill_org_clerk_id:run stamps kbUploads; tickets expire.
// ─────────────────────────────────────────────────────────────────────────────
function uploadRowOwnedBy(
	row: { clerkOrgId?: string },
	callerId: string | undefined,
	sameName: boolean,
): boolean {
	const ownerId = row.clerkOrgId || undefined;
	if (ownerId === undefined) return sameName;
	return sameOrg({ id: ownerId }, { id: callerId });
}

// ─────────────────────────────────────────────────────────────────────────────
// bindOrAssertStorageOwnership — TOFU org-binding guard (M1 defense-in-depth)
//
// Called only by the OKF export path (okfBundleNode.ts), NOT by
// kb:storeDocumentChunked. The store gate is assertStorageClaimedBy, which
// refuses a storageId not claimed by the caller's org; a kbUploads binding is
// written only by claimUpload or by the export path.
//
// TOFU logic:
//   No row exists → insert, with the organisation's permanent ID (none → refused).
//   Row is the caller's (uploadRowOwnedBy) → OK, return.
//   Otherwise → throw AUTH_STORAGE_NOT_OWNED.
//
// V8 runtime — no 'use node' directive.
// ─────────────────────────────────────────────────────────────────────────────

export const bindOrAssertStorageOwnership = internalMutation({
	args: {
		storageId: v.id("_storage"),
		orgId: v.string(),
		clerkOrgId: v.optional(v.string()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const existing = await ctx.db
			.query("kbUploads")
			.withIndex("by_storageId", (q) => q.eq("storageId", args.storageId))
			.unique();

		if (existing === null) {
			// First use — bind this storageId to the calling org (TOFU).
			await ctx.db.insert("kbUploads", {
				storageId: args.storageId,
				...requireOrgStamp(
					ORG_ID_COLUMNS,
					args.orgId,
					args.clerkOrgId || undefined,
					"kbMutations:bindOrAssertStorageOwnership",
				),
				createdAt: Date.now(),
			});
			return null;
		}

		if (
			uploadRowOwnedBy(existing, args.clerkOrgId, existing.orgId === args.orgId)
		) {
			// Same org — ownership confirmed.
			return null;
		}

		// Different org — cross-tenant attempt: reject.
		refuseStorageOwnership(
			"kbMutations:bindOrAssertStorageOwnership",
			"storage-not-owned",
			args.orgId,
		);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// assertStorageClaimedBy — ASSERT-ONLY ownership gate for kb:storeDocumentChunked.
//
// A storageId may be ingested only if it is already bound to the caller's org
// in kbUploads: by claimUpload (upload ticket, the proof of the uploader), or by
// a pre-existing binding (legacy trust-on-first-use rows and the export path are
// honoured for the SAME org only). It never writes: the first org to present a
// storageId no longer owns it. An unbound storageId and a storageId bound to
// another org are refused with the SAME code, so the refusal does not tell a
// prober which storageIds are claimed by someone else.
//
// V8 runtime — no 'use node' directive.
// ─────────────────────────────────────────────────────────────────────────────

export const assertStorageClaimedBy = internalMutation({
	args: {
		storageId: v.id("_storage"),
		orgId: v.string(),
		// The caller's own ID; absent for the fleet master, which names an org.
		clerkOrgId: v.optional(v.string()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const existing = await ctx.db
			.query("kbUploads")
			.withIndex("by_storageId", (q) => q.eq("storageId", args.storageId))
			.unique();
		const callerId =
			args.clerkOrgId || (await stampOfNamespace(ctx, `team/${args.orgId}`));
		if (
			existing !== null &&
			uploadRowOwnedBy(existing, callerId, existing.orgId === args.orgId)
		)
			return null;
		refuseStorageOwnership(
			"kbMutations:assertStorageClaimedBy",
			"storage-not-owned",
			args.orgId,
		);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// getStorageOwner — READ-ONLY lookup of a storageId's ownership binding.
//
// For READ paths (okfBundleNode:validateOkfBundle) that must ASSERT ownership
// and never claim it: the binding is written only by the upload/store paths
// (claimUpload, and bindOrAssertStorageOwnership above, called by the
// export path). Answers whether the binding is the caller's.
// ─────────────────────────────────────────────────────────────────────────────

export const getStorageOwner = internalQuery({
	args: {
		storageId: v.id("_storage"),
		orgSlug: v.union(v.string(), v.null()),
		clerkOrgId: v.optional(v.string()),
	},
	returns: v.union(
		v.literal("unbound"),
		v.literal("owned"),
		v.literal("not-owned"),
	),
	handler: async (ctx, args) => {
		const row = await ctx.db
			.query("kbUploads")
			.withIndex("by_storageId", (q) => q.eq("storageId", args.storageId))
			.unique();
		if (row === null) return "unbound";
		return uploadRowOwnedBy(row, args.clerkOrgId, row.orgId === args.orgSlug)
			? "owned"
			: "not-owned";
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listChunkIdsForDoc — return active (isLatest=true) chunk IDs for a namespace
// Called by kb:storeDocumentChunked to find prior chunks before re-ingest.
// ─────────────────────────────────────────────────────────────────────────────

export const listChunkIdsForDoc = internalQuery({
	args: {
		namespace: v.string(),
		// Who is re-ingesting: only the chunks it may act on are listed.
		reader: rowReaderValidator,
	},
	returns: v.array(v.id("memories")),
	handler: async (ctx, args) => {
		const rows = await ctx.db
			.query("memories")
			.withIndex("by_namespace", (q) =>
				q.eq("namespace", args.namespace).eq("isLatest", true),
			)
			.collect();
		return rows
			.filter((row) => memoryVisibleToScope(args.reader, row))
			.map((r) => r._id);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// scheduleRagRetire -- a chunk the memories table retires leaves the RAG index too.
//
// A KB chunk lives in TWO stores: the memories row (isLatest) and the RAG entry
// (filter isLatest="true", written by ragSync.addRagEntry). The root fan-out
// (listDocNamespacesUnderRoot) reads the first, an exact-namespace search reads
// the second. Retiring a chunk (soft-delete, or supersede on re-ingest) flipped
// only the first, so a deleted document stayed searchable by its exact namespace
// while the root no longer reached it. The memories path already pairs the two
// (convex/memories.ts); this does the same: re-index the entry with
// isLatest="false", which the search filter (`isLatest=true`) then excludes.
// ─────────────────────────────────────────────────────────────────────────────

async function scheduleRagRetire(
	ctx: MutationCtx,
	row: Doc<"memories">,
): Promise<void> {
	await ctx.scheduler.runAfter(0, internal.ragSync.markRagEntrySuperseded, {
		memoryId: row._id,
		content: row.content,
		namespace: row.namespace,
		type: row.type,
	});
}

// ─────────────────────────────────────────────────────────────────────────────
// latestMemoryIds -- which of these RAG entry keys still name a live memory row.
//
// A RAG entry's key is its memory's ID. convex/search.ts drops every search hit
// whose row is gone or isLatest=false: the RAG filters are OR'd and cannot do it
// (see "RETIRED ENTRIES" there). Reads only the rows named, by ID; it is internal
// and is handed keys of entries already found inside a namespace the caller was
// authorised for. A key that is not a memories ID is not live. A row the caller
// may not read (memoryVisibleToScope) is not returned either.
// ─────────────────────────────────────────────────────────────────────────────

export const latestMemoryIds = internalQuery({
	args: { ids: v.array(v.string()), reader: rowReaderValidator },
	returns: v.array(v.string()),
	handler: async (ctx, args) => {
		const live: string[] = [];
		const operatorRead = await operatorReadsRowWithoutOrg(ctx.db, args.reader);
		for (const raw of args.ids) {
			const id = ctx.db.normalizeId("memories", raw);
			if (id === null) continue;
			const row = await ctx.db.get(id);
			if (
				row?.isLatest &&
				(memoryVisibleToScope(args.reader, row) || operatorRead(row))
			) {
				live.push(raw);
			}
		}
		return live;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listDocNamespacesUnderRoot -- the live KB document namespaces under an org root
//
// RAG searches ONE namespace by exact name and has no prefix search, so a search
// on the KB root `team/<orgId>` cannot see documents filed under
// `team/<orgId>/<docId>`. The search actions fan out over the namespaces this
// query returns. It is read from the `memories` rows the ingest already writes,
// so every document stored BEFORE this change is covered with no backfill.
//
// TENANT PREDICATE INSIDE THE QUERY, BEFORE ANY BOUND: the index range is
// [`<root>/`, `<root>0`), the segment-bounded subtree, so `team/<X>suffix/...`
// and `team/<Y>/...` are outside the range and are never read. The caller
// (convex/search.ts) has already passed `isNamespaceAllowedForScope` on `root`.
//
// BOUNDED: a skip-scan, one index row per step (each step jumps past the
// namespace just seen), at most MAX_SCAN_STEPS steps, at most `max` namespaces
// returned. A namespace whose chunks are all isLatest=false (a soft-deleted or
// fully superseded document) is skipped and does not consume a `max` slot.
// `truncated` is true when the bound stopped the scan with more subtree left.
// ─────────────────────────────────────────────────────────────────────────────

const MAX_SCAN_STEPS = 500;

export const listDocNamespacesUnderRoot = internalQuery({
	args: { root: v.string(), max: v.number() },
	returns: v.object({
		namespaces: v.array(v.string()),
		truncated: v.boolean(),
	}),
	handler: async (ctx, args) => {
		const from = `${args.root}/`;
		const to = `${args.root}0`;
		const namespaces: string[] = [];
		let cursor = from;
		for (let step = 0; step < MAX_SCAN_STEPS; step++) {
			// retirement-read: namespace skip-scan; liveness is decided by the isLatest=true read right below
			const row = await ctx.db
				.query("memories")
				.withIndex("by_namespace", (q) =>
					q.gte("namespace", cursor).lt("namespace", to),
				)
				.first();
			if (row === null) return { namespaces, truncated: false };
			const ns = row.namespace;
			cursor = `${ns}\u0000`;
			const live = await ctx.db
				.query("memories")
				.withIndex("by_namespace", (q) =>
					q.eq("namespace", ns).eq("isLatest", true),
				)
				.first();
			if (live === null) continue;
			if (namespaces.length >= args.max) return { namespaces, truncated: true };
			namespaces.push(ns);
		}
		return { namespaces, truncated: true };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// insertChunk — insert one chunk as a memories row (type=reference, isLatest=true)
// ─────────────────────────────────────────────────────────────────────────────

export const insertChunk = internalMutation({
	args: {
		namespace: v.string(),
		content: v.string(),
		filename: v.string(),
		mimeType: v.string(),
		chunkIndex: v.number(),
		storageId: v.string(),
		docId: v.string(),
	},
	returns: v.id("memories"),
	handler: async (ctx, args) => {
		const now = Date.now();
		// M10a: a team chunk carries its org's permanent ID (convex/lib/memoryTenant.ts).
		const clerkOrgId = await stampOfNamespace(ctx, args.namespace);
		// A `team/<x>` row of a known organisation with no ID could not be read back.
		const label = teamLabelOfNamespace(args.namespace);
		if (
			clerkOrgId === undefined &&
			label !== null &&
			(await lookupOrgMapping(ctx, label))
		) {
			requireOrgStamp(
				ORG_ID_COLUMNS,
				label,
				undefined,
				"kbMutations:insertChunk",
			);
		}
		return await ctx.db.insert("memories", {
			namespace: args.namespace,
			type: "reference",
			content: args.content,
			// erase-author-exempt: a knowledge-base chunk is written by the ingest pipeline, it has no author; only an org admin may erase it
			createdBy: "system",
			relations: [],
			isLatest: true,
			...(clerkOrgId === undefined ? {} : { clerkOrgId }),
			createdAt: now,
			updatedAt: now,
		});
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// supersedePriorChunks — mark prior chunks isLatest=false (idempotent re-ingest)
// ─────────────────────────────────────────────────────────────────────────────

export const supersedePriorChunks = internalMutation({
	args: {
		chunkIds: v.array(v.id("memories")),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const now = Date.now();
		for (const id of args.chunkIds) {
			const row = await ctx.db.get(id);
			if (row === null) continue;
			await ctx.db.patch(id, { isLatest: false, updatedAt: now });
			await scheduleRagRetire(ctx, row);
		}
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// generateUploadUrl — mint a Convex storage upload URL, gated by org auth.
//
// Public MUTATION (V8 runtime — ctx.storage.generateUploadUrl requires a
// mutation context, and mutations cannot live in kb.ts's "use node" file).
// Re-exported from convex/kb.ts for callers that reference kb.generateUploadUrl;
// the deployed function path is api.kbMutations.generateUploadUrl.
//
// Rationale for gating (plan §2, analysis/day123-kb-upload-url-plan.md):
// ctx.storage.generateUploadUrl() returns a generic URL not bound to any org;
// the org↔storageId binding (kbUploads) is written later by claimUpload and
// by the export path (bindOrAssertStorageOwnership, this file). Gating URL generation behind
// org-auth prevents anonymous upload-URL minting (unauthenticated storage
// fill attacks).
//
// Fail-closed multi-tenant fix (defect class:
// .claude/rules/authority-attached-to-anonymous-object.md /
// .claude/rules/http-boundary-derives-from-principal.md) — the ONLY check
// this mutation used to run was `assertOrgArgs`, which validates the
// CLIENT-SUPPLIED `args.orgId` string is non-empty and namespace-consistent
// — never that it belongs to the caller. A direct call to this public
// Convex deployment (bypassing the MCP tool layer entirely — "a guard in
// the MCP server is NOT a defence") could mint an upload URL for ANY orgId.
// Fix: derive the caller's own org via `withOrgScope` (the SAME resolver
// `convex/lib/auth.ts` exposes to every other write surface — the MCP
// server's kb ingest tools already forward the caller's OWN verified Clerk
// JWT via `selectConvexClientForRequest`'s clerkJwt branch, so
// `ctx.auth.getUserIdentity()` resolves the real caller here in production,
// not just in tests). `args.orgId` is kept ONLY as a narrowing check against
// the verified scope — it can never widen access beyond the caller's own
// org, and a mismatch is refused rather than silently corrected.
// ─────────────────────────────────────────────────────────────────────────────

export const generateUploadUrl = mutation({
	args: {
		orgId: v.string(),
		namespace: v.string(),
		// The org the MCP transport verified for a seat bearer (doorScope.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
		// The operator-organisation agent the transport verified (the fleet).
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: v.string(),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("kbMutations:generateUploadUrl", …) at mcp-server/src/tools/kbIngest.ts:301, and from vantage-peers-dashboard components/settings/okf/okf-validate-panel.tsx:150 via useMutation(api.kbMutations.generateUploadUrl) (measured: `git grep -nE "api\.kbMutations\.generateUploadUrl\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		const transportScope = await withOrgScope(ctx);
		// R-54: the service account is admitted on a verified claim only: an
		// operator-organisation agent, or the organisation it is served as.
		await requireClaimedCaller(
			ctx,
			transportScope,
			{ verifiedActor: args.verifiedActor, verifiedOrg: args.verifiedOrg },
			"kbMutations:generateUploadUrl",
		);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"kbMutations:generateUploadUrl",
		);
		// The repo's one tenant-namespace gate: the fleet master mints for any org,
		// a member only for the org its verified scope resolves to, a caller with
		// no organisation for none (RBAC_DENIED, raised).
		requireTenantNamespace(
			scope,
			`team/${args.orgId}`,
			"kbMutations:generateUploadUrl",
		);
		assertOrgArgs(args.orgId, `${args.namespace}/placeholder`);
		return await ctx.storage.generateUploadUrl();
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Upload tickets — the client's own upload becomes ITS blob, without first-claim.
//
// validate_okf_bundle only ASSERTS ownership (okfBundleNode:validateOkfBundle),
// so a blob a client uploads through an upload URL must be bound to the
// client's org by a WRITE that proves it is the uploader. A bare storageId
// cannot prove that: storageIds leak, and "the first org to present it owns
// it" is the first-claim pattern refused on #1465. The proof is a ticket:
//
//   generateUploadUrlWithTicket  same gate as generateUploadUrl above; also
//     mints 32 random bytes (the repo's credential pattern,
//     convex/agentCredentials.ts), stores ONLY their sha256 bound to the
//     caller's verified org, single-use, TTL UPLOAD_TICKET_TTL_MS, and returns
//     the plaintext ticket exactly once beside the URL.
//   claimUpload(storageId, ticket)  binds the storageId to the ticket's org in
//     kbUploads only when the ticket is known, unused, unexpired, issued to
//     the caller's own org, the blob was created after the ticket was
//     issued (a blob that predates the ticket cannot be the upload it was
//     issued for), and the blob's server-side _storage sha256 equals the
//     sha256 the client DECLARED when it asked for the ticket. The content
//     binding is what stops an org holding its OWN valid ticket plus another
//     org's leaked storageId: it would also need that org's file content.
//     It consumes the ticket. Refusals:
//       AUTH_UPLOAD_TICKET_INVALID     unknown ticket (never issued / garbled)
//       AUTH_UPLOAD_TICKET_NOT_YOURS   issued to another org (NOT consumed)
//       AUTH_UPLOAD_TICKET_USED        already consumed
//       AUTH_UPLOAD_TICKET_EXPIRED     past expiresAt
//       AUTH_UPLOAD_TICKET_STALE_BLOB  blob created before the ticket
//       AUTH_UPLOAD_TICKET_HASH_MISMATCH  blob content != declared sha256
//                                      (NOT consumed)
//       AUTH_STORAGE_NOT_OWNED         blob already bound to another org
//
// `isolation-contract:` both are imperative writes (MCP one-shot calls);
// 0 hits for "generateUploadUrlWithTicket\|claimUpload" in
// vantage-peers-dashboard {app,components,hooks,lib,contexts,providers}.
// ─────────────────────────────────────────────────────────────────────────────

export const UPLOAD_TICKET_TTL_MS = 15 * 60 * 1000;

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Convex `_storage.sha256` is the base64 SHA-256 digest; the client
 * declares lowercase hex (what `sha256sum` prints). */
function base64ToHex(b64: string): string {
	const bin = atob(b64);
	let hex = "";
	for (let i = 0; i < bin.length; i++)
		hex += bin.charCodeAt(i).toString(16).padStart(2, "0");
	return hex;
}

export const generateUploadUrlWithTicket = mutation({
	args: {
		orgId: v.string(),
		namespace: v.string(),
		// lowercase hex sha256 of the file the client is about to upload
		sha256: v.string(),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({
		uploadUrl: v.string(),
		ticket: v.string(),
		expiresAt: v.number(),
	}),
	handler: async (ctx, args) => {
		// write-contract: MCP transport and one dashboard consumer. The service account is admitted only carrying a verifiedOrg claim (a seat's org, DOOR_SCOPE "always"); a claimless service-account call is refused RBAC_DENIED, never served as master (S-28, a right is presented, never inferred). A Clerk-signed member needs no claim. Issued via mcp-server client.mutation("kbMutations:generateUploadUrlWithTicket", …) in mcp-server/src/tools/kbIngest.ts (generate_upload_url, imperative), and by vantage-peers-dashboard components/settings/okf/okf-validate-panel.tsx:146 (useMutation, imperative, on a user action; dashboard PR #71, branch sigma/okf-validate-ticket-flow at 3fffb85; measured 2026-10-08 with `git grep -n "generateUploadUrlWithTicket|claimUpload" 3fffb85 -- app components hooks lib contexts providers`: only okf-validate-panel.tsx and its test); never a subscribing pre-org client shell. The RBAC_DENIED throw is the R-16 coded refusal the MCP layer catches, not an uncaught Server Error.
		const transportScope = await withOrgScope(ctx);
		refuseClaimlessServiceAccount(
			transportScope,
			{ verifiedOrg: args.verifiedOrg },
			"kbMutations:generateUploadUrlWithTicket",
		);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"kbMutations:generateUploadUrlWithTicket",
		);
		requireTenantNamespace(
			scope,
			`team/${args.orgId}`,
			"kbMutations:generateUploadUrlWithTicket",
		);
		assertOrgArgs(args.orgId, `${args.namespace}/placeholder`);
		if (!SHA256_HEX.test(args.sha256))
			throw new ConvexError(
				"UPLOAD_TICKET_SHA256_INVALID: sha256 must be the 64-char lowercase hex SHA-256 of the file you will upload.",
			);

		const bytes = new Uint8Array(32);
		crypto.getRandomValues(bytes);
		const ticket = Array.from(bytes, (b) =>
			b.toString(16).padStart(2, "0"),
		).join("");
		const createdAt = Date.now();
		const expiresAt = createdAt + UPLOAD_TICKET_TTL_MS;
		if (typeof scope.orgSlug !== "string") {
			throw rbacDenied(
				"kbMutations:generateUploadUrlWithTicket",
				"org-missing",
				"an upload ticket is bound to a verified organisation and this call resolves none",
			);
		}
		// Bound to the VERIFIED org, name and permanent ID: every caller this door
		// admits resolves one (a member's own, or the claimed organisation the
		// service account is narrowed to). None, or no ID, is refused.
		const ownerStamp = requireOrgStamp(
			ORG_ID_COLUMNS,
			scope.orgSlug,
			scope.orgClerkId || undefined,
			"kbMutations:generateUploadUrlWithTicket",
		);
		await ctx.db.insert("uploadTickets", {
			ticketHash: await sha256Hex(ticket),
			...ownerStamp,
			contentSha256: args.sha256,
			createdAt,
			expiresAt,
		});
		const uploadUrl = await ctx.storage.generateUploadUrl();
		// The plaintext ticket is returned exactly once and never stored.
		return { uploadUrl, ticket, expiresAt };
	},
});

export const claimUpload = mutation({
	args: {
		storageId: v.id("_storage"),
		ticket: v.string(),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({ storageId: v.id("_storage"), orgId: v.string() }),
	handler: async (ctx, args) => {
		// write-contract: MCP transport and one dashboard consumer. The service account is admitted only carrying a verifiedOrg claim (a seat's org, DOOR_SCOPE "always"); a claimless service-account call is refused RBAC_DENIED, never served as master (S-28, a right is presented, never inferred). A Clerk-signed member needs no claim. Issued via mcp-server client.mutation("kbMutations:claimUpload", …) in mcp-server/src/tools/kbIngest.ts (claim_upload, imperative), and by components/settings/okf/okf-validate-panel.tsx:148 (useMutation; same measurement as generateUploadUrlWithTicket above); the RBAC_DENIED / AUTH_UPLOAD_TICKET_* throws are coded refusals the MCP layer surfaces.
		const transportScope = await withOrgScope(ctx);
		requireVerifiedOrgFromServiceAccount(
			transportScope,
			args.verifiedOrg,
			"kbMutations:claimUpload",
		);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"kbMutations:claimUpload",
		);
		requireResolvedCaller(scope, "kbMutations:claimUpload", {
			alsoRefusePreOrg: true,
		});

		const ticketHash = await sha256Hex(args.ticket);
		const ticket = await ctx.db
			.query("uploadTickets")
			.withIndex("by_ticketHash", (q) => q.eq("ticketHash", ticketHash))
			.unique();
		if (ticket === null)
			throw new ConvexError(
				"AUTH_UPLOAD_TICKET_INVALID: no upload ticket matches; call generate_upload_url for a ticket.",
			);
		// Org first: a foreign caller learns nothing about the ticket's state and
		// cannot consume it.
		if (
			!hasFleetRead(scope) &&
			!uploadRowOwnedBy(
				ticket,
				scope.orgClerkId,
				isNamespaceAllowedForScope(scope, `team/${ticket.orgId}`),
			)
		)
			throw new ConvexError(
				"AUTH_UPLOAD_TICKET_NOT_YOURS: this upload ticket was issued to another organisation.",
			);
		if (ticket.usedAt !== undefined)
			throw new ConvexError(
				"AUTH_UPLOAD_TICKET_USED: this upload ticket has already been used.",
			);
		const now = Date.now();
		if (now > ticket.expiresAt)
			throw new ConvexError(
				"AUTH_UPLOAD_TICKET_EXPIRED: this upload ticket has expired; call generate_upload_url again.",
			);
		const blob = await ctx.db.system.get(args.storageId);
		if (blob === null)
			throw new ConvexError(
				`KB_STORAGE_ERROR: storage object ${args.storageId} not found.`,
			);
		if (blob._creationTime < ticket.createdAt)
			throw new ConvexError(
				"AUTH_UPLOAD_TICKET_STALE_BLOB: the blob was created before this ticket was issued, so it is not the upload the ticket covers.",
			);
		// The content binding: the blob must BE the file the ticket was issued
		// for. Not consumed on mismatch, so the declared file can still be claimed.
		if (base64ToHex(blob.sha256) !== ticket.contentSha256)
			throw new ConvexError(
				"AUTH_UPLOAD_TICKET_HASH_MISMATCH: the blob's content does not match the sha256 declared for this ticket.",
			);

		// The org the blob is bound to comes from the caller's VERIFIED scope; the
		// ticket row only vouches for it (checked above). A service account reaches
		// here only with a verifiedOrg, which resolves its scope's org.
		const claimOrgId = scope.orgSlug ?? ticket.orgId;
		const existing = await ctx.db
			.query("kbUploads")
			.withIndex("by_storageId", (q) => q.eq("storageId", args.storageId))
			.unique();
		const claimClerkOrgId =
			(scope.orgClerkId ?? ticket.clerkOrgId) || undefined;
		if (
			existing !== null &&
			!uploadRowOwnedBy(
				existing,
				claimClerkOrgId,
				existing.orgId === claimOrgId,
			)
		)
			refuseStorageOwnership(
				"kbMutations:claimUpload",
				"storage-not-owned",
				claimOrgId,
			);
		if (existing === null)
			await ctx.db.insert("kbUploads", {
				storageId: args.storageId,
				...requireOrgStamp(
					ORG_ID_COLUMNS,
					claimOrgId,
					claimClerkOrgId,
					"kbMutations:claimUpload",
				),
				createdAt: now,
			});
		await ctx.db.patch(ticket._id, { usedAt: now, storageId: args.storageId });
		return { storageId: args.storageId, orgId: claimOrgId };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// markDocSoftDeleted — mark all active chunks for a namespace isLatest=false
// Called by kb:softDeleteDocument.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Chunks examined per transaction by `markDocSoftDeleted` (R-31). A chunk the
 * caller may not mark stays in the `(namespace, isLatest=true)` range, so each
 * batch starts after the last row the previous one examined.
 */
export const MARK_DOC_BATCH_SIZE = 200;

export const markDocSoftDeleted = internalMutation({
	args: {
		namespace: v.string(),
		// Who is deleting: only the rows it may act on are marked.
		reader: rowReaderValidator,
		// `_creationTime` of the last row the previous batch examined.
		after: v.optional(v.number()),
	},
	returns: v.number(),
	handler: async (ctx, args) => {
		const now = Date.now();
		const rows = await ctx.db
			.query("memories")
			.withIndex("by_namespace", (q) =>
				q
					.eq("namespace", args.namespace)
					.eq("isLatest", true)
					.gt("_creationTime", args.after ?? 0),
			)
			.take(MARK_DOC_BATCH_SIZE);
		const mine = rows.filter((row) => memoryVisibleToScope(args.reader, row));
		for (const row of mine) {
			await ctx.db.patch(row._id, { isLatest: false, updatedAt: now });
			await scheduleRagRetire(ctx, row);
		}
		// A full batch means more may remain: continue in the background rather
		// than reading the document's whole chunk set in one transaction. The
		// return value is this batch's count.
		if (rows.length === MARK_DOC_BATCH_SIZE) {
			await ctx.scheduler.runAfter(0, internal.kbMutations.markDocSoftDeleted, {
				namespace: args.namespace,
				reader: args.reader,
				after: rows[rows.length - 1]._creationTime,
			});
		}
		return mine.length;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// purgeUploadTickets — delete expired or used upload tickets, in batches.
//
// A ticket has no use once consumed (usedAt set) or past expiresAt; nothing
// reads it again. Each run reads at most UPLOAD_TICKET_PURGE_BATCH rows per
// index (bounded reads AND writes in one transaction) and re-schedules itself
// while a batch came back full, so any backlog drains across transactions
// (backend standard R-31). Hourly cron: convex/crons.ts.
// ─────────────────────────────────────────────────────────────────────────────

export const UPLOAD_TICKET_PURGE_BATCH = 100;

export const purgeUploadTickets = internalMutation({
	args: {},
	returns: v.object({ deleted: v.number(), rescheduled: v.boolean() }),
	handler: async (ctx): Promise<{ deleted: number; rescheduled: boolean }> => {
		const now = Date.now();
		const expired = await ctx.db
			.query("uploadTickets")
			.withIndex("by_expiresAt", (q) => q.lt("expiresAt", now))
			.take(UPLOAD_TICKET_PURGE_BATCH);
		const used = await ctx.db
			.query("uploadTickets")
			.withIndex("by_usedAt", (q) => q.gt("usedAt", 0))
			.take(UPLOAD_TICKET_PURGE_BATCH);
		const ids = new Set([...expired, ...used].map((r) => r._id));
		for (const id of ids) await ctx.db.delete(id);
		const rescheduled =
			expired.length === UPLOAD_TICKET_PURGE_BATCH ||
			used.length === UPLOAD_TICKET_PURGE_BATCH;
		if (rescheduled)
			await ctx.scheduler.runAfter(
				0,
				internal.kbMutations.purgeUploadTickets,
				{},
			);
		console.log(
			`[kbMutations.purgeUploadTickets] deleted ${ids.size} (batch cap ${UPLOAD_TICKET_PURGE_BATCH}, rescheduled ${rescheduled})`,
		);
		return { deleted: ids.size, rescheduled };
	},
});
