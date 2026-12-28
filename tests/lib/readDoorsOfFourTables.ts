// TEST HELPER ONLY. Derives from the source of convex/ the PUBLIC doors that can read
// memories, messages, messageReceipts or diary: every exported public query or action,
// and every HTTP route, whose call graph reaches such a read. Used by
// convex/__tests__/orphanRowsReadByNoClient.test.ts, so that a new door without a case
// fails there.
//
// The call graph: top-level declarations of every non-test module of convex/ (without
// _generated and migrations), joined by references, imports and `api.` / `internal.`
// paths. A declaration READS when it calls anything with a table name as a string
// argument (`db.query`, `normalizeId`, `requireId`; validators `v.*` aside), takes
// `v.id(<table>)` in its `args`, or reaches the RAG index. A door that picks its table
// at run time (`db.query(someVariable)`) is not seen.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const TABLES = new Set(["memories", "messages", "messageReceipts", "diary"]);
const SKIPPED_DIRS = new Set([
	"__tests__",
	"_generated",
	"tests",
	"migrations",
]);
const PUBLIC_BUILDER = /^(query|action|\w*Query|\w*Action)$/;

type Facts = { reads: boolean; edges: Set<string> };
type Module = {
	sf: ts.SourceFile;
	decls: Map<string, { node: ts.Node; exported: boolean }>;
	imports: Map<string, [file: string, name: string]>;
};

function sourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (!SKIPPED_DIRS.has(entry.name)) out.push(...sourceFiles(full));
		} else if (full.endsWith(".ts") && !/\.(test|d)\.ts$/.test(full)) {
			out.push(full);
		}
	}
	return out;
}

function parse(file: string, text: string): Module {
	const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
	const mod: Module = { sf, decls: new Map(), imports: new Map() };
	for (const s of sf.statements) {
		if (ts.isImportDeclaration(s)) {
			const bindings = s.importClause?.namedBindings;
			const spec = (s.moduleSpecifier as ts.StringLiteral).text;
			if (!bindings || !ts.isNamedImports(bindings) || !spec.startsWith(".")) {
				continue;
			}
			let target = path.resolve(path.dirname(file), spec);
			target = existsSync(`${target}.ts`)
				? `${target}.ts`
				: path.join(target, "index.ts");
			for (const el of bindings.elements) {
				mod.imports.set(el.name.text, [
					target,
					(el.propertyName ?? el.name).text,
				]);
			}
		} else if (ts.isFunctionDeclaration(s) && s.name) {
			mod.decls.set(s.name.text, { node: s, exported: false });
		} else if (ts.isVariableStatement(s)) {
			const exported =
				s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ??
				false;
			for (const d of s.declarationList.declarations) {
				if (ts.isIdentifier(d.name)) {
					mod.decls.set(d.name.text, { node: d, exported });
				}
			}
		}
	}
	return mod;
}

const inArgs = (node: ts.Node): boolean => {
	for (let n: ts.Node | undefined = node; n; n = n.parent) {
		if (ts.isPropertyAssignment(n) && n.name.getText() === "args") return true;
	}
	return false;
};

/** `extra` adds or replaces sources by path relative to `root` (the helper's own probe). */
export function deriveReadDoors(
	root: string,
	extra: Record<string, string> = {},
): string[] {
	const mods = new Map<string, Module>();
	for (const file of sourceFiles(root)) {
		mods.set(file, parse(file, readFileSync(file, "utf8")));
	}
	for (const [rel, text] of Object.entries(extra)) {
		const file = path.join(root, rel);
		mods.set(file, parse(file, text));
	}
	const key = (file: string, name: string) => `${file}#${name}`;

	function facts(start: ts.Node, file: string): Facts {
		const mod = mods.get(file) as Module;
		const out: Facts = { reads: false, edges: new Set() };
		const edge = (target: string, name: string) => {
			if (mods.get(target)?.decls.has(name)) out.edges.add(key(target, name));
		};
		const visit = (n: ts.Node) => {
			if (ts.isCallExpression(n)) {
				const callee = n.expression.getText();
				const named = n.arguments.some(
					(a) => ts.isStringLiteralLike(a) && TABLES.has(a.text),
				);
				if (
					named &&
					(!callee.startsWith("v.") || (callee === "v.id" && inArgs(n)))
				) {
					out.reads = true;
				}
			}
			if (ts.isPropertyAccessExpression(n)) {
				const text = n.getText().replace(/\s+/g, "");
				if (text.startsWith("components.rag.search")) out.reads = true;
				const ref = /^(?:api|internal|generatedInternal)\.([\w.]+)$/.exec(text);
				if (ref) {
					const parts = ref[1].split(".");
					const name = parts.pop() as string;
					edge(`${path.join(root, ...parts)}.ts`, name);
				}
			}
			const isMemberName =
				n.parent &&
				(ts.isPropertyAccessExpression(n.parent) ||
					ts.isPropertyAssignment(n.parent)) &&
				n.parent.name === n;
			if (ts.isIdentifier(n) && !isMemberName) {
				if (n.text === "getRag") out.reads = true;
				const local = mod.decls.get(n.text);
				const imported = mod.imports.get(n.text);
				if (local && local.node !== start) edge(file, n.text);
				else if (imported) edge(imported[0], imported[1]);
			}
			ts.forEachChild(n, visit);
		};
		visit(start);
		return out;
	}

	const graph = new Map<string, Facts>();
	for (const [file, mod] of mods) {
		for (const [name, decl] of mod.decls) {
			graph.set(key(file, name), facts(decl.node, file));
		}
	}
	function reaches(start: Facts): boolean {
		if (start.reads) return true;
		const seen = new Set<string>();
		const todo = [...start.edges];
		for (let k = todo.pop(); k !== undefined; k = todo.pop()) {
			if (seen.has(k)) continue;
			seen.add(k);
			const g = graph.get(k);
			if (!g) continue;
			if (g.reads) return true;
			todo.push(...g.edges);
		}
		return false;
	}

	const doors: string[] = [];
	for (const [file, mod] of mods) {
		const moduleName = path.relative(root, file).replace(/\.ts$/, "");
		for (const [name, decl] of mod.decls) {
			const init = (decl.node as ts.VariableDeclaration).initializer;
			if (!decl.exported || !init || !ts.isCallExpression(init)) continue;
			const builder = init.expression.getText();
			if (!PUBLIC_BUILDER.test(builder) || builder.startsWith("internal")) {
				continue;
			}
			if (reaches(graph.get(key(file, name)) as Facts)) {
				doors.push(`${moduleName}:${name}`);
			}
		}
		const visitRoutes = (n: ts.Node) => {
			if (ts.isCallExpression(n) && n.expression.getText() === "http.route") {
				const config = n.arguments[0].getText();
				const where = /path(?:Prefix)?:\s*"([^"]+)"/.exec(config)?.[1];
				const method = /method:\s*"(\w+)"/.exec(config)?.[1];
				if (reaches(facts(n, file))) doors.push(`HTTP ${method} ${where}`);
			}
			ts.forEachChild(n, visitRoutes);
		};
		visitRoutes(mod.sf);
	}
	return doors.sort();
}

/** Public doors that reach the four tables and hand back no row of them. */
export const RETURNS_NO_ROW: Record<string, string> = {
	"HTTP POST /github/webhook":
		"signed by GitHub, not a client door; writes a message, answers a status line",
	"kb:softDeleteDocument": "a write; returns the document ID and a count",
	"search:searchFixPatterns":
		"searches the fixed `fixpatterns` index and hydrates from fixPatterns",
};
