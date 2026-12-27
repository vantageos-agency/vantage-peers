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
	// The stream sends each line as a string OR as a structured record
	// (`{ level, messages }`); both are read through `logLineText`.
	logLines?: unknown[];
	// Seconds since the epoch, as the stream sends it (not milliseconds).
	timestamp?: number;
	// Non-secret execution metadata of the log stream entry. Only used to say
	// WHICH execution had no stack when `logLines` is empty (`storedStackTrace`).
	requestId?: string;
	executionId?: string;
	// Seconds, as the stream sends it.
	executionTime?: number;
	caller?: string;
}

/** One log line as text; null when the line has neither known shape. */
export function logLineText(line: unknown): string | null {
	if (typeof line === "string") return line;
	if (typeof line !== "object" || line === null) return null;
	const { level, messages } = line as { level?: unknown; messages?: unknown };
	if (!Array.isArray(messages)) return null;
	const text = messages.filter((m) => typeof m === "string").join(" ");
	return typeof level === "string" ? `[${level}] ${text}` : text;
}

/** The non-secret execution context of one failure entry. Never args, never log content. */
export interface ExecutionContext {
	requestId?: string;
	executionId?: string;
	timestamp?: number;
	executionTime?: number;
	caller?: string;
}

/** The execution context an entry carries (only the fields it actually has). */
export function executionContextOf(entry: PolledLogEntry): ExecutionContext {
	const context: ExecutionContext = {};
	if (typeof entry.requestId === "string" && entry.requestId !== "") {
		context.requestId = entry.requestId;
	}
	if (typeof entry.executionId === "string" && entry.executionId !== "") {
		context.executionId = entry.executionId;
	}
	if (typeof entry.timestamp === "number" && Number.isFinite(entry.timestamp)) {
		context.timestamp = entry.timestamp;
	}
	if (typeof entry.executionTime === "number" && Number.isFinite(entry.executionTime)) {
		context.executionTime = entry.executionTime;
	}
	if (typeof entry.caller === "string" && entry.caller !== "") {
		context.caller = entry.caller;
	}
	return context;
}

export interface GroupPlan {
	hash: string;
	functionName: string;
	functionNames: string[];
	errorMessage: string;
	logLines: string[];
	/** Execution context of the entry whose log lines the group keeps. */
	context: ExecutionContext;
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
		{
			functionNames: string[];
			errorMessage: string;
			logLines: string[];
			context: ExecutionContext;
		}
	>();

	for (const entry of selectFailures(entries)) {
		const functionName = entry.identifier ?? "unknown";
		const errorMessage = entry.error ?? "Unknown error";
		const logLines = (entry.logLines ?? [])
			.map(logLineText)
			.filter((line) => line !== null);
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
				existing.context = executionContextOf(entry);
			}
		} else {
			grouped.set(groupKey, {
				functionNames: [functionName],
				errorMessage,
				logLines,
				context: executionContextOf(entry),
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
			context: group.context,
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

/**
 * The stored form of a group's log lines (bounded, same cut as before the
 * split). When there are NO log lines the stored value says so and names the
 * non-secret execution context (only the fields present), instead of an empty
 * string that reads as "nothing to report". The stream sends its times in
 * seconds; they are written here as an ISO date and as milliseconds.
 */
export function storedStackTrace(
	logLines: ReadonlyArray<string> | string,
	context: ExecutionContext = {},
): string {
	const joined = Array.isArray(logLines) ? logLines.join("\n") : String(logLines);
	if (joined.trim() !== "") return joined.slice(0, 2000);
	const parts = ["no stack captured (the log entry had no log lines)"];
	if (context.requestId !== undefined) parts.push(`requestId=${context.requestId}`);
	if (context.executionId !== undefined) parts.push(`executionId=${context.executionId}`);
	if (context.timestamp !== undefined) {
		const at = new Date(context.timestamp * 1000);
		if (!Number.isNaN(at.getTime())) parts.push(`at=${at.toISOString()}`);
	}
	if (context.executionTime !== undefined) {
		parts.push(`executionTimeMs=${Math.ceil(context.executionTime * 1000)}`);
	}
	if (context.caller !== undefined) parts.push(`caller=${context.caller}`);
	return parts.join(" ").slice(0, 2000);
}
