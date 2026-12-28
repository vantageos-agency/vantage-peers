// THE RULE: a row that carries an organisation's slug or label also carries its
// permanent ID. A row with neither is a fleet row (task k1768vhaqbsf7kvtb4z8xhx6818hg19t).
// Nothing is typed by hand that the code can say itself:
//   - the tables and their ID / slug columns come from `deriveTenantTables(schema)`;
//   - the sites come from the TypeScript AST and type checker over convex/**/*.ts
//     (excluding _generated, __tests__ and *.test.ts).
//
// A SITE is `*.insert(<table>, doc)` or `*.replace(...)` on a tenant table, or a
// `*.patch(...)` on a tenant table that sets its slug or ID column. A table or a
// document the checker cannot name is a site too. A document is read as the set of
// shapes it can take, so the slug and the ID are judged TOGETHER in each shape.
//
// CLASSES.
//   SPLIT       some shape can set the slug while the ID can be undefined, or a patch
//               clears the ID alone. Always a failure: it cannot be declared.
//   STAMPED     every shape sets the ID.
//   PAIRED      every shape that sets a slug sets the ID; the others set no slug.
//   NO_SLUG     no shape sets a slug, and the ID is not certain.
//   NO_COLUMN   the table has no ID column in the schema.
//   UNRESOLVED  the table or the document cannot be read statically (`any`, an open
//               record, a computed key).
// STAMPED and PAIRED pass. The other three pass only through DECLARED.
// The writes that can still set a slug without its ID are the NAMED_SPLITS below.
//
// NOT SEEN: three write forms. None occurs in convex/ today: with
//   F='--include=*.ts --exclude=*.test.ts --exclude-dir=__tests__ --exclude-dir=_generated convex'
// each search below, run from the repository root, returns nothing.
//   - `ctx.db["insert"](...)`:
//       grep -rnE 'db\[' $F
//   - a writer held in a variable whose name does not end in `db`:
//       grep -rnE '(const|let) +[A-Za-z_]+ *= *(ctx\.)?db *[;,)]|[{,] *db *: *[A-Za-z_]+ *[,}] *= *ctx' $F
//   - an ID removed with `delete` before the write:
//       grep -rnE 'delete +[^;]*(clerkOrgId|tenantOrgId)' $F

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

type SiteClass =
	| "SPLIT"
	| "STAMPED"
	| "PAIRED"
	| "NO_SLUG"
	| "NO_COLUMN"
	| "UNRESOLVED";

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

// One shape a document can take: what its slug and ID columns hold together.
type Shape = { slug: State; id: State };
type Columns = { slug: string | null; id: string | null };

const NOTHING: Shape = { slug: "absent", id: "absent" };

const distinct = (shapes: Shape[]): Shape[] => [
	...new Map(shapes.map((x) => [`${x.slug}/${x.id}`, x])).values(),
];

// Every shape of `prev` with every shape of `next` spread over it.
const spread = (prev: Shape[], next: Shape[]): Shape[] =>
	distinct(
		prev.flatMap((p) =>
			next.map((n) => ({ slug: over(p.slug, n.slug), id: over(p.id, n.id) })),
		),
	);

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

	function propState(type: ts.Type, col: string | null, at: ts.Node): State {
		if (col === null) return "absent";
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

	function fromType(type: ts.Type, cols: Columns, at: ts.Node): Shape[] {
		if (type.flags & OPAQUE) return [{ slug: "unknown", id: "unknown" }];
		if (type.isUnion()) {
			const members = type.types.filter((m) => !(m.flags & NULLISH));
			if (members.length === 0) return [NOTHING];
			return distinct(members.flatMap((m) => fromType(m, cols, at)));
		}
		return [
			{
				slug: propState(type, cols.slug, at),
				id: propState(type, cols.id, at),
			},
		];
	}

	function keyName(name: ts.PropertyName): string | null {
		if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
		if (ts.isComputedPropertyName(name)) {
			const x = unwrap(name.expression);
			return ts.isStringLiteralLike(x) ? x.text : null;
		}
		return name.getText();
	}

	// `shape` with one column set, when `col` is one of the two.
	const assign = (cols: Columns, col: string, state: State): Shape => ({
		slug: col === cols.slug ? state : "absent",
		id: col === cols.id ? state : "absent",
	});

	function docShapes(
		expr: ts.Expression,
		cols: Columns,
		use: ts.Node,
		seen: Set<ts.Symbol> = new Set(),
	): Shape[] {
		const e = unwrap(expr);
		if (ts.isAwaitExpression(e)) {
			return fromType(checker.getTypeAtLocation(e), cols, e);
		}
		if (ts.isObjectLiteralExpression(e)) {
			let shapes: Shape[] = [NOTHING];
			for (const p of e.properties) {
				if (ts.isSpreadAssignment(p)) {
					shapes = spread(shapes, docShapes(p.expression, cols, use, seen));
					continue;
				}
				const key = p.name ? keyName(p.name) : null;
				if (key === null) {
					shapes = distinct(
						shapes.map((x) => ({
							slug: x.slug === "sure" ? x.slug : "unknown",
							id: x.id === "sure" ? x.id : "unknown",
						})),
					);
				} else if (key === cols.slug || key === cols.id) {
					let state: State = "unknown";
					if (ts.isPropertyAssignment(p)) state = valueState(p.initializer);
					else if (ts.isShorthandPropertyAssignment(p)) {
						state = typeState(checker.getTypeAtLocation(p.name));
					}
					shapes = spread(shapes, [assign(cols, key, state)]);
				}
			}
			return shapes;
		}
		if (ts.isConditionalExpression(e)) {
			return distinct([
				...docShapes(e.whenTrue, cols, use, seen),
				...docShapes(e.whenFalse, cols, use, seen),
			]);
		}
		if (
			ts.isBinaryExpression(e) &&
			e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
		) {
			return distinct([NOTHING, ...docShapes(e.right, cols, use, seen)]);
		}
		if (ts.isIdentifier(e)) {
			const symbol = checker.getSymbolAtLocation(e);
			const decl = symbol?.valueDeclaration;
			if (
				symbol &&
				!seen.has(symbol) &&
				decl &&
				ts.isVariableDeclaration(decl) &&
				decl.initializer &&
				// An awaited helper is read from its declared type, at the use.
				!ts.isAwaitExpression(unwrap(decl.initializer))
			) {
				const next = new Set(seen).add(symbol);
				return afterWrites(
					docShapes(decl.initializer, cols, use, next),
					symbol,
					decl,
					cols,
					use,
					next,
				);
			}
		}
		return fromType(checker.getTypeAtLocation(e), cols, e);
	}

	// `doc.col = v`, `doc[k] = v`, `doc = x` and `Object.assign(doc, x)` between the
	// declaration and the write. A write in a nested block may or may not happen.
	function afterWrites(
		initial: Shape[],
		symbol: ts.Symbol,
		decl: ts.VariableDeclaration,
		cols: Columns,
		use: ts.Node,
		seen: Set<ts.Symbol>,
	): Shape[] {
		let shapes = initial;
		const home = decl.parent.parent.parent; // list -> statement -> block
		const isDoc = (x: ts.Expression) => {
			const u = unwrap(x);
			return ts.isIdentifier(u) && checker.getSymbolAtLocation(u) === symbol;
		};
		const apply = (node: ts.Node, next: Shape[]) => {
			let n: ts.Node = node;
			while (n.parent && !ts.isExpressionStatement(n)) n = n.parent;
			const written = spread(shapes, next);
			shapes =
				n.parent === home ? written : distinct([...shapes, ...written]);
		};
		const one = (col: string, state: State) => [assign(cols, col, state)];
		const visit = (node: ts.Node) => {
			if (node.pos >= use.pos) return;
			if (
				ts.isBinaryExpression(node) &&
				(node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
					node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken)
			) {
				const left = node.left;
				if (ts.isPropertyAccessExpression(left) && isDoc(left.expression)) {
					apply(node, one(left.name.text, valueState(node.right)));
				} else if (
					ts.isElementAccessExpression(left) &&
					isDoc(left.expression)
				) {
					const k = unwrap(left.argumentExpression);
					if (ts.isStringLiteralLike(k)) {
						apply(node, one(k.text, valueState(node.right)));
					} else apply(node, [{ slug: "unknown", id: "unknown" }]);
				} else if (isDoc(left)) {
					apply(node, docShapes(node.right, cols, node, seen));
				}
			} else if (
				ts.isCallExpression(node) &&
				node.expression.getText() === "Object.assign" &&
				node.arguments.length > 1 &&
				isDoc(node.arguments[0])
			) {
				for (const source of node.arguments.slice(1)) {
					apply(node, docShapes(source, cols, node, seen));
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(home);
		return shapes;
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

	return { docShapes, tablesOfId, tablesOfName };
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

// The class of one write from the shapes its document can take.
function classify(
	shapes: Shape[],
	table: TenantTable,
	op: Site["op"],
): SiteClass | null {
	const sets = (x: State) => x === "sure" || x === "maybe";
	if (
		op === "patch" &&
		shapes.every((x) => x.slug === "absent" && x.id === "absent")
	) {
		return null;
	}
	if (table.idField === null) return "NO_COLUMN";
	const split = shapes.some(
		(x) =>
			(sets(x.slug) && x.id !== "sure" && x.id !== "unknown") ||
			(op === "patch" &&
				table.slugField !== null &&
				x.slug === "absent" &&
				x.id === "undef"),
	);
	if (split) return "SPLIT";
	if (shapes.every((x) => x.id === "sure")) return "STAMPED";
	if (shapes.some((x) => x.id !== "sure" && [x.slug, x.id].includes("unknown"))) {
		return "UNRESOLVED";
	}
	return shapes.some((x) => sets(x.slug)) ? "PAIRED" : "NO_SLUG";
}

function sweep(
	checker: ts.TypeChecker,
	files: { source: ts.SourceFile; name: string }[],
	tables: TenantTable[],
): Site[] {
	const { docShapes, tablesOfId, tablesOfName } = makeResolver(checker);
	const byName = new Map(tables.map((t) => [t.table, t]));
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

			const shapesFor = (t: TenantTable) =>
				docShapes(doc, { slug: t.slugField, id: t.idField }, node);
			if (named === null) {
				const touches =
					op !== "patch" ||
					tables.some((t) =>
						shapesFor(t).some((x) => x.slug !== "absent" || x.id !== "absent"),
					);
				// The table is unknown, but a shape that names a slug without its ID
				// for any tenant table is still a failure.
				const splits = tables.some(
					(t) =>
						t.slugField !== null &&
						t.idField !== null &&
						shapesFor(t).some(
							(x) =>
								(x.slug === "sure" || x.slug === "maybe") &&
								x.id !== "sure" &&
								x.id !== "unknown",
						),
				);
				if (touches) push("?", splits ? "SPLIT" : "UNRESOLVED");
				return;
			}
			for (const table of named) {
				const t = byName.get(table);
				if (!t) continue;
				const cls = classify(shapesFor(t), t, op);
				if (cls !== null) push(table, cls);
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
// The declared exceptions. `sites` is the number of writes the entry covers: one more
// in the same function fails. A SPLIT site is never covered here: the few that exist
// are named one by one in NAMED_SPLITS.

type Declared = {
	file: string;
	fn: string;
	table: string;
	sites: number;
	reason: string;
};

// The writes that can set a slug without its ID, one site each. Any other fails.
const SELF_HOST_NAME_ONLY =
	"Name-only write, possible on self-host alone (no operator organisation): `namespaceOrgStamp` refuses it everywhere else. Pinned by okfImportNameOnly.test.ts.";
const NAMED_SPLITS = new Map<string, string>([
	["okfBundle.ts::_insertImportedBriefing::briefingNotes", SELF_HOST_NAME_ONLY],
	["okfBundle.ts::_insertImportedTask::tasks", SELF_HOST_NAME_ONLY],
]);

const ID_ONLY =
	"Migration that writes only the permanent ID column, never a slug; the column name is computed, so the sweep cannot read it.";
const ACTOR =
	"Migration that writes only actor or agent ID columns, no org column; the patch is built with computed keys.";
const UPDATE =
	"Update whose arguments name no org column; the patch is built from the arguments, so the sweep cannot read it.";
const GENERIC =
	"backfill_org_stamp commit: both columns of the table together (orgId+clerkOrgId or tenantId+tenantOrgId), a row whose org has no ID is skipped and counted; the table is generic.";
const MEMORY =
	"Memory rows have no slug column: the ID is optional on a fleet row. A team namespace naming an org with no ID is refused on import and ingest, and a member with no ID cannot write.";
const ROUTE =
	"githubRepoMapping: a fleet row carries the operator's ID, when there is one, and no slug.";
const ROLLBACK =
	"Rollback: clears the columns a migration added; it writes no slug.";
const AUTOMATION =
	"Fleet row written with neither column: automation over this repo's own pull requests.";
const EXTERNAL =
	"issues:createExternal writes no org column: a fleet row.";
const CATALOG =
	"Hard-coded catalog profiles with no clerkOrgSlug (master, client-generic, public-readonly, test trio).";
const ELSEWHERE =
	"oauth_person_codes and the durable OKF export tables keep the permanent ID in another column than the one the schema derivation reads.";

const REQUEST =
	"A pending organisation request belongs to no tenant yet: no organisation exists. The ID is written at approval, from the provisioned mapping.";
const DECLARED: Declared[] = [
	{ file: "organizationRequests.ts", fn: "requestOrganization", table: "organization_requests", sites: 1, reason: REQUEST },
	{ file: "migrations/backfill_seat_memory_org_stamp.ts", fn: "revert", table: "memories", sites: 1, reason: ROLLBACK },
	{ file: "migrations/clientRowOrgStamp.ts", fn: "clearStamp", table: "diary", sites: 1, reason: ROLLBACK },
	{ file: "migrations/clientRowOrgStamp.ts", fn: "clearStamp", table: "memories", sites: 1, reason: ROLLBACK },
	{ file: "migrations/clientRowOrgStamp.ts", fn: "clearStamp", table: "messageReceipts", sites: 1, reason: ROLLBACK },
	{ file: "migrations/clientRowOrgStamp.ts", fn: "clearStamp", table: "messages", sites: 1, reason: ROLLBACK },
	{ file: "migrations/orphanOrgStamp.ts", fn: "clearStamp", table: "briefingNotes", sites: 1, reason: ROLLBACK },
	{ file: "migrations/orphanOrgStamp.ts", fn: "clearStamp", table: "diary", sites: 1, reason: ROLLBACK },
	{ file: "migrations/orphanOrgStamp.ts", fn: "clearStamp", table: "messageReceipts", sites: 1, reason: ROLLBACK },
	{ file: "migrations/orphanOrgStamp.ts", fn: "clearStamp", table: "messages", sites: 1, reason: ROLLBACK },
	{ file: "migrations/orphanOrgStamp.ts", fn: "clearStamp", table: "missions", sites: 1, reason: ROLLBACK },
	{ file: "migrations/orphanOrgStamp.ts", fn: "clearStamp", table: "tasks", sites: 1, reason: ROLLBACK },
	{ file: "migrations/authorBackfill.ts", fn: "stamp", table: "?", sites: 1, reason: ACTOR },
	{ file: "migrations/backfill_org_stamp.ts", fn: "walk", table: "?", sites: 1, reason: GENERIC },
	{ file: "migrations/fleetWriteStamp.ts", fn: "run", table: "?", sites: 1, reason: ID_ONLY },
	{ file: "migrations/fleetWriteStamp.ts", fn: "revert", table: "?", sites: 1, reason: ROLLBACK },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "agent_credentials", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "agent_credentials", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "agent_relations", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "agent_relations", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "agents", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "agents", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "briefingNotes", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "briefingNotes", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "bulk_complete_runs", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "bulk_complete_runs", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "businessUnits", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "businessUnits", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "diary", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "diary", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "githubRepoMapping", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "githubRepoMapping", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "iframeEmbedSessions", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "iframeEmbedSessions", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "issues", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "kbUploads", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "issues", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "kbUploads", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "memberWriterRoles", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "memberWriterRoles", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "messageReceipts", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "messageReceipts", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "messages", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "messages", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "missions", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "missions", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "oauth_access_tokens", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "oauth_access_tokens", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "oauth_scope_profiles", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "oauth_scope_profiles", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "orgMembership", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "orgMembership", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "recurringTasks", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "recurringTasks", sites: 1, reason: ID_ONLY },
	{ file: "migrations/backfill_org_clerk_id.ts", fn: "run", table: "tasks", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "tasks", sites: 1, reason: ID_ONLY },
	{ file: "migrations/restamp_clerk_ids.ts", fn: "run", table: "client_org_mapping", sites: 1, reason: ID_ONLY },
	{ file: "briefingNotes.ts", fn: "update", table: "briefingNotes", sites: 1, reason: UPDATE },
	{ file: "businessUnits.ts", fn: "update", table: "businessUnits", sites: 1, reason: UPDATE },
	{ file: "missions.ts", fn: "update", table: "missions", sites: 1, reason: UPDATE },
	{ file: "tasks.ts", fn: "update", table: "tasks", sites: 1, reason: UPDATE },
	{ file: "githubRepoMapping.ts", fn: "add", table: "githubRepoMapping", sites: 2, reason: ROUTE },
	{ file: "githubRepoMapping.ts", fn: "seed", table: "githubRepoMapping", sites: 1, reason: ROUTE },
	{ file: "migrations/stampFleetRepoMappings.ts", fn: "revert", table: "githubRepoMapping", sites: 1, reason: ROLLBACK },
	{ file: "migrations/stampRepoMappingAgentIds.ts", fn: "run", table: "githubRepoMapping", sites: 1, reason: ACTOR },
	{ file: "migrations/stampRepoMappingAgentIds.ts", fn: "revert", table: "githubRepoMapping", sites: 1, reason: ACTOR },
	{ file: "issues.ts", fn: "createExternal", table: "issues", sites: 1, reason: EXTERNAL },
	{ file: "episodes.ts", fn: "storeEpisode", table: "memories", sites: 1, reason: MEMORY },
	{ file: "kbMutations.ts", fn: "insertChunk", table: "memories", sites: 1, reason: MEMORY },
	{ file: "memories.ts", fn: "storeMemory", table: "memories", sites: 1, reason: MEMORY },
	{ file: "memoriesScoped.ts", fn: "storeMemoryScoped", table: "memories", sites: 1, reason: MEMORY },
	{ file: "okfBundle.ts", fn: "_insertImportedMemory", table: "memories", sites: 1, reason: MEMORY },
	{ file: "migrations/backfill_actor_ids.ts", fn: "run", table: "messageReceipts", sites: 1, reason: ACTOR },
	{ file: "migrations/backfill_actor_ids.ts", fn: "run", table: "messages", sites: 1, reason: ACTOR },
	{ file: "migrations/backfill_actor_ids.ts", fn: "run", table: "tasks", sites: 1, reason: ACTOR },
	{ file: "migrations/backfill_mission_actor_ids.ts", fn: "run", table: "missions", sites: 1, reason: ACTOR },
	{ file: "migrations/backfill_task_actor_ids.ts", fn: "run", table: "tasks", sites: 1, reason: ACTOR },
	{ file: "migrations/backfill_recurring_task_actor_ids.ts", fn: "run", table: "recurringTasks", sites: 1, reason: ACTOR },
	{ file: "tasks.ts", fn: "createDeployTaskWithDedup", table: "tasks", sites: 2, reason: AUTOMATION },
	{ file: "oauth.ts", fn: "seedDefaultProfiles", table: "oauth_scope_profiles", sites: 1, reason: CATALOG },
	{ file: "oauth.ts", fn: "seedTestTenantTrio", table: "oauth_scope_profiles", sites: 1, reason: CATALOG },
	{ file: "oauth.ts", fn: "putPersonCode", table: "oauth_person_codes", sites: 1, reason: ELSEWHERE },
	{ file: "okfBundleDurable.ts", fn: "_exportOkfBundleStepInternal", table: "okfDurableExportEntries", sites: 3, reason: ELSEWHERE },
	{ file: "okfBundleDurable.ts", fn: "startOkfBundleExportDurable", table: "okfDurableExportProgress", sites: 1, reason: ELSEWHERE },
];

const keyOf = (s: { file: string; fn: string; table: string }) =>
	`${s.file}::${s.fn}::${s.table}`;
const passes = (s: Site) => s.cls === "STAMPED" || s.cls === "PAIRED";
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
declare const noSlugId: Id<"ids">;
export {};
`;

const FIXTURE_TABLES: TenantTable[] = [
	{ table: "rows", slugField: "orgId", idField: "clerkOrgId" },
	{ table: "slugs", slugField: "orgId", idField: null },
	{ table: "ids", slugField: null, idField: "clerkOrgId" },
];

// name -> [body, expected "table:CLASS" list]
const FIXTURES: Record<string, [string, string[]]> = {
	insertSure: [
		`ctx.db.insert("rows", { clerkOrgId: sure });`,
		["rows:STAMPED"],
	],
	insertOptional: [
		`ctx.db.insert("rows", { clerkOrgId: opt });`,
		["rows:NO_SLUG"],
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
		["rows:NO_SLUG"],
	],
	nonNullAssertionIsNotARefusal: [
		`ctx.db.insert("rows", { clerkOrgId: opt! });`,
		["rows:NO_SLUG"],
	],
	coalesceUndefined: [
		`ctx.db.insert("rows", { clerkOrgId: opt ?? undefined });`,
		["rows:NO_SLUG"],
	],
	coalesceSure: [
		`ctx.db.insert("rows", { clerkOrgId: opt ?? sure });`,
		["rows:STAMPED"],
	],
	conditionalSpread: [
		`ctx.db.insert("rows", { ...(opt !== undefined ? { clerkOrgId: opt } : {}) });`,
		["rows:NO_SLUG"],
	],
	andSpread: [
		`ctx.db.insert("rows", { ...(cond && { clerkOrgId: sure }) });`,
		["rows:NO_SLUG"],
	],
	sureSpread: [
		`const stamp = { clerkOrgId: sure };
		ctx.db.insert("rows", { ...stamp });`,
		["rows:STAMPED"],
	],
	noColumnInDoc: [
		`ctx.db.insert("rows", { orgId: sure });`,
		["rows:SPLIT"],
	],
	explicitUndefined: [
		`ctx.db.insert("rows", { clerkOrgId: undefined });`,
		["rows:NO_SLUG"],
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
		["rows:NO_SLUG"],
	],
	replaceSure: [
		`ctx.db.replace(rowId, { clerkOrgId: sure });`,
		["rows:STAMPED"],
	],
	replaceBare: [`ctx.db.replace(rowId, { orgId: sure });`, ["rows:SPLIT"]],
	patchUnrelated: [`ctx.db.patch(rowId, { status: "x" });`, []],
	patchSlugOnly: [`ctx.db.patch(rowId, { orgId: sure });`, ["rows:SPLIT"]],
	patchSlugAndId: [
		`ctx.db.patch(rowId, { orgId: sure, clerkOrgId: sure });`,
		["rows:STAMPED"],
	],
	patchClearsId: [
		`ctx.db.patch(rowId, { clerkOrgId: undefined });`,
		["rows:SPLIT"],
	],
	patchOtherTable: [`ctx.db.patch(otherId, { orgId: sure });`, []],
	patchBuiltLater: [
		`const patch: { orgId?: string; clerkOrgId?: string } = {};
		if (cond) patch.orgId = sure;
		ctx.db.patch(rowId, patch);`,
		["rows:SPLIT"],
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
	patchUnknownId: [`ctx.db.patch(loose, { orgId: sure });`, ["?:SPLIT"]],
};

// The rule itself: the slug and the ID judged together, shape by shape.
Object.assign(FIXTURES, {
	slugWithOptionalId: [
		`ctx.db.insert("rows", { orgId: sure, clerkOrgId: opt });`,
		["rows:SPLIT"],
	],
	slugAndIdSpreadSeparately: [
		`ctx.db.insert("rows", { ...(opt !== undefined ? { orgId: opt } : {}), ...(cond ? { clerkOrgId: sure } : {}) });`,
		["rows:SPLIT"],
	],
	bothOrNeither: [
		`ctx.db.insert("rows", { ...(cond ? { orgId: sure, clerkOrgId: sure } : {}) });`,
		["rows:PAIRED"],
	],
	bothOrNeitherByType: [
		`const stamp = (): { orgId: string; clerkOrgId: string } | { orgId?: undefined; clerkOrgId?: string } => ({});
		ctx.db.insert("rows", { ...stamp() });`,
		["rows:PAIRED"],
	],
	awaitedStamp: [
		`const load = async (): Promise<{ orgId: string; clerkOrgId: string } | { orgId?: undefined; clerkOrgId?: undefined }> => ({});
		void (async () => {
			const stamp = await load();
			ctx.db.patch(rowId, { ...stamp });
		});`,
		["rows:PAIRED"],
	],
	unknownTableSlugAlone: [
		`ctx.db.patch(loose, { orgId: opt });`,
		["?:SPLIT"],
	],
	patchClearsIdOfTableWithNoSlug: [
		`ctx.db.patch(noSlugId, { clerkOrgId: undefined });`,
		["ids:NO_SLUG"],
	],
} satisfies Record<string, [string, string[]]>);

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
				`SPLIT ${count("SPLIT")} STAMPED ${count("STAMPED")} PAIRED ${count("PAIRED")} NO_SLUG ${count("NO_SLUG")} NO_COLUMN ${count("NO_COLUMN")} UNRESOLVED ${count("UNRESOLVED")}`,
				...sites.map(show),
			].join("\n"),
		);
	}, 300_000);

	test("the sweep sees writes, and some are stamped", () => {
		expect(sites.some((s) => s.cls === "STAMPED")).toBe(true);
		expect(sites.some((s) => s.cls === "PAIRED")).toBe(true);
	});

	test("every declaration still matches the sites it names", () => {
		for (const d of DECLARED) {
			const found = sites.filter(
				(s) => keyOf(s) === keyOf(d) && !passes(s),
			);
			expect(found.length, keyOf(d)).toBe(d.sites);
			expect(d.reason.length).toBeGreaterThan(20);
		}
	});

	test("no write can set a slug without its permanent ID", () => {
		const split = sites.filter(
			(s) => s.cls === "SPLIT" && !NAMED_SPLITS.has(keyOf(s)),
		);
		expect(split.length, `\n${split.map(show).join("\n")}\n`).toBe(0);
		// Each named exception is still exactly one such site.
		for (const key of NAMED_SPLITS.keys()) {
			const named = sites.filter((s) => s.cls === "SPLIT" && keyOf(s) === key);
			expect(named.length, key).toBe(1);
		}
	});

	test("nothing else is outside STAMPED or PAIRED except the declared sites", () => {
		const left = new Map(DECLARED.map((d) => [keyOf(d), d.sites]));
		const outside = sites.filter((s) => {
			if (passes(s) || s.cls === "SPLIT") return false;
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
