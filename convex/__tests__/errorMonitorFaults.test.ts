/// <reference types="vite/client" />
/**
 * errorMonitorFaults -- the monitor silences the refusals the backend makes on
 * purpose, and nothing else: a ConvexError that says the backend could not do
 * its work, or that nobody classed, opens one task.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { internal } from "../_generated/api";
import { readConvexError } from "../errorMonitorConvexError";
import { DEFAULT_FILTER_RULES, type FilterRule } from "../errorMonitorFilters";
import { computeGroupKey } from "../errorMonitorGroupKey";
import { decideGroupAction } from "../errorMonitorPollDecision";
import {
	errorCodeClass,
	INDIRECT_CODE_CLASSES,
	KNOWN_CODE_CLASSES,
} from "../lib/errorCodeClasses";
import { KNOWN_ERROR_CODES } from "../lib/knownErrorCodes";
import schema from "../schema";

const thrown = (text: string) => `Uncaught ConvexError: ${text}`;
const unknownVisibility = () => "unknown" as const;

// The rows production was seeded with: the old defaults, without a priority.
const STORED_ROWS: FilterRule[] = DEFAULT_FILTER_RULES.map((r, i) => ({
	functionName: r.functionName,
	errorMessageRegex: r.errorMessageRegex,
	reason: r.reason,
	severity: r.severity,
	creationTime: i,
	ruleId: `row${i}`,
}));

const decide = (
	message: string,
	rules: ReadonlyArray<FilterRule> = DEFAULT_FILTER_RULES,
	functionNames: string[] = ["rooms:list"],
) =>
	decideGroupAction(
		{ functionNames, errorMessage: message },
		rules,
		unknownVisibility,
	).kind;

const FAULTS = [
	"SCAN_CAP_EXCEEDED: too many rows",
	"rooms.list: SCAN_CAP_EXCEEDED — more than 500 rows",
	"COULD_NOT_JUDGE: the read failed",
	"rooms_stamp: the active mapping rows could not be read or are malformed; refusing.",
	"ACME_CLIENT_42 is not on the roster",
	'{"code":"ROOM_ON_FIRE","message":"x"}',
	'{"reason":"no code at all"}',
	"something went wrong",
];
const REFUSALS = [
	'RBAC_DENIED: not your organisation — {"door":"rooms:list"}',
	"oauth.list: RBAC_DENIED: no",
	"QUEUE_ORDER_VIOLATION: another task comes first",
	"TASK_START_BLOCKED: finish the other one",
	"DEPENDENCY_NOT_DONE: wait",
	'{"code":"TASK_START_BLOCKED","message":"x"}',
	'{"path":"taskId","expectedTable":"tasks","receivedId":"abc","message":"no"}',
	'{"path":"taskId","expectedTable":"tasks","receivedId":"abcabcabc',
	'{"code":-32602,"kind":"InvalidParams","message":"no"}',
];

describe("decision: the two classes", () => {
	const RULE_SETS: [string, FilterRule[]][] = [
		["defaults", [...DEFAULT_FILTER_RULES]],
		["stored rows", STORED_ROWS],
		["no rule", []],
	];
	for (const [name, rules] of RULE_SETS) {
		test.each(FAULTS)(`${name}: escalates %s`, (text) => {
			expect(decide(thrown(text), rules)).toBe("escalate");
		});
		test.each(REFUSALS)(`${name}: log-only %s`, (text) => {
			expect(decide(thrown(text), rules)).toBe("log-only");
		});
	}

	test("a fault inside a Server Error envelope is not skipped by the wildcard", () => {
		const envelope = `Server Error\nRequest ID: abc\n${thrown("SCAN_CAP_EXCEEDED: x")}`;
		expect(decide(envelope, STORED_ROWS)).toBe("escalate");
		const refusal = `Server Error\nRequest ID: abc\n${thrown("RBAC_DENIED: x")}`;
		expect(decide(refusal, STORED_ROWS)).toBe("skip");
	});

	test("a wrong-table id on an internal function is our own code: escalates", () => {
		const message = thrown('{"path":"taskId","expectedTable":"tasks"}');
		const kind = (v: "internal" | "public") =>
			decideGroupAction(
				{ functionNames: ["rooms:sweep"], errorMessage: message },
				DEFAULT_FILTER_RULES,
				() => v,
			).kind;
		expect(kind("internal")).toBe("escalate");
		expect(kind("public")).toBe("log-only");
	});
});

describe("decision: an operator's per-function rule keeps winning", () => {
	const own = (
		severity: FilterRule["severity"],
		functionName = "rooms:list",
	): FilterRule => ({
		functionName,
		errorMessageRegex: /SCAN_CAP_EXCEEDED|RBAC_DENIED/,
		reason: "operator",
		severity,
	});
	const fault = thrown("SCAN_CAP_EXCEEDED: x");

	test("skip and log-only silence a fault on that function", () => {
		expect(decide(fault, [...STORED_ROWS, own("skip")])).toBe("skip");
		expect(decide(fault, [...STORED_ROWS, own("log-only")])).toBe("log-only");
	});
	test("create-issue raises a refusal", () => {
		const refusal = thrown("RBAC_DENIED: x");
		expect(decide(refusal, [...STORED_ROWS, own("create-issue")])).toBe(
			"escalate",
		);
	});
	test("one create-issue rule raises a group whose functions all have a rule", () => {
		const rules = [own("skip"), own("create-issue", "rooms:count")];
		expect(decide(fault, rules, ["rooms:list", "rooms:count"])).toBe(
			"escalate",
		);
	});
	test("it does not hide the same fault from another function", () => {
		const names = ["rooms:list", "rooms:count"];
		expect(decide(fault, [own("skip")], names)).toBe("escalate");
		// Nor does it turn another function's refusal into an issue.
		const refusal = thrown("RBAC_DENIED: x");
		expect(decide(refusal, [own("skip")], names)).toBe("log-only");
		expect(
			decide(fault, [own("skip"), own("skip", "rooms:count")], names),
		).toBe("skip");
	});
});

describe("grouping: one fault, one group", () => {
	const key = (text: string) => computeGroupKey("rooms", thrown(text));
	const ID_A = "k17aaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
	const ID_B = "k17bbbbbbbbbbbbbbbbbbbbbbbbbbbb2";

	test.each([
		["BODY_HASH_MISMATCH: row ", " is wrong"],
		["rooms.list: SCAN_CAP_EXCEEDED — over ", " rows"],
		["the stored row ", " could not be read"],
	])("ids in %s collapse", (before, after) => {
		expect(key(before + ID_A + after)).toBe(key(before + ID_B + after));
	});
	test("counts, quoted values and the JSON tail collapse without a code", () => {
		expect(key('more than 5 rows for "acme" — {"a":1}')).toBe(
			key('more than 900 rows for "globex" — {"a":2}'),
		);
	});
	// The same fault twice, differing only by an ID.
	const UUID_A = "3f2b8c1a-9d4e-4f6a-b1c2-7a8d9e0f1a2b";
	const UUID_B = "c4d5e6f7-0a1b-4c2d-8e3f-abcdefabcdef";
	const REQ_A = "a1b2c3d4e5f60718";
	const REQ_B = "ffeeddccbbaa9988";
	const wrongTable = (path: string, id: string) =>
		thrown(
			JSON.stringify({
				path,
				expectedTable: "tasks",
				receivedId: id,
				message: `${path} is not a valid tasks ID.`,
			}),
		);
	const SHAPES: [string, (id: string, fault: string) => string, string, string][] =
		[
			[
				"a request ID in the envelope",
				(id, fault) => `[Request ID: ${id}] Server Error\n${thrown(fault)}`,
				REQ_A,
				REQ_B,
			],
			[
				"a request ID at the end",
				(id, fault) => `${thrown(fault)}\nRequest ID: ${id}`,
				REQ_A,
				REQ_B,
			],
			[
				"a UUID in the sentence",
				(id, fault) => thrown(`${fault} for session ${id}`),
				UUID_A,
				UUID_B,
			],
			[
				"an upper-case UUID",
				(id, fault) => thrown(`${fault} for session ${id}`),
				UUID_A.toUpperCase(),
				UUID_B.toUpperCase(),
			],
			["a wrong-table ID", (id, path) => wrongTable(path, id), ID_A, ID_B],
		];
	test.each(SHAPES)("%s does not split the group", (_name, message, a, b) => {
		const group = (id: string, fault: string) =>
			computeGroupKey("rooms", message(id, fault));
		expect(group(a, "roster unreadable")).toBe(group(b, "roster unreadable"));
		expect(group(a, "roster unreadable")).not.toBe(
			group(a, "mapping unreadable"),
		);
	});
	test("a coded fault keeps its code as key, whatever the envelope", () => {
		expect(
			computeGroupKey(
				"rooms",
				`[Request ID: ${REQ_A}] Server Error\n${thrown("SCAN_CAP_EXCEEDED: x")}`,
			),
		).toBe("rooms:convexerror:SCAN_CAP_EXCEEDED");
	});
	test("two different faults stay two groups", () => {
		expect(key("SCAN_CAP_EXCEEDED: x")).not.toBe(key("COULD_NOT_JUDGE: x"));
		expect(key("the roster could not be read")).not.toBe(
			key("the mapping could not be read"),
		);
	});
});

// ── every thrown code has a class ────────────────────────────────────────────

// UPPER_SNAKE literals in convex/ that are not thrown to a caller: log events,
// monitor failure codes, finding rules, env and config names, message texts.
const NOT_THROWN = new Set(
	`AUTO_IRP_PAUSED BLOCKER_FAILED BROKEN_CROSSLINK CURSOR_INVALID CURSOR_MISSING
	DELIVERY_PROBE_FAIL_AFTER_WORK DEPLOY_KEY_MISSING DEPLOY_POLL_CAP_EXCEEDED
	DEPLOY_WINDOW_SUPPRESSED DEPLOY_WINDOW_UNTIL_MS FORBIDDEN_FRONTMATTER
	GITHUB_REPO_INVALID GITHUB_TOKEN_MISSING INVALID_YAML ISSUE_CLOSE_COMMENT_FAILED
	ISSUE_CLOSE_STATE_FAILED ISSUE_CLOSE_THROWN KILL_SWITCH_ACTIVE LABEL_ONLY_DOOR
	LOG_FETCH_THROWN LOG_PARSE_FAILED LOG_SHAPE_INVALID MISSING_TYPE
	MISSION_LINK_MISSING ORGANISATION_REQUEST_DECIDED_RETENTION_DAYS
	ORGANISATION_REQUEST_UNDECIDED_RETENTION_DAYS POLL_ACTION_THROWN
	POLL_PROCESSING_FAILED PR_CHECK_FAILED RESERVED_VIOLATION REVIEWER_UNRESOLVED
	SEGMENT_ATTESTED SEGMENT_CORRECTED`.split(/\s+/),
);

function sources(dir: string, out: string[] = []): string[] {
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, e.name);
		if (e.isDirectory()) {
			if (!["_generated", "__tests__", "node_modules"].includes(e.name)) {
				sources(path, out);
			}
		} else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) {
			out.push(path);
		}
	}
	return out;
}

describe("every code has a class", () => {
	test("each known code", () => {
		expect(Object.keys(KNOWN_CODE_CLASSES).sort()).toEqual(
			[...KNOWN_ERROR_CODES].sort(),
		);
	});

	test("each code literal in convex/, however it is thrown", () => {
		const unclassed = new Set<string>();
		let seen = 0;
		for (const file of sources(join(__dirname, ".."))) {
			for (const line of readFileSync(file, "utf8").split("\n")) {
				if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
				for (const m of line.matchAll(
					/["'`]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?=["'`:])/g,
				)) {
					seen += 1;
					if (errorCodeClass(m[1]) === null && !NOT_THROWN.has(m[1])) {
						unclassed.add(m[1]);
					}
				}
			}
		}
		expect(seen).toBeGreaterThan(200);
		expect([...unclassed]).toEqual([]);
	});

	test("each refusal code of @vantageos/cloud-identity", () => {
		const dist = join(
			__dirname,
			"../../node_modules/@vantageos/cloud-identity/dist",
		);
		const codes = new Set<string>();
		for (const name of readdirSync(dist)) {
			if (!name.endsWith(".d.ts")) continue;
			const text = readFileSync(join(dist, name), "utf8");
			for (const m of text.matchAll(
				/(?:\bcode:|type \w*RefusalCode =)([^;]+);/g,
			)) {
				for (const c of m[1].matchAll(/"([A-Z_]+)"/g)) codes.add(c[1]);
			}
		}
		expect(codes.size).toBeGreaterThan(5);
		expect([...codes].filter((c) => errorCodeClass(c) === null)).toEqual([]);
	});

	test("an indirect code is not also a known one; an unknown one has none", () => {
		const known = new Set<string>(KNOWN_ERROR_CODES);
		expect(
			Object.keys(INDIRECT_CODE_CLASSES).filter((c) => known.has(c)),
		).toEqual([]);
		expect(errorCodeClass("ROOM_ON_FIRE")).toBeNull();
		expect(errorCodeClass("constructor")).toBeNull();
		expect(readConvexError("Uncaught Error: SCAN_CAP_EXCEEDED")).toBeNull();
	});
});

// ── end to end, with the stored rows ─────────────────────────────────────────

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);
const NOW = Date.UTC(2026, 11, 18, 10, 0, 0);

describe("ingest with the stored rows", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
		delete process.env.AUTO_IRP_PAUSED;
		delete process.env.DEPLOY_WINDOW_UNTIL_MS;
		vi.spyOn(console, "log").mockImplementation(() => {});
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	test("three reads of one fault open one task; a refusal opens none", async () => {
		const t = convexTest(schema, modules);
		await t.mutation(internal.errorMonitorFilters.seedDefaultRules, {});
		const id = await t.run(async (ctx) =>
			ctx.db.insert("monitoredDeployments", {
				name: "prod-logs",
				deploymentUrl: "https://prod-logs.convex.cloud",
				deployKeyEnvVar: "TEST_DEPLOY_KEY",
				githubRepo: "acme/rooms",
				orchestrator: "sigma",
				active: false,
				createdAt: NOW,
			}),
		);
		const created: number[] = [];
		for (let i = 0; i < 5; i++) {
			const counts = await t.mutation(
				internal.errorMonitorIngest.ingestPolled,
				{
					deploymentId: id,
					entries: [
						{
							kind: "Completion",
							identifier: "rooms:list",
							error: thrown(`rooms.list: SCAN_CAP_EXCEEDED — over ${i} rows`),
						},
						{
							kind: "Completion",
							identifier: "rooms:join",
							error: thrown("RBAC_DENIED: no"),
						},
					],
					cursor: i + 1,
				},
			);
			created.push(counts.tasksCreated);
		}
		expect(created).toEqual([0, 0, 1, 0, 0]);
		const rows = await t.run(async (ctx) =>
			ctx.db.query("errorLogs").collect(),
		);
		expect(rows).toHaveLength(1);
		expect(rows[0].functionName).toBe("rooms:list");
	});
});
