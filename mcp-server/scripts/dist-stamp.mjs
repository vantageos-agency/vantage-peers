#!/usr/bin/env node
/**
 * mcp-server/scripts/dist-stamp.mjs
 *
 * Answers one question without trusting file times: was dist/ built from the
 * sources that are in the tree now?
 *
 * The stamp dist/.build-stamp.json is written beside dist by ensureFreshDist
 * (test/support/ensure-fresh-dist.ts) right after its own successful build; a
 * dist built by plain `npm run build` has none and counts as unproven. It holds
 * the sha256 of every INPUT of the build (the resolved typescript version, the files tsconfig.json selects through
 * include/exclude, plus tsconfig.json and package.json), and the sha256 of
 * dist/server.js as emitted. A reader (test/support/ensure-fresh-dist.ts)
 * recomputes both and treats any difference, or a missing stamp, as STALE.
 * Content hashes only, never mtimes: a checkout, a copy or a `touch` changes
 * times without changing what was built.
 *
 * CLI:  node scripts/dist-stamp.mjs write   write the stamp (after a successful tsc)
 *       node scripts/dist-stamp.mjs check   exit 0 fresh, 1 stale (reason on stderr)
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const STAMP_FILE = ".build-stamp.json";
const ENTRY = join("dist", "server.js");

const sha = (buf) => createHash("sha256").update(buf).digest("hex");

/** sha256 over (relative path, content) of EVERY file under dist/, except the stamp itself, sorted. */
export function computeDistHash(pkgRoot) {
	const distRoot = join(pkgRoot, "dist");
	const files = [];
	const walk = (dir) => {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, e.name);
			if (e.isDirectory()) walk(full);
			else if (e.isFile()) files.push(relative(distRoot, full));
		}
	};
	walk(distRoot);
	const h = createHash("sha256");
	for (const rel of files.filter((f) => f !== STAMP_FILE).sort()) {
		h.update(`${rel}\0`);
		h.update(sha(readFileSync(join(distRoot, rel))));
		h.update("\n");
	}
	return h.digest("hex");
}

/** Version of the typescript package the package root resolves (what `tsc` is). */
export function resolvedTypescriptVersion(pkgRoot) {
	return createRequire(join(pkgRoot, "package.json"))("typescript/package.json")
		.version;
}

/** sha256 over the compiler version and (relative path, content) of every build input, sorted. */
export function computeInputsHash(pkgRoot) {
	const configPath = join(pkgRoot, "tsconfig.json");
	const read = ts.readConfigFile(configPath, ts.sys.readFile);
	if (read.error) {
		throw new Error(
			`dist-stamp: cannot read ${configPath}: ${ts.flattenDiagnosticMessageText(read.error.messageText, "\n")}`,
		);
	}
	const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, pkgRoot);
	const files = [
		...parsed.fileNames.map((f) => relative(pkgRoot, f)),
		"tsconfig.json",
		"package.json",
	].sort();
	if (parsed.fileNames.length === 0) {
		throw new Error(
			`dist-stamp: tsconfig.json selects no input files in ${pkgRoot}`,
		);
	}
	const h = createHash("sha256");
	h.update(`typescript@${resolvedTypescriptVersion(pkgRoot)}\n`);
	for (const rel of files) {
		h.update(`${rel}\0`);
		h.update(sha(readFileSync(join(pkgRoot, rel))));
		h.update("\n");
	}
	return h.digest("hex");
}

/** { fresh, reason } — never throws on a missing/garbled stamp, that is STALE. */
export function checkStamp(pkgRoot) {
	const stampPath = join(pkgRoot, "dist", STAMP_FILE);
	const entry = join(pkgRoot, ENTRY);
	if (!existsSync(entry))
		return { fresh: false, reason: `${ENTRY} is missing` };
	if (!existsSync(stampPath)) {
		return {
			fresh: false,
			reason: `dist/${STAMP_FILE} is missing (dist not built by this build)`,
		};
	}
	let stamp;
	try {
		stamp = JSON.parse(readFileSync(stampPath, "utf-8"));
	} catch (e) {
		return {
			fresh: false,
			reason: `dist/${STAMP_FILE} is unreadable: ${e.message}`,
		};
	}
	if (stamp.inputsHash !== computeInputsHash(pkgRoot)) {
		return {
			fresh: false,
			reason: "build inputs changed since dist was built",
		};
	}
	if (stamp.distHash !== computeDistHash(pkgRoot)) {
		return {
			fresh: false,
			reason: "a file under dist/ differs from what the build emitted",
		};
	}
	return { fresh: true, reason: "dist matches the current build inputs" };
}

export function writeStamp(pkgRoot) {
	const entry = join(pkgRoot, ENTRY);
	if (!existsSync(entry)) {
		throw new Error(
			`dist-stamp: ${entry} does not exist; refusing to stamp a missing build`,
		);
	}
	writeFileSync(
		join(pkgRoot, "dist", STAMP_FILE),
		`${JSON.stringify({ inputsHash: computeInputsHash(pkgRoot), distHash: computeDistHash(pkgRoot) }, null, 2)}\n`,
	);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
	const cmd = process.argv[2];
	if (cmd === "write") writeStamp(pkgRoot);
	else if (cmd === "check") {
		const { fresh, reason } = checkStamp(pkgRoot);
		if (!fresh) {
			process.stderr.write(`dist STALE: ${reason}\n`);
			process.exit(1);
		}
	} else {
		process.stderr.write("usage: dist-stamp.mjs write|check\n");
		process.exit(2);
	}
}
