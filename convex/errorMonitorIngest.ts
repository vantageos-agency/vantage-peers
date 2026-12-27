// ─────────────────────────────────────────────────────────────────────────────
// errorMonitorIngest -- the backend half of the HOST error-monitor poller
// ─────────────────────────────────────────────────────────────────────────────
// Operator ruling (Pi, 2026-11-29): the log fetch leaves the backend and runs
// as a host process (`scripts/error-monitor-host-poll.mjs`) under
// `infisical run`; the production environment carries no log credential. What
// stays here is the bookkeeping, as INTERNAL functions only (no public door):
//
//   ingestPolled   entries the host fetched -> the same processing the
//                  in-backend poll action does (filters, grouping, thresholds,
//                  dedup, task, loud-failure records, cursor), returning
//                  counts only.
//
// The in-backend path (`pollDeploymentLogs`, rows with active=true) is
// unchanged; grouping and the per-group decision are shared through
// `errorMonitorPollPlan.ts`, the upsert and the task through `upsertErrorCore`.
// ─────────────────────────────────────────────────────────────────────────────

import { type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { upsertErrorCore } from "./errorMonitor";
import { isDeployWindowActive } from "./errorMonitorDeployWindow";
import { deserializeRule, type FilterRule } from "./errorMonitorFilters";
import {
	recordMonitorDropInMutation,
	reportMonitorFailure,
	skipPredicate,
} from "./errorMonitorHealth";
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
	// Non-secret execution metadata, forwarded by the host poller so a row with
	// no log lines can still say which execution it was.
	requestId: v.optional(v.string()),
	executionId: v.optional(v.string()),
	executionTime: v.optional(v.number()),
	caller: v.optional(v.string()),
});

const countsValidator = v.object({
	tasksCreated: v.number(),
	tasksAlreadyOpen: v.number(),
	// Stops recorded as monitor failures during this batch.
	failed: v.number(),
});

type PolledEntry = Infer<typeof polledEntryValidator>;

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
	returns: countsValidator,
	handler: async (ctx, args) => {
		const deployment = await ctx.db.get(args.deploymentId);
		if (deployment === null) {
			console.error(
				"[ErrorMonitor] FAILURE DEPLOYMENT_ROW_MISSING stage=poll:row",
			);
			return { tasksCreated: 0, tasksAlreadyOpen: 0, failed: 1 };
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
): Promise<Infer<typeof countsValidator>> {
	let failed = 0;
	let tasksCreated = 0;
	let tasksAlreadyOpen = 0;
	const report = async (stage: string, code: string): Promise<void> => {
		failed += 1;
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
		return { tasksCreated, tasksAlreadyOpen, failed };
	}

	const rawRules = await ctx.runQuery(
		internal.errorMonitorFilters.loadActiveRules,
		{},
	);
	const filterRules: FilterRule[] = rawRules.map(deserializeRule);

	let deployWindowSuppressed = false;

	for (const plan of planFailureGroups(args.entries, filterRules)) {
		const { hash, functionName, errorMessage, logLines, context, action } = plan;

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

		const outcome = await upsertErrorCore(ctx, {
			hash,
			deployment: args.deploymentName,
			functionName,
			errorMessage: errorMessage.slice(0, 500),
			stackTrace: storedStackTrace(logLines, context),
			githubRepo: args.githubRepo,
			orchestrator: args.orchestrator,
		});
		if (outcome === "created") tasksCreated += 1;
		if (outcome === "already-open") tasksAlreadyOpen += 1;
		// Recorded by the task writer; the poll is not clean.
		if (outcome === "suppressed") failed += 1;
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
		if (failed === 0) {
			await ctx.runMutation(internal.errorMonitor.recordPollOk, {
				deployment: args.deploymentName,
			});
		}
	}

	return { tasksCreated, tasksAlreadyOpen, failed };
}
