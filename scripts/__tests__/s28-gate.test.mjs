/**
 * S-28 is a blocking check, threshold 0 (scripts/s28-gate.mjs). The real tree must be
 * green; each pole below runs the real script, with the pinned mcp-doctor, on a fixture
 * MCP tree and backend materialised in a temp dir (nothing borrowed from the runner).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = join(REPO, "scripts", "s28-gate.mjs");

const dirs = [];
afterEach(() => {
	while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

const BACKEND = {
	"schema.ts": "export default {};\n",
	"widgets.ts": [
		'import { query } from "./_generated/server";',
		'import { v } from "convex/values";',
		"export const list = query({",
		"\targs: { verifiedOrg: v.optional(verifiedOrgValidator) },",
		"\thandler: async (ctx, args) => {",
		"\t\tconst scope = await withOrgScope(ctx);",
		"\t\treturn [];",
		"\t},",
		"});",
		"export const opaque = query({",
		"\targs: {},",
		"\thandler: async (ctx) => helperTheScanCannotRead(ctx),",
		"});",
		"",
	].join("\n"),
};

function tree(toolSource, doorCall) {
	const root = mkdtempSync(join(tmpdir(), "s28-gate-"));
	dirs.push(root);
	mkdirSync(join(root, "convex"));
	for (const [n, t] of Object.entries(BACKEND))
		writeFileSync(join(root, "convex", n), t);
	mkdirSync(join(root, "mcp", "src"), { recursive: true });
	writeFileSync(join(root, "mcp", "src", "tools.ts"), toolSource);
	if (doorCall !== undefined)
		writeFileSync(join(root, "mcp", "src", "doorCall.ts"), doorCall);
	return root;
}

const header = [
	'import type { ConvexHttpClient } from "convex/browser";',
	"declare const convex: ConvexHttpClient;",
	"declare const claimed: { verifiedOrg?: { orgSlug: string } };",
	"",
].join("\n");

function gate(root) {
	return spawnSync(
		process.execPath,
		[SCRIPT, "--mcp", join(root, "mcp"), "--backend", join(root, "convex")],
		{ encoding: "utf8" },
	);
}

describe("s28-gate", () => {
	it("MUST_PASS: the real tree (mcp-server + convex) is green", () => {
		const r = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
		expect(r.status, r.stdout + r.stderr).toBe(0);
		// Every non-conforming site left is a declared CLAIM_WITHHELD one, exempted at
		// the site: the count of non-conforming sites equals the claim-withheld count.
		expect(r.stdout).toMatch(
			/S28-GATE GREEN: .* non-conforming=(\d+) .*\(of which claim-withheld=\1\)/,
		);
	}, 120_000); // the whole-tree scan takes ~12 s

	it("MUST_PASS: a call that forwards the claim", () => {
		const r = gate(
			tree(
				`${header}export async function t() {\n\treturn convex.query("widgets:list" as any, { verifiedOrg: claimed.verifiedOrg });\n}\n`,
			),
		);
		expect(r.status, r.stdout + r.stderr).toBe(0);
	});

	it("MUST_BLOCK: a claimless call to a door that takes the claim is red, naming the site", () => {
		const r = gate(
			tree(
				`${header}export async function t() {\n\treturn convex.query("widgets:list" as any, {});\n}\n`,
			),
		);
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(/NON-CONFORMING src\/tools\.ts:5 widgets:list/);
	});

	it("MUST_BLOCK: a written exemption never covers a non-conforming site", () => {
		const r = gate(
			tree(
				`${header}export async function t() {\n\t// s28-exempt: this reason is long enough to count as written\n\treturn convex.query("widgets:list" as any, {});\n}\n`,
			),
		);
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(/NON-CONFORMING src\/tools\.ts:6/);
	});

	const WITHHELD_TABLE =
		'export const CLAIM_WITHHELD: Readonly<Record<string, string>> = {\n\t"widgets:list": "withheld on purpose for a reason stated here",\n};\n';
	const withheldCall = `${header}export async function t() {\n\t// s28-exempt: claim withheld on purpose, declared in CLAIM_WITHHELD\n\treturn convex.query("widgets:list" as any, {});\n}\n`;

	it("MUST_PASS: a non-conforming site whose door is declared CLAIM_WITHHELD and is exempted in writing", () => {
		const r = gate(tree(withheldCall, WITHHELD_TABLE));
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toMatch(/claim-withheld=1/);
	});

	it("MUST_BLOCK: the same site whose door is NOT declared CLAIM_WITHHELD", () => {
		const r = gate(
			tree(withheldCall, WITHHELD_TABLE.replace("widgets:list", "widgets:other")),
		);
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(/NON-CONFORMING src\/tools\.ts:6 widgets:list/);
	});

	it("MUST_BLOCK: a CLAIM_WITHHELD door with no written exemption at the site", () => {
		const r = gate(
			tree(
				`${header}export async function t() {\n\treturn convex.query("widgets:list" as any, {});\n}\n`,
				WITHHELD_TABLE,
			),
		);
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(/NON-CONFORMING src\/tools\.ts:5 widgets:list/);
	});

	it("MUST_BLOCK: a too-short marker on a CLAIM_WITHHELD site is reported once, not also stale", () => {
		const src = `${header}export async function t() {\n\t// s28-exempt: nope\n\treturn convex.query("widgets:list" as any, {});\n}\n`;
		const r = gate(tree(src, WITHHELD_TABLE));
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(/NON-CONFORMING/);
		expect(r.stderr).not.toMatch(/STALE EXEMPTION/);
	});

	it("MUST_BLOCK: a could-not-judge site with no written exemption", () => {
		const r = gate(
			tree(
				`${header}export async function t() {\n\treturn convex.query("widgets:opaque" as any, {});\n}\n`,
			),
		);
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(/COULD-NOT-JUDGE, NO WRITTEN EXEMPTION src\/tools\.ts:5/);
	});

	it("MUST_PASS: a could-not-judge site exempted in writing at the site", () => {
		const r = gate(
			tree(
				`${header}export async function t() {\n\t// s28-exempt: the door resolves its caller in a helper the scan does not read\n\treturn convex.query("widgets:opaque" as any, {});\n}\n`,
			),
		);
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(r.stdout).toMatch(/exempted-in-writing=1/);
	});

	it("MUST_BLOCK: an exemption too short to be a reason", () => {
		const r = gate(
			tree(
				`${header}export async function t() {\n\t// s28-exempt: trust me\n\treturn convex.query("widgets:opaque" as any, {});\n}\n`,
			),
		);
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(/EXEMPTION TOO SHORT/);
		// reported once: a marker that reached its site is consumed, so it is not also stale
		expect(r.stderr).not.toMatch(/STALE EXEMPTION/);
	});

	it("MUST_BLOCK: a stale exemption that exempts no site", () => {
		const r = gate(
			tree(
				`${header}// s28-exempt: nothing below this line is a could-not-judge site\nexport async function t() {\n\treturn convex.query("widgets:list" as any, { verifiedOrg: claimed.verifiedOrg });\n}\n`,
			),
		);
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(/STALE EXEMPTION src\/tools\.ts:4/);
	});
});
