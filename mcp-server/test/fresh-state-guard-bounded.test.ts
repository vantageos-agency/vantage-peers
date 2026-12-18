/**
 * The send_message fresh-state guard's outbound requests are bounded
 * (rules S-13 time budget, S-38 declared origin + no redirect, S-39 no upstream
 * text in what is reported). Task k174eb24mbd8d53wpv83bnchhs8hfhk0, Minos REVISE
 * on PR #1919 @ ed0d6982: tools.ts passed the raw global `fetch` as the guard's
 * `fetchImpl`, so fresh-state-guard.ts:369 (api.github.com) and :445
 * (registry.npmjs.org) carried no AbortSignal and followed redirects.
 *
 * The guard is driven with exactly what the tools.ts call site passes
 * (`fetchImpl: fetch`, read at call time from the global), and the call site
 * itself is pinned so this test cannot drift from it.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guardFreshState } from "../src/fresh-state-guard.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const DECLARED = ["https://api.github.com", "https://registry.npmjs.org"];
const CANARY = "GUARD-CANARY-9c1e";

type Call = { url: string; init: RequestInit | undefined };

function stub(respond: (url: string) => Promise<Response>): Call[] {
	const calls: Call[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : String(input);
			calls.push({ url, init });
			return respond(url);
		}),
	);
	return calls;
}

function deps(warnings: string[]) {
	return {
		fetchImpl: fetch, // what tools.ts passes, resolved at call time
		convexQuery: vi.fn(),
		now: () => new Date("2026-07-14T18:00:00.000Z"),
		warn: (m: string) => warnings.push(m),
		log: () => {},
	};
}

const PR = "evidence: gh pr view 54 -R owner/repo --json state -> OPEN";
const NPM = "evidence: npm view some-pkg dist-tags -> some-pkg@alpha -> 1.0.0";

afterEach(() => vi.unstubAllGlobals());

describe("fresh-state guard outbound requests", () => {
	it("pin: tools.ts hands the guard the global fetch (the shape this test mirrors)", () => {
		const text = readFileSync(join(HERE, "..", "src", "tools.ts"), "utf8");
		const at = text.indexOf("await guardFreshState(");
		expect(at).toBeGreaterThan(-1);
		expect(text.slice(at, at + 200)).toContain("fetchImpl: fetch,");
	});

	it("block: the GitHub request carries a time budget, refuses redirects, and goes to a declared origin", async () => {
		const calls = stub(async () =>
			Response.json({ state: "open", merged: false }),
		);
		await guardFreshState(PR, deps([]));
		expect(calls).toHaveLength(1);
		expect(DECLARED).toContain(new URL(calls[0].url).origin);
		expect(calls[0].init?.redirect).toBe("error");
		expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
	});

	it("block: the npm request carries a time budget, refuses redirects, and goes to a declared origin", async () => {
		const calls = stub(async () =>
			Response.json({ "dist-tags": { alpha: "1.0.0" } }),
		);
		await guardFreshState(NPM, deps([]));
		expect(calls).toHaveLength(1);
		expect(DECLARED).toContain(new URL(calls[0].url).origin);
		expect(calls[0].init?.redirect).toBe("error");
		expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
	});

	it("pass: a transport failure (timeout, refused redirect) is reported unverified, never thrown, with no upstream text", async () => {
		stub(async () => {
			throw new Error(`redirect refused ${CANARY}`);
		});
		const warnings: string[] = [];
		await expect(guardFreshState(PR, deps(warnings))).resolves.toBeUndefined();
		await expect(guardFreshState(NPM, deps(warnings))).resolves.toBeUndefined();
		expect(warnings).toHaveLength(2);
		for (const w of warnings) {
			expect(w).toMatch(/cannot verify/);
			expect(w).not.toContain(CANARY);
		}
	});

	it("pass: a true claim is not refused and a false one still is", async () => {
		stub(async () => Response.json({ state: "open", merged: false }));
		await expect(guardFreshState(PR, deps([]))).resolves.toBeUndefined();
		await expect(
			guardFreshState(PR.replace("OPEN", "MERGED"), deps([])),
		).rejects.toThrow();
	});
});
