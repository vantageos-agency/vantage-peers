// ─────────────────────────────────────────────────────────────────────────────
// errorMonitorPollPlan -- the part of a poll that is a DECISION, not I/O
// ─────────────────────────────────────────────────────────────────────────────
// Shared by the two ways a batch of log entries reaches the monitor:
//   - `errorMonitorActions:pollDeploymentLogs`  (Convex fetches the log stream)
//   - `errorMonitorIngest:ingestPolled`          (the host poller fetched it)
// Both turn entries into the same ordered list of group plans; only what they
// DO with each plan differs. Pure module: no Convex imports, no I/O, no env.
// ─────────────────────────────────────────────────────────────────────────────

import {
	type FilterRule,
} from "./errorMonitorFilters";
import { resolveFunctionVisibility } from "./errorMonitorFunctionVisibility";
import { computeGroupKey } from "./errorMonitorGroupKey";
import { decideGroupAction, type PollAction } from "./errorMonitorPollDecision";

export function simpleHash(str: string): string {
	let hash = 0;
	for (let i = 0; i < str.length; i++) {
		const char = str.charCodeAt(i);
		hash = (hash << 5) - hash + char;
		hash |= 0;
	}
	return Math.abs(hash).toString(36);
}

/** One entry of Convex's `stream_function_logs` payload, as the monitor reads it. */
export interface PolledLogEntry {
	kind?: string;
	identifier?: string;
	success?: boolean | null;
	error?: string | null;
	error_message?: string;
	logLines?: string[];
	timestamp?: number;
}

export interface GroupPlan {
	hash: string;
	functionName: string;
	functionNames: string[];
	errorMessage: string;
	logLines: string[];
	action: PollAction;
}

/** Completion entries that carry an error: the only entries the monitor reads. */
export function selectFailures(
	entries: ReadonlyArray<PolledLogEntry>,
): PolledLogEntry[] {
	return entries.filter((e) => e.kind === "Completion" && e.error != null);
}

/**
 * Group failures by module + collapsed message (one issue per root cause, not
 * per function), then decide what should happen to each group. Order is the
 * order groups were first seen.
 */
export function planFailureGroups(
	entries: ReadonlyArray<PolledLogEntry>,
	filterRules: ReadonlyArray<FilterRule>,
): GroupPlan[] {
	const grouped = new Map<
		string,
		{ functionNames: string[]; errorMessage: string; logLines: string[] }
	>();

	for (const entry of selectFailures(entries)) {
		const functionName = entry.identifier ?? "unknown";
		const errorMessage = entry.error ?? "Unknown error";
		const logLines = entry.logLines ?? [];
		// Extract module name (file) from "module:function" or "module/sub:function"
		const moduleName = functionName.includes(":")
			? functionName.split(":")[0]
			: functionName;
		// groupKey is a TUPLE (module, validator_keyword) -- see
		// errorMonitorGroupKey.ts. Tail variance (request IDs, timestamps, hex
		// argument blobs) is collapsed so one root cause hashes stably.
		const groupKey = computeGroupKey(moduleName, errorMessage);

		const existing = grouped.get(groupKey);
		if (existing) {
			if (!existing.functionNames.includes(functionName)) {
				existing.functionNames.push(functionName);
			}
			// Keep the longest log lines
			if (logLines.length > existing.logLines.length) {
				existing.logLines = logLines;
			}
		} else {
			grouped.set(groupKey, {
				functionNames: [functionName],
				errorMessage,
				logLines,
			});
		}
	}

	const plans: GroupPlan[] = [];
	for (const [groupKey, group] of grouped) {
		plans.push({
			hash: simpleHash(groupKey),
			functionName: group.functionNames.join(", "),
			functionNames: group.functionNames,
			errorMessage: group.errorMessage,
			logLines: group.logLines,
			// The decision is a pure function (errorMonitorPollDecision.ts), so
			// it can be mutation-tested; this module only feeds it.
			action: decideGroupAction(
				{ functionNames: group.functionNames, errorMessage: group.errorMessage },
				filterRules,
				resolveFunctionVisibility,
			),
		});
	}
	return plans;
}

/** The stored form of a group's log lines (bounded, same cut as before the split). */
export function storedStackTrace(logLines: ReadonlyArray<string> | string): string {
	return (Array.isArray(logLines) ? logLines.join("\n") : String(logLines)).slice(
		0,
		2000,
	);
}
