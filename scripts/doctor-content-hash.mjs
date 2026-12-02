#!/usr/bin/env node
/**
 * Content hash of an installed package directory: sha256 over the sorted list of
 * `<relative path> NUL <sha256 of the file>` lines, every file of the package, none skipped.
 *
 * The S-28 gate (scripts/s28-gate.mjs) pins the doctor by VERSION and by this hash. A version
 * string alone cannot tell a published file from a stale or foreign one that carries the same
 * version (the installed dist/doctor.js differed from the registry's while package.json said the
 * same version, and the gate read 25 could-not-judge sites a clean install does not have).
 *
 *   node scripts/doctor-content-hash.mjs <package-dir>     prints the hash
 *
 * To re-pin after a doctor bump: unpack the registry tarball of the new version
 * (`bun pm pack --destination <tmp>` is for your own package; for a published one,
 * `curl -sO $(npm view @vantageos/mcp-doctor@<v> dist.tarball)` then `tar xzf`) and run this
 * on the `package/` directory it yields; never on node_modules, which is what is being checked.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export function listFiles(dir, root = dir, out = []) {
	for (const name of readdirSync(dir).sort()) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) listFiles(p, root, out);
		else out.push(relative(root, p).split("\\").join("/"));
	}
	return out;
}

export function contentHash(dir) {
	const files = listFiles(dir).sort();
	if (files.length === 0) throw new Error(`no file under ${dir}: nothing to hash`);
	const h = createHash("sha256");
	for (const f of files) {
		const fileHash = createHash("sha256").update(readFileSync(join(dir, f))).digest("hex");
		h.update(`${f}\0${fileHash}\n`);
	}
	return h.digest("hex");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const dir = process.argv[2];
	if (!dir) {
		console.error("usage: node scripts/doctor-content-hash.mjs <package-dir>");
		process.exit(2);
	}
	console.log(contentHash(dir));
}
