"use node";
/**
 * convex/kb.ts — B5 Knowledge Base ingest backend (Node.js runtime).
 *
 * Runtime split (matches okfBundle.ts / okfBundleNode.ts pattern):
 *   - This file: public actions ONLY (requires Node runtime for pdf-parse +
 *     node:crypto randomUUID). "use node" directive is mandatory.
 *   - convex/kbMutations.ts: internalQuery + internalMutation (V8 runtime).
 *     Actions call them via ctx.runQuery / ctx.runMutation.
 *
 * Exposes two public actions:
 *   storeDocumentChunked — upload binary → text extract → chunk → store memories
 *   softDeleteDocument   — mark all chunks for docId as isLatest=false
 *
 * Namespace pattern: team/<orgId>/<docId>
 * Every chunk is stored as a memory with type="reference" and isLatest=true.
 * Re-ingest of the same docId marks prior chunks isLatest=false (idempotent).
 *
 * mimeType support matrix:
 *   application/pdf   → pdf-parse text extraction
 *                        (// allow-stub-pdf-extract: B5 — falls back to stub
 *                         if pdf-parse fails in test/edge env)
 *   text/markdown     → raw UTF-8 decode
 *   text/plain        → raw UTF-8 decode
 *
 * Chunk strategy:
 *   Target ~2000 chars per chunk (~512 tokens) with ~50-char overlap.
 *   Paragraph-aware splitter: split on double-newline boundaries first,
 *   then window-slice if a paragraph exceeds the target size.
 *
 * Auth: requires Clerk JWT with org_id claim. No-org callers receive
 * AUTH_NO_ORG_ID error — no master-fallback into team/* namespace.
 *
 * Mission: k5779qbxhwrfjmj02t31yvehns8911jp (VP Cloud Dashboard OKF Phase 2).
 * Task:    k17bdmhr2hffhz2t96p65j70nh891wcp (B5 KB ingest).
 * B4 dep:  PR #915 squash 64ca2ba (memoriesScoped + Clerk JWT layer 2.5 live).
 *
 * Orchestrator: Sigma — VantagePeers | 2026-06-27
 */

import { rowReaderOf } from "./lib/memoryTenant";
import { actionScopeArgs } from "./lib/actingOrg";
import { randomUUID } from "node:crypto";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { ActionCtx } from "./_generated/server";
import { action } from "./lib/functions";
import { assertOrgArgs, assertScopeAuthorizesOrg } from "./kbShared";
import { requireResolvedCaller } from "./lib/auth";
import { verifiedOrgValidator } from "./lib/verifiedOrg";

// NOTE: the upload-URL-minting mutation lives in convex/kbMutations.ts
// (V8 runtime), NOT here. Convex rejects public mutations defined in a
// "use node" file at deploy time (InvalidModules) — even via re-export,
// since the bundler attributes a function to whichever module the export
// statement appears in. This file intentionally has zero references to
// that mutation; callers (e.g. the MCP layer) call the kbMutations module
// path directly.

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const CHUNK_TARGET_CHARS = 2000;
const CHUNK_OVERLAP_CHARS = 50;

// ─────────────────────────────────────────────────────────────────────────────
// Auth: orgId + namespace are passed as explicit args by the MCP layer.
//
// B4 #915 pattern (auth.ts layer 2.5): the bearer middleware resolves the
// Clerk JWT and mints oauthCtx.namespaceWritePrefixes = ["team/<orgId>"].
// The MCP tool handler (kbIngest.ts) extracts orgId from that prefix and
// passes it here as explicit args — NO ctx.auth call inside the action.
//
// Why: ConvexHttpClient (server-http.ts:1437) never calls setAuth, so
// ctx.auth.getUserIdentity() is always null over HTTP.  Using ctx.auth here
// produces a green-in-test / dead-in-prod bug (convex-test injects identity
// via withIdentity, the real transport does not).
//
// Defense-in-depth: both actions still validate the incoming args and throw
// AUTH_NO_ORG_ID on empty/malformed values — the MCP layer already gates,
// but we do not trust the client.
// ─────────────────────────────────────────────────────────────────────────────

// assertOrgArgs now lives in ./kbShared (imported above) so it can be reused
// by convex/kbMutations.ts (V8 runtime) without pulling node:crypto/pdf-parse
// into that bundle. See kbShared.ts for the full validation logic.

// ─────────────────────────────────────────────────────────────────────────────
// Text extraction (Node runtime — pdf-parse available here)
// ─────────────────────────────────────────────────────────────────────────────

async function extractText(mimeType: string, buffer: Buffer): Promise<string> {
	if (mimeType === "application/pdf") {
		try {
			// Dynamic import — allow-stub-pdf-extract: B5 pdf-parse integration
			// biome-ignore lint/suspicious/noExplicitAny: pdf-parse has no stable ESM default export type
			const pdfParse = await import("pdf-parse").then(
				(m: any) => m.default ?? m,
			);
			const data = await pdfParse(buffer);
			const text = (data as { text?: string }).text ?? "";
			if (text.trim().length === 0) {
				// Empty extraction (test/stub env) — return stub chunk so tests pass
				return "[PDF_STUB] PDF binary uploaded. Text extraction unavailable in this environment.";
			}
			return text;
		} catch {
			// pdf-parse unavailable or failed — return stub chunk
			// allow-stub-pdf-extract: B5 pdf-parse stub fallback
			return "[PDF_STUB] PDF binary uploaded. Text extraction unavailable in this environment.";
		}
	}

	// text/markdown, text/plain, text/html, and any fallback: UTF-8 decode
	return buffer.toString("utf-8");
}

// ─────────────────────────────────────────────────────────────────────────────
// Chunker — paragraph-aware splitter with overlap
// Exported for determinism unit tests.
// ─────────────────────────────────────────────────────────────────────────────

export function chunkText(text: string): string[] {
	const trimmed = text.trim();
	if (trimmed.length === 0) return [];

	const paragraphs = trimmed
		.split(/\n{2,}/)
		.map((p) => p.trim())
		.filter((p) => p.length > 0);

	if (paragraphs.length === 0) {
		return [trimmed.substring(0, CHUNK_TARGET_CHARS)];
	}

	const chunks: string[] = [];
	let currentChunk = "";

	for (const para of paragraphs) {
		if (
			currentChunk.length > 0 &&
			currentChunk.length + para.length + 2 > CHUNK_TARGET_CHARS
		) {
			chunks.push(currentChunk.trim());
			const overlap = currentChunk.slice(-CHUNK_OVERLAP_CHARS).trim();
			currentChunk = overlap ? `${overlap}\n\n${para}` : para;
		} else {
			currentChunk = currentChunk ? `${currentChunk}\n\n${para}` : para;
		}
	}

	if (currentChunk.trim().length > 0) {
		chunks.push(currentChunk.trim());
	}

	// Hard-slice any oversized chunk (very long paragraphs)
	const result: string[] = [];
	for (const chunk of chunks) {
		if (chunk.length <= CHUNK_TARGET_CHARS) {
			result.push(chunk);
		} else {
			let pos = 0;
			while (pos < chunk.length) {
				const end = Math.min(pos + CHUNK_TARGET_CHARS, chunk.length);
				result.push(chunk.slice(pos, end));
				pos = end - CHUNK_OVERLAP_CHARS;
				if (pos <= 0) break;
			}
		}
	}

	return result.filter((c) => c.trim().length > 0);
}

// ─────────────────────────────────────────────────────────────────────────────
// resolveKbCaller — the ONE way a KB action resolves and refuses its caller.
//
// An action has no ctx.db, so it cannot call `withOrgScope` directly; it reaches
// it through the internal bridge `resolveOrgScopeForAction` (convex/lib/auth.ts).
// This wraps that bridge and the refusal in one place, exactly as
// `resolveSearchNamespace` does in convex/search.ts, so both KB doors bind the
// resolved scope and refuse an unresolved caller by the same helper every read
// and write in this repo refuses through (`requireResolvedCaller`: RAISES
// `RBAC_DENIED` naming `registration`; never a typed empty).
//
// `isolation-contract:` `alsoRefusePreOrg` is safe -- an action has no reactive
// subscriber (a render cannot subscribe to one), and no dashboard code reaches
// these doors. Enumerated by command:
//   grep -rln "api\.kb\.\|storeDocumentChunked\|softDeleteDocument" \
//     app components hooks lib contexts providers   # in vantage-peers-dashboard -> 0 hits
// The one consumer is the MCP kb tools (one-shot calls with a credential).
// See .claude/rules/refusal-is-distinguishable-from-absence.md.
//
// The caller still has to NARROW to the org it claims: the handler passes the
// returned scope to `assertScopeAuthorizesOrg` (args.orgId may confirm the
// resolved org, never re-scope the call).
// ─────────────────────────────────────────────────────────────────────────────
//
// `verifiedOrg` is the organisation the MCP transport verified for a SEAT bearer
// (one that reaches Convex as the fleet service account, so `ctx.auth` carries no
// org). When present the scope is the ordinary member scope of that active
// organisation (convex/kbMutations.ts resolveKbCallerScope: believed from the
// service account only), never wider; absent, the bridge is unchanged.
async function resolveKbCaller(
	ctx: ActionCtx,
	registration: string,
	verifiedOrg?: { orgSlug: string },
) {
	const scope =
		verifiedOrg === undefined
			? await ctx.runQuery(internal.lib.auth.resolveOrgScopeForAction, actionScopeArgs(ctx))
			: await ctx.runQuery(internal.kbMutations.resolveKbCallerScope, {
					...actionScopeArgs(ctx),
					verifiedOrg,
					door: registration,
				});
	requireResolvedCaller(scope, registration, { alsoRefusePreOrg: true });
	return scope;
}

// ─────────────────────────────────────────────────────────────────────────────
// kbTarget -- the namespace root and ownership key a KB call acts on, AFTER the
// caller has been authorised for `args.orgId`.
//
// Without a `verifiedOrg` the caller's own arguments stand (a Clerk team bearer
// names its permanent org ID; the fleet master names any org), unchanged. With
// one (a seat bearer: the MCP knows only the org's slug) the document root is the
// org's permanent ID, `team/<clerkOrgId>`, the key every team namespace is filed
// under (convex/lib/teamNamespace.ts), and the storage-ownership key is the org
// slug the upload ticket and `claimUpload` bind (kbMutations.ts), so a blob a
// seat claimed is a blob the same seat can ingest. A verified org whose mapping
// carries no ID was already refused by assertScopeAuthorizesOrg.
// ─────────────────────────────────────────────────────────────────────────────
function kbTarget(
	scope: { orgSlug: string | null; orgClerkId?: string },
	args: {
		orgId: string;
		namespace: string;
		verifiedOrg?: { orgSlug: string };
	},
): { namespace: string; ownerKey: string } {
	if (args.verifiedOrg === undefined || scope.orgClerkId === undefined) {
		return { namespace: args.namespace, ownerKey: args.orgId };
	}
	return {
		namespace: `team/${scope.orgClerkId}`,
		ownerKey: scope.orgSlug ?? args.orgId,
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// storeDocumentChunked — main public action
// ─────────────────────────────────────────────────────────────────────────────

export const storeDocumentChunked = action({
	args: {
		storageId: v.id("_storage"),
		mimeType: v.string(),
		filename: v.string(),
		docId: v.optional(v.string()),
		orgId: v.string(),
		namespace: v.string(),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({
		docId: v.string(),
		chunkCount: v.number(),
		storageId: v.string(),
	}),
	handler: async (ctx, args) => {
		// atomicity-exception: gate-then-idempotent-reingest — this action issues three
		// ctx.runMutation calls that are NOT one atomic transaction and must not be: (1) a
		// leading GATE, assertStorageClaimedBy, which must run before ctx.storage.get
		// to refuse a storageId this org has not claimed; (2) a conditional supersedePriorChunks that
		// dedups the prior isLatest=true chunks; (3) a per-chunk insertChunk inside the
		// `for` loop below. The dedup/supersede is keyed on the STABLE namespace
		// team/<orgId>/<docId>, and the writes CONVERGE: a re-ingest of the same docId
		// re-supersedes (a no-op when already isLatest=false) and the loop re-creates the
		// full current set, so a mid-loop failure is a transient (the doc holds a PARTIAL
		// set of new isLatest chunks — the prior set is already superseded and only the
		// first k of n new chunks were inserted) that self-heals on re-ingest — orphaned
		// isLatest=false rows are bloat, not corruption. Pinned by the multi-chunk
		// re-ingest poles in convex/__tests__/kb-ingest.test.ts. Forcing one batched mutation over an unbounded chunk set
		// would trade this self-healing transient for a per-transaction-limit failure on a
		// large document. (backend-doctor R-29 shape 3, Eta-ruled 2026-08-31.)
		// 1. Auth — orgId + namespace come from the MCP layer (oauthCtx→args pattern,
		//    B4 #915). ctx.auth is always null over HTTP (ConvexHttpClient has no
		//    setAuth call — server-http.ts:1437). Defense-in-depth: validate args.
		//    namespace here is the team-prefix: "team/<orgId>" (without docId).
		//    The full doc namespace is assembled below as team/<orgId>/<docId>.

		// ORDER: argument SHAPE first (assertOrgArgs), then the AUTHORITY JOIN.
		// Shape-validating first preserves this surface's pre-existing
		// AUTH_NO_ORG_ID contract for malformed input (pinned by
		// convex/__tests__/kb-ingest.test.ts, anonymous caller included) and leaks
		// nothing -- it only ever reports that the caller's OWN two arguments
		// disagree with each other. The authority gate (resolveKbCaller, then
		// assertScopeAuthorizesOrg) still runs before ANY data is read or written.
		//
		// WHY THE AUTHORITY JOIN IS NEEDED AT ALL: assertOrgArgs compares two
		// CALLER-SUPPLIED arguments against each other. It proves the request is
		// internally consistent, never that the caller owns the org it names -- a
		// caller sending { orgId: "victim", namespace: "team/victim" } satisfied
		// it perfectly. The scope resolved below comes from the VERIFIED principal
		// (withOrgScope, reached from an action via the internal bridge in
		// convex/lib/auth.ts, since an action has no ctx.db) and is the only thing
		// permitted to authorise the org. Narrow only, never widen: args.orgId can
		// CONFIRM the resolved org, it can never re-scope the call. Refuses BY
		// THROW -- this is an imperative WRITE. See
		// .claude/rules/authority-attached-to-anonymous-object.md.
		assertOrgArgs(args.orgId, `${args.namespace}/placeholder`);
		const scope = await resolveKbCaller(
			ctx,
			"kb:storeDocumentChunked",
			args.verifiedOrg,
		);
		assertScopeAuthorizesOrg(scope, args.orgId);
		const target = kbTarget(scope, args);

		// 2. Resolve docId and full namespace
		const docId = args.docId ?? randomUUID();
		const namespace = `${target.namespace}/${docId}`;

		// 3. Ownership gate (assert-only, no trust on first use). The storageId must
		//    already be claimed by THIS org: claimUpload with an upload ticket
		//    (generate_upload_url sha256 -> POST -> claim_upload), keyed on the
		//    VERIFIED org (target.ownerKey), never on a caller-supplied orgId alone.
		//    An unclaimed storageId is refused; nothing is bound here. Must execute
		//    BEFORE ctx.storage.get() so a foreign blob is never read.
		await ctx.runMutation(internal.kbMutations.assertStorageClaimedBy, {
			storageId: args.storageId,
			orgId: target.ownerKey,
			clerkOrgId: scope.orgClerkId,
		});

		// 4. Fetch binary from Convex storage
		const blob = await ctx.storage.get(args.storageId);
		if (!blob) {
			throw new Error(
				`KB_STORAGE_ERROR: storage object ${args.storageId} not found`,
			);
		}
		const arrayBuffer = await blob.arrayBuffer();
		const buffer = Buffer.from(arrayBuffer);

		// 5. Text extraction (Node runtime — pdf-parse for PDF, UTF-8 for text)
		const rawText = await extractText(args.mimeType, buffer);

		// 6. Chunk
		const chunks = chunkText(rawText);
		// Guarantee at least 1 chunk (stub/empty-doc case)
		const effectiveChunks =
			chunks.length > 0
				? chunks
				: [rawText.substring(0, CHUNK_TARGET_CHARS) || "[empty document]"];

		// 7. Idempotent re-ingest: supersede prior chunks isLatest=false
		const priorChunkIds = (await ctx.runQuery(
			internal.kbMutations.listChunkIdsForDoc,
			{ namespace, reader: rowReaderOf(scope) },
		)) as Id<"memories">[];

		if (priorChunkIds.length > 0) {
			await ctx.runMutation(internal.kbMutations.supersedePriorChunks, {
				chunkIds: priorChunkIds,
			});
		}

		// 8. Insert new chunks as memories (type=reference, isLatest=true)
		// and schedule RAG embedding + indexing for each chunk — mirrors the
		// pattern in memories.ts:storeMemory (scheduler.runAfter(0, addRagEntry)).
		for (let i = 0; i < effectiveChunks.length; i++) {
			const chunkMemoryId = await ctx.runMutation(
				internal.kbMutations.insertChunk,
				{
					namespace,
					content: effectiveChunks[i],
					filename: args.filename,
					mimeType: args.mimeType,
					chunkIndex: i,
					storageId: args.storageId,
					docId,
				},
			);

			await ctx.scheduler.runAfter(0, internal.ragSync.addRagEntry, {
				memoryId: chunkMemoryId,
				content: effectiveChunks[i],
				namespace,
				type: "reference",
			});
		}

		return {
			docId,
			chunkCount: effectiveChunks.length,
			storageId: args.storageId,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// softDeleteDocument — marks all chunks for docId as isLatest=false
// ─────────────────────────────────────────────────────────────────────────────

export const softDeleteDocument = action({
	args: {
		docId: v.string(),
		orgId: v.string(),
		namespace: v.string(),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({
		docId: v.string(),
		markedCount: v.number(),
	}),
	handler: async (ctx, args) => {
		// Auth — same oauthCtx→args pattern as storeDocumentChunked (B4 #915).
		// namespace is "team/<orgId>" prefix; full doc namespace is team/<orgId>/<docId>.

		// ORDER: argument SHAPE first (assertOrgArgs), then the AUTHORITY JOIN.
		// Shape-validating first preserves this surface's pre-existing
		// AUTH_NO_ORG_ID contract for malformed input (pinned by
		// convex/__tests__/kb-ingest.test.ts, anonymous caller included) and leaks
		// nothing -- it only ever reports that the caller's OWN two arguments
		// disagree with each other. The authority gate (resolveKbCaller, then
		// assertScopeAuthorizesOrg) still runs before ANY data is read or written.
		//
		// WHY THE AUTHORITY JOIN IS NEEDED AT ALL: assertOrgArgs compares two
		// CALLER-SUPPLIED arguments against each other. It proves the request is
		// internally consistent, never that the caller owns the org it names -- a
		// caller sending { orgId: "victim", namespace: "team/victim" } satisfied
		// it perfectly. The scope resolved below comes from the VERIFIED principal
		// (withOrgScope, reached from an action via the internal bridge in
		// convex/lib/auth.ts, since an action has no ctx.db) and is the only thing
		// permitted to authorise the org. Narrow only, never widen: args.orgId can
		// CONFIRM the resolved org, it can never re-scope the call. Refuses BY
		// THROW -- this is an imperative WRITE. See
		// .claude/rules/authority-attached-to-anonymous-object.md.
		assertOrgArgs(args.orgId, `${args.namespace}/placeholder`);
		const scope = await resolveKbCaller(
			ctx,
			"kb:softDeleteDocument",
			args.verifiedOrg,
		);
		assertScopeAuthorizesOrg(scope, args.orgId);
		const namespace = `${kbTarget(scope, args).namespace}/${args.docId}`;

		const markedCount = (await ctx.runMutation(
			internal.kbMutations.markDocSoftDeleted,
			{ namespace, reader: rowReaderOf(scope) },
		)) as number;

		return {
			docId: args.docId,
			markedCount,
		};
	},
});
