/// <reference types="vite/client" />
/**
 * Task k1764xw6f0gt278k1ew4r1nqcn8fjach — [MCP-DIST E1] slice 2, the signer and
 * the SSRF-safe POST sender. Requirement ids R.. are those of
 * /tmp/sigma-e1-ref/part-events.md section 1 (SEP-3415, ext-events @ c77b8439).
 *
 * The signature is proved against the OFFICIAL Standard Webhooks test vector
 * and against the `standardwebhooks` library mcp-doctor's receiver probe
 * (ER-g, eventsReady.ts:1063) verifies with. No test reaches the internet.
 */

import { Webhook } from "standardwebhooks";
import { describe, expect, test } from "vitest";
import {
	loadSender,
	loadSign,
	PUBLIC_IP,
	scripted,
} from "./lib/senderFakes";

// The Standard Webhooks specification's own vector.
const VECTOR = {
	secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
	id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
	timestamp: 1614265330,
	body: '{"test": 2432232314}',
	signature: "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
};

const SECRET_A = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
const SECRET_B = `whsec_${Buffer.alloc(32, 2).toString("base64")}`;
const URL_OK = "https://hooks.example.com/mcp/events";

describe("Standard Webhooks signing (R43, R46, R47, R40, X08)", () => {
	test("reproduces the official test vector byte for byte", async () => {
		const { signWebhook } = await loadSign();
		const sig = await signWebhook({
			id: VECTOR.id,
			timestamp: VECTOR.timestamp,
			body: VECTOR.body,
			secret: VECTOR.secret,
		});
		expect(sig).toBe(VECTOR.signature);
	});

	test("a signature verifies with the standardwebhooks library (mcp-doctor's oracle)", async () => {
		const { signWebhook } = await loadSign();
		const ts = Math.floor(Date.now() / 1000);
		const body = JSON.stringify({ eventId: "e1", name: "evt", data: { n: 1 } });
		const sig = await signWebhook({ id: "msg_1", timestamp: ts, body, secret: SECRET_A });
		const headers = {
			"webhook-id": "msg_1",
			"webhook-timestamp": String(ts),
			"webhook-signature": sig,
		};
		expect(() => new Webhook(SECRET_A).verify(body, headers)).not.toThrow();
	});

	test("one changed byte in the body, id, timestamp or secret fails verification", async () => {
		const { signWebhook } = await loadSign();
		const ts = Math.floor(Date.now() / 1000);
		const body = '{"a":1}';
		const sig = await signWebhook({ id: "msg_1", timestamp: ts, body, secret: SECRET_A });
		const ok = {
			"webhook-id": "msg_1",
			"webhook-timestamp": String(ts),
			"webhook-signature": sig,
		};
		expect(() => new Webhook(SECRET_A).verify(body, ok)).not.toThrow();
		expect(() => new Webhook(SECRET_A).verify('{"a":2}', ok)).toThrow();
		expect(() => new Webhook(SECRET_A).verify(body, { ...ok, "webhook-id": "msg_2" })).toThrow();
		expect(() =>
			new Webhook(SECRET_A).verify(body, { ...ok, "webhook-timestamp": String(ts + 1) }),
		).toThrow();
		expect(() => new Webhook(SECRET_B).verify(body, ok)).toThrow();
	});

	test("two secrets during the rotation grace give two space-separated signatures, each valid (R40)", async () => {
		const { signWebhook } = await loadSign();
		const ts = Math.floor(Date.now() / 1000);
		const body = '{"a":1}';
		const sig = await signWebhook({
			id: "msg_1",
			timestamp: ts,
			body,
			secret: [SECRET_B, SECRET_A],
		});
		const parts = sig.split(" ");
		expect(parts).toHaveLength(2);
		expect(parts.every((p) => p.startsWith("v1,"))).toBe(true);
		const base = { "webhook-id": "msg_1", "webhook-timestamp": String(ts) };
		// a receiver holding only the OLD secret and one holding only the NEW one both verify
		expect(() =>
			new Webhook(SECRET_A).verify(body, { ...base, "webhook-signature": sig }),
		).not.toThrow();
		expect(() =>
			new Webhook(SECRET_B).verify(body, { ...base, "webhook-signature": sig }),
		).not.toThrow();
	});

	test("no secret at all is refused, never an empty signature", async () => {
		const { signWebhook } = await loadSign();
		await expect(
			signWebhook({ id: "m", timestamp: 1, body: "{}", secret: [] }),
		).rejects.toThrow();
	});
});

describe("SSRF-safe POST (R57, R58, R50)", () => {
	async function send(
		script: Parameters<typeof scripted>[0],
		over: { url?: string; body?: string } = {},
	) {
		const { postWebhook } = await loadSender();
		const rec = scripted(script);
		const out = await postWebhook(
			{
				url: over.url ?? URL_OK,
				body: over.body ?? '{"eventId":"e1"}',
				headers: { "webhook-id": "msg_1" },
			},
			rec.deps,
		);
		return { rec, out };
	}

	test("a public target is POSTed to the validated address, with the hostname as Host and SNI name", async () => {
		const { rec, out } = await send({});
		expect(out).toMatchObject({ ok: true, status: 200 });
		expect(rec.requests).toHaveLength(1);
		expect(rec.requests[0]).toMatchObject({
			hostname: "hooks.example.com",
			ip: PUBLIC_IP,
			port: 443,
			method: "POST",
			path: "/mcp/events",
		});
		expect(rec.requests[0].bodyText).toBe('{"eventId":"e1"}');
		expect(rec.requests[0].headers["webhook-id"]).toBe("msg_1");
		expect(rec.dnsQueries).toEqual(["hooks.example.com"]);
	});

	const blocked: [string, string][] = [
		["loopback", "127.0.0.1"],
		["private 10/8", "10.1.2.3"],
		["private 192.168/16", "192.168.1.1"],
		["link-local", "169.254.1.1"],
		["cloud metadata", "169.254.169.254"],
		["IPv6 loopback", "::1"],
		["IPv6 unique-local (fd00:ec2::254)", "fd00:ec2::254"],
		["IPv6 link-local", "fe80::1"],
		["IPv4-mapped IPv6", "::ffff:127.0.0.1"],
	];
	for (const [label, ip] of blocked) {
		test(`a host resolving to ${label} (${ip}) is refused at delivery time, no request made`, async () => {
			const { rec, out } = await send({
				dns: { "hooks.example.com": [{ address: ip, family: ip.includes(":") ? 6 : 4 }] },
			});
			expect(out).toMatchObject({ ok: false, retryable: false });
			expect(rec.requests).toHaveLength(0);
		});
	}

	test("one internal address among public ones refuses the whole host (rebinding)", async () => {
		const { rec, out } = await send({
			dns: {
				"hooks.example.com": [
					{ address: PUBLIC_IP, family: 4 },
					{ address: "10.0.0.5", family: 4 },
				],
			},
		});
		expect(out).toMatchObject({ ok: false, retryable: false });
		expect(rec.requests).toHaveLength(0);
	});

	test("the address is resolved once and the connection goes to that address", async () => {
		const { rec } = await send({
			dns: { "hooks.example.com": [{ address: PUBLIC_IP, family: 4 }] },
		});
		expect(rec.dnsQueries).toHaveLength(1);
		expect(rec.requests[0].ip).toBe(PUBLIC_IP);
	});

	const refusedUrls = [
		"http://hooks.example.com/x",
		"https://user:pw@hooks.example.com/x",
		"https://127.0.0.1/x",
		"https://169.254.169.254/latest/meta-data",
		"https://[::1]/x",
		"https://hooks.example.com/x#frag",
		"https://localhost/x",
		"not a url",
	];
	for (const url of refusedUrls) {
		test(`the URL ${url} is refused before any DNS or network`, async () => {
			const { rec, out } = await send({}, { url });
			expect(out).toMatchObject({ ok: false, retryable: false });
			expect(rec.dnsQueries).toHaveLength(0);
			expect(rec.requests).toHaveLength(0);
		});
	}

	test("a redirect is not followed and is a failure of that delivery (R58)", async () => {
		const { rec, out } = await send({
			reply: () => ({ status: 302, headers: { location: "https://169.254.169.254/" } }),
		});
		expect(rec.requests).toHaveLength(1); // only the original; the Location was never fetched
		expect(rec.dnsQueries).toEqual(["hooks.example.com"]);
		expect(out).toMatchObject({ ok: false, retryable: false });
	});

	test("a body over 262144 bytes is refused before the network (R50)", async () => {
		const { rec, out } = await send({}, { body: "x".repeat(262145) });
		expect(out).toMatchObject({ ok: false, retryable: false, tooLarge: true });
		expect(rec.requests).toHaveLength(0);
		expect(rec.dnsQueries).toHaveLength(0);
	});

	test("a body of exactly 262144 bytes is sent", async () => {
		const { rec, out } = await send({}, { body: "x".repeat(262144) });
		expect(out.ok).toBe(true);
		expect(rec.requests).toHaveLength(1);
	});

	test("410 is gone and never retried (R49)", async () => {
		const { out } = await send({ reply: () => ({ status: 410 }) });
		expect(out).toMatchObject({ ok: false, retryable: false, gone: true, category: "http_4xx" });
	});

	test("413 is not retried (R50)", async () => {
		const { out } = await send({ reply: () => ({ status: 413 }) });
		expect(out).toMatchObject({ ok: false, retryable: false, category: "http_4xx" });
		expect((out as { gone?: boolean }).gone).not.toBe(true);
	});

	test("5xx and 429 are retryable; another 4xx is not (R48)", async () => {
		expect((await send({ reply: () => ({ status: 500 }) })).out).toMatchObject({
			ok: false,
			retryable: true,
			category: "http_5xx",
		});
		expect((await send({ reply: () => ({ status: 429 }) })).out).toMatchObject({
			ok: false,
			retryable: true,
			category: "http_4xx",
		});
		expect((await send({ reply: () => ({ status: 404 }) })).out).toMatchObject({
			ok: false,
			retryable: false,
			category: "http_4xx",
		});
	});

	test("a transport failure is a category, never the raw error text (R54)", async () => {
		const refused = (
			await send({ reply: () => ({ fail: { message: "connect ECONNREFUSED SECRET-INTERNAL", code: "ECONNREFUSED" } }) })
		).out;
		expect(refused).toMatchObject({ ok: false, retryable: true, category: "connection_refused" });
		const tls = (
			await send({ reply: () => ({ fail: { message: "self signed", code: "DEPTH_ZERO_SELF_SIGNED_CERT" } }) })
		).out;
		expect(tls).toMatchObject({ ok: false, category: "tls_error" });
		const timeout = (await send({ reply: () => ({ hang: true }), timeoutMs: 30 })).out;
		expect(timeout).toMatchObject({ ok: false, retryable: true, category: "timeout" });
		expect(JSON.stringify([refused, tls, timeout])).not.toContain("SECRET-INTERNAL");
	});

	test("the peer's response body is never read for an event delivery", async () => {
		const { rec, out } = await send({
			reply: () => ({ status: 500, body: "LEAK-MARKER internal stack trace" }),
		});
		expect(JSON.stringify(out)).not.toContain("LEAK-MARKER");
		expect(rec.destroyed).toBeGreaterThan(0);
	});
});
