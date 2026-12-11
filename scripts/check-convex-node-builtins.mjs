#!/usr/bin/env node
/**
 * check-convex-node-builtins.mjs — no Convex entry point imports a Node builtin
 * without a top-level "use node" directive.
 *
 * Class of bug it prevents: the Convex CLI bundler treats files under convex/
 * as function entry points and refuses the whole deploy, before anything is
 * pushed, when one of them imports a Node API from a file without the
 * "use node" directive. A test-only helper (an AST scanner importing node:fs
 * and node:path) sat under convex/__tests__/lib/ with a single-dot name, was
 * bundled as an entry point, and refused a prod deploy. Unit tests never see
 * this: vitest runs every file under Node, so the defect only surfaces at
 * deploy time. This guard moves the refusal to CI.
 *
 * WHY the entry-point rule below mirrors the bundler: whether a file is an
 * entry point is decided by `entryPoints()` in
 * node_modules/convex/dist/cjs/bundler/index.js, not by anything in this repo.
 * A guard with its own idea of "entry point" would either flag files the
 * bundler never loads (noise that gets ignored) or, worse, skip files the
 * bundler does load (a green check on a tree that cannot deploy). So the rule
 * is copied from `entryPoints()` as it stands:
 *   - extension in ENTRY_POINT_EXTENSIONS (.js .mjs .cjs .ts .tsx .mts .cts .jsx)
 *   - not under the top-level `_generated/` directory
 *   - basename not a dotfile, not starting with `#` (editor tempfile)
 *   - basename not `schema.ts` / `schema.js`
 *   - basename containing at most one dot (this is why `*.test.ts` is skipped)
 *   - relative path containing no space
 *   - directories holding a `convex.config.ts` (nested components) are not
 *     descended into (`walkDir` with `looksLikeNestedComponent`)
 * Two deliberate differences, both toward flagging MORE, never less:
 *   - `entryPoints()` later drops .ts/.tsx files with no line-leading
 *     import/export. This guard does not: a file whose only builtin use is a
 *     `require(...)` is still flagged.
 *   - `node_modules/` under convex/ is skipped, since it holds dependencies,
 *     not user modules.
 * The "use node" test mirrors `hasUseNodeDirective()` in the same file: the
 * string must be a directive in the program prologue, not merely present.
 *
 * IMPORT FOLLOWING (closes the former NAMED GAP): a non-entry file (e.g. a
 * `*.helper.ts`) that imports a builtin and is imported by an entry point also
 * breaks the isolate bundle, because the bundler pulls it in transitively. From
 * each isolate entry point (an entry whose top-level directive is not "use
 * node") the guard follows relative specifiers (`./`, `../`, `.`, `..`)
 * transitively, resolving them the way esbuild does: the exact file, a `.js`
 * family specifier to its `.ts` family sibling, then each extension, then a
 * directory `index`. The walk stops:
 *   - at a bare specifier (node_modules is not user code),
 *   - at a file already visited (cycles terminate; a shared helper is reported
 *     once, naming the first importer that reached it).
 * The "use node" directive exempts ENTRY points only: it routes an entry to the
 * node bundle, so a "use node" entry is not isolate-bundled and its imports are
 * not followed. A file reached by import from an isolate entry is bundled into
 * the isolate whatever directive it carries (measured, Eta REVISE #1899 F5: a
 * "use node" helper importing node:fs fails the isolate bundle), so it is
 * scanned and followed like any other. That includes a file that is itself a
 * "use node" entry when an isolate file imports it (F11).
 * A relative specifier that resolves to no file is listed as a NOTE and does
 * not change the exit code: the bundler reports it itself and it is not this
 * guard's class. A dynamic import whose argument is not a string literal cannot
 * be followed (named gap).
 *
 * BUNDLER SHIM: the CLI replaces `async_hooks` / `node:async_hooks` with a shim
 * in the browser (isolate) platform (`convex-async-hooks-shim` in
 * node_modules/convex/dist/cjs/bundler/debugBundle.js, filter
 * /^(node:)?async_hooks$/), so those two specifiers are exempt. Subpaths and
 * every other builtin are still flagged.
 *
 * STRINGS AND COMMENTS: a builtin named inside a string literal, template
 * literal text or comment is not an import. The scanner masks those (keeping
 * every newline, so line numbers hold), treats `${ ... }` substitutions as
 * code, recognises regex literals so a quote inside one cannot open a phantom
 * string, and ends an unterminated quote at the line break so it cannot swallow
 * the rest of the file.
 *
 * Exit codes — THREE outcomes, not two (same contract as check-tool-counts.mjs):
 *   0  PASS: at least one entry point scanned, no violation
 *   1  VIOLATION: each offending file:line and imported module is named
 *   2  REFUSAL TO JUDGE: convex/ missing or unreadable, a file unreadable,
 *      zero entry points scanned (an empty scan never passes), or an argument
 *      the script does not understand
 *
 * Usage:
 *   node scripts/check-convex-node-builtins.mjs                     # scans <repo>/convex
 *   node scripts/check-convex-node-builtins.mjs --convex-dir=<dir>  # scans another tree
 *
 * Any other argument, including the space form `--convex-dir <dir>` and an
 * empty `--convex-dir=`, exits 2 naming it: an ignored flag would scan a tree
 * nobody asked about and report green.
 *
 * Stdlib only (Node >= 20). Read-only.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, "..");

// ─── Args ────────────────────────────────────────────────────────────────────
// Strict: the only accepted argument is --convex-dir=<non-empty path>. Anything
// else is refused by name before any scan (exit 2), never ignored.
const args = process.argv.slice(2);
const ARG_REFUSALS = [];
let convexDirArg = null;
for (const a of args) {
	if (a.startsWith("--convex-dir=")) {
		const value = a.slice("--convex-dir=".length);
		if (value === "") {
			ARG_REFUSALS.push(`argument "${a}" has an empty value`);
		} else {
			convexDirArg = value;
		}
	} else if (a === "--convex-dir") {
		ARG_REFUSALS.push(
			`argument "--convex-dir" must be written --convex-dir=<path> (the space form is not accepted)`,
		);
	} else {
		ARG_REFUSALS.push(
			`unknown argument "${a}" (the only argument is --convex-dir=<path>)`,
		);
	}
}
if (ARG_REFUSALS.length > 0) {
	process.stderr.write(
		`REFUSING TO JUDGE — ${ARG_REFUSALS.length} argument(s) not understood:\n`,
	);
	for (const r of ARG_REFUSALS) process.stderr.write(`  ${r}\n`);
	process.exit(2);
}
const CONVEX_DIR = convexDirArg
	? resolve(convexDirArg)
	: join(REPO_ROOT, "convex");

// ─── Bundler mirror (see header) ─────────────────────────────────────────────
const ENTRY_POINT_EXTENSIONS = [
	".js",
	".mjs",
	".cjs",
	".ts",
	".tsx",
	".mts",
	".cts",
	".jsx",
];
const BUILTINS = new Set(builtinModules);

const VIOLATIONS = [];
const REFUSALS = [];

function info(msg) {
	process.stdout.write(`${msg}\n`);
}

function isEntryPoint(relPath, base) {
	if (!ENTRY_POINT_EXTENSIONS.some((ext) => relPath.endsWith(ext)))
		return false;
	if (relPath.startsWith(`_generated${sep}`)) return false;
	if (base.startsWith(".")) return false;
	if (base.startsWith("#")) return false;
	if (base === "schema.ts" || base === "schema.js") return false;
	if ((base.match(/\./g) || []).length > 1) return false;
	if (relPath.includes(" ")) return false;
	return true;
}

function walk(dir, out) {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch (err) {
		refuse(`cannot read directory ${dir}: ${err.message}`);
		return;
	}
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "node_modules") continue;
			let isComponent = false;
			try {
				statSync(join(full, "convex.config.ts"));
				isComponent = true;
			} catch {
				isComponent = false;
			}
			if (isComponent) continue;
			walk(full, out);
		} else if (entry.isFile()) {
			out.push(full);
		}
	}
}

function refuse(msg) {
	REFUSALS.push(msg);
}

// ─── Source analysis ─────────────────────────────────────────────────────────
const REGEX_PRECEDERS = new Set([..."(,=:[!&|?{};+-*%<>~^"]);
const REGEX_KEYWORDS = new Set([
	"return",
	"typeof",
	"case",
	"do",
	"else",
	"in",
	"of",
	"instanceof",
	"new",
	"delete",
	"void",
	"throw",
	"yield",
	"await",
]);

/**
 * One pass over the source producing two same-length views (every newline kept,
 * so an offset or a line number in either view is the same in the source):
 *   - `code`:   comments blanked; string and template text intact. Used for the
 *               "use node" directive, whose value is a string.
 *   - `masked`: comments blanked AND the text of string and template literals
 *               replaced by `_`, quotes kept. Used for import matching, so a
 *               builtin named inside a string is not an import; the real
 *               specifier is read back from `code` at the match offsets.
 * Template substitutions `${ ... }` are code. Regex literals are recognised by
 * the usual previous-token heuristic and, when no closing `/` exists on the
 * line, treated as division. A non-template quote ends at the line break.
 */
function scan(src) {
	const n = src.length;
	const code = src.split("");
	const masked = src.split("");
	const blank = (i) => {
		if (src[i] !== "\n") {
			code[i] = " ";
			masked[i] = " ";
		}
	};
	const fill = (i) => {
		if (src[i] !== "\n") masked[i] = "_";
	};
	const tpl = []; // brace depth at which each open `${` began
	let depth = 0;
	let inTpl = false;
	let last = ""; // last significant non-word character
	let lastWord = ""; // last identifier/keyword when it was the last token
	let i = 0;
	while (i < n) {
		const c = src[i];
		if (inTpl) {
			if (c === "\\") {
				fill(i);
				if (i + 1 < n) fill(i + 1);
				i += 2;
			} else if (c === "`") {
				inTpl = false;
				last = "`";
				lastWord = "";
				i++;
			} else if (c === "$" && src[i + 1] === "{") {
				tpl.push(depth);
				inTpl = false;
				last = "{";
				lastWord = "";
				i += 2;
			} else {
				fill(i);
				i++;
			}
			continue;
		}
		const nx = src[i + 1];
		if (c === "/" && nx === "/") {
			while (i < n && src[i] !== "\n") blank(i++);
		} else if (c === "/" && nx === "*") {
			blank(i++);
			blank(i++);
			while (i < n && !(src[i] === "*" && src[i + 1] === "/")) blank(i++);
			if (i < n) {
				blank(i++);
				blank(i++);
			}
		} else if (c === '"' || c === "'") {
			i++;
			while (i < n && src[i] !== c && src[i] !== "\n") {
				if (src[i] === "\\" && i + 1 < n && src[i + 1] !== "\n") fill(i++);
				fill(i++);
			}
			if (i < n && src[i] === c) i++;
			last = c;
			lastWord = "";
		} else if (c === "`") {
			inTpl = true;
			i++;
		} else if (
			c === "/" &&
			(last === "" || REGEX_PRECEDERS.has(last) || REGEX_KEYWORDS.has(lastWord))
		) {
			let j = i + 1;
			let inClass = false;
			let closed = false;
			while (j < n && src[j] !== "\n") {
				if (src[j] === "\\") {
					j += 2;
					continue;
				}
				if (src[j] === "[") inClass = true;
				else if (src[j] === "]") inClass = false;
				else if (src[j] === "/" && !inClass) {
					closed = true;
					break;
				}
				j++;
			}
			if (closed) {
				for (let k = i + 1; k < j; k++) fill(k);
				i = j + 1;
				while (i < n && /[a-z]/i.test(src[i])) i++;
				last = ")";
				lastWord = "";
			} else {
				last = "/";
				lastWord = "";
				i++;
			}
		} else if (c === "{") {
			depth++;
			last = "{";
			lastWord = "";
			i++;
		} else if (c === "}") {
			if (tpl.length > 0 && tpl[tpl.length - 1] === depth) {
				tpl.pop();
				inTpl = true;
			} else {
				depth--;
			}
			last = "}";
			lastWord = "";
			i++;
		} else if (/[\w$]/.test(c)) {
			let j = i;
			while (j < n && /[\w$]/.test(src[j])) j++;
			lastWord = src.slice(i, j);
			last = "a";
			i = j;
		} else if (/\s/.test(c)) {
			i++;
		} else {
			last = c;
			lastWord = "";
			i++;
		}
	}
	return { code: code.join(""), masked: masked.join("") };
}

/** True when "use node" is a directive in the program prologue (`code` view). */
function hasUseNodeDirective(code) {
	let rest = code.replace(/^#![^\n]*/, "");
	const directive = /^\s*(["'])([^"'\n]*)\1\s*;?/;
	for (;;) {
		const m = rest.match(directive);
		if (!m) return false;
		if (m[2] === "use node") return true;
		rest = rest.slice(m[0].length);
	}
}

// The CLI shims these two specifiers for the isolate platform (header).
const BUNDLER_SHIMMED = new Set(["async_hooks", "node:async_hooks"]);

function isBuiltin(specifier) {
	if (BUNDLER_SHIMMED.has(specifier)) return false;
	if (specifier.startsWith("node:")) return true;
	return BUILTINS.has(specifier) || BUILTINS.has(specifier.split("/")[0]);
}

function isRelative(specifier) {
	return (
		specifier === "." ||
		specifier === ".." ||
		specifier.startsWith("./") ||
		specifier.startsWith("../")
	);
}

// Capture group 2 is the specifier (filler in the masked view). Flag `d` gives
// its offsets, so the real text is read from the comment-stripped view.
const IMPORT_PATTERNS = [
	// import x from "m" / import { a, b } from "m" (type-only imports are erased)
	/\bimport\s+(?!type\b)[\w$*{},\s]*?\bfrom\s*(["'])([^"'\n]+)\1/dg,
	// import "m"
	/\bimport\s*(["'])([^"'\n]+)\1/dg,
	// export * from "m" / export { a } from "m" (type-only re-exports are erased)
	/\bexport\s+(?!type\b)(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s*(["'])([^"'\n]+)\1/dg,
	// require("m")
	/\brequire\s*\(\s*(["'`])([^"'`\n]+)\1\s*\)/dg,
	// import("m")
	/\bimport\s*\(\s*(["'`])([^"'`\n]+)\1\s*\)/dg,
];

/** Every module specifier of the file, with its line, from the masked view. */
function specifiersOf({ code, masked }) {
	const found = new Map();
	for (const pattern of IMPORT_PATTERNS) {
		pattern.lastIndex = 0;
		for (const m of masked.matchAll(pattern)) {
			const [start, end] = m.indices[2];
			const specifier = code.slice(start, end);
			const line = code.slice(0, start).split("\n").length;
			found.set(`${line}:${specifier}`, { line, specifier });
		}
	}
	return [...found.values()].sort((a, b) => a.line - b.line);
}

// ─── Relative import resolution (esbuild order) ──────────────────────────────
const RESOLVE_EXTENSIONS = [
	".ts",
	".tsx",
	".js",
	".mjs",
	".cjs",
	".mts",
	".cts",
	".jsx",
];
const TS_FOR_JS = {
	".js": [".ts", ".tsx"],
	".jsx": [".tsx"],
	".mjs": [".mts"],
	".cjs": [".cts"],
};

function isFile(path) {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function resolveRelative(fromFile, specifier) {
	const base = resolve(dirname(fromFile), specifier);
	const candidates = [base];
	const ext = extname(base);
	if (TS_FOR_JS[ext]) {
		const stem = base.slice(0, -ext.length);
		for (const e of TS_FOR_JS[ext]) candidates.push(stem + e);
	}
	for (const e of RESOLVE_EXTENSIONS) candidates.push(base + e);
	// Declaration files resolve for the type checker and carry no runtime code:
	// an import that only reaches one is erased by the bundler. Resolved so it is
	// not reported as missing, never scanned (see `analyse`).
	candidates.push(`${base}.d.ts`);
	for (const e of RESOLVE_EXTENSIONS) candidates.push(join(base, `index${e}`));
	return candidates.find(isFile) || null;
}

function inNodeModules(file) {
	return file.split(sep).includes("node_modules");
}

// ─── Main ────────────────────────────────────────────────────────────────────
function main() {
	let dirStat;
	try {
		dirStat = statSync(CONVEX_DIR);
	} catch (err) {
		refuse(`convex directory not readable at ${CONVEX_DIR}: ${err.message}`);
	}
	if (dirStat && !dirStat.isDirectory()) {
		refuse(`convex path ${CONVEX_DIR} is not a directory`);
	}

	let scanned = 0;
	let followed = 0;
	const unresolved = [];
	if (REFUSALS.length === 0) {
		const files = [];
		walk(CONVEX_DIR, files);
		const entries = files.filter((file) => {
			const relPath = relative(CONVEX_DIR, file);
			return isEntryPoint(relPath, relPath.split(sep).pop());
		});
		const read = (file, role) => {
			try {
				return scan(readFileSync(file, "utf8"));
			} catch (err) {
				refuse(`cannot read ${role} ${file}: ${err.message}`);
				return null;
			}
		};
		// Entries are read up front so their role is known before the walk starts.
		const entryViews = new Map();
		for (const file of entries) {
			const views = read(file, "entry point");
			if (views) entryViews.set(file, views);
		}
		// An isolate entry is analysed by its own turn below; the walk reaching one
		// must not scan it twice. A "use node" ENTRY is exempt only as an entry
		// (it is routed to the node bundle): it stays out of `visited`, so an
		// isolate file that imports it analyses it as an imported file
		// (Eta REVISE #1899 F11).
		const visited = new Set(
			[...entryViews]
				.filter(([, views]) => !hasUseNodeDirective(views.code))
				.map(([file]) => file),
		);
		const queue = [];

		const analyse = (file, viaFile, knownViews) => {
			const views = knownViews || read(file, "imported file");
			if (!views) return;
			// The directive routes ENTRY points to the node bundle; a file reached
			// by import from an isolate entry is bundled into the isolate regardless.
			const useNode = hasUseNodeDirective(views.code);
			if (useNode && !viaFile) return;
			const via = viaFile
				? ` (imported by ${relative(REPO_ROOT, viaFile)})`
				: "";
			for (const { line, specifier } of specifiersOf(views)) {
				if (isBuiltin(specifier)) {
					VIOLATIONS.push(
						`${relative(REPO_ROOT, file)}:${line} imports Node builtin "${specifier}" ${useNode ? `in a "use node" file that an isolate entry imports (the directive does not apply to an imported file)` : `without a top-level "use node" directive`}${via}`,
					);
				} else if (isRelative(specifier)) {
					const target = resolveRelative(file, specifier);
					if (!target) {
						unresolved.push(
							`${relative(REPO_ROOT, file)}:${line} "${specifier}"`,
						);
					} else if (
						!visited.has(target) &&
						!inNodeModules(target) &&
						!target.endsWith(".d.ts") &&
						ENTRY_POINT_EXTENSIONS.includes(extname(target))
					) {
						visited.add(target);
						queue.push({ file: target, from: file });
					}
				}
			}
		};

		for (const file of entries) {
			scanned++;
			if (entryViews.has(file)) analyse(file, null, entryViews.get(file));
		}
		while (queue.length > 0) {
			const { file, from } = queue.shift();
			followed++;
			analyse(file, from);
		}
		if (REFUSALS.length === 0 && scanned === 0) {
			refuse(
				`zero Convex entry points found under ${CONVEX_DIR} — an empty scan cannot pass`,
			);
		}
	}

	info(`Scanned ${scanned} Convex entry-point file(s) under ${CONVEX_DIR}`);
	info(
		`Followed ${followed} non-entry file(s) imported from isolate entry points`,
	);
	if (unresolved.length > 0) {
		info(
			`NOTE: ${unresolved.length} relative import(s) resolved to no file (the bundler reports these itself; not judged here):`,
		);
		for (const u of unresolved) info(`  ${u}`);
	}

	if (REFUSALS.length > 0) {
		process.stderr.write(
			`\nREFUSING TO JUDGE — ${REFUSALS.length} input(s) could not be read or established:\n`,
		);
		for (const r of REFUSALS) process.stderr.write(`  ${r}\n`);
		process.exit(2);
	}
	if (VIOLATIONS.length > 0) {
		info(
			`\nFAIL — ${VIOLATIONS.length} Node builtin import(s) reachable from the isolate bundle:`,
		);
		for (const v of VIOLATIONS) info(`  ${v}`);
		info(
			`\nThe Convex CLI bundles every such file and refuses the deploy. Either add "use node" as the first statement of the file named (the file then runs in the Node runtime), or move it out of convex/ / stop importing it from a non-"use node" module.`,
		);
		process.exit(1);
	}
	info(
		`\nOK — no Node builtin import without "use node" reachable from any Convex isolate entry point.`,
	);
}

main();
