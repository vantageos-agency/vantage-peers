#!/usr/bin/env node
// check-npm-surface-shape -- refuses internal bookkeeping in the files that ship in the
// npm tarball of a package, detected by SHAPE rather than by vocabulary.
//
//   node scripts/check-npm-surface-shape.mjs [--package <dir>] [--allowlist <file>]
//
// Defaults: --package mcp-server, --allowlist scripts/npm-surface-shape.allowlist.json
// (both relative to the repository root, derived from this file's location).
//
// THE SURFACE is derived, never listed by hand:
//   - every entry of the package.json "files" array. An entry naming the TypeScript
//     outDir (tsconfig.json compilerOptions.outDir) is mapped to the SOURCES tsc emits
//     from (tsconfig "include" minus "exclude", plus "files"), because tsc keeps comments
//     and string literals verbatim in the emitted .js and .d.ts. Any other entry is a file
//     or a directory scanned as is.
//   - the files npm always packs: package.json, README*, LICENSE*/LICENCE*, CHANGELOG*.
//
// THE SHAPES (one finding per match, reported with file:line):
//   id-run      a run of 32 or more lowercase alphanumerics: a Convex document id
//               (task / mission / memory / message), or a hex digest
//   root-path   /root/        an operator workspace path
//   home-path   /home/<user>/ an operator home path
//   claude-dir  ~/.claude     an orchestrator-internal directory
//   day-n       "Day <N>"     a sprint-day reference
//
// THE ALLOWLIST holds legitimate matches only. Each entry is
//   { "match": "<exact matched text>", "file": "<package-relative path, optional>",
//     "context": "<substring the line must contain, optional>", "reason": "<why>" }
// and a reason of ten characters or more is required. An entry that matches nothing
// in the scanned surface FAILS the check: a stale entry is an unreviewed hole.
//
// Exit 0 clean, 1 findings (or a stale/invalid allowlist entry), 2 cannot judge
// (missing package.json / tsconfig, unreadable allowlist). A failure to read is never a pass.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SHAPES = [
	{ kind: "id-run", re: /[a-z0-9]{32,}/g },
	{ kind: "root-path", re: /\/root\//g },
	{ kind: "home-path", re: /\/home\/[a-z]+\//g },
	{ kind: "claude-dir", re: /~\/\.claude/g },
	{ kind: "day-n", re: /\bDay [0-9]+/g },
];

const ALWAYS_PACKED =
	/^(package\.json|readme(\..*)?|licen[cs]e(\..*)?|changelog(\..*)?)$/i;
const SCANNED_EXT = /\.(ts|mts|cts|js|mjs|cjs|json|md|txt|html|css|ya?ml)$/i;

class CannotJudge extends Error {}

/** Convert a tsconfig-style glob to a RegExp over a "/"-separated relative path. */
export function globToRegExp(glob) {
	let g = glob.replace(/^\.\//, "").replace(/\/$/, "");
	let out = "";
	for (let i = 0; i < g.length; i++) {
		const c = g[i];
		if (c === "*" && g[i + 1] === "*") {
			// "**/" matches zero or more directories; a trailing "**" matches anything.
			if (g[i + 2] === "/") {
				out += "(?:.*/)?";
				i += 2;
			} else {
				out += ".*";
				i += 1;
			}
		} else if (c === "*") {
			out += "[^/]*";
		} else if (c === "?") {
			out += "[^/]";
		} else {
			out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	g = out;
	// A pattern with no wildcard in its last segment also names a directory (tsc semantics).
	return new RegExp(`^${g}(?:/.*)?$`);
}

function walk(dir, base, acc) {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === ".git") continue;
		const abs = join(dir, name);
		const st = statSync(abs);
		if (st.isDirectory()) walk(abs, base, acc);
		else acc.push(relative(base, abs).split(sep).join("/"));
	}
	return acc;
}

function readJson(path, what) {
	if (!existsSync(path)) throw new CannotJudge(`${what} not found: ${path}`);
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (e) {
		throw new CannotJudge(`${what} is not valid JSON: ${path} (${e.message})`);
	}
}

/** The package-relative paths of every file the package's npm tarball is built from. */
export function publishedSurface(pkgDir) {
	const pkg = readJson(join(pkgDir, "package.json"), "package.json");
	if (!Array.isArray(pkg.files) || pkg.files.length === 0) {
		throw new CannotJudge(
			`${join(pkgDir, "package.json")} has no "files" array; the published surface cannot be derived`,
		);
	}
	const all = walk(pkgDir, pkgDir, []);
	const surface = new Set(
		all.filter((f) => !f.includes("/") && ALWAYS_PACKED.test(f)),
	);

	let tsconfig = null;
	const tsPath = join(pkgDir, "tsconfig.json");
	if (existsSync(tsPath)) tsconfig = readJson(tsPath, "tsconfig.json");
	const outDir = tsconfig?.compilerOptions?.outDir
		?.replace(/^\.\//, "")
		.replace(/\/$/, "");

	for (const entry of pkg.files) {
		const clean = entry.replace(/^\.\//, "").replace(/\/$/, "");
		if (outDir && clean === outDir) {
			if (!tsconfig)
				throw new CannotJudge(`"files" names ${entry} but no tsconfig.json`);
			const include = (tsconfig.include ?? []).map(globToRegExp);
			const exclude = (tsconfig.exclude ?? []).map(globToRegExp);
			const explicit = new Set(
				(tsconfig.files ?? []).map((f) => f.replace(/^\.\//, "")),
			);
			const sources = all.filter(
				(f) =>
					/\.(ts|mts|cts|tsx)$/.test(f) &&
					!f.startsWith(`${outDir}/`) &&
					(explicit.has(f) ||
						(include.some((r) => r.test(f)) &&
							!exclude.some((r) => r.test(f)))),
			);
			if (sources.length === 0) {
				throw new CannotJudge(
					`tsconfig.json of ${pkgDir} resolves to zero source files`,
				);
			}
			for (const f of sources) surface.add(f);
			continue;
		}
		const re = globToRegExp(clean);
		const hit = all.filter((f) => re.test(f));
		if (hit.length === 0) {
			throw new CannotJudge(
				`"files" entry ${entry} matches nothing under ${pkgDir}`,
			);
		}
		for (const f of hit) surface.add(f);
	}
	return [...surface]
		.filter((f) => SCANNED_EXT.test(f) || ALWAYS_PACKED.test(f))
		.sort();
}

/** Every shape match in one text, as { line, kind, match, text }. */
export function findShapes(text) {
	const out = [];
	const lines = text.split("\n");
	for (let i = 0; i < lines.length; i++) {
		for (const { kind, re } of SHAPES) {
			re.lastIndex = 0;
			for (const m of lines[i].matchAll(re)) {
				out.push({ line: i + 1, kind, match: m[0], text: lines[i] });
			}
		}
	}
	return out;
}

export function loadAllowlist(path) {
	const raw = readJson(path, "allowlist");
	if (!Array.isArray(raw.entries))
		throw new CannotJudge(`allowlist ${path} has no "entries" array`);
	const problems = [];
	raw.entries.forEach((e, i) => {
		if (typeof e.match !== "string" || e.match.length === 0)
			problems.push(`entry ${i}: "match" missing`);
		if (typeof e.reason !== "string" || e.reason.trim().length < 10) {
			problems.push(
				`entry ${i} (${e.match}): "reason" missing or under ten characters`,
			);
		}
	});
	return { entries: raw.entries, problems };
}

function allowedBy(entries, file, finding) {
	return entries.findIndex(
		(e) =>
			e.match === finding.match &&
			(e.file === undefined || e.file === file) &&
			(e.context === undefined || finding.text.includes(e.context)),
	);
}

export function check(pkgDir, allowlistPath) {
	const files = publishedSurface(pkgDir);
	const { entries, problems } = loadAllowlist(allowlistPath);
	const used = new Set();
	const findings = [];
	for (const f of files) {
		for (const hit of findShapes(readFileSync(join(pkgDir, f), "utf8"))) {
			const idx = allowedBy(entries, f, hit);
			if (idx >= 0) used.add(idx);
			else findings.push({ file: f, ...hit });
		}
	}
	const stale = entries
		.map((e, i) => ({ e, i }))
		.filter(({ i }) => !used.has(i))
		.map(
			({ e, i }) =>
				`entry ${i} (${e.match}${e.file ? ` in ${e.file}` : ""}) matches nothing`,
		);
	return { files, findings, problems: [...problems, ...stale] };
}

function parseArgs(argv, repoRoot) {
	const args = {
		pkg: join(repoRoot, "mcp-server"),
		allowlist: join(repoRoot, "scripts", "npm-surface-shape.allowlist.json"),
	};
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--package") args.pkg = resolve(argv[++i]);
		else if (argv[i] === "--allowlist") args.allowlist = resolve(argv[++i]);
		else throw new CannotJudge(`unknown argument ${argv[i]}`);
	}
	return args;
}

function main() {
	const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	try {
		const { pkg, allowlist } = parseArgs(process.argv.slice(2), repoRoot);
		const { files, findings, problems } = check(pkg, allowlist);
		for (const f of findings) {
			console.log(
				`${relative(repoRoot, join(pkg, f.file))}:${f.line}: [${f.kind}] ${f.match}`,
			);
		}
		for (const p of problems) console.log(`ALLOWLIST: ${p}`);
		if (findings.length > 0 || problems.length > 0) {
			console.log(
				`FAIL: ${findings.length} shape finding(s), ${problems.length} allowlist problem(s) in ${files.length} published file(s) of ${relative(repoRoot, pkg) || "."}`,
			);
			process.exit(1);
		}
		console.log(
			`PASS: 0 shape findings in ${files.length} published file(s) of ${relative(repoRoot, pkg) || "."}`,
		);
		process.exit(0);
	} catch (e) {
		if (e instanceof CannotJudge) {
			console.log(`CANNOT JUDGE: ${e.message}`);
			process.exit(2);
		}
		throw e;
	}
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
	main();
