// ─────────────────────────────────────────────────────────────────────────────
// errorMonitorTask -- a raised error becomes a TASK, never a GitHub issue
// ─────────────────────────────────────────────────────────────────────────────
// Operator ruling (Pi, task k173pkvdab0cbnxv3fj1eapq298mp2xe): the repository
// is public, so no text of a production error leaves for GitHub. The one writer
// below is reached from `upsertErrorCore`, so both ways a log batch arrives
// (the in-backend poll and the host poller) write in the same transaction as
// the errorLogs row.
//
// The task carries the SHAPE only (errorMonitorIssueShape); the raw message and
// stack stay in the private errorLogs row, named by its ID.
// ─────────────────────────────────────────────────────────────────────────────

import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { isDeployWindowActive } from "./errorMonitorDeployWindow";
import { isTransientErrorMessage } from "./errorMonitorFilters";
import {
	recordMonitorDropInMutation,
	reportMonitorFailure,
} from "./errorMonitorHealth";
import { shapeIssue } from "./errorMonitorIssueShape";
import { isKillSwitchActive } from "./errorMonitorKillSwitch";
import { trimmedProjectOrNull } from "./lib/taskProject";
import { mappingRowOfRepo } from "./lib/webhookOrg";

/**
 * `not-due`: below the threshold or already raised. `created` / `already-open`:
 * what happened to a due raise. `transient`: dropped and counted. `suppressed`:
 * stopped by the kill switch or a deploy window, and recorded as a failure.
 */
export type ErrorTaskOutcome =
	| "not-due"
	| "created"
	| "already-open"
	| "transient"
	| "suppressed";

const OPEN_STATUSES: ReadonlySet<string> = new Set([
	"todo",
	"in_progress",
	"blocked",
	"review",
	"parked",
]);

/** A linked task that is closed, cancelled, failed or gone is not open. */
export function isOpenTask(task: Doc<"tasks"> | null): boolean {
	return task !== null && OPEN_STATUSES.has(task.status);
}

export async function fileErrorTask(
	ctx: MutationCtx,
	args: {
		errorId: Id<"errorLogs">;
		orchestrator: string;
		// The CURRENT occurrence: the row keeps the first one it was inserted with.
		errorMessage: string;
		stackTrace: string | undefined;
		titlePrefix: string | undefined;
	},
): Promise<ErrorTaskOutcome> {
	const row = await ctx.db.get(args.errorId);
	if (row === null) return "not-due";
	const deployment = row.deployment;

	if (isKillSwitchActive()) {
		await reportMonitorFailure(ctx, {
			deployment,
			stage: "task:kill-switch",
			code: "KILL_SWITCH_ACTIVE",
		});
		return "suppressed";
	}
	if (isDeployWindowActive(Date.now())) {
		await reportMonitorFailure(ctx, {
			deployment,
			stage: "task:deploy-window",
			code: "DEPLOY_WINDOW_SUPPRESSED",
		});
		return "suppressed";
	}
	// A "Server Error + Request ID" envelope that succeeded on the caller's
	// immediate retry never creates work (issue #632).
	if (isTransientErrorMessage(args.errorMessage)) {
		await recordMonitorDropInMutation(ctx.db, {
			deployment,
			predicate: "issue-transient-skipped",
		});
		return "transient";
	}
	if (row.taskId !== undefined) {
		const linked = await ctx.db.get(row.taskId);
		if (isOpenTask(linked)) {
			await recordMonitorDropInMutation(ctx.db, {
				deployment,
				predicate: "task-already-open",
			});
			return "already-open";
		}
	}

	const shaped = shapeIssue({
		functionNames: row.functionName.split(", "),
		errorMessage: args.errorMessage,
		stackTrace: args.stackTrace ?? "",
		deployment,
		firstSeen: row.firstSeen,
		lastSeen: row.lastSeen,
		count: row.count,
		titlePrefix: args.titlePrefix,
	});

	// The project (billing line) is read from existing data: the repository's
	// mapping row, else the repository's name, else the deployment's name.
	const repo = row.githubRepo ?? "";
	const mapping = await mappingRowOfRepo(ctx, repo);
	const project =
		trimmedProjectOrNull(mapping?.project) ??
		trimmedProjectOrNull(repo.split("/")[1]) ??
		deployment;

	// A sub-mutation of a mutation: the task and the row commit together or not at all.
	const taskId: Id<"tasks"> = await ctx.runMutation(
		internal.tasks.createForWebhook,
		{
			title: shaped.title,
			description: `${shaped.body}

**Error log ID:** ${args.errorId}
The full record is in the private error log (errorMonitor:getError).`,
			project,
			tags: ["auto-detected"],
			assignedTo: args.orchestrator,
			priority: "high",
			status: "todo",
			createdBy: "system",
		},
	);
	await ctx.db.patch(args.errorId, {
		taskId,
		issueCreated: true,
		// A count started after the previous task closed ends with this one.
		reRaiseBaselineCount: undefined,
	});
	return "created";
}
