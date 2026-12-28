/**
 * OKF v0.1 bundle exporter — V8-runtime split (Phase 1 — T3 REVISE).
 *
 * Runtime split (Eta REVISE verdict on PR #846):
 *   - This module hosts the V8-runtime primitives: internal queries (DB reads
 *     for memories / briefingNotes / tasks), the internal mutation for the
 *     TTL-bound storage purge, and all pure helpers (`assembleBundle`,
 *     `shouldIncludeFamily`, `applyMemorySubtypeFilter`, `parseSinceArg`,
 *     `stripFrontmatterFence`). NO `"use node"` directive — these primitives
 *     must run in the V8 runtime so `internalQuery` / `internalMutation`
 *     remain valid Convex registrations.
 *   - The public `exportOkfBundle` action + the `tar-stream` packer
 *     (`packTarball`) + the auth helper live in `convex/okfBundleNode.ts`
 *     under `"use node"`. They invoke the V8 primitives via
 *     `ctx.runQuery(internal.okfBundle.*)` / `ctx.runMutation(internal.okfBundle.*)`.
 *
 * IMPORTANT — no Node globals:
 *   `Buffer` is forbidden in this module (V8 runtime has no Buffer). UTF-8 byte
 *   length is computed via `TextEncoder` (Web standard, available in both V8
 *   and Node runtimes).
 *
 * Bundle layout (RFC §3.3):
 *   index.md
 *   log.md
 *   memories/<id>.md
 *   briefing-notes/<id>.md
 *   tasks/<id>.md
 *
 * Caps (ADR D4):
 *   - Soft cap  50 MB → manifest flag `truncated: true`, packing halts early.
 *   - Hard cap 100 MB → action throws `OKF_BUNDLE_REFUSED`.
 *
 * URL TTL (ADR D5):
 *   - Default 3600 s, configurable via `urlTtl` arg.
 *
 * Eta fix-pattern reference: m9781h39qvcyy4hsphthz7eg5s88yc1f
 * RFC parent: decisions/okf-bridge-phase-1-rfc-2026-06-18.md (commit 6613610).
 * ADR:        decisions/adr-okf-exporter-arch.md (commit 2cd357e).
 *
 * Orchestrator: Sigma — VantagePeers | 2026-06-19
 */

import { hasFleetRead, sameOrg } from "@vantageos/cloud-identity";
import { requireProject } from "./lib/taskProject";
import { v } from "convex/values";
import type {
	DatabaseReader,
	MutationCtx,
	QueryCtx,
} from "./_generated/server";
import { internalMutation, internalQuery } from "./_generated/server";
import { findOperatorOrg, operatorClerkOrgId } from "./lib/operatorOrg";
import {
	type BriefingNoteDoc,
	type MemoryDoc,
	type SerializedFile,
	serializeIndex,
	serializeLog,
	type TaskDoc,
} from "./okfSerializer";
import type { BundleEntry } from "./okfValidator";
import { creatorValidator, memoryTypeValidator } from "./schema";
import { taskActorIdFields } from "./lib/actorIds";
import { lookupOrgMapping } from "./lib/authOrgMapping";
import {
	namespaceOrgStamp,
	ORG_ID_COLUMNS,
	requireOrgStamp,
} from "./lib/orgClerkId";
import {
	memoryVisibleToScope,
	operatorReadsRowWithoutOrg,
	type RowReader,
	rowReaderValidator,
	stampOfNamespace,
	teamLabelOfNamespace,
} from "./lib/memoryTenant";
import { sha256Hex } from "./briefingNoteBodies";

// ─────────────────────────────────────────────────────────────────────────────
// Constants (ADR D4 + D5) — re-exported for the Node-runtime action.
// ─────────────────────────────────────────────────────────────────────────────

export const BUNDLE_SOFT_CAP_BYTES = 50 * 1024 * 1024; // 50 MB
export const BUNDLE_HARD_CAP_BYTES = 100 * 1024 * 1024; // 100 MB
export const DEFAULT_URL_TTL_SECONDS = 3600; // 1 hour
export const PHASE1_NAMESPACE = "project/elpi-corp";
// Pagination batch size for V8 internal queries (Eta REVISE iter 2 fix).
// Keeps each runQuery() return payload well under the Convex 16 MB
// function-return cap that triggered the original failure
// (`exportOkfBundle` 16 MB byte limit error on `.collect()` unfiltered reads).
export const BUNDLE_PAGE_SIZE = 256;
const TYPE_MEMORY_PREFIX = "memory-";
const TYPE_BRIEFING = "briefing-note";
const TYPE_TASK = "task";

// ─────────────────────────────────────────────────────────────────────────────
// Namespace → org-scope mapping (Eta REVISE iter 2 — cross-namespace leak fix)
//
// Phase 1 locks every export to `project/elpi-corp` (master / internal Alpha
// tenant). Per `convex/schema.ts` lines 252-254 + 304-306, briefingNotes and
// tasks use `orgId` for multi-tenant scoping where `null`/`undefined` ==
// master, and a Clerk org slug like `"acme-hr"` == client-scoped row.
//
// `memories` already has a first-class `namespace` column so it is filtered
// directly by the existing `by_namespace` index (no extra mapping needed).
//
// For briefingNotes/tasks we derive the expected orgId from the requested
// namespace:
//   - `project/elpi-corp`           → `undefined` (master)
//   - `project/<other>` (Phase 2)   → `<other>` (Clerk org slug)
//
// `matchesNamespaceScope` is applied as a belt-and-braces in-memory filter
// after the index-bounded pagination scan to guarantee zero cross-namespace
// leak even for legacy rows missing an orgId.
// ─────────────────────────────────────────────────────────────────────────────

export function expectedOrgIdForNamespace(
	namespace: string,
): string | undefined {
	if (namespace === PHASE1_NAMESPACE) return undefined;
	const tail = namespace.split("/").slice(1).join("/");
	return tail === "" ? undefined : tail;
}

// RULING 4 (task k174d95s5qqy8t2r5rdrz3pr3d8fqv82): the FLEET namespace owns
// BOTH the unstamped rows (undecidable ones stay unstamped) AND the rows stamped
// with the operator org by convex/migrations/backfill_org_stamp. The operator
// slug is DERIVED at run time from the active orgKind "operator" mapping row
// (convex/lib/operatorOrg.ts), never typed. `operatorSlug` is only ever
// consulted for PHASE1_NAMESPACE; a tenant namespace is unchanged.
export function matchesNamespaceScope(
	row: { orgId?: string | null | undefined },
	namespace: string,
	operatorSlug?: string,
): boolean {
	const expected = expectedOrgIdForNamespace(namespace);
	const actual = row.orgId ?? undefined;
	if (actual === expected) return true;
	return (
		namespace === PHASE1_NAMESPACE &&
		operatorSlug !== undefined &&
		actual === operatorSlug
	);
}

// The operator slug to ALSO read for the fleet namespace, or undefined when the
// namespace is not the fleet's or the operator org is not exactly one (fail
// closed: only the unstamped rows are read, nothing is widened).
async function fleetOperatorSlug(
	db: DatabaseReader,
	namespace: string,
): Promise<string | undefined> {
	if (namespace !== PHASE1_NAMESPACE) return undefined;
	const op = await findOperatorOrg(db);
	return op.kind === "one" ? op.slug : undefined;
}

type OrgPage<R> = {
	page: R[];
	isDone: boolean;
	continueCursor: string;
};
type PageOpts = { numItems: number; cursor: string | null };

// The organisation ID a namespace names, resolved HERE and nowhere else in this
// file: the fleet namespace names the operator organisation, any other one the
// ID its segment holds (`team/<label>`, and the `project/<slug>` form an import
// writes into), none when it holds none. A caller that is not the fleet reaches
// `team/<x>` only when its verified organisation is the one `<x>` names
// (`requireTenantNamespace`, at the door), so its ID is taken from the verified
// scope and no label is looked up.
async function namespaceOrgId(
	ctx: QueryCtx | MutationCtx,
	namespace: string,
	reader?: RowReader,
): Promise<string | undefined> {
	if (namespace === PHASE1_NAMESPACE) return await operatorClerkOrgId(ctx.db);
	const segment = expectedOrgIdForNamespace(namespace);
	if (segment === undefined || segment.includes("/")) return undefined;
	if (
		teamLabelOfNamespace(namespace) !== null &&
		reader?.orgClerkId !== undefined &&
		!hasFleetRead(reader)
	) {
		return reader.orgClerkId;
	}
	return await stampOfNamespace(ctx, `team/${segment}`);
}

// The `tasks` partitions a namespace owns, by organisation ID only. A row with
// NO ID belongs to the fleet namespace and to no tenant namespace, whatever its
// slug says: a tenant namespace never reads that range. The fleet namespace also
// owns the operator organisation's rows; any other one the rows of the ID it
// names, and nothing when it names none.
async function taskPartitionsOfNamespace(
	ctx: QueryCtx | MutationCtx,
	namespace: string,
	reader: RowReader,
) {
	const fleet = namespace === PHASE1_NAMESPACE;
	const own = await namespaceOrgId(ctx, namespace, reader);
	const partitions: Array<string | undefined> = fleet
		? [...new Set([undefined, own])]
		: own === undefined
			? []
			: [own];
	return {
		partitions,
		owns: (row: { clerkOrgId?: string }) =>
			row.clerkOrgId === undefined
				? fleet
				: sameOrg({ id: row.clerkOrgId }, { id: own }),
	};
}

// One page of the `tasks` partitions of a namespace (two only for the fleet's).
async function paginateTaskPartitions(
	ctx: QueryCtx,
	namespace: string,
	partitions: Array<string | undefined>,
	opts: PageOpts,
) {
	if (partitions.length === 0) {
		return { page: [], isDone: true, continueCursor: "" };
	}
	const read = (clerkOrgId: string | undefined, o: PageOpts) =>
		ctx.db
			.query("tasks")
			.withIndex("by_orgId_clerk_id", (q) => q.eq("clerkOrgId", clerkOrgId))
			.paginate(o);
	return partitions.length === 1
		? await read(partitions[0], opts)
		: await paginateOrgScopes(namespace, partitions[1], opts, read);
}

// Reads the unstamped range, then the operator-stamped range, as ONE logical
// paginated scan. The continuation cursor carries its phase ("U|" / "O|") so the
// callers' existing `while (!isDone)` loops are unchanged. Every page is a
// single bounded `.paginate`.
async function paginateOrgScopes<R>(
	namespace: string,
	operatorSlug: string | undefined,
	opts: PageOpts,
	read: (orgId: string | undefined, o: PageOpts) => Promise<OrgPage<R>>,
): Promise<OrgPage<R>> {
	if (operatorSlug === undefined) {
		return await read(expectedOrgIdForNamespace(namespace), opts);
	}
	const raw = opts.cursor;
	const inOperator = raw?.startsWith("O|") === true;
	const inner =
		raw === null
			? null
			: raw.startsWith("U|") || raw.startsWith("O|")
				? raw.slice(2) || null
				: raw;
	const r = await read(inOperator ? operatorSlug : undefined, {
		numItems: opts.numItems,
		cursor: inner,
	});
	if (inOperator) {
		return {
			page: r.page,
			isDone: r.isDone,
			continueCursor: r.isDone ? r.continueCursor : `O|${r.continueCursor}`,
		};
	}
	return {
		page: r.page,
		isDone: false,
		continueCursor: r.isDone ? "O|" : `U|${r.continueCursor}`,
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// V8-safe UTF-8 byte length (no Buffer).
// TextEncoder is a Web standard available in both V8 and Node runtimes; it
// yields identical results to `Buffer.byteLength(s, "utf8")` for arbitrary
// JS strings. Allocating a Uint8Array per call is cheap relative to the
// surrounding I/O and avoids the Buffer global which is undefined under V8.
// ─────────────────────────────────────────────────────────────────────────────

const UTF8 = new TextEncoder();
function byteLengthUtf8(s: string): number {
	return UTF8.encode(s).length;
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal queries — fetch entries per type.
// Kept as internal so they cannot be called from MCP / public surface; the
// public `exportOkfBundle` action gates them behind the auth check.
// ─────────────────────────────────────────────────────────────────────────────

// All three internal queries now return a paginated page (Eta REVISE iter 2
// fix-pattern m978c0zyjav9tjmp4aq8b04j8n88zhwm). The Node-runtime action
// drives the cursor loop via `collectAllPages()` in `okfBundleNode.ts`.
//
// Each query MUST scope its index lookup by the requested namespace and apply
// `matchesNamespaceScope()` as a belt-and-braces post-filter to guarantee
// zero cross-namespace leak. The `sinceMs` filter is applied last on the
// already-scoped page (the original bug was that `.collect()` was unbounded
// AND cross-namespace, defeating `assertCanExportNamespace`).
//
// Return shape mirrors `ctx.db.query().paginate(...)`:
//   { page: T[], isDone: boolean, continueCursor: string }

const PAGINATION_OPTS_VALIDATOR = v.object({
	numItems: v.number(),
	cursor: v.union(v.string(), v.null()),
});

/**
 * The row rule of a bundle (export, and the import's duplicate check), one for
 * memories, briefing notes and tasks: a row is the reader's when it carries the
 * reader's organisation ID (memoryVisibleToScope). The fleet reads every row; a
 * reader with no ID reads no row; the operator organisation also reads the rows
 * with no organisation ID.
 */
async function rowRuleOfReader(
	ctx: QueryCtx,
	reader: RowReader,
): Promise<(row: { clerkOrgId?: string }) => boolean> {
	const operatorRead = await operatorReadsRowWithoutOrg(ctx.db, reader);
	return (row) => memoryVisibleToScope(reader, row) || operatorRead(row);
}

export const _fetchMemoriesForBundle = internalQuery({
	args: {
		namespace: v.string(),
		sinceMs: v.optional(v.number()),
		reader: rowReaderValidator,
		paginationOpts: PAGINATION_OPTS_VALIDATOR,
	},
	handler: async (ctx, args) => {
		const result = await ctx.db
			.query("memories")
			.withIndex("by_namespace", (q) =>
				q.eq("namespace", args.namespace).eq("isLatest", true),
			)
			.paginate(args.paginationOpts);
		const since = args.sinceMs;
		// Defense-in-depth: re-assert namespace match (the by_namespace index
		// already guarantees it, but we mirror the briefing/task guard for
		// uniformity and to catch any future index-config regression).
		const mayRead = await rowRuleOfReader(ctx, args.reader);
		const scoped = result.page.filter(
			(r) => r.namespace === args.namespace && mayRead(r),
		);
		const filtered =
			since === undefined
				? scoped
				: scoped.filter(
						(r) => (r.updatedAt ?? r.createdAt ?? r._creationTime) >= since,
					);
		return {
			page: filtered,
			isDone: result.isDone,
			continueCursor: result.continueCursor,
		};
	},
});

export const _fetchBriefingNotesForBundle = internalQuery({
	args: {
		namespace: v.string(),
		sinceMs: v.optional(v.number()),
		reader: rowReaderValidator,
		paginationOpts: PAGINATION_OPTS_VALIDATOR,
	},
	handler: async (ctx, args) => {
		// Use the `by_orgId` index for tenant-scoped reads. Convex treats
		// `q.eq("orgId", undefined)` as matching rows where the field is unset
		// (master tenant), which is the Phase 1 case for `project/elpi-corp`.
		// The fleet namespace additionally reads the operator-stamped rows.
		const op = await fleetOperatorSlug(ctx.db, args.namespace);
		const result = await paginateOrgScopes(
			args.namespace,
			op,
			args.paginationOpts,
			(orgId, o) =>
				ctx.db
					.query("briefingNotes")
					.withIndex("by_orgId", (q) => q.eq("orgId", orgId))
					.paginate(o),
		);
		const since = args.sinceMs;
		const mayRead = await rowRuleOfReader(ctx, args.reader);
		const scoped = result.page.filter(
			(r) =>
				matchesNamespaceScope(r, args.namespace, op) &&
				mayRead(r),
		);
		const filtered =
			since === undefined
				? scoped
				: scoped.filter(
						(r) => (r.updatedAt ?? r.createdAt ?? r._creationTime) >= since,
					);
		// An offloaded note's `content` is a PREVIEW (convex/briefingNoteBodies.ts); a
		// page cannot hold the bodies of many near-1 MiB notes inside one execution.
		// The row is therefore MARKED `contentTruncated: true` and the export actions
		// fetch each body whole with `briefingNoteBodies:readBody` before they
		// serialise it. A preview never reaches a bundle unmarked.
		const marked = filtered.map((r) =>
			r.bodyRef === undefined ? r : { ...r, contentTruncated: true as const },
		);
		return {
			page: marked,
			isDone: result.isDone,
			continueCursor: result.continueCursor,
		};
	},
});

export const _fetchTasksForBundle = internalQuery({
	args: {
		namespace: v.string(),
		sinceMs: v.optional(v.number()),
		reader: rowReaderValidator,
		paginationOpts: PAGINATION_OPTS_VALIDATOR,
	},
	handler: async (ctx, args) => {
		const tasks = await taskPartitionsOfNamespace(
			ctx,
			args.namespace,
			args.reader,
		);
		const since = args.sinceMs;
		const mayRead = await rowRuleOfReader(ctx, args.reader);
		const result = await paginateTaskPartitions(
			ctx,
			args.namespace,
			tasks.partitions,
			args.paginationOpts,
		);
		const scoped = result.page.filter(
			(r) =>
				tasks.owns(r) && mayRead(r),
		);
		const filtered =
			since === undefined
				? scoped
				: scoped.filter(
						(r) => (r.updatedAt ?? r.createdAt ?? r._creationTime) >= since,
					);
		return {
			page: filtered,
			isDone: result.isDone,
			continueCursor: result.continueCursor,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Internal mutation — TTL-bound storage purge (ADR D5)
// ─────────────────────────────────────────────────────────────────────────────

export const _deleteBundleStorage = internalMutation({
	args: { storageId: v.string() },
	handler: async (ctx, args) => {
		try {
			await ctx.storage.delete(args.storageId as never);
		} catch (e) {
			console.warn(
				`[okfBundle] TTL purge: storage.delete failed for ${args.storageId}`,
				e instanceof Error ? e.message : String(e),
			);
		}
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Pure helpers (exported for unit tests + the Node-runtime action)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Strip a leading `---\n...\n---\n` YAML frontmatter fence from a markdown
 * document, returning only the body. Used to satisfy OKF spec §1.5 which
 * forbids frontmatter on `log.md` even though the T1 serializer emits one.
 * If no fence is detected, returns the input unchanged.
 */
export function stripFrontmatterFence(content: string): string {
	const re = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
	return content.replace(re, "");
}

/**
 * Decide whether a given OKF type filter should include the given entity
 * family. `filter === null` (or empty) means "include all three families".
 *
 * Recognised type tokens:
 *   - "memory-*"      → memories (any subtype)
 *   - "memory-<sub>"  → memories where serialized type === literal
 *   - "briefing-note" → briefingNotes
 *   - "task"          → tasks
 */
export function shouldIncludeFamily(
	family: "memory" | "briefing" | "task",
	filter: readonly string[] | null | undefined,
): boolean {
	if (filter === null || filter === undefined || filter.length === 0) {
		return true;
	}
	if (family === "memory") {
		return filter.some(
			(t) => t === "memory-*" || t.startsWith(TYPE_MEMORY_PREFIX),
		);
	}
	if (family === "briefing") return filter.includes(TYPE_BRIEFING);
	return filter.includes(TYPE_TASK);
}

/**
 * Filter serialized memory files by subtype tokens when the caller passed a
 * memory-<sub> literal filter (no wildcard). When `memory-*` is among the
 * tokens — or no token at all — keep all memories.
 */
export function applyMemorySubtypeFilter(
	files: readonly SerializedFile[],
	memories: readonly MemoryDoc[],
	filter: readonly string[] | null | undefined,
): SerializedFile[] {
	if (filter === null || filter === undefined || filter.length === 0) {
		return [...files];
	}
	if (filter.includes("memory-*")) return [...files];
	const allowed = new Set(
		filter.filter((t) => t.startsWith(TYPE_MEMORY_PREFIX)),
	);
	if (allowed.size === 0) return [];
	return files.filter((_, i) => allowed.has(`memory-${memories[i].type}`));
}

/**
 * Parse ISO 8601 `since` arg into epoch ms. Returns undefined for nullish
 * input; throws `OKF_INVALID_SINCE` for malformed values so callers see a
 * structured error instead of a silent ignore.
 */
export function parseSinceArg(
	since: string | null | undefined,
): number | undefined {
	if (since === null || since === undefined || since === "") return undefined;
	const ms = Date.parse(since);
	if (!Number.isFinite(ms)) {
		throw new Error(
			`OKF_INVALID_SINCE: "${since}" is not a valid ISO 8601 timestamp.`,
		);
	}
	return ms;
}

/**
 * Build the in-memory bundle (array of {path, content}) from the serialized
 * inputs + index/log. Respects the soft / hard size caps.
 *
 * @returns the bundle, the running byte count, and a `truncated` flag.
 * @throws  `OKF_BUNDLE_REFUSED` if the hard cap is exceeded by a single entry.
 */
export function assembleBundle(
	memoryFiles: readonly SerializedFile[],
	briefingFiles: readonly SerializedFile[],
	taskFiles: readonly SerializedFile[],
	memories: readonly MemoryDoc[],
	briefings: readonly BriefingNoteDoc[],
	tasks: readonly TaskDoc[],
	caps: { softCap: number; hardCap: number },
): { entries: BundleEntry[]; bytes: number; truncated: boolean } {
	const entries: BundleEntry[] = [];
	let bytes = 0;
	let truncated = false;

	const push = (f: SerializedFile): boolean => {
		const size = byteLengthUtf8(f.content);
		if (size > caps.hardCap) {
			throw new Error(
				`OKF_BUNDLE_REFUSED: single entry ${f.filePath} (${size} B) exceeds hard cap ${caps.hardCap} B.`,
			);
		}
		if (bytes + size > caps.hardCap) {
			throw new Error(
				`OKF_BUNDLE_REFUSED: bundle would exceed hard cap ${caps.hardCap} B at ${f.filePath}.`,
			);
		}
		if (bytes + size > caps.softCap) {
			truncated = true;
			return false; // stop appending further entries
		}
		entries.push({ path: f.filePath, content: f.content });
		bytes += size;
		return true;
	};

	// Push the index + log first so they are always present even if truncated.
	const indexFile = serializeIndex({
		memories: memories as MemoryDoc[],
		briefingNotes: briefings as BriefingNoteDoc[],
		tasks: tasks as TaskDoc[],
	});
	const logFile = serializeLog({
		memories: memories as MemoryDoc[],
		briefingNotes: briefings as BriefingNoteDoc[],
		tasks: tasks as TaskDoc[],
	});
	// OKF spec §1.5: log.md MUST NOT have YAML frontmatter. T1 serializer emits
	// one anyway (because it reuses the same emit helper); strip it here so the
	// bundle passes T2 validation. Body-only log content is preserved verbatim.
	const logBody = stripFrontmatterFence(logFile.content);
	entries.push({ path: indexFile.filePath, content: indexFile.content });
	entries.push({ path: logFile.filePath, content: logBody });
	bytes += byteLengthUtf8(indexFile.content);
	bytes += byteLengthUtf8(logBody);

	const all: SerializedFile[] = [
		...memoryFiles,
		...briefingFiles,
		...taskFiles,
	];
	for (const f of all) {
		if (!push(f)) break;
	}

	return { entries, bytes, truncated };
}

// ─────────────────────────────────────────────────────────────────────────────
// B2 — import_okf_bundle internal queries + mutations (mission k5779qbxh)
//
// The Node-runtime action `okfBundleNode:importOkfBundle` orchestrates the
// import pipeline (auth → fetch → unpack → validate → per-entry parse+insert)
// and delegates DB writes to these V8-runtime helpers. Dedup strategy is
// content-equality scoped to the target namespace (memories) or to a small
// title+body lookup (briefings, tasks).
//
// Bug #1134: the original helpers ran an unbounded `ctx.db.query(...).collect()`
// over the WHOLE index range (all rows for a namespace / all briefingNotes /
// all tasks) inside a single query execution. Once a namespace or table grows
// past the Convex 16 MB single-execution read ceiling, the dedup lookup — and
// therefore the whole import — throws mid-pipeline.
//
// Fix: mirror the paginated-fetch idiom already used by the export path
// (`_fetchMemoriesForBundle` et al., see comment block above). Each helper now
// returns ONE bounded page (`BUNDLE_PAGE_SIZE` rows) plus a cursor; the
// Node-runtime caller (`okfBundleNode.ts` `findExistingIdByPaginating()`)
// drives the cursor loop ACROSS SEPARATE FUNCTION INVOCATIONS and short-
// circuits the moment a match is found. Because each invocation is its own
// Convex execution, no single execution ever reads more than one page — the
// worst case (no match, full-table scan) costs many bounded executions
// instead of one unbounded one. In-process loop-and-discard within a single
// handler would NOT fix this: Convex's read ceiling is cumulative across all
// reads performed during one execution, so multiple `.paginate()` calls
// inside the same handler still sum toward the same 16 MB budget.
//
// Match predicate is UNCHANGED from the original implementation:
//   - memory:   namespace + isLatest==true (index scope) AND content equality
//   - briefing: title equality AND content equality (unscoped by namespace,
//     same as before — briefingNotes dedup was never namespace-scoped and
//     this PR does not change that semantic)
//   - task:     title equality AND description equality (unscoped, same as
//     before)
// ─────────────────────────────────────────────────────────────────────────────

const DEDUP_RESULT_VALIDATOR = v.object({
	id: v.union(v.string(), v.null()),
	isDone: v.boolean(),
	continueCursor: v.string(),
});

export const _findMemoryByContent = internalQuery({
	args: {
		namespace: v.string(),
		content: v.string(),
		reader: rowReaderValidator,
		paginationOpts: PAGINATION_OPTS_VALIDATOR,
	},
	returns: DEDUP_RESULT_VALIDATOR,
	handler: async (ctx, { namespace, content, reader, paginationOpts }) => {
		const mayRead = await rowRuleOfReader(ctx, reader);
		const result = await ctx.db
			.query("memories")
			.withIndex("by_namespace", (q) =>
				q.eq("namespace", namespace).eq("isLatest", true),
			)
			.paginate(paginationOpts);
		const hit = result.page.find(
			(r) => r.namespace === namespace && r.content === content && mayRead(r),
		);
		return {
			id: hit ? hit._id : null,
			isDone: result.isDone,
			continueCursor: result.continueCursor,
		};
	},
});

export const _findBriefingByTitleAndContent = internalQuery({
	args: {
		namespace: v.string(),
		title: v.string(),
		content: v.string(),
		reader: rowReaderValidator,
		paginationOpts: PAGINATION_OPTS_VALIDATOR,
	},
	returns: DEDUP_RESULT_VALIDATOR,
	handler: async (
		ctx,
		{ namespace, title, content, reader, paginationOpts },
	) => {
		// Follow-up to #1134 (task k175emjxz6d1pdb5qjv824m9sd8bs6fj): the
		// original bare `.withIndex("by_topic")` scan had no tenant dimension at
		// all, so an import from tenant A could dedup-match a row owned by
		// tenant B — the presence/absence of that "skip" leaked B's data across
		// the tenant boundary. Scope by the SAME `orgId` derivation already
		// used by the export-side reads above (`expectedOrgIdForNamespace` +
		// `matchesNamespaceScope`), reusing the existing `by_orgId` index — no
		// new index needed.
		const op = await fleetOperatorSlug(ctx.db, namespace);
		const result = await paginateOrgScopes(
			namespace,
			op,
			paginationOpts,
			(orgId, o) =>
				ctx.db
					.query("briefingNotes")
					.withIndex("by_orgId", (q) => q.eq("orgId", orgId))
					.paginate(o),
		);
		// An offloaded note's `content` is a preview, so it is compared by the sha256
		// of its whole body (`bodyRef.sha256`), computed over the incoming content once.
		const mayRead = await rowRuleOfReader(ctx, reader);
		let contentSha: string | undefined;
		let hit: (typeof result.page)[number] | undefined;
		for (const r of result.page) {
			if (!matchesNamespaceScope(r, namespace, op) || r.title !== title) continue;
			if (!mayRead(r)) continue;
			if (r.bodyRef === undefined) {
				if (r.content !== content) continue;
			} else {
				contentSha ??= await sha256Hex(content);
				if (r.bodyRef.sha256 !== contentSha) continue;
			}
			hit = r;
			break;
		}
		return {
			id: hit ? hit._id : null,
			isDone: result.isDone,
			continueCursor: result.continueCursor,
		};
	},
});

export const _findTaskByTitleAndDescription = internalQuery({
	args: {
		namespace: v.string(),
		title: v.string(),
		description: v.string(),
		reader: rowReaderValidator,
		paginationOpts: PAGINATION_OPTS_VALIDATOR,
	},
	returns: DEDUP_RESULT_VALIDATOR,
	handler: async (
		ctx,
		{ namespace, title, description, reader, paginationOpts },
	) => {
		const mayRead = await rowRuleOfReader(ctx, reader);
		// Same cross-tenant fix as `_findBriefingByTitleAndContent` above —
		// see that comment for the full rationale.
		const tasks = await taskPartitionsOfNamespace(ctx, namespace, reader);
		const result = await paginateTaskPartitions(
			ctx,
			namespace,
			tasks.partitions,
			paginationOpts,
		);
		const hit = result.page.find(
			(r) =>
				tasks.owns(r) &&
				r.title === title &&
				(r.description ?? "") === description &&
				mayRead(r),
		);
		return {
			id: hit ? hit._id : null,
			isDone: result.isDone,
			continueCursor: result.continueCursor,
		};
	},
});

export const _insertImportedMemory = internalMutation({
	args: {
		namespace: v.string(),
		type: memoryTypeValidator,
		content: v.string(),
		createdBy: creatorValidator,
		// R-18 idempotency key — sha256(content) computed once by the importer
		// (convex/okfBundleNode.ts). Threaded so this mutation is an ATOMIC
		// findOrCreate: a replayed delivery returns the existing row instead of
		// writing a duplicate (the pre-fix check-then-insert was a TOCTOU — the
		// caller's paginated dedup and this insert were two separate round-trips
		// so a retry between them duplicated the row).
		contentHash: v.string(),
		reader: v.optional(rowReaderValidator),
		now: v.number(),
	},
	returns: v.id("memories"),
	handler: async (ctx, args) => {
		// M10a: a team row carries its org's permanent ID, or no client org could
		// ever read it back (convex/lib/memoryTenant.ts).
		// A fleet-namespace memory stays unstamped, like a new fleet memory.
		const clerkOrgId =
			teamLabelOfNamespace(args.namespace) === null
				? undefined
				: await namespaceOrgId(ctx, args.namespace, args.reader);
		const existing = await ctx.db
			.query("memories")
			// Scope the dedup to the LIVE row (isLatest:true). The index carries
			// isLatest because soft_delete_memory, the TTL cron, and the `updates`
			// relation all flip a memory to isLatest:false WITHOUT deleting it —
			// without this column a re-import would match a DEAD row, insert
			// nothing, and falsely report success (Eta REVISE #1253). It carries
			// the organisation ID because only a row stamped like the one this
			// import writes answers for it.
			.withIndex("by_namespace_contentHash", (q) =>
				q
					.eq("namespace", args.namespace)
					.eq("isLatest", true)
					.eq("contentHash", args.contentHash)
					.eq("clerkOrgId", clerkOrgId),
			)
			.unique();
		if (existing !== null) return existing._id;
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
				"okfBundle:_insertImportedMemory",
			);
		}
		return await ctx.db.insert("memories", {
			namespace: args.namespace,
			type: args.type,
			content: args.content,
			createdBy: args.createdBy,
			...(await taskActorIdFields(ctx, expectedOrgIdForNamespace(args.namespace), {
				createdBy: args.createdBy,
			})),
			relations: [],
			isLatest: true,
			contentHash: args.contentHash,
			...(clerkOrgId === undefined ? {} : { clerkOrgId }),
			createdAt: args.now,
			updatedAt: args.now,
		});
	},
});

export const _insertImportedBriefing = internalMutation({
	args: {
		namespace: v.string(),
		title: v.string(),
		topic: v.string(),
		participants: v.array(v.string()),
		content: v.string(),
		createdBy: creatorValidator,
		// R-18 idempotency key — sha256(title + "\n" + content), same TOCTOU fix
		// as `_insertImportedMemory`. Keyed on (orgId, contentHash) because
		// briefingNotes scope by orgId, mirroring `_findBriefingByTitleAndContent`.
		contentHash: v.string(),
		reader: rowReaderValidator,
		now: v.number(),
	},
	returns: v.id("briefingNotes"),
	handler: async (ctx, args) => {
		// Tag the imported row with the SAME orgId the dedup lookup above scopes
		// on, so a subsequent import of the same tenant's bundle actually finds
		// its own prior copy instead of missing it because orgId was never
		// written (the row would silently fall outside the tenant's scope on
		// every future dedup lookup, forcing perpetual duplicate imports).
		// A NEW fleet import stays unstamped, exactly like a fresh fleet briefing
		// (briefingNotes.create writes `orgId: undefined` for the master); the
		// dedup lookup also finds the operator-stamped copy the backfill wrote.
		const orgId = expectedOrgIdForNamespace(args.namespace);
		const op = await fleetOperatorSlug(ctx.db, args.namespace);
		const mayRead = await rowRuleOfReader(ctx, args.reader);
		for (const scope of op === undefined ? [orgId] : [orgId, op]) {
			for await (const row of ctx.db
				.query("briefingNotes")
				.withIndex("by_orgId_contentHash", (q) =>
					q.eq("orgId", scope).eq("contentHash", args.contentHash),
				)) {
				if (mayRead(row)) return row._id;
			}
		}
		const segmentId =
			orgId === undefined
				? undefined
				: await namespaceOrgId(ctx, args.namespace, args.reader);
		const unknown = orgId !== undefined && segmentId === undefined;
		const orgStamp = namespaceOrgStamp(
			orgId,
			{
				id: segmentId,
				known: unknown && Boolean(await lookupOrgMapping(ctx, orgId)),
				selfHost: unknown && (await findOperatorOrg(ctx.db)).kind === "none",
			},
			"okfBundle:_insertImportedBriefing",
		);
		return await ctx.db.insert("briefingNotes", {
			title: args.title,
			topic: args.topic,
			participants: args.participants,
			content: args.content,
			createdBy: args.createdBy,
			...(await taskActorIdFields(ctx, orgId, { createdBy: args.createdBy })),
			contentHash: args.contentHash,
			createdAt: args.now,
			...orgStamp,
		});
	},
});

export const _insertImportedTask = internalMutation({
	args: {
		namespace: v.string(),
		title: v.string(),
		description: v.optional(v.string()),
		// Required: a task is never imported without the billing line it belongs to.
		project: v.string(),
		assignedTo: v.string(),
		priority: v.union(
			v.literal("urgent"),
			v.literal("high"),
			v.literal("medium"),
			v.literal("low"),
		),
		status: v.union(
			v.literal("todo"),
			v.literal("in_progress"),
			v.literal("review"),
			v.literal("blocked"),
			v.literal("done"),
			// An exported parked task re-imports as parked, never as todo.
			v.literal("parked"),
		),
		createdBy: creatorValidator,
		// R-18 idempotency key — sha256(title + "\n" + (description ?? "")),
		// same TOCTOU fix. Keyed on (orgId, contentHash), mirroring
		// `_findTaskByTitleAndDescription`.
		contentHash: v.string(),
		reader: rowReaderValidator,
		now: v.number(),
	},
	returns: v.id("tasks"),
	handler: async (ctx, args) => {
		// Same orgId-tagging rationale as `_insertImportedBriefing` above.
		// NEW fleet import stays unstamped like a fresh fleet task (orgIdForWrite
		// yields undefined for the master); dedup also sees the operator stamp.
		const orgId = expectedOrgIdForNamespace(args.namespace);
		const tasks = await taskPartitionsOfNamespace(
			ctx,
			args.namespace,
			args.reader,
		);
		const mayRead = await rowRuleOfReader(ctx, args.reader);
		// A namespace naming no ID is written with its name alone where no operator
		// organisation exists (self-host); a replay finds that row by that name.
		const writesNoId = orgId !== undefined && tasks.partitions.length === 0;
		for (const partition of writesNoId ? [undefined] : tasks.partitions) {
			for await (const row of ctx.db
				.query("tasks")
				.withIndex("by_orgId_contentHash_clerk_id", (q) =>
					q.eq("clerkOrgId", partition).eq("contentHash", args.contentHash),
				)) {
				const same = writesNoId
					? row.orgId === orgId && row.clerkOrgId === undefined
					: tasks.owns(row);
				if (same && mayRead(row)) return row._id;
			}
		}
		// Before the write (a replay that dedups above inserts nothing): an import
		// door that cannot name the project refuses, with the same code every task
		// door uses.
		const project = requireProject(args.project, "okfBundle:_insertImportedTask");
		const segmentId =
			orgId === undefined
				? undefined
				: await namespaceOrgId(ctx, args.namespace, args.reader);
		const unknown = orgId !== undefined && segmentId === undefined;
		const orgStamp = namespaceOrgStamp(
			orgId,
			{
				id: segmentId,
				known: unknown && Boolean(await lookupOrgMapping(ctx, orgId)),
				selfHost: unknown && (await findOperatorOrg(ctx.db)).kind === "none",
			},
			"okfBundle:_insertImportedTask",
		);
		return await ctx.db.insert("tasks", {
			title: args.title,
			description: args.description,
			project,
			assignedTo: args.assignedTo,
			priority: args.priority,
			status: args.status,
			createdBy: args.createdBy,
			contentHash: args.contentHash,
			createdAt: args.now,
			updatedAt: args.now,
			...orgStamp,
			...(await taskActorIdFields(ctx, orgId, {
				createdBy: args.createdBy,
				assignedTo: args.assignedTo,
			})),
		});
	},
});
