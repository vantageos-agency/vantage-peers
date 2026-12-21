import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Biome lint gate for mcp-server/.
 *
 * GitHub Actions are disabled on this repository, so no workflow gates lint.
 * This test IS the gate, beside biome-format-gate.test.ts: it runs inside the
 * full-suite command (`npx vitest run` at the repo root, and `vitest run` in
 * mcp-server/).
 *
 * Three properties:
 * 1. ERRORS: `biome lint mcp-server --diagnostic-level=error` exits 0. Any lint
 *    error turns it red, with Biome's own output naming the file and rule.
 * 2. WARNINGS NEVER RISE: the warning count reported by `biome lint mcp-server`
 *    is at most the ceiling recorded in mcp-server/biome-lint-baseline.json.
 *    The ceiling is a measurement, taken with the same command; when the count
 *    falls, the ceiling is lowered in the same change (the message says by how
 *    much), so the counter can only go down.
 *
 * 3. SUPPRESSIONS: no unused biome-ignore comment (suppressions/unused is 0).
 * 4. THE LINT EXCLUSION COVERS GENERATOR OUTPUT ONLY: the paths biome.json
 *    takes out of the linter are exactly the generated files (the
 *    generate:api output and convex codegen output), each proven generated on
 *    disk.
 * 5. BIOME LINTS EXACTLY THE TREE MINUS GENERATOR OUTPUT, read from Biome's
 *    own "Files processed" list (--verbose), whatever route a configuration
 *    takes to drop a file: an override in any language section, a nested
 *    biome.json, an extends, a narrowed includes, or .gitignore. The expected
 *    set is derived from git (tracked and untracked-not-ignored files under
 *    mcp-server/ with an extension Biome lints) minus the generated paths of
 *    point 4. A file missing from Biome's list is an exclusion; a file Biome
 *    lints that the expected set lacks is named too, so the extension list
 *    below cannot go stale in silence.
 *
 * Fail-closed: a Biome binary that cannot be found or spawned, a run that
 * prints no "Checked N file(s)" summary (it did not lint anything), or a
 * baseline file that does not parse, is red. A gate that cannot read is never
 * green. No "Found N warnings" line after a summary means zero warnings: Biome
 * prints the line only when there is at least one.
 *
 * Paths are derived from this file's location, never from the cwd.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const biomeBin = join(
	repoRoot,
	"node_modules",
	".bin",
	process.platform === "win32" ? "biome.cmd" : "biome",
);
const baselinePath = join(repoRoot, "mcp-server", "biome-lint-baseline.json");

function runBiome(args: string[]) {
	expect(
		existsSync(biomeBin),
		`Biome binary not found at ${biomeBin}; the lint gate cannot run. Install root dependencies (bun install --frozen-lockfile at the repo root).`,
	).toBe(true);
	const result = spawnSync(biomeBin, args, {
		cwd: repoRoot,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.error) {
		throw new Error(
			`Biome could not be spawned (${biomeBin}): ${result.error.message}`,
		);
	}
	const out = `${result.stdout}\n${result.stderr}`;
	expect(
		/Checked \d+ files?/.test(out),
		`biome ${args.join(" ")} printed no "Checked N files" summary: it linted nothing, so this gate cannot read.\n${out}`,
	).toBe(true);
	return { status: result.status, out };
}

describe("biome lint gate (mcp-server)", () => {
	it("mcp-server/ has no Biome lint error", () => {
		const { status, out } = runBiome([
			"lint",
			"mcp-server",
			"--diagnostic-level=error",
		]);
		expect(
			status,
			`biome lint --diagnostic-level=error exited ${status}. Run \`./node_modules/.bin/biome lint mcp-server --diagnostic-level=error\` at the repo root.\n${out}`,
		).toBe(0);
	}, 60_000);

	it("the Biome warning count never rises above the recorded ceiling", () => {
		const raw = readFileSync(baselinePath, "utf8");
		const baseline = JSON.parse(raw) as { warnings?: unknown };
		expect(
			Number.isInteger(baseline.warnings),
			`${baselinePath} must hold an integer "warnings" ceiling; read: ${raw}`,
		).toBe(true);
		const ceiling = baseline.warnings as number;

		const { out } = runBiome(["lint", "mcp-server", "--max-diagnostics=0"]);
		const m = /Found (\d+) warnings?\./.exec(out);
		const warnings = m ? Number(m[1]) : 0;

		expect(
			warnings,
			`biome lint mcp-server reports ${warnings} warnings, above the ceiling ${ceiling} in mcp-server/biome-lint-baseline.json. A change may not add lint warnings.`,
		).toBeLessThanOrEqual(ceiling);
		expect(
			warnings,
			`biome lint mcp-server reports ${warnings} warnings, below the ceiling ${ceiling}: lower "warnings" in mcp-server/biome-lint-baseline.json to ${warnings} in this change, so the counter cannot rise back.`,
		).toBe(ceiling);
	}, 60_000);

	it("mcp-server/ has no unused biome-ignore suppression (suppressions/unused is 0)", () => {
		expect(
			existsSync(biomeBin),
			`Biome binary not found at ${biomeBin}; the lint gate cannot run. Install root dependencies (bun install --frozen-lockfile at the repo root).`,
		).toBe(true);
		const args = [
			"lint",
			"mcp-server",
			"--max-diagnostics=none",
			"--reporter=json",
		];
		const result = spawnSync(biomeBin, args, {
			cwd: repoRoot,
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		});
		if (result.error) {
			throw new Error(
				`Biome could not be spawned (${biomeBin}): ${result.error.message}`,
			);
		}
		let report: {
			summary?: unknown;
			diagnostics?: unknown;
		};
		try {
			report = JSON.parse(result.stdout);
		} catch (e) {
			throw new Error(
				`biome ${args.join(" ")} printed output that is not JSON, so this gate cannot read: ${(e as Error).message}\n${result.stdout.slice(0, 500)}\n${result.stderr.slice(0, 500)}`,
			);
		}
		expect(
			report.summary !== undefined && Array.isArray(report.diagnostics),
			`biome ${args.join(" ")} printed JSON without "summary" and a "diagnostics" array: it reported nothing, so this gate cannot read.`,
		).toBe(true);
		const orphans = (
			report.diagnostics as {
				category?: string;
				location?: { path?: string; start?: { line?: number } };
			}[]
		)
			.filter((d) => d.category === "suppressions/unused")
			.map((d) => `${d.location?.path}:${d.location?.start?.line}`);

		expect(
			orphans,
			`biome lint mcp-server reports ${orphans.length} unused suppression(s) (suppressions/unused). Delete each orphaned biome-ignore line, or point it at the rule it should suppress:\n${orphans.join("\n")}`,
		).toEqual([]);
	}, 60_000);

	it("the lint exclusion covers generator output only [origin: task k17d0d65ac0z7scean0mxxrhdh8k2gy5]", () => {
		// The generate:api output file is derived from mcp-server/package.json,
		// never typed twice. The script runs from the repo root (`cd ..`), so
		// its --output-file is a repo-root-relative path, the form Biome uses.
		const pkgPath = join(repoRoot, "mcp-server", "package.json");
		const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
			scripts?: Record<string, string>;
		};
		const generateApi = pkg.scripts?.["generate:api"];
		const outMatch = generateApi
			? /--output-file\s+(\S+)/.exec(generateApi)
			: null;
		expect(
			outMatch,
			`${pkgPath} scripts["generate:api"] names no --output-file; the generated API file cannot be derived. Read: ${generateApi}`,
		).not.toBeNull();
		const generatedApiFile = (outMatch as RegExpExecArray)[1];
		// Convex codegen output directory, mcp-server's convex/ functions root.
		const convexGeneratedDir = "mcp-server/convex/_generated";
		const convexGeneratedGlob = `${convexGeneratedDir}/**`;
		// Root Convex codegen output. It is tracked and proved fresh by
		// scripts/__tests__/convex-generated-drift.test.mjs, so it no longer sits in
		// .gitignore; the override is now the only thing keeping it out of the linter.
		const rootConvexGeneratedGlob = "convex/_generated/**";
		const allowed = [
			generatedApiFile,
			convexGeneratedGlob,
			rootConvexGeneratedGlob,
		].sort();

		const biomeJsonPath = join(repoRoot, "biome.json");
		const rawConfig = readFileSync(biomeJsonPath, "utf8");
		let config: {
			files?: { includes?: unknown };
			linter?: { includes?: unknown };
			overrides?: unknown;
		};
		try {
			config = JSON.parse(rawConfig);
		} catch (e) {
			throw new Error(
				`${biomeJsonPath} does not parse as JSON, so the lint exclusion cannot be read: ${(e as Error).message}`,
			);
		}

		// Every other route by which biome.json can take a path out of the
		// linter is refused here, so an exclusion cannot move to a form this
		// test does not read: a negated files.includes / linter.includes entry,
		// or an override that touches the linter in any way other than
		// { enabled: false }.
		const negated = [
			...(Array.isArray(config.files?.includes)
				? (config.files.includes as unknown[]).map((p) => ["files.includes", p])
				: []),
			...(Array.isArray(config.linter?.includes)
				? (config.linter.includes as unknown[]).map((p) => [
						"linter.includes",
						p,
					])
				: []),
		]
			.filter(([, p]) => typeof p !== "string" || p.startsWith("!"))
			.map(([where, p]) => `${where}: ${JSON.stringify(p)}`);
		expect(
			negated,
			`biome.json excludes paths outside overrides; the only sanctioned lint exclusion is an override with linter.enabled false:\n${negated.join("\n")}`,
		).toEqual([]);

		if (config.overrides !== undefined && !Array.isArray(config.overrides)) {
			throw new Error(
				`biome.json "overrides" is not an array, so the lint exclusion cannot be read: ${JSON.stringify(config.overrides)}`,
			);
		}
		const overrides = (config.overrides ?? []) as {
			includes?: unknown;
			linter?: unknown;
		}[];
		const excluded: string[] = [];
		overrides.forEach((o, i) => {
			if (o.linter === undefined) return;
			const linter = o.linter as Record<string, unknown>;
			const keys = Object.keys(linter ?? {});
			if (!(keys.length === 1 && linter.enabled === false)) {
				throw new Error(
					`biome.json overrides[${i}] changes the linter in a form this gate does not read (only { "enabled": false } is sanctioned): ${JSON.stringify(o.linter)}`,
				);
			}
			if (
				!Array.isArray(o.includes) ||
				o.includes.length === 0 ||
				!o.includes.every((p) => typeof p === "string")
			) {
				throw new Error(
					`biome.json overrides[${i}] disables the linter with no readable "includes" string array: ${JSON.stringify(o.includes)}`,
				);
			}
			excluded.push(...(o.includes as string[]));
		});

		const unknown = excluded.filter((p) => !allowed.includes(p));
		expect(
			unknown,
			`biome.json disables the linter on path(s) that are not generator output. Only ${allowed.join(", ")} may be excluded:\n${unknown.join("\n")}`,
		).toEqual([]);
		expect(
			[...excluded].sort(),
			`biome.json must disable the linter on exactly the generator output ${allowed.join(", ")}; read: ${JSON.stringify(excluded)}`,
		).toEqual(allowed);

		// Each excluded path matches real files, and each file is generated.
		expect(
			existsSync(join(repoRoot, generatedApiFile)),
			`excluded path ${generatedApiFile} matches no file on disk`,
		).toBe(true);
		const absGeneratedDir = join(repoRoot, convexGeneratedDir);
		const generatedFiles = existsSync(absGeneratedDir)
			? readdirSync(absGeneratedDir, { recursive: true, encoding: "utf8" })
					.map((rel) => join(absGeneratedDir, rel))
					.filter((f) => statSync(f).isFile())
			: [];
		expect(
			generatedFiles.length,
			`excluded path ${convexGeneratedGlob} matches no file on disk`,
		).toBeGreaterThan(0);
		const handWritten = generatedFiles.filter(
			(f) =>
				!readFileSync(f, "utf8")
					.split("\n")
					.slice(0, 10)
					.some((l) => l.includes("AUTOMATICALLY GENERATED")),
		);
		expect(
			handWritten,
			`file(s) under ${convexGeneratedDir} lack the "AUTOMATICALLY GENERATED" header in their first 10 lines, so the lint exclusion would cover hand-written code:\n${handWritten.join("\n")}`,
		).toEqual([]);
	});
	it("Biome lints exactly the tree minus generator output, whatever the configuration route [origin: minos REVISE #1888 comment 7545426083, probes P1 P3 P4]", () => {
		// Generator output, derived as in point 4.
		const pkg = JSON.parse(
			readFileSync(join(repoRoot, "mcp-server", "package.json"), "utf8"),
		) as { scripts?: Record<string, string> };
		const outMatch = /--output-file\s+(\S+)/.exec(
			pkg.scripts?.["generate:api"] ?? "",
		);
		expect(
			outMatch,
			"mcp-server/package.json generate:api names no --output-file",
		).not.toBeNull();
		const generatedApiFile = (outMatch as RegExpExecArray)[1];
		const generated = (f: string) =>
			f === generatedApiFile || f.startsWith("mcp-server/convex/_generated/");

		// The extensions Biome 2 lints (JavaScript/TypeScript, JSON, CSS,
		// GraphQL). A file Biome processes outside this list fails below, named.
		const LINTED = /\.(?:[cm]?[jt]sx?|jsonc?|css|graphql|gql)$/;
		const git = spawnSync(
			"git",
			["ls-files", "--cached", "--others", "--exclude-standard", "mcp-server"],
			{ cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
		);
		expect(
			git.status,
			`git ls-files failed, so the expected lint set cannot be derived: ${git.stderr}`,
		).toBe(0);
		const tree = git.stdout.split("\n").filter((f) => f.length > 0);
		expect(tree.length, "git lists no file under mcp-server/").toBeGreaterThan(
			0,
		);
		const expected = new Set(
			tree.filter(
				(f) => LINTED.test(f) && !generated(f) && existsSync(join(repoRoot, f)),
			),
		);

		const { out } = runBiome([
			"lint",
			"mcp-server",
			"--max-diagnostics=0",
			"--verbose",
		]);
		const block = /Files processed:\n((?:\s*- .+\n?)+)/.exec(out);
		expect(
			block,
			`biome lint --verbose printed no "Files processed" list, so this gate cannot read which files were linted.\n${out.slice(0, 1500)}`,
		).not.toBeNull();
		const processed = new Set(
			(block as RegExpExecArray)[1]
				.split("\n")
				.map((l) => l.replace(/^\s*- /, "").trim())
				.filter((l) => l.length > 0),
		);
		const summary = /Checked (\d+) files?/.exec(out);
		expect(
			Number(summary?.[1]),
			`Biome's "Files processed" list (${processed.size}) and its "Checked N files" summary disagree, so the list was not read whole`,
		).toBe(processed.size);

		const dropped = [...expected].filter((f) => !processed.has(f)).sort();
		const unexpected = [...processed].filter((f) => !expected.has(f)).sort();
		expect(
			dropped,
			`Biome did not lint ${dropped.length} hand-written file(s) under mcp-server/: a configuration route (an override, a nested biome.json, extends, includes, .gitignore) takes them out of the linter. Only generator output may be excluded:\n${dropped.join("\n")}`,
		).toEqual([]);
		expect(
			unexpected,
			`Biome linted ${unexpected.length} file(s) this gate did not expect (generator output, or an extension missing from LINTED):\n${unexpected.join("\n")}`,
		).toEqual([]);
	}, 60_000);
});
