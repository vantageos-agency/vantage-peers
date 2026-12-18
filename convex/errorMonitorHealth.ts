// ─────────────────────────────────────────────────────────────────────────────
// errorMonitorHealth — a stop of the monitor loop is recorded, never silent
// ─────────────────────────────────────────────────────────────────────────────
// Every path that stops or degrades the poll / issue / auto-resolve loop calls
// `reportMonitorFailure`: one console.error with a STABLE code, and one durable
// row (`errorMonitorConfig`, key `monitorFailure:<deployment>:<code>`) readable
// through `errorMonitor:listMonitorHealth`. The record carries a code, a stage,
// a deployment NAME and a count — never a secret, an exception message, or a
// value taken from the logs. Operator ruling 2026-11-28.
//
// A DROP is not a failure: the monitor deliberately declines to file (a filter
// rule, a working refusal, a transient error, an inactive deployment, a webhook
// routing refusal). Each such decision is counted by predicate in a durable row
// (`errorMonitorConfig`, key `monitorDrop:<deployment>:<predicate>`), read as
// `drops` by `errorMonitor:listMonitorHealth`. The counter changes no predicate:
// a site drops exactly what it dropped before and now also says so.
// ─────────────────────────────────────────────────────────────────────────────

import { internal } from "./_generated/api";
import type { ActionCtx, DatabaseWriter } from "./_generated/server";

/** Per-run bound on the polled-deployment fan-out. */
export const DEPLOY_POLL_CAP = 50;

export const FAILURE_CODE_RE = /^[A-Z][A-Z0-9_]{2,60}$/;
export const FAILURE_STAGE_RE = /^[a-z][a-z0-9:_-]{1,40}$/;
export const FAILURE_DEPLOYMENT_RE = /^[A-Za-z0-9_.-]{1,80}$/;

export interface MonitorFailure {
	deployment: string;
	stage: string;
	code: string;
}

/**
 * console.error + durable record. Never throws: a failure to record is itself
 * logged with its own code, and the caller's control flow is unchanged.
 */
export async function reportMonitorFailure(
	ctx: Pick<ActionCtx, "runMutation">,
	failure: MonitorFailure,
): Promise<void> {
	console.error(
		`[ErrorMonitor] FAILURE ${failure.code} stage=${failure.stage} deployment=${failure.deployment}`,
	);
	try {
		await ctx.runMutation(internal.errorMonitor.recordMonitorFailure, failure);
	} catch {
		console.error(
			`[ErrorMonitor] FAILURE MONITOR_FAILURE_UNRECORDED stage=${failure.stage} deployment=${failure.deployment} code=${failure.code}`,
		);
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Drop counters
// ─────────────────────────────────────────────────────────────────────────────

export const MONITOR_DROP_PREFIX = "monitorDrop:";

/** Deployment key for a drop that belongs to no single deployment. */
export const FLEET_DROP_DEPLOYMENT = "_fleet";
/** Deployment key for the GitHub webhook routing drops. */
export const WEBHOOK_DROP_DEPLOYMENT = "_webhook";

/** The closed set of drop predicates. A new drop site adds its key here. */
export type MonitorDropPredicate =
	| "deployment-inactive-skipped"
	| "poll-zero-deployments"
	| "filter-skip-default-rule"
	| "filter-skip-pending-alias"
	| "filter-skip-stored-rule"
	| "filter-log-only"
	| "working-refusal"
	| "issue-transient-skipped"
	| "issue-comment-instead-of-file"
	| "webhook-no-repo"
	| "webhook-unmapped-repo"
	| "webhook-repo-out-of-scope"
	| "webhook-unproven-repo-mapping"
	| "webhook-mission-exists";

export const DROP_PREDICATE_RE = /^[a-z][a-z0-9-]{2,60}$/;

export interface MonitorDrop {
	deployment: string;
	predicate: MonitorDropPredicate;
	/** Number of drops this call stands for (default 1). */
	by?: number;
}

/** The skip decision's predicate, from what the matched rule carries. */
export function skipPredicate(action: {
	ruleId?: string;
	reason: string;
}): MonitorDropPredicate {
	if (action.ruleId) return "filter-skip-stored-rule";
	return action.reason.startsWith("Pending alias release:")
		? "filter-skip-pending-alias"
		: "filter-skip-default-rule";
}

/**
 * Increment the drop row inside a mutation. Closed patterns are checked before
 * any write, so a rejected call leaves the transaction untouched.
 */
export async function bumpMonitorDrop(
	db: DatabaseWriter,
	drop: MonitorDrop,
): Promise<void> {
	const by = drop.by ?? 1;
	if (
		!FAILURE_DEPLOYMENT_RE.test(drop.deployment) ||
		!DROP_PREDICATE_RE.test(drop.predicate) ||
		!Number.isInteger(by) ||
		by < 1
	) {
		throw new Error(
			"MONITOR_DROP_INVALID: deployment and predicate must match their closed patterns",
		);
	}
	const key = `${MONITOR_DROP_PREFIX}${drop.deployment}:${drop.predicate}`;
	const existing = await db
		.query("errorMonitorConfig")
		.withIndex("by_key", (q) => q.eq("key", key))
		.unique();
	const now = Date.now();
	if (existing) {
		const prior = Number.parseInt(existing.value[2] ?? "0", 10);
		await db.patch(existing._id, {
			value: [
				drop.deployment,
				drop.predicate,
				String((Number.isFinite(prior) ? prior : 0) + by),
			],
			updatedAt: now,
		});
	} else {
		await db.insert("errorMonitorConfig", {
			key,
			value: [drop.deployment, drop.predicate, String(by)],
			updatedAt: now,
		});
	}
}

/**
 * Count a drop from an action. Never throws and never changes the caller's
 * control flow: a failure to count is itself logged with its own code.
 */
export async function recordMonitorDrop(
	ctx: Pick<ActionCtx, "runMutation">,
	drop: MonitorDrop,
): Promise<void> {
	try {
		await ctx.runMutation(internal.errorMonitor.recordMonitorDrop, {
			deployment: drop.deployment,
			predicate: drop.predicate,
			by: drop.by,
		});
	} catch {
		console.error(
			`[ErrorMonitor] FAILURE MONITOR_DROP_UNRECORDED predicate=${drop.predicate} deployment=${drop.deployment}`,
		);
	}
}

/**
 * Count a drop from inside a mutation, with the same never-throws contract.
 * The pattern checks run before any write, so a rejection writes nothing.
 */
export async function recordMonitorDropInMutation(
	db: DatabaseWriter,
	drop: MonitorDrop,
): Promise<void> {
	try {
		await bumpMonitorDrop(db, drop);
	} catch {
		console.error(
			`[ErrorMonitor] FAILURE MONITOR_DROP_UNRECORDED predicate=${drop.predicate} deployment=${drop.deployment}`,
		);
	}
}
