/**
 * mcp-server/test/stale-dist-never-decides.test.ts
 *
 * Task k173ztwxrykmht9scdyyrapdph8ftj8n — a stale mcp-server/dist must never
 * decide a test result.
 *
 * tool-exposure.test.ts executes the BUILT bundle (dist/server.js) in a child
 * process. `npm --prefix mcp-server test` rebuilds first (pretest), but the
 * root `npx vitest run` does not, so the result of that test must not depend on
 * whatever dist happens to be lying in the tree.
 *
 * Each case below works in a TEMPORARY COPY of the package (the real
 * mcp-server/dist and sources are never touched): it builds a dist from the
 * copied sources, changes the SOURCE afterwards, then runs the real
 * tool-exposure.test.ts of the copy as a nested vitest and asserts the result
 * follows the source.
 *
 *   FRESH  pole: a dist built from the current sources passes.
 *   STALE  pole: source renames a registered tool after the build; the dist
 *                still registers the old name; the nested run must PASS
 *                (dist rebuilt), not fail on the old bundle.
 *   COMPILER pole: the typescript package resolved by the copy reports another
 *                version than the one that built dist; same sources, but the
 *                emitted dist is no longer known to match, so it is rebuilt.
 *   BROKEN pole: source no longer compiles after the build; the nested run must
 *                FAIL on the build error, never pass on the old dist.
 */

import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const PKG_ROOT = fileURLToPath(new URL("..", import.meta.url));
const REPO_ROOT = join(PKG_ROOT, "..");
const CORE_TEST = "advertises only tool-exposure.json's core names";
const RENAMED = "pause_task_stale_dist_probe";

const tempRoots: string[] = [];
afterAll(() => {
	for (const p of tempRoots.splice(0)) {
		rmSync(p, { recursive: true, force: true });
	}
});

function cleanEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (k.startsWith("VITEST") || k === "VP_TEST_MODE") continue;
		env[k] = v;
	}
	return env;
}

/** A copy of the package with a freshly BUILT dist from its own sources. */
function makeBuiltCopy(): string {
	const root = mkdtempSync(join(tmpdir(), "vp-stale-dist-"));
	tempRoots.push(root);
	const pkg = join(root, "mcp-server");
	cpSync(PKG_ROOT, pkg, {
		recursive: true,
		filter: (src) => !/[\\/](node_modules|dist|coverage)([\\/]|$)/.test(src),
	});
	// tool-exposure.test.ts scans <repo>/convex; share it read-only.
	symlinkSync(join(REPO_ROOT, "convex"), join(root, "convex"));
	// Workspace install: deps are hoisted to <repo>/node_modules, the package's
	// own node_modules holds only what could not be hoisted.
	symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
	if (existsSync(join(PKG_ROOT, "node_modules"))) {
		symlinkSync(join(PKG_ROOT, "node_modules"), join(pkg, "node_modules"));
	}
	const build = spawnSync(
		"sh",
		[
			"-c",
			"npx tsc --project tsconfig.json && node scripts/dist-stamp.mjs write",
		],
		{ cwd: pkg, encoding: "utf-8", env: cleanEnv() },
	);
	expect(build.status, `${build.stdout}\n${build.stderr}`).toBe(0);
	expect(existsSync(join(pkg, "dist", "server.js"))).toBe(true);
	return pkg;
}

function runNestedToolExposure(pkg: string) {
	return spawnSync(
		"npx",
		["vitest", "run", "test/tool-exposure.test.ts", "-t", CORE_TEST],
		{ cwd: pkg, encoding: "utf-8", env: cleanEnv() },
	);
}

function replaceOnce(file: string, from: string, to: string) {
	const text = readFileSync(file, "utf-8");
	expect(text.split(from).length - 1, `${from} in ${file}`).toBe(1);
	writeFileSync(file, text.replace(from, to));
}

describe("a stale mcp-server/dist never decides tool-exposure.test.ts", () => {
	it("FRESH pole: a dist built from the current sources passes", () => {
		const pkg = makeBuiltCopy();
		const run = runNestedToolExposure(pkg);
		expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
	}, 300_000);

	it("STALE pole: a tool renamed in the source AFTER the build is judged by the source, not by the old dist", () => {
		const pkg = makeBuiltCopy();
		replaceOnce(
			join(pkg, "src", "tools.ts"),
			'\n\t\t"pause_task",\n',
			`\n\t\t"${RENAMED}",\n`,
		);
		replaceOnce(
			join(pkg, "tool-exposure.json"),
			'"pause_task"',
			`"${RENAMED}"`,
		);
		const run = runNestedToolExposure(pkg);
		expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
		expect(
			readFileSync(join(pkg, "dist", "src", "tools.js"), "utf-8"),
		).toContain(RENAMED);
	}, 300_000);

	it("BROKEN pole: a source that no longer compiles fails the run, it never falls back to the old dist", () => {
		const pkg = makeBuiltCopy();
		writeFileSync(
			join(pkg, "src", "zz-stale-dist-probe.ts"),
			"export const broken: number = 'not a number';\n",
		);
		const run = runNestedToolExposure(pkg);
		expect(run.status, `${run.stdout}\n${run.stderr}`).not.toBe(0);
		expect(`${run.stdout}${run.stderr}`).toMatch(/zz-stale-dist-probe/);
	}, 300_000);
});

/**
 * Replace the copy's node_modules by a mirror of the real one in which only
 * typescript/package.json reports another version. Every other entry is a
 * symlink to the real one, so the compiler itself is unchanged.
 */
function pretendTypescriptVersion(pkg: string, version: string) {
	const root = join(pkg, "..");
	const realModules = join(REPO_ROOT, "node_modules");
	rmSync(join(root, "node_modules"), { force: true });
	mkdirSync(join(root, "node_modules"));
	for (const name of readdirSync(realModules)) {
		if (name === "typescript") continue;
		symlinkSync(join(realModules, name), join(root, "node_modules", name));
	}
	const fake = join(root, "node_modules", "typescript");
	mkdirSync(fake);
	const realTs = join(realModules, "typescript");
	for (const name of readdirSync(realTs)) {
		if (name === "package.json") continue;
		symlinkSync(join(realTs, name), join(fake, name));
	}
	const manifest = JSON.parse(
		readFileSync(join(realTs, "package.json"), "utf-8"),
	);
	manifest.version = version;
	writeFileSync(join(fake, "package.json"), JSON.stringify(manifest));
}

describe("the compiler version is part of what a dist was built from", () => {
	it("COMPILER pole: a stamp written under another TypeScript version triggers a rebuild", () => {
		const pkg = makeBuiltCopy();
		const stampFile = join(pkg, "dist", ".build-stamp.json");
		const before = readFileSync(stampFile, "utf-8");
		pretendTypescriptVersion(pkg, "0.0.0-stale-dist-probe");
		const run = runNestedToolExposure(pkg);
		expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
		expect(
			readFileSync(stampFile, "utf-8"),
			"dist was reused although the compiler version changed",
		).not.toBe(before);
	}, 300_000);
});

describe("the whole dist is covered by the stamp, not only its entry", () => {
	it("EDITED-MODULE pole: a non-entry module of dist edited after stamping triggers a rebuild, and the result follows the source", () => {
		const pkg = makeBuiltCopy();
		const stampFile = join(pkg, "dist", ".build-stamp.json");
		const module = join(pkg, "dist", "src", "tools.js");
		const original = readFileSync(module, "utf-8");
		expect(original).toContain('"pause_task"');
		const edited = original.replaceAll(
			'"pause_task"',
			'"pause_task_edited_in_dist"',
		);
		expect(edited).not.toBe(original);
		writeFileSync(module, edited);
		// Age the stamp so that a rewrite is observable.
		const past = new Date(Date.now() - 3_600_000);
		utimesSync(stampFile, past, past);
		const run = runNestedToolExposure(pkg);
		expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
		expect(
			statSync(stampFile).mtimeMs,
			"stamp was not rewritten: the edited dist was reused",
		).toBeGreaterThan(past.getTime() + 1000);
		const after = readFileSync(module, "utf-8");
		expect(after).toBe(original);
	}, 300_000);
});
