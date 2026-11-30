/**
 * MCP Events wire adapter, VantagePeers Cloud + Self-host. Task
 * k1764xw6f0gt278k1ew4r1nqcn8fjach (MCP-DIST E1) slice 3.
 *
 * The adapter (src/events/adapter.ts) registers events/list, events/subscribe,
 * events/unsubscribe and events/poll on the server the factory builds, through the
 * SDK's setRequestHandler(method, schemas, handler), and declares the events
 * capability in BOTH forms: the top-level `events` key ChatGPT reads, and
 * `capabilities.extensions["io.modelcontextprotocol/events"]` the final text names.
 *
 * Two layers:
 *   1. the REAL Hono app (bearer middleware, the one factory, createMcpHandler)
 *      on the master bearer: the SERVED `initialize` result and the served
 *      `server/discover` result carry both keys, and events/list answers. This
 *      measures the open question whether the SDK keeps a top-level `events` key.
 *   2. the adapter on its own, behind the door call path of a seat, a person and
 *      a refused caller: what reaches Convex (the verified claim, never a
 *      principal or tenant argument), the wire shapes, and the typed errors.
 */

import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { ConvexError } from "convex/values";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../server-http.js";
import type { OAuthContext } from "../src/auth.js";
import { createDoorClient, verifiedCallerOf } from "../src/doorCall.js";
import { registerEventsWire } from "../src/events/adapter.js";
import {
	_resetServiceAccountCacheForTest,
	_setServiceAccountDepsForTest,
} from "../src/serviceAccountAuth.js";

// What the route's per-request Convex client was asked to do (layer 1).
const sent = vi.hoisted(() => ({
	calls: [] as Array<{ kind: string; name: string; args: unknown }>,
}));

vi.mock("convex/browser", () => {
	class RecordingConvexHttpClient {
		constructor(_url: string) {}
		setAuth(_token: string) {}
		clearAuth() {}
		async query(name: string, args: unknown) {
			sent.calls.push({ kind: "query", name: String(name), args });
			return {
				page: [
					{
						name: "evt.demo",
						description: "A demo event.",
						delivery: ["webhook", "poll"],
						inputSchemaJson: JSON.stringify({ type: "object" }),
						payloadSchemaJson: JSON.stringify({ type: "object" }),
						replay: true,
					},
				],
				isDone: true,
				continueCursor: "",
			};
		}
		async mutation(name: string, args: unknown) {
			sent.calls.push({ kind: "mutation", name: String(name), args });
			return null;
		}
		async action(name: string, args: unknown) {
			sent.calls.push({ kind: "action", name: String(name), args });
			return null;
		}
	}
	return { ConvexHttpClient: RecordingConvexHttpClient };
});

const MASTER = "test-master-token"; // vitest.config.ts BEARER_SECRET_MASTER
const URL_MCP = new URL("http://localhost/mcp");

type Exchange = { method?: string; body?: Record<string, unknown> };

function shim(log: Exchange[]) {
	return async (url: string | URL, init?: RequestInit): Promise<Response> => {
		const headers = new Headers(init?.headers);
		headers.set("Authorization", `Bearer ${MASTER}`);
		let method: string | undefined;
		if (typeof init?.body === "string") {
			try {
				method = (JSON.parse(init.body) as { method?: string }).method;
			} catch {
				method = undefined;
			}
		}
		const res = await app.fetch(new Request(url, { ...init, headers }));
		const entry: Exchange = { method };
		const type = res.headers.get("content-type") ?? "";
		try {
			if (type.includes("application/json")) {
				entry.body = (await res.clone().json()) as Record<string, unknown>;
			} else if (type.includes("text/event-stream")) {
				// The served frame as written on the wire, before any client parsing.
				const frame = (await res.clone().text())
					.split("\n")
					.find((l) => l.startsWith("data:"));
				entry.body =
					frame === undefined
						? undefined
						: (JSON.parse(frame.slice(5).trim()) as Record<string, unknown>);
			}
		} catch {
			entry.body = undefined;
		}
		log.push(entry);
		return res;
	};
}

async function connect(mode: "auto" | "legacy") {
	const log: Exchange[] = [];
	const client = new Client(
		{ name: "events-wire-test", version: "0.0.0" },
		mode === "auto" ? { versionNegotiation: { mode: "auto" } } : {},
	);
	await client.connect(
		new StreamableHTTPClientTransport(URL_MCP, { fetch: shim(log) }),
	);
	return { client, log };
}

beforeEach(() => {
	sent.calls.length = 0;
	_setServiceAccountDepsForTest({
		createSignInTicket: async () => "ticket",
		exchangeTicketForSession: async () => "session",
		getSessionToken: async () => ({
			jwt: "service-account-jwt-for-test",
			exp: Date.now() + 3_600_000,
		}),
	});
	_resetServiceAccountCacheForTest();
});

async function rawRpc(
	fetcher: (req: Request) => Promise<Response>,
	method: string,
	params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const res = await fetcher(
		new Request(URL_MCP, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		}),
	);
	const text = await res.text();
	const data = text.startsWith("{")
		? text
		: (text
				.split("\n")
				.find((l) => l.startsWith("data:"))
				?.slice(5)
				.trim() ?? "{}");
	return JSON.parse(data) as Record<string, unknown>;
}

describe("layer 1: the served surface of the real app", () => {
	it("the served initialize result carries BOTH capability forms", async () => {
		const { client, log } = await connect("legacy");
		const init = log.find((e) => e.method === "initialize")?.body?.result as
			| { capabilities: Record<string, unknown> }
			| undefined;
		expect(init, "initialize was answered").toBeDefined();
		const caps = init?.capabilities ?? {};
		// The LITERAL names the SEP and the prototype readers use, never the
		// adapter's own constant: a constant compared with itself passes whatever
		// string it holds.
		expect(Object.keys(caps), "top-level events key (ChatGPT)").toContain(
			"events",
		);
		const extensions = caps.extensions as Record<string, unknown> | undefined;
		expect(
			Object.keys(extensions ?? {}),
			"capabilities.extensions carries the literal id",
		).toContain("io.modelcontextprotocol/events");
		await client.close();
	});

	it("the served server/discover result carries BOTH capability forms", async () => {
		const { client, log } = await connect("auto");
		expect(log[0]?.method).toBe("server/discover");
		const served = log[0]?.body?.result as
			| { capabilities?: Record<string, unknown> }
			| undefined;
		expect(served, "server/discover was answered").toBeDefined();
		const caps = served?.capabilities ?? {};
		expect(Object.keys(caps), "top-level events key").toContain("events");
		expect(
			Object.keys(
				(caps.extensions as Record<string, unknown> | undefined) ?? {},
			),
			"capabilities.extensions carries the literal id",
		).toContain("io.modelcontextprotocol/events");
		await client.close();
	});

	it("events/list answers on the real route and reaches Convex through the door", async () => {
		const res = await app.fetch(
			new Request(URL_MCP, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					authorization: `Bearer ${MASTER}`,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "events/list",
					params: {},
				}),
			}),
		);
		expect(res.status).toBe(200);
		const text = await res.text();
		const body = JSON.parse(
			text.startsWith("{")
				? text
				: (text.split("\n").find((l) => l.startsWith("data:")) ?? "").slice(5),
		) as { result?: { events?: Array<{ name: string }> }; error?: unknown };
		expect(body.error).toBeUndefined();
		expect(body.result?.events?.map((e) => e.name)).toEqual(["evt.demo"]);
		expect(sent.calls.map((c) => c.name)).toEqual(["mcpEvents:listEvents"]);
	});
});

// ── layer 2 ──────────────────────────────────────────────────────────────────

const ORG = { orgSlug: "org-a", orgId: "org_AAAA" };
const ctx = (over: Partial<OAuthContext> = {}): OAuthContext => ({
	clientId: "c1",
	userId: "user_1",
	scopes: ["vantage:read", "vantage:write"],
	scopeProfile: "team-member",
	fromAllowList: ["alice"],
	namespaceReadPrefixes: ["team/org-a"],
	namespaceWritePrefixes: ["team/org-a"],
	expiresAt: Date.now() + 3_600_000,
	isMaster: false,
	...over,
});
const SEAT = ctx({
	accessTokenHash: "b".repeat(64),
	clerkOrgSlug: ORG.orgSlug,
	orgClerkId: ORG.orgId,
	actor: { agentId: "agent_7", orgSlug: ORG.orgSlug, agentName: "alice" },
});
const PERSON = ctx({
	principal: "person",
	accessTokenHash: "c".repeat(64),
	clerkOrgSlug: ORG.orgSlug,
	orgClerkId: ORG.orgId,
});
const NO_ORG = ctx({ accessTokenHash: "d".repeat(64) });

function adapterOver(caller: OAuthContext, raw: Record<string, unknown> = {}) {
	const backend = {
		query: vi.fn(async () => ({ page: [], isDone: true, continueCursor: "" })),
		mutation: vi.fn(async () => ({
			id: "sub_1",
			refreshBefore: Date.UTC(2026, 11, 1),
			cursor: "c1",
			created: true,
		})),
		action: vi.fn(async () => null),
		...raw,
	};
	const server = new McpServer({ name: "t", version: "0.0.0" });
	registerEventsWire(
		server,
		createDoorClient(backend as never, verifiedCallerOf(caller)),
	);
	const handler = createMcpHandler(() => server);
	return {
		backend,
		call: (m: string, p: Record<string, unknown>) =>
			rawRpc(handler.fetch, m, p),
	};
}

const subscribeParams = {
	name: "evt.demo",
	arguments: { project: "p1" },
	delivery: {
		mode: "webhook",
		url: "https://hooks.example.com/one",
		secret: `whsec_${Buffer.alloc(32, 1).toString("base64")}`,
	},
	ttlMs: 600_000,
};

describe("layer 2: what the adapter sends and answers", () => {
	it("events/subscribe forwards the verified claim and agent, and never a principal or tenant", async () => {
		const { backend, call } = adapterOver(SEAT);
		const r = (await call("events/subscribe", {
			...subscribeParams,
			principal: "user:victim",
			tenant: "org_OTHER",
		})) as { result?: Record<string, unknown>; error?: unknown };
		expect(r.error).toBeUndefined();
		expect(r.result).toMatchObject({
			resultType: "complete",
			id: "sub_1",
			cursor: "c1",
			truncated: false,
		});
		expect(typeof r.result?.refreshBefore).toBe("string");
		expect(backend.mutation).toHaveBeenCalledTimes(1);
		const [door, wire] = backend.mutation.mock.calls[0] as unknown as [
			string,
			Record<string, unknown>,
		];
		expect(door).toBe("mcpEvents:subscribe");
		expect(wire).toMatchObject({
			url: subscribeParams.delivery.url,
			eventName: "evt.demo",
			argumentsJson: JSON.stringify({ project: "p1" }),
			secret: subscribeParams.delivery.secret,
			ttlMs: 600_000,
			verifiedOrg: ORG,
			verifiedActor: { agentId: "agent_7", orgSlug: ORG.orgSlug },
		});
		expect(wire).not.toHaveProperty("principal");
		expect(wire).not.toHaveProperty("tenant");
	});

	it("a person token carries its bearer hash as the claim", async () => {
		const { backend, call } = adapterOver(PERSON);
		await call("events/subscribe", subscribeParams);
		const [, wire] = backend.mutation.mock.calls[0] as unknown as [
			string,
			Record<string, unknown>,
		];
		expect(wire.verifiedPerson).toEqual({ accessTokenHash: "c".repeat(64) });
	});

	it("a caller that resolves no organisation is refused before Convex is reached", async () => {
		const { backend, call } = adapterOver(NO_ORG);
		const r = (await call("events/subscribe", subscribeParams)) as {
			error?: { code: number; message: string };
		};
		expect(r.error?.code).toBe(-32024);
		expect(backend.mutation).not.toHaveBeenCalled();
	});

	it("events/unsubscribe is by key and answers an empty complete result", async () => {
		const { backend, call } = adapterOver(SEAT, {
			mutation: vi.fn(async () => ({ removed: true })),
		});
		const r = (await call("events/unsubscribe", {
			name: "evt.demo",
			arguments: { project: "p1" },
			delivery: { url: subscribeParams.delivery.url },
		})) as { result?: Record<string, unknown> };
		expect(r.result).toMatchObject({ resultType: "complete" });
		const [door, wire] = backend.mutation.mock.calls[0] as unknown as [
			string,
			Record<string, unknown>,
		];
		expect(door).toBe("mcpEvents:unsubscribe");
		expect(wire).toMatchObject({
			url: subscribeParams.delivery.url,
			eventName: "evt.demo",
			argumentsJson: JSON.stringify({ project: "p1" }),
			verifiedActor: { agentId: "agent_7", orgSlug: ORG.orgSlug },
		});
	});

	it("events/poll parses each event's data and passes the clock in", async () => {
		const { backend, call } = adapterOver(SEAT, {
			query: vi.fn(async () => ({
				events: [
					{
						eventId: "e1",
						name: "evt.demo",
						timestamp: "2026-12-01T00:00:00.000Z",
						dataJson: JSON.stringify({ n: 1 }),
						cursor: "c2",
					},
				],
				cursor: "c2",
				hasMore: false,
				truncated: false,
				nextPollMs: 5000,
			})),
		});
		const r = (await call("events/poll", {
			name: "evt.demo",
			arguments: { project: "p1" },
			cursor: null,
			maxEvents: 10,
		})) as { result?: Record<string, unknown> };
		expect(r.result).toMatchObject({
			resultType: "complete",
			cursor: "c2",
			hasMore: false,
			truncated: false,
			events: [
				{ eventId: "e1", name: "evt.demo", data: { n: 1 }, cursor: "c2" },
			],
		});
		const [door, wire] = backend.query.mock.calls[0] as unknown as [
			string,
			Record<string, unknown>,
		];
		expect(door).toBe("mcpEvents:poll");
		expect(typeof wire.nowMs).toBe("number");
		expect(wire.eventName).toBe("evt.demo");
	});

	it("a component refusal reaches the client as its own JSON-RPC code", async () => {
		const { call } = adapterOver(SEAT, {
			mutation: vi.fn(async () => {
				throw new ConvexError({
					code: -32024,
					kind: "Forbidden",
					message: "not authorized to subscribe to this event",
				});
			}),
		});
		const r = (await call("events/subscribe", subscribeParams)) as {
			error?: { code: number; message: string };
		};
		expect(r.error?.code).toBe(-32024);
		expect(r.error?.message).toContain("not authorized");
	});

	it("an RBAC_DENIED from Convex is Forbidden on the wire", async () => {
		const { call } = adapterOver(SEAT, {
			mutation: vi.fn(async () => {
				throw new ConvexError("RBAC_DENIED: no tenant — {}");
			}),
		});
		const r = (await call("events/subscribe", subscribeParams)) as {
			error?: { code: number };
		};
		expect(r.error?.code).toBe(-32024);
	});

	it("a malformed request is InvalidParams and never reaches Convex", async () => {
		const { backend, call } = adapterOver(SEAT);
		const r = (await call("events/subscribe", { name: "evt.demo" })) as {
			error?: { code: number };
		};
		expect(r.error?.code).toBe(-32602);
		expect(backend.mutation).not.toHaveBeenCalled();
	});

	it("a delivery mode other than webhook is Unsupported", async () => {
		const { backend, call } = adapterOver(SEAT);
		const r = (await call("events/subscribe", {
			...subscribeParams,
			delivery: { ...subscribeParams.delivery, mode: "push" },
		})) as { error?: { code: number } };
		expect(r.error?.code).toBe(-32026);
		expect(backend.mutation).not.toHaveBeenCalled();
	});
});
