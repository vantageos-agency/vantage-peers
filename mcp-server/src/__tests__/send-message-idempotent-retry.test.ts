/**
 * Task k17a2t0tn9msbegtzkhct4fv7s8e1aqc — the dead-socket retry reaches ONE
 * mutation: messages:sendMessage carrying a non-empty idempotencyKey.
 *
 * A dead keep-alive socket cannot tell "never sent" from "executed" (see
 * socketRetry.ts), so a blind replay of a mutation can double-apply. The keyed
 * send is the exception because the backend collapses a repeated
 * (sender, idempotencyKey) to one message. Every other mutation, every action,
 * and an unkeyed or empty-key send stay at exactly one underlying call.
 *
 * Each pole counts UNDERLYING calls, and the first call is recorded BEFORE it
 * throws (the request "executed" and the response was lost).
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const convexBrowserMockState = vi.hoisted(() => ({
	target: null as unknown as Record<
		string,
		ReturnType<typeof import("vitest")["vi"]["fn"]>
	>,
}));

vi.mock("convex/browser", () => ({
	ConvexHttpClient: vi.fn().mockImplementation(function ConvexHttpClient() {
		return convexBrowserMockState.target;
	}),
}));

import type { ConvexHttpClient } from "convex/browser";
import {
	createServiceAccountConvexClient,
	isReplaySafeMutation,
	selectConvexClientForRequest,
} from "../authenticatedConvexClient.js";
import {
	_resetServiceAccountCacheForTest,
	_setServiceAccountDepsForTest,
	type ServiceAccountDeps,
} from "../serviceAccountAuth.js";

const SOCKET = "The socket connection was closed unexpectedly";
const KEY = "0b9c1c4e-6a52-4f7e-9d0e-5a1d2c3b4a59";

type Call = (...a: unknown[]) => Promise<unknown>;

/** First call is RECORDED then throws the socket error; the second resolves. */
function executedThenSocketClosed(): {
	fn: ReturnType<typeof vi.fn>;
	executed: unknown[][];
} {
	const executed: unknown[][] = [];
	let n = 0;
	const fn = vi.fn(async (...a: unknown[]) => {
		executed.push(a);
		n += 1;
		if (n === 1) throw new Error(SOCKET);
		return "msg-id";
	});
	return { fn, executed };
}

function stubToken(): void {
	const deps: ServiceAccountDeps = {
		createSignInTicket: vi.fn().mockResolvedValue("t"),
		exchangeTicketForSession: vi.fn().mockResolvedValue("s"),
		getSessionToken: vi
			.fn()
			.mockResolvedValue({ jwt: "a.b.", exp: Date.now() + 60_000 }),
	};
	_setServiceAccountDepsForTest(deps);
}

afterEach(() => {
	_setServiceAccountDepsForTest(null);
	_resetServiceAccountCacheForTest();
	vi.clearAllMocks();
});

describe("isReplaySafeMutation — the predicate", () => {
	it("true only for messages:sendMessage with a non-empty string key", () => {
		expect(isReplaySafeMutation("messages:sendMessage", { idempotencyKey: KEY })).toBe(true);
		expect(isReplaySafeMutation("messages:sendMessage", { idempotencyKey: "" })).toBe(false);
		expect(isReplaySafeMutation("messages:sendMessage", { idempotencyKey: 7 })).toBe(false);
		expect(isReplaySafeMutation("messages:sendMessage", {})).toBe(false);
		expect(isReplaySafeMutation("messages:sendMessage", undefined)).toBe(false);
		expect(isReplaySafeMutation("tasks:create", { idempotencyKey: KEY })).toBe(false);
		expect(isReplaySafeMutation("messages:sendMessageInternal", { idempotencyKey: KEY })).toBe(false);
		expect(isReplaySafeMutation(undefined, { idempotencyKey: KEY })).toBe(false);
	});
});

describe("service-account client (master / acting-org path)", () => {
	async function client(mutation: ReturnType<typeof vi.fn>, action = vi.fn()) {
		stubToken();
		convexBrowserMockState.target = {
			setAuth: vi.fn(),
			clearAuth: vi.fn(),
			query: vi.fn(),
			mutation,
			action,
		};
		return createServiceAccountConvexClient("https://t.convex.cloud");
	}

	it("keyed messages:sendMessage: exactly 2 underlying calls, value returned", async () => {
		const { fn, executed } = executedThenSocketClosed();
		const c = await client(fn);
		const out = await (c.mutation as Call)("messages:sendMessage", {
			content: "x",
			idempotencyKey: KEY,
		});
		expect(out).toBe("msg-id");
		expect(fn).toHaveBeenCalledTimes(2);
		expect((executed[1][1] as { idempotencyKey: string }).idempotencyKey).toBe(KEY);
	});

	it("unkeyed messages:sendMessage: exactly 1 call, error surfaces", async () => {
		const { fn } = executedThenSocketClosed();
		const c = await client(fn);
		await expect(
			(c.mutation as Call)("messages:sendMessage", { content: "x" }),
		).rejects.toThrow("socket connection was closed unexpectedly");
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("empty-string key: exactly 1 call, error surfaces", async () => {
		const { fn } = executedThenSocketClosed();
		const c = await client(fn);
		await expect(
			(c.mutation as Call)("messages:sendMessage", { idempotencyKey: "" }),
		).rejects.toThrow("socket connection was closed unexpectedly");
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("another function name WITH an idempotencyKey arg: exactly 1 call, error surfaces", async () => {
		const { fn } = executedThenSocketClosed();
		const c = await client(fn);
		await expect(
			(c.mutation as Call)("tasks:create", { idempotencyKey: KEY }),
		).rejects.toThrow("socket connection was closed unexpectedly");
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("action() with the keyed send's name and args: still exactly 1 call", async () => {
		const { fn } = executedThenSocketClosed();
		const c = await client(vi.fn(), fn);
		await expect(
			(c.action as Call)("messages:sendMessage", { idempotencyKey: KEY }),
		).rejects.toThrow("socket connection was closed unexpectedly");
		expect(fn).toHaveBeenCalledTimes(1);
	});
});

describe("clerkJwt client (org-scoped path), through selectConvexClientForRequest", () => {
	function select(mutation: ReturnType<typeof vi.fn>): ConvexHttpClient {
		const plain = {
			setAuth: vi.fn(),
			query: vi.fn(),
			mutation,
		} as unknown as ConvexHttpClient;
		return selectConvexClientForRequest(
			"https://t.convex.cloud",
			{ clerkJwt: "jwt" },
			{ createPlainClient: vi.fn().mockReturnValue(plain) },
		);
	}

	it("keyed messages:sendMessage: exactly 2 underlying calls", async () => {
		const { fn } = executedThenSocketClosed();
		const c = select(fn);
		expect(await (c.mutation as Call)("messages:sendMessage", { idempotencyKey: KEY })).toBe("msg-id");
		expect(fn).toHaveBeenCalledTimes(2);
	});

	it("unkeyed mutation and another function name: exactly 1 call each, error surfaces", async () => {
		for (const [name, args] of [
			["messages:sendMessage", {}],
			["tasks:create", { idempotencyKey: KEY }],
		] as const) {
			const { fn } = executedThenSocketClosed();
			const c = select(fn);
			await expect((c.mutation as Call)(name, args)).rejects.toThrow(
				"socket connection was closed unexpectedly",
			);
			expect(fn).toHaveBeenCalledTimes(1);
		}
	});
});
