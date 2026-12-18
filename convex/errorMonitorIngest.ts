// ─────────────────────────────────────────────────────────────────────────────
// errorMonitorIngest -- the backend half of the HOST error-monitor poller
// ─────────────────────────────────────────────────────────────────────────────
// Operator ruling (Pi, 2026-11-29): the log fetch and the GitHub filing leave
// the backend and run as a host process (`scripts/error-monitor-host-poll.mjs`)
// under `infisical run`; the production environment carries neither
// credential. What stays here is the bookkeeping, as INTERNAL functions only
// (no public door):
//
//   ingestPolled   entries the host fetched -> the same processing the
//                  in-backend poll action does (filters, grouping, thresholds,
//                  dedup, loud-failure records, cursor), returning the
//                  shape-only issue CANDIDATES the host must file.
//   linking        the host records a filed issue with the existing
//                  `errorMonitor:linkIssue`; nothing new is needed.
//
// The in-backend path (`pollDeploymentLogs`, rows with active=true) is
// unchanged; grouping and the per-group decision are shared through
// `errorMonitorPollPlan.ts`, the upsert through `upsertErrorCore`.
// ─────────────────────────────────────────────────────────────────────────────

import { type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import {
	RECURRING_ESCALATION_TITLE_PREFIX,
	upsertErrorCore,
} from "./errorMonitor";
import { isDeployWindowActive } from "./errorMonitorDeployWindow";
import {
	deserializeRule,
	type FilterRule,
	isTransientErrorMessage,
} from "./errorMonitorFilters";
import {
	recordMonitorDropInMutation,
	reportMonitorFailure,
	skipPredicate,
} from "./errorMonitorHealth";
import { shapeIssue } from "./errorMonitorIssueShape";
import { isKillSwitchActive } from "./errorMonitorKillSwitch";
import { planFailureGroups, storedStackTrace } from "./errorMonitorPollPlan";

const polledEntryValidator = v.object({
	kind: v.optional(v.string()),
	identifier: v.optional(v.string()),
	success: v.optional(v.union(v.boolean(), v.null())),
	error: v.optional(v.union(v.string(), v.null())),
	error_message: v.optional(v.string()),
	logLines: v.optional(v.array(v.string())),
	timestamp: v.optional(v.number()),
});

const candidateValidator = v.object({
	errorId: v.id("errorLogs"),
	githubRepo: v.string(),
	title: v.string(),
	body: v.string(),
	labels: v.array(v.string()),
	count: v.number(),
	recurringEscalation: v.boolean(),
	// Set when the row already names an issue: the host checks it is still
	// open and comments on it instead of filing a duplicate.
	existingIssueNumber: v.optional(v.number()),
});

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

type PolledEntry = Infer<typeof polledEntryValidator>;

interface IssueCandidate {
	errorId: Id<"errorLogs">;
	githubRepo: string;
	title: string;
	body: string;
	labels: string[];
	count: number;
	recurringEscalation: boolean;
	existingIssueNumber?: number;
}

export const ingestPolled = internalMutation({
	args: {
		// The row the host poller was configured with. Name, repo and
		// orchestrator come from the row, never from the caller.
		deploymentId: v.id("monitoredDeployments"),
		entries: v.array(polledEntryValidator),
		// Present only on the LAST batch of a poll: it advances the cursor and
		// records the recovery marker. Earlier batches only process entries.
		cursor: v.optional(v.number()),
	},
	returns: v.object({
		candidates: v.array(candidateValidator),
		failed: v.boolean(),
	}),
	handler: async (ctx, args) => {
		const deployment = await ctx.db.get(args.deploymentId);
		if (deployment === null) {
			console.error(
				"[ErrorMonitor] FAILURE DEPLOYMENT_ROW_MISSING stage=poll:row",
			);
			return { candidates: [], failed: true };
		}
		return await ingestForDeployment(ctx, deployment._id, {
			deploymentName: deployment.name,
			githubRepo: deployment.githubRepo,
			orchestrator: deployment.orchestrator,
			entries: args.entries,
			cursor: args.cursor,
		});
	},
});

async function ingestForDeployment(
	ctx: MutationCtx,
	deploymentId: Id<"monitoredDeployments">,
	args: {
		deploymentName: string;
		githubRepo: string;
		orchestrator: string;
		entries: PolledEntry[];
		cursor: number | undefined;
	},
): Promise<{ candidates: IssueCandidate[]; failed: boolean }> {
	let failed = false;
	const report = async (stage: string, code: string): Promise<void> => {
		failed = true;
		await reportMonitorFailure(ctx, {
			deployment: args.deploymentName,
			stage,
			code,
		});
	};

	// Same kill switch as `pollAllDeployments`: nothing is processed and the
	// cursor stays, so the window is read again once the switch is off.
	if (isKillSwitchActive()) {
		await report("poll:kill-switch", "KILL_SWITCH_ACTIVE");
		return { candidates: [], failed };
	}

	const rawRules = await ctx.runQuery(
		internal.errorMonitorFilters.loadActiveRules,
		{},
	);
	const filterRules: FilterRule[] = rawRules.map(deserializeRule);

	let deployWindowSuppressed = false;
	const candidates: IssueCandidate[] = [];

	for (const plan of planFailureGroups(args.entries, filterRules)) {
		const { hash, functionName, errorMessage, logLines, action } = plan;

		if (
			(action.kind === "skip" || action.kind === "log-only") &&
			action.ruleId
		) {
			await ctx.runMutation(internal.errorMonitorFilters.incrementRuleMatch, {
				ruleId: action.ruleId as Id<"errorMonitorFilterRules">,
			});
		}
		if (action.kind === "skip") {
			await recordMonitorDropInMutation(ctx.db, {
				deployment: args.deploymentName,
				predicate: skipPredicate(action),
			});
			continue;
		}
		if (action.kind === "log-only") {
			console.log(
				`[ErrorMonitor] log-only filter (${action.reason}) -- ${functionName}`,
			);
			await recordMonitorDropInMutation(ctx.db, {
				deployment: args.deploymentName,
				predicate: "filter-log-only",
			});
			continue;
		}
		if (action.kind === "working-refusal") {
			console.log(
				`[ErrorMonitor] working refusal (${action.reason}) -- ${functionName}`,
			);
			await recordMonitorDropInMutation(ctx.db, {
				deployment: args.deploymentName,
				predicate: "working-refusal",
			});
			continue;
		}
		if (isDeployWindowActive(Date.now())) {
			deployWindowSuppressed = true;
			continue;
		}

		// What the row stores is also what the issue is shaped from, exactly as
		// the scheduled `createGitHubIssue` receives it.
		const storedMessage = errorMessage.slice(0, 500);
		const storedStack = storedStackTrace(logLines);
		const { errorId, issue } = await upsertErrorCore(ctx, {
			hash,
			deployment: args.deploymentName,
			functionName,
			errorMessage: storedMessage,
			stackTrace: storedStack,
			githubRepo: args.githubRepo,
			orchestrator: args.orchestrator,
		});
		if (!issue) continue;

		// The guards `createGitHubIssue` applies before it files.
		if (isTransientErrorMessage(storedMessage)) {
			console.log(
				`[ingestPolled] Skipped -- transient retry-class error in ${functionName} on ${args.deploymentName}.`,
			);
			await recordMonitorDropInMutation(ctx.db, {
				deployment: args.deploymentName,
				predicate: "issue-transient-skipped",
			});
			continue;
		}
		if (!REPO_RE.test(args.githubRepo)) {
			await report("issue:repo", "GITHUB_REPO_INVALID");
			continue;
		}
		const row = await ctx.db.get(errorId);
		if (row === null) {
			await report("issue:row", "ERRORLOG_ROW_MISSING");
			continue;
		}
		const now = new Date();
		// SHAPE ONLY on the public issue: the raw message and stack stay in
		// the private errorLogs row.
		const shaped = shapeIssue({
			functionNames: functionName.split(", "),
			errorMessage: storedMessage,
			stackTrace: storedStack,
			deployment: args.deploymentName,
			firstSeen: row.firstSeen,
			lastSeen: row.lastSeen,
			count: row.count,
			titlePrefix: issue.recurringEscalation
				? RECURRING_ESCALATION_TITLE_PREFIX
				: undefined,
			footer: `*Auto-created by VantagePeers Error Monitor. Orchestrator: ${args.orchestrator.charAt(0).toUpperCase() + args.orchestrator.slice(1)} — VantageOS Team | ${now.toISOString().split("T")[0]}*`,
		});
		candidates.push({
			errorId,
			githubRepo: args.githubRepo,
			title: shaped.title,
			body: shaped.body,
			labels: issue.recurringEscalation
				? ["bug", "auto-detected", "recurring-24h"]
				: ["bug", "auto-detected"],
			count: row.count,
			recurringEscalation: issue.recurringEscalation,
			existingIssueNumber: row.issueNumber,
		});
	}

	if (deployWindowSuppressed) {
		await report("poll:deploy-window", "DEPLOY_WINDOW_SUPPRESSED");
	}

	if (args.cursor !== undefined) {
		if (!Number.isFinite(args.cursor)) {
			await report("poll:cursor", "CURSOR_INVALID");
		} else {
			await ctx.db.patch(deploymentId, { lastCursor: args.cursor });
		}
		if (!failed) {
			await ctx.runMutation(internal.errorMonitor.recordPollOk, {
				deployment: args.deploymentName,
			});
		}
	}

	return { candidates, failed };
}
