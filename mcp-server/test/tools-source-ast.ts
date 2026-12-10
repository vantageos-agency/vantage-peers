/**
 * AST reading of mcp-server/src/tools.ts for the source-scanning tests
 * (door-scope-resolver.test.ts pins 2 and 3, src/__tests__/scope-guard-coverage.test.ts).
 *
 * Those tests used to read tools.ts with character windows and line-shaped
 * regular expressions, so they measured its layout: formatting the file
 * without any logic change turned them red. Every question they ask is
 * answered here from the TypeScript syntax tree instead:
 *
 *   - a tool registration is a `defineTool(server, authCtx, scope, name,
 *     description, inputSchema, annotations, handler)` call; its scope kind,
 *     its reason and its name are read from those arguments, and its handler
 *     is the function node passed last;
 *   - a door call is a `convex.mutation|query|action(<door>, ...)` call, the
 *     receiver being the bare identifier `convex`;
 *   - a resolver call is `doorClaim(<door>, ...)`, `doorClaimOrDenial(<door>, ...)`
 *     or `claimFor(convex.caller, <door>, ...)`;
 *   - "within its handler" means inside the handler node's own range.
 *
 * Fail-closed: a registration whose shape is not the one above, a
 * registration through another entry (a direct `.registerTool(` call), a
 * mutation/query/action call on any receiver but bare `convex` (or by element
 * access), or a door call that cannot be placed in a unit throws, naming what
 * it could not read. Nothing is skipped in silence.
 */

import ts from "typescript";

export const SCOPE_KINDS = [
	"public",
	"master",
	"read",
	"write",
	"from",
	"filtered",
] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];

export interface ToolRegistration {
	/** The tool name: the string literal, or the literal its constant resolves to. */
	name: string;
	/** The declared scope kind, or null when it is not one of SCOPE_KINDS. */
	kind: ScopeKind | null;
	/** The scope object's `reason`, concatenated; "" when it declares none. */
	reason: string;
	/** The handler function passed to defineTool. */
	handler: ts.ArrowFunction | ts.FunctionExpression;
	/** [start, end) offsets of the handler in the source text. */
	range: [number, number];
	line: number;
}

export interface DoorCall {
	/** "module:function", or null when the door is not a string literal. */
	door: string | null;
	call: ts.CallExpression;
	line: number;
}

export interface ToolsSource {
	fileName: string;
	text: string;
	sf: ts.SourceFile;
	registrations: ToolRegistration[];
	doorCalls: DoorCall[];
	lineOf(node: ts.Node): number;
}

/** A literal wrapped in `as T`, `satisfies T` or parentheses, unwrapped. */
function unwrap(node: ts.Expression): ts.Expression {
	let n = node;
	while (
		ts.isAsExpression(n) ||
		ts.isSatisfiesExpression(n) ||
		ts.isParenthesizedExpression(n)
	)
		n = n.expression;
	return n;
}

export function stringLiteralText(
	node: ts.Expression | undefined,
): string | null {
	if (node === undefined) return null;
	const n = unwrap(node);
	return ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)
		? n.text
		: null;
}

/** The method names whose call is a door call. */
const DOOR_METHODS: readonly string[] = ["mutation", "query", "action"];

function isBareConvex(node: ts.Expression | undefined): boolean {
	if (node === undefined) return false;
	const n = unwrap(node);
	return ts.isIdentifier(n) && n.text === "convex";
}

/** The door-method names an object binding or object assignment pattern takes. */
function doorMethodsTaken(
	pattern: ts.ObjectBindingPattern | ts.ObjectLiteralExpression,
): string[] {
	const names: string[] = [];
	if (ts.isObjectBindingPattern(pattern)) {
		for (const el of pattern.elements) {
			const key = el.propertyName ?? el.name;
			const text = ts.isIdentifier(key)
				? key.text
				: stringLiteralText(key as ts.Expression);
			if (text !== null && DOOR_METHODS.includes(text)) names.push(text);
		}
	} else {
		for (const p of pattern.properties) {
			const key = p.name;
			if (key === undefined) continue;
			const text = ts.isIdentifier(key)
				? key.text
				: stringLiteralText(key as ts.Expression);
			if (text !== null && DOOR_METHODS.includes(text)) names.push(text);
		}
	}
	return names;
}

/**
 * A door method taken off `convex` without being called there — destructured
 * (`const { mutation } = convex`, `{ query: q }`, `({ action } = convex)`, a
 * parameter defaulting to convex), referenced (`const m = convex.mutation`,
 * `convex.mutation.bind(...)`, `.call(...)`), or reached by element access —
 * makes the call later made through it unattributable. It throws, naming
 * file:line. A bare call `mutation(...)` / `query(...)` / `action(...)` is the
 * shape such a binding is used in, so it throws too.
 */
function refuseDoorMethodTakenOffConvex(
	n: ts.Node,
	sf: ts.SourceFile,
	fileName: string,
	lineOf: (node: ts.Node) => number,
): void {
	const at = `${fileName}:${lineOf(n)}`;
	const isCallee = (e: ts.Node) =>
		ts.isCallExpression(e.parent) && e.parent.expression === e;
	if (
		ts.isPropertyAccessExpression(n) &&
		DOOR_METHODS.includes(n.name.text) &&
		isBareConvex(n.expression) &&
		!isCallee(n)
	)
		throw new Error(
			`${at}: door method ${n.getText(sf)} referenced without being called — only convex.${n.name.text}(...) is read`,
		);
	if (ts.isElementAccessExpression(n)) {
		const m = stringLiteralText(n.argumentExpression);
		if (m !== null && DOOR_METHODS.includes(m))
			throw new Error(
				`${at}: door method ${n.getText(sf)} by element access — only convex.${m}(...) is read`,
			);
	}
	if (
		ts.isObjectBindingPattern(n) &&
		(ts.isVariableDeclaration(n.parent) ||
			ts.isParameter(n.parent) ||
			ts.isBindingElement(n.parent)) &&
		isBareConvex(n.parent.initializer)
	) {
		const taken = doorMethodsTaken(n);
		if (taken.length > 0)
			throw new Error(
				`${at}: door method(s) ${taken.join(", ")} destructured off convex — only convex.<method>(...) is read`,
			);
	}
	if (
		ts.isBinaryExpression(n) &&
		n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
		isBareConvex(n.right)
	) {
		const left = unwrap(n.left);
		const taken = ts.isObjectLiteralExpression(left)
			? doorMethodsTaken(left)
			: [];
		if (taken.length > 0)
			throw new Error(
				`${at}: door method(s) ${taken.join(", ")} destructured off convex — only convex.<method>(...) is read`,
			);
	}
	if (
		ts.isCallExpression(n) &&
		ts.isIdentifier(n.expression) &&
		DOOR_METHODS.includes(n.expression.text)
	)
		throw new Error(
			`${at}: bare call ${n.expression.text}(...) — a door method detached from convex; only convex.${n.expression.text}(...) is read`,
		);
}

function calleeName(call: ts.CallExpression): string | null {
	const e = call.expression;
	if (ts.isIdentifier(e)) return e.text;
	if (ts.isPropertyAccessExpression(e)) return e.name.text;
	return null;
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
	visit(node);
	ts.forEachChild(node, (child) => walk(child, visit));
}

/** `"a" + "b" + ...` (string literals only), concatenated; throws on any other operand. */
function concatenatedString(node: ts.Expression, where: string): string {
	const n = unwrap(node);
	const lit = stringLiteralText(n);
	if (lit !== null) return lit;
	if (
		ts.isBinaryExpression(n) &&
		n.operatorToken.kind === ts.SyntaxKind.PlusToken
	)
		return (
			concatenatedString(n.left, where) + concatenatedString(n.right, where)
		);
	throw new Error(
		`${where}: scope reason is not a string literal or a "+" run of string literals (${ts.SyntaxKind[n.kind]})`,
	);
}

/**
 * `fileName` names the file in every error (default tools.ts); the same reader
 * serves tools/kbIngest.ts, which registers its tools through defineTool too.
 */
export function parseToolsSource(
	text: string,
	fileName = "tools.ts",
): ToolsSource {
	const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
	const lineOf = (node: ts.Node) =>
		sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

	// Module-level `const X = "literal"` declarations: a tool may be registered
	// under a named constant (e.g. BULK_COMPLETE_TASKS_TOOL_NAME).
	const constStrings = new Map<string, string>();
	// `const X = { ... }` declarations: a scope object may be passed by name
	// (tools/kbIngest.ts: kbFilteredScope).
	const constObjects = new Map<string, ts.ObjectLiteralExpression | null>();
	walk(sf, (n) => {
		if (
			ts.isVariableDeclaration(n) &&
			ts.isIdentifier(n.name) &&
			n.initializer !== undefined
		) {
			const lit = stringLiteralText(n.initializer);
			if (lit !== null) constStrings.set(n.name.text, lit);
			const init = unwrap(n.initializer);
			if (ts.isObjectLiteralExpression(init)) {
				// A name declared twice cannot be resolved: it is recorded as null and a
				// registration naming it fails below.
				constObjects.set(
					n.name.text,
					constObjects.has(n.name.text) ? null : init,
				);
			}
		}
	});

	const registrations: ToolRegistration[] = [];
	const doorCalls: DoorCall[] = [];
	walk(sf, (n) => {
		refuseDoorMethodTakenOffConvex(n, sf, fileName, lineOf);
		if (!ts.isCallExpression(n)) return;
		const callee = calleeName(n);
		if (
			callee === "registerTool" &&
			ts.isPropertyAccessExpression(n.expression)
		) {
			// tools.ts registers every tool through defineTool (registerTool.ts); a
			// direct server.registerTool(...) call is a shape this reader does not know.
			throw new Error(
				`${fileName}:${lineOf(n)}: a direct .registerTool(...) call — only defineTool(...) registrations are read`,
			);
		}
		if (callee === "defineTool" && ts.isIdentifier(n.expression)) {
			const where = `${fileName}:${lineOf(n)} defineTool`;
			const [, , scopeArg, nameArg] = n.arguments;
			const scope =
				scopeArg !== undefined && ts.isIdentifier(scopeArg)
					? (constObjects.get(scopeArg.text) ?? undefined)
					: scopeArg;
			const handler = n.arguments[n.arguments.length - 1];
			if (
				n.arguments.length !== 8 ||
				scope === undefined ||
				!ts.isObjectLiteralExpression(scope) ||
				nameArg === undefined ||
				handler === undefined ||
				!(ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))
			)
				throw new Error(
					`${where}: not the (server, authCtx, scope object or a const naming one, name, description, inputSchema, annotations, handler function) shape`,
				);
			let name = stringLiteralText(nameArg);
			if (name === null && ts.isIdentifier(nameArg))
				name = constStrings.get(nameArg.text) ?? null;
			if (name === null)
				throw new Error(
					`${where}: tool name ${nameArg.getText(sf)} is neither a string literal nor a constant declared as one in tools.ts`,
				);
			let kind: ScopeKind | null = null;
			let reason = "";
			for (const p of scope.properties) {
				if (!ts.isPropertyAssignment(p)) continue;
				const key = ts.isIdentifier(p.name)
					? p.name.text
					: stringLiteralText(p.name as ts.Expression);
				if (key === "kind") {
					const k = stringLiteralText(p.initializer);
					kind = (SCOPE_KINDS as readonly string[]).includes(k ?? "")
						? (k as ScopeKind)
						: null;
				} else if (key === "reason") {
					reason = concatenatedString(p.initializer, `${where} "${name}"`);
				}
			}
			registrations.push({
				name,
				kind,
				reason,
				handler,
				range: [handler.getStart(sf), handler.getEnd()],
				line: lineOf(n),
			});
			return;
		}
		// A door call is a call to a method named mutation/query/action. Its
		// receiver must be the bare identifier `convex`, read as written (nothing
		// peeled): `(convex).`, `convex!.`, `(convex as T).`, an alias, `this.convex.`
		// or another client is a door call this reader cannot attribute, and an
		// element access `convex["mutation"](` is a form it does not read. Both
		// throw, naming file:line; neither is skipped.
		const e = n.expression;
		const method = ts.isPropertyAccessExpression(e)
			? e.name.text
			: ts.isElementAccessExpression(e)
				? stringLiteralText(e.argumentExpression)
				: null;
		if (method === null || !DOOR_METHODS.includes(method)) return;
		if (!ts.isPropertyAccessExpression(e))
			throw new Error(
				`${fileName}:${lineOf(n)}: door call ${e.getText(sf)}(...) by element access — only convex.${method}(...) is read`,
			);
		if (!ts.isIdentifier(e.expression) || e.expression.text !== "convex")
			throw new Error(
				`${fileName}:${lineOf(n)}: door call .${method}(...) on receiver ${e.expression.getText(sf)} — only the bare identifier convex is read`,
			);
		doorCalls.push({
			door: stringLiteralText(n.arguments[0]),
			call: n,
			line: lineOf(n),
		});
	});

	return { fileName, text, sf, registrations, doorCalls, lineOf };
}

/** The resolver calls (doorClaim / doorClaimOrDenial / claimFor(convex.caller, ...)) in `node`, by door. */
export function resolverDoorsIn(node: ts.Node): string[] {
	const doors: string[] = [];
	walk(node, (n) => {
		if (!ts.isCallExpression(n)) return;
		if (!ts.isIdentifier(n.expression)) return;
		const callee = n.expression.text;
		if (callee === "doorClaim" || callee === "doorClaimOrDenial") {
			const door = stringLiteralText(n.arguments[0]);
			if (door !== null) doors.push(door);
		} else if (callee === "claimFor") {
			const caller = n.arguments[0];
			if (
				caller !== undefined &&
				ts.isPropertyAccessExpression(caller) &&
				ts.isIdentifier(caller.expression) &&
				caller.expression.text === "convex" &&
				caller.name.text === "caller"
			) {
				const door = stringLiteralText(n.arguments[1]);
				if (door !== null) doors.push(door);
			}
		}
	});
	return doors;
}

/**
 * Whether a door call whose door is an identifier (not a literal) claims that
 * same identifier per door: a `claimForAnyDoor(<caller>, <identifier>)` call
 * among its own arguments.
 */
export function claimsItsDoorPerDoor(call: ts.CallExpression): boolean {
	const doorArg = call.arguments[0];
	if (doorArg === undefined || !ts.isIdentifier(unwrap(doorArg))) return false;
	const doorName = (unwrap(doorArg) as ts.Identifier).text;
	let found = false;
	for (const arg of call.arguments.slice(1))
		walk(arg, (n) => {
			if (
				ts.isCallExpression(n) &&
				ts.isIdentifier(n.expression) &&
				n.expression.text === "claimForAnyDoor" &&
				n.arguments[1] !== undefined &&
				ts.isIdentifier(n.arguments[1]) &&
				n.arguments[1].text === doorName
			)
				found = true;
		});
	return found;
}

/** Every doorClaim / doorClaimOrDenial call in the file whose first argument is a string literal, by door. */
export function doorClaimDoors(src: ToolsSource): string[] {
	const doors: string[] = [];
	walk(src.sf, (n) => {
		if (
			ts.isCallExpression(n) &&
			ts.isIdentifier(n.expression) &&
			(n.expression.text === "doorClaim" ||
				n.expression.text === "doorClaimOrDenial")
		) {
			const door = stringLiteralText(n.arguments[0]);
			if (door !== null) doors.push(door);
		}
	});
	return doors;
}

export type Unit =
	| { kind: "handler"; name: string; node: ts.Node }
	| { kind: "helper"; name: string; node: ts.Node };

/** The name of a named function: `function f`, `const f = (...) =>`, `const f = function`. */
function namedFunction(n: ts.Node): string | null {
	if (ts.isFunctionDeclaration(n) && n.name !== undefined) return n.name.text;
	if (
		(ts.isArrowFunction(n) || ts.isFunctionExpression(n)) &&
		ts.isVariableDeclaration(n.parent) &&
		ts.isIdentifier(n.parent.name)
	)
		return n.parent.name.text;
	return null;
}

/**
 * The unit a node belongs to: the tool handler enclosing it, else the
 * innermost enclosing named function IF that name is one of `helpers` (a
 * declared helper that calls a door outside any handler). Anything else
 * throws, naming `what`.
 */
export function enclosingUnit(
	src: ToolsSource,
	node: ts.Node,
	helpers: ReadonlySet<string>,
	what: string,
): Unit {
	const byHandler = new Map<ts.Node, ToolRegistration>(
		src.registrations.map((r) => [r.handler, r]),
	);
	let innermostNamed: { name: string; node: ts.Node } | null = null;
	for (let p = node.parent; p !== undefined; p = p.parent) {
		const reg = byHandler.get(p);
		if (reg !== undefined) return { kind: "handler", name: reg.name, node: p };
		if (innermostNamed === null) {
			const name = namedFunction(p);
			if (name !== null) innermostNamed = { name, node: p };
		}
	}
	if (innermostNamed !== null && helpers.has(innermostNamed.name))
		return { kind: "helper", ...innermostNamed };
	throw new Error(
		`${what} is outside every defineTool handler` +
			(innermostNamed !== null
				? ` (in ${innermostNamed.name}, not a declared helper)`
				: " and outside any named function"),
	);
}

/** The first registration with this name; throws when there is none. */
export function registrationNamed(
	src: ToolsSource,
	name: string,
): ToolRegistration {
	const reg = src.registrations.find((r) => r.name === name);
	if (reg === undefined)
		throw new Error(
			`no defineTool registration named "${name}" in ${src.fileName}`,
		);
	return reg;
}

/**
 * The initializer of the first property assignment named `name` whose value
 * is a zod chain (its text starts with `z.` or `z\n`), or null when none.
 */
export function zodPropertyNamed(
	src: ToolsSource,
	name: string,
): ts.Expression | null {
	let found: ts.Expression | null = null;
	walk(src.sf, (n) => {
		if (
			found === null &&
			ts.isPropertyAssignment(n) &&
			ts.isIdentifier(n.name) &&
			n.name.text === name &&
			/^z\s*\./.test(n.initializer.getText(src.sf))
		)
			found = n.initializer;
	});
	return found;
}
