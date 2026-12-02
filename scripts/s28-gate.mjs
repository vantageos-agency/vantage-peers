#!/usr/bin/env node
/**
 * S-28 gate (mcp-server, VantagePeers Cloud + Self-host): every data path forwards the
 * caller's verified claim, and refuses when it has none (ElPi-Corp
 * resources/references/mcp-server-standard.md S-28).
 *
 *   node scripts/s28-gate.mjs [--mcp <dir>] [--backend <convex-dir>]
 *
 * Runs mcp-doctor's static S-28 detector, at the version pinned (exact) in the root
 * package.json devDependencies, on the MCP server and its backend, and fails:
 *   - on any non-conforming site (threshold 0). The one exception is a claim WITHHELD
 *     on purpose: its door is declared in CLAIM_WITHHELD (mcp-server/src/doorCall.ts,
 *     where the call path refuses any other door through claimWithheld) AND the site
 *     carries a written exemption; any other non-conforming site is red, exempted or not;
 *   - on any could-not-judge site that carries no written exemption AT THE SITE: a line
 *     `// s28-exempt: <reason of 20 characters or more>` on the site's line or in the
 *     run of comment lines directly above it;
 *   - on a written exemption that names no could-not-judge site (stale);
 *   - on a doctor whose installed version or content hash differs from the pin, a run that produced no
 *     S-28 result, or a result whose state the gate does not know (fail closed).
 * Exit 0 only when all of the above hold. Output: one line per offending site, then the
 * counts.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { contentHash } from "./doctor-content-hash.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DOCTOR_PKG = "@vantageos/mcp-doctor";
const EXEMPT_RE = /\/\/\s*s28-exempt:\s*(.*)$/;
const MIN_REASON = 20;

function arg(name, fallback) {
	const i = process.argv.indexOf(name);
	return i >= 0 && process.argv[i + 1] ? resolve(process.argv[i + 1]) : fallback;
}

const MCP = arg("--mcp", join(REPO, "mcp-server"));
const BACKEND = arg("--backend", join(REPO, "convex"));

// Three-state exit (.claude/rules/three-state-verdict.md): 1 = a violation was judged, 2 = the gate
// refused to judge (doctor missing, pin unreadable, content differs, no result). CI reads them apart.
function fail(lines) {
	for (const l of lines) console.error(l);
	process.exit(lines.some((l) => l.startsWith("S28-GATE REFUSED")) ? 2 : 1);
}

// A read that fails (package.json, a file the doctor named, the MCP tree) is a refusal to judge too:
// left uncaught it would exit 1, the violation code. Name what could not be read, exit 2.
process.on("uncaughtException", (e) => {
	const what = e?.path ?? e?.message ?? String(e);
	fail([`S28-GATE REFUSED: could not read ${what}: ${e?.message ?? e}`]);
});

// ── the pinned doctor ────────────────────────────────────────────────────────
const pinned = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"))
	.devDependencies?.[DOCTOR_PKG];
if (typeof pinned !== "string" || !/^\d+\.\d+\.\d+$/.test(pinned))
	fail([`S28-GATE REFUSED: ${DOCTOR_PKG} is not pinned to an exact version in package.json devDependencies (found ${pinned})`]);
const require = createRequire(join(REPO, "package.json"));
let pkgPath;
try {
	pkgPath = require.resolve(`${DOCTOR_PKG}/package.json`);
} catch {
	fail([`S28-GATE REFUSED: ${DOCTOR_PKG} is not installed (bun install)`]);
}
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
if (pkg.version !== pinned)
	fail([`S28-GATE REFUSED: installed ${DOCTOR_PKG}@${pkg.version} differs from the pin ${pinned}`]);
// The version string does not prove the file: pin the CONTENT too (scripts/s28-doctor-content.json,
// re-derived from the registry tarball with scripts/doctor-content-hash.mjs at every doctor bump).
let contentPin;
try {
	contentPin = JSON.parse(readFileSync(join(REPO, "scripts", "s28-doctor-content.json"), "utf8"))[DOCTOR_PKG];
} catch (e) {
	fail([`S28-GATE REFUSED: scripts/s28-doctor-content.json is unreadable (${e.message})`]);
}
if (!contentPin || contentPin.version !== pinned || !/^[0-9a-f]{64}$/.test(contentPin.sha256 ?? ""))
	fail([`S28-GATE REFUSED: scripts/s28-doctor-content.json holds no sha256 for ${DOCTOR_PKG}@${pinned} (found ${JSON.stringify(contentPin)}); re-pin with scripts/doctor-content-hash.mjs on the registry tarball`]);
const installedHash = contentHash(dirname(pkgPath));
if (installedHash !== contentPin.sha256)
	fail([
		`S28-GATE REFUSED: the installed ${DOCTOR_PKG}@${pkg.version} is not the published package: content sha256 ${installedHash} differs from the pinned ${contentPin.sha256}. Reinstall it (rm -rf node_modules/${DOCTOR_PKG} && bun install --frozen-lockfile).`,
	]);
const bin = join(dirname(pkgPath), typeof pkg.bin === "string" ? pkg.bin : pkg.bin["mcp-doctor"]);

// ── the S-28 run ─────────────────────────────────────────────────────────────
const run = spawnSync(
	process.execPath,
	[bin, MCP, "--mode=static", `--backend=${BACKEND}`, "--json"],
	{ encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
);
let report;
try {
	report = JSON.parse(run.stdout);
} catch {
	fail([`S28-GATE REFUSED: mcp-doctor printed no JSON (exit ${run.status}): ${(run.stderr || "").slice(0, 400)}`]);
}
const results = Array.isArray(report) ? report : report.results;
const s28 = (results ?? []).find((r) => String(r.id).startsWith("S-28"));
if (!s28) fail(["S28-GATE REFUSED: the run holds no S-28 result"]);
const KNOWN = new Set(["present", "non-conforming", "could-not-judge"]);
if (!KNOWN.has(s28.state))
	fail([`S28-GATE REFUSED: S-28 state "${s28.state}" (${s28.verdict ?? ""})`]);
const sites = Array.isArray(s28.sites) ? s28.sites : [];
if (s28.state !== "present" && sites.length === 0)
	fail([`S28-GATE REFUSED: S-28 is ${s28.state} and lists no site: ${s28.verdict}`]);
const counts = /\[conform=(\d+) non-conforming=(\d+) could-not-judge=(\d+)\]/.exec(
	s28.verdict ?? "",
);

// ── written exemptions ───────────────────────────────────────────────────────
const lineCache = new Map();
function linesOf(rel) {
	if (!lineCache.has(rel))
		lineCache.set(rel, readFileSync(join(MCP, rel), "utf8").split("\n"));
	return lineCache.get(rel);
}
/** The exemption reason written at `rel:line` (1-based), or null; and the line it sits on. */
function exemptionAt(rel, line) {
	const lines = linesOf(rel);
	const own = EXEMPT_RE.exec(lines[line - 1] ?? "");
	if (own) return { reason: own[1].trim(), at: line };
	for (let i = line - 2; i >= 0 && /^\s*\/\//.test(lines[i]); i--) {
		const m = EXEMPT_RE.exec(lines[i]);
		if (m) return { reason: m[1].trim(), at: i + 1 };
	}
	return null;
}

// The doors whose claim is withheld on purpose, read from the call path's own table.
function withheldDoors() {
	let text;
	try {
		text = readFileSync(join(MCP, "src", "doorCall.ts"), "utf8");
	} catch {
		return new Set();
	}
	const m = /export const CLAIM_WITHHELD\b[^=]*=\s*\{([\s\S]*?)\n\};/.exec(text);
	if (!m) return new Set();
	return new Set([...m[1].matchAll(/^\t"([\w/]+:\w+)":/gm)].map((x) => x[1]));
}
const WITHHELD = withheldDoors();

const offending = [];
const used = new Set();
let withheld = 0;
for (const s of sites) {
	const [anchorFile, anchorLine] = String(s.anchor).split(/:(?=\d+$)/);
	const rel = s.file ?? anchorFile;
	const lineText = s.line ?? anchorLine;
	const where = `${s.anchor} ${s.door ?? "?"}${s.tool ? ` [${s.tool}]` : ""}`;
	if (s.state === "non-conforming") {
		const ex = WITHHELD.has(s.door) ? exemptionAt(rel, Number(lineText)) : null;
		// A marker that reaches a site is consumed whatever its length: a short one is reported once, as the site's problem, never again as stale.
		if (ex !== null) used.add(`${rel}:${ex.at}`);
		if (ex !== null && ex.reason.length >= MIN_REASON) withheld++;
		else offending.push(`NON-CONFORMING ${where}: ${s.cause}`);
		continue;
	}
	if (s.state !== "could-not-judge") continue;
	const ex = exemptionAt(rel, Number(lineText));
	if (ex === null) {
		offending.push(`COULD-NOT-JUDGE, NO WRITTEN EXEMPTION ${where}: ${s.cause}`);
	} else {
		used.add(`${rel}:${ex.at}`);
		if (ex.reason.length < MIN_REASON) offending.push(`COULD-NOT-JUDGE, EXEMPTION TOO SHORT ${where}: "${ex.reason}"`);
	}
}

// Every exemption written in the tree must exempt a could-not-judge site of this run.
function walk(dir, out = []) {
	for (const n of readdirSync(dir)) {
		if (n === "node_modules" || n === "dist" || n.startsWith(".")) continue;
		const p = join(dir, n);
		if (statSync(p).isDirectory()) walk(p, out);
		else if (n.endsWith(".ts")) out.push(p);
	}
	return out;
}
for (const file of walk(MCP)) {
	const rel = relative(MCP, file);
	readFileSync(file, "utf8")
		.split("\n")
		.forEach((l, i) => {
			if (EXEMPT_RE.test(l) && !used.has(`${rel}:${i + 1}`))
				offending.push(`STALE EXEMPTION ${rel}:${i + 1}: it exempts no could-not-judge site of this run`);
		});
}

const summary = `S-28 (${DOCTOR_PKG}@${pinned}) ${s28.state} ${counts ? `conform=${counts[1]} non-conforming=${counts[2]} could-not-judge=${counts[3]}` : ""} exempted-in-writing=${used.size} (of which claim-withheld=${withheld})`;
if (offending.length > 0) fail([...offending, `S28-GATE RED: ${offending.length} offending; ${summary}`]);
console.log(`S28-GATE GREEN: ${summary}`);
