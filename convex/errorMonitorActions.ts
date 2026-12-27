"use node";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction } from "./_generated/server";
import { isDeployWindowActive } from "./errorMonitorDeployWindow";
import { deserializeRule, type FilterRule } from "./errorMonitorFilters";
import {
	DEPLOY_POLL_CAP,
	FLEET_DROP_DEPLOYMENT,
	recordMonitorDrop,
	reportMonitorFailure,
	skipPredicate,
} from "./errorMonitorHealth";
import {
	assertKillSwitchHealth,
	isKillSwitchActive,
} from "./errorMonitorKillSwitch";
import { planFailureGroups, storedStackTrace } from "./errorMonitorPollPlan";

// ─────────────────────────────────────────────────────────────────────────────
// pollDeploymentLogs — fetch failure entries from a single deployment
// ─────────────────────────────────────────────────────────────────────────────

export const pollDeploymentLogs = internalAction({
	args: {
		deploymentName: v.string(),
		deploymentUrl: v.string(),
		deployKeyEnvVar: v.string(),
		githubRepo: v.string(),
		orchestrator: v.string(),
		lastCursor: v.optional(v.number()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// Every stop of this poll is recorded (console.error + durable row) by
		// `reportMonitorFailure`; none returns silently. Operator ruling 2026-11-28.
		let pollFailed = false;
		const report = async (stage: string, code: string): Promise<void> => {
			pollFailed = true;
			await reportMonitorFailure(ctx, {
				deployment: args.deploymentName,
				stage,
				code,
			});
		};

		const deployKey = process.env[args.deployKeyEnvVar];
		if (!deployKey) {
			await report("poll:deploy-key", "DEPLOY_KEY_MISSING");
			return null;
		}

		const cursorParam = args.lastCursor != null ? args.lastCursor : 0;
		const url = `${args.deploymentUrl}/api/stream_function_logs?cursor=${cursorParam}`;

		// Where an exception was raised decides its code; the exception message
		// itself is never logged or recorded (it can carry a key or a log value).
		let stage: "fetch" | "parse" | "process" = "fetch";
		try {
			const resp = await fetch(url, {
				headers: {
					Authorization: `Convex ${deployKey}`,
					"Content-Type": "application/json",
				},
			});

			if (!resp.ok) {
				await report("poll:fetch", `LOG_FETCH_HTTP_${resp.status}`);
				return null;
			}

			stage = "parse";
			const data = (await resp.json()) as {
				entries?: Array<{
					kind?: string;
					identifier?: string;
					success?: boolean | null;
					error?: string | null;
					error_message?: string;
					logLines?: unknown[];
					timestamp?: number;
					requestId?: string;
					executionId?: string;
					executionTime?: number;
					caller?: string;
				}>;
				newCursor?: number;
			} | null;
			if (
				data === null ||
				typeof data !== "object" ||
				(data.entries !== undefined && !Array.isArray(data.entries))
			) {
				await report("poll:parse", "LOG_SHAPE_INVALID");
				return null;
			}
			stage = "process";

			// Deploy-window suppression is recorded once per poll, not per group.
			let deployWindowSuppressed = false;

			// Load runtime filter rules once per poll (skips false-positive
			// classes like RBAC denies + truncated-id self-cascades). Falls back
			// to DEFAULT_FILTER_RULES inside loadActiveRules if the table is empty.
			const rawRules = await ctx.runQuery(
				internal.errorMonitorFilters.loadActiveRules,
				{},
			);
			const filterRules: FilterRule[] = rawRules.map(deserializeRule);

			// Grouping and the per-group decision are shared with the host path
			// (errorMonitorPollPlan.ts); this action only performs the I/O each
			// plan calls for.
			for (const plan of planFailureGroups(data.entries ?? [], filterRules)) {
				const { hash, functionName, errorMessage, logLines, context, action } = plan;

				// v1.0.1 -- observability bump for filter hits. The pure
				// `evaluateFilter` (inside `decideGroupAction`) returns the
				// matched rule's `ruleId` (when the rule originated from the
				// runtime table; in-process defaults have no ruleId).
				// Schedule a fire-and-forget mutation so we don't block the
				// poll loop on the patch.
				if (
					(action.kind === "skip" || action.kind === "log-only") &&
					action.ruleId
				) {
					await ctx.runMutation(
						internal.errorMonitorFilters.incrementRuleMatch,
						{ ruleId: action.ruleId as Id<"errorMonitorFilterRules"> },
					);
				}

				if (action.kind === "skip") {
					// False-positive class: dropped, and counted by the kind of rule.
					await recordMonitorDrop(ctx, {
						deployment: args.deploymentName,
						predicate: skipPredicate(action),
					});
					continue;
				}
				if (action.kind === "log-only") {
					console.log(
						`[ErrorMonitor] log-only filter (${action.reason}) — ${functionName}: ${errorMessage.slice(0, 120)}`,
					);
					await recordMonitorDrop(ctx, {
						deployment: args.deploymentName,
						predicate: "filter-log-only",
					});
					continue;
				}
				if (action.kind === "working-refusal") {
					// Issue #1297 (closed NOT A DEFECT, task
					// k17dthw4ky2w0bhevzy3dawz9h8ezd3e) — a validator caught a
					// malformed caller argument on a function this repo
					// registers PUBLIC. This is the protection working, not a
					// defect. See errorMonitorRefusalClassifier.ts and
					// errorMonitorPollDecision.ts for the full rationale,
					// including the honest limitation: a bad argument our OWN
					// code sends to a public function is indistinguishable
					// from an external caller's and is ALSO silenced here,
					// because Convex's log payload carries no caller-identity
					// field to tell the two apart.
					console.log(
						`[ErrorMonitor] working refusal (${action.reason}) — ${functionName}: ${errorMessage.slice(0, 120)}`,
					);
					await recordMonitorDrop(ctx, {
						deployment: args.deploymentName,
						predicate: "working-refusal",
					});
					continue;
				}

				// Day 128 hardening (issue #1088, Bug 1) — an operator-declared
				// deploy window (DEPLOY_WINDOW_UNTIL_MS env var, settable only via
				// `npx convex env set` / dashboard — never forgeable by anything a
				// probe/API caller can pass as an argument) suppresses feeding this
				// tick's errors into the escalation pipeline. Still logged for
				// observability, just never upserted/escalated. See
				// errorMonitorDeployWindow.ts for the full non-forgeable-signal
				// rationale and its explicit HONEST LIMITATION section.
				if (isDeployWindowActive(Date.now())) {
					deployWindowSuppressed = true;
					continue;
				}

				await ctx.runMutation(internal.errorMonitor.upsertError, {
					hash,
					deployment: args.deploymentName,
					functionName,
					errorMessage: errorMessage.slice(0, 500),
					stackTrace: storedStackTrace(logLines, context),
					githubRepo: args.githubRepo,
					orchestrator: args.orchestrator,
				});
			}

			if (deployWindowSuppressed) {
				await report("poll:deploy-window", "DEPLOY_WINDOW_SUPPRESSED");
			}

			if (data.newCursor == null) {
				// Without a new cursor the next poll re-reads the same window.
				await report("poll:cursor", "CURSOR_MISSING");
			} else if (
				typeof data.newCursor !== "number" ||
				!Number.isFinite(data.newCursor)
			) {
				await report("poll:cursor", "CURSOR_INVALID");
			} else {
				await ctx.runMutation(internal.errorMonitor.updateCursor, {
					deploymentName: args.deploymentName,
					cursor: data.newCursor,
				});
			}

			if (!pollFailed) {
				await ctx.runMutation(internal.errorMonitor.recordPollOk, {
					deployment: args.deploymentName,
				});
			}
		} catch {
			await report(
				`poll:${stage}`,
				stage === "fetch"
					? "LOG_FETCH_THROWN"
					: stage === "parse"
						? "LOG_PARSE_FAILED"
						: "POLL_PROCESSING_FAILED",
			);
		}

		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// pollAllDeployments — cron entry point: polls every active deployment
// ─────────────────────────────────────────────────────────────────────────────

export const pollAllDeployments = internalAction({
	args: {},
	returns: v.null(),
	handler: async (ctx) => {
		// D90 — startup health check (belt-and-suspenders). Loudly warns in logs
		// when AUTO_IRP_PAUSED is unset so a missing env var is visible without
		// crashing the deployment. See errorMonitorKillSwitch.ts for contract.
		assertKillSwitchHealth();

		// Kill-switch: AUTO_IRP_PAUSED=true in Convex env stops the whole
		// pipeline (poll → upsertError → task).
		// Reversible without a re-deploy. The pause is no longer silent: it is
		// recorded against every active deployment on every tick, so a monitor
		// left paused is visible in `errorMonitor:listMonitorHealth`.
		const allDeployments = (await ctx.runQuery(
			internal.errorMonitor.listActiveDeployments,
			{},
		)) as Array<{
			_id: string;
			name: string;
			deploymentUrl: string;
			deployKeyEnvVar: string;
			githubRepo: string;
			orchestrator: string;
			active: boolean;
			lastCursor?: number;
		}>;

		// Deployments the query does not return are never polled by this action
		// (the host path ingests them): each skip is counted, per tick.
		const inactiveNames = await ctx.runQuery(
			internal.errorMonitor.listInactiveDeploymentNames,
			{},
		);
		for (const name of inactiveNames) {
			await recordMonitorDrop(ctx, {
				deployment: name,
				predicate: "deployment-inactive-skipped",
			});
		}
		if (allDeployments.length === 0) {
			await recordMonitorDrop(ctx, {
				deployment: FLEET_DROP_DEPLOYMENT,
				predicate: "poll-zero-deployments",
			});
		}

		if (isKillSwitchActive()) {
			for (const dep of allDeployments) {
				await reportMonitorFailure(ctx, {
					deployment: dep.name,
					stage: "poll:kill-switch",
					code: "KILL_SWITCH_ACTIVE",
				});
			}
			return null;
		}

		const deployments = allDeployments.slice(0, DEPLOY_POLL_CAP);
		// The query reads one row beyond the cap, so an overflow is visible here
		// and recorded instead of silently never being polled.
		for (const dep of allDeployments.slice(DEPLOY_POLL_CAP)) {
			await reportMonitorFailure(ctx, {
				deployment: dep.name,
				stage: "poll:cap",
				code: "DEPLOY_POLL_CAP_EXCEEDED",
			});
		}

		for (const dep of deployments) {
			try {
				await ctx.runAction(internal.errorMonitorActions.pollDeploymentLogs, {
					deploymentName: dep.name,
					deploymentUrl: dep.deploymentUrl,
					deployKeyEnvVar: dep.deployKeyEnvVar,
					githubRepo: dep.githubRepo,
					orchestrator: dep.orchestrator,
					lastCursor: dep.lastCursor,
				});
			} catch {
				// One deployment's failure must not stop the others.
				await reportMonitorFailure(ctx, {
					deployment: dep.name,
					stage: "poll:action",
					code: "POLL_ACTION_THROWN",
				});
			}
		}

		console.log(
			`[pollAllDeployments] Polled ${deployments.length}/${allDeployments.length} active deployment(s) this run (cap=${DEPLOY_POLL_CAP}).`,
		);

		return null;
	},
});
