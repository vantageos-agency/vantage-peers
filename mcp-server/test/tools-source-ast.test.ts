/**
 * The door-call collector of tools-source-ast.ts reads a door call as
 * `convex.mutation|query|action(<door>, ...)`. A call to one of those methods
 * on ANY other receiver is a door call it cannot attribute, so it must throw,
 * naming file:line — never skip it in silence (a skipped call escapes pin 2 of
 * door-scope-resolver.test.ts, which then stays green on an unclaimed door).
 */

import { describe, expect, it } from "vitest";
import { parseToolsSource } from "./tools-source-ast.js";

const M3 =
	"[origin: Minos review PR #1885 probe M3, task k179zwpw0zvgdxyx8gz230ss358kpbyk]";
const AUTHOR = "[origin: author-composed]";

/** A source whose door call sits on line 3 of probe.ts. */
function probe(call: string): string {
	return [
		"declare const convex: any;",
		"async function h() {",
		`\tawait ${call};`,
		"}",
	].join("\n");
}

describe("door-call collector — a mutation/query/action call on a receiver other than bare `convex` throws, naming file:line", () => {
	const cases: Array<[string, string, string]> = [
		[M3, "parenthesised receiver", '(convex).mutation("tasks:deleteTask", {})'],
		[
			AUTHOR,
			"aliased receiver",
			'(() => { const c = convex; return c.mutation("tasks:deleteTask", {}); })()',
		],
		[
			AUTHOR,
			"this.convex receiver",
			'this.convex.mutation("tasks:deleteTask", {})',
		],
		[AUTHOR, "non-null asserted receiver", 'convex!.query("tasks:get", {})'],
		[
			AUTHOR,
			"as-cast receiver",
			'(convex as typeof convex).action("kb:storeDocumentChunked", {})',
		],
		[AUTHOR, "another client", 'client.mutation("tasks:deleteTask", {})'],
		[
			AUTHOR,
			"element access on convex",
			'convex["mutation"]("tasks:deleteTask", {})',
		],
	];
	for (const [origin, label, call] of cases) {
		it(`${label}: ${call} ${origin}`, () => {
			expect(() => parseToolsSource(probe(call), "probe.ts")).toThrow(
				/probe\.ts:3\b/,
			);
		});
	}

	// A door method taken off `convex` without being called there: the call
	// made later through the binding cannot be attributed, so the binding throws.
	const bindings: Array<[string, string]> = [
		["destructured", "(() => { const { mutation } = convex; return 0; })()"],
		[
			"destructured and renamed",
			"(() => { const { query: q } = convex; return 0; })()",
		],
		[
			"destructuring assignment",
			"(() => { let action; ({ action } = convex); return 0; })()",
		],
		["referenced", "(() => { const m = convex.mutation; return 0; })()"],
		["bound", 'convex.mutation.bind(convex)("tasks:deleteTask", {})'],
		["called through .call", 'convex.query.call(convex, "tasks:get", {})'],
		["element-access reference", '(() => convex["action"])()'],
		[
			"passed as a parameter default and called bare",
			'(({ mutation } = convex) => mutation("tasks:deleteTask", {}))()',
		],
	];
	for (const [label, code] of bindings) {
		it(`door method ${label} off convex: ${code} ${AUTHOR}`, () => {
			expect(() => parseToolsSource(probe(code), "probe.ts")).toThrow(
				/probe\.ts:3\b/,
			);
		});
	}

	it(`control — bare convex.mutation(...) is collected, not refused ${AUTHOR}`, () => {
		const src = parseToolsSource(
			probe('convex.mutation("tasks:deleteTask", {})'),
			"probe.ts",
		);
		expect(src.doorCalls.map((d) => [d.door, d.line])).toEqual([
			["tasks:deleteTask", 3],
		]);
	});
});
