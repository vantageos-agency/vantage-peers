// Every write to a tenant table stamps the permanent org ID, or is declared here with
// a written reason (task k1768vhaqbsf7kvtb4z8xhx6818hg19t, deliverable 2). Nothing is
// typed by hand that the code can say itself:
//   - the tables and their ID / slug columns come from `deriveTenantTables(schema)`;
//   - the sites come from the TypeScript AST and type checker over convex/**/*.ts
//     (excluding _generated, __tests__ and *.test.ts).
//
// A SITE is `*.insert(<table>, doc)` or `*.replace(...)` on a tenant table, or a
// `*.patch(...)` on a tenant table that sets its slug or ID column. A table or a
// document the checker cannot name is a site too.
//
// CLASSES. STAMPED: the ID column is set from a value that cannot be undefined, by type
// or by a preceding refusal (flow narrowing). MAYBE: the ID can be undefined (optional
// value, conditional spread, `?? undefined`, a `!` or `as` over an optional value).
// UNSTAMPED: no ID column in the document, or an explicit undefined. NO_COLUMN: the
// table has no ID column in the schema. UNRESOLVED: the table or the document cannot be
// read statically (`any`, `Record<string, unknown>`, a computed key); never STAMPED.

import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { beforeAll, describe, expect, test } from "vitest";
import {
	deriveTenantTables,
	type TenantTable,
} from "../migrations/tenantOrgIdInvariant";
import schema from "../schema";

const CONVEX_DIR = join(__dirname, "..");

type SiteClass = "STAMPED" | "MAYBE" | "UNSTAMPED" | "NO_COLUMN" | "UNRESOLVED";

type Site = {
	file: string;
	line: number;
	fn: string;
	table: string;
	op: "insert" | "replace" | "patch";
	cls: SiteClass;
};

// What one column of one document can hold at the write.
type State = "absent" | "sure" | "maybe" | "undef" | "unknown";

// One of two branches happens.
function either(a: State, b: State): State {
	if (a === b) return a;
	if (a === "unknown" || b === "unknown") return "unknown";
	const never = (s: State) => s === "absent" || s === "undef";
	return never(a) && never(b) ? "undef" : "maybe";
}

// `next` is spread or assigned over `prev`.
function over(prev: State, next: State): State {
	return next === "absent" ? prev : next;
}

function unwrap(e: ts.Expression): ts.Expression {
	while (
		ts.isParenthesizedExpression(e) ||
		ts.isAsExpression(e) ||
		ts.isSatisfiesExpression(e) ||
		ts.isNonNullExpression(e) ||
		ts.isTypeAssertionExpression(e)
	) {
		e = e.expression;
	}
	return e;
}

const NULLISH = ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void;
const OPAQUE =
	ts.TypeFlags.Any |
	ts.TypeFlags.Unknown |
	ts.TypeFlags.Never |
	ts.TypeFlags.TypeParameter;

function makeResolver(checker: ts.TypeChecker) {
	function typeState(type: ts.Type): State {
		if (type.flags & OPAQUE) return "unknown";
		const members = type.isUnion() ? type.types : [type];
		if (members.every((m) => m.flags & NULLISH)) return "undef";
		return members.some((m) => m.flags & (NULLISH | OPAQUE)) ? "maybe" : "sure";
	}

	function valueState(expr: ts.Expression): State {
		const e = unwrap(expr);
		if (ts.isConditionalExpression(e)) {
			return either(valueState(e.whenTrue), valueState(e.whenFalse));
		}
		if (
			ts.isBinaryExpression(e) &&
			(e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
				e.operatorToken.kind === ts.SyntaxKind.BarBarToken)
		) {
			const left = valueState(e.left);
			if (left === "sure") return "sure";
			const right = valueState(e.right);
			if (right === "sure") return "sure";
			return left === "undef" ? right : either(left, right);
		}
		return typeState(checker.getTypeAtLocation(e));
	}

	function fromType(type: ts.Type, col: string, at: ts.Node): State {
		if (type.flags & OPAQUE) return "unknown";
		if (type.isUnion()) {
			const members = type.types.filter((m) => !(m.flags & NULLISH));
			if (members.length === 0) return "absent";
			return members.map((m) => fromType(m, col, at)).reduce(either);
		}
		const prop = checker.getPropertyOfType(type, col);
		if (!prop) {
			return checker.getIndexInfoOfType(type, ts.IndexKind.String)
				? "unknown"
				: "absent";
		}
		const state = typeState(checker.getTypeOfSymbolAtLocation(prop, at));
		if (prop.flags & ts.SymbolFlags.Optional) {
			// TS gives `c ? { a } : {}` an `a?: undefined` on the empty side.
			if (state === "undef") return "absent";
			return state === "unknown" ? "unknown" : "maybe";
		}
		return state;
	}

	function keyName(name: ts.PropertyName): string | null {
		if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
		if (ts.isComputedPropertyName(name)) {
			const x = unwrap(name.expression);
			return ts.isStringLiteralLike(x) ? x.text : null;
		}
		return name.getText();
	}

	function docState(
		expr: ts.Expression,
		col: string,
		use: ts.Node,
		seen: Set<ts.Symbol> = new Set(),
	): State {
		const e = unwrap(expr);
		if (ts.isObjectLiteralExpression(e)) {
			let state: State = "absent";
			for (const p of e.properties) {
				if (ts.isSpreadAssignment(p)) {
					state = over(state, docState(p.expression, col, use, seen));
					continue;
				}
				const key = p.name ? keyName(p.name) : null;
				if (key === null) {
					if (state !== "sure") state = "unknown";
				} else if (key === col) {
					if (ts.isPropertyAssignment(p)) state = valueState(p.initializer);
					else if (ts.isShorthandPropertyAssignment(p)) {
						state = typeState(checker.getTypeAtLocation(p.name));
					} else state = "unknown";
				}
			}
			return state;
		}
		if (ts.isConditionalExpression(e)) {
			return either(
				docState(e.whenTrue, col, use, seen),
				docState(e.whenFalse, col, use, seen),
			);
		}
		if (
			ts.isBinaryExpression(e) &&
			e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
		) {
			return either("absent", docState(e.right, col, use, seen));
		}
		if (ts.isIdentifier(e)) {
			const symbol = checker.getSymbolAtLocation(e);
			const decl = symbol?.valueDeclaration;
			if (
				symbol &&
				!seen.has(symbol) &&
				decl &&
				ts.isVariableDeclaration(decl) &&
				decl.initializer
			) {
				const next = new Set(seen).add(symbol);
				return afterWrites(
					docState(decl.initializer, col, use, next),
					symbol,
					decl,
					col,
					use,
					next,
				);
			}
		}
		return fromType(checker.getTypeAtLocation(e), col, e);
	}

	// `doc.col = v`, `doc[k] = v`, `doc = x` and `Object.assign(doc, x)` between the
	// declaration and the write. A write in a nested block may or may not happen.
	function afterWrites(
		initial: State,
		symbol: ts.Symbol,
		decl: ts.VariableDeclaration,
		col: string,
		use: ts.Node,
		seen: Set<ts.Symbol>,
	): State {
		let state = initial;
		const home = decl.parent.parent.parent; // list -> statement -> block
		const isDoc = (x: ts.Expression) => {
			const u = unwrap(x);
			return ts.isIdentifier(u) && checker.getSymbolAtLocation(u) === symbol;
		};
		const apply = (node: ts.Node, next: State) => {
			let n: ts.Node = node;
			while (n.parent && !ts.isExpressionStatement(n)) n = n.parent;
			const certain = n.parent === home;
			state = certain ? over(state, next) : either(state, over(state, next));
		};
		const visit = (node: ts.Node) => {
			if (node.pos >= use.pos) return;
			if (
				ts.isBinaryExpression(node) &&
				(node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
					node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken)
			) {
				const left = node.left;
				if (ts.isPropertyAccessExpression(left) && isDoc(left.expression)) {
					if (left.name.text === col) apply(node, valueState(node.right));
				} else if (
					ts.isElementAccessExpression(left) &&
					isDoc(left.expression)
				) {
					const k = unwrap(left.argumentExpression);
					if (!ts.isStringLiteralLike(k)) apply(node, "unknown");
					else if (k.text === col) apply(node, valueState(node.right));
				} else if (isDoc(left)) {
					apply(node, docState(node.right, col, node, seen));
				}
			} else if (
				ts.isCallExpression(node) &&
				node.expression.getText() === "Object.assign" &&
				node.arguments.length > 1 &&
				isDoc(node.arguments[0])
			) {
				for (const source of node.arguments.slice(1)) {
					apply(node, docState(source, col, node, seen));
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(home);
		return state;
	}

	// The table names an `Id<...>` expression can belong to, or null.
	function tablesOfId(expr: ts.Expression): string[] | null {
		const read = (type: ts.Type, at: ts.Node): string[] | null => {
			const members = type.isUnion()
				? type.types.filter((m) => !(m.flags & NULLISH))
				: [type];
			const names: string[] = [];
			for (const member of members) {
				const prop = checker.getPropertyOfType(member, "__tableName");
				if (!prop) return null;
				const t = checker.getTypeOfSymbolAtLocation(prop, at);
				for (const lit of t.isUnion() ? t.types : [t]) {
					if (!lit.isStringLiteral()) return null;
					names.push(lit.value);
				}
			}
			return names.length > 0 ? [...new Set(names)] : null;
		};
		return (
			read(checker.getTypeAtLocation(expr), expr) ??
			read(checker.getTypeAtLocation(unwrap(expr)), expr)
		);
	}

	function tablesOfName(expr: ts.Expression): string[] | null {
		const e = unwrap(expr);
		if (ts.isStringLiteralLike(e)) return [e.text];
		const type = checker.getTypeAtLocation(e);
		const members = type.isUnion() ? type.types : [type];
		return members.every((m) => m.isStringLiteral())
			? members.map((m) => (m as ts.StringLiteralType).value)
			: null;
	}

	return { docState, tablesOfId, tablesOfName };
}

// The name of the top-level declaration holding the node (the Convex export name).
function enclosingName(node: ts.Node): string {
	let top: ts.Node = node;
	while (top.parent && !ts.isSourceFile(top.parent)) top = top.parent;
	if (ts.isFunctionDeclaration(top) && top.name) return top.name.text;
	if (ts.isVariableStatement(top)) {
		return top.declarationList.declarations[0].name.getText();
	}
	return "<module>";
}

function sweep(
	checker: ts.TypeChecker,
	files: { source: ts.SourceFile; name: string }[],
	tables: TenantTable[],
): Site[] {
	const { docState, tablesOfId, tablesOfName } = makeResolver(checker);
	const byName = new Map(tables.map((t) => [t.table, t]));
	const anyColumns = [
		...new Set(
			tables.flatMap((t) =>
				[t.idField, t.slugField].filter((c): c is string => c !== null),
			),
		),
	];
	const sites: Site[] = [];

	for (const { source, name } of files) {
		const visit = (node: ts.Node) => {
			ts.forEachChild(node, visit);
			if (
				!ts.isCallExpression(node) ||
				!ts.isPropertyAccessExpression(node.expression)
			) {
				return;
			}
			const op = node.expression.name.text;
			if (op !== "insert" && op !== "replace" && op !== "patch") return;
			const args = node.arguments;
			if (args.length < 2) return;
			const dbLike = /db$/i.test(node.expression.expression.getText(source));
			const first = unwrap(args[0]);
			const namesTable =
				op === "insert" &&
				ts.isStringLiteralLike(first) &&
				byName.has(first.text);
			if (!dbLike && !namesTable) return;

			const doc = args[args.length - 1];
			const named =
				op === "insert" || args.length === 3
					? tablesOfName(args[0])
					: tablesOfId(args[0]);
			const line =
				source.getLineAndCharacterOfPosition(node.expression.name.getStart())
					.line + 1;
			const push = (table: string, cls: SiteClass) =>
				sites.push({
					file: name,
					line,
					fn: enclosingName(node),
					table,
					op,
					cls,
				});

			if (named === null) {
				const touches =
					op !== "patch" ||
					anyColumns.some((c) => docState(doc, c, node) !== "absent");
				if (touches) push("?", "UNRESOLVED");
				return;
			}
			for (const table of named) {
				const t = byName.get(table);
				if (!t) continue;
				const id: State | null =
					t.idField === null ? null : docState(doc, t.idField, node);
				const slug: State =
					t.slugField === null ? "absent" : docState(doc, t.slugField, node);
				if (op === "patch" && slug === "absent") {
					if (id === null || id === "absent") continue;
				}
				if (id === null) push(table, "NO_COLUMN");
				else if (id === "sure") push(table, "STAMPED");
				else if (id === "maybe") push(table, "MAYBE");
				else if (id === "unknown") push(table, "UNRESOLVED");
				else push(table, "UNSTAMPED");
			}
		};
		visit(source);
	}
	return sites.sort(
		(a, b) =>
			a.table.localeCompare(b.table) ||
			a.file.localeCompare(b.file) ||
			a.line - b.line,
	);
}

// ---------------------------------------------------------------------------------
// The declared exceptions. Only what the two earlier regex sweeps already declared
// (tenantOrgIdInsertSweep, clerkOrgIdInsertSweep), with their reasons. `sites` is the
// number of non-STAMPED writes the entry covers: one more in the same function fails.

type Declared = {
	file: string;
	fn: string;
	table: string;
	sites: number;
	reason: string;
};

const WAITER_REASON =
	"unblockWaitersOn: a system message and its receipt to a waiting task's assignee. A waiter of a CLIENT org stamps both with the waiter's org (`...clientStamp`, pinned by blockerNoticeTenantStamp.test.ts); a FLEET waiter (unstamped or operator-stamped) leaves them unstamped by the fleet decision (Pi receipt k9768tz43k6dvy6bgvgz9p4x2x8hcw85).";
const DEPLOY_REASON =
	"createDeployTaskWithDedup and createOrUpdateReviewTask: webhook automation over this repo's own pull requests; `orgId: undefined` on purpose.";
const CATALOG_REASON =
	"seedDefaultProfiles and seedTestTenantTrio: hard-coded catalog profiles that carry no clerkOrgSlug (master, client-generic, public-readonly, test trio).";

const DECLARED: Declared[] = [
	{
		file: "tasks.ts",
		fn: "unblockWaitersOn",
		table: "messages",
		sites: 1,
		reason: WAITER_REASON,
	},
	{
		file: "tasks.ts",
		fn: "unblockWaitersOn",
		table: "messageReceipts",
		sites: 1,
		reason: WAITER_REASON,
	},
	{
		file: "tasks.ts",
		fn: "createDeployTaskWithDedup",
		table: "tasks",
		sites: 2,
		reason: DEPLOY_REASON,
	},
	{
		file: "tasks.ts",
		fn: "createOrUpdateReviewTask",
		table: "tasks",
		sites: 1,
		reason: DEPLOY_REASON,
	},
	{
		file: "oauth.ts",
		fn: "seedDefaultProfiles",
		table: "oauth_scope_profiles",
		sites: 1,
		reason: CATALOG_REASON,
	},
	{
		file: "oauth.ts",
		fn: "seedTestTenantTrio",
		table: "oauth_scope_profiles",
		sites: 1,
		reason: CATALOG_REASON,
	},
];

const keyOf = (s: { file: string; fn: string; table: string }) =>
	`${s.file}::${s.fn}::${s.table}`;
const show = (s: Site) =>
	`${s.cls.padEnd(10)} ${s.table} ${s.op} convex/${s.file}:${s.line} ${s.fn}`;

// ---------------------------------------------------------------------------------

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		if (e.isDirectory()) {
			return e.name === "__tests__" || e.name === "_generated"
				? []
				: sourceFiles(join(dir, e.name));
		}
		return e.name.endsWith(".ts") && !/\.test\.tsx?$/.test(e.name)
			? [join(dir, e.name)]
			: [];
	});
}

function compilerOptions(): ts.CompilerOptions {
	const path = join(CONVEX_DIR, "tsconfig.json");
	const read = ts.readConfigFile(path, ts.sys.readFile);
	return ts.parseJsonConfigFileContent(read.config, ts.sys, CONVEX_DIR).options;
}

function sweepRepository(tables: TenantTable[]): Site[] {
	const paths = sourceFiles(CONVEX_DIR);
	const program = ts.createProgram(paths, compilerOptions());
	const files = paths.map((p) => {
		const source = program.getSourceFile(p);
		if (!source) throw new Error(`sweep: ${p} is not in the program`);
		return { source, name: relative(CONVEX_DIR, p) };
	});
	return sweep(program.getTypeChecker(), files, tables);
}

// ---------------------------------------------------------------------------------
// Fixtures: synthetic sources, both directions for each class.

const PRELUDE = `
type Id<T extends string> = string & { __tableName: T };
declare const ctx: { db: {
	insert(t: string, d: unknown): Promise<void>;
	patch(id: string, d: unknown): Promise<void>;
	replace(id: string, d: unknown): Promise<void>;
} };
declare const sure: string;
declare const opt: string | undefined;
declare const loose: any;
declare const cond: boolean;
declare const rowId: Id<"rows">;
declare const otherId: Id<"other">;
export {};
`;

const FIXTURE_TABLES: TenantTable[] = [
	{ table: "rows", slugField: "orgId", idField: "clerkOrgId" },
	{ table: "slugs", slugField: "orgId", idField: null },
];

// name -> [body, expected "table:CLASS" list]
const FIXTURES: Record<string, [string, string[]]> = {
	insertSure: [
		`ctx.db.insert("rows", { clerkOrgId: sure });`,
		["rows:STAMPED"],
	],
	insertOptional: [
		`ctx.db.insert("rows", { clerkOrgId: opt });`,
		["rows:MAYBE"],
	],
	insertAfterRefusal: [
		`if (opt === undefined) throw new Error("x");
		ctx.db.insert("rows", { clerkOrgId: opt });`,
		["rows:STAMPED"],
	],
	shorthandAfterRefusal: [
		`const clerkOrgId = opt;
		if (!clerkOrgId) throw new Error("x");
		ctx.db.insert("rows", { clerkOrgId });`,
		["rows:STAMPED"],
	],
	shorthandOptional: [
		`const clerkOrgId = opt;
		ctx.db.insert("rows", { clerkOrgId });`,
		["rows:MAYBE"],
	],
	nonNullAssertionIsNotARefusal: [
		`ctx.db.insert("rows", { clerkOrgId: opt! });`,
		["rows:MAYBE"],
	],
	coalesceUndefined: [
		`ctx.db.insert("rows", { clerkOrgId: opt ?? undefined });`,
		["rows:MAYBE"],
	],
	coalesceSure: [
		`ctx.db.insert("rows", { clerkOrgId: opt ?? sure });`,
		["rows:STAMPED"],
	],
	conditionalSpread: [
		`ctx.db.insert("rows", { ...(opt !== undefined ? { clerkOrgId: opt } : {}) });`,
		["rows:MAYBE"],
	],
	andSpread: [
		`ctx.db.insert("rows", { ...(cond && { clerkOrgId: sure }) });`,
		["rows:MAYBE"],
	],
	sureSpread: [
		`const stamp = { clerkOrgId: sure };
		ctx.db.insert("rows", { ...stamp });`,
		["rows:STAMPED"],
	],
	noColumnInDoc: [
		`ctx.db.insert("rows", { orgId: sure });`,
		["rows:UNSTAMPED"],
	],
	explicitUndefined: [
		`ctx.db.insert("rows", { clerkOrgId: undefined });`,
		["rows:UNSTAMPED"],
	],
	tableWithoutIdColumn: [
		`ctx.db.insert("slugs", { orgId: sure });`,
		["slugs:NO_COLUMN"],
	],
	notATenantTable: [`ctx.db.insert("other", { orgId: sure });`, []],
	variableTable: [
		`const t: "rows" | "other" = cond ? "rows" : "other";
		ctx.db.insert(t, { clerkOrgId: sure });`,
		["rows:STAMPED"],
	],
	unknownTable: [
		`ctx.db.insert(loose, { clerkOrgId: sure });`,
		["?:UNRESOLVED"],
	],
	anyDocument: [`ctx.db.insert("rows", loose);`, ["rows:UNRESOLVED"]],
	anyValue: [
		`ctx.db.insert("rows", { clerkOrgId: loose });`,
		["rows:UNRESOLVED"],
	],
	anySpreadThenSure: [
		`ctx.db.insert("rows", { ...loose, clerkOrgId: sure });`,
		["rows:STAMPED"],
	],
	variableDocument: [
		`const doc = { clerkOrgId: sure };
		ctx.db.insert("rows", doc);`,
		["rows:STAMPED"],
	],
	helperCallSure: [
		`const make = () => ({ clerkOrgId: sure });
		ctx.db.insert("rows", make());`,
		["rows:STAMPED"],
	],
	helperCallOptional: [
		`const make = (): { clerkOrgId?: string } => ({});
		ctx.db.insert("rows", make());`,
		["rows:MAYBE"],
	],
	replaceSure: [
		`ctx.db.replace(rowId, { clerkOrgId: sure });`,
		["rows:STAMPED"],
	],
	replaceBare: [`ctx.db.replace(rowId, { orgId: sure });`, ["rows:UNSTAMPED"]],
	patchUnrelated: [`ctx.db.patch(rowId, { status: "x" });`, []],
	patchSlugOnly: [`ctx.db.patch(rowId, { orgId: sure });`, ["rows:UNSTAMPED"]],
	patchSlugAndId: [
		`ctx.db.patch(rowId, { orgId: sure, clerkOrgId: sure });`,
		["rows:STAMPED"],
	],
	patchClearsId: [
		`ctx.db.patch(rowId, { clerkOrgId: undefined });`,
		["rows:UNSTAMPED"],
	],
	patchOtherTable: [`ctx.db.patch(otherId, { orgId: sure });`, []],
	patchBuiltLater: [
		`const patch: { orgId?: string; clerkOrgId?: string } = {};
		if (cond) patch.orgId = sure;
		ctx.db.patch(rowId, patch);`,
		["rows:UNSTAMPED"],
	],
	patchBuiltUnrelated: [
		`const patch: { orgId?: string; status?: string } = {};
		patch.status = sure;
		ctx.db.patch(rowId, patch);`,
		[],
	],
	patchOpenRecord: [
		`const patch: Record<string, unknown> = loose;
		ctx.db.patch(rowId, patch);`,
		["rows:UNRESOLVED"],
	],
	patchUnknownId: [`ctx.db.patch(loose, { orgId: sure });`, ["?:UNRESOLVED"]],
};

function sweepFixtures(): Map<string, string[]> {
	const sources = new Map(
		Object.entries(FIXTURES).map(([name, [body]]) => [
			`/fixtures/${name}.ts`,
			`${PRELUDE}\nexport const ${name} = () => {\n${body}\n};\n`,
		]),
	);
	const options: ts.CompilerOptions = {
		strict: true,
		noEmit: true,
		target: ts.ScriptTarget.ESNext,
		types: [],
		skipLibCheck: true,
	};
	const host = ts.createCompilerHost(options);
	const fromDisk = host.getSourceFile.bind(host);
	host.getSourceFile = (file, language, ...rest) => {
		const text = sources.get(file);
		return text === undefined
			? fromDisk(file, language, ...rest)
			: ts.createSourceFile(file, text, language, true);
	};
	host.fileExists = (file) => sources.has(file) || ts.sys.fileExists(file);
	const program = ts.createProgram([...sources.keys()], options, host);
	const files = [...sources.keys()].map((path) => ({
		source: program.getSourceFile(path) as ts.SourceFile,
		name: path.slice("/fixtures/".length, -".ts".length),
	}));
	const out = new Map<string, string[]>(files.map((f) => [f.name, []]));
	for (const s of sweep(program.getTypeChecker(), files, FIXTURE_TABLES)) {
		out.get(s.file)?.push(`${s.table}:${s.cls}`);
	}
	return out;
}

describe("sweep rules on synthetic sources", () => {
	let results: Map<string, string[]>;
	beforeAll(() => {
		results = sweepFixtures();
	}, 120_000);

	test.each(Object.keys(FIXTURES))("%s", (name) => {
		expect(results.get(name)).toEqual(FIXTURES[name][1]);
	});
});

describe("every write to a tenant table stamps the permanent org ID", () => {
	let sites: Site[];
	beforeAll(() => {
		const tables = deriveTenantTables(
			schema.tables as unknown as Parameters<typeof deriveTenantTables>[0],
		);
		expect(tables.length).toBeGreaterThan(0);
		sites = sweepRepository(tables);
		const count = (c: SiteClass) => sites.filter((s) => s.cls === c).length;
		console.log(
			[
				`tenant tables: ${tables.length}; sites: ${sites.length}`,
				`STAMPED ${count("STAMPED")} MAYBE ${count("MAYBE")} UNSTAMPED ${count("UNSTAMPED")} NO_COLUMN ${count("NO_COLUMN")} UNRESOLVED ${count("UNRESOLVED")}`,
				...sites.map(show),
			].join("\n"),
		);
	}, 300_000);

	test("the sweep sees writes, and some are stamped", () => {
		expect(sites.some((s) => s.cls === "STAMPED")).toBe(true);
	});

	test("every declaration still matches the sites it names", () => {
		for (const d of DECLARED) {
			const found = sites.filter(
				(s) => keyOf(s) === keyOf(d) && s.cls !== "STAMPED",
			);
			expect(found.length, keyOf(d)).toBe(d.sites);
			expect(d.reason.length).toBeGreaterThan(20);
		}
	});

	test("nothing is outside STAMPED except the declared sites", () => {
		const left = new Map(DECLARED.map((d) => [keyOf(d), d.sites]));
		const outside = sites.filter((s) => {
			if (s.cls === "STAMPED") return false;
			const n = left.get(keyOf(s)) ?? 0;
			if (n === 0) return true;
			left.set(keyOf(s), n - 1);
			return false;
		});
		expect(
			outside.length,
			`\n${outside.length} undeclared sites:\n${outside.map(show).join("\n")}\n`,
		).toBe(0);
	});
});
