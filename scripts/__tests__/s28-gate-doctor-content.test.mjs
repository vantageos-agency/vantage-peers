/**
 * The S-28 gate pins the doctor by version AND by content (scripts/s28-doctor-content.json):
 * a node_modules copy that reads the pinned version but is not the published package is refused,
 * loudly, naming both hashes. Poles run the real script copied into a temp repo; nothing is
 * borrowed from the runner but the installed doctor, reached through a symlink.
 */
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { contentHash } from "../doctor-content-hash.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const dirs = [];
afterEach(() => {
	while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});
const tmp = (p) => {
	const d = mkdtempSync(join(tmpdir(), p));
	dirs.push(d);
	return d;
};

// A temp repo: the real gate + hash module + pin file, the real package.json, the real node_modules.
function repoCopy({ pinFile, packageJson } = {}) {
	const root = tmp("s28-content-");
	mkdirSync(join(root, "scripts"));
	for (const f of ["s28-gate.mjs", "doctor-content-hash.mjs"])
		copyFileSync(join(REPO, "scripts", f), join(root, "scripts", f));
	writeFileSync(
		join(root, "scripts", "s28-doctor-content.json"),
		pinFile ?? readFileSync(join(REPO, "scripts", "s28-doctor-content.json"), "utf8"),
	);
	if (packageJson === undefined) copyFileSync(join(REPO, "package.json"), join(root, "package.json"));
	else if (packageJson !== null) writeFileSync(join(root, "package.json"), packageJson);
	symlinkSync(join(REPO, "node_modules"), join(root, "node_modules"));
	return root;
}
const gate = (root) =>
	spawnSync(process.execPath, [join(root, "scripts", "s28-gate.mjs"), "--mcp", join(root, "mcp"), "--backend", join(root, "convex")], {
		encoding: "utf8",
	});
const pinned = JSON.parse(readFileSync(join(REPO, "scripts", "s28-doctor-content.json"), "utf8"));

describe("contentHash", () => {
	const mk = () => {
		const d = tmp("hash-");
		mkdirSync(join(d, "dist"));
		writeFileSync(join(d, "package.json"), '{"version":"1.0.0"}');
		writeFileSync(join(d, "dist", "a.js"), "export const a = 1;\n");
		return d;
	};
	it("MUST_PASS: two equal trees hash alike", () => {
		const a = mk();
		const b = tmp("hash-copy-");
		cpSync(a, b, { recursive: true });
		expect(contentHash(a)).toBe(contentHash(b));
	});
	it("MUST_BLOCK: one changed byte in a file changes the hash (landing asserted)", () => {
		const d = mk();
		const before = contentHash(d);
		writeFileSync(join(d, "dist", "a.js"), "export const a = 2;\n");
		expect(readFileSync(join(d, "dist", "a.js"), "utf8")).toContain("a = 2");
		expect(contentHash(d)).not.toBe(before);
	});
	it("MUST_BLOCK: an added file changes the hash (landing asserted)", () => {
		const d = mk();
		const before = contentHash(d);
		writeFileSync(join(d, "dist", "extra.js"), "x");
		expect(readFileSync(join(d, "dist", "extra.js"), "utf8")).toBe("x");
		expect(contentHash(d)).not.toBe(before);
	});
	it("MUST_REFUSE: an empty directory is an error, never a hash", () => {
		expect(() => contentHash(tmp("hash-empty-"))).toThrow(/nothing to hash/);
	});
});

describe("s28-gate doctor content pin", () => {
	it("MUST_PASS (control): the pinned hash is the installed doctor's, so the content check passes", () => {
		const r = gate(repoCopy());
		// the run goes on to the (empty) fixture trees; it must not stop on the content check
		expect(r.stderr).not.toMatch(/not the published package|holds no sha256/);
	});
	it("MUST_BLOCK: a pin that differs from the installed content is refused, naming both hashes", () => {
		const wrong = "0".repeat(64);
		const pin = JSON.stringify({ "@vantageos/mcp-doctor": { version: pinned["@vantageos/mcp-doctor"].version, sha256: wrong } });
		expect(pin).toContain(wrong); // landing
		const r = gate(repoCopy({ pinFile: pin }));
		expect(r.status).toBe(2);
		expect(r.stderr).toMatch(/S28-GATE REFUSED: the installed @vantageos\/mcp-doctor@\S+ is not the published package/);
		expect(r.stderr).toContain(wrong);
		expect(r.stderr).toContain(contentHash(join(REPO, "node_modules", "@vantageos", "mcp-doctor")));
	});
	it("MUST_REFUSE: a pin file with no entry for the doctor is refused, not skipped", () => {
		const r = gate(repoCopy({ pinFile: "{}" }));
		expect(r.status).toBe(2);
		expect(r.stderr).toMatch(/holds no sha256 for @vantageos\/mcp-doctor@/);
	});
	it("MUST_REFUSE: a pin recorded for another version is refused", () => {
		const pin = JSON.stringify({ "@vantageos/mcp-doctor": { version: "0.0.1", sha256: "a".repeat(64) } });
		const r = gate(repoCopy({ pinFile: pin }));
		expect(r.status).toBe(2);
		expect(r.stderr).toMatch(/holds no sha256 for @vantageos\/mcp-doctor@/);
	});
	it("MUST_REFUSE: an unreadable pin file is refused", () => {
		const r = gate(repoCopy({ pinFile: "{not json" }));
		expect(r.status).toBe(2);
		expect(r.stderr).toMatch(/s28-doctor-content\.json is unreadable/);
	});
	// A read that fails is a refusal to judge too: an uncaught exception would exit 1, the violation code.
	it("MUST_REFUSE: a repository with no package.json exits 2, naming what could not be read", () => {
		const r = gate(repoCopy({ packageJson: null }));
		expect(r.status).toBe(2);
		expect(r.stderr).toMatch(/S28-GATE REFUSED: could not read/);
	});
	it("MUST_REFUSE: an unreadable package.json exits 2, naming what could not be read", () => {
		const r = gate(repoCopy({ packageJson: "{not json" }));
		expect(r.status).toBe(2);
		expect(r.stderr).toMatch(/S28-GATE REFUSED: could not read/);
	});
});
