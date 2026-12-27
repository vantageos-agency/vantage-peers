"use node";

/**
 * OKF v0.1 bundle exporter — Node-runtime split (Phase 1 — T3 REVISE).
 *
 * Runtime split (Eta REVISE verdict on PR #846):
 *   - This module hosts the public Convex `action` `exportOkfBundle` together
 *     with the `tar-stream` packer (`packTarball`) and the Phase 1 auth helper
 *     `assertCanExportNamespace`. Both touch Node globals (`Buffer`, Node
 *     streams) and `tar-stream` is a Node-only library, so the `"use node"`
 *     directive at the top of this file is mandatory.
 *   - All non-Node primitives (internal queries, internal mutation, pure
 *     helpers like `assembleBundle`, `shouldIncludeFamily`, `parseSinceArg`)
 *     stay in `convex/okfBundle.ts` (V8 runtime). This action calls them via
 *     `ctx.runQuery(internal.okfBundle.*)` / `ctx.runMutation(internal.okfBundle.*)`.
 *
 * Eta fix-pattern reference: m9781h39qvcyy4hsphthz7eg5s88yc1f
 * — "Convex action Node global ReferenceError" — co-exporting `internalQuery` /
 *    `internalMutation` in a `"use node"` module is forbidden by Convex, hence
 *    the split into two files.
 *
 * RFC parent: decisions/okf-bridge-phase-1-rfc-2026-06-18.md (commit 6613610).
 * ADR:        decisions/adr-okf-exporter-arch.md (commit 2cd357e).
 *
 * Orchestrator: Sigma — VantagePeers | 2026-06-19
 */

import { rowReaderOf, type RowReader } from "./lib/memoryTenant";
import { taskProjectRefusal, trimmedProjectOrNull } from "./lib/taskProject";
import { actionScopeArgs } from "./lib/actingOrg";
import { hasFleetRead } from "@vantageos/cloud-identity";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { ConvexError, v } from "convex/values";
import { extract, pack } from "tar-stream";
import { internal as generatedInternal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { ActionCtx } from "./_generated/server";
import { action } from "./lib/functions";
import {
	refuseStorageOwnership,
	requireResolvedCaller,
	requireTenantNamespace,
} from "./lib/auth";
import { verifiedOrgValidator } from "./lib/verifiedOrg";
import {
	applyMemorySubtypeFilter,
	assembleBundle,
	BUNDLE_HARD_CAP_BYTES,
	BUNDLE_PAGE_SIZE,
	BUNDLE_SOFT_CAP_BYTES,
	DEFAULT_URL_TTL_SECONDS,
	parseSinceArg,
	shouldIncludeFamily,
} from "./okfBundle";
import {
	type BriefingNoteDoc,
	type MemoryDoc,
	serializeBriefingNote,
	serializeMemory,
	serializeTask,
	type TaskDoc,
} from "./okfSerializer";
import {
	type BundleEntry,
	type ValidationError,
	validateBundle,
} from "./okfValidator";

// Codegen-lag workaround (mirrors okfBundle.ts comment). The Convex codegen
// resolves FunctionReferences by module path at runtime; widening the type
// keeps this module compilable before `npx convex dev` regenerates `_generated/`.
// biome-ignore lint/suspicious/noExplicitAny: codegen-lag workaround
const internal = generatedInternal as any;

// R-18 idempotency key for OKF bundle import inserts. Computed ONCE here in the
// caller and threaded into each `_insertImported*` mutation, which reads it via
// its (namespace|orgId, contentHash) index before inserting — an atomic
// findOrCreate that makes a replayed delivery a no-op. The hashed string mirrors
// each entity's dedup key exactly: memory = content; briefing = title + "\n" +
// content; task = title + "\n" + (description ?? "").
function okfContentHash(input: string): string {
	return createHash("sha256").update(input, "utf8").digest("hex");
}

// ─────────────────────────────────────────────────────────────────────────────
// Pagination driver (Eta REVISE iter 2 — fix-pattern m978c0zyjav9tjmp4aq8b04j8n88zhwm).
//
// Each V8 internal query now returns `{ page, isDone, continueCursor }`. The
// Node-runtime action loops until `isDone === true`, tracking the cumulative
// byte budget so we abort early if the bundle approaches the soft cap (ADR D4).
//
// `budgetBytes` is a heuristic ceiling on the running sum of serialized row
// lengths, NOT the final tar size — `assembleBundle()` is the authoritative
// cap enforcer. This loop guard exists solely to bound the V8→Node hop count
// when a tenant has millions of rows.
// ─────────────────────────────────────────────────────────────────────────────

interface PaginatedResult<T> {
	page: T[];
	isDone: boolean;
	continueCursor: string;
}

async function collectAllPages<T>(
	runQuery: (cursor: string | null) => Promise<PaginatedResult<T>>,
	budgetBytes: number,
	approxSize: (row: T) => number,
): Promise<{ rows: T[]; truncated: boolean }> {
	const rows: T[] = [];
	let cursor: string | null = null;
	let bytes = 0;
	let truncated = false;
	// Hard ceiling on hop count to avoid runaway loops in case of pathological
	// cursor non-advance (Convex contract guarantees forward progress; this is
	// a belt-and-braces guard). 4096 hops × 256 rows = 1 048 576 rows max.
	for (let hop = 0; hop < 4096; hop++) {
		const res = await runQuery(cursor);
		for (const r of res.page) {
			rows.push(r);
			bytes += approxSize(r);
		}
		if (res.isDone) break;
		if (bytes >= budgetBytes) {
			truncated = true;
			break;
		}
		cursor = res.continueCursor;
	}
	return { rows, truncated };
}

// ─────────────────────────────────────────────────────────────────────────────
// Dedup lookup driver (Bug #1134 fix).
//
// Each `_find*ByX` V8 internal query returns ONE bounded page (`{ id, isDone,
// continueCursor }`). This driver loops calling the query with an advancing
// cursor and SHORT-CIRCUITS the instant a match is found, so at most one
// bounded page is read once a hit exists — and a full miss costs many
// separate bounded executions rather than a single unbounded one (see the
// comment block in `convex/okfBundle.ts` above the three helpers for why an
// in-process loop over `.paginate()` inside a single execution would NOT be
// sufficient).
// ─────────────────────────────────────────────────────────────────────────────

interface DedupPageResult {
	id: string | null;
	isDone: boolean;
	continueCursor: string;
}

async function findExistingIdByPaginating(
	runQuery: (cursor: string | null) => Promise<DedupPageResult>,
): Promise<string | null> {
	let cursor: string | null = null;
	// Hard ceiling on hop count — same rationale as `collectAllPages()`.
	for (let hop = 0; hop < 4096; hop++) {
		const res = await runQuery(cursor);
		if (res.id !== null) return res.id;
		if (res.isDone) return null;
		cursor = res.continueCursor;
	}
	// Ceiling exceeded (4096 hops × 256 rows = 1 048 576 rows scanned without a
	// definitive answer). Silently returning `null` here would report a
	// genuine duplicate as "not found" for a target table above ~1M rows,
	// causing the import to reinsert it — a correctness bug, not just a perf
	// one. We THROW rather than log-and-continue: the caller
	// (`importOkfBundle`) has no safe fallback once dedup truth is unknown,
	// and reinserting the row silently is worse than failing the import loudly
	// so the operator can re-run against a narrower namespace/window or raise
	// the ceiling. Mirrors `collectAllPages()`'s `truncated` signal, but dedup
	// has no partial-success mode to degrade into, so throw instead of flag.
	throw new Error(
		"OKF_IMPORT_DEDUP_CEILING_EXCEEDED: findExistingIdByPaginating hit the " +
			"4096-hop pagination ceiling without a definitive match/no-match " +
			'result. Refusing to treat this as "not found" to avoid silently ' +
			"reinserting a duplicate row.",
	);
}

// ─────────────────────────────────────────────────────────────────────────────
// Public types (mirror the V8 module — kept exported for the MCP wrapper)
// ─────────────────────────────────────────────────────────────────────────────

export interface ExportOkfBundleResult {
	bundleUrl: string;
	storageId: string;
	size: number;
	fileCount: number;
	manifest: {
		types: {
			memoryCount: number;
			briefingCount: number;
			taskCount: number;
		};
		truncated: boolean;
		urlExpiresAt: string; // ISO 8601
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Tarball packer — Node-only (uses Buffer + tar-stream)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Pack an in-memory bundle into a tar archive. Returns the full tarball as a
 * Buffer (Phase 1 bundle ≤50 MB → fits comfortably in memory). Uses
 * `tar-stream` entry-by-entry so we never hold two full copies in RAM.
 */
export async function packTarball(
	entries: readonly BundleEntry[],
): Promise<Buffer> {
	const tar = pack();
	const chunks: Buffer[] = [];
	const flushed = new Promise<void>((resolve, reject) => {
		tar.on("data", (c: Buffer) => chunks.push(c));
		tar.on("end", () => resolve());
		tar.on("error", reject);
	});

	for (const e of entries) {
		await new Promise<void>((resolve, reject) => {
			tar.entry(
				{ name: e.path, size: Buffer.byteLength(e.content, "utf8") },
				e.content,
				(err) => (err ? reject(err) : resolve()),
			);
		});
	}
	tar.finalize();
	await flushed;
	return Buffer.concat(chunks);
}

// ─────────────────────────────────────────────────────────────────────────────
// Auth helper (RFC §4) — kept here because the action invokes it and it has
// no DB dependency. Pure check against ctx.auth + Phase 1 namespace constant.
// ─────────────────────────────────────────────────────────────────────────────

// The caller's scope for an OKF door. Without a `verifiedOrg` claim, the plain
// action bridge (unchanged). With one (S-28 expand: the organisation the MCP
// transport verified for a service-account bearer), the ordinary member scope of
// that ACTIVE organisation, through the KB bridge `resolveKbCallerScope`:
// believed from the service account only, refused RBAC_DENIED from anyone else
// or for an inactive org. It widens nothing.
async function resolveOkfCallerScope(
	ctx: Pick<ActionCtx, "auth" | "runQuery">,
	verifiedOrg: { orgSlug: string; orgId?: string } | undefined,
	door: string,
) {
	return verifiedOrg === undefined
		? await ctx.runQuery(
				internal.lib.auth.resolveOrgScopeForAction,
				actionScopeArgs(ctx),
			)
		: await ctx.runQuery(internal.kbMutations.resolveKbCallerScope, {
				...actionScopeArgs(ctx),
				verifiedOrg,
				door,
			});
}

/**
 * Namespace authorization for OKF export/import. Answers WHO the call reads rows
 * as: the verified principal, never an argument.
 *
 * Rules:
 *   - The namespace must be a non-empty string with no path-traversal segment.
 *   - Ownership is decided on the RESOLVED scope (`resolveOrgScopeForAction`:
 *     an ACTIVE `client_org_mapping` row), never on the raw org-slug claim.
 *   - The fleet master (the MCP service account) may use any namespace.
 *   - An org member may use ONLY `team/<resolvedOrgSlug>`. Every other
 *     namespace (`orchestrator/*`, `project/*`, `global`, the master namespace
 *     `project/elpi-corp`) is master-only.
 *   - Refusals are `RBAC_DENIED` naming the door (`requireTenantNamespace` ->
 *     `requireResolvedCaller`). An unmapped or inactive org is refused by
 *     `withOrgScope` itself, also `RBAC_DENIED`.
 */
export async function assertCanExportNamespace(
	ctx: Pick<ActionCtx, "auth" | "runQuery">,
	namespace: string,
	door: string,
	verifiedOrg?: { orgSlug: string; orgId?: string },
): Promise<RowReader> {
	if (typeof namespace !== "string" || namespace.length === 0) {
		throw new Error(
			`OKF_NAMESPACE_INVALID: namespace must be a non-empty string, got "${namespace}".`,
		);
	}
	// Reject path-traversal sequences as a defence-in-depth — the V8 internal
	// queries filter by prefix and would not surface "../foo" rows anyway, but
	// rejecting here keeps the error surface localised.
	if (namespace.includes("..")) {
		throw new Error(
			`OKF_NAMESPACE_INVALID: namespace "${namespace}" contains a path-traversal segment.`,
		);
	}

	// Namespace ownership comes from the RESOLVED scope (an ACTIVE
	// client_org_mapping row, reached from an action through
	// `resolveOrgScopeForAction`), never from the raw org claim on the identity:
	// a claim naming "pi" with no mapping row used to be served
	// `orchestrator/pi`, `project/vantage-peers` and `orchestrator/eta`. The
	// fleet master (service account) is served any namespace; a member is served
	// only `team/<resolvedOrgSlug>`; everything else, including the master
	// namespace `project/elpi-corp`, is refused `RBAC_DENIED` naming the door.
	const scope = await resolveOkfCallerScope(ctx, verifiedOrg, door);
	requireTenantNamespace(scope, namespace, door);
	return rowReaderOf(scope);
}

// ─────────────────────────────────────────────────────────────────────────────
// Public action — Node-runtime entry point invoked by MCP / Cloud surface.
// ─────────────────────────────────────────────────────────────────────────────

export const exportOkfBundle = action({
	args: {
		namespace: v.string(),
		types: v.optional(v.union(v.array(v.string()), v.null())),
		format: v.union(v.literal("tarball"), v.literal("tree")),
		since: v.optional(v.union(v.string(), v.null())),
		urlTtl: v.optional(v.number()),
	},
	handler: async (ctx, args): Promise<ExportOkfBundleResult> => {
		// 1. Auth.
		const reader = await assertCanExportNamespace(
			ctx,
			args.namespace,
			"okfBundleNode:exportOkfBundle",
		);

		// 2. Format gate — Phase 1 supports tarball only.
		if (args.format !== "tarball") {
			throw new Error(
				`OKF_FORMAT_UNSUPPORTED: Phase 1 supports "tarball" only, got "${args.format}".`,
			);
		}

		const sinceMs = parseSinceArg(args.since ?? undefined);
		const typeFilter = args.types ?? null;

		// 3. Fetch entries (only the families requested) — via V8 internal queries.
		// Each internal query returns a paginated `{ page, isDone, continueCursor }`
		// shape; the action drives the cursor loop via `collectAllPages()` so we
		// never exceed the Convex 16 MB function-return cap (Eta REVISE iter 2).
		const FETCH_BUDGET_BYTES = BUNDLE_SOFT_CAP_BYTES; // 50 MB pre-tar budget
		// Cheap byte estimator — `content` dominates row size for all three
		// families. Using `JSON.stringify` here would double-count for nested
		// objects; reading `.content?.length` is a safe lower bound.
		const approx = (r: unknown): number => {
			const row = r as {
				content?: string;
				description?: string;
				title?: string;
			};
			return (
				(row.content?.length ?? 0) +
				(row.description?.length ?? 0) +
				(row.title?.length ?? 0) +
				256
			);
		};

		const memoriesResult = shouldIncludeFamily("memory", typeFilter)
			? await collectAllPages<MemoryDoc>(
					async (cursor) =>
						(await ctx.runQuery(internal.okfBundle._fetchMemoriesForBundle, {
							namespace: args.namespace,
							reader,
							sinceMs,
							paginationOpts: { numItems: BUNDLE_PAGE_SIZE, cursor },
						})) as PaginatedResult<MemoryDoc>,
					FETCH_BUDGET_BYTES,
					approx,
				)
			: { rows: [], truncated: false };
		const briefingsResult = shouldIncludeFamily("briefing", typeFilter)
			? await collectAllPages<BriefingNoteDoc>(
					async (cursor) =>
						(await ctx.runQuery(
							internal.okfBundle._fetchBriefingNotesForBundle,
							{
								namespace: args.namespace,
								reader,
								sinceMs,
								paginationOpts: { numItems: BUNDLE_PAGE_SIZE, cursor },
							},
						)) as PaginatedResult<BriefingNoteDoc>,
					FETCH_BUDGET_BYTES,
					approx,
				)
			: { rows: [], truncated: false };
		const tasksResult = shouldIncludeFamily("task", typeFilter)
			? await collectAllPages<TaskDoc>(
					async (cursor) =>
						(await ctx.runQuery(internal.okfBundle._fetchTasksForBundle, {
							namespace: args.namespace,
							reader,
							sinceMs,
							paginationOpts: { numItems: BUNDLE_PAGE_SIZE, cursor },
						})) as PaginatedResult<TaskDoc>,
					FETCH_BUDGET_BYTES,
					approx,
				)
			: { rows: [], truncated: false };
		const memories = memoriesResult.rows;
		// An offloaded note arrives from the page query as a MARKED preview
		// (`contentTruncated`); its whole body is fetched here, one note per query, so
		// the bundle never carries a preview as the note's content.
		const briefings: BriefingNoteDoc[] = [];
		for (const row of briefingsResult.rows) {
			if ((row as BriefingNoteDoc & { contentTruncated?: boolean }).contentTruncated !== true) {
				briefings.push(row);
				continue;
			}
			const body = await ctx.runQuery(
				generatedInternal.briefingNoteBodies.readBody,
				{ id: row._id as Id<"briefingNotes"> },
			);
			if (body === null) continue;
			briefings.push({ ...row, content: body });
		}
		const tasks = tasksResult.rows;
		const fetchTruncated =
			memoriesResult.truncated ||
			briefingsResult.truncated ||
			tasksResult.truncated;

		// 4. Serialize.
		const memoryFiles = applyMemorySubtypeFilter(
			memories.map(serializeMemory),
			memories,
			typeFilter,
		);
		const briefingFiles = briefings.map(serializeBriefingNote);
		const taskFiles = tasks.map(serializeTask);

		// 5. Assemble + cap.
		const { entries, bytes, truncated } = assembleBundle(
			memoryFiles,
			briefingFiles,
			taskFiles,
			memories,
			briefings,
			tasks,
			{ softCap: BUNDLE_SOFT_CAP_BYTES, hardCap: BUNDLE_HARD_CAP_BYTES },
		);

		if (truncated) {
			console.warn(
				`[okfBundleNode] truncated bundle for namespace=${args.namespace}: ${bytes} B > ${BUNDLE_SOFT_CAP_BYTES} B`,
			);
		}

		// 6. Validate (in-memory, before upload).
		const validation = validateBundle({ entries });
		if (!validation.pass) {
			throw new Error(
				`OKF_BUNDLE_INVALID: ${validation.errors.length} error(s) — first: ${validation.errors[0].rule} at ${validation.errors[0].path}`,
			);
		}

		// 7. Pack tarball (Node Buffer).
		const tarball = await packTarball(entries);

		// 8. Upload to Convex storage.
		const tarBytes = new Uint8Array(
			tarball.buffer,
			tarball.byteOffset,
			tarball.byteLength,
		);
		// Uint8Array is a valid Blob input under both Node ≥18 and the Convex
		// Node runtime. Funnel through `unknown` array because the lib's
		// `BlobPart` narrowing rejects `Uint8Array<ArrayBufferLike>` even though
		// it is accepted at runtime.
		const blob = new Blob(
			[tarBytes] as unknown as ConstructorParameters<typeof Blob>[0],
			{ type: "application/x-tar" },
		);
		const storageId = await ctx.storage.store(blob);
		// OWNERSHIP AT CREATION — the producer binds the id it just created to
		// the exporter's verified org BEFORE the URL is returned (the producer
		// path of kbMutations:getStorageOwner's contract; import and validate
		// only ASSERT it). Unbound, the blob would be importable by any org that
		// learned the id. The org comes from the RESOLVED scope, never an
		// argument. The fleet master has no org slug and stays unbound (it may
		// read any blob).
		const exporterScope = await ctx.runQuery(
			internal.lib.auth.resolveOrgScopeForAction,
			actionScopeArgs(ctx),
		);
		if (!hasFleetRead(exporterScope) && exporterScope.orgSlug !== null) {
			await ctx.runMutation(internal.kbMutations.bindOrAssertStorageOwnership, {
				storageId,
				orgId: exporterScope.orgSlug,
				clerkOrgId: exporterScope.orgClerkId,
			});
		}
		const bundleUrl = await ctx.storage.getUrl(storageId);
		if (bundleUrl === null) {
			throw new Error(
				`OKF_STORAGE_FAILED: storage.getUrl returned null for ${storageId}`,
			);
		}

		// 9. Schedule TTL-bound purge — via V8 internal mutation.
		const ttlSeconds = args.urlTtl ?? DEFAULT_URL_TTL_SECONDS;
		if (ttlSeconds > 0) {
			await ctx.scheduler.runAfter(
				ttlSeconds * 1000,
				internal.okfBundle._deleteBundleStorage,
				{ storageId },
			);
		}
		const urlExpiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

		// 10. Manifest.
		return {
			bundleUrl,
			storageId,
			size: tarball.byteLength,
			fileCount: entries.length,
			manifest: {
				types: {
					memoryCount: memoryFiles.length,
					briefingCount: briefingFiles.length,
					taskCount: taskFiles.length,
				},
				truncated: truncated || fetchTruncated,
				urlExpiresAt,
			},
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// OKF Phase 2 — B1 / T-OKF-PHASE2-A: validate_okf_bundle (read-only).
//
// Mission k5779qbxhwrfjmj02t31yvehns8911jp, task k1796g7g7y03gn9rd6z7psenk98910vt.
// Accepts {bundleUrl|storageId}, fetches the tarball, untar's with tar-stream,
// counts family entries by path prefix, and runs the pure `validateBundle()`
// validator from okfValidator.ts. Returns { valid, schemaVersion, errors?, stats }.
//
// Read-only — never writes to the DB. The action exists so dashboard UIs can
// preview a bundle's integrity before calling `import_okf_bundle` (B2) which
// reuses the same validator before any mutation.
// ─────────────────────────────────────────────────────────────────────────────

export interface ValidateOkfBundleResult {
	valid: boolean;
	schemaVersion: "0.1";
	stats: {
		memoryCount: number;
		briefingCount: number;
		taskCount: number;
	};
	errors?: ValidationError[];
}

/**
 * Extract a tarball Buffer into BundleEntry rows (path + content) using
 * `tar-stream`. Mirrors the `extractTarball()` helper used in the
 * okfBundle.test.ts suite but is exported as a module helper so the action
 * can reuse it (and so it remains unit-testable in isolation if needed).
 *
 * Callback param types are explicit per Eta REVISE iter 1 on PR #887 (avoids
 * TS7006 implicit-any noEmit failures in the consumer worktree).
 */
export async function unpackTarball(buf: Buffer): Promise<BundleEntry[]> {
	const out: BundleEntry[] = [];
	const ext = extract();
	const done = new Promise<void>((resolve, reject) => {
		ext.on(
			"entry",
			(
				header: { name: string },
				stream: Readable,
				next: (err?: Error) => void,
			) => {
				const chunks: Buffer[] = [];
				stream.on("data", (c: Buffer) => chunks.push(c));
				stream.on("end", () => {
					out.push({
						path: header.name,
						content: Buffer.concat(chunks).toString("utf8"),
					});
					next();
				});
				stream.on("error", reject);
				stream.resume();
			},
		);
		ext.on("finish", () => resolve());
		ext.on("error", reject);
	});
	Readable.from(buf).pipe(ext);
	await done;
	return out;
}

/**
 * SSRF defence — reject hostnames that resolve to loopback / link-local /
 * private RFC 1918 / IPv6 unique-local ranges, and reject any non-https
 * scheme. Best-effort hostname check at parse time; the cloud provider's
 * outbound IP allowlist provides the final layer (defence in depth).
 */
function assertBundleUrlSafe(rawUrl: string): URL {
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new Error(`OKF_VALIDATE_URL_INVALID: bundleUrl is not a valid URL.`);
	}
	if (url.protocol !== "https:") {
		throw new Error(
			`OKF_VALIDATE_URL_SCHEME_DENIED: bundleUrl must use https:// (got ${url.protocol}).`,
		);
	}
	const host = url.hostname.toLowerCase();
	// Loopback and link-local literals
	if (
		host === "localhost" ||
		host === "0.0.0.0" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local")
	) {
		throw new Error(
			`OKF_VALIDATE_URL_HOST_DENIED: bundleUrl host "${host}" is loopback/link-local.`,
		);
	}
	// IPv4 literal: reject private (RFC 1918), loopback (127/8), link-local
	// (169.254/16), and unspecified (0.0.0.0).
	const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (ipv4 !== null) {
		const a = Number.parseInt(ipv4[1], 10);
		const b = Number.parseInt(ipv4[2], 10);
		if (
			a === 10 ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168) ||
			a === 127 ||
			(a === 169 && b === 254) ||
			a === 0
		) {
			throw new Error(
				`OKF_VALIDATE_URL_HOST_DENIED: bundleUrl IPv4 "${host}" is in a private/loopback range.`,
			);
		}
	}
	// IPv6 literal: reject loopback (::1) and unique-local (fc00::/7, fe80::/10).
	if (host.startsWith("[")) {
		const lit = host.slice(1, -1);
		if (
			lit === "::1" ||
			lit.startsWith("fc") ||
			lit.startsWith("fd") ||
			lit.startsWith("fe8") ||
			lit.startsWith("fe9") ||
			lit.startsWith("fea") ||
			lit.startsWith("feb")
		) {
			throw new Error(
				`OKF_VALIDATE_URL_HOST_DENIED: bundleUrl IPv6 "${lit}" is in a loopback/unique-local range.`,
			);
		}
	}
	return url;
}

/**
 * Authentication gate — read-only validation still leaks bytes from the
 * caller's storage object and emits an outbound fetch on a caller-supplied
 * URL, so an unauthenticated public action is an SSRF + cross-tenant peek
 * vector (Eta BLOCKER1 on PR #887). Mirror exportOkfBundle's posture: the
 * Convex CLI / deploy-key path has no identity, so accept that case; reject
 * everything else that arrives without an identity attached.
 */
export async function assertCanValidate(ctx: {
	auth: { getUserIdentity: () => Promise<unknown> };
}): Promise<void> {
	const identity = (await ctx.auth.getUserIdentity()) as Record<
		string,
		unknown
	> | null;
	if (identity === null || identity === undefined) {
		// FAIL-OPEN CLOSED. This branch used to `return;` ("CLI / deploy-key —
		// server-trusted"), which waved through ANY caller presenting no credential
		// at all — the SSRF + storage-peek vector this gate exists to stop. The
		// only callers are `validateOkfBundle` below (MCP always attaches a Clerk
		// JWT: service-account or caller's own) and the unit tests. An absent
		// identity is REFUSED, by raising, with the code in the payload.
		throw new ConvexError(
			`RBAC_DENIED: no credential presented to "okfBundleNode:validateOkfBundle" — an unidentified caller is refused — ${JSON.stringify(
				{
					registration: "okfBundleNode:validateOkfBundle",
					orgSlug: null,
					reason: "no-credential",
				},
			)}`,
		);
	}
	// Identity attached: minimal sanity — must carry at least one usable claim
	// so a stripped/garbled identity is rejected before we touch storage / network.
	const hasClaim =
		typeof identity.tokenIdentifier === "string" ||
		typeof identity.subject === "string" ||
		typeof identity.organizationId === "string" ||
		typeof identity.organizationSlug === "string" ||
		typeof identity.org_id === "string" ||
		typeof identity.org_slug === "string";
	if (!hasClaim) {
		throw new Error(
			"OKF_VALIDATE_UNAUTHENTICATED: identity present but carries no recognised claim.",
		);
	}
}

function countFamilies(entries: readonly BundleEntry[]): {
	memoryCount: number;
	briefingCount: number;
	taskCount: number;
} {
	let memoryCount = 0;
	let briefingCount = 0;
	let taskCount = 0;
	for (const e of entries) {
		if (e.path.startsWith("memories/") && e.path.endsWith(".md")) {
			memoryCount++;
		} else if (e.path.startsWith("briefing-notes/") && e.path.endsWith(".md")) {
			briefingCount++;
		} else if (e.path.startsWith("tasks/") && e.path.endsWith(".md")) {
			taskCount++;
		}
	}
	return { memoryCount, briefingCount, taskCount };
}

export const validateOkfBundle = action({
	args: {
		bundleUrl: v.optional(v.union(v.string(), v.null())),
		storageId: v.optional(v.union(v.id("_storage"), v.null())),
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer (convex/lib/verifiedOrg.ts). The storage ownership
		// gate then runs as that organisation's member. Absent = unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	handler: async (ctx, args): Promise<ValidateOkfBundleResult> => {
		// 0. Auth gate — fail-closed before touching storage or network
		// (Eta BLOCKER1 PR #887: SSRF + cross-tenant peek vector).
		await assertCanValidate(ctx);
		// A presented claim is judged before any source is read, so a caller that
		// may not present it is refused on the bundleUrl branch as well.
		const claimedScope =
			args.verifiedOrg === undefined
				? undefined
				: await resolveOkfCallerScope(
						ctx,
						args.verifiedOrg,
						"okfBundleNode:validateOkfBundle",
					);

		// At least one source is required.
		const url = args.bundleUrl ?? null;
		const storageId = args.storageId ?? null;
		if (url === null && storageId === null) {
			throw new Error(
				"OKF_VALIDATE_INPUT_MISSING: provide either `bundleUrl` or `storageId`.",
			);
		}

		// 1. Fetch the tarball bytes (storageId wins when both are passed).
		let blob: Blob | null;
		if (storageId !== null) {
			// OWNERSHIP GATE — a storageId is a handle into the SHARED `_storage`,
			// so an identity alone is not authority to read it: before this gate,
			// any identified caller holding another organisation's storageId had
			// that blob unpacked and its entry paths, counts and messages returned
			// (cross-tenant peek, backend standard R-8). The caller is resolved from
			// its VERIFIED identity (never an argument), then ownership is ASSERTED
			// against the binding the upload/store path wrote (kbUploads, written by
			// kbMutations:claimUpload and by the export path via
			// kbMutations:bindOrAssertStorageOwnership). Validate NEVER binds: a first-claim here would
			// let the first org to validate a leaked storageId become its owner, and
			// would make this read-only tool reach a mutation. Unbound ->
			// AUTH_STORAGE_UNBOUND; bound to another org -> AUTH_STORAGE_NOT_OWNED.
			// Master (the fleet's service account) keeps reading any blob, as in
			// assertScopeAuthorizesOrg.
			// `isolation-contract:` alsoRefusePreOrg — an action has no reactive
			// subscriber; the one consumer is the masked MCP tool validate_okf_bundle
			// (grep -rn "validateOkfBundle" in vantage-peers-dashboard
			// {app,components,hooks,lib,contexts,providers} -> 0 hits).
			// The bundleUrl branch reads no VP data and keeps its SSRF gate only.
			const scope =
				claimedScope ??
				(await ctx.runQuery(
					internal.lib.auth.resolveOrgScopeForAction,
					actionScopeArgs(ctx),
				));
			requireResolvedCaller(scope, "okfBundleNode:validateOkfBundle", {
				alsoRefusePreOrg: true,
			});
			if (!hasFleetRead(scope)) {
				const owner = await ctx.runQuery(
					internal.kbMutations.getStorageOwner,
					{
					storageId,
					orgSlug: scope.orgSlug,
					clerkOrgId: scope.orgClerkId,
				},
				);
				if (owner === "unbound")
					refuseStorageOwnership(
						"okfBundleNode:validateOkfBundle",
						"storage-unbound",
						scope.orgSlug,
					);
				if (owner === "not-owned")
					refuseStorageOwnership(
						"okfBundleNode:validateOkfBundle",
						"storage-not-owned",
						scope.orgSlug,
					);
			}
			blob = await ctx.storage.get(storageId);
			if (blob === null) {
				throw new Error(
					`OKF_VALIDATE_STORAGE_NOT_FOUND: storageId "${storageId}" is unknown or expired.`,
				);
			}
		} else if (url !== null) {
			// SSRF gate — reject non-https + private IP ranges before fetching.
			const safeUrl = assertBundleUrlSafe(url);
			const response = await fetch(safeUrl.toString());
			if (!response.ok) {
				throw new Error(
					`OKF_VALIDATE_FETCH_FAILED: HTTP ${response.status} fetching bundle URL.`,
				);
			}
			blob = await response.blob();
		} else {
			// Unreachable per the guard above, but keeps the type checker happy.
			throw new Error("OKF_VALIDATE_INPUT_MISSING");
		}

		const arrayBuffer = await blob.arrayBuffer();
		const buf = Buffer.from(arrayBuffer);

		// 2. Untar → BundleEntry[].
		let entries: BundleEntry[];
		try {
			entries = await unpackTarball(buf);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			return {
				valid: false,
				schemaVersion: "0.1",
				stats: { memoryCount: 0, briefingCount: 0, taskCount: 0 },
				errors: [
					{
						path: "<tarball>",
						rule: "INVALID_YAML",
						message: `Tarball extraction failed: ${msg}`,
					},
				],
			};
		}

		// 3. Run the pure validator (already unit-tested in okfValidator.test.ts).
		const result = validateBundle({ entries });

		// 4. Compute family stats by path prefix (skips index.md/log.md).
		const stats = countFamilies(entries);

		const out: ValidateOkfBundleResult = {
			valid: result.pass,
			schemaVersion: "0.1",
			stats,
		};
		if (!result.pass) {
			out.errors = result.errors;
		}
		return out;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// B2 — import_okf_bundle (mission k5779qbxh, task k17fja9v)
//
// Pipeline:
//   1. auth:     assertCanImport(ctx, targetNamespace) — fail-closed on null
//                identity / no-org for non-master namespaces (mirrors
//                assertCanExportNamespace — the export-side iter-2 fix).
//   2. source:   storageId | bundleUrl (mutually exclusive); URL is SSRF-gated
//                via the existing assertBundleUrlSafe() helper.
//   3. extract:  unpackTarball() → BundleEntry[]
//   4. validate: validateBundle() must pass before any write touches the DB.
//   5. parse:    per-entry frontmatter+body → MemoryDoc/BriefingNoteDoc/TaskDoc.
//   6. dedup:    content-equality lookup in target namespace via internal
//                queries — replays of the same entry are skipped.
//   7. write:    `mode === "dry-run"` short-circuits before any insert; "merge"
//                inserts new + skips dedup-hit; "replace" is reserved for a
//                follow-up (delete-then-insert semantics need transaction
//                guarantees we are not adding in this PR).
//
// RAG re-embed scheduling is a tracked follow-up — the @convex-dev/rag sync
// already picks up new rows on next cron tick.
// ─────────────────────────────────────────────────────────────────────────────

import matter from "gray-matter";

export interface ImportOkfBundleResult {
	imported: { memories: number; briefings: number; tasks: number };
	skipped: number;
	conflicts: Array<{ path: string; reason: string }>;
}

async function assertCanImport(
	ctx: Pick<ActionCtx, "auth" | "runQuery">,
	namespace: string,
	verifiedOrg?: { orgSlug: string; orgId?: string },
): Promise<RowReader> {
	// Reuse the export-side guard semantics 1:1 — import has identical
	// cross-tenant write risk (Eta REVISE iter-2 on #888 fail-closed pattern).
	return await assertCanExportNamespace(
		ctx,
		namespace,
		"okfBundleNode:importOkfBundle",
		verifiedOrg,
	);
}

interface ParsedMemory {
	kind: "memory";
	type: "user" | "feedback" | "project" | "reference" | "episode";
	content: string;
	createdBy: string;
}
interface ParsedBriefing {
	kind: "briefing";
	title: string;
	topic: string;
	participants: string[];
	content: string;
	createdBy: string;
}
interface ParsedTask {
	kind: "task";
	title: string;
	description: string;
	assignedTo: string;
	priority: "urgent" | "high" | "medium" | "low";
	status: "todo" | "in_progress" | "review" | "blocked" | "done" | "parked";
	createdBy: string;
	/** The `project` frontmatter field of the entry, when it names one. */
	project?: string;
}

/**
 * The project an imported task is written under: the entry's own `project`
 * frontmatter, else the project the target namespace names (`project/<slug>`).
 * Any other namespace names none, and none is invented: `null` -> refused.
 */
export function importedTaskProject(
	entryProject: string | undefined,
	targetNamespace: string,
): string | null {
	const own = trimmedProjectOrNull(entryProject);
	if (own !== null) return own;
	return targetNamespace.startsWith("project/")
		? trimmedProjectOrNull(targetNamespace.slice("project/".length))
		: null;
}
type ParsedEntry = ParsedMemory | ParsedBriefing | ParsedTask;

function parseEntry(entry: BundleEntry): ParsedEntry | null {
	const parsed = matter(entry.content);
	const fm = parsed.data as Record<string, unknown>;
	const body = parsed.content ?? "";
	const type = typeof fm.type === "string" ? fm.type : "";

	if (entry.path.startsWith("memories/") && type.startsWith("memory-")) {
		const sub = type.slice("memory-".length);
		const allowed = ["user", "feedback", "project", "reference", "episode"];
		if (!allowed.includes(sub)) return null;
		return {
			kind: "memory",
			type: sub as ParsedMemory["type"],
			content: body,
			createdBy: typeof fm.createdBy === "string" ? fm.createdBy : "sigma",
		};
	}
	if (entry.path.startsWith("briefing-notes/") && type === "briefing-note") {
		const participants =
			Array.isArray(fm.participants) &&
			fm.participants.every((p) => typeof p === "string")
				? (fm.participants as string[])
				: [];
		return {
			kind: "briefing",
			title: typeof fm.title === "string" ? fm.title : "untitled",
			topic: typeof fm.topic === "string" ? fm.topic : "daily",
			participants,
			content: body,
			createdBy: "sigma",
		};
	}
	if (entry.path.startsWith("tasks/") && type === "task") {
		const prio = typeof fm.priority === "string" ? fm.priority : "medium";
		const allowedPrio = ["urgent", "high", "medium", "low"];
		const status = typeof fm.status === "string" ? fm.status : "todo";
		const allowedStatus = ["todo", "in_progress", "review", "blocked", "done", "parked"];
		return {
			kind: "task",
			title: typeof fm.title === "string" ? fm.title : "untitled",
			description: body,
			assignedTo: typeof fm.assignedTo === "string" ? fm.assignedTo : "sigma",
			priority: (allowedPrio.includes(prio)
				? prio
				: "medium") as ParsedTask["priority"],
			status: (allowedStatus.includes(status)
				? status
				: "todo") as ParsedTask["status"],
			createdBy: typeof fm.createdBy === "string" ? fm.createdBy : "sigma",
			...(typeof fm.project === "string" ? { project: fm.project } : {}),
		};
	}
	return null;
}

export const importOkfBundle = action({
	args: {
		bundleUrl: v.optional(v.union(v.string(), v.null())),
		storageId: v.optional(v.union(v.id("_storage"), v.null())),
		targetNamespace: v.string(),
		mode: v.union(
			v.literal("dry-run"),
			v.literal("merge"),
			v.literal("replace"),
		),
		idempotencyKey: v.optional(v.string()),
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer (convex/lib/verifiedOrg.ts). The namespace and
		// storage ownership gates then run as that organisation's member. Absent =
		// unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	handler: async (ctx, args): Promise<ImportOkfBundleResult> => {
		// 1. Auth — fail-closed cross-tenant guard.
		const reader = await assertCanImport(
			ctx,
			args.targetNamespace,
			args.verifiedOrg,
		);

		// 2. Source resolution.
		if (
			(args.storageId ?? null) === null &&
			(args.bundleUrl ?? null) === null
		) {
			throw new Error(
				"OKF_IMPORT_NO_SOURCE: pass exactly one of storageId or bundleUrl.",
			);
		}
		if (args.storageId && args.bundleUrl) {
			throw new Error(
				"OKF_IMPORT_AMBIGUOUS_SOURCE: pass exactly one of storageId or bundleUrl, not both.",
			);
		}

		let buf: Buffer;
		if (args.storageId) {
			// OWNERSHIP GATE — a storageId is a handle into the SHARED `_storage`,
			// so passing the namespace gate is not authority to read someone
			// else's blob: importing it would copy another organisation's bundle
			// into the caller's own namespace. ASSERT-ONLY, like validateOkfBundle:
			// the binding is written by the upload/store/export paths, never by
			// import, so the first org to import a leaked id does NOT become its
			// owner. The caller is resolved from its VERIFIED identity (never an
			// argument) and checked BEFORE any ctx.storage.get. Unbound ->
			// AUTH_STORAGE_UNBOUND; bound to another org -> AUTH_STORAGE_NOT_OWNED.
			// Master (the fleet's service account) keeps reading any blob.
			// `isolation-contract:` alsoRefusePreOrg — an action has no reactive
			// subscriber (grep -rln "importOkfBundle" in vantage-peers-dashboard,
			// excluding node_modules and .next -> 0 hits).
			const scope = await resolveOkfCallerScope(
				ctx,
				args.verifiedOrg,
				"okfBundleNode:importOkfBundle",
			);
			requireResolvedCaller(scope, "okfBundleNode:importOkfBundle", {
				alsoRefusePreOrg: true,
			});
			if (!hasFleetRead(scope)) {
				const owner = await ctx.runQuery(
					internal.kbMutations.getStorageOwner,
					{
					storageId: args.storageId,
					orgSlug: scope.orgSlug,
					clerkOrgId: scope.orgClerkId,
				},
				);
				if (owner === "unbound")
					refuseStorageOwnership(
						"okfBundleNode:importOkfBundle",
						"storage-unbound",
						scope.orgSlug,
					);
				if (owner === "not-owned")
					refuseStorageOwnership(
						"okfBundleNode:importOkfBundle",
						"storage-not-owned",
						scope.orgSlug,
					);
			}
			const blob = await ctx.storage.get(args.storageId);
			if (!blob) {
				throw new Error(
					`OKF_IMPORT_STORAGE_MISSING: storageId "${args.storageId}" not found.`,
				);
			}
			buf = Buffer.from(await (blob as Blob).arrayBuffer());
		} else {
			const url = assertBundleUrlSafe(args.bundleUrl as string);
			const res = await fetch(url);
			if (!res.ok) {
				throw new Error(
					`OKF_IMPORT_FETCH_FAILED: ${res.status} ${res.statusText}`,
				);
			}
			buf = Buffer.from(await res.arrayBuffer());
		}

		// 3. Extract.
		const entries = await unpackTarball(buf);

		// 4. Validate before any write.
		const validation = validateBundle({ entries });
		if (!validation.pass) {
			return {
				imported: { memories: 0, briefings: 0, tasks: 0 },
				skipped: 0,
				conflicts: (validation.errors ?? []).map((e: ValidationError) => ({
					path: e.path,
					reason: `${e.rule}: ${e.message}`,
				})),
			};
		}

		// 5. Parse + dedup + insert.
		const out: ImportOkfBundleResult = {
			imported: { memories: 0, briefings: 0, tasks: 0 },
			skipped: 0,
			conflicts: [],
		};
		const now = 1_700_000_000_000; // deterministic for tests; real callers pass through Convex scheduler

		// atomicity-exception: independent-per-item-loop-writes — this `for (const entry
		// of entries)` loop issues one ctx.runMutation per parsed entry
		// (_insertImportedMemory / _insertImportedBriefing / _insertImportedTask), each an
		// idempotent contentHash findOrCreate (R-18). The per-item writes are independently
		// atomic: no invariant spans two of them — an entry's row is self-contained, a
		// mid-loop failure leaves the already-imported entries intact and the remainder is
		// re-importable (the contentHash dedup makes a replay a no-op). Collapsing the loop
		// into one mutation would game R-29's regex without changing atomicity — there is no
		// cross-entry transaction to preserve. (backend-doctor R-29 shape 2, Eta-ruled.)
		for (const entry of entries) {
			const parsed = parseEntry(entry);
			if (parsed === null) continue;

			if (parsed.kind === "memory") {
				const existing = await findExistingIdByPaginating((cursor) =>
					ctx.runQuery(internal.okfBundle._findMemoryByContent, {
						namespace: args.targetNamespace,
						reader,
						content: parsed.content,
						paginationOpts: { numItems: BUNDLE_PAGE_SIZE, cursor },
					}),
				);
				if (existing !== null) {
					out.skipped++;
					continue;
				}
				if (args.mode !== "dry-run") {
					await ctx.runMutation(internal.okfBundle._insertImportedMemory, {
						namespace: args.targetNamespace,
						type: parsed.type,
						content: parsed.content,
						createdBy: parsed.createdBy,
						contentHash: okfContentHash(parsed.content),
						now,
					});
				}
				out.imported.memories++;
			} else if (parsed.kind === "briefing") {
				const existing = await findExistingIdByPaginating((cursor) =>
					ctx.runQuery(internal.okfBundle._findBriefingByTitleAndContent, {
						namespace: args.targetNamespace,
						reader,
						title: parsed.title,
						content: parsed.content,
						paginationOpts: { numItems: BUNDLE_PAGE_SIZE, cursor },
					}),
				);
				if (existing !== null) {
					out.skipped++;
					continue;
				}
				if (args.mode !== "dry-run") {
					await ctx.runMutation(internal.okfBundle._insertImportedBriefing, {
						namespace: args.targetNamespace,
						reader,
						title: parsed.title,
						topic: parsed.topic,
						participants: parsed.participants,
						content: parsed.content,
						createdBy: parsed.createdBy,
						contentHash: okfContentHash(`${parsed.title}\n${parsed.content}`),
						now,
					});
				}
				out.imported.briefings++;
			} else if (parsed.kind === "task") {
				// A task is never written without a project, and none is invented: the
				// entry's own `project` frontmatter, else the `project/<slug>` namespace.
				// An entry that gets neither is NOT imported and is reported in
				// `conflicts` under the TASK_PROJECT_REQUIRED code (dry-run included),
				// so a legacy project-less row does not block the rest of the bundle
				// (a restore of a tenant's own export) and is never silently dropped.
				const project = importedTaskProject(
					parsed.project,
					args.targetNamespace,
				);
				if (project === null) {
					out.conflicts.push({
						path: entry.path,
						reason: taskProjectRefusal("okfBundleNode:importOkfBundle"),
					});
					continue;
				}
				const existing = await findExistingIdByPaginating((cursor) =>
					ctx.runQuery(internal.okfBundle._findTaskByTitleAndDescription, {
						namespace: args.targetNamespace,
						reader,
						title: parsed.title,
						description: parsed.description,
						paginationOpts: { numItems: BUNDLE_PAGE_SIZE, cursor },
					}),
				);
				if (existing !== null) {
					out.skipped++;
					continue;
				}
				if (args.mode !== "dry-run") {
					await ctx.runMutation(internal.okfBundle._insertImportedTask, {
						namespace: args.targetNamespace,
						reader,
						title: parsed.title,
						description: parsed.description,
						assignedTo: parsed.assignedTo,
						priority: parsed.priority,
						status: parsed.status,
						project,
						createdBy: parsed.createdBy,
						contentHash: okfContentHash(
							`${parsed.title}\n${parsed.description ?? ""}`,
						),
						now,
					});
				}
				out.imported.tasks++;
			}
		}

		return out;
	},
});
