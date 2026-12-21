/**
 * The HTTP /mcp route hands the ui:// resource handler THIS request's verified
 * caller identity (master + callerIdentities). VantagePeers Cloud + Self-host.
 *
 * Task k1798vqpex86re9e03tseh63998cpw1h. PR #1200 threaded
 * `{ master, callerIdentities }` into readUiResource so briefingNotes:get/list
 * resolve visibility inside Convex. Removing it from the live call site
 * (src/ui-resources/register.ts, `readUiResource(uri, fetchConvex, identity,
 * publicBaseUrl)`) left the whole mcp-server suite green, and so did dropping
 * it where server-http.ts computes it from the verified oauthCtx and passes it
 * to registerUiResources: briefing-note-ui-resource-scope.test.ts calls
 * readUiResource directly and cannot see either wire.
 *
 * This file drives the REAL route (Hono app + bearer middleware + the one
 * McpServer factory + registerUiResources) with a scoped person token minted
 * by the real /authorize + /token flow, and reads ui://vp/v1/briefing-note
 * through the official client. What reaches the briefing-note door is measured
 * on the recorded Convex client:
 *
 *   - a scoped (non-master) caller: master=false, callerIdentities = the
 *     caller's fromAllowList (a fresh `agent-a` allow-list from the org mapping);
 *   - the master bearer: master=true, callerIdentities absent (the contrast
 *     pole: the identity is computed per caller, not a constant).
 */

import {
	Client,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { makeFunctionReference } from "convex/server";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "../../convex/schema";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { ownerOf } from "../../tests/lib/ownAgent";
import { app } from "../server-http.js";
import {
	_setInternalClientForTest,
	sha256Base64Url,
	sha256Hex,
} from "../src/auth.js";
import {
	_resetServiceAccountCacheForTest,
	_setServiceAccountDepsForTest,
} from "../src/serviceAccountAuth.js";
import {
	authorizeAsPerson,
	type Harness,
	installAuthorizeHarness,
	membership,
} from "./lib/authorizeHarness.js";

// What the route's per-request Convex client was asked to do.
const sent = vi.hoisted(() => ({
	calls: [] as Array<{
		kind: string;
		name: string;
		args: Record<string, unknown>;
	}>,
}));

vi.mock("convex/browser", () => {
	class RecordingConvexHttpClient {
		auth: string | null = null;
		constructor(_url: string) {}
		setAuth(token: string) {
			this.auth = token;
		}
		clearAuth() {
			this.auth = null;
		}
		async query(name: string, args: Record<string, unknown>) {
			sent.calls.push({ kind: "query", name: String(name), args });
			// a single-row door finds nothing; a list door returns an empty list
			return String(name).endsWith(":get") ? null : [];
		}
		async mutation(name: string, args: Record<string, unknown>) {
			sent.calls.push({ kind: "mutation", name: String(name), args });
			return "mem-id";
		}
		async action(name: string, args: Record<string, unknown>) {
			sent.calls.push({ kind: "action", name: String(name), args });
			return null;
		}
	}
	return { ConvexHttpClient: RecordingConvexHttpClient };
});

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
const SERVICE_ACCOUNT_JWT = "service-account-jwt-for-test";
const REDIRECT = "https://client.example/callback";
const CLIENT_ID = "client-claude";
const CLIENT_SECRET = "client-secret-raw";
const VERIFIER = "route-test-verifier-0123456789-0123456789-0123456789";
// agent-a's own credential. Strict by default (#1445): a person token naming
// an agent is served only when that agent's credential is presented.
const AGENT_A_SECRET = "agent-a-route-test-secret";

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

let t: T;
let harness: Harness;
let challenge: string;

beforeEach(async () => {
	sent.calls.length = 0;
	harness = await installAuthorizeHarness();
	challenge = await sha256Base64Url(VERIFIER);
	t = convexTest(schema, modules);
	_setInternalClientForTest(
		// biome-ignore lint/suspicious/noExplicitAny: test bridge
		bridge(t.withIdentity({ subject: SERVICE_ACCOUNT_ID })) as any,
	);
	_setServiceAccountDepsForTest({
		createSignInTicket: async () => "ticket",
		exchangeTicketForSession: async () => "session",
		getSessionToken: async () => ({
			jwt: SERVICE_ACCOUNT_JWT,
			exp: Date.now() + 3_600_000,
		}),
	});
	const now = Date.now();
	await t.run(async (ctx) => {
		await ctx.db.insert("oauth_clients", {
			clientId: CLIENT_ID,
			clientSecretHash: await sha256Hex(CLIENT_SECRET),
			redirectUris: [REDIRECT],
			name: "Claude",
			scopeProfile: "client-generic",
			createdAt: now,
			tokenEndpointAuthMethod: "client_secret_basic",
		});
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: "org-a",
			clerkOrgId: testClerkOrgId("org-a"),
			allowedOrchestrators: ["agent-a"],
			scopes: ["vantage:read", "vantage:write"],
			displayName: "a",
			isActive: true,
			createdAt: now,
		});
		const agentId = await ctx.db.insert("agents", {
			orgSlug: "org-a",
			clerkOrgId: testClerkOrgId("org-a"),
			ownerPersonId: ownerOf("org-a"),
			name: "agent-a",
			isActive: true,
			createdAt: now,
		});
		// The agent's owner is a live member of its organisation (item 4b).
		await ctx.db.insert("orgMembership", {
			clerkOrgSlug: "org-a",
			clerkOrgId: testClerkOrgId("org-a"),
			clerkUserId: ownerOf("org-a"),
			role: "member",
			createdAt: now,
			updatedAt: now,
		});
		await ctx.db.insert("agent_credentials", {
			orgSlug: "org-a",
			agentId,
			agentName: "agent-a",
			secretHash: await sha256Hex(AGENT_A_SECRET),
			isActive: true,
			createdAt: now,
		});
		await ctx.db.insert("memberWriterRoles", {
			roles: ["org:admin", "org:editor"],
			updatedAt: now,
		});
	});
	harness.setMemberships("user_viewer", [
		membership(testClerkOrgId("org-a") as string, "org-a", "org:viewer"),
	]);
	harness.setMemberships("user_editor", [
		membership(testClerkOrgId("org-a") as string, "org-a", "org:editor"),
	]);
});

afterEach(() => {
	harness.restore();
	_setInternalClientForTest(null);
	_setServiceAccountDepsForTest(null);
	_resetServiceAccountCacheForTest();
});

/** Signs the person in through the real flow and returns the raw access token. */
async function personToken(userId: string): Promise<string> {
	const r = await authorizeAsPerson(app, {
		clientId: CLIENT_ID,
		redirectUri: REDIRECT,
		challenge,
		sessionToken: await harness.session(userId),
		orgId: testClerkOrgId("org-a") as string,
	});
	expect(r.code).toBeTruthy();
	const res = await app.request("http://localhost:3000/token", {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			authorization: `Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`,
		},
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code: r.code as string,
			code_verifier: VERIFIER,
			redirect_uri: REDIRECT,
			client_id: CLIENT_ID,
		}).toString(),
	});
	expect(res.status).toBe(200);
	return ((await res.json()) as { access_token: string }).access_token;
}

/** In-process fetch into the real Hono app carrying `token` as the bearer. */
function shimFor(token: string, credential?: string) {
	return async (url: string | URL, init?: RequestInit): Promise<Response> => {
		const headers = new Headers(init?.headers);
		headers.set("Authorization", `Bearer ${token}`);
		if (credential !== undefined) {
			headers.set("x-vantage-agent-credential", credential);
		}
		return app.fetch(new Request(url, { ...init, headers }));
	};
}

const ERAS = [
	{ era: "modern", version: "2026-07-28" },
	{ era: "legacy", version: "2025-11-25" },
] as const;

async function connectAs(
	token: string,
	era: "modern" | "legacy",
	credential?: string,
) {
	const client = new Client(
		{ name: "route-scoped-test", version: "0.0.0" },
		era === "modern" ? { versionNegotiation: { mode: "auto" } } : {},
	);
	await client.connect(
		new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
			fetch: shimFor(token, credential),
		}),
	);
	return client;
}

type DoorCall = { name: string; args: Record<string, unknown> };

function doorCalls(name: string): DoorCall[] {
	return sent.calls.filter((c) => c.name === name);
}

const MASTER_BEARER = "test-master-token"; // vitest.config.ts BEARER_SECRET_MASTER

describe.each(
	ERAS,
)("ui:// briefing-note read on the real /mcp route ($era era)", ({ era }) => {
	it("get: a scoped person's read forwards master=false and callerIdentities=fromAllowList", async () => {
		const client = await connectAs(
			await personToken("user_editor"),
			era,
			AGENT_A_SECRET,
		);
		await client.readResource({ uri: "ui://vp/v1/briefing-note?noteId=bn1" });
		await client.close();
		const calls = doorCalls("briefingNotes:get");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.args.master).toBe(false);
		expect(calls[0]?.args.callerIdentities).toEqual(["agent-a"]);
	});

	it("list: a scoped person's read forwards master=false and callerIdentities=fromAllowList", async () => {
		const client = await connectAs(
			await personToken("user_editor"),
			era,
			AGENT_A_SECRET,
		);
		await client.readResource({ uri: "ui://vp/v1/briefing-note" });
		await client.close();
		const calls = doorCalls("briefingNotes:list");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.args.master).toBe(false);
		expect(calls[0]?.args.callerIdentities).toEqual(["agent-a"]);
	});

	it("contrast: the master bearer reads with master=true and no callerIdentities", async () => {
		const client = await connectAs(MASTER_BEARER, era);
		await client.readResource({ uri: "ui://vp/v1/briefing-note?noteId=bn1" });
		await client.close();
		const calls = doorCalls("briefingNotes:get");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.args.master).toBe(true);
		expect(calls[0]?.args.callerIdentities).toBeUndefined();
	});
});
