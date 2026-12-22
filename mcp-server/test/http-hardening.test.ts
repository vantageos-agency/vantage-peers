/**
 * HTTP hardening of the VantagePeers Cloud MCP server (task
 * k174eb24mbd8d53wpv83bnchhs8hfhk0). Six rules of the fleet MCP server
 * standard (mcp-server-standard.md @ d69016b5), triaged VIOLATION in
 * docs/cloud/mcp-doctor-gate-triage-2026-11-02.md rows 15-20:
 *
 *   S-22  Origin validation on the MCP transport route only
 *   S-24  per-caller rate guard on MCP invocations
 *   S-13  every outbound request carries a time budget
 *   S-38  every outbound request is origin-checked and never follows a redirect
 *   S-39  an upstream failure is typed and carries no upstream content
 *   S-37  every environment read is declared; a missing required one refuses start-up
 *
 * allow-missing-refs: src/settings.ts, src/originGate.ts and src/upstreamFetch.ts
 * are created by this task. The modules are loaded dynamically so that, before
 * they exist, each case fails on ITS OWN assertion and not on one import error.
 *
 * REAL-MATERIAL poles of the S-22 gate (the only real client origins this
 * station can source):
 *   pass   mcp-server/server-http.ts:334 @ 1f6d8f47
 *          "// CORS — Claude web sends requests from claude.ai origin"
 *   pass   mcp-server/test/oauth-picker-design.test.ts:20 @ 1f6d8f47
 *          `redirectOrigin: "https://claude.ai",`
 *   pass   mcp-server/server-http.ts:244 @ 1f6d8f47 (ChatGPT connector callback)
 *          "https://chatgpt.com/connector/oauth/<id>"
 *   block  mcp-server/server-http.ts:257 @ 1f6d8f47 (the lookalike the redirect
 *          matcher already refuses) "chatgpt.com.evil.io does not match"
 * Not measured: a real native client's absent-Origin request (none sourced).
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	_resetRegisterRateLimitForTest,
	app,
	consumeToolRate,
	toolRateKey,
} from "../server-http.js";
import { _setInternalClientForTest, type OAuthContext } from "../src/auth.js";
import { fetchClerkJwks } from "../src/authorize.js";
import { defaultExchangeTicketForSession } from "../src/serviceAccountAuth.js";
import { resolveStateTokens, StateTokenError } from "../src/state-tokens.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "..", "src");
const MASTER = "test-master-token"; // vitest.config.ts env

// biome-ignore lint/suspicious/noExplicitAny: dynamic module surface
async function load(rel: string): Promise<any> {
	const abs = join(HERE, "..", rel);
	return import(/* @vite-ignore */ abs);
}

const PING = JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 });

function mcp(headers: Record<string, string> = {}): Promise<Response> {
	return app.request("http://localhost/mcp", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: PING,
	});
}

const saved: Record<string, string | undefined> = {};
function setEnv(name: string, value: string | undefined): void {
	if (!(name in saved)) saved[name] = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

beforeEach(() => {
	_resetRegisterRateLimitForTest();
	_setInternalClientForTest({
		query: async (name: string) => {
			throw new Error(`unmocked query: ${name}`);
		},
		mutation: async (name: string) => {
			throw new Error(`unmocked mutation: ${name}`);
		},
		// biome-ignore lint/suspicious/noExplicitAny: test fake
	} as any);
});

afterEach(() => {
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	for (const k of Object.keys(saved)) delete saved[k];
	vi.unstubAllGlobals();
});

// ─────────────────────────────────────────────────────────────────────────────
// S-22 — Origin validation on the MCP route
// ─────────────────────────────────────────────────────────────────────────────

describe("S-22 Origin gate on /mcp", () => {
	it("pole block: the lookalike chatgpt.com.evil.io is refused 403 ORIGIN_NOT_ALLOWED (server-http.ts:257 @ 1f6d8f47)", async () => {
		const res = await mcp({ Origin: "https://chatgpt.com.evil.io" });
		expect(res.status).toBe(403);
		const body = (await res.json()) as { error?: string; code?: string };
		expect(body.code).toBe("ORIGIN_NOT_ALLOWED");
		expect(body.error).toBe("ORIGIN_NOT_ALLOWED");
	});

	it.each([
		["a lookalike suffix", "https://claude.ai.evil.io"],
		["claude.ai as a path", "https://evil.io/claude.ai"],
		["the literal null", "null"],
		["an empty value", ""],
		["an unlisted origin", "https://evil.example"],
		["an allowed host with a path", "https://claude.ai/x"],
		["an allowed host over http", "http://claude.ai"],
		["an allowed host on another port", "https://claude.ai:8443"],
		["userinfo in front of an allowed host", "https://claude.ai@evil.io"],
	])("block: %s (%s) -> 403 and the received origin is never echoed", async (_label, origin) => {
		const res = await mcp({ Origin: origin });
		expect(res.status).toBe(403);
		const text = await res.text();
		expect(text).toContain("ORIGIN_NOT_ALLOWED");
		if (origin !== "") expect(text).not.toContain(origin);
		expect(res.headers.get("access-control-allow-origin")).toBeNull();
	});

	it.each([
		[
			"https://claude.ai",
			"claude.ai: oauth-picker-design.test.ts:20 / server-http.ts:334 @ 1f6d8f47",
		],
		["https://chatgpt.com", "chatgpt.com: server-http.ts:244 @ 1f6d8f47"],
		[
			"http://localhost:3000",
			"own origin = PUBLIC_BASE_URL (vitest.config.ts)",
		],
		["HTTPS://CLAUDE.AI", "case-normalised claude.ai"],
	])("pole pass: Origin %s is not refused (%s)", async (origin) => {
		const res = await mcp({ Origin: origin });
		expect(res.status).not.toBe(403);
		expect(res.status).toBe(401); // reaches bearer auth; no bearer sent
		expect(res.headers.get("access-control-allow-origin")?.toLowerCase()).toBe(
			origin.toLowerCase(),
		);
	});

	it.each([
		["mixed case", "HTTPS://Claude.AI", "https://claude.ai"],
		["control, plain form", "https://claude.ai", "https://claude.ai"],
	])("pass: an allowed origin is echoed in its canonical form (%s: %s)", async (_label, origin, echoed) => {
		const res = await mcp({ Origin: origin });
		expect(res.status).toBe(401); // reaches bearer auth; no bearer sent
		expect(res.headers.get("access-control-allow-origin")).toBe(echoed);
	});

	it("block: control, a mixed-case origin that is not allowed is refused and nothing is echoed", async () => {
		const res = await mcp({ Origin: "HTTPS://Claude.AI.evil.io" });
		expect(res.status).toBe(403);
		expect(res.headers.get("access-control-allow-origin")).toBeNull();
	});

	it("pass: an absent Origin (native client) is admitted to bearer auth", async () => {
		const res = await mcp();
		expect(res.status).toBe(401);
		expect(res.headers.get("access-control-allow-origin")).toBeNull();
	});

	it("pass: MCP_ALLOWED_ORIGINS adds an exact origin, and only that origin", async () => {
		setEnv(
			"MCP_ALLOWED_ORIGINS",
			"https://app.example.com, https://ide.example.org",
		);
		expect((await mcp({ Origin: "https://app.example.com" })).status).toBe(401);
		expect((await mcp({ Origin: "https://ide.example.org" })).status).toBe(401);
		expect(
			(await mcp({ Origin: "https://app.example.com.evil.io" })).status,
		).toBe(403);
		expect((await mcp({ Origin: "https://other.example.com" })).status).toBe(
			403,
		);
	});

	it("block: without MCP_ALLOWED_ORIGINS the extra origin is refused", async () => {
		setEnv("MCP_ALLOWED_ORIGINS", undefined);
		expect((await mcp({ Origin: "https://app.example.com" })).status).toBe(403);
	});

	it("block: an allowed origin's preflight passes, a refused origin's preflight is 403", async () => {
		const ok = await app.request("http://localhost/mcp", {
			method: "OPTIONS",
			headers: {
				Origin: "https://claude.ai",
				"Access-Control-Request-Method": "POST",
			},
		});
		expect(ok.status).toBeLessThan(300);
		expect(ok.headers.get("access-control-allow-origin")).toBe(
			"https://claude.ai",
		);
		const bad = await app.request("http://localhost/mcp", {
			method: "OPTIONS",
			headers: {
				Origin: "https://evil.io",
				"Access-Control-Request-Method": "POST",
			},
		});
		expect(bad.status).toBe(403);
	});

	it.each([
		["GET", "/.well-known/oauth-authorization-server"],
		["GET", "/.well-known/oauth-protected-resource"],
		["POST", "/token"],
		["POST", "/register"],
		["GET", "/authorize"],
		["POST", "/authorize/org"],
		["GET", "/health"],
	])("pass: %s %s is NOT gated by Origin (OAuth and discovery keep working cross-origin)", async (method, path) => {
		const res = await app.request(`http://localhost${path}`, {
			method,
			headers: {
				Origin: "https://evil.io",
				"Content-Type": "application/json",
			},
			body: method === "POST" ? "{}" : undefined,
		});
		expect(res.status).not.toBe(403);
		const body = await res.text();
		expect(body).not.toContain("ORIGIN_NOT_ALLOWED");
		expect(res.headers.get("access-control-allow-origin")).toBe("*");
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// S-24 — per-caller rate guard
// ─────────────────────────────────────────────────────────────────────────────

describe("S-24 rate guard on MCP invocations", () => {
	const master = (ip: string) =>
		mcp({ Authorization: `Bearer ${MASTER}`, "x-real-ip": ip });

	it("block: the call over the ceiling is 429 RATE_LIMITED with Retry-After", async () => {
		setEnv("MCP_TOOL_RATE_LIMIT_PER_MIN", "3");
		for (let i = 0; i < 3; i++) {
			expect((await master("203.0.113.7")).status).not.toBe(429);
		}
		const refused = await master("203.0.113.7");
		expect(refused.status).toBe(429);
		const retry = Number(refused.headers.get("retry-after"));
		expect(Number.isInteger(retry) && retry >= 1 && retry <= 60).toBe(true);
		const body = (await refused.json()) as { code?: string };
		expect(body.code).toBe("RATE_LIMITED");
	});

	it("pass: one caller exhausting its bucket does not affect another (two callers)", async () => {
		setEnv("MCP_TOOL_RATE_LIMIT_PER_MIN", "2");
		await master("203.0.113.10");
		await master("203.0.113.10");
		expect((await master("203.0.113.10")).status).toBe(429);
		expect((await master("203.0.113.11")).status).not.toBe(429);
	});

	it("pass: the default ceiling is 600 per caller per minute", () => {
		setEnv("MCP_TOOL_RATE_LIMIT_PER_MIN", undefined);
		const key = "tool:default-ceiling-probe";
		let refusedAt = -1;
		for (let i = 1; i <= 601; i++) {
			if (consumeToolRate(key, 1_000) !== null) {
				refusedAt = i;
				break;
			}
		}
		expect(refusedAt).toBe(601);
	});

	it("pass: an unauthenticated request never consumes a caller bucket", async () => {
		setEnv("MCP_TOOL_RATE_LIMIT_PER_MIN", "1");
		for (let i = 0; i < 5; i++) {
			expect((await mcp({ "x-real-ip": "203.0.113.20" })).status).toBe(401);
		}
		expect((await master("203.0.113.20")).status).not.toBe(429);
	});

	const ctx = (over: Partial<OAuthContext>): OAuthContext =>
		({
			clientId: "c1",
			userId: "u1",
			scopes: [],
			scopeProfile: "team-member",
			fromAllowList: [],
			namespaceReadPrefixes: [],
			namespaceWritePrefixes: [],
			expiresAt: 0,
			isMaster: false,
			...over,
		}) as OAuthContext;

	it("key: built from verified identity; two callers differ, one caller is stable, a client-written address cannot change it", () => {
		const a = ctx({ clerkOrgSlug: "org-a", userId: "u-a" });
		const b = ctx({ clerkOrgSlug: "org-b", userId: "u-b" });
		expect(toolRateKey(a, "1.1.1.1")).not.toBe(toolRateKey(b, "1.1.1.1"));
		expect(toolRateKey(a, "1.1.1.1")).toBe(toolRateKey(a, "9.9.9.9"));
		const actor = ctx({
			clerkOrgSlug: "org-a",
			actor: { orgSlug: "org-a", agentName: "sigma", agentId: "ag1" },
		});
		const other = ctx({
			clerkOrgSlug: "org-a",
			actor: { orgSlug: "org-a", agentName: "pi", agentId: "ag2" },
		});
		expect(toolRateKey(actor, "1.1.1.1")).not.toBe(
			toolRateKey(other, "1.1.1.1"),
		);
	});

	it("key: only the master bearer with no agent credential (one shared identity) also keys on the edge address", () => {
		const m = ctx({
			clientId: "master",
			userId: "master",
			isMaster: true,
			viaMasterBearer: true,
		});
		expect(toolRateKey(m, "1.1.1.1")).not.toBe(toolRateKey(m, "2.2.2.2"));
		const mActor = ctx({
			clientId: "master",
			userId: "master",
			isMaster: true,
			viaMasterBearer: true,
			actor: { orgSlug: "o", agentName: "sigma", agentId: "ag1" },
		});
		expect(toolRateKey(mActor, "1.1.1.1")).toBe(toolRateKey(mActor, "2.2.2.2"));
	});

	it("key: with no verified caller the edge address is the only key", () => {
		expect(toolRateKey(undefined, "5.5.5.5")).toBe(
			toolRateKey(undefined, "5.5.5.5"),
		);
		expect(toolRateKey(undefined, "5.5.5.5")).not.toBe(
			toolRateKey(undefined, "6.6.6.6"),
		);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// S-13 / S-38 / S-39 — outbound requests
// ─────────────────────────────────────────────────────────────────────────────

type Call = { url: string; init: RequestInit | undefined };

function stubFetch(
	respond: (url: string, init: RequestInit | undefined) => Promise<Response>,
): Call[] {
	const calls: Call[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : String(input);
			calls.push({ url, init });
			return respond(url, init);
		}),
	);
	return calls;
}

const CANARY = "UPSTREAM-CANARY-4f7a";
const TOKENISH = "sk_live_0123456789abcdefghij";
const HOSTILE_BODY = `${CANARY} ${TOKENISH} https://leak.example/path?secret=querycanary`;

function expectBounded(call: Call | undefined): void {
	expect(call).toBeDefined();
	expect(call?.init?.redirect).toBe("error");
	expect(call?.init?.signal).toBeInstanceOf(AbortSignal);
	expect((call?.init?.signal as AbortSignal).aborted).toBe(false);
}

describe("S-13/S-38 every outbound request is bounded", () => {
	it("pass+block: Clerk JWKS fetch carries a time budget and redirect:error, and still returns the keys", async () => {
		setEnv("CLERK_DOMAIN", undefined);
		const calls = stubFetch(async () =>
			Response.json({ keys: [{ kid: "k1" }] }),
		);
		const keys = await fetchClerkJwks("https://clerk.jwks-ok.example.test");
		expect(keys.keys).toHaveLength(1);
		expect(calls).toHaveLength(1);
		expectBounded(calls[0]);
	});

	it("pass+block: the Clerk sign-in ticket exchange carries a time budget and redirect:error, and still returns the session", async () => {
		const calls = stubFetch(async () =>
			Response.json({ response: { created_session_id: "sess_1" } }),
		);
		const id = await defaultExchangeTicketForSession(
			"t",
			"https://clerk.exchange.example.test",
		);
		expect(id).toBe("sess_1");
		expectBounded(calls[0]);
	});

	it("pass+block: the GitHub state-token fetch carries a time budget and redirect:error", async () => {
		const calls = stubFetch(async () =>
			Response.json({ state: "open", merged: false, head: { sha: "abc1234" } }),
		);
		const out = await resolveStateTokens("{{pr:org/repo#1}}", {
			fetchImpl: fetch,
			convexQuery: vi.fn(),
			now: () => new Date("2026-07-14T18:00:00.000Z"),
		});
		expect(out).toContain("OPEN");
		expectBounded(calls[0]);
	});

	it("block (S-38 c): a URL outside the declared Clerk origin is refused BEFORE any request", async () => {
		setEnv("CLERK_DOMAIN", "https://clerk.declared.example.test");
		const calls = stubFetch(async () => Response.json({ keys: [] }));
		await expect(fetchClerkJwks("https://evil.example.test")).rejects.toThrow();
		expect(calls).toHaveLength(0);
	});

	it("block (S-39): a 500 whose body carries a canary, a token-shaped string and a query URL leaks none of it (JWKS)", async () => {
		setEnv("CLERK_DOMAIN", undefined);
		stubFetch(async () => new Response(HOSTILE_BODY, { status: 500 }));
		const err = await fetchClerkJwks(
			"https://clerk.jwks-500.example.test",
		).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		const text = String((err as Error).message);
		expect(text).toContain("500");
		for (const secret of [CANARY, TOKENISH, "querycanary", "leak.example"]) {
			expect(text).not.toContain(secret);
		}
	});

	it("block (S-39): a 500 with a hostile body leaks none of it (sign-in ticket exchange)", async () => {
		stubFetch(async () => new Response(HOSTILE_BODY, { status: 500 }));
		const err = await defaultExchangeTicketForSession(
			"t",
			"https://clerk.exchange-500.example.test",
		).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		const text = String((err as Error).message);
		expect(text).toContain("500");
		for (const secret of [CANARY, TOKENISH, "querycanary", "leak.example"]) {
			expect(text).not.toContain(secret);
		}
	});

	it("block (S-39): the upstream's own exception text is not forwarded (transport failure)", async () => {
		stubFetch(async () => {
			throw new Error(`connect ECONNREFUSED ${CANARY}`);
		});
		const err = await defaultExchangeTicketForSession(
			"t",
			"https://clerk.exchange-down.example.test",
		).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(String((err as Error).message)).not.toContain(CANARY);
	});

	it("block (S-39): the GitHub failure text does not carry the upstream exception text", async () => {
		const fetchImpl = vi.fn().mockRejectedValue(new Error(`boom ${CANARY}`));
		const err = await resolveStateTokens("{{pr:org/repo#1}}", {
			fetchImpl,
			convexQuery: vi.fn(),
			now: () => new Date(),
		}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(StateTokenError);
		expect(String((err as Error).message)).not.toContain(CANARY);
	});

	it("block (S-39): an unreadable body is an error, never an empty success", async () => {
		setEnv("CLERK_DOMAIN", undefined);
		stubFetch(async () => new Response(`not json ${CANARY}`, { status: 200 }));
		const jwks = await fetchClerkJwks(
			"https://clerk.jwks-garbage.example.test",
		).catch((e: unknown) => e);
		expect(jwks).toBeInstanceOf(Error);
		expect(String((jwks as Error).message)).not.toContain(CANARY);

		stubFetch(async () => Response.json({}));
		const wrongShape = await fetchClerkJwks(
			"https://clerk.jwks-shape.example.test",
		).catch((e: unknown) => e);
		expect(wrongShape).toBeInstanceOf(Error);
	});

	it("pass: the typed failure carries a code from the closed set, and a hanging upstream times out", async () => {
		const mod = await load("src/upstreamFetch.ts");
		expect(mod.UPSTREAM_ERROR_CODES).toEqual([
			"UPSTREAM_ORIGIN_NOT_ALLOWED",
			"UPSTREAM_UNREACHABLE",
			"UPSTREAM_TIMEOUT",
			"UPSTREAM_REFUSED",
			"UPSTREAM_UNREADABLE",
		]);
		expect(mod.UPSTREAM_TIMEOUT_MS).toBeGreaterThan(0);
		expect(mod.UPSTREAM_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
		const hang = (_url: string, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(init.signal?.reason),
				);
			});
		const err = await mod
			.upstreamFetch(
				"Probe",
				"https://up.example.test/x",
				undefined,
				["https://up.example.test"],
				{
					timeoutMs: 20,
					fetchImpl: hang,
				},
			)
			.catch((e: unknown) => e);
		expect(err?.code).toBe("UPSTREAM_TIMEOUT");
		expect(String(err.message)).not.toContain("up.example.test/x");
		const refused = await mod
			.upstreamFetch(
				"Probe",
				"https://other.example.test/x",
				undefined,
				["https://up.example.test"],
				{
					fetchImpl: async () => new Response("x"),
				},
			)
			.catch((e: unknown) => e);
		expect(refused?.code).toBe("UPSTREAM_ORIGIN_NOT_ALLOWED");
	});
});

describe("S-39 admin 500s do not forward backend exception text", () => {
	const admin = (path: string) =>
		app.request(`http://localhost${path}`, {
			method: "DELETE",
			headers: { Authorization: `Bearer ${MASTER}` },
		});

	it("block: a transport failure's text stays in the server log", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		_setInternalClientForTest({
			query: async () => {
				throw new Error(`connect ECONNREFUSED ${CANARY}`);
			},
			mutation: async () => {
				throw new Error(`connect ECONNREFUSED ${CANARY}`);
			},
			// biome-ignore lint/suspicious/noExplicitAny: test fake
		} as any);
		const res = await admin("/admin/oauth/clients/c1");
		expect(res.status).toBe(500);
		expect(await res.text()).not.toContain(CANARY);
	});

	it("pass: a coded ConvexError payload still reaches the admin caller", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const coded = Object.assign(new Error("[Request ID: abc] Server Error"), {
			name: "ConvexError",
			data: "SOME_CODE: backend refused",
		});
		_setInternalClientForTest({
			query: async () => {
				throw coded;
			},
			mutation: async () => {
				throw coded;
			},
			// biome-ignore lint/suspicious/noExplicitAny: test fake
		} as any);
		const res = await admin("/admin/oauth/clients/c1");
		expect(res.status).toBe(500);
		const body = (await res.json()) as { detail?: string };
		expect(body.detail).toContain("SOME_CODE");
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// S-37 — every setting is declared; a missing required one refuses start-up
// ─────────────────────────────────────────────────────────────────────────────

function sourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const full = join(dir, name);
		if (statSync(full).isDirectory()) {
			if (name === "__tests__" || name === "node_modules") continue;
			out.push(...sourceFiles(full));
		} else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
			out.push(full);
		}
	}
	return out;
}

describe("S-37 declared settings", () => {
	it("block: no `process.env.X` / `env.X` read in server-http.ts or src/** names an undeclared X, and none is computed", async () => {
		const mod = await load("src/settings.ts");
		const declared = new Set<string>(
			mod.SETTINGS.map((s: { name: string }) => s.name),
		);
		const files = [
			join(HERE, "..", "server-http.ts"),
			...sourceFiles(SRC),
		].filter((f) => !f.endsWith(join("src", "settings.ts")));
		const undeclared: string[] = [];
		const computed: string[] = [];
		for (const file of files) {
			const text = readFileSync(file, "utf8");
			for (const m of text.matchAll(
				/\b(?:process\.)?env\.([A-Z][A-Z0-9_]+)\b/g,
			)) {
				if (!declared.has(m[1])) undeclared.push(`${file}: ${m[1]}`);
			}
			if (/process\.env\[|Bun\.env|import\.meta\.env/.test(text))
				computed.push(file);
		}
		expect(undeclared).toEqual([]);
		expect(computed).toEqual([]);
	});

	it("pass: every name the standard's detector listed is declared", async () => {
		const mod = await load("src/settings.ts");
		const declared = new Set<string>(
			mod.SETTINGS.map((s: { name: string }) => s.name),
		);
		for (const name of [
			"BEARER_SECRET_MASTER",
			"CLERK_DOMAIN",
			"CLERK_JWT_AUDIENCE",
			"CLERK_JWT_TEMPLATE",
			"CLERK_PUBLISHABLE_KEY",
			"CLERK_SECRET_KEY",
			"CLERK_SERVICE_ACCOUNT_USER_ID",
			"CONVEX_URL_INTERNAL",
			"GITHUB_TOKEN",
			"PORT",
			"PUBLIC_BASE_URL",
			"RAILWAY_GIT_COMMIT_SHA",
			"STATE_TOKENS_DEFAULT_REPO",
			"VP_EMIT_UI_MARKERS",
			"VP_TEST_MODE",
			"VP_TOOL_EXPOSURE_PATH",
			"MCP_ALLOWED_ORIGINS",
			"MCP_TOOL_RATE_LIMIT_PER_MIN",
			"OPENAI_APPS_CHALLENGE",
		]) {
			expect(declared.has(name), name).toBe(true);
		}
	});

	it("block: a missing REQUIRED setting refuses start-up and names it, never a value", async () => {
		const mod = await load("src/settings.ts");
		const res = mod.validateSettings({});
		expect(res.ok).toBe(false);
		expect(res.message).toContain("CONVEX_URL_INTERNAL");
		expect(res.problems.join("\n")).toContain("CONVEX_URL_INTERNAL");
	});

	it("block: a set-but-invalid setting is refused by name, and the value is not in the message", async () => {
		const mod = await load("src/settings.ts");
		const res = mod.validateSettings({
			CONVEX_URL_INTERNAL: "https://x.convex.cloud",
			MCP_TOOL_RATE_LIMIT_PER_MIN: "VALUE-CANARY-abc",
			MCP_ALLOWED_ORIGINS:
				"https://ok.example.com, https://bad.example.com/path-CANARY",
		});
		expect(res.ok).toBe(false);
		expect(res.message).toContain("MCP_TOOL_RATE_LIMIT_PER_MIN");
		expect(res.message).toContain("MCP_ALLOWED_ORIGINS");
		expect(res.message).not.toContain("VALUE-CANARY-abc");
		expect(res.message).not.toContain("path-CANARY");
	});

	it("block: the start-up refusal is the same whether OPENAI_APPS_CHALLENGE is set, blank or unset", async () => {
		const mod = await load("src/settings.ts");
		expect(mod.declaredSetting("OPENAI_APPS_CHALLENGE")).toMatchObject({
			required: false,
			secret: false,
		});
		const unset = mod.validateSettings({}).message;
		expect(unset).not.toContain("OPENAI_APPS_CHALLENGE");
		for (const value of ["CHALLENGE-CANARY", "", "  "]) {
			expect(
				mod.validateSettings({ OPENAI_APPS_CHALLENGE: value }).message,
			).toBe(unset);
		}
	});

	it("pass: a complete environment and a bare required one both validate", async () => {
		const mod = await load("src/settings.ts");
		expect(
			mod.validateSettings({ CONVEX_URL_INTERNAL: "https://x.convex.cloud" })
				.ok,
		).toBe(true);
		expect(
			mod.validateSettings({
				CONVEX_URL_INTERNAL: "https://x.convex.cloud",
				PORT: "8080",
				MCP_TOOL_RATE_LIMIT_PER_MIN: "1200",
				MCP_ALLOWED_ORIGINS: "https://app.example.com",
			}).ok,
		).toBe(true);
	});

	it("pass: no currently-optional setting became required (only CONVEX_URL_INTERNAL, which boot already needs)", async () => {
		const mod = await load("src/settings.ts");
		const required = mod.SETTINGS.filter(
			(s: { required: boolean }) => s.required,
		).map((s: { name: string }) => s.name);
		expect(required).toEqual(["CONVEX_URL_INTERNAL"]);
		const withDefault = mod.SETTINGS.filter(
			(s: { default?: string }) => s.default !== undefined,
		);
		for (const s of withDefault) expect(s.required).toBe(false);
	});

	it("block: a secret is masked in the serialised configuration; a non-secret is shown", async () => {
		const mod = await load("src/settings.ts");
		const env: Record<string, string> = {};
		for (const s of mod.SETTINGS) {
			env[s.name] = s.secret ? `SECRET-CANARY-${s.name}` : `plain-${s.name}`;
		}
		const dump = JSON.stringify(mod.describeSettings(env));
		expect(dump).not.toContain("SECRET-CANARY");
		expect(dump).toContain("[masked]");
		expect(dump).toContain("plain-PUBLIC_BASE_URL");
		for (const s of mod.SETTINGS.filter((x: { secret: boolean }) => x.secret)) {
			expect(String(s.name)).toMatch(/SECRET|TOKEN|KEY|BEARER/);
		}
	});

	it("block: an undeclared name cannot be read through the module", async () => {
		const mod = await load("src/settings.ts");
		expect(() => mod.setting("NOT_A_DECLARED_SETTING")).toThrow(/undeclared/);
	});

	it("pass: start-up in server-http.ts validates the declaration before the boot check", () => {
		const text = readFileSync(join(HERE, "..", "server-http.ts"), "utf8");
		const v = text.indexOf("validateSettings(");
		const b = text.indexOf("await bootCheckOrExit(");
		expect(v).toBeGreaterThan(-1);
		expect(b).toBeGreaterThan(v);
	});
});
