/**
 * clerk-jwt-audience-empty-env — CLERK_JWT_AUDIENCE set to "" means the default
 * ("convex"), never "any audience".
 *
 * jose skips the `aud` comparison when the expected audience is an empty
 * string, so an empty setting would accept a Clerk token minted for any other
 * audience. Task k174eb24mbd8d53wpv83bnchhs8hfhk0, review of PR #1919.
 *
 * The constant is read when src/auth.ts loads, so this lives in its own file
 * and sets the environment in vi.hoisted, which runs before the imports. Same
 * harness as clerk-jwt-audience-binding.test.ts: real jose verification with a
 * local key, and a stubbed JWKS response.
 */

import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

const { CLERK_DOMAIN } = vi.hoisted(() => {
	const domain = "https://clerk.empty-audience.example.test";
	process.env.CLERK_DOMAIN = domain;
	process.env.CLERK_JWT_AUDIENCE = "";
	return { CLERK_DOMAIN: domain };
});

import { app } from "../server-http.js";
import { _setInternalClientForTest } from "../src/auth.js";

const KID = "test-key-1";
const ORG_ID = "org_empty_audience";

let privateKey: CryptoKey;
/** Org ids looked up: only a token that passed Clerk verification gets there. */
let orgLookups: unknown[] = [];

function mint(aud: string): Promise<string> {
	return new SignJWT({ org_id: ORG_ID })
		.setProtectedHeader({ alg: "RS256", kid: KID })
		.setIssuer(CLERK_DOMAIN)
		.setSubject("user_123")
		.setAudience(aud)
		.setIssuedAt()
		.setExpirationTime("1h")
		.sign(privateKey);
}

async function callMcp(token: string): Promise<Response> {
	return app.request("http://localhost/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }),
	});
}

describe('Clerk JWT audience with CLERK_JWT_AUDIENCE=""', () => {
	beforeAll(async () => {
		const pair = await generateKeyPair("RS256");
		privateKey = pair.privateKey;
		const jwk = {
			...(await exportJWK(pair.publicKey)),
			kid: KID,
			alg: "RS256",
			use: "sig",
		};
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = String(input);
				if (url === `${CLERK_DOMAIN}/.well-known/jwks.json`) {
					return Response.json({ keys: [jwk] });
				}
				throw new Error(`unmocked fetch: ${url}`);
			}),
		);
	});

	beforeEach(() => {
		orgLookups = [];
		_setInternalClientForTest({
			query: async (name: string, args: unknown) => {
				if (name === "oauth:getAccessTokenByHash") return null;
				if (name === "clientOrgMapping:getByClerkOrgId") {
					orgLookups.push(args);
					return null;
				}
				throw new Error(`unmocked query: ${name}`);
			},
			mutation: async (name: string) => {
				throw new Error(`unmocked mutation: ${name}`);
			},
			// biome-ignore lint/suspicious/noExplicitAny: test fake
		} as any);
	});

	afterAll(() => {
		vi.unstubAllGlobals();
	});

	it("block: a token signed for another audience is refused as an invalid bearer", async () => {
		const res = await callMcp(await mint("someone-else"));
		expect(orgLookups).toEqual([]);
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "Invalid bearer token" });
	});

	it('pass: a token signed for "convex" is verified and reaches the organisation lookup', async () => {
		const res = await callMcp(await mint("convex"));
		expect(orgLookups).toHaveLength(1);
		// Verified, then refused by the organisation lookup, which finds no row.
		expect(res.status).toBe(403);
		expect(((await res.json()) as { error: string }).error).toContain(ORG_ID);
	});
});
