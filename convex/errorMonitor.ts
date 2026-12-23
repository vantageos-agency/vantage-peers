import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
// convex-strict-mode-doc-type-import-needed-when-refactoring-list-query-from-early-return-to-accumulator-post-filter
import type { Doc, Id } from "./_generated/dataModel";
import {
	internalMutation,
	internalQuery,
	type MutationCtx,
} from "./_generated/server";
import { buildAutoResolveNote } from "./errorMonitorAutoResolveNote";
import {
	bumpMonitorDrop,
	DEPLOY_POLL_CAP,
	FAILURE_CODE_RE,
	FAILURE_DEPLOYMENT_RE,
	FAILURE_STAGE_RE,
	MONITOR_DROP_PREFIX,
	type MonitorDropPredicate,
} from "./errorMonitorHealth";
import { computeRecurrenceDecision } from "./errorMonitorRecurrence";
import { ownerOfRepo } from "./githubOwnerBinding";
import { requireResolvedCaller, withOrgScope } from "./lib/auth";
import { requireFleetDoor, scopeWithFleetStanding } from "./lib/fleetStanding";
import { mutation, query } from "./lib/functions";
import { requireId } from "./lib/ids";
import { closeTrailingSegmentOnExit } from "./lib/taskClosureGate";
import {
	FLEET_ONLY_REFUSAL,
	resolveVerifiedOrgScope,
	verifiedOrgValidator,
} from "./lib/verifiedOrg";

// ─────────────────────────────────────────────────────────────────────────────
// Auth — fleet-internal surface, no per-org owner field
// (.claude/rules/authority-attached-to-anonymous-object.md)
//
// `monitoredDeployments` configures which Convex deployment the error-
// monitor cron polls fleet-wide — it has no `orgId`/owner field, and no
// client_org_mapping `scopes` entry exists for "manage error-monitor
// deployments". `addDeployment`/`removeDeployment` used to take NO
// identity check at all. Same closure as convex/issues.ts's
// `requireMasterScope` / convex/githubRepoMapping.ts's `requireMasterScope`
// (mirrors convex/orgRoster.ts's `getForAccessToken` idiom) — master-only,
// no org-scope fallback. Not re-exported/shared across files (each of the
// three sites in this fix defines its own file-local copy, same as the
// landed briefingNotes.ts/messages.ts pattern of file-local helpers) —
// avoids introducing a second cross-file resolver per the brief's "write no
// second resolver" instruction; this IS still the one identity layer
// (withOrgScope), just called from a small per-file wrapper.
// ─────────────────────────────────────────────────────────────────────────────

async function requireMasterScope(ctx: Parameters<typeof withOrgScope>[0]) {
	const scope = await withOrgScope(ctx);
	const standing = await scopeWithFleetStanding(
		ctx,
		scope,
		"errorMonitor:write",
	);
	if (!standing.isMaster) {
		throw new ConvexError(
			"RBAC_DENIED: this mutation requires master or service-account scope " +
				"— fleet error-monitor deployment config has no org-scoped write authority.",
		);
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Default number of recurrences required before a GitHub issue + IRP mission
 * is created for a detected error. This prevents transient one-shot errors
 * (schema migrations, brief network blips, warmup spikes) from flooding the
 * fleet queue.
 *
 * Day 76 doctrine mechanism 3: "any automation that creates work must resolve it."
 * Raising this threshold is the primary lever against false-positive cascades.
 * Per-deployment or per-errorLog overrides are supported via the
 * `recurrenceThreshold` field on the respective rows.
 */
export const DEFAULT_RECURRENCE_THRESHOLD = 3;

/**
 * Sliding window (ms) used by the auto-resolver to decide whether an error
 * has "stopped recurring". If `lastSeen` is older than NOW - this value,
 * the error is considered quiescent and its IRP mission can be auto-closed.
 */
export const AUTO_RESOLVE_QUIET_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours — rate-limit exception: this is a sliding-window quiescence detector (has this error stopped recurring?), not a per-caller throughput limiter; there is no numeric max-requests bound to declare here (R-23).

/**
 * Day 107 — 24h cross-tick re-raise window for the auto-IRP generator.
 *
 * When an errorLog row is hit AGAIN after this many ms have elapsed since
 * the previous `lastSeen`, AND the row already has `issueCreated=true`, the
 * upsert path re-arms the issue-creation gate and schedules a NEW
 * createGitHubIssue with `recurringEscalation=true`. The resulting mission
 * is tagged `[RECURRING 24h+ — root cause not fixed]` so the orchestrator
 * recognises it as an escalation, not a fresh report.
 *
 * Within this window, the existing `issueCreated` guard suppresses any
 * duplicate scheduling — that is the "cross-tick dedup" behaviour we are
 * preserving (and now have explicit test coverage for in
 * convex/__tests__/auto-irp-dedup-tuple.test.ts).
 *
 * Reference: fix-pattern m97cw4xf93qxgf3gg1f46fz4eh87xgfp.
 */
export const AUTO_IRP_24H_RERAISE_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Mission title prefix applied when `createGitHubIssue` is fired with
 * `recurringEscalation=true`. Surfaced verbatim so downstream parsers
 * (orchestrator dashboards, regex routers) can grep for this string.
 */
export const RECURRING_ESCALATION_TITLE_PREFIX =
	"[RECURRING 24h+ — root cause not fixed]";

// ─────────────────────────────────────────────────────────────────────────────
// Internal mutations (called from actions)
// ─────────────────────────────────────────────────────────────────────────────

export interface UpsertErrorArgs {
	hash: string;
	deployment: string;
	functionName: string;
	errorMessage: string;
	stackTrace?: string;
	githubRepo: string;
	orchestrator: string;
	recurrenceThreshold?: number;
}

/**
 * What an upsert decided about the GitHub issue: `null` = none is due,
 * otherwise one is, and `recurringEscalation` says whether it is the 24h+
 * escalation. Who FILES it is the caller's choice: `upsertError` schedules the
 * in-Convex action, `errorMonitorIngest:ingestPolled` hands it to the host.
 */
export interface UpsertIssueDecision {
	errorId: Id<"errorLogs">;
	issue: { recurringEscalation: boolean } | null;
}

/**
 * The bookkeeping of one detected error group: insert the row, or bump its
 * count and decide (threshold, dedup, measured re-raise) whether an issue is
 * due. Shared by both ways a batch of log entries reaches the monitor.
 */
export async function upsertErrorCore(
	ctx: MutationCtx,
	args: UpsertErrorArgs,
): Promise<UpsertIssueDecision> {
	const existing = await ctx.db
		.query("errorLogs")
		.withIndex("by_hash", (q) => q.eq("hash", args.hash))
		.unique();

	const now = Date.now();
	const threshold = args.recurrenceThreshold ?? DEFAULT_RECURRENCE_THRESHOLD;

	if (existing) {
		const newCount = existing.count + 1;
		const effectiveThreshold = existing.recurrenceThreshold ?? threshold;

		// Day 128 fix (issue #1088 fabricated incident) -- the RECURRING
		// escalation label is now only emitted from GENUINELY MEASURED
		// recurrence, never from group identity + a stale timestamp alone.
		// See convex/errorMonitorRecurrence.ts for the full rationale.
		const decision = computeRecurrenceDecision({
			now,
			previousLastSeen: existing.lastSeen,
			existingCount: existing.count,
			newCount,
			existingIssueCreated: existing.issueCreated === true,
			existingIssueNumber: existing.issueNumber,
			existingReRaiseBaselineCount: existing.reRaiseBaselineCount,
			effectiveThreshold,
			reraiseWindowMs: AUTO_IRP_24H_RERAISE_WINDOW_MS,
		});

		const patch: Partial<Doc<"errorLogs">> = {
			lastSeen: now,
			count: newCount,
			reRaiseBaselineCount: decision.nextReRaiseBaselineCount,
		};
		if (decision.isMeasuredReRaise) {
			// Re-arm the issue-creation gate so the next createGitHubIssue can
			// land. We do NOT touch irpMissionId or issueNumber so the
			// auto-resolver can still cascade-close the stale mission if needed.
			patch.issueCreated = false;
		}
		await ctx.db.patch(existing._id, patch);

		return {
			errorId: existing._id,
			issue: decision.shouldCreateIssue
				? { recurringEscalation: decision.isMeasuredReRaise }
				: null,
		};
	}

	// New error -- insert WITHOUT asking for issue creation yet. Issue creation
	// is deferred until count >= threshold (handled above on subsequent
	// upserts). This is the primary anti-flood gate: a single transient error
	// never produces a GitHub issue or IRP mission.
	const errorId = await ctx.db.insert("errorLogs", {
		hash: args.hash,
		deployment: args.deployment,
		functionName: args.functionName,
		errorMessage: args.errorMessage,
		stackTrace: args.stackTrace,
		firstSeen: now,
		lastSeen: now,
		count: 1,
		githubRepo: args.githubRepo,
		recurrenceThreshold: args.recurrenceThreshold,
		issueCreated: false,
	});
	return { errorId, issue: null };
}

export const upsertError = internalMutation({
	args: {
		hash: v.string(),
		deployment: v.string(),
		functionName: v.string(),
		errorMessage: v.string(),
		stackTrace: v.optional(v.string()),
		githubRepo: v.string(),
		orchestrator: v.string(),
		// Optional per-call threshold override. Falls back to
		// DEFAULT_RECURRENCE_THRESHOLD when absent.
		recurrenceThreshold: v.optional(v.number()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const { errorId, issue } = await upsertErrorCore(ctx, args);
		if (issue) {
			await ctx.scheduler.runAfter(
				0,
				internal.errorMonitorActions.createGitHubIssue,
				{
					errorId,
					githubRepo: args.githubRepo,
					functionName: args.functionName,
					errorMessage: args.errorMessage,
					stackTrace: args.stackTrace ?? "",
					deployment: args.deployment,
					orchestrator: args.orchestrator,
					recurringEscalation: issue.recurringEscalation,
				},
			);
		}
		return null;
	},
});

export const updateCursor = internalMutation({
	args: {
		deploymentName: v.string(),
		cursor: v.number(),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const dep = await ctx.db
			.query("monitoredDeployments")
			.withIndex("by_name", (q) => q.eq("name", args.deploymentName))
			.unique();
		if (dep) {
			await ctx.db.patch(dep._id, { lastCursor: args.cursor });
		}
		return null;
	},
});

/**
 * Corrects the repository name of one monitored deployment (a repository that
 * moved to another owner). Internal: no client can call it, only a holder of
 * the deployment's admin key. `addDeployment` is not used for this because it
 * selects the row by name, rewrites every field and switches the row on.
 *
 * The row is selected by its ID and only `githubRepo` is written. The caller
 * states the repository it expects to replace, so a stale command is refused.
 */
export const setDeploymentRepo = internalMutation({
	args: {
		deploymentId: v.id("monitoredDeployments"),
		expectedRepo: v.string(),
		githubRepo: v.string(),
	},
	returns: v.object({ before: v.string(), after: v.string() }),
	handler: async (ctx, args) => {
		const door = "errorMonitor:setDeploymentRepo";
		if (ownerOfRepo(args.githubRepo) === null) {
			throw new ConvexError(
				`INVALID_REPO: githubRepo must be "owner/name": ${JSON.stringify({ door, githubRepo: args.githubRepo })}`,
			);
		}
		const dep = await ctx.db.get(args.deploymentId);
		if (dep === null) {
			throw new ConvexError(
				`DEPLOYMENT_NOT_FOUND: no monitored deployment has this ID: ${JSON.stringify({ door, deploymentId: args.deploymentId })}`,
			);
		}
		if (dep.githubRepo !== args.expectedRepo) {
			throw new ConvexError(
				`DEPLOYMENT_REPO_MISMATCH: the row does not hold the expected repository, nothing was changed: ${JSON.stringify({ door, deploymentId: args.deploymentId, expectedRepo: args.expectedRepo, currentRepo: dep.githubRepo })}`,
			);
		}
		await ctx.db.patch(dep._id, { githubRepo: args.githubRepo });
		return { before: dep.githubRepo, after: args.githubRepo };
	},
});

export const linkIssue = internalMutation({
	args: {
		errorId: v.id("errorLogs"),
		issueNumber: v.number(),
		githubRepo: v.string(),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// Issue dedup fix — APPEND to issueHistory rather than only
		// overwriting `issueNumber`. Before this, each re-link erased the
		// previous pointer, so a row that had spawned four issues (#1121,
		// #1167, #1237, #1262 for hash `detbs8`) could only ever name the
		// last one. `issueNumber` still tracks the current/most-recent
		// issue — nothing downstream that reads it changes.
		const existing = await ctx.db.get(args.errorId);
		const priorHistory = existing?.issueHistory ?? [];
		await ctx.db.patch(args.errorId, {
			issueNumber: args.issueNumber,
			githubRepo: args.githubRepo,
			issueCreated: true,
			issueHistory: [
				...priorHistory,
				{ issueNumber: args.issueNumber, linkedAt: Date.now() },
			],
		});
		return null;
	},
});

/**
 * Called from the GitHub webhook handler (http.ts) after it creates the
 * auto-IRP mission. Stores the mission ID on the errorLog so the auto-resolver
 * can cascade-close it when the error stops recurring.
 */
export const linkIrpMission = internalMutation({
	args: {
		errorId: v.id("errorLogs"),
		missionId: v.id("missions"),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		await ctx.db.patch(args.errorId, {
			irpMissionId: args.missionId,
		});
		return null;
	},
});

/**
 * Variant used from http.ts webhook handler: looks up the errorLog by
 * (githubRepo, issueNumber) instead of by ID. Called after the webhook
 * creates an IRP mission for an [Auto]-prefixed issue.
 */
export const linkIrpMissionByIssueNumber = internalMutation({
	args: {
		issueNumber: v.number(),
		githubRepo: v.string(),
		missionId: v.id("missions"),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// Find the errorLog that was linked to this GH issue number + repo.
		// Multiple rows could theoretically share an issueNumber if two errorLogs
		// from different deployments happened to produce the same GH issue number —
		// unlikely but we take the first match that has the correct repo.
		const candidates = await ctx.db
			.query("errorLogs")
			.withIndex("by_issue_number", (q) =>
				q.eq("issueNumber", args.issueNumber),
			)
			.take(10);

		const matching = candidates.find((r) => r.githubRepo === args.githubRepo);
		if (matching) {
			await ctx.db.patch(matching._id, {
				irpMissionId: args.missionId,
			});
		}
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Internal queries (called from actions)
// ─────────────────────────────────────────────────────────────────────────────

export const listActiveDeployments = internalQuery({
	args: {},
	returns: v.array(
		v.object({
			_id: v.id("monitoredDeployments"),
			_creationTime: v.number(),
			name: v.string(),
			deploymentUrl: v.string(),
			deployKeyEnvVar: v.string(),
			githubRepo: v.string(),
			orchestrator: v.string(),
			active: v.boolean(),
			lastCursor: v.optional(v.number()),
			createdAt: v.number(),
		}),
	),
	handler: async (ctx) => {
		return await ctx.db
			.query("monitoredDeployments")
			.withIndex("by_active", (q) => q.eq("active", true))
			// One row beyond the poll cap: the caller can SEE that deployments
			// beyond the cap exist and record the overflow instead of dropping it.
			.take(DEPLOY_POLL_CAP + 1);
	},
});

/**
 * Names of the deployments `listActiveDeployments` does not return, so the poll
 * can count each skip (`deployment-inactive-skipped`). Names only; bounded.
 */
export const listInactiveDeploymentNames = internalQuery({
	args: {},
	returns: v.array(v.string()),
	handler: async (ctx) => {
		const rows = await ctx.db
			.query("monitoredDeployments")
			.withIndex("by_active", (q) => q.eq("active", false))
			.take(DEPLOY_POLL_CAP + 1);
		return rows.map((r) => r.name);
	},
});

/**
 * The row the host poller reads before it polls, keyed by the row ID it was
 * configured with: where to fetch, which repo to file in, which cursor to
 * resume from. Never the key variable name's value
 * (there is none here), never a credential. Internal only.
 */
export const getDeploymentForHostPoll = internalQuery({
	args: { id: v.id("monitoredDeployments") },
	returns: v.union(
		v.null(),
		v.object({
			name: v.string(),
			deploymentUrl: v.string(),
			githubRepo: v.string(),
			orchestrator: v.string(),
			lastCursor: v.optional(v.number()),
		}),
	),
	handler: async (ctx, args) => {
		const row = await ctx.db.get(args.id);
		if (!row) return null;
		return {
			name: row.name,
			deploymentUrl: row.deploymentUrl,
			githubRepo: row.githubRepo,
			orchestrator: row.orchestrator,
			lastCursor: row.lastCursor,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Monitor health — durable record of every stop of the poll/issue/resolve loop
// ─────────────────────────────────────────────────────────────────────────────
// Rows live in `errorMonitorConfig` (fleet-internal key/value, no tenant
// column, no schema change):
//   monitorFailure:<deployment>:<code>  value [deployment, stage, count]  updatedAt = last occurrence
//   monitorPollOk:<deployment>          value [deployment]                updatedAt = last clean poll
//   monitorDrop:<deployment>:<predicate> value [deployment, predicate, count] updatedAt = last drop
// The record carries codes and names only — never a secret, an exception
// message, or a value taken from the logs.

const MONITOR_FAILURE_PREFIX = "monitorFailure:";
const MONITOR_POLL_OK_PREFIX = "monitorPollOk:";
const MONITOR_HEALTH_READ_CAP = 500;

export const recordMonitorFailure = internalMutation({
	args: {
		deployment: v.string(),
		stage: v.string(),
		code: v.string(),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// Closed patterns: a caller cannot smuggle free text into the record.
		if (
			!FAILURE_CODE_RE.test(args.code) ||
			!FAILURE_STAGE_RE.test(args.stage) ||
			!FAILURE_DEPLOYMENT_RE.test(args.deployment)
		) {
			throw new ConvexError(
				"MONITOR_FAILURE_INVALID: code, stage and deployment must match their closed patterns",
			);
		}
		const key = `${MONITOR_FAILURE_PREFIX}${args.deployment}:${args.code}`;
		const now = Date.now();
		const existing = await ctx.db
			.query("errorMonitorConfig")
			.withIndex("by_key", (q) => q.eq("key", key))
			.unique();
		if (existing) {
			const prior = Number.parseInt(existing.value[2] ?? "0", 10);
			await ctx.db.patch(existing._id, {
				value: [
					args.deployment,
					args.stage,
					String((Number.isFinite(prior) ? prior : 0) + 1),
				],
				updatedAt: now,
			});
		} else {
			await ctx.db.insert("errorMonitorConfig", {
				key,
				value: [args.deployment, args.stage, "1"],
				updatedAt: now,
			});
		}
		return null;
	},
});

export const recordMonitorDrop = internalMutation({
	args: {
		deployment: v.string(),
		predicate: v.string(),
		by: v.optional(v.number()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// The closed-pattern check lives in bumpMonitorDrop; it throws before any write.
		await bumpMonitorDrop(ctx.db, {
			deployment: args.deployment,
			predicate: args.predicate as MonitorDropPredicate,
			by: args.by,
		});
		return null;
	},
});

export const recordPollOk = internalMutation({
	args: { deployment: v.string() },
	returns: v.null(),
	handler: async (ctx, args) => {
		if (!FAILURE_DEPLOYMENT_RE.test(args.deployment)) {
			throw new ConvexError(
				"MONITOR_FAILURE_INVALID: deployment must match its closed pattern",
			);
		}
		const key = `${MONITOR_POLL_OK_PREFIX}${args.deployment}`;
		const existing = await ctx.db
			.query("errorMonitorConfig")
			.withIndex("by_key", (q) => q.eq("key", key))
			.unique();
		if (existing) {
			await ctx.db.patch(existing._id, { updatedAt: Date.now() });
		} else {
			await ctx.db.insert("errorMonitorConfig", {
				key,
				value: [args.deployment],
				updatedAt: Date.now(),
			});
		}
		return null;
	},
});

export const listMonitorHealth = internalQuery({
	args: {},
	returns: v.object({
		failures: v.array(
			v.object({
				deployment: v.string(),
				stage: v.string(),
				code: v.string(),
				count: v.number(),
				at: v.number(),
			}),
		),
		pollOk: v.array(v.object({ deployment: v.string(), at: v.number() })),
		// Additive: the deliberate drops, counted per deployment and predicate.
		drops: v.optional(
			v.array(
				v.object({
					deployment: v.string(),
					predicate: v.string(),
					count: v.number(),
					at: v.number(),
				}),
			),
		),
	}),
	handler: async (ctx) => {
		// ';' is the character after ':' — the half-open range is the prefix.
		const failureRows = await ctx.db
			.query("errorMonitorConfig")
			.withIndex("by_key", (q) =>
				q.gte("key", MONITOR_FAILURE_PREFIX).lt("key", "monitorFailure;"),
			)
			.take(MONITOR_HEALTH_READ_CAP);
		const okRows = await ctx.db
			.query("errorMonitorConfig")
			.withIndex("by_key", (q) =>
				q.gte("key", MONITOR_POLL_OK_PREFIX).lt("key", "monitorPollOk;"),
			)
			.take(MONITOR_HEALTH_READ_CAP);
		const dropRows = await ctx.db
			.query("errorMonitorConfig")
			.withIndex("by_key", (q) =>
				q.gte("key", MONITOR_DROP_PREFIX).lt("key", "monitorDrop;"),
			)
			.take(MONITOR_HEALTH_READ_CAP);
		return {
			drops: dropRows.map((r) => {
				const count = Number.parseInt(r.value[2] ?? "1", 10);
				return {
					deployment: r.value[0] ?? "unknown",
					predicate: r.value[1] ?? "unknown",
					count: Number.isFinite(count) ? count : 1,
					at: r.updatedAt,
				};
			}),
			failures: failureRows.map((r) => {
				const count = Number.parseInt(r.value[2] ?? "1", 10);
				return {
					deployment: r.value[0] ?? "unknown",
					stage: r.value[1] ?? "unknown",
					code: r.key.slice(r.key.lastIndexOf(":") + 1),
					count: Number.isFinite(count) ? count : 1,
					at: r.updatedAt,
				};
			}),
			pollOk: okRows.map((r) => ({
				deployment: r.value[0] ?? "unknown",
				at: r.updatedAt,
			})),
		};
	},
});

/**
 * Issue dedup fix — reads a single errorLog row by ID so `createGitHubIssue`
 * (a node-runtime action, `errorMonitorActions.ts`) can check whether the
 * row already carries a linked GH issue number before deciding to POST a
 * new one. Internal (not a client-facing tool) — server-to-server only.
 */
export const getErrorLogById = internalQuery({
	args: { errorId: v.id("errorLogs") },
	returns: v.union(
		v.object({
			_id: v.id("errorLogs"),
			_creationTime: v.number(),
			hash: v.string(),
			deployment: v.string(),
			functionName: v.string(),
			errorMessage: v.string(),
			stackTrace: v.optional(v.string()),
			firstSeen: v.number(),
			lastSeen: v.number(),
			count: v.number(),
			issueNumber: v.optional(v.number()),
			githubRepo: v.optional(v.string()),
			issueCreated: v.optional(v.boolean()),
			irpMissionId: v.optional(v.id("missions")),
			autoResolved: v.optional(v.boolean()),
			recurrenceThreshold: v.optional(v.number()),
			reRaiseBaselineCount: v.optional(v.number()),
			issueHistory: v.optional(
				v.array(
					v.object({
						issueNumber: v.number(),
						linkedAt: v.number(),
					}),
				),
			),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		return await ctx.db.get(args.errorId);
	},
});

/**
 * Returns errorLog rows that have had a GH issue + IRP mission created but
 * whose error has gone quiet (lastSeen older than quietWindowMs) and whose
 * mission has NOT yet been auto-resolved. The auto-resolver cron iterates
 * these and closes the mission + tasks + GH issue.
 *
 * Uses the by_issue_created index to avoid a full table scan.
 */
export const listStaleAutoIrp = internalQuery({
	args: {
		quietWindowMs: v.number(),
		limit: v.optional(v.number()),
	},
	returns: v.array(
		v.object({
			_id: v.id("errorLogs"),
			_creationTime: v.number(),
			hash: v.string(),
			deployment: v.string(),
			functionName: v.string(),
			errorMessage: v.string(),
			firstSeen: v.number(),
			lastSeen: v.number(),
			count: v.number(),
			issueNumber: v.optional(v.number()),
			githubRepo: v.optional(v.string()),
			issueCreated: v.optional(v.boolean()),
			irpMissionId: v.optional(v.id("missions")),
			autoResolved: v.optional(v.boolean()),
			recurrenceThreshold: v.optional(v.number()),
			stackTrace: v.optional(v.string()),
			reRaiseBaselineCount: v.optional(v.number()),
			issueHistory: v.optional(
				v.array(
					v.object({
						issueNumber: v.number(),
						linkedAt: v.number(),
					}),
				),
			),
		}),
	),
	handler: async (ctx, args) => {
		const cutoff = Date.now() - args.quietWindowMs;
		const limit = args.limit ?? 50;
		// Query rows where issueCreated = true, ordered by lastSeen ascending
		// so the oldest (most likely to be quiet) come first.
		const candidates = await ctx.db
			.query("errorLogs")
			.withIndex("by_issue_created", (q) => q.eq("issueCreated", true))
			.order("asc")
			.take(limit * 3); // over-fetch; we filter by lastSeen and autoResolved

		return candidates
			.filter(
				(row) =>
					row.lastSeen <= cutoff &&
					!row.autoResolved &&
					row.irpMissionId != null,
			)
			.slice(0, limit);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// resolveStaleIrpMission — cascade-close one mission + its tasks
// ─────────────────────────────────────────────────────────────────────────────
// Lives in this file (not in errorMonitorAutoResolver.ts which is "use node")
// so it can be called from both the action and from unit tests without loading
// the Node.js runtime.

export const resolveStaleIrpMission = internalMutation({
	args: {
		errorLogId: v.id("errorLogs"),
		missionId: v.id("missions"),
	},
	returns: v.object({
		tasksClosedCount: v.number(),
		missionClosed: v.boolean(),
	}),
	handler: async (ctx, args) => {
		// 1. Cascade-close all open tasks for this mission
		const todoTasks = await ctx.db
			.query("tasks")
			.withIndex("by_mission", (q) =>
				q.eq("missionId", args.missionId).eq("status", "todo"),
			)
			.take(100);

		const inProgressTasks = await ctx.db
			.query("tasks")
			.withIndex("by_mission", (q) =>
				q.eq("missionId", args.missionId).eq("status", "in_progress"),
			)
			.take(100);

		const allOpenTasks = [...todoTasks, ...inProgressTasks];
		const now = Date.now();
		const errorLog = await ctx.db.get(args.errorLogId);
		const note = buildAutoResolveNote(errorLog?.lastSeen ?? now);

		for (const task of allOpenTasks) {
			const closedSegmentsOnAutoResolve = closeTrailingSegmentOnExit(
				task,
				task.status,
				"done",
				now,
			);
			await ctx.db.patch(task._id, {
				status: "done",
				// No completionOutcome: an error that merely stopped recurring has
				// not been shown to be fixed, so no "succeeded" is asserted
				// (operator ruling 2026-11-28). The note states what was observed.
				completionNote: note,
				completedAt: now,
				updatedAt: now,
				// Leaving the open set clears the explicit queue position.
				queueRank: undefined,
				...(closedSegmentsOnAutoResolve !== undefined
					? { workSegments: closedSegmentsOnAutoResolve }
					: {}),
			});
		}

		// 2. Close the mission
		const mission = await ctx.db.get(args.missionId);
		const wasOpen = mission != null && mission.status !== "complete";
		if (wasOpen) {
			await ctx.db.patch(args.missionId, {
				status: "complete",
				updatedAt: now,
			});
		}

		// 3. Mark errorLog as auto-resolved
		await ctx.db.patch(args.errorLogId, {
			autoResolved: true,
		});

		return {
			tasksClosedCount: allOpenTasks.length,
			missionClosed: wasOpen,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Public mutations (MCP tools)
// ─────────────────────────────────────────────────────────────────────────────

export const addDeployment = mutation({
	args: {
		name: v.string(),
		deploymentUrl: v.string(),
		deployKeyEnvVar: v.string(),
		githubRepo: v.string(),
		orchestrator: v.string(),
	},
	returns: v.id("monitoredDeployments"),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("errorMonitor:addDeployment", …) at mcp-server/src/tools.ts:9353 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireMasterScope(ctx);
		const existing = await ctx.db
			.query("monitoredDeployments")
			.withIndex("by_name", (q) => q.eq("name", args.name))
			.unique();
		if (existing) {
			await ctx.db.patch(existing._id, {
				deploymentUrl: args.deploymentUrl,
				deployKeyEnvVar: args.deployKeyEnvVar,
				githubRepo: args.githubRepo,
				orchestrator: args.orchestrator,
				active: true,
			});
			return existing._id;
		}
		return await ctx.db.insert("monitoredDeployments", {
			...args,
			active: true,
			createdAt: Date.now(),
		});
	},
});

export const removeDeployment = mutation({
	args: { name: v.string() },
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("errorMonitor:removeDeployment", …) at mcp-server/src/tools.ts:9506 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireMasterScope(ctx);
		const dep = await ctx.db
			.query("monitoredDeployments")
			.withIndex("by_name", (q) => q.eq("name", args.name))
			.unique();
		if (dep) {
			await ctx.db.patch(dep._id, { active: false });
		}
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Public queries (MCP tools)
// ─────────────────────────────────────────────────────────────────────────────

export const listDeployments = query({
	args: {},
	returns: v.array(
		v.object({
			_id: v.id("monitoredDeployments"),
			_creationTime: v.number(),
			name: v.string(),
			deploymentUrl: v.string(),
			deployKeyEnvVar: v.string(),
			githubRepo: v.string(),
			orchestrator: v.string(),
			active: v.boolean(),
			lastCursor: v.optional(v.number()),
			createdAt: v.number(),
		}),
	),
	handler: async (ctx) => {
		// GATE — fleet master only, resolved BEFORE any row is read. `monitoredDeployments`
		// carries no orgId/tenant column (fleet-internal), so there is no per-org
		// slice to scope a member to: serving any member would serve every
		// tenant's rows. Same helper and code as `issues:listByStatus`.
		// isolation-contract: no reactive subscriber. Enumerated by command
		// against vantage-peers-dashboard:
		//   grep -rn "api\.errorMonitor\." --include=*.tsx --include=*.ts \
		//     app components hooks lib contexts providers  -> 0 hits
		// The only reader is the MCP tool (one-shot query, service account).
		// See .claude/rules/refusal-is-distinguishable-from-absence.md.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		await requireFleetDoor(ctx, scope, "errorMonitor:listDeployments", {
			alsoRefusePreOrg: true,
			masterOnly: true,
			operatorHumanMayRead: true,
		});
		return await ctx.db
			.query("monitoredDeployments")
			.withIndex("by_active", (q) => q.eq("active", true))
			.take(50);
	},
});

// PR #635 wide-scan-cap pattern (see convex/tasks.ts TASK_LIST_SCAN_CAP,
// convex/profiles.ts PROFILES_LIST_SCAN_CAP, lot 1 mission k574p02m). When
// paginating via `createdBefore`, the post-take filter only finds rows
// older than the cursor if the FETCH is wide enough to include them —
// mission k574p02m DEFECT 2, lot 2.
export const ERROR_MONITOR_LIST_ERRORS_SCAN_CAP = 2000;

export const listErrors = query({
	args: {
		fields: v.optional(v.union(v.literal("lite"), v.literal("full"))), // v2.4.12 accept (no-op for now) — closes ArgumentValidationError from MCP wrappers passing fields
		deployment: v.optional(v.string()),
		limit: v.optional(v.number()),
		// S3.3 B8 follow-up batch 2 — cursor paging anchor (newest-first).
		createdBefore: v.optional(v.number()),
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer (convex/lib/verifiedOrg.ts). `errorLogs` is the fleet's own table: a claim naming a client
		// organisation is answered as that organisation's member is, the typed
		// empty list. Absent =
		// unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.array(
		v.object({
			_id: v.id("errorLogs"),
			_creationTime: v.number(),
			hash: v.string(),
			deployment: v.string(),
			functionName: v.string(),
			errorMessage: v.string(),
			stackTrace: v.optional(v.string()),
			firstSeen: v.number(),
			lastSeen: v.number(),
			count: v.number(),
			issueNumber: v.optional(v.number()),
			githubRepo: v.optional(v.string()),
			issueCreated: v.optional(v.boolean()),
			irpMissionId: v.optional(v.id("missions")),
			autoResolved: v.optional(v.boolean()),
			recurrenceThreshold: v.optional(v.number()),
			reRaiseBaselineCount: v.optional(v.number()),
			issueHistory: v.optional(
				v.array(
					v.object({
						issueNumber: v.number(),
						linkedAt: v.number(),
					}),
				),
			),
		}),
	),
	handler: async (ctx, args) => {
		// THE DECISION, WRITTEN DOWN — this one needed a named caller, not a
		// reflex guard, because error payloads leak the SHAPE of everything else.
		//
		// WHAT WAS MEASURED. Against LIVE production at commit bd8c60e9 this query
		// returned 50 `errorLogs` rows to a caller presenting NO CREDENTIAL AT
		// ALL. Each row carries `functionName`, `errorMessage` and `stackTrace`
		// from the fleet's own deployments — an index of internal function names
		// and failure modes, i.e. a map of every other surface worth probing.
		//
		// THE FLEET MONITORING CALLER, NAMED. The only real consumer is the
		// `error_monitor_list` MCP tool at mcp-server/src/tools.ts:9372
		// (`convex.query("errorMonitor:listErrors")`). It is NOT broken by this
		// guard and needs no internal rewire: every /mcp request attaches an
		// identity via `selectConvexClientForRequest`
		// (mcp-server/src/authenticatedConvexClient.ts) — the MCP server's own
		// Clerk SERVICE-ACCOUNT identity for master/OAuth paths, which
		// withOrgScope's by-id carve-out resolves to isMaster=true. The
		// error-monitor cron itself never comes through here; it reads
		// `internal.errorMonitor.*`. A Clerk-ORG tenant calling that same MCP tool
		// with its own JWT now gets an empty list, which is the correct outcome:
		// `errorLogs` has no orgId column and the deployments it describes are the
		// fleet's, never a tenant's.
		//
		// So, as with `addDeployment`/`removeDeployment` above
		// (`requireMasterScope`), the read admits exactly what the write admits.
		// REFUSAL SHAPE — typed empty, never a throw: reactively-subscribed public
		// READ, and a throw crashes the subscriber's render (R-50/R-51).
		//
		// REFUSAL SHAPE, CORRECTED (task k177hpz3cx9bb842tc9201wf118f94sa). The
		// paragraph above reasoned correctly about R-50 and then drew the wrong
		// conclusion for the ANONYMOUS pole. A caller with no credential at all
		// has no mounted render for a throw to crash: the only subscribing
		// consumer of this backend is the vantage-peers-dashboard Next.js app,
		// every route of which sits behind `clerkMiddleware`, so no `useQuery`
		// subscription is ever established without a Clerk session. Returning an
		// empty SUCCESS to that caller is the defect — "you may not" and "there is
		// nothing" come out as identical bytes, and a guard reading this door
		// cannot tell a refusal from an absence. `missions:list` has raised
		// RBAC_DENIED at this same pole in production all along while being
		// reactively subscribed (components/missions/mission-board.tsx:25).
		// See `.claude/rules/refusal-is-distinguishable-from-absence.md`.
		// isolation-contract: no reactive subscriber. Enumerated by command against
		// the only subscribing consumer (vantage-peers-dashboard):
		//   grep -rn "api\.errorMonitor\." --include=*.tsx app components hooks lib → 0 hits.
		// So `alsoRefusePreOrg` is safe: there is no mounted render for the
		// signed-in-but-not-yet-onboarded caller's throw to crash, and that caller
		// must not be handed a fabricated absence either.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const clientClaim = await resolveVerifiedOrgScope(
			ctx,
			scope,
			args.verifiedOrg,
			"errorMonitor:listErrors",
			true,
		);
		const fleet = await requireFleetDoor(
			ctx,
			scope,
			"errorMonitor:listErrors",
			{
				alsoRefusePreOrg: true,
				operatorHumanMayRead: true,
			},
		);
		if (!fleet || clientClaim !== undefined) return [];

		const limit = args.limit ?? 50;
		const deployment = args.deployment;
		const needsWideScan = args.createdBefore !== undefined;
		const fetchCap = needsWideScan
			? ERROR_MONITOR_LIST_ERRORS_SCAN_CAP + 1
			: limit;
		let rows: Doc<"errorLogs">[];
		if (deployment) {
			rows = await ctx.db
				.query("errorLogs")
				.withIndex("by_deployment", (q) => q.eq("deployment", deployment))
				.order("desc")
				.take(fetchCap);
		} else {
			rows = await ctx.db.query("errorLogs").order("desc").take(fetchCap);
		}
		if (args.createdBefore !== undefined) {
			const before = args.createdBefore;
			rows = rows.filter((r) => r._creationTime < before);
		}
		return rows.slice(0, limit);
	},
});

export const getError = query({
	args: {
		errorId: v.string(),
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer (convex/lib/verifiedOrg.ts). `errorLogs` is the fleet's own table: a claim naming a client
		// organisation is refused as that organisation's member is (RBAC_DENIED
		// not-fleet-master). Absent =
		// unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.union(
		v.object({
			_id: v.id("errorLogs"),
			_creationTime: v.number(),
			hash: v.string(),
			deployment: v.string(),
			functionName: v.string(),
			errorMessage: v.string(),
			stackTrace: v.optional(v.string()),
			firstSeen: v.number(),
			lastSeen: v.number(),
			count: v.number(),
			issueNumber: v.optional(v.number()),
			githubRepo: v.optional(v.string()),
			issueCreated: v.optional(v.boolean()),
			irpMissionId: v.optional(v.id("missions")),
			autoResolved: v.optional(v.boolean()),
			recurrenceThreshold: v.optional(v.number()),
			reRaiseBaselineCount: v.optional(v.number()),
			issueHistory: v.optional(
				v.array(
					v.object({
						issueNumber: v.number(),
						linkedAt: v.number(),
					}),
				),
			),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		// GATE — fleet master only, resolved BEFORE any row is read. `errorLogs`
		// carries no orgId/tenant column (fleet-internal), so there is no per-org
		// slice to scope a member to: serving any member would serve every
		// tenant's rows. Same helper and code as `issues:listByStatus`.
		// isolation-contract: no reactive subscriber. Enumerated by command
		// against vantage-peers-dashboard:
		//   grep -rn "api\.errorMonitor\." --include=*.tsx --include=*.ts \
		//     app components hooks lib contexts providers  -> 0 hits
		// The only reader is the MCP tool (one-shot query, service account).
		// See .claude/rules/refusal-is-distinguishable-from-absence.md.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const clientClaim = await resolveVerifiedOrgScope(
			ctx,
			scope,
			args.verifiedOrg,
			"errorMonitor:getError",
			true,
		);
		if (clientClaim !== undefined) {
			requireResolvedCaller(
				clientClaim,
				"errorMonitor:getError",
				FLEET_ONLY_REFUSAL,
			);
		}
		await requireFleetDoor(ctx, scope, "errorMonitor:getError", {
			alsoRefusePreOrg: true,
			masterOnly: true,
			operatorHumanMayRead: true,
		});
		const errorId = requireId(
			ctx,
			"errorLogs",
			args.errorId,
			"errorId",
			"Use the full 32-char errorId returned when the error log was listed.",
		);
		return await ctx.db.get(errorId);
	},
});
