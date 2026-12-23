/**
 * A signed-in person with no organisation reaches /authorize (task
 * k17brdmy8j5rf03mjnyr625cxd8mk3qe): a browser navigation gets an HTML page
 * (403) saying what to do; every other caller keeps the JSON byte for byte.
 */

import { makeFunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import schema from "../../convex/schema";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { app } from "../server-http.js";
import {
	_setInternalClientForTest,
	sha256Base64Url,
	sha256Hex,
} from "../src/auth.js";
import {
	authorizeUrl,
	HARNESS_ENV,
	type Harness,
	installAuthorizeHarness,
} from "./lib/authorizeHarness.js";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../../convex/**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill") &&
			!path.includes("Backfill") &&
			!path.includes("__tests__") &&
			!path.endsWith(".test.ts"),
	),
);

const SERVICE_ACCOUNT_ID = process.env.CLERK_SERVICE_ACCOUNT_USER_ID as string;
const REDIRECT = 'https://client.example/callback?a="><script>x</script>';
const CLIENT_ID = "client-claude";
const VERIFIER = "authorize-test-verifier-0123456789-0123456789-0123456789";
const HOSTILE_STATE = '"><script>alert(1)</script>';
const BROWSER_ACCEPT =
	"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const JSON_BODY =
	'{"error":"access_denied","error_description":"no-organization"}';

type T = ReturnType<typeof convexTest<typeof schema>>;

function bridge(t: T) {
	return {
		query: (name: string, args: Record<string, unknown>) =>
			t.query(makeFunctionReference<"query">(name) as never, args as never),
		mutation: (name: string, args: Record<string, unknown>) =>
			t.mutation(
				makeFunctionReference<"mutation">(name) as never,
				args as never,
			),
	};
}

let harness: Harness;
let challenge: string;

beforeEach(async () => {
	harness = await installAuthorizeHarness();
	challenge = await sha256Base64Url(VERIFIER);
	const t = convexTest(schema, modules);
	_setInternalClientForTest(
		// biome-ignore lint/suspicious/noExplicitAny: test bridge
		bridge(t.withIdentity({ subject: SERVICE_ACCOUNT_ID })) as any,
	);
	await t.run(async (ctx) => {
		await ctx.db.insert("oauth_clients", {
			clientId: CLIENT_ID,
			clientSecretHash: await sha256Hex("client-secret-raw"),
			redirectUris: [REDIRECT],
			name: "<img src=x onerror=alert(1)>",
			scopeProfile: "tenant-profile",
			createdAt: Date.now(),
			tokenEndpointAuthMethod: "client_secret_basic",
		});
	});
});

afterEach(() => {
	harness.restore();
	_setInternalClientForTest(null);
});

const url = () =>
	authorizeUrl({
		clientId: CLIENT_ID,
		redirectUri: REDIRECT,
		challenge,
		state: HOSTILE_STATE,
	});

async function get(target: string, accept?: string) {
	const sessionToken = await harness.session("user_nobody");
	return await app.request(target, {
		method: "GET",
		redirect: "manual",
		headers: {
			cookie: `__session=${sessionToken}`,
			...(accept ? { accept } : {}),
		},
	});
}

/** The `authorize_state` GET /authorize signs when nobody is signed in yet. */
async function signedCallbackUrl(): Promise<string> {
	const res = await app.request(url(), { redirect: "manual" });
	const signIn = new URL(res.headers.get("location") as string);
	return signIn.searchParams.get("redirect_url") as string;
}

async function assertPage(res: Response) {
	expect(res.status).toBe(403);
	expect(res.headers.get("content-type")).toContain("text/html");
	expect(res.headers.get("cache-control")).toBe("no-store");
	expect(res.headers.get("referrer-policy")).toBe("same-origin");
	const csp = res.headers.get("content-security-policy") ?? "";
	expect(csp).toContain("default-src 'none'");
	expect(csp).toContain("frame-ancestors 'none'");
	const html = await res.text();
	expect(html).toContain("no organisation on VantagePeers Cloud");
	expect(html).toContain("invitation");
	const dashboard = new URL(HARNESS_ENV.AUTHORIZE_SIGN_IN_URL).origin;
	expect(html).toContain(`href="${dashboard}/"`);
	// Nothing the client chose reaches the page unescaped.
	expect(html).not.toContain("<script");
	expect(html).not.toContain("<img");
	const link = html.match(/href="(https:\/\/client\.example[^"]*)"/);
	expect(link).not.toBeNull();
	const back = new URL((link as RegExpMatchArray)[1].replace(/&amp;/g, "&"));
	expect(back.searchParams.get("error")).toBe("access_denied");
	expect(back.searchParams.get("state")).toBe(HOSTILE_STATE);
	expect(back.searchParams.get("iss")).toBeTruthy();
	expect(back.searchParams.get("code")).toBeNull();
}

describe("no organisation: browser navigation", () => {
	it("GET /authorize answers the page", async () => {
		await assertPage(await get(url(), BROWSER_ACCEPT));
	});

	it("GET /authorize/callback answers the page", async () => {
		await assertPage(await get(await signedCallbackUrl(), BROWSER_ACCEPT));
	});
});

describe("no organisation: every other caller keeps the JSON", () => {
	it.each([undefined, "*/*", "application/json"])(
		"Accept %s: GET /authorize and /authorize/callback",
		async (accept) => {
			for (const target of [url(), await signedCallbackUrl()]) {
				const res = await get(target, accept);
				expect(res.status).toBe(403);
				expect(res.headers.get("content-type")).toContain("application/json");
				expect(await res.text()).toBe(JSON_BODY);
			}
		},
	);

	it("another refusal stays JSON for a browser", async () => {
		const res = await get(
			"http://localhost:3000/authorize/callback?authorize_state=forged",
			BROWSER_ACCEPT,
		);
		expect(res.headers.get("content-type")).toContain("application/json");
	});
});
