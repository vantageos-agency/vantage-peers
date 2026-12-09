import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { globToRegExp, publishedSurface } from "../check-npm-surface-shape.mjs";

/**
 * Gate + both poles for scripts/check-npm-surface-shape.mjs: the npm-published surface of
 * mcp-server carries no internal bookkeeping detectable by shape (a 32-char id run, a
 * sprint "Day N", an operator path).
 *
 * GitHub Actions are disabled on this repository; `npx vitest run` at the repo root
 * collects this file, so this test IS the gate. Paths derive from this file's location.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = join(repoRoot, "scripts", "check-npm-surface-shape.mjs");

// Built by concatenation so this test file does not itself read as a leak to a grep.
const FAKE_ID = `k17${"q".repeat(29)}`;
const DAY = `Day ${12}`;
const ROOT_PATH = `/${"root"}/coding/x`;

const dirs = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fixture({ source, testSource, allowlist }) {
	const dir = mkdtempSync(join(tmpdir(), "npm-shape-"));
	dirs.push(dir);
	const pkg = join(dir, "pkg");
	mkdirSync(join(pkg, "src"), { recursive: true });
	writeFileSync(
		join(pkg, "package.json"),
		JSON.stringify({ name: "fx", files: ["dist/", "README.md"] }),
	);
	writeFileSync(
		join(pkg, "tsconfig.json"),
		JSON.stringify({
			compilerOptions: { outDir: "./dist" },
			include: ["src/**/*.ts"],
			exclude: ["node_modules", "dist", "**/*.test.ts"],
		}),
	);
	writeFileSync(join(pkg, "README.md"), "# fixture\n");
	writeFileSync(join(pkg, "src", "a.ts"), source);
	if (testSource) writeFileSync(join(pkg, "src", "a.test.ts"), testSource);
	const allow = join(dir, "allow.json");
	writeFileSync(allow, JSON.stringify({ entries: allowlist ?? [] }));
	return { pkg, allow };
}

function run(args) {
	const r = spawnSync(process.execPath, [script, ...args], {
		cwd: repoRoot,
		encoding: "utf8",
	});
	if (r.error)
		throw new Error(
			`check-npm-surface-shape could not be spawned: ${r.error.message}`,
		);
	return r;
}

describe("check-npm-surface-shape", () => {
	it("REFUSES a published source carrying an id run, a Day N and an operator path (exit 1)", () => {
		const { pkg, allow } = fixture({
			source: `// fixed by task ${FAKE_ID}\n// ${DAY} rewrite\nexport const w = "${ROOT_PATH}";\n`,
			testSource: `// ${FAKE_ID} in a test file is not published\n`,
		});
		const r = run(["--package", pkg, "--allowlist", allow]);
		expect(r.status, r.stdout + r.stderr).toBe(1);
		expect(r.stdout).toContain(`[id-run] ${FAKE_ID}`);
		expect(r.stdout).toContain(`[day-n] ${DAY}`);
		expect(r.stdout).toContain("[root-path]");
		// The excluded test file is not part of the tarball and is not reported.
		expect(r.stdout).not.toContain("a.test.ts");
	});

	it("passes the same fixture once the match is allowlisted with a reason (exit 0)", () => {
		const { pkg, allow } = fixture({
			source: `// EXAMPLE: get_task taskId='${FAKE_ID}'\n`,
			allowlist: [
				{
					match: FAKE_ID,
					file: "src/a.ts",
					context: "EXAMPLE:",
					reason: "fictitious example id",
				},
			],
		});
		const r = run(["--package", pkg, "--allowlist", allow]);
		expect(r.status, r.stdout + r.stderr).toBe(0);
	});

	it("fails on an allowlist entry with no reason, and on a stale entry", () => {
		const noReason = fixture({
			source: `// ${FAKE_ID}\n`,
			allowlist: [{ match: FAKE_ID }],
		});
		const r1 = run(["--package", noReason.pkg, "--allowlist", noReason.allow]);
		expect(r1.status).toBe(1);
		expect(r1.stdout).toContain("reason");

		const stale = fixture({
			source: "export const clean = 1;\n",
			allowlist: [{ match: FAKE_ID, reason: "no longer present anywhere" }],
		});
		const r2 = run(["--package", stale.pkg, "--allowlist", stale.allow]);
		expect(r2.status).toBe(1);
		expect(r2.stdout).toContain("matches nothing");
	});

	it("cannot judge a package with no files array (exit 2, never a pass)", () => {
		const { pkg, allow } = fixture({ source: "export const a = 1;\n" });
		writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "fx" }));
		const r = run(["--package", pkg, "--allowlist", allow]);
		expect(r.status).toBe(2);
		expect(r.stdout).toContain("CANNOT JUDGE");
	});

	it("derives mcp-server's surface from package.json files + tsconfig (sources, not tests)", () => {
		const files = publishedSurface(join(repoRoot, "mcp-server"));
		expect(files).toContain("src/tools.ts");
		expect(files).toContain("server-http.ts");
		expect(files).toContain("README.md");
		expect(
			files.some((f) => f.includes("__tests__") || f.endsWith(".test.ts")),
		).toBe(false);
		expect(files.some((f) => f.startsWith("test/"))).toBe(false);
	});

	it("matches tsconfig globs the way tsc does", () => {
		expect(globToRegExp("src/**/*.ts").test("src/a/b.ts")).toBe(true);
		expect(globToRegExp("src/**/*.ts").test("src/b.ts")).toBe(true);
		expect(globToRegExp("**/__tests__/**").test("src/__tests__/x.ts")).toBe(
			true,
		);
		expect(globToRegExp("server.ts").test("src/server.ts")).toBe(false);
	});

	it("the published surface of mcp-server is clean (exit 0)", () => {
		const r = run([]);
		expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
		expect(r.stdout).toMatch(/^PASS: 0 shape findings/m);
	});
});
