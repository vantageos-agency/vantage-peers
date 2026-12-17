/**
 * OpenAI apps domain-verification file.
 * VantagePeers Cloud MCP server (HTTP entry). Task k17d3m7e6w9at9ad6tw3271x8x8fks97.
 *
 * OpenAI's app review fetches `/.well-known/openai-apps-challenge` on the
 * server origin. The token is a per-deployment value read from
 * OPENAI_APPS_CHALLENGE at request time. Public route: no credential needed.
 * Runs through the real Hono app, in-process.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { app } from "../server-http.js";

const PATH = "/.well-known/openai-apps-challenge";
const HOST = "mcp.example.test";
const TOKEN = "oa-challenge-Zk3_9-abc.DEF";

function get(path = PATH): Promise<Response> {
	return Promise.resolve(
		app.fetch(
			new Request(`http://${HOST}${path}`, {
				headers: { host: HOST, "x-forwarded-proto": "https" },
			}),
		),
	);
}

let saved: string | undefined;
beforeEach(() => {
	saved = process.env.OPENAI_APPS_CHALLENGE;
});
afterEach(() => {
	if (saved === undefined) delete process.env.OPENAI_APPS_CHALLENGE;
	else process.env.OPENAI_APPS_CHALLENGE = saved;
});

describe("/.well-known/openai-apps-challenge", () => {
	it("env set: 200, text/plain, the token exactly, no-store, no credential sent", async () => {
		process.env.OPENAI_APPS_CHALLENGE = TOKEN;
		const res = await get();
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
		expect(res.headers.get("cache-control")).toBe("no-store");
		expect(await res.text()).toBe(TOKEN);
	});

	it("reads the variable at request time, not at import", async () => {
		process.env.OPENAI_APPS_CHALLENGE = "first";
		expect(await (await get()).text()).toBe("first");
		process.env.OPENAI_APPS_CHALLENGE = "second";
		expect(await (await get()).text()).toBe("second");
	});

	it("env padded with whitespace: body is the trimmed token", async () => {
		process.env.OPENAI_APPS_CHALLENGE = `  ${TOKEN}\n`;
		const res = await get();
		expect(res.status).toBe(200);
		expect(await res.text()).toBe(TOKEN);
	});

	it("env unset: 404 with a generic body", async () => {
		delete process.env.OPENAI_APPS_CHALLENGE;
		const res = await get();
		expect(res.status).toBe(404);
		expect((await res.text()).toLowerCase()).not.toContain("openai");
	});

	it("env empty: 404", async () => {
		process.env.OPENAI_APPS_CHALLENGE = "";
		expect((await get()).status).toBe(404);
	});

	it("env whitespace-only: 404", async () => {
		process.env.OPENAI_APPS_CHALLENGE = " \t\n ";
		expect((await get()).status).toBe(404);
	});

	it("404 body is identical for unset and empty (existence not revealed)", async () => {
		delete process.env.OPENAI_APPS_CHALLENGE;
		const a = await (await get()).text();
		process.env.OPENAI_APPS_CHALLENGE = "  ";
		const b = await (await get()).text();
		expect(a).toBe(b);
	});
});
