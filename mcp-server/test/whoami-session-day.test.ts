/**
 * whoami exposes the server-derived session day and its UTC date, so a
 * station reads the day instead of typing it.
 *
 * Origin: task k17bzefdjb8tqzh401yyvkxg358cf56g.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OAuthContext } from "../src/auth.js";
import { deriveSessionDay, registerTools } from "../src/tools.js";

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

function whoamiHandler(): Handler {
	const tools = new Map<string, Handler>();
	const mockServer = {
		tool: (name: string, ...rest: unknown[]) => {
			tools.set(name, rest[rest.length - 1] as Handler);
		},
		registerTool: (name: string, _config: unknown, handler: Handler) => {
			tools.set(name, handler);
		},
	} as Parameters<typeof registerTools>[0];
	const mockConvex = {
		query: async () => null,
		mutation: async () => null,
		action: async () => null,
	} as Parameters<typeof registerTools>[1];
	const ctx: OAuthContext = {
		clientId: "test-client",
		userId: "test-user",
		scopes: ["vantage:read"],
		scopeProfile: "test-profile",
		fromAllowList: [],
		namespaceReadPrefixes: [],
		namespaceWritePrefixes: [],
		expiresAt: Date.now() + 3600_000,
		isMaster: false,
	};
	registerTools(mockServer, mockConvex, ctx);
	const h = tools.get("whoami");
	if (!h) throw new Error("whoami not registered");
	return h;
}

async function callWhoami(): Promise<{
	session_day?: number;
	session_date?: string;
}> {
	const res = (await whoamiHandler()({})) as {
		structuredContent: { session_day?: number; session_date?: string };
	};
	return res.structuredContent;
}

describe("whoami session_day / session_date (task k17bzefdjb8tqzh401yyvkxg358cf56g)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("2026-08-14T12:00Z -> day 162, the drift measured in task k17bzefdjb8tqzh401yyvkxg358cf56g (a handover typed 134)", async () => {
		vi.setSystemTime(new Date("2026-08-14T12:00:00Z"));
		const r = await callWhoami();
		expect(r.session_day).toBe(162);
		expect(r.session_day).toBe(deriveSessionDay(Date.now()));
		expect(r.session_date).toBe("2026-08-14");
	});

	it("2026-03-06T00:00Z -> day 1, the epoch day, origin task k17bzefdjb8tqzh401yyvkxg358cf56g", async () => {
		vi.setSystemTime(new Date("2026-03-06T00:00:00Z"));
		const r = await callWhoami();
		expect(r.session_day).toBe(1);
		expect(r.session_day).toBe(deriveSessionDay(Date.now()));
		expect(r.session_date).toBe("2026-03-06");
	});

	it("pole: a typed value (134 for 2026-08-14) is NOT what whoami returns, origin task k17bzefdjb8tqzh401yyvkxg358cf56g", async () => {
		vi.setSystemTime(new Date("2026-08-14T12:00:00Z"));
		const r = await callWhoami();
		expect(r.session_day).not.toBe(134);
		expect(typeof r.session_day).toBe("number");
	});
});
