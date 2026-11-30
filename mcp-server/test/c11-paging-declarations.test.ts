/**
 * C-11 paging declarations (task k176tmt0k18m8kqpxhjtfrxpz18fc9qz).
 *
 * Every list_* / search_* tool declares, in what a caller reads from the tool
 * list, a limit default and a FINITE limit maximum, and says whether it takes a
 * cursor. The declaration is machine-readable twice over and the two must agree
 * with each other and with the handler's real behaviour:
 *
 *   - the served inputSchema (`limit.default`, `limit.maximum`, `cursor`);
 *   - annotations.paginationCursor / paginationDefault / paginationMax, which
 *     the static C-11 reader (@vantageos/mcp-doctor) reads from the source.
 *
 * The tool list is taken from the registration itself, so a list or search tool
 * added tomorrow is covered without anyone touching a list here.
 *
 * A search or list tool that takes NO cursor must declare `paginationCursor:
 * false` AND be named in NO_CURSOR_TOOLS: those are bounded top-k reads whose
 * Convex door takes a limit and no continuation (search:textSearch,
 * search:recall, ...) or whose door answers one bounded scan the handler slices.
 * That set may only shrink: a tool that gains a cursor must leave it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { registerTools } from "../src/tools.js";

type Config = {
	inputSchema?: z.ZodType;
	annotations?: Record<string, unknown>;
};

function registered(): Map<string, Config> {
	const out = new Map<string, Config>();
	const server = {
		tool() {},
		registerTool: (name: string, config: Config) => {
			out.set(name, config);
		},
	} as never;
	const convex = {
		query: async () => null,
		mutation: async () => null,
		action: async () => null,
	} as never;
	registerTools(server, convex, undefined);
	return out;
}

type LimitJson = { default?: unknown; maximum?: unknown };
type InputJson = { properties?: Record<string, LimitJson> };

function servedInput(config: Config): InputJson {
	if (!config.inputSchema) throw new Error("tool registers no inputSchema");
	return z.toJSONSchema(config.inputSchema, {
		io: "input",
		unrepresentable: "any",
	}) as InputJson;
}

const PAGINABLE = /^(list|search)_/;

/** Bounded reads with no continuation in their Convex door. May only shrink. */
const NO_CURSOR_TOOLS = [
	"list_blocked_on_me",
	"list_broadcast_status",
	"search_briefing_notes_by_keyword",
	"search_episodes_by_keyword",
	"search_episodes_by_semantic",
	"search_fix_patterns",
	"search_messages_by_keyword",
	"search_tasks_by_keyword",
].sort();

const tools = registered();
const paginable = [...tools.keys()].filter((n) => PAGINABLE.test(n)).sort();

describe("C-11: every list and search tool declares its paging", () => {
	it("finds the list and search tools through the registration", () => {
		// 24 paginable tools measured by mcp-doctor 0.32.0 at 0e54550b.
		expect(paginable.length).toBeGreaterThanOrEqual(24);
	});

	for (const name of paginable) {
		describe(name, () => {
			const config = tools.get(name) as Config;
			const annotations = config.annotations ?? {};
			const props = servedInput(config).properties ?? {};

			it("declares a limit default that is a positive integer", () => {
				expect(Number.isInteger(annotations.paginationDefault)).toBe(true);
				expect(annotations.paginationDefault as number).toBeGreaterThan(0);
			});

			it("declares a finite limit maximum no smaller than the default", () => {
				expect(Number.isInteger(annotations.paginationMax)).toBe(true);
				expect(Number.isFinite(annotations.paginationMax)).toBe(true);
				expect(annotations.paginationMax as number).toBeGreaterThanOrEqual(
					annotations.paginationDefault as number,
				);
			});

			it("serves the same default and maximum in its inputSchema", () => {
				expect(props.limit?.default).toBe(annotations.paginationDefault);
				expect(props.limit?.maximum).toBe(annotations.paginationMax);
			});

			it("declares paginationCursor exactly when it takes a cursor", () => {
				expect(annotations.paginationCursor).toBe("cursor" in props);
			});
		});
	}

	it("names every cursor-less list or search tool, and only those", () => {
		const cursorless = paginable.filter(
			(n) =>
				!("cursor" in (servedInput(tools.get(n) as Config).properties ?? {})),
		);
		expect(cursorless).toEqual(NO_CURSOR_TOOLS);
	});
});

describe("C-11: the static reader can follow each registration", () => {
	// mcp-doctor locates a tool's inputSchema as the first argument after the name
	// that is not string-like. A description built as "..." + `${x}` + "..." is
	// neither a plain string concatenation nor one template, so the reader took
	// the DESCRIPTION for the input schema and reported twelve tools "unread".
	// A description that interpolates is ONE template literal.
	it("no list description joins its listContract template with +", () => {
		const src = readFileSync(join(__dirname, "..", "src", "tools.ts"), "utf8");
		const offenders = src
			.split("\n")
			.flatMap((line, i) =>
				/^\s*`\$\{listContract\(.*`\s*\+\s*$/.test(line)
					? [`tools.ts:${i + 1}`]
					: [],
			);
		expect(offenders).toEqual([]);
	});
});
