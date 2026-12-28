// ─────────────────────────────────────────────────────────────────────────────
// errorMonitorConvexError — read one "Uncaught ConvexError:" log line
// ─────────────────────────────────────────────────────────────────────────────
// Pure: no Convex imports, no I/O. The log stream carries the thrown data as
// text, in one of these shapes:
//   CODE: sentence                      code first
//   door.name: CODE — sentence          code after one "door:" prefix
//   {"code":"CODE",...}                 object with a code
//   {"path":..,"expectedTable":..}      lib/ids.ts: a wrong-table id argument
//   {"kind":"InvalidParams",...}        mcpEvents.ts: a malformed MCP argument
//   a sentence                          no code
// ─────────────────────────────────────────────────────────────────────────────

import { type ErrorCodeClass, errorCodeClass } from "./lib/errorCodeClasses";

export type ConvexErrorReading =
	// A code; `codeClass` null = a code nobody classed.
	| { shape: "code"; code: string; codeClass: ErrorCodeClass | null }
	// An argument the caller got wrong, thrown as an object with no code.
	| { shape: "argument" }
	| { shape: "uncoded"; text: string };

const CONVEX_ERROR_HEAD = /^[ \t]*(?:Uncaught )?ConvexError:[ \t]*/m;
// One optional door prefix (starts lowercase, no space), then UPPER_SNAKE.
const LEADING_CODE =
	/^(?:[a-z_][\w./:-]*:[ \t]+)?([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/;

function coded(code: string): ConvexErrorReading {
	return { shape: "code", code, codeClass: errorCodeClass(code) };
}

function readObject(text: string): ConvexErrorReading {
	let data: Record<string, unknown> = {};
	try {
		data = JSON.parse(text.split("\n")[0]) as Record<string, unknown>;
	} catch {
		// The host poller cuts long texts: a caller sending a huge id must not
		// turn its own refusal into a task.
		if (/"path":/.test(text) && /"expectedTable":/.test(text)) {
			return { shape: "argument" };
		}
		return { shape: "uncoded", text };
	}
	if (typeof data.code === "string") return coded(data.code);
	if (
		(typeof data.path === "string" && typeof data.expectedTable === "string") ||
		data.kind === "InvalidParams"
	) {
		return { shape: "argument" };
	}
	return { shape: "uncoded", text };
}

/** Null when the message is not a thrown ConvexError. */
export function readConvexError(
	errorMessage: string,
): ConvexErrorReading | null {
	const head = CONVEX_ERROR_HEAD.exec(errorMessage);
	if (head === null) return null;
	const text = errorMessage.slice(head.index + head[0].length);
	if (text.startsWith("{")) return readObject(text);
	const code = LEADING_CODE.exec(text)?.[1];
	return code === undefined ? { shape: "uncoded", text } : coded(code);
}

/** True when the backend says no on purpose (never for an unknown code). */
export function isDeliberateRefusal(reading: ConvexErrorReading): boolean {
	return (
		reading.shape === "argument" ||
		(reading.shape === "code" && reading.codeClass === "refusal")
	);
}
