/**
 * Day 88 P0 regression, kind-based rewrite (Eta review on
 * sigma/count-unguarded-doors) — every MCP tool door's DECLARED SCOPE KIND
 * is itself the guard for `master`/`read`/`write`/`from` (the `defineTool`
 * wrapper's `enforceScope` runs BEFORE the handler, see
 * mcp-server/src/registerTool.ts). Searching the handler body for an
 * in-handler marker was the wrong measurement for those kinds: it is blind
 * to the real gate (the wrapper, not the body) and gameable (a redundant
 * in-handler marker added to an already-envelope-guarded door lowers the
 * count while closing nothing).
 *
 * The one kind the wrapper CANNOT auto-apply is `filtered` (it needs
 * post-query rows). A `filtered`-kind door is guarded by a PER-DOOR
 * DECLARED-AND-VERIFIED rule, NOT by a central marker list: the door's own
 * `reason` must NAME a mechanism (a call-shaped identifier `ident(`, e.g.
 * `scopeFilterList(`/`scopeFilterGet(`/`listRowsScopedTo(`) AND EVERY named
 * mechanism must actually appear, call-shaped, in the door's own handler
 * slice. A reason naming no mechanism => unguarded; a reason naming a
 * mechanism absent from the handler (a LYING declaration) => unguarded.
 * `public` is a separate, deliberate bucket, never folded into "unguarded".
 * This mirrors scripts/count_unguarded_doors.py's classification exactly
 * (same declared-and-verified rule) — see that script's module docstring for
 * the full rationale.
 *
 * Static analysis, no hand-typed tool-name list: every tool name and its
 * scope kind are DERIVED from the source text.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
	parseToolsSource,
	type ScopeKind,
	type ToolRegistration,
} from "../../test/tools-source-ast.js";
import { DOOR_SCOPE } from "../doorScope.js";

const SRC = readFileSync(resolve(__dirname, "../tools.ts"), "utf-8");
const REPO_ROOT = resolve(__dirname, "../../..");

const ENVELOPE_GUARANTEED_KINDS: ReadonlySet<ScopeKind> = new Set([
	"master",
	"read",
	"write",
	"from",
]);

// tools.ts read as a syntax tree (test/tools-source-ast.ts), never by line
// shape or character window, so formatting the file cannot move a verdict.
// A door is one defineTool(...) registration: its name (a string literal, or
// a constant declared as one, e.g. BULK_COMPLETE_TASKS_TOOL_NAME), its scope
// object's `kind` (one of the six ToolScope members, else null -> UNREADABLE)
// and `reason`, and its handler, the function node passed last. A
// registration of another shape throws at parse time, naming its line.
const TOOLS = parseToolsSource(SRC);

type DerivedDoor = ToolRegistration;

/** A tools.ts text, read as a tree, with its comment/string-masked twin. */
interface SourceUnderTest {
	src: string;
	tools: ReturnType<typeof parseToolsSource>;
	masked: string;
}

/** [start, end) of the handler function of the first registration named `toolName`. */
function handlerRangeIn(
	tools: SourceUnderTest["tools"],
	toolName: string,
): [number, number] | null {
	const reg = tools.registrations.find((r) => r.name === toolName);
	return reg === undefined ? null : reg.range;
}

function extractHandlerRange(toolName: string): [number, number] | null {
	return handlerRangeIn(TOOLS, toolName);
}

function extractHandlerBody(toolName: string): string | null {
	const range = extractHandlerRange(toolName);
	return range === null ? null : SRC.slice(range[0], range[1]);
}

// A door's `reason:` value: a string literal or a `+`-concatenated run of
// string literals in its own scope object (anything else throws at parse time).
function extractReason(door: DerivedDoor): string {
	return door.reason;
}

// Mechanisms a reason NAMES: each call-shaped identifier (`ident(`, no
// intervening whitespace — a call, not a prose word before a parenthetical).
function reasonNamedMechanisms(reason: string): string[] {
	const seen = new Set<string>();
	for (const m of reason.matchAll(/([A-Za-z_$][\w$]*)\(/g)) {
		seen.add(m[1]);
	}
	return [...seen];
}

/** `maskedBody` is a handler slice of `maskSource` output, never raw text. */
function mechanismInHandler(mechanism: string, maskedBody: string): boolean {
	const escaped = mechanism.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![\\w$])${escaped}\\(`).test(maskedBody);
}

// ── IDENTITY-BOUND `filtered` doors (task k1735h1xs805q1dwh3xd3vhzw98gygdy) ──
//
// Mirrors scripts/count_unguarded_doors.py (IDENTITY-BOUND): a `filtered` door
// whose caller gate lives in its CONVEX function. Derived from source, never a
// typed door list. ALL of:
//   (a)  the handler calls Convex (`.query(`/`.mutation(`/`.action(` with a
//        string-literal function) at least once, and EVERY function it calls is
//        in VERIFIED_ACTOR_DOORS (mcp-server/src/verifiedActor.ts, read from the
//        Set literal: the wrapped client injects `verifiedActor` there);
//   (a2) no call's argument text names `verifiedOrg` or spreads a call result
//        (the only route a verified organisation, which lets an inbox-style door
//        select its agent by NAME, reaches a door). One spread is read, not
//        assumed: the call path's claim of the call's OWN door
//        (`...doorClaim("<door>")`, doorCall.ts) when that door has no verifiedOrg
//        rule in DOOR_SCOPE carries only the actor, so it is no organisation claim;
//   (b)  each function's Convex export (comments/strings masked) refuses a call
//        without the verified actor: `if (... args.verifiedActor === undefined
//        ...) { throw`.
// Any unreadable input leaves the door unguarded.

/**
 * `text` with every comment, string/template literal and regex literal blanked
 * to spaces (offsets and newlines preserved), from the TypeScript AST.
 */
function maskSource(text: string): string {
	const sf = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true);
	const out = text.split("");
	const blank = (from: number, to: number) => {
		for (let i = from; i < to; i++) if (out[i] !== "\n") out[i] = " ";
	};
	const seen = new Set<number>();
	const comments = (pos: number) => {
		for (const r of [
			...(ts.getLeadingCommentRanges(text, pos) ?? []),
			...(ts.getTrailingCommentRanges(text, pos) ?? []),
		]) {
			if (seen.has(r.pos)) continue;
			seen.add(r.pos);
			blank(r.pos, r.end);
		}
	};
	const visit = (node: ts.Node) => {
		comments(node.getFullStart());
		comments(node.getEnd());
		if (
			ts.isStringLiteral(node) ||
			ts.isNoSubstitutionTemplateLiteral(node) ||
			ts.isRegularExpressionLiteral(node) ||
			node.kind === ts.SyntaxKind.TemplateHead ||
			node.kind === ts.SyntaxKind.TemplateMiddle ||
			node.kind === ts.SyntaxKind.TemplateTail
		) {
			blank(node.getStart(sf), node.getEnd());
			return;
		}
		for (const child of node.getChildren(sf)) visit(child);
	};
	visit(sf);
	return out.join("");
}

/** The members of `export const VERIFIED_ACTOR_DOORS = new Set([...])`. */
function parseVerifiedActorDoors(text: string): ReadonlySet<string> | null {
	const sf = ts.createSourceFile("v.ts", text, ts.ScriptTarget.Latest, true);
	let found: Set<string> | null = null;
	const visit = (node: ts.Node) => {
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.name.text === "VERIFIED_ACTOR_DOORS" &&
			node.initializer &&
			ts.isNewExpression(node.initializer) &&
			node.initializer.arguments?.[0] &&
			ts.isArrayLiteralExpression(node.initializer.arguments[0])
		) {
			found = new Set(
				node.initializer.arguments[0].elements
					.filter(ts.isStringLiteral)
					.map((e) => e.text),
			);
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return found;
}

const CONVEX_CALL_RE = /\.(?:query|mutation|action)\(/g;
const ORG_CLAIM_RE = /verifiedOrg|\.\.\.\s*[A-Za-z_$][\w$]*\s*\(/;
const REFUSES_WITHOUT_ACTOR_RE =
	/\bif\s*\((?:(?!\bif\s*\()[^{};])*?\bargs\.verifiedActor\s*===\s*undefined(?:(?!\bif\s*\()[^{};])*?\)\s*\{?\s*throw\b/;

/** Every Convex call in a handler: [function | null, masked argument text, raw argument text]. */
function convexCalls(
	raw: string,
	masked: string,
): Array<[string | null, string, string]> | null {
	const calls: Array<[string | null, string, string]> = [];
	for (const m of masked.matchAll(CONVEX_CALL_RE)) {
		const open = (m.index ?? 0) + m[0].length - 1;
		let depth = 0;
		let close = -1;
		for (let i = open; i < masked.length; i++) {
			if (masked[i] === "(") depth++;
			else if (masked[i] === ")" && --depth === 0) {
				close = i;
				break;
			}
		}
		if (close === -1) return null;
		const argRaw = raw
			.slice(open + 1, close)
			.replace(/^(?:\s*\/\/[^\n]*\n)*/, "");
		const lit = /^\s*"([\w/]+:\w+)"/.exec(argRaw);
		calls.push([
			lit ? lit[1] : null,
			masked.slice(open + 1, close),
			raw.slice(open + 1, close),
		]);
	}
	return calls;
}

/** The masked `export const <name> =` slice of a Convex module, or null. */
function convexExportSlice(moduleText: string, name: string): string | null {
	const code = maskSource(moduleText);
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const m = new RegExp(`^export\\s+const\\s+${escaped}\\s*=`, "m").exec(code);
	if (!m) return null;
	const rest = code.slice(m.index + m[0].length);
	const next = /^export\s/m.exec(rest);
	return code.slice(
		m.index,
		next ? m.index + m[0].length + next.index : undefined,
	);
}

interface IdentityInputs {
	verifiedActorDoors: ReadonlySet<string> | null;
	/** DOOR_SCOPE doors whose rule forwards verifiedOrg; undefined/null reads every claim spread as one. */
	orgClaimDoors?: ReadonlySet<string> | null;
	/** convex/<module>.ts source for `module`, or null when unreadable. */
	convexModule: (module: string) => string | null;
}

const OWN_DOOR_CLAIM_RE = /\.\.\.\s*doorClaim\(\s*"([\w/]+:\w+)"/g;

/** Condition (a2), with the call path's claim of the call's own door read (above). */
function namesOrgClaim(
	fn: string,
	argMasked: string,
	argRaw: string,
	orgClaimDoors: ReadonlySet<string> | null | undefined,
): boolean {
	let masked = argMasked;
	if (orgClaimDoors !== null && orgClaimDoors !== undefined) {
		for (const m of argRaw.matchAll(OWN_DOOR_CLAIM_RE)) {
			if (m[1] !== fn || orgClaimDoors.has(fn)) continue;
			const at = m.index ?? 0;
			masked =
				masked.slice(0, at) +
				" ".repeat(m[0].length) +
				masked.slice(at + m[0].length);
		}
	}
	return ORG_CLAIM_RE.test(masked);
}

/** The Convex functions that make a `filtered` handler identity-bound, or []. */
function identityBoundDoorsOf(
	raw: string,
	masked: string,
	inputs: IdentityInputs,
): string[] {
	const doors = inputs.verifiedActorDoors;
	if (doors === null) return [];
	const calls = convexCalls(raw, masked);
	if (!calls || calls.length === 0) return [];
	const fns: string[] = [];
	for (const [fn, argMasked, argRaw] of calls) {
		if (fn === null || !doors.has(fn)) return [];
		if (namesOrgClaim(fn, argMasked, argRaw, inputs.orgClaimDoors)) return [];
		const [module, name] = fn.split(":");
		const text = inputs.convexModule(module);
		const slice = text === null ? null : convexExportSlice(text, name);
		if (slice === null || !REFUSES_WITHOUT_ACTOR_RE.test(slice)) return [];
		if (!fns.includes(fn)) fns.push(fn);
	}
	return fns;
}

function readOrNull(path: string): string | null {
	try {
		return readFileSync(path, "utf-8");
	} catch {
		return null;
	}
}

const REAL_IDENTITY: IdentityInputs = {
	verifiedActorDoors: (() => {
		const text = readOrNull(resolve(__dirname, "../verifiedActor.ts"));
		return text === null ? null : parseVerifiedActorDoors(text);
	})(),
	convexModule: (module) =>
		readOrNull(resolve(REPO_ROOT, "convex", `${module}.ts`)),
	orgClaimDoors: new Set(
		Object.entries(DOOR_SCOPE)
			.filter(([, rule]) => rule.verifiedOrg !== undefined)
			.map(([door]) => door),
	),
};

const MASKED_SRC = maskSource(SRC);

type Bucket = "guarded" | "unguarded" | "public" | "unreadable";

/**
 * Classify `door`, a registration parsed from `sut` (default: the real
 * tools.ts). A mutated in-memory copy of tools.ts goes through this same path
 * with its own source, its own masked twin and its own ranges.
 */
function classify(door: DerivedDoor, sut?: SourceUnderTest): Bucket {
	const src = sut === undefined ? SRC : sut.src;
	const maskedSrc = sut === undefined ? MASKED_SRC : sut.masked;
	if (door.kind === null) return "unreadable";
	if (door.kind === "public") return "public";
	if (ENVELOPE_GUARANTEED_KINDS.has(door.kind)) return "guarded";
	// kind === "filtered": per-door declared-and-verified rule (no central
	// marker list). The reason must NAME a mechanism AND that mechanism must
	// be present, call-shaped, in this door's own handler slice, read on the
	// MASKED slice: a call surviving only in a comment or inside a string or
	// template literal is no call (Minos #1914, task k175awsgcw9zqde0gm19m5hjen8maf4k).
	const range = handlerRangeIn(
		sut === undefined ? TOOLS : sut.tools,
		door.name,
	);
	if (range === null) return "unreadable";
	const body = src.slice(range[0], range[1]);
	const maskedBody = maskedSrc.slice(range[0], range[1]);
	const mechanisms = reasonNamedMechanisms(extractReason(door));
	// EVERY mechanism the reason names must be applied: a reason naming two is
	// not satisfied by either one alone.
	const verified =
		mechanisms.length > 0 &&
		mechanisms.every((mech) => mechanismInHandler(mech, maskedBody));
	if (verified) return "guarded";
	// The caller gate lives in the Convex door (IDENTITY-BOUND above).
	return identityBoundDoorsOf(body, maskedBody, REAL_IDENTITY).length > 0
		? "guarded"
		: "unguarded";
}

const DOORS = TOOLS.registrations;

function sourceUnderTest(src: string): SourceUnderTest {
	return { src, tools: parseToolsSource(src), masked: maskSource(src) };
}

/** Throws, naming each door, unless every door's kind and handler are readable. */
function assertAllReadable(
	doors: readonly DerivedDoor[],
	sut?: SourceUnderTest,
): void {
	const unreadable = doors.filter((d) => classify(d, sut) === "unreadable");
	expect(
		unreadable.map((d) => d.name),
		"A tool's declared scope kind or handler body could not be located — " +
			"the registration shape may have changed.",
	).toEqual([]);
}

// Sibling of scripts/unguarded-doors.baseline — same kind-based population
// (whole-file door count, not naming-convention-filtered), same tracked
// snapshot pattern: a plain number file, never a hand-typed tool-name
// allowlist.
const BASELINE_UNGUARDED_COUNT = Number(
	readFileSync(
		resolve(__dirname, "../../../scripts/unguarded-doors.baseline"),
		"utf-8",
	).trim(),
);

describe("Day 88 P0 — MCP tool doors are guarded by declared scope kind", () => {
	it("every door's scope kind is readable (no UNREADABLE doors)", () => {
		assertAllReadable(DOORS);
	});

	it("guard helpers are imported in tools.ts", () => {
		expect(SRC).toMatch(/from\s+"\.\/auth\.js"/);
		expect(SRC).toMatch(/isMasterScope/);
		expect(SRC).toMatch(/checkNamespaceRead/);
	});

	it("public-kind doors are never folded into the unguarded bucket", () => {
		const publicDoors = DOORS.filter((d) => classify(d) === "public");
		// At least the known-deliberate public exposures exist and classify
		// as their own bucket, not unguarded.
		expect(publicDoors.length).toBeGreaterThan(0);
		for (const d of publicDoors) {
			expect(classify(d)).not.toBe("unguarded");
		}
	});

	it("known-unguarded `filtered`-kind doors are tolerated exactly up to the tracked baseline", () => {
		const unguarded = DOORS.filter((d) => classify(d) === "unguarded");
		expect(
			unguarded.length,
			`Derived unguarded doors: [${unguarded.map((d) => d.name).join(", ")}]. ` +
				`If this count went UP, either a previously-guarded door lost its ` +
				`guard (fix it) or a genuinely new unguarded gap appeared (file the ` +
				`auth task and, once accepted, bump scripts/unguarded-doors.baseline). ` +
				`If it went DOWN, a gap was fixed — lower the baseline file to match.`,
		).toBe(BASELINE_UNGUARDED_COUNT);
	});

	it("auto-scoped tools force the caller's userId (no silent fleet read)", () => {
		// list_missions must require pilot = oauthCtx.userId
		const listMissionsBody = extractHandlerBody("list_missions") ?? "";
		expect(listMissionsBody).toMatch(/pilot/);
		expect(listMissionsBody).toMatch(/oauthCtx\.userId/);

		// list_diaries must require orchestrator = oauthCtx.userId
		const listDiariesBody = extractHandlerBody("list_diaries") ?? "";
		expect(listDiariesBody).toMatch(/orchestrator/);
		expect(listDiariesBody).toMatch(/oauthCtx\.userId/);

		// check_messages must require recipient = oauthCtx.userId
		const checkMessagesBody = extractHandlerBody("check_messages") ?? "";
		expect(checkMessagesBody).toMatch(/recipient/);
		expect(checkMessagesBody).toMatch(/oauthCtx\.userId/);
	});
});

describe("identity-bound `filtered` doors — the caller gate lives in the Convex door", () => {
	const VA_TS = [
		"export const VERIFIED_ACTOR_DOORS: ReadonlySet<string> = new Set([",
		'\t"widgets:mine",',
		'\t// "widgets:commented" is a comment, never a member',
		'\t"widgets:open",',
		"]);",
	].join("\n");
	const WIDGETS = [
		"export const mine = query({",
		"\targs: { verifiedActor: v.optional(verifiedActorValidator) },",
		"\thandler: async (ctx, args) => {",
		"\t\tconst scope = await withOrgScope(ctx);",
		"\t\tif (isMcpBoundMaster(scope) && args.verifiedActor === undefined) {",
		'\t\t\tthrow rbacDenied("widgets:mine", "claimless", "no agent");',
		"\t\t}",
		"\t\treturn [];",
		"\t},",
		"});",
		"",
		"export const open = query({",
		"\targs: { verifiedActor: v.optional(verifiedActorValidator) },",
		"\thandler: async (ctx, args) => {",
		"\t\t// if (args.verifiedActor === undefined) { throw ... } -- prose only",
		'\t\tconst note = "if (args.verifiedActor === undefined) { throw";',
		"\t\treturn [note];",
		"\t},",
		"});",
		"",
		"export const elsewhere = query({",
		"\targs: {},",
		"\thandler: async (ctx, args) => {",
		"\t\tif (args.verifiedActor === undefined) {",
		'\t\t\tthrow new ConvexError("RBAC_DENIED");',
		"\t\t}",
		"\t\treturn [];",
		"\t},",
		"});",
	].join("\n");
	const inputs = (vaText: string | null = VA_TS): IdentityInputs => ({
		verifiedActorDoors:
			vaText === null ? null : parseVerifiedActorDoors(vaText),
		convexModule: (m) => (m === "widgets" ? WIDGETS : null),
	});
	const call = (
		fn: string,
		argObj = "{ ...(tenantId !== undefined ? { tenantId } : {}) }",
	) =>
		[
			"async ({ tenantId }) => {",
			"\ttry {",
			"\t\tconst r = await convex.query(",
			"\t\t\t// biome-ignore lint/suspicious/noExplicitAny: Convex string API",
			`\t\t\t"${fn}" as any,`,
			`\t\t\t${argObj},`,
			"\t\t);",
			"\t\treturn r;",
			"\t} catch (e) { return e; }",
			"}",
		].join("\n");
	const bound = (handler: string, i: IdentityInputs = inputs()) =>
		identityBoundDoorsOf(handler, maskSource(handler), i);

	it("GREEN: every called function is in the set and its Convex door refuses without verifiedActor", () => {
		expect(bound(call("widgets:mine"))).toEqual(["widgets:mine"]);
	});

	it("RED: in the set, but the Convex door only mentions the refusal in a comment or a string", () => {
		expect(bound(call("widgets:open"))).toEqual([]);
	});

	it("RED: the Convex door refuses, but the function is outside VERIFIED_ACTOR_DOORS", () => {
		expect(bound(call("widgets:elsewhere"))).toEqual([]);
	});

	it("RED: a commented-out set entry is not a member", () => {
		expect(bound(call("widgets:commented"))).toEqual([]);
	});

	it("RED: a call that forwards a verified organisation (by name, through a spread helper)", () => {
		expect(
			bound(call("widgets:mine", "{ ...inboxOrgArgs(recipient) }")),
		).toEqual([]);
		expect(bound(call("widgets:mine", "{ verifiedOrg: { orgSlug } }"))).toEqual(
			[],
		);
	});

	it("GREEN: the call path's claim of the call's own door, with no verifiedOrg rule, is no organisation claim", () => {
		const claim =
			'{ ...(tenantId !== undefined ? { tenantId } : {}), ...doorClaim("widgets:mine") }';
		expect(
			bound(call("widgets:mine", claim), {
				...inputs(),
				orgClaimDoors: new Set(["widgets:scoped"]),
			}),
		).toEqual(["widgets:mine"]);
	});

	it("RED: the call path's claim for a door that forwards verifiedOrg, for another door, or with no DOOR_SCOPE read", () => {
		const claim = '{ ...doorClaim("widgets:mine") }';
		expect(
			bound(call("widgets:mine", claim), {
				...inputs(),
				orgClaimDoors: new Set(["widgets:mine"]),
			}),
		).toEqual([]);
		expect(
			bound(call("widgets:mine", '{ ...doorClaim("widgets:scoped") }'), {
				...inputs(),
				orgClaimDoors: new Set(["widgets:scoped"]),
			}),
		).toEqual([]);
		expect(bound(call("widgets:mine", claim), inputs())).toEqual([]);
	});

	it("RED: a second Convex call outside the set unbinds the door", () => {
		const two = call("widgets:mine").replace(
			"\t\treturn r;",
			'\t\tawait convex.query("widgets:elsewhere" as any, {});\n\t\treturn r;',
		);
		expect(bound(two)).toEqual([]);
	});

	it("RED: an unreadable verifiedActor.ts or Convex module flips nothing", () => {
		expect(bound(call("widgets:mine"), inputs(null))).toEqual([]);
		expect(
			bound(call("widgets:mine"), {
				verifiedActorDoors: new Set(["widgets:mine"]),
				convexModule: () => null,
			}),
		).toEqual([]);
	});

	it("real tree: list_blocked_on_me reads guarded at tasks:listBlockedOnMe; check_messages stays unguarded", () => {
		const doorOf = (name: string) => {
			const d = DOORS.find((x) => x.name === name);
			if (!d) throw new Error(`${name} not derived`);
			return d;
		};
		const range = (name: string) => {
			const r = extractHandlerRange(name);
			if (!r) throw new Error(`${name} handler not sliced`);
			return r;
		};
		const [s1, e1] = range("list_blocked_on_me");
		expect(doorOf("list_blocked_on_me").kind).toBe("filtered");
		expect(
			identityBoundDoorsOf(
				SRC.slice(s1, e1),
				MASKED_SRC.slice(s1, e1),
				REAL_IDENTITY,
			),
		).toEqual(["tasks:listBlockedOnMe"]);
		expect(classify(doorOf("list_blocked_on_me"))).toBe("guarded");
		const [s2, e2] = range("check_messages");
		expect(
			identityBoundDoorsOf(
				SRC.slice(s2, e2),
				MASKED_SRC.slice(s2, e2),
				REAL_IDENTITY,
			),
		).toEqual([]);
		expect(classify(doorOf("check_messages"))).toBe("unguarded");
	});
});

// ── A mechanism present only in a comment or a string reads ABSENT ──────────
//
// Minos #1914 probe 5d38c006 (task k175awsgcw9zqde0gm19m5hjen8maf4k): the
// get_mandate filter replaced by `// was: scopeFilterGet(oauthCtx, row)` and
// `const filtered = row;` still read guarded, because presence was read on
// the raw handler text. Each mutation below is applied to an in-memory copy
// of the real tools.ts, inside the named door's own handler range; tools.ts
// itself is never edited.
describe("a filtered door's mechanism is read on masked handler code only", () => {
	const MANDATE_FILTER_HEAD =
		"const filtered = scopeFilterGet(oauthCtx ?? DENIED_SCOPE_CTX, row, [";
	const MEMORY_FILTER =
		"const filtered = scopeFilterGet(oauthCtx ?? DENIED_SCOPE_CTX, memory);";
	// get_memory's reason names the one mechanism it applies (#1914).
	const REASON_TEXT = "scopeFilterGet(oauthCtx,...)";

	const realDoor = (name: string): DerivedDoor => {
		const d = DOORS.find((x) => x.name === name);
		if (!d) throw new Error(`${name} not derived`);
		return d;
	};

	/** Replace [from, to) of `door`'s handler (offsets relative to SRC). */
	const mutate = (
		name: string,
		find: (body: string) => [number, number],
		replacement: string,
	): string => {
		const [start, end] = realDoor(name).range;
		const body = SRC.slice(start, end);
		const [from, to] = find(body);
		return SRC.slice(0, start + from) + replacement + SRC.slice(start + to);
	};

	const classifyMutated = (text: string, name: string): Bucket => {
		const door = parseToolsSource(text).registrations.find(
			(r) => r.name === name,
		);
		if (!door) throw new Error(`${name} not derived from the mutated copy`);
		return classify(door, sourceUnderTest(text));
	};

	const mandateFilterSpan = (body: string): [number, number] => {
		const from = body.indexOf(MANDATE_FILTER_HEAD);
		if (from === -1) throw new Error("get_mandate filter not found");
		const close = body.indexOf("]);", from);
		if (close === -1) throw new Error("get_mandate filter not closed");
		return [from, close + "]);".length];
	};
	const memoryFilterSpan = (body: string): [number, number] => {
		const from = body.indexOf(MEMORY_FILTER);
		if (from === -1) throw new Error("get_memory filter not found");
		return [from, from + MEMORY_FILTER.length];
	};

	it("PASS: get_mandate and get_memory, real tree, read guarded", () => {
		expect(realDoor("get_mandate").kind).toBe("filtered");
		expect(realDoor("get_memory").kind).toBe("filtered");
		expect(classify(realDoor("get_mandate"))).toBe("guarded");
		expect(classify(realDoor("get_memory"))).toBe("guarded");
	});

	it("BLOCK: get_mandate whose filter survives only in a comment reads unguarded (Minos 5d38c006)", () => {
		const text = mutate(
			"get_mandate",
			mandateFilterSpan,
			"// was: scopeFilterGet(oauthCtx, row)\n\t\t\t\tconst filtered = row;",
		);
		expect(text).toContain("// was: scopeFilterGet(oauthCtx, row)");
		expect(classifyMutated(text, "get_mandate")).toBe("unguarded");
	});

	it("BLOCK: get_memory whose filter survives only in a block comment reads unguarded", () => {
		const text = mutate(
			"get_memory",
			memoryFilterSpan,
			"/* scopeFilterGet(oauthCtx, memory) */ const filtered = memory;",
		);
		expect(classifyMutated(text, "get_memory")).toBe("unguarded");
	});

	it("BLOCK: a handler whose only mechanism is the defineTool reason string reads unguarded", () => {
		// Filter deleted outright: the one remaining occurrence in the
		// registration is the `reason:` string, which no handler span may reach.
		const text = mutate(
			"get_memory",
			memoryFilterSpan,
			"const filtered = memory;",
		);
		const door = parseToolsSource(text).registrations.find(
			(r) => r.name === "get_memory",
		);
		expect(door?.reason).toContain(REASON_TEXT);
		expect(classifyMutated(text, "get_memory")).toBe("unguarded");
	});

	it("BLOCK: a handler whose only mechanism is inside a string literal in its body reads unguarded", () => {
		const text = mutate(
			"get_memory",
			memoryFilterSpan,
			`const filtered = memory;\n\t\t\t\tconst note = "${REASON_TEXT}";\n\t\t\t\tvoid note;`,
		);
		expect(classifyMutated(text, "get_memory")).toBe("unguarded");
	});

	it("BLOCK: the same, inside a template literal", () => {
		const text = mutate(
			"get_memory",
			memoryFilterSpan,
			[
				"const filtered = memory;",
				// The `${...}` substitution is built from two halves so this
				// fixture is not a placeholder inside a plain string.
				"\t\t\t\tconst note = `scopeFilterGet(oauthCtx, $" + "{memoryId})`;",
				"\t\t\t\tvoid note;",
			].join("\n"),
		);
		expect(classifyMutated(text, "get_memory")).toBe("unguarded");
	});
});

// ── The classifier reads every door whole, fails closed, and agrees with the script ──

/** A tools.ts-shaped text holding the given registrations (each one defineTool call). */
function toolsText(
	doors: Array<{ name: string; kind: string; reason?: string; body: string }>,
): string {
	return doors
		.map(
			(d) =>
				`defineTool(server, authCtx, { kind: "${d.kind}", reason: ${JSON.stringify(
					d.reason ?? "",
				)} }, "${d.name}", "d", {}, undefined, async () => {\n${d.body}\n});`,
		)
		.join("\n");
}

function classifyNamed(text: string, name: string): Bucket {
	const sut = sourceUnderTest(text);
	const door = sut.tools.registrations.find((r) => r.name === name);
	if (door === undefined) throw new Error(`${name} not derived`);
	return classify(door, sut);
}

/** The filtered doors whose reason names two or more mechanisms. */
const MULTI_MECHANISM_DOORS = DOORS.filter(
	(d) => d.kind === "filtered" && reasonNamedMechanisms(d.reason).length >= 2,
);

/** `text` with the call-shaped `mechanism(` of one handler renamed away. */
function withoutMechanism(
	text: string,
	doorName: string,
	mechanism: string,
): string {
	const range = handlerRangeIn(parseToolsSource(text), doorName);
	if (range === null) throw new Error(`${doorName} handler not sliced`);
	const body = text
		.slice(range[0], range[1])
		.replace(
			new RegExp(`(?<![\\w$])${mechanism.replace(/[$]/g, "\\$&")}\\(`, "g"),
			`${mechanism}Removed(`,
		);
	return text.slice(0, range[0]) + body + text.slice(range[1]);
}

describe("a door is read whole, whatever the length of its handler", () => {
	it("a handler whose guard sits after 3,500 characters is read as guarded", () => {
		const padding = "\tconst filler = 1; // "
			.concat("x".repeat(60), "\n")
			.repeat(70);
		const body = `${padding}\treturn scopeFilterList(oauthCtx, rows);`;
		const guardAt = body.indexOf("scopeFilterList(");
		expect(guardAt).toBeGreaterThan(3500);
		const text = toolsText([
			{
				name: "late_guard",
				kind: "filtered",
				reason: "scoped via scopeFilterList(oauthCtx,...)",
				body,
			},
		]);
		expect(classifyNamed(text, "late_guard")).toBe("guarded");
		// control: the same handler without the call is unguarded, so the verdict
		// above comes from reading past 3,500 characters, not from the reason.
		expect(
			classifyNamed(
				text.replace("scopeFilterList(oauthCtx, rows)", "rows"),
				"late_guard",
			),
		).toBe("unguarded");
	});
});

describe("an unreadable door is red, never counted and passed over", () => {
	it("a scope kind outside the six reads unreadable and assertAllReadable throws", () => {
		const text = toolsText([
			{ name: "odd_kind", kind: "sometimes", body: "\treturn 1;" },
		]);
		const sut = sourceUnderTest(text);
		expect(classifyNamed(text, "odd_kind")).toBe("unreadable");
		expect(() => assertAllReadable(sut.tools.registrations, sut)).toThrow();
	});

	it("a registration of another shape throws at parse time", () => {
		expect(() =>
			parseToolsSource(
				'defineTool(server, authCtx, { kind: "read" }, "short", async () => 1);',
			),
		).toThrow(/shape/);
	});

	it("a readable tree passes the same assertion", () => {
		const text = toolsText([
			{ name: "fine", kind: "read", body: "\treturn 1;" },
		]);
		const sut = sourceUnderTest(text);
		expect(() => assertAllReadable(sut.tools.registrations, sut)).not.toThrow();
	});
});

describe("the test and scripts/count_unguarded_doors.py count the same tree alike", () => {
	it("the unguarded, guarded and public counts equal the script's", () => {
		const out = execFileSync(
			"python3",
			["scripts/count_unguarded_doors.py", "mcp-server/src/tools.ts"],
			{ cwd: REPO_ROOT, encoding: "utf-8" },
		);
		const read = (key: string) => {
			const m = new RegExp(`^${key}=(\\d+)$`, "m").exec(out);
			if (m === null) throw new Error(`script printed no ${key}=: ${out}`);
			return Number(m[1]);
		};
		const buckets = DOORS.map((d) => classify(d));
		const count = (b: Bucket) => buckets.filter((x) => x === b).length;
		expect({
			unguarded: count("unguarded"),
			guarded: count("guarded"),
			public: count("public"),
			unreadable: count("unreadable"),
		}).toEqual({
			unguarded: read("unguarded"),
			guarded: read("guarded"),
			public: read("public"),
			unreadable: read("unreadable"),
		});
	});
});

describe("a reason naming several mechanisms needs EVERY one applied in the handler", () => {
	it("no filtered door names a mechanism its own handler does not apply", () => {
		const lying: string[] = [];
		for (const d of DOORS) {
			if (d.kind !== "filtered") continue;
			const body = SRC.slice(d.range[0], d.range[1]);
			for (const m of reasonNamedMechanisms(d.reason)) {
				if (!mechanismInHandler(m, body)) lying.push(`${d.name}: ${m}(`);
			}
		}
		expect(lying).toEqual([]);
	});

	it("real doors with a multi-mechanism reason exist (the mutation below is not vacuous)", () => {
		expect(MULTI_MECHANISM_DOORS.length).toBeGreaterThan(0);
	});

	it("G1: removing ANY ONE named mechanism from a real multi-mechanism door turns it unguarded", () => {
		const survivors: string[] = [];
		for (const d of MULTI_MECHANISM_DOORS) {
			for (const m of reasonNamedMechanisms(d.reason)) {
				const mutant = sourceUnderTest(withoutMechanism(SRC, d.name, m));
				const again = mutant.tools.registrations.find((r) => r.name === d.name);
				if (again === undefined) throw new Error(`${d.name} lost in mutant`);
				if (classify(again, mutant) !== "unguarded")
					survivors.push(`${d.name} minus ${m}(`);
			}
		}
		expect(survivors).toEqual([]);
	});

	it("G1 control: a synthetic door naming A and B, applying only A, is unguarded; applying both, guarded", () => {
		const reason = "scoped via alphaGate(x)/betaGate(x)";
		const only = toolsText([
			{ name: "d", kind: "filtered", reason, body: "\treturn alphaGate(x);" },
		]);
		const both = toolsText([
			{
				name: "d",
				kind: "filtered",
				reason,
				body: "\tconst a = alphaGate(x);\n\treturn betaGate(a);",
			},
		]);
		expect(classifyNamed(only, "d")).toBe("unguarded");
		expect(classifyNamed(both, "d")).toBe("guarded");
	});
});
