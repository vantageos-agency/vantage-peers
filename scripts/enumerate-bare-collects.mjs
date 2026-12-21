#!/usr/bin/env node
// Enumerates every `ctx.db.query(...)...collect()` chain under convex/ (excluding
// _generated and __tests__) with a TypeScript AST, so a chain split over many lines
// is one chain. A chain is BARE when no `.withIndex(...)` / `.withSearchIndex(...)`
// call sits between `.query(...)` and `.collect()`.
//
// Usage: node scripts/enumerate-bare-collects.mjs [--json] [convexDir]
// Exit 0 always (an enumeration, not a gate); prints counts and one line per chain.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
let ts;
try {
	ts = require("typescript");
} catch {
	ts = createRequire(process.env.TS_FROM ?? "/root/coding/vantage-memory/package.json")("typescript");
}

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const root = path.resolve(args.find((a) => !a.startsWith("--")) ?? "convex");

function walkDir(d, out = []) {
	for (const e of fs.readdirSync(d, { withFileTypes: true })) {
		const p = path.join(d, e.name);
		if (e.isDirectory()) {
			if (e.name === "_generated" || e.name === "__tests__" || e.name === "node_modules") continue;
			walkDir(p, out);
		} else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && !e.name.endsWith(".d.ts")) out.push(p);
	}
	return out;
}

const WRITES = new Set(["insert", "patch", "replace", "delete"]);
const REGS = new Set(["query", "mutation", "action", "internalQuery", "internalMutation", "internalAction"]);
const results = [];

for (const file of walkDir(root).sort()) {
	const src = fs.readFileSync(file, "utf8");
	const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
	const rel = path.relative(path.dirname(root), file);
	const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

	// const q = ctx.db.query("t"); ... q.collect()  -> resolve a const identifier to its initialiser
	const consts = new Map();
	(function collect(n) {
		if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) consts.set(n.name.text, n.initializer);
		ts.forEachChild(n, collect);
	})(sf);

	function chainOf(expr, depth = 0) {
		// returns { methods: string[], table } walking down from the receiver of .collect()
		const methods = [];
		let cur = expr;
		let table = null;
		let isDbQuery = false;
		for (let guard = 0; guard < 200; guard++) {
			if (ts.isParenthesizedExpression(cur) || ts.isAwaitExpression(cur) || ts.isNonNullExpression(cur) || ts.isAsExpression(cur)) {
				cur = cur.expression;
			} else if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
				const name = cur.expression.name.text;
				methods.unshift(name);
				if (name === "query") {
					const recv = cur.expression.expression.getText(sf);
					if (/(^|\.)db$/.test(recv)) {
						isDbQuery = true;
						const a = cur.arguments[0];
						table = a && ts.isStringLiteralLike(a) ? a.text : a ? a.getText(sf) : null;
					}
					break;
				}
				cur = cur.expression.expression;
			} else if (ts.isIdentifier(cur) && consts.has(cur.text) && depth < 5) {
				const inner = chainOf(consts.get(cur.text), depth + 1);
				return { methods: [...inner.methods, ...methods], table: inner.table, isDbQuery: inner.isDbQuery };
			} else break;
		}
		return { methods, table, isDbQuery };
	}

	function enclosing(n) {
		let fn = null;
		let reg = null;
		let regName = null;
		for (let p = n.parent; p; p = p.parent) {
			if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && p.initializer) {
				// export const x = query({...}) | const helper = async (...) => ...
				let init = p.initializer;
				if (ts.isCallExpression(init) && ts.isIdentifier(init.expression) && REGS.has(init.expression.text)) {
					reg = init.expression.text;
				}
				if (!regName) regName = p.name.text;
				if (reg) break;
			}
			if (ts.isFunctionDeclaration(p) && p.name && !regName) regName = p.name.text;
			if (!fn && (ts.isFunctionLike(p))) fn = p;
		}
		return { reg, regName: regName ?? "<anonymous>", fn };
	}

	(function visit(n) {
		if (
			ts.isCallExpression(n) &&
			ts.isPropertyAccessExpression(n.expression) &&
			n.expression.name.text === "collect" &&
			n.arguments.length === 0
		) {
			const c = chainOf(n.expression.expression);
			if (c.isDbQuery) {
				const indexed = c.methods.some((m) => m === "withIndex" || m === "withSearchIndex");
				const { reg, regName, fn } = enclosing(n);
				// write loop: the enclosing function body writes (insert/patch/replace/delete) after collecting
				let writes = false;
				const scope = fn ?? sf;
				(function w(x) {
					if (
						ts.isCallExpression(x) &&
						ts.isPropertyAccessExpression(x.expression) &&
						WRITES.has(x.expression.name.text) &&
						/(^|\.)db$/.test(x.expression.expression.getText(sf))
					)
						writes = true;
					ts.forEachChild(x, w);
				})(scope);
				results.push({
					file: rel,
					line: sf.getLineAndCharacterOfPosition(n.expression.name.getStart(sf)).line + 1,
					chainStartLine: lineOf(n),
					table: c.table,
					fn: regName,
					registration: reg ?? "helper",
					chain: c.methods.join("."),
					bare: !indexed,
					filtered: c.methods.includes("filter"),
					writesInFunction: writes,
				});
			}
		}
		ts.forEachChild(n, visit);
	})(sf);
}

const bare = results.filter((r) => r.bare);
if (asJson) {
	console.log(JSON.stringify({ total: results.length, bare: bare.length, results }, null, 1));
} else {
	console.log(`chains=${results.length} bare=${bare.length} indexed=${results.length - bare.length}`);
	for (const r of bare)
		console.log(`${r.file}:${r.line}(chain@${r.chainStartLine})\t${r.table}\t${r.registration}\t${r.fn}\t${r.chain}${r.writesInFunction ? "\tWRITES" : ""}`);
}
