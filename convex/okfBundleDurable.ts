/**
 * OKF v0.1 bundle exporter — DURABLE variant (I1 — long-task survival).
 *
 * A Convex `action` has a hard wall-clock ceiling. That ceiling is the
 * ceiling on every product built on this stack (bible SYNTHESE.md §5/§7:
 * "le plafond de durée des actions Convex est notre plafond aujourd'hui, sur
 * tous nos produits"). `okfBundleNode.ts:exportOkfBundle` is a plain Convex
 * `action` that pages through `BUNDLE_PAGE_SIZE`-row pages of memories,
 * briefing notes and tasks inside ONE action call; on a large tenant it hits
 * the ceiling by construction.
 *
 * This module expresses the SAME fetch as N independently-bounded steps
 * driven by the `@vantageos/agent-engine` durable job engine
 * (`components.agentEngine.engine.durableJob`), so a large export survives a
 * kill/redeploy mid-run. `exportOkfBundle` itself is UNCHANGED and remains
 * the live public API for bundles that fit inside one action call — this is
 * an additive path, not a replacement.
 *
 * V8 runtime — no `"use node"` here. Pagination/DB reads only; `tar-stream`
 * packing (Node-only) is deliberately NOT part of any step (see LIMITATION
 * below).
 *
 * ─────────────────────────────────────────────────────────────────────────
 * Step decomposition
 * ─────────────────────────────────────────────────────────────────────────
 * One step == one `BUNDLE_PAGE_SIZE` page of ONE family (memories, then
 * briefing notes, then tasks), read via the SAME internal V8 queries
 * `okfBundle.ts` already uses for the non-durable action
 * (`_fetchMemoriesForBundle` / `_fetchBriefingNotesForBundle` /
 * `_fetchTasksForBundle`), so both paths share one tenant-scoping
 * implementation instead of duplicating it.
 *
 * The step function's argument shape is FIXED by the engine contract:
 * exactly `{ orgId, jobId, stepIndex }`. The engine drives the index; it
 * never reads our tables. Because engine replay guarantees
 * `stepIndex < cursor` is a no-op and steps run strictly in order, the step
 * body does not need `stepIndex` for anything except a defence-in-depth
 * sanity check — the REAL state (which family, which cursor) lives in our
 * own `okfDurableExportProgress` row, keyed by `jobId`.
 *
 * `totalSteps` is caller-estimated at `start()` time (pages can't be counted
 * without a full scan first). If the caller under-estimates and the engine
 * invokes MORE steps than there is work left, the step function throws
 * `OKF_DURABLE_NO_MORE_WORK` deterministically — every such extra step fails
 * the same way, which is exactly what the engine's
 * `maxAttemptsPerStep`-consecutive-failure abandonment contract is built to
 * catch. This is also what the abandonment test below exercises: it is a
 * REAL failure mode (over-provisioned `totalSteps`), not a synthetic poison
 * pill.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * LIMITATION — read this before wiring a caller to this path
 * ─────────────────────────────────────────────────────────────────────────
 * This module produces a DURABLE, RESUMABLE FETCH of the bundle contents
 * (persisted page-by-page into `okfDurableExportEntries`) and a manifest of
 * counts. It does NOT pack a tarball or upload to storage — `tar-stream`
 * needs Node globals (`Buffer`), and step functions are constrained by the
 * engine contract to be plain `internalMutation`s, which run on the V8
 * runtime (no Node globals). Packing must happen in a SEPARATE Node
 * `action` (mirroring the existing `okfBundleNode.ts` split) that runs
 * AFTER the durable job's `status` is `"completed"`, reads the persisted
 * `okfDurableExportEntries` rows via an internal query, and calls the
 * already-tested `packTarball()` / `assembleBundle()` / `validateBundle()`
 * helpers. That finishing action is NOT implemented in this pass — a caller
 * integrating this path today gets a fully-durable fetch plus row counts,
 * not yet a downloadable tarball. Tracked as a follow-up; do not assume the
 * tarball exists without that action.
 */

import {
	hasFleetRead,
	requireSubjectFromIdentity,
} from "@vantageos/cloud-identity";
import { createFunctionHandle } from "convex/server";
import { v } from "convex/values";
import { components, internal as generatedInternal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation } from "./_generated/server";
import {
	type OrgScope,
	requireResolvedCaller,
	requireTenantNamespace,
	verifiedActorValidator,
	withOrgScope,
} from "./lib/auth";
import { hasFleetStanding } from "./lib/fleetStanding";
import { mutation, query } from "./lib/functions";
import { relayIdentityRefusal } from "./lib/identityRefusalWire";
import type { RowReader } from "./lib/memoryTenant";
import { requireClaimedCaller } from "./lib/taskDoorClaim";
import {
	resolveVerifiedOrgScope,
	verifiedOrgValidator,
} from "./lib/verifiedOrg";
import { BUNDLE_PAGE_SIZE } from "./okfBundle";

// Codegen-lag workaround (mirrors okfBundle.ts / okfBundleNode.ts comment).
// `components.agentEngine.*` is not yet in `_generated/api.d.ts`'s typed
// `fullApi` surface offline (that requires `npx convex codegen` against a
// live deployment, which this worktree does not have credentials for — see
// the package README's "two gates" section). `componentsGeneric()` resolves
// component paths dynamically at RUNTIME regardless of the typed surface, so
// this only widens compile-time types, not runtime behaviour.
// biome-ignore lint/suspicious/noExplicitAny: codegen-lag workaround
const internal = generatedInternal as any;
// biome-ignore lint/suspicious/noExplicitAny: codegen-lag workaround
const agentEngineComponents = components as any;

// ─────────────────────────────────────────────────────────────────────────
// Auth — V8-safe duplicate of okfBundleNode.ts:assertCanExportNamespace.
//
// The original lives in a `"use node"` file (tar-stream requires it at the
// module level); this module must stay V8-runtime because it registers
// `internalMutation`s. The logic is intentionally identical — see
// okfBundleNode.ts for the authoritative comment history (Eta REVISE
// iter-2 #888 fail-closed fix, generalized non-master namespaces #B3).
// ─────────────────────────────────────────────────────────────────────────

function assertCanExportNamespaceV8(
	scope: OrgScope,
	namespace: string,
	door: string,
): void {
	if (typeof namespace !== "string" || namespace.length === 0) {
		throw new Error(
			`OKF_NAMESPACE_INVALID: namespace must be a non-empty string, got "${namespace}".`,
		);
	}
	if (namespace.includes("..")) {
		throw new Error(
			`OKF_NAMESPACE_INVALID: namespace "${namespace}" contains a path-traversal segment.`,
		);
	}
	// Ownership comes from the RESOLVED scope (an ACTIVE client_org_mapping row
	// via `withOrgScope`), never from the raw org claim on the identity. Master
	// is served any namespace; a member only `team/<resolvedOrgSlug>`; every
	// other namespace, including `project/elpi-corp`, is master-only and refused
	// `RBAC_DENIED` naming the door. See okfBundleNode.ts:assertCanExportNamespace.
	requireTenantNamespace(scope, namespace, door);
}

// The tenant marker of a job the fleet master starts: the master has no
// organisation, and the engine treats `orgId` as an opaque tenant-scope string.
const FLEET_EXPORT_TENANT = "fleet";

// A member whose organisation has no permanent ID yet: no mapping holds this
// marker, so its export reads no row.
const NO_ORG_ID_TENANT = "no-org-id";

/** Who a job reads rows as: the tenant resolved from the verified caller at start. */
function readerOfTenant(tenant: string): RowReader {
	return tenant === FLEET_EXPORT_TENANT
		? { isMaster: true, fleetWide: true, masterSource: "service-account" }
		: { isMaster: false, fleetWide: false, orgClerkId: tenant };
}

// ─────────────────────────────────────────────────────────────────────────
// Public mutation — start the durable export.
// ─────────────────────────────────────────────────────────────────────────

export const startOkfBundleExportDurable = mutation({
	args: {
		namespace: v.string(),
		sinceMs: v.optional(v.number()),
		totalSteps: v.number(),
		maxAttemptsPerStep: v.optional(v.number()),
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.string(),
	handler: async (ctx, args): Promise<string> => {
		// write-contract: no caller outside convex-test — 0 call sites in mcp-server (grep of "okfBundleDurable:startOkfBundleExportDurable" under mcp-server/src and mcp-server/server-http.ts) and 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); callers are convex/__tests__ only. No subscribing pre-org client shell can reach it; the no-org throw is a refusal at an imperative SDK call, never at a render.
		const transportScope = await withOrgScope(ctx, {
			refuseWithoutThrow: true,
		});
		// R-54: the service account is admitted on a verified claim only: an
		// operator-organisation agent, or the organisation it is served as.
		await requireClaimedCaller(
			ctx,
			transportScope,
			{ verifiedActor: args.verifiedActor, verifiedOrg: args.verifiedOrg },
			"okfBundleDurable:startOkfBundleExportDurable",
		);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"okfBundleDurable:startOkfBundleExportDurable",
		);
		assertCanExportNamespaceV8(
			scope,
			args.namespace,
			"okfBundleDurable:startOkfBundleExportDurable",
		);
		// The tenant a durable export job is keyed by, taken from the RESOLVED
		// scope: the member's permanent Clerk org ID, or the fleet marker for the
		// master. Never from a caller argument; the namespace being exported is
		// its own field.
		const tenantOrgId = hasFleetRead(scope)
			? FLEET_EXPORT_TENANT
			: (scope.orgClerkId ?? NO_ORG_ID_TENANT);

		if (args.totalSteps <= 0) {
			throw new Error(
				`OKF_DURABLE_INVALID_TOTAL_STEPS: totalSteps must be > 0, got ${args.totalSteps}.`,
			);
		}

		const stepHandle = await createFunctionHandle(
			internal.okfBundleDurable._exportOkfBundleStepInternal,
		);

		const jobId: string = await ctx.runMutation(
			agentEngineComponents.agentEngine.engine.durableJob.start,
			{
				// `orgId` is passed as an explicit argument, NOT read from
				// `ctx.auth`, because Convex does not propagate the caller
				// identity across a component boundary. It is the tenant of the
				// RESOLVED scope, already verified against the
				// namespace by `assertCanExportNamespaceV8` above.
				orgId: tenantOrgId,
				kind: "vantage-peers.okf-export-durable",
				stepFunctionHandle: stepHandle,
				totalSteps: args.totalSteps,
				maxAttemptsPerStep: args.maxAttemptsPerStep ?? 3,
			},
		);

		const now = Date.now();
		await ctx.db.insert("okfDurableExportProgress", {
			jobId,
			// `orgId` handed to every step is the resolved tenant; the namespace
			// the job exports is its own field and what ownership is judged on.
			orgId: tenantOrgId,
			namespace: args.namespace,
			sinceMs: args.sinceMs,
			memoriesCursor: null,
			memoriesDone: false,
			briefingsCursor: null,
			briefingsDone: false,
			tasksCursor: null,
			tasksDone: false,
			memoryCount: 0,
			briefingCount: 0,
			taskCount: 0,
			stepsCompleted: 0,
			status: "running",
			createdAt: now,
			updatedAt: now,
		});

		return jobId;
	},
});

// ─────────────────────────────────────────────────────────────────────────
// Step function — the engine calls this once per step index with EXACTLY
// `{ orgId, jobId, stepIndex }`. Registered as a plain `internalMutation`
// per the fixed contract.
// ─────────────────────────────────────────────────────────────────────────

export const _exportOkfBundleStepInternal = internalMutation({
	args: {
		orgId: v.string(),
		jobId: v.string(),
		stepIndex: v.number(),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const progress = await ctx.db
			.query("okfDurableExportProgress")
			.withIndex("by_orgId_jobId", (q) =>
				q.eq("orgId", args.orgId).eq("jobId", args.jobId),
			)
			.unique();

		if (progress === null) {
			throw new Error(
				`OKF_DURABLE_PROGRESS_MISSING: no progress row for orgId="${args.orgId}" jobId="${args.jobId}". A step must never run before startOkfBundleExportDurable created its row.`,
			);
		}

		// Defence-in-depth cross-tenant guard: the progress row's own orgId
		// must match what the engine handed this step. The engine's
		// `stepFunctionHandle` invocation always passes back the `orgId` given
		// to `start()`, so this can only diverge if the progress row itself
		// were looked up under the wrong scope — which the compound
		// `by_orgId_jobId` index above already prevents structurally. This
		// assertion exists so a future refactor that weakens the index lookup
		// fails LOUD instead of silently reading another org's row.
		if (progress.orgId !== args.orgId) {
			throw new Error(
				`OKF_DURABLE_CROSS_TENANT: step orgId="${args.orgId}" does not match progress row orgId="${progress.orgId}" for jobId="${args.jobId}".`,
			);
		}

		if (!progress.memoriesDone) {
			const page = await ctx.runQuery(
				internal.okfBundle._fetchMemoriesForBundle,
				{
					namespace: progress.namespace,
					reader: readerOfTenant(progress.orgId),
					sinceMs: progress.sinceMs,
					paginationOpts: {
						numItems: BUNDLE_PAGE_SIZE,
						cursor: progress.memoriesCursor,
					},
				},
			);
			let seq = progress.stepsCompleted * BUNDLE_PAGE_SIZE;
			for (const row of page.page as Array<{ content: string; _id: string }>) {
				await ctx.db.insert("okfDurableExportEntries", {
					orgId: args.orgId,
					jobId: args.jobId,
					family: "memory",
					seq: seq++,
					path: `memories/${row._id}.md`,
					content: row.content,
				});
			}
			await ctx.db.patch(progress._id, {
				memoriesCursor: page.isDone ? null : page.continueCursor,
				memoriesDone: page.isDone,
				memoryCount: progress.memoryCount + page.page.length,
				stepsCompleted: progress.stepsCompleted + 1,
				updatedAt: Date.now(),
			});
			return null;
		}

		if (!progress.briefingsDone) {
			const page = await ctx.runQuery(
				internal.okfBundle._fetchBriefingNotesForBundle,
				{
					namespace: progress.namespace,
					reader: readerOfTenant(progress.orgId),
					sinceMs: progress.sinceMs,
					paginationOpts: {
						numItems: BUNDLE_PAGE_SIZE,
						cursor: progress.briefingsCursor,
					},
				},
			);
			let seq = progress.stepsCompleted * BUNDLE_PAGE_SIZE;
			for (const row of page.page as Array<{
				content: string;
				_id: Id<"briefingNotes">;
				contentTruncated?: boolean;
			}>) {
				// An offloaded note is a MARKED preview here; its whole body is read
				// back before it is written to the export.
				const content =
					row.contentTruncated === true
						? ((await ctx.runQuery(internal.briefingNoteBodies.readBody, {
								id: row._id,
							})) ?? row.content)
						: row.content;
				await ctx.db.insert("okfDurableExportEntries", {
					orgId: args.orgId,
					jobId: args.jobId,
					family: "briefing",
					seq: seq++,
					path: `briefing-notes/${row._id}.md`,
					content,
				});
			}
			await ctx.db.patch(progress._id, {
				briefingsCursor: page.isDone ? null : page.continueCursor,
				briefingsDone: page.isDone,
				briefingCount: progress.briefingCount + page.page.length,
				stepsCompleted: progress.stepsCompleted + 1,
				updatedAt: Date.now(),
			});
			return null;
		}

		if (!progress.tasksDone) {
			const page = await ctx.runQuery(internal.okfBundle._fetchTasksForBundle, {
				namespace: progress.namespace,
				reader: readerOfTenant(progress.orgId),
				sinceMs: progress.sinceMs,
				paginationOpts: {
					numItems: BUNDLE_PAGE_SIZE,
					cursor: progress.tasksCursor,
				},
			});
			let seq = progress.stepsCompleted * BUNDLE_PAGE_SIZE;
			for (const row of page.page as Array<{
				description?: string;
				title: string;
				_id: string;
			}>) {
				await ctx.db.insert("okfDurableExportEntries", {
					orgId: args.orgId,
					jobId: args.jobId,
					family: "task",
					seq: seq++,
					path: `tasks/${row._id}.md`,
					content: row.description ?? row.title,
				});
			}
			await ctx.db.patch(progress._id, {
				tasksCursor: page.isDone ? null : page.continueCursor,
				tasksDone: page.isDone,
				taskCount: progress.taskCount + page.page.length,
				stepsCompleted: progress.stepsCompleted + 1,
				updatedAt: Date.now(),
			});
			return null;
		}

		if (progress.status === "running") {
			await ctx.db.patch(progress._id, {
				status: "assembled",
				stepsCompleted: progress.stepsCompleted + 1,
				updatedAt: Date.now(),
			});
			return null;
		}

		// All three families are done AND the job was already marked
		// "assembled" — this step index is EXTRA, past the real amount of
		// work. Caller over-estimated `totalSteps` at `start()` time. Throw
		// deterministically so the engine's maxAttemptsPerStep abandonment
		// contract can catch it (see module doc "Step decomposition").
		throw new Error(
			`OKF_DURABLE_NO_MORE_WORK: step ${args.stepIndex} invoked after job "${args.jobId}" already assembled all families.`,
		);
	},
});

// ─────────────────────────────────────────────────────────────────────────
// Status / cancel wrappers — thin passthrough to the engine, enriched with
// our own manifest counts.
// ─────────────────────────────────────────────────────────────────────────

export const getOkfBundleExportDurableStatus = query({
	args: {
		jobId: v.string(),
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({
		status: v.union(
			v.literal("running"),
			v.literal("completed"),
			v.literal("abandoned"),
			v.literal("cancelled"),
		),
		cursor: v.number(),
		totalSteps: v.number(),
		lastError: v.optional(v.string()),
		abandonedAtStep: v.optional(v.number()),
		manifest: v.union(
			v.object({
				memoryCount: v.number(),
				briefingCount: v.number(),
				taskCount: v.number(),
				assembled: v.boolean(),
			}),
			v.null(),
		),
	}),
	handler: async (ctx, args) => {
		// GATE — this read answered ANY caller, including one with no credential,
		// with a job's engine status and per-family row counts for any `jobId`.
		// The progress row carries the export namespace (`orgId`), so a non-master
		// caller must be a resolved org member whose org owns that namespace —
		// the SAME check start/cancel use (`assertCanExportNamespaceV8`), never a
		// second resolver. An unknown job is refused to a non-master caller (no
		// existence oracle on jobIds). Master passes.
		// REFUSAL SHAPE — a RAISE. isolation-contract: no reactive subscriber
		// (grep getOkfBundleExportDurableStatus in mcp-server/src and dashboard
		// app components hooks lib -> 0 hits).
		const transportScope = await withOrgScope(ctx, {
			refuseWithoutThrow: true,
		});
		// R-54: the service account is admitted on a verified claim only: an
		// operator-organisation agent, or the organisation it is served as.
		await requireClaimedCaller(
			ctx,
			transportScope,
			{ verifiedActor: args.verifiedActor, verifiedOrg: args.verifiedOrg },
			"okfBundleDurable:getOkfBundleExportDurableStatus",
		);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"okfBundleDurable:getOkfBundleExportDurableStatus",
		);
		requireResolvedCaller(
			scope,
			"okfBundleDurable:getOkfBundleExportDurableStatus",
			{
				alsoRefusePreOrg: true,
			},
		);
		if (!hasFleetRead(scope)) {
			const owned = await ctx.db
				.query("okfDurableExportProgress")
				.withIndex("by_jobId", (q) => q.eq("jobId", args.jobId))
				.unique();
			if (owned === null) {
				throw new Error(
					`OKF_DURABLE_JOB_NOT_FOUND: no progress row for jobId="${args.jobId}".`,
				);
			}
			assertCanExportNamespaceV8(
				scope,
				owned.namespace,
				"okfBundleDurable:getOkfBundleExportDurableStatus",
			);
		}
		const engineStatus = await ctx.runQuery(
			agentEngineComponents.agentEngine.engine.durableJob.getStatus,
			{ jobId: args.jobId },
		);
		const progress = await ctx.db
			.query("okfDurableExportProgress")
			.withIndex("by_jobId", (q) => q.eq("jobId", args.jobId))
			.unique();
		return {
			...engineStatus,
			manifest:
				progress === null
					? null
					: {
							memoryCount: progress.memoryCount,
							briefingCount: progress.briefingCount,
							taskCount: progress.taskCount,
							assembled: progress.status === "assembled",
						},
		};
	},
});

// Fail-closed multi-tenant fix (defect class:
// .claude/rules/authority-attached-to-anonymous-object.md) — this mutation
// previously took NO identity check at all: any caller holding a `jobId`
// (fleet-internal, guessed, or another tenant's) could cancel any tenant's
// durable OKF export. Fixed by reusing `assertCanExportNamespaceV8` — the
// SAME identity/tenant-membership check `startOkfBundleExportDurable`
// already enforces above (one identity layer, never a second resolver) —
// against the progress row's OWN STORED `namespace` (the export
// namespace, see the `okfDurableExportProgress` schema comment), never a
// caller-supplied argument (this mutation takes no orgId/namespace arg at
// all). The absent-principal refusal happens BEFORE the row read below, so an
// unauthenticated caller gets RBAC_DENIED (no-verified-subject), never an
// existence oracle on `jobId` (mirrors convex/briefingNotes.ts's
// deleteBriefingNote/update ordering).
export const cancelOkfBundleExportDurable = mutation({
	args: {
		jobId: v.string(),
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: no caller outside convex-test — 0 call sites in mcp-server (grep of "okfBundleDurable:cancelOkfBundleExportDurable" under mcp-server/src and mcp-server/server-http.ts) and 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); callers are convex/__tests__ only. No subscribing pre-org client shell can reach it; the no-org throw is a refusal at an imperative SDK call, never at a render.
		const door = "okfBundleDurable:cancelOkfBundleExportDurable";
		// An absent principal is refused by the package BEFORE the row is read,
		// so an unidentified caller learns nothing about which jobIds exist.
		const identity = await ctx.auth.getUserIdentity();
		relayIdentityRefusal(() => requireSubjectFromIdentity(identity, { door }));

		const claims = {
			verifiedActor: args.verifiedActor,
			verifiedOrg: args.verifiedOrg,
		};
		// R-54: the service account is admitted on a verified claim only: an
		// operator-organisation agent, or the organisation it is served as. It is
		// judged before the row is read; a session is resolved after, as before (an
		// unknown job stays OKF_DURABLE_JOB_NOT_FOUND).
		const judgedFirst =
			claims.verifiedActor !== undefined ||
			claims.verifiedOrg !== undefined ||
			(await hasFleetStanding(ctx, door))
				? await withOrgScope(ctx, { refuseWithoutThrow: true })
				: undefined;
		if (judgedFirst !== undefined) {
			await requireClaimedCaller(ctx, judgedFirst, claims, door);
		}

		const progress = await ctx.db
			.query("okfDurableExportProgress")
			.withIndex("by_jobId", (q) => q.eq("jobId", args.jobId))
			.unique();
		if (progress === null) {
			throw new Error(
				`OKF_DURABLE_JOB_NOT_FOUND: no progress row for jobId="${args.jobId}".`,
			);
		}

		const transportScope =
			judgedFirst ?? (await withOrgScope(ctx, { refuseWithoutThrow: true }));
		await requireClaimedCaller(ctx, transportScope, claims, door);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			door,
		);

		// progress.namespace is the stored export namespace — reuse the exact
		// tenant-membership check startOkfBundleExportDurable already
		// enforces, never a second resolver.
		assertCanExportNamespaceV8(
			scope,
			progress.namespace,
			"okfBundleDurable:cancelOkfBundleExportDurable",
		);

		await ctx.runMutation(
			agentEngineComponents.agentEngine.engine.durableJob.cancel,
			{ jobId: args.jobId },
		);
		return null;
	},
});
