import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Full-suite gate: convex/_generated/ is what codegen emits.
 *
 * GitHub Actions are disabled on this repository, so the retired check-generated workflow's
 * `convex codegen && git diff --exit-code convex/_generated` runs nowhere. This test IS that gate.
 * It was once declared unportable because codegen "needs CONVEX_DEPLOY_KEY". Measured false: an
 * ANONYMOUS LOCAL deployment needs no key, no account and no cloud (task k17806wa6fm9hpqxjfacsmhe8n8ag1bw).
 *
 * The sequence, run in a throwaway copy of convex/ + packages/ + mcp-server/src/ + package.json + tsconfig.json (the working
 * tree is never written, no .env.local lands in it, no cloud deployment is touched):
 *   1. `convex dev --once` with CONVEX_AGENT_MODE=anonymous and no deploy key: exits non-zero
 *      (CLERK_JWT_ISSUER_DOMAIN unset) but provisions the anonymous deployment and writes .env.local.
 *   2. `convex env set CLERK_JWT_ISSUER_DOMAIN <placeholder>` on that deployment.
 *   3. `convex dev --once`: pushes the functions to the local deployment and rewrites
 *      convex/_generated/ in the copy.
 * The copy's convex/_generated/ is then compared, file by file, with the tracked one.
 *
 * Three outcomes, never one (as the lockfile gate beside it):
 *   DRIFT           red; every drifted file under convex/_generated/ is named.
 *   COULD-NOT-JUDGE red with the reason (backend download, network, timeout, step failure). Never a pass.
 *   PASS            the regenerated copy is byte-identical to the tracked one.
 *
 * Regenerate with the same sequence, never by hand: see changelog.d/codegen-freshness-gate.md.
 * Paths derive from this file's location, never from the cwd.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PLACEHOLDER_ISSUER = "https://codegen-probe.invalid";
const STEP_TIMEOUT_MS = 240_000;

/** Every file under dir as {relative "/"-path: contents}. */
function snapshot(dir) {
	const out = {};
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir, {
		withFileTypes: true,
		recursive: true,
	})) {
		if (!entry.isFile()) continue;
		const full = join(entry.parentPath ?? entry.path, entry.name);
		out[relative(dir, full).split(sep).join("/")] = readFileSync(full, "utf8");
	}
	return out;
}

/**
 * Pure. Names every path whose content differs, appears only in the regenerated set, or is
 * missing from it.
 * @returns {{path: string, kind: "changed"|"added"|"removed"}[]}
 */
function diffGenerated(tracked, regenerated) {
	const out = [];
	for (const p of Object.keys(tracked).sort()) {
		if (!(p in regenerated)) out.push({ path: p, kind: "removed" });
		else if (tracked[p] !== regenerated[p])
			out.push({ path: p, kind: "changed" });
	}
	for (const p of Object.keys(regenerated).sort()) {
		if (!(p in tracked)) out.push({ path: p, kind: "added" });
	}
	return out;
}

/**
 * Pure. One finished step -> null when it ran, else a COULD-NOT-JUDGE reason.
 * @param {string} name
 * @param {{status: number|null, signal: string|null, error?: {code?: string, message?: string}}} r
 */
function stepFailure(name, r) {
	if (r.error?.code === "ETIMEDOUT")
		return `${name} timed out after ${STEP_TIMEOUT_MS} ms`;
	if (r.error) return `${name} could not be spawned: ${r.error.message}`;
	if (r.signal && r.status == null) return `${name} was killed by ${r.signal}`;
	return null;
}

describe("convex/_generated drift gate classifier", () => {
	it("names changed, added and removed files; empty when identical", () => {
		const a = { "api.d.ts": "x", "server.js": "y", "ai/g.md": "z" };
		expect(diffGenerated(a, { ...a })).toEqual([]);
		expect(
			diffGenerated(a, { "api.d.ts": "X", "server.js": "y", "new.ts": "n" }),
		).toEqual([
			{ path: "ai/g.md", kind: "removed" },
			{ path: "api.d.ts", kind: "changed" },
			{ path: "new.ts", kind: "added" },
		]);
	});
	it("a timeout, a spawn error and an outside kill are could-not-judge reasons", () => {
		expect(stepFailure("s", { status: 0, signal: null })).toBeNull();
		expect(stepFailure("s", { status: 1, signal: null })).toBeNull();
		expect(
			stepFailure("s", {
				status: null,
				signal: "SIGTERM",
				error: { code: "ETIMEDOUT" },
			}),
		).toContain("timed out");
		expect(
			stepFailure("s", {
				status: null,
				signal: null,
				error: { message: "ENOENT" },
			}),
		).toContain("could not be spawned");
		expect(stepFailure("s", { status: null, signal: "SIGKILL" })).toContain(
			"SIGKILL",
		);
	});
});

describe("convex/_generated drift gate (anonymous local deployment, no deploy key)", () => {
	it("regenerating convex/_generated/ reproduces the tracked copy byte for byte", () => {
		const bin = join(repoRoot, "node_modules", ".bin", "convex");
		for (const f of [
			bin,
			join(repoRoot, "convex"),
			join(repoRoot, "packages"),
			join(repoRoot, "mcp-server", "src"),
			join(repoRoot, "package.json"),
			join(repoRoot, "tsconfig.json"),
		]) {
			expect(
				existsSync(f),
				`COULD-NOT-JUDGE: ${f} not found (run bun install).`,
			).toBe(true);
		}
		const dir = mkdtempSync(join(tmpdir(), "convex-codegen-drift-"));
		try {
			cpSync(join(repoRoot, "convex"), join(dir, "convex"), {
				recursive: true,
			});
			// convex.config.ts imports a component from ../packages/mcp-events.
			cpSync(join(repoRoot, "packages"), join(dir, "packages"), {
				recursive: true,
				filter: (src) => !src.split(sep).includes("node_modules"),
			});
			// convex/mcpEventsSender.ts and the mcp-events sender import mcp-server/src/pinnedRequest.
			cpSync(join(repoRoot, "mcp-server", "src"), join(dir, "mcp-server", "src"), {
				recursive: true,
			});
			for (const f of ["package.json", "tsconfig.json"]) {
				cpSync(join(repoRoot, f), join(dir, f));
			}
			symlinkSync(join(repoRoot, "node_modules"), join(dir, "node_modules"));
			// An anonymous deployment is provisioned only when no cloud identity is present.
			const env = { ...process.env, CONVEX_AGENT_MODE: "anonymous", CI: "1" };
			for (const k of [
				"CONVEX_DEPLOY_KEY",
				"CONVEX_DEPLOYMENT",
				"CONVEX_URL",
				"CONVEX_SITE_URL",
			]) {
				delete env[k];
			}
			const run = (args) =>
				spawnSync(bin, args, {
					cwd: dir,
					env,
					encoding: "utf8",
					maxBuffer: 64 * 1024 * 1024,
					timeout: STEP_TIMEOUT_MS,
				});
			const dev = [
				"dev",
				"--once",
				"--typecheck",
				"disable",
				"--tail-logs",
				"disable",
			];
			const dump = (r) =>
				`\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;
			const couldNot = (why, r) => {
				throw new Error(
					`COULD-NOT-JUDGE: ${why}; the tracked convex/_generated/ was NOT judged.${r ? dump(r) : ""}`,
				);
			};

			const before = snapshot(join(dir, "convex", "_generated"));
			expect(
				Object.keys(before).length,
				"no tracked convex/_generated/ file to compare",
			).toBeGreaterThan(0);

			// Step 1 is EXPECTED to exit non-zero (no issuer yet); what it must do is provision.
			const first = run(dev);
			const f1 = stepFailure("convex dev --once (provision)", first);
			if (f1) couldNot(f1, first);
			if (!existsSync(join(dir, ".env.local"))) {
				couldNot(
					"convex dev --once did not provision an anonymous deployment (no .env.local written; backend download or network failure?)",
					first,
				);
			}
			const set = run([
				"env",
				"set",
				"CLERK_JWT_ISSUER_DOMAIN",
				PLACEHOLDER_ISSUER,
			]);
			const f2 = stepFailure("convex env set", set);
			if (f2) couldNot(f2, set);
			if (set.status !== 0) couldNot(`convex env set exited ${set.status}`, set);
			const second = run(dev);
			const f3 = stepFailure("convex dev --once (push)", second);
			if (f3) couldNot(f3, second);
			if (second.status !== 0)
				couldNot(`convex dev --once exited ${second.status}`, second);

			const after = snapshot(join(dir, "convex", "_generated"));
			const drift = diffGenerated(before, after);
			expect(
				drift,
				`${drift.length} file(s) under convex/_generated/ differ from what codegen emits:\n${drift.map((d) => `  convex/_generated/${d.path} (${d.kind})`).join("\n")}\nRegenerate with the anonymous-deployment sequence in this file's header and commit the result; never hand-edit.`,
			).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 600_000);
});
