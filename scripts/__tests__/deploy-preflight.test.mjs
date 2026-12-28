import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	listConvexEnvNames,
	parseEnvNames,
	resolveLocalCredName,
	resolvePreflight,
} from "../deploy-preflight.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(
	readFileSync(resolve(__dirname, "../../deploy/env-manifest.json"), "utf8"),
);
const PROJECT = "vantage-peers";

describe("resolvePreflight", () => {
	it("Test A — reports the EXACT divergent name as MISSING (convex-prod missing CLERK_JWT_ISSUER_DOMAIN)", () => {
		const presentNames = [
			"CLERK_SERVICE_ACCOUNT_USER_ID",
			"CLERK_SECRET_KEY",
			"BEARER_SECRET_MASTER",
			"AI_GATEWAY_API_KEY",
			// CLERK_JWT_ISSUER_DOMAIN deliberately absent
		];
		const r = resolvePreflight({
			manifest,
			project: PROJECT,
			target: "convex-prod",
			presentNames,
		});
		expect(r.ok).toBe(false);
		expect(r.missing).toContain("CLERK_JWT_ISSUER_DOMAIN");
	});

	it("Test B — a present var is NOT reported missing (all required exact names present)", () => {
		const presentNames = [
			"CLERK_JWT_ISSUER_DOMAIN",
			"CLERK_SERVICE_ACCOUNT_USER_ID",
			"CLERK_SECRET_KEY",
			"BEARER_SECRET_MASTER",
			"AI_GATEWAY_API_KEY",
			"UNRELATED_EXTRA_VAR",
		];
		const r = resolvePreflight({
			manifest,
			project: PROJECT,
			target: "convex-prod",
			presentNames,
		});
		expect(r.ok).toBe(true);
		expect(r.missing).toEqual([]);
		expect(r.required.every((x) => x.status === "PRESENT")).toBe(true);
	});

	it("Test C — divergence absorbed: convex-prod-deploy-key maps to the BARE name, not a guessed suffix", () => {
		const name = resolveLocalCredName(
			manifest,
			PROJECT,
			"convex-prod-deploy-key",
		);
		expect(name).toBe("CONVEX_DEPLOY_KEY");
		expect(name).not.toBe("CONVEX_DEPLOY_KEY_VANTAGE_PEERS");
		// sibling dev key keeps its suffixed name
		expect(
			resolveLocalCredName(manifest, PROJECT, "convex-dev-deploy-key"),
		).toBe("CONVEX_DEPLOY_KEY_DEV_VP");
	});
});

describe("listConvexEnvNames", () => {
	const required = manifest[PROJECT].convex.prod.required;
	const preflight = (names) =>
		resolvePreflight({
			manifest,
			project: PROJECT,
			target: "convex-prod",
			presentNames: names,
		});
	const list = (stdout) =>
		listConvexEnvNames({ deployKey: "test-key", exec: () => stdout });

	it("asks for names only and reads a names-only listing", () => {
		const calls = [];
		const r = listConvexEnvNames({
			deployKey: "test-key",
			exec: (cmd, args) => {
				calls.push([cmd, ...args]);
				return `${required.join("\n")}\n`;
			},
		});
		expect(calls).toEqual([["npx", "convex", "env", "list", "--names-only"]]);
		expect(r.available).toBe(true);
		expect([...r.names]).toEqual(required);
		expect(preflight(r.names).ok).toBe(true);
	});

	it("refuses a NAME=value listing: no name is taken from it", () => {
		const r = list(required.map((n) => `${n}=x`).join("\n"));
		expect(r.available).toBe(false);
		expect(r.names.size).toBe(0);
		expect(preflight(r.names).ok).toBe(false);
	});

	it("never takes a continuation line of a multi-line value for a name", () => {
		const out = `OTHER='first\n${required[0]}\nlast'\n`;
		expect(parseEnvNames(out)).toBeNull();
		const r = list(out);
		expect(r.available).toBe(false);
		expect(r.names.has(required[0])).toBe(false);
		expect(r.reason).not.toContain("first");
	});

	it("reads an empty listing as no variables, and blocks", () => {
		const r = list("");
		expect(r.available).toBe(true);
		expect(r.names.size).toBe(0);
		expect(preflight(r.names).missing).toEqual(required);
	});

	it("blocks when the listing cannot be read", () => {
		const r = listConvexEnvNames({
			deployKey: "test-key",
			exec: () => {
				throw new Error("command failed");
			},
		});
		expect(r).toMatchObject({ available: false, reason: "command failed" });
		expect(preflight(r.names).ok).toBe(false);
	});
});
