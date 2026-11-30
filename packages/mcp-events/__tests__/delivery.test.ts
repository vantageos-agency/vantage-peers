/// <reference types="vite/client" />
/**
 * Task k1764xw6f0gt278k1ew4r1nqcn8fjach — [MCP-DIST E1] slice 2, delivery.
 * Outbox processing, retry, the verification handshake, host-profile behaviour
 * and the delivery-time authorize. Requirement ids R.. / X.. / D.. are those of
 * /tmp/sigma-e1-ref/part-events.md. The component is the ROOT of convexTest;
 * the sender runs against it through the same port a Convex action uses. The
 * network is scripted: no test reaches the internet.
 */

import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { Webhook } from "standardwebhooks";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../src/component/schema";
import {
	loadDelivery,
	loadPort,
	type Reply,
	type Recorder,
	type SeenRequest,
	scripted,
} from "./lib/senderFakes";

const modules = import.meta.glob("../src/component/**/*.ts");
const sources = import.meta.glob("../src/**/*.ts", {
	query: "?raw",
	import: "default",
	eager: true,
}) as Record<string, string>;

const mut = (name: string) => makeFunctionReference<"mutation">(name);
const qry = (name: string) => makeFunctionReference<"query">(name);

const upsertDescriptor = mut("descriptors:upsertDescriptor");
const upsertHostProfile = mut("hostProfiles:upsertHostProfile");
const subscribe = mut("subscriptions:subscribe");
const deliveryStatus = qry("subscriptions:deliveryStatus");
const emit = mut("emit:emit");
const registerAuthorize = mut("config:registerAuthorize");
const getAuthorizeHandle = qry("config:getAuthorizeHandle");
const nextRunAt = qry("delivery:nextRunAt");

const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
const SECRET_A = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
const SECRET_B = `whsec_${Buffer.alloc(32, 2).toString("base64")}`;
const SECRET_OLD = `whsec_${Buffer.alloc(32, 3).toString("base64")}`;
const URL_A = "https://hooks.example.com/a";
const schemaJson = JSON.stringify({ type: "object" });
const SIX = [
	"connection_refused",
	"timeout",
	"tls_error",
	"http_4xx",
	"http_5xx",
	"challenge_failed",
];

const fresh = () => convexTest(schema, modules);
type T = ReturnType<typeof fresh>;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(T0);
});
afterEach(() => {
	vi.useRealTimers();
});

function subArgs(over: Record<string, unknown> = {}) {
	return {
		principal: "user_A",
		tenant: "org_1",
		authorized: true,
		url: URL_A,
		eventName: "evt.alpha",
		argumentsJson: JSON.stringify({ project: "p1" }),
		secret: SECRET_A,
		...over,
	};
}

function emitArgs(over: Record<string, unknown> = {}) {
	return {
		tenant: "org_1",
		eventName: "evt.alpha",
		upstreamId: "up_1",
		dataJson: JSON.stringify({ n: 1 }),
		scopeArgsJson: JSON.stringify({ project: "p1" }),
		...over,
	};
}

async function seed(t: T) {
	await t.mutation(upsertDescriptor, {
		name: "evt.alpha",
		description: "alpha",
		delivery: ["poll", "webhook"],
		inputSchemaJson: schemaJson,
		payloadSchemaJson: schemaJson,
		replay: true,
		hostVisibility: [],
	});
}

async function refusal(p: Promise<unknown>): Promise<Record<string, unknown>> {
	try {
		await p;
	} catch (e) {
		if (e instanceof ConvexError) {
			const data: unknown = e.data;
			return (typeof data === "string" ? JSON.parse(data) : data) as Record<string, unknown>;
		}
		throw e;
	}
	throw new Error("expected a refusal, the call succeeded");
}

const kindOf = (req: SeenRequest): string => {
	const body: unknown = JSON.parse(req.bodyText);
	const type = (body as { type?: unknown }).type;
	return typeof type === "string" ? type : "event";
};
const events = (rec: Recorder) => rec.requests.filter((r) => kindOf(r) === "event");
const controls = (rec: Recorder, type: string) => rec.requests.filter((r) => kindOf(r) === type);

/** A receiver that echoes the challenge and answers events with `status`. */
function receiver(
	over: { echo?: boolean; status?: (req: SeenRequest) => number; body?: string } = {},
) {
	return (req: SeenRequest): Reply => {
		const parsed = JSON.parse(req.bodyText) as { type?: string; challenge?: string };
		if (parsed.type === "verification") {
			return {
				status: 200,
				body: JSON.stringify({ challenge: over.echo === false ? "WRONG" : parsed.challenge }),
			};
		}
		return { status: over.status?.(req) ?? 200, body: over.body };
	};
}

const runner = (t: T) => ({
	runMutation: (ref: unknown, args: unknown) =>
		t.mutation(ref as ReturnType<typeof mut>, args as Record<string, unknown>),
	runQuery: (ref: unknown, args: unknown) =>
		t.query(ref as ReturnType<typeof qry>, args as Record<string, unknown>),
});

type RunConfig = Record<string, number>;

async function runAt(
	t: T,
	rec: Recorder,
	now: number,
	opts: { config?: RunConfig; port?: Record<string, unknown> } = {},
) {
	const { runDelivery } = await loadDelivery();
	const { makePort } = await loadPort();
	const port = { ...makePort(runner(t)), ...(opts.port ?? {}) };
	return await runDelivery(port, rec.deps, {
		now,
		limit: 50,
		leaseMs: 60_000,
		config: opts.config,
	});
}

const outboxRows = (t: T) => t.run(async (ctx) => await ctx.db.query("outbox").collect());
const subRows = (t: T) => t.run(async (ctx) => await ctx.db.query("subscriptions").collect());
const key = (over: Record<string, unknown> = {}) => ({
	principal: "user_A",
	url: URL_A,
	eventName: "evt.alpha",
	argumentsJson: JSON.stringify({ project: "p1" }),
	...over,
});

describe("verification handshake (R59-R63, X11)", () => {
	test("a signed verification envelope with a challenge precedes the first event; nothing else is sent first", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs());
		const rec = scripted({ reply: receiver() });
		await runAt(t, rec, T0 + 1000);
		expect(rec.requests.map(kindOf)).toEqual(["verification", "event"]);
		const ver = rec.requests[0];
		const body = JSON.parse(ver.bodyText) as { type: string; challenge: string };
		expect(body.type).toBe("verification");
		expect(body.challenge.length).toBeGreaterThanOrEqual(16);
		expect(() =>
			new Webhook(SECRET_A).verify(ver.bodyText, {
				"webhook-id": ver.headers["webhook-id"],
				"webhook-timestamp": ver.headers["webhook-timestamp"],
				"webhook-signature": ver.headers["webhook-signature"],
			}),
		).not.toThrow();
	});

	test("a fresh challenge every time: single-use, never repeated across verifications", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(subscribe, subArgs({ principal: "user_B", secret: SECRET_B }));
		await t.mutation(emit, emitArgs());
		const rec = scripted({ reply: receiver() });
		await runAt(t, rec, T0 + 1000);
		const challenges = controls(rec, "verification").map(
			(r) => (JSON.parse(r.bodyText) as { challenge: string }).challenge,
		);
		expect(challenges).toHaveLength(2);
		expect(new Set(challenges).size).toBe(2);
		const ids = controls(rec, "verification").map((r) => r.headers["webhook-id"]);
		expect(new Set(ids).size).toBe(2);
	});

	test("a wrong echo means no event reaches the endpoint, and the failure is the category challenge_failed", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs());
		const rec = scripted({ reply: receiver({ echo: false, body: "LEAK-MARKER-RAW-BODY" }) });
		await runAt(t, rec, T0 + 1000);
		expect(events(rec)).toHaveLength(0);
		const status = await t.query(deliveryStatus, { ...key(), nowMs: T0 + 1000 });
		expect(status?.lastError).toBe("challenge_failed");
		const dump = JSON.stringify([await outboxRows(t), await subRows(t)]);
		expect(dump).not.toContain("LEAK-MARKER-RAW-BODY");
		expect(dump).not.toContain("WRONG");
	});

	test("the result is cached per (principal, url): the second event is not preceded by a second handshake", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs({ upstreamId: "up_1" }));
		const rec = scripted({ reply: receiver() });
		await runAt(t, rec, T0 + 1000);
		await t.mutation(emit, emitArgs({ upstreamId: "up_2" }));
		await runAt(t, rec, T0 + 2000);
		expect(controls(rec, "verification")).toHaveLength(1);
		expect(events(rec)).toHaveLength(2);
	});

	test("another principal at the same url is NOT waived by the first one's verification, in both directions (R61)", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(subscribe, subArgs({ principal: "user_B", secret: SECRET_B }));
		await t.mutation(emit, emitArgs());
		// B's endpoint copy answers a wrong challenge; A's is fine. One URL, two principals:
		// the reply depends on which secret signed the envelope.
		const rec = scripted({
			reply: (req) => {
				const parsed = JSON.parse(req.bodyText) as { type?: string; challenge?: string };
				if (parsed.type !== "verification") return { status: 200 };
				let signedByB = false;
				try {
					new Webhook(SECRET_B).verify(req.bodyText, {
						"webhook-id": req.headers["webhook-id"],
						"webhook-timestamp": req.headers["webhook-timestamp"],
						"webhook-signature": req.headers["webhook-signature"],
					});
					signedByB = true;
				} catch {
					signedByB = false;
				}
				return {
					status: 200,
					body: JSON.stringify({ challenge: signedByB ? "WRONG" : parsed.challenge }),
				};
			},
		});
		await runAt(t, rec, T0 + 1000);
		expect(controls(rec, "verification")).toHaveLength(2); // each principal had its own challenge
		const a = await t.query(deliveryStatus, { ...key(), nowMs: T0 + 1000 });
		const b = await t.query(deliveryStatus, { ...key({ principal: "user_B" }), nowMs: T0 + 1000 });
		expect(a?.lastError).toBeNull();
		expect(a?.lastDeliveryAt).not.toBeNull();
		expect(b?.lastError).toBe("challenge_failed");
		expect(b?.lastDeliveryAt).toBeNull();
		expect(events(rec)).toHaveLength(1); // only A's
	});

	test("verifyCallback: a failed challenge raises CallbackEndpointError (-32027) with a category reason and no body", async () => {
		const { verifyCallback } = await loadDelivery();
		const t = fresh();
		const { makePort } = await loadPort();
		const rec = scripted({ reply: receiver({ echo: false, body: "LEAK-MARKER-RAW-BODY" }) });
		const data = await refusal(
			verifyCallback(makePort(runner(t)), rec.deps, {
				principal: "user_A",
				tenant: "org_1",
				url: URL_A,
				secrets: [SECRET_A],
				now: T0,
			}),
		);
		expect(data).toMatchObject({ code: -32027, kind: "CallbackEndpointError", reason: "challenge_failed" });
		expect(JSON.stringify(data)).not.toContain("LEAK-MARKER-RAW-BODY");
		// and a good endpoint verifies and is cached
		const rec2 = scripted({ reply: receiver() });
		await expect(
			verifyCallback(makePort(runner(t)), rec2.deps, {
				principal: "user_A",
				tenant: "org_1",
				url: URL_A,
				secrets: [SECRET_A],
				now: T0,
			}),
		).resolves.toMatchObject({ verified: true });
	});

	test("the echoed challenge is compared in constant time", async () => {
		const { constantTimeEqual } = await import(
			/* @vite-ignore */ "../src/component/lib/constantTime"
		);
		expect(constantTimeEqual("abc", "abc")).toBe(true);
		expect(constantTimeEqual("abc", "abd")).toBe(false);
		expect(constantTimeEqual("abc", "abcd")).toBe(false);
		expect(constantTimeEqual("", "")).toBe(true);
		const verification = sources["../src/component/verification.ts"] ?? "";
		expect(verification).toContain("constantTimeEqual");
		expect(verification).not.toMatch(/challenge[A-Za-z]*\s*===\s*/);
	});
});

describe("signed delivery, retry and bounds (R43-R50, X10)", () => {
	test("an event is delivered signed with the five headers and the occurrence as its body", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs());
		const rec = scripted({ reply: receiver() });
		const summary = await runAt(t, rec, T0 + 1000);
		expect(summary.delivered).toBe(1);
		const ev = events(rec)[0];
		expect(ev.method).toBe("POST");
		expect(ev.headers["content-type"]).toContain("application/json");
		expect(ev.headers["x-mcp-subscription-id"]).toMatch(/^sub_/);
		expect(() =>
			new Webhook(SECRET_A).verify(ev.bodyText, {
				"webhook-id": ev.headers["webhook-id"],
				"webhook-timestamp": ev.headers["webhook-timestamp"],
				"webhook-signature": ev.headers["webhook-signature"],
			}),
		).not.toThrow();
		const body = JSON.parse(ev.bodyText) as Record<string, unknown>;
		expect(body).toMatchObject({ eventId: "up_1", name: "evt.alpha", data: { n: 1 } });
		expect(body.type).toBeUndefined();
		const rows = await outboxRows(t);
		expect(rows[0].status).toBe("delivered");
		expect(ev.headers["webhook-id"]).toBe(rows[0].webhookId);
	});

	test("5xx is retried with exponential backoff; webhook-id kept, timestamp and signature regenerated per attempt (R47)", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs());
		const rec = scripted({ reply: receiver({ status: () => 500 }) });
		const cfg = { baseDelayMs: 1000, maxDelayMs: 60_000, maxAttempts: 5, retryWindowMs: 3_600_000 };
		await runAt(t, rec, T0 + 1000, { config: cfg });
		let row = (await outboxRows(t))[0];
		expect(row).toMatchObject({ status: "pending", attempts: 1, nextAttemptAt: T0 + 1000 + 1000 });
		// not due yet: nothing sent
		const before = rec.requests.length;
		await runAt(t, rec, T0 + 1500, { config: cfg });
		expect(rec.requests.length).toBe(before);
		await runAt(t, rec, T0 + 2000, { config: cfg });
		row = (await outboxRows(t))[0];
		expect(row).toMatchObject({ status: "pending", attempts: 2, nextAttemptAt: T0 + 2000 + 2000 });
		await runAt(t, rec, T0 + 4000, { config: cfg });
		row = (await outboxRows(t))[0];
		expect(row).toMatchObject({ attempts: 3, nextAttemptAt: T0 + 4000 + 4000 });
		const evs = events(rec);
		expect(evs).toHaveLength(3);
		expect(new Set(evs.map((e) => e.headers["webhook-id"])).size).toBe(1);
		expect(new Set(evs.map((e) => e.headers["webhook-signature"])).size).toBe(3);
		expect(new Set(evs.map((e) => e.headers["webhook-timestamp"])).size).toBe(3);
		expect(row.lastError).toBe("http_5xx");
	});

	test("the delay is capped, and so are the attempts: the row ends failed (R48)", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs());
		const rec = scripted({ reply: receiver({ status: () => 503 }) });
		const cfg = { baseDelayMs: 1000, maxDelayMs: 1500, maxAttempts: 3, retryWindowMs: 3_600_000 };
		let now = T0 + 1000;
		await runAt(t, rec, now, { config: cfg });
		now += 1000;
		await runAt(t, rec, now, { config: cfg });
		expect((await outboxRows(t))[0].nextAttemptAt).toBe(now + 1500); // 2000 capped to 1500
		now += 1500;
		await runAt(t, rec, now, { config: cfg });
		const row = (await outboxRows(t))[0];
		expect(row).toMatchObject({ status: "failed", attempts: 3, lastError: "http_5xx" });
		const n = rec.requests.length;
		await runAt(t, rec, now + 1_000_000, { config: cfg });
		expect(rec.requests.length).toBe(n); // never retried again
	});

	test("the elapsed retry window is capped too", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs());
		const rec = scripted({ reply: receiver({ status: () => 500 }) });
		const cfg = { baseDelayMs: 1000, maxDelayMs: 1000, maxAttempts: 100, retryWindowMs: 5000 };
		await runAt(t, rec, T0 + 1000, { config: cfg });
		expect((await outboxRows(t))[0].status).toBe("pending");
		await runAt(t, rec, T0 + 6000, { config: cfg }); // 6000 ms after creation, window is 5000
		expect((await outboxRows(t))[0].status).toBe("failed");
	});

	test("410 deactivates the subscription and is never retried (R49)", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs({ upstreamId: "up_1" }));
		await t.mutation(emit, emitArgs({ upstreamId: "up_2" }));
		const rec = scripted({ reply: receiver({ status: () => 410 }) });
		await runAt(t, rec, T0 + 1000);
		const rows = await outboxRows(t);
		expect(rows.map((r) => r.status).sort()).toEqual(["cancelled", "gone"]);
		const sub = (await subRows(t))[0];
		expect(sub.active).toBe(false);
		expect(sub.secret).toBe("");
		const n = rec.requests.length;
		await runAt(t, rec, T0 + 10_000_000);
		expect(rec.requests.length).toBe(n);
		expect(events(rec)).toHaveLength(1); // the second event was cancelled, not sent
	});

	test("413 is not retried and does not end the subscription (R50)", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs());
		const rec = scripted({ reply: receiver({ status: () => 413 }) });
		await runAt(t, rec, T0 + 1000);
		const row = (await outboxRows(t))[0];
		expect(row).toMatchObject({ status: "failed", attempts: 1, lastError: "http_4xx" });
		expect((await subRows(t))[0].active).toBe(true);
		const n = rec.requests.length;
		await runAt(t, rec, T0 + 10_000_000);
		expect(rec.requests.length).toBe(n);
	});

	test("a body that grew over 262144 bytes is failed without any network, not retried (R50)", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs());
		// the row is under the cap at emit; the final body (with its envelope) is re-checked at send
		await t.run(async (ctx) => {
			const row = (await ctx.db.query("outbox").collect())[0];
			await ctx.db.patch(row._id, { dataJson: JSON.stringify({ blob: "x".repeat(262144) }) });
		});
		const rec = scripted({ reply: receiver() });
		await runAt(t, rec, T0 + 1000);
		expect(events(rec)).toHaveLength(0);
		expect((await outboxRows(t))[0].status).toBe("failed");
	});

	test("lastError is one of the six categories and the endpoint's body is stored nowhere (R54)", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs());
		const rec = scripted({
			reply: receiver({ status: () => 500, body: "LEAK-MARKER-STACKTRACE" }),
		});
		await runAt(t, rec, T0 + 1000);
		const row = (await outboxRows(t))[0];
		expect(SIX).toContain(row.lastError);
		const status = await t.query(deliveryStatus, { ...key(), nowMs: T0 + 1000 });
		expect(SIX).toContain(status?.lastError);
		expect(JSON.stringify([await outboxRows(t), await subRows(t), status])).not.toContain(
			"LEAK-MARKER-STACKTRACE",
		);
	});

	test("a target that resolves to the cloud-metadata address at delivery time is refused: no request, no retry", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs());
		const rec = scripted({
			dns: { "hooks.example.com": [{ address: "169.254.169.254", family: 4 }] },
			reply: receiver(),
		});
		await runAt(t, rec, T0 + 1000);
		expect(rec.requests).toHaveLength(0);
		const row = (await outboxRows(t))[0];
		expect(row.status).toBe("failed");
		expect(SIX).toContain(row.lastError);
	});

	test("sustained failure over a sample suspends delivery, a small share of failures does not (X15)", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		const cfg = {
			suspendSample: 10,
			suspendMinSample: 10,
			suspendFailureRate: 0.8,
			maxAttempts: 50,
			baseDelayMs: 1000,
			maxDelayMs: 1000,
			retryWindowMs: 3_600_000,
		};
		// 3 failures among 10 outcomes: rate 0.3, not suspended
		for (let i = 0; i < 10; i++) await t.mutation(emit, emitArgs({ upstreamId: `ok_${i}` }));
		const mixed = scripted({
			reply: receiver({ status: (req) => (/"eventId":"ok_[012]"/.test(req.bodyText) ? 500 : 200) }),
		});
		await runAt(t, mixed, T0 + 1000, { config: cfg });
		let status = await t.query(deliveryStatus, { ...key(), nowMs: T0 + 1000 });
		expect(status).toMatchObject({ active: true, throttled: false });
		// then 10 straight failures: rate over the sample is 1.0, suspended
		const bad = scripted({ reply: receiver({ status: () => 500 }) });
		for (let i = 0; i < 10; i++) await t.mutation(emit, emitArgs({ upstreamId: `bad_${i}` }));
		await runAt(t, bad, T0 + 100_000, { config: cfg });
		status = await t.query(deliveryStatus, { ...key(), nowMs: T0 + 100_000 });
		expect(status).toMatchObject({ active: false, throttled: true });
		expect(status?.lastError).toBe("http_5xx");
		// suspended: due rows are no longer sent
		const n = bad.requests.length;
		await runAt(t, bad, T0 + 900_000, { config: cfg });
		expect(bad.requests.length).toBe(n);
		// a successful refresh reactivates it
		await t.mutation(subscribe, subArgs());
		status = await t.query(deliveryStatus, { ...key(), nowMs: T0 + 100_000 });
		expect(status).toMatchObject({ active: true, throttled: false });
	});

	test("an expired lease (a crashed sender) is claimed again; a live lease is not", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs());
		const claim = makeFunctionReference<"mutation">("delivery:claim");
		const first = await t.mutation(claim, { nowMs: T0 + 1000, limit: 10, leaseMs: 60_000 });
		expect(first).toHaveLength(1);
		expect(await t.mutation(claim, { nowMs: T0 + 2000, limit: 10, leaseMs: 60_000 })).toHaveLength(0);
		expect(await t.mutation(claim, { nowMs: T0 + 62_000, limit: 10, leaseMs: 60_000 })).toHaveLength(1);
	});

	test("nextRunAt names the earliest due time, and null when nothing is waiting", async () => {
		const t = fresh();
		await seed(t);
		expect(await t.query(nextRunAt, { nowMs: T0 })).toBeNull();
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs());
		expect(await t.query(nextRunAt, { nowMs: T0 })).toBe(T0);
	});
});

describe("host profiles: control envelopes (D06, X16)", () => {
	async function profiles(t: T) {
		await t.mutation(upsertHostProfile, {
			hostClass: "chatgpt",
			webhookIdMode: "eventId",
			controlEnvelopes: false,
			errorCodeSet: "final",
		});
		await t.mutation(upsertHostProfile, {
			hostClass: "other",
			webhookIdMode: "message",
			controlEnvelopes: true,
			errorCodeSet: "final",
		});
	}
	const denyAll = { authorize: async () => false };

	test("ChatGPT profile: a revoked subscription simply stops, nothing is posted, and it is ended (D06)", async () => {
		const t = fresh();
		await seed(t);
		await profiles(t);
		await t.mutation(subscribe, subArgs({ hostClass: "chatgpt" }));
		await t.mutation(emit, emitArgs());
		const rec = scripted({ reply: receiver() });
		await runAt(t, rec, T0 + 1000, { port: denyAll });
		expect(rec.requests).toHaveLength(0);
		expect((await subRows(t))[0].active).toBe(false);
	});

	test("ChatGPT profile: after the end, the next refresh fails as Forbidden while the cause still applies, and succeeds once it does not", async () => {
		const t = fresh();
		await seed(t);
		await profiles(t);
		await t.mutation(subscribe, subArgs({ hostClass: "chatgpt" }));
		await t.mutation(emit, emitArgs());
		const rec = scripted({ reply: receiver() });
		await runAt(t, rec, T0 + 1000, { port: denyAll });
		const data = await refusal(
			t.mutation(subscribe, subArgs({ hostClass: "chatgpt", authorized: false })),
		);
		expect(data).toMatchObject({ code: -32024, kind: "Forbidden" });
		await expect(
			t.mutation(subscribe, subArgs({ hostClass: "chatgpt", authorized: true })),
		).resolves.toMatchObject({ created: false });
	});

	test("ChatGPT profile: a given-up delivery is followed by NO gap envelope, only later events", async () => {
		const t = fresh();
		await seed(t);
		await profiles(t);
		await t.mutation(subscribe, subArgs({ hostClass: "chatgpt" }));
		await t.mutation(emit, emitArgs({ upstreamId: "lost" }));
		const cfg = { maxAttempts: 1, baseDelayMs: 1000, maxDelayMs: 1000, retryWindowMs: 3_600_000 };
		const down = scripted({ reply: receiver({ status: () => 500 }) });
		await runAt(t, down, T0 + 1000, { config: cfg });
		expect((await outboxRows(t))[0].status).toBe("failed");
		await t.mutation(emit, emitArgs({ upstreamId: "later" }));
		const up = scripted({ reply: receiver() });
		await runAt(t, up, T0 + 5000, { config: cfg });
		expect(controls(up, "gap")).toHaveLength(0);
		expect(controls(up, "terminated")).toHaveLength(0);
		expect(events(up)).toHaveLength(1);
		// webhook-id is the eventId under this profile (D04)
		expect(events(up)[0].headers["webhook-id"]).toBe("later");
	});

	test("a profile that takes control envelopes gets a signed terminated envelope when revoked, then the subscription ends", async () => {
		const t = fresh();
		await seed(t);
		await profiles(t);
		await t.mutation(subscribe, subArgs({ hostClass: "other" }));
		await t.mutation(emit, emitArgs());
		// verify first (a revoked check happens before any delivery, so verify through a granted run)
		const granted = scripted({ reply: receiver() });
		await runAt(t, granted, T0 + 500);
		await t.mutation(emit, emitArgs({ upstreamId: "up_2" }));
		const rec = scripted({ reply: receiver() });
		await runAt(t, rec, T0 + 1000, { port: denyAll });
		const term = controls(rec, "terminated");
		expect(term).toHaveLength(1);
		expect(events(rec)).toHaveLength(0);
		expect(JSON.parse(term[0].bodyText)).toMatchObject({ type: "terminated", reason: "revoked" });
		expect(() =>
			new Webhook(SECRET_A).verify(term[0].bodyText, {
				"webhook-id": term[0].headers["webhook-id"],
				"webhook-timestamp": term[0].headers["webhook-timestamp"],
				"webhook-signature": term[0].headers["webhook-signature"],
			}),
		).not.toThrow();
		expect((await subRows(t))[0].active).toBe(false);
	});

	test("a profile that takes control envelopes gets a signed gap envelope before the next event after a give-up", async () => {
		const t = fresh();
		await seed(t);
		await profiles(t);
		await t.mutation(subscribe, subArgs({ hostClass: "other" }));
		await t.mutation(emit, emitArgs({ upstreamId: "lost" }));
		const cfg = { maxAttempts: 1, baseDelayMs: 1000, maxDelayMs: 1000, retryWindowMs: 3_600_000 };
		const down = scripted({ reply: receiver({ status: () => 500 }) });
		await runAt(t, down, T0 + 1000, { config: cfg });
		await t.mutation(emit, emitArgs({ upstreamId: "later" }));
		const up = scripted({ reply: receiver() });
		await runAt(t, up, T0 + 5000, { config: cfg });
		expect(up.requests.map(kindOf)).toEqual(["gap", "event"]);
		const gap = up.requests[0];
		expect(JSON.parse(gap.bodyText)).toMatchObject({ type: "gap" });
		expect(() =>
			new Webhook(SECRET_A).verify(gap.bodyText, {
				"webhook-id": gap.headers["webhook-id"],
				"webhook-timestamp": gap.headers["webhook-timestamp"],
				"webhook-signature": gap.headers["webhook-signature"],
			}),
		).not.toThrow();
		// sent once, not before every later event
		await t.mutation(emit, emitArgs({ upstreamId: "later2" }));
		await runAt(t, up, T0 + 6000, { config: cfg });
		expect(controls(up, "gap")).toHaveLength(1);
	});
});

describe("delivery-time authorize (R67, R68, X17)", () => {
	test("a revoked principal gets nothing, not even a verification request, and the subscription ends", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs());
		const rec = scripted({ reply: receiver() });
		const authorize = vi.fn(async () => false);
		await runAt(t, rec, T0 + 1000, { port: { authorize } });
		expect(authorize).toHaveBeenCalledTimes(1);
		expect(rec.requests.filter((r) => kindOf(r) !== "terminated")).toHaveLength(0);
		expect((await subRows(t))[0].active).toBe(false);
		expect((await outboxRows(t))[0].status).toBe("cancelled");
	});

	test("authorize receives the verified principal, tenant and subscription, and runs before each delivery", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs({ upstreamId: "up_1" }));
		await t.mutation(emit, emitArgs({ upstreamId: "up_2" }));
		const rec = scripted({ reply: receiver() });
		const authorize = vi.fn(async () => true);
		await runAt(t, rec, T0 + 1000, { port: { authorize } });
		expect(authorize).toHaveBeenCalledTimes(2);
		expect(authorize.mock.calls[0]).toEqual([
			expect.objectContaining({
				principal: "user_A",
				tenant: "org_1",
				eventName: "evt.alpha",
				argumentsJson: JSON.stringify({ project: "p1" }),
			}),
		]);
	});

	test("a failing authorize is a deny for this round, never an implicit allow, and does not end the subscription", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs());
		const rec = scripted({ reply: receiver() });
		const authorize = vi.fn(async () => {
			throw new Error("host lookup failed");
		});
		await runAt(t, rec, T0 + 1000, { port: { authorize } });
		expect(rec.requests).toHaveLength(0);
		expect((await subRows(t))[0].active).toBe(true);
		const row = (await outboxRows(t))[0];
		expect(row.status).toBe("pending");
		expect(row.attempts).toBe(1);
	});

	test("two principals: revoking A delivers nothing to A and everything to B, and A's end does not touch B", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(subscribe, subArgs({ principal: "user_B", secret: SECRET_B, url: "https://hooks.example.com/b" }));
		await t.mutation(emit, emitArgs());
		const rec = scripted({ reply: receiver() });
		const authorize = vi.fn(async (row: { principal: string }) => row.principal === "user_B");
		await runAt(t, rec, T0 + 1000, { port: { authorize } });
		const subs = await subRows(t);
		expect(subs.find((s) => s.principal === "user_A")?.active).toBe(false);
		expect(subs.find((s) => s.principal === "user_B")?.active).toBe(true);
		expect(events(rec)).toHaveLength(1);
		expect(events(rec)[0].hostname).toBe("hooks.example.com");
		expect(events(rec)[0].path).toBe("/b");
	});

	test("a claimed row with no signing secret (unsubscribed after queueing) is released, nothing is posted for it, and the next row in the run is still delivered", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(
			subscribe,
			subArgs({
				principal: "user_B",
				secret: SECRET_B,
				url: "https://hooks.example.com/b",
			}),
		);
		await t.mutation(emit, emitArgs());
		const subs = await subRows(t);
		const subA = subs.find((s) => s.principal === "user_A")?.subscriptionId;
		expect(subA).toBeDefined();
		const { makePort } = await loadPort();
		const base = makePort(runner(t));
		const secrets = vi.fn(async (subscriptionId: string, nowMs: number) =>
			subscriptionId === subA ? [] : await base.secrets(subscriptionId, nowMs),
		);
		const rec = scripted({ reply: receiver() });
		const summary = await runAt(t, rec, T0 + 1000, { port: { secrets } });
		expect(summary.claimed).toBe(2);
		expect(summary.delivered).toBe(1);
		// nothing was posted for the row without a secret, the other row went out
		expect(rec.requests.filter((r) => r.path === "/a")).toHaveLength(0);
		expect(events(rec)).toHaveLength(1);
		expect(events(rec)[0].path).toBe("/b");
		const rows = await outboxRows(t);
		const rowA = rows.find((r) => r.principal === "user_A");
		const rowB = rows.find((r) => r.principal === "user_B");
		// released: back to pending, no lease, not counted as a failed attempt
		expect(rowA?.status).toBe("pending");
		expect(rowB?.status).toBe("delivered");
	});

	test("the host registers one function handle in the component; the delivery path calls it before each delivery", async () => {
		const t = fresh();
		await seed(t);
		expect(await t.query(getAuthorizeHandle, {})).toBeNull();
		await t.mutation(registerAuthorize, { handle: "function://host/authorize" });
		expect(await t.query(getAuthorizeHandle, {})).toBe("function://host/authorize");
		// replaced, not duplicated
		await t.mutation(registerAuthorize, { handle: "function://host/authorize2" });
		expect(await t.query(getAuthorizeHandle, {})).toBe("function://host/authorize2");
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs());
		const { makePort } = await loadPort();
		const calls: unknown[] = [];
		const base = runner(t);
		const port = makePort({
			runMutation: base.runMutation,
			runQuery: async (ref: unknown, args: unknown) => {
				if (typeof ref === "string") {
					calls.push([ref, args]);
					return false; // the host's authorize says no
				}
				return await base.runQuery(ref, args);
			},
		});
		const rec = scripted({ reply: receiver() });
		const { runDelivery } = await loadDelivery();
		await runDelivery(port, rec.deps, { now: T0 + 1000, limit: 10, leaseMs: 60_000 });
		expect(calls).toHaveLength(1);
		expect(calls[0]).toEqual([
			"function://host/authorize2",
			expect.objectContaining({ principal: "user_A", tenant: "org_1" }),
		]);
		expect(events(rec)).toHaveLength(0);
	});
});

describe("isolation of delivery state between principals (R15, R61)", () => {
	test("A's failing endpoint changes nothing in B's status, and B cannot read A's, both directions", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(subscribe, subArgs({ principal: "user_B", secret: SECRET_B, url: "https://hooks.example.com/b" }));
		await t.mutation(emit, emitArgs());
		const rec = scripted({
			reply: (req) =>
				req.path === "/a" && kindOf(req) === "event" ? { status: 500 } : receiver()(req),
		});
		await runAt(t, rec, T0 + 1000);
		const a = await t.query(deliveryStatus, { ...key(), nowMs: T0 + 1000 });
		const b = await t.query(deliveryStatus, {
			...key({ principal: "user_B", url: "https://hooks.example.com/b" }),
			nowMs: T0 + 1000,
		});
		expect(a).toMatchObject({ lastError: "http_5xx", lastDeliveryAt: null });
		expect(b).toMatchObject({ lastError: null });
		expect(b?.lastDeliveryAt).not.toBeNull();
		// the key is the caller's: B asking for A's key reads nothing
		expect(await t.query(deliveryStatus, { ...key({ principal: "user_B" }), nowMs: T0 + 1000 })).toBeNull();
		expect(await t.query(deliveryStatus, { ...key({ principal: "user_A", url: "https://hooks.example.com/b" }), nowMs: T0 + 1000 })).toBeNull();
	});

	test("the signing secret of one subscription never signs another's delivery", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		await t.mutation(subscribe, subArgs({ principal: "user_B", secret: SECRET_B, url: "https://hooks.example.com/b" }));
		await t.mutation(emit, emitArgs());
		const rec = scripted({ reply: receiver() });
		await runAt(t, rec, T0 + 1000);
		for (const ev of events(rec)) {
			const secret = ev.path === "/a" ? SECRET_A : SECRET_B;
			const other = ev.path === "/a" ? SECRET_B : SECRET_A;
			const h = {
				"webhook-id": ev.headers["webhook-id"],
				"webhook-timestamp": ev.headers["webhook-timestamp"],
				"webhook-signature": ev.headers["webhook-signature"],
			};
			expect(() => new Webhook(secret).verify(ev.bodyText, h)).not.toThrow();
			expect(() => new Webhook(other).verify(ev.bodyText, h)).toThrow();
		}
		expect(events(rec)).toHaveLength(2);
	});

	test("during the rotation grace, deliveries carry both signatures (R40)", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs({ secret: SECRET_OLD }));
		await t.mutation(subscribe, subArgs({ secret: SECRET_A })); // rotate
		await t.mutation(emit, emitArgs());
		const rec = scripted({ reply: receiver() });
		await runAt(t, rec, T0 + 1000);
		const ev = events(rec)[0];
		expect(ev.headers["webhook-signature"].split(" ")).toHaveLength(2);
		const h = {
			"webhook-id": ev.headers["webhook-id"],
			"webhook-timestamp": ev.headers["webhook-timestamp"],
			"webhook-signature": ev.headers["webhook-signature"],
		};
		expect(() => new Webhook(SECRET_OLD).verify(ev.bodyText, h)).not.toThrow();
		expect(() => new Webhook(SECRET_A).verify(ev.bodyText, h)).not.toThrow();
	});
});
