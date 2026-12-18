/**
 * Path B org authority — RED-then-GREEN, both poles.
 *
 * task k17bf7bsfrm255x4pr5r96q5g58cw691. Defect (live at 21297ec): the
 * Clerk-JWT-as-bearer branch (src/auth.ts case 2.5) had the verified human
 * (clerkResult.sub + clerkResult.org_id) but HARDCODED
 * scopeProfile="team-member", fromAllowList=[] — it never joined
 * client_org_mapping the way convex/lib/auth.ts's withOrgScope does. Two
 * authorities (the verified principal vs. a hardcoded default), one won
 * silently.
 *
 * THE PROPERTY (both poles):
 *   ALLOW — a verified JWT (sub, org_id) with an ACTIVE client_org_mapping
 *   row for that org yields an oauthContext whose fromAllowList/scopes are
 *   derived FROM THAT MAPPING; a different clientId (sub) for the same
 *   org_id yields identical authority.
 *   DENY — no mapping row, or mapping.isActive === false, → REFUSE. Never a
 *   populated default.
 *
 * Harness mounts `bearerAuthMiddleware()` directly on a minimal Hono app
 * (rather than the full MCP JSON-RPC transport, which masks non-core tools
 * like `whoami` per tool-exposure.json — see tools.ts's maskIfNotCore) and
 * inspects the `oauthContext` the middleware attaches via `c.set`. This
 * mirrors clerk-jwt-audience-binding.test.ts's Clerk-JWT harness (RSA
 * keypair served as the JWKS response via a stubbed global fetch), but
 * targets the middleware's OWN Hono context instead of the JSON-RPC layer
 * above it.
 */

import { Hono } from "hono";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	_setInternalClientForTest,
	bearerAuthMiddleware,
	type OAuthContext,
} from "../src/auth.js";

const CLERK_DOMAIN = "https://sharp-sponge-67.clerk.accounts.dev";
const CLERK_JWKS_URL = `${CLERK_DOMAIN}/.well-known/jwks.json`;
// No built-in default domain: the layer under test needs the env set.
process.env.CLERK_DOMAIN = CLERK_DOMAIN;
const KID = "test-key-path-b";

let publicJwk: Record<string, unknown>;
let privateKey: CryptoKey;

async function mintClerkJwt(opts: {
	orgId: string;
	sub?: string;
}): Promise<string> {
	return new SignJWT({ org_id: opts.orgId })
		.setProtectedHeader({ alg: "RS256", kid: KID })
		.setIssuer(CLERK_DOMAIN)
		.setSubject(opts.sub ?? "user_prometheus")
		.setAudience("convex")
		.setIssuedAt()
		.setExpirationTime("1h")
		.sign(privateKey);
}

type MappingRow = {
	clerkOrgId: string;
	clerkOrgSlug: string;
	orgKind?: "operator" | "client";
	allowedOrchestrators: string[];
	scopes: string[];
	isActive: boolean;
} | null;

/** Every `clientOrgMapping:*` call the fake received, in order. */
let mappingCalls: { name: string; args: unknown }[] = [];

/**
 * `mappings` maps the PERMANENT Clerk org id -> mapping row (or absent = no
 * row at all). The slug door is deliberately NOT served: a Clerk-JWT branch
 * that still joins by slug hits "unmocked query" -> deny, so a slug fallback
 * can never mask a missing id join. Every other query below the Clerk-JWT
 * layer reports a clean miss so a refused/absent Clerk path falls through to
 * the real 401, never an unrelated 5xx.
 */
function makeFakeConvex(mappings: Record<string, MappingRow>) {
	return {
		query: async (name: string, args: unknown) => {
			if (name === "oauth:getAccessTokenByHash") return null;
			if (name.startsWith("clientOrgMapping:")) {
				mappingCalls.push({ name, args });
			}
			if (name === "clientOrgMapping:getByClerkOrgId") {
				const { clerkOrgId } = args as { clerkOrgId: string };
				return clerkOrgId in mappings ? mappings[clerkOrgId] : null;
			}
			// task k173r2p1yh94m5f7yvgr1b30gx8dn3ez removed the DCR opaque
			// token and legacy mcpTenants branches entirely — auth.ts never
			// issues either lookup below the Clerk-JWT layer, so there is
			// nothing left to mock here.
			throw new Error(`unmocked query: ${name}`);
		},
		mutation: async (name: string) => {
			throw new Error(`unmocked mutation: ${name}`);
		},
	};
}

/** Minimal Hono app: bearerAuthMiddleware() then echo the resolved oauthContext. */
function buildTestApp(): Hono {
	const app = new Hono();
	app.use("*", bearerAuthMiddleware());
	app.get("/echo", (c) => {
		const oauthCtx = c.get("oauthContext") as OAuthContext | undefined;
		return c.json({ oauthCtx: oauthCtx ?? null });
	});
	return app;
}

async function callEcho(
	app: Hono,
	token: string,
): Promise<{ status: number; oauthCtx: OAuthContext | null }> {
	const res = await app.request("http://localhost/echo", {
		headers: { Authorization: `Bearer ${token}` },
	});
	const status = res.status;
	if (status !== 200) return { status, oauthCtx: null };
	const body = (await res.json()) as { oauthCtx: OAuthContext | null };
	return { status, oauthCtx: body.oauthCtx };
}

describe("Path B org authority — client_org_mapping is the ONLY source of grants", () => {
	beforeAll(async () => {
		const { publicKey, privateKey: priv } = await generateKeyPair("RS256");
		privateKey = priv;
		publicJwk = {
			...(await exportJWK(publicKey)),
			kid: KID,
			alg: "RS256",
			use: "sig",
		};
	});

	beforeEach(() => {
		mappingCalls = [];
		process.env.CONVEX_URL_INTERNAL = "https://internal.example.convex.cloud";
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url = typeof input === "string" ? input : input.toString();
				if (url === CLERK_JWKS_URL) {
					return new Response(JSON.stringify({ keys: [publicJwk] }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				throw new Error(`unmocked fetch: ${url}`);
			}),
		);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("POLE ALLOW — active mapping row: oauthContext.fromAllowList/scopes/scopeProfile derive FROM THE MAPPING, not a hardcoded default", async () => {
		_setInternalClientForTest(
			makeFakeConvex({
				org_prometheus: {
					clerkOrgId: "org_prometheus",
					clerkOrgSlug: "prometheus-slug",
					allowedOrchestrators: ["prometheus", "sigma-peer"],
					scopes: ["view-own-tasks", "view-own-missions"],
					isActive: true,
				},
				// biome-ignore lint/suspicious/noExplicitAny: test fake ConvexHttpClient
			}) as any,
		);

		const app = buildTestApp();
		const token = await mintClerkJwt({ orgId: "org_prometheus" });
		const { status, oauthCtx } = await callEcho(app, token);

		expect(status).toBe(200);
		expect(oauthCtx).not.toBeNull();
		expect(oauthCtx?.fromAllowList).toEqual(["prometheus", "sigma-peer"]);
		expect(oauthCtx?.scopes).toEqual(["view-own-tasks", "view-own-missions"]);
		expect(oauthCtx?.scopeProfile).toBe("team-member");
		expect(oauthCtx?.isMaster).toBe(false);
		// A signed-in person reads project/<org> (read-only), writes team/<org> only.
		// The namespace label is the mapping row's own slug, never the org id.
		expect(oauthCtx?.namespaceReadPrefixes).toEqual([
			"team/prometheus-slug",
			"project/prometheus-slug",
		]);
		expect(oauthCtx?.namespaceWritePrefixes).toEqual(["team/prometheus-slug"]);
		expect(oauthCtx?.clerkOrgSlug).toBe("prometheus-slug");
	});

	it("POLE ALLOW — two different clientIds (different `sub`) for the SAME org_id mapping get IDENTICAL authority", async () => {
		_setInternalClientForTest(
			makeFakeConvex({
				org_prometheus: {
					clerkOrgId: "org_prometheus",
					clerkOrgSlug: "prometheus-slug",
					allowedOrchestrators: ["prometheus", "sigma-peer"],
					scopes: ["view-own-tasks"],
					isActive: true,
				},
				// biome-ignore lint/suspicious/noExplicitAny: test fake ConvexHttpClient
			}) as any,
		);

		const app = buildTestApp();
		const tokenA = await mintClerkJwt({
			orgId: "org_prometheus",
			sub: "user_A",
		});
		const tokenB = await mintClerkJwt({
			orgId: "org_prometheus",
			sub: "user_B",
		});

		const resultA = await callEcho(app, tokenA);
		const resultB = await callEcho(app, tokenB);

		expect(resultA.status).toBe(200);
		expect(resultB.status).toBe(200);
		expect(resultA.oauthCtx?.fromAllowList).toEqual(
			resultB.oauthCtx?.fromAllowList,
		);
		expect(resultA.oauthCtx?.scopes).toEqual(resultB.oauthCtx?.scopes);
		expect(resultA.oauthCtx?.scopeProfile).toBe(resultB.oauthCtx?.scopeProfile);
		// clientId legitimately differs (dcr-clerk-<orgId> keyed on org, not sub)
		// while the GRANTED authority is identical — the property under test.
		expect(resultA.oauthCtx?.clientId).toBe(resultB.oauthCtx?.clientId);
	});

	// T1 — Pi ruling (PR #1224, decision b): Path B NEVER mints master. A
	// `["*"]` mapping row KEEPS its stated roster (fromAllowList/scopes) but
	// never derives the cross-tenant isMaster bypass from org membership — an
	// org-admin inviting a member must never turn that invite into a
	// master-minting primitive over EVERY tenant. This test MUST FAIL at the
	// pre-FIX-1 head (:654 minted `scopeProfile: isMaster ? "master" :
	// "team-member"` / `isMaster: mapping.allowedOrchestrators.includes("*")`)
	// and PASS after.
	it("POLE ALLOW (decision b) — a mapping whose allowedOrchestrators is [\"*\"] KEEPS its roster but NEVER mints master: scopeProfile='team-member', isMaster=false", async () => {
		_setInternalClientForTest(
			makeFakeConvex({
				org_wildcard: {
					clerkOrgId: "org_wildcard",
					clerkOrgSlug: "wildcard-slug",
					allowedOrchestrators: ["*"],
					scopes: ["cross-tenant-read"],
					isActive: true,
				},
				// biome-ignore lint/suspicious/noExplicitAny: test fake ConvexHttpClient
			}) as any,
		);

		const app = buildTestApp();
		const token = await mintClerkJwt({ orgId: "org_wildcard" });
		const { status, oauthCtx } = await callEcho(app, token);

		expect(status).toBe(200);
		expect(oauthCtx?.isMaster).toBe(false);
		expect(oauthCtx?.scopeProfile).toBe("team-member");
		// The stated roster is preserved — only the master profile is declined.
		expect(oauthCtx?.fromAllowList).toEqual(["*"]);
		expect(oauthCtx?.scopes).toEqual(["cross-tenant-read"]);
	});

	it("POLE DENY — NO mapping row for the org → REFUSE (403), never a populated default", async () => {
		// biome-ignore lint/suspicious/noExplicitAny: test fake ConvexHttpClient
		_setInternalClientForTest(makeFakeConvex({}) as any);

		const app = buildTestApp();
		const token = await mintClerkJwt({ orgId: "org_unregistered" });
		const { status } = await callEcho(app, token);

		expect(status).toBe(403);
	});

	it("POLE DENY — mapping row exists but isActive===false → REFUSE (403), never a populated default", async () => {
		_setInternalClientForTest(
			makeFakeConvex({
				org_disabled: {
					clerkOrgId: "org_disabled",
					clerkOrgSlug: "disabled-slug",
					allowedOrchestrators: ["someone"],
					scopes: ["view-own-tasks"],
					isActive: false,
				},
				// biome-ignore lint/suspicious/noExplicitAny: test fake ConvexHttpClient
			}) as any,
		);

		const app = buildTestApp();
		const token = await mintClerkJwt({ orgId: "org_disabled" });
		const { status } = await callEcho(app, token);

		expect(status).toBe(403);
	});
	// task k171yxx5v2nsa1srxtks1y48bx8fsj40 — REAL-MATERIAL pass pole.
	// Measured against prod 2026-12-18 with `convex-prod.sh data
	// client_org_mapping` (22 rows, 20 carrying clerkOrgId, the 2 without
	// are inactive): the cgt-alsachimie row's clerkOrgId is
	// org_3KYaeqzKNtVLDJQkuUnJQknXBvw. The id org_3KJIs1xVOtYt7o1uYnb7HP6fy7i
	// in the task premise (2026-10-06) is NOT carried by any row (see the
	// stale-id deny pole below). In prod the branch passed the org id as
	// `orgSlug` to the slug door, so this org answered 403.
	it("POLE ALLOW (real material) — client org org_3KYaeqzKNtVLDJQkuUnJQknXBvw is admitted by its permanent id; namespace label is the row's slug cgt-alsachimie", async () => {
		const ORG_ID = "org_3KYaeqzKNtVLDJQkuUnJQknXBvw";
		_setInternalClientForTest(
			makeFakeConvex({
				[ORG_ID]: {
					clerkOrgId: ORG_ID,
					clerkOrgSlug: "cgt-alsachimie",
					orgKind: "client",
					allowedOrchestrators: ["neo", "hal", "mimir"],
					scopes: ["view-own-tasks"],
					isActive: true,
				},
				// biome-ignore lint/suspicious/noExplicitAny: test fake ConvexHttpClient
			}) as any,
		);

		const app = buildTestApp();
		const token = await mintClerkJwt({ orgId: ORG_ID, sub: "user_cgt" });
		const { status, oauthCtx } = await callEcho(app, token);

		expect(status).toBe(200);
		expect(oauthCtx?.fromAllowList).toEqual(["neo", "hal", "mimir"]);
		expect(oauthCtx?.clerkOrgSlug).toBe("cgt-alsachimie");
		expect(oauthCtx?.namespaceReadPrefixes).toEqual([
			"team/cgt-alsachimie",
			"project/cgt-alsachimie",
		]);
		expect(oauthCtx?.namespaceWritePrefixes).toEqual(["team/cgt-alsachimie"]);
		expect(oauthCtx?.isMaster).toBe(false);
		// The id is the only key: exactly one lookup, by clerkOrgId, no slug door.
		expect(mappingCalls).toEqual([
			{
				name: "clientOrgMapping:getByClerkOrgId",
				args: { clerkOrgId: ORG_ID },
			},
		]);
	});

	it("POLE DENY — a lookup that THROWS -> deny (403), never a grant", async () => {
		_setInternalClientForTest({
			query: async (name: string) => {
				if (name === "oauth:getAccessTokenByHash") return null;
				throw new Error("backend unreachable");
			},
			mutation: async () => {
				throw new Error("unmocked mutation");
			},
			// biome-ignore lint/suspicious/noExplicitAny: test fake ConvexHttpClient
		} as any);

		const app = buildTestApp();
		const token = await mintClerkJwt({
			orgId: "org_3KYaeqzKNtVLDJQkuUnJQknXBvw",
		});
		const { status } = await callEcho(app, token);

		expect(status).toBe(403);
	});

	it("POLE DENY — an org id with NO mapping row is refused and only the id door is consulted (no slug fallback)", async () => {
		// biome-ignore lint/suspicious/noExplicitAny: test fake ConvexHttpClient
		_setInternalClientForTest(makeFakeConvex({}) as any);

		const app = buildTestApp();
		const token = await mintClerkJwt({
			orgId: "org_unregistered_xyz",
		});
		const { status } = await callEcho(app, token);

		expect(status).toBe(403);
		expect(mappingCalls.map((c) => c.name)).toEqual([
			"clientOrgMapping:getByClerkOrgId",
		]);
	});

	it("POLE DENY — the STALE id org_3KJIs1xVOtYt7o1uYnb7HP6fy7i (task premise 2026-10-06) is carried by no row -> 403, even beside the real cgt row", async () => {
		_setInternalClientForTest(
			makeFakeConvex({
				org_3KYaeqzKNtVLDJQkuUnJQknXBvw: {
					clerkOrgId: "org_3KYaeqzKNtVLDJQkuUnJQknXBvw",
					clerkOrgSlug: "cgt-alsachimie",
					orgKind: "client",
					allowedOrchestrators: ["neo", "hal", "mimir"],
					scopes: ["view-own-tasks"],
					isActive: true,
				},
				// biome-ignore lint/suspicious/noExplicitAny: test fake ConvexHttpClient
			}) as any,
		);

		const app = buildTestApp();
		const token = await mintClerkJwt({
			orgId: "org_3KJIs1xVOtYt7o1uYnb7HP6fy7i",
		});
		const { status } = await callEcho(app, token);

		expect(status).toBe(403);
	});
});
