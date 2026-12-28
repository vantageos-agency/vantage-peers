/// <reference types="vite/client" />
//
// oauthWriteScope: the W1-W4 write-path poles of the OAuth and organisation
// tables (task k178wah61pt890dwj10xsesxj98dh9fb). See writeScopeCoverage.manifest.ts.
//
// AUTHORITY per public writer (none of them reads a shared secret for authority):
//   service account (stored rows, lib/serviceAccount.ts), oauth:requireServiceAccount:
//     createAccessToken, createRefreshToken, rotateRefreshToken, putPersonCode,
//     consumePersonCode, revokeAccessTokensForCode, revokeAccessTokensOnly,
//     deleteClient, patchClientScopeAndRefreshTokens, patchScopeProfileEmergency,
//     seedDefaultProfiles, provisionOrganizationAsService;
//     provisionOrganization with `callerToken` present (presence only gates it);
//   operator-organisation admin (a human master), new slug only:
//     provisionOrganization; admin of THE target org: replay, writes only its own
//     orgMembership row;
//   admin of the caller's own organisation: agents:deactivateAgent (revokes the
//     retired agent's person tokens), clientOrgMapping:setQueueCoordinators;
//   signed-in person WITHOUT organisation: organizationRequests:requestOrganization;
//   operator-organisation admin: decide / delete organisation request.
// The Clerk webhook (signature authority) only revokes a removed member's tokens
// and is pinned by memberTokenRevocation.test.ts.

import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];
type Client = Pick<T, "mutation" | "query">;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const ORG_A = testClerkOrgId("org-a");
const ORG_B = testClerkOrgId("org-b");

const service = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" });
const inOrg = (t: T, org: string, role: string) =>
	t.withIdentity({
		subject: `${role}-of-${org}`,
		org_id: testClerkOrgId(org),
		org_role: role,
	} as Identity);
const member = (t: T) => inOrg(t, "org-a", "org:member");
const admin = (t: T) => inOrg(t, "org-a", "org:admin");
const operatorAdmin = (t: T) => inOrg(t, "operator-org", "org:admin");
const noOrg = (t: T, sub = "user_no_org") => t.withIdentity({ subject: sub });

async function world() {
	const t = createT();
	const agents = await t.run(async (ctx) => {
		for (const [slug, orgKind] of [
			["org-a", "client"],
			["org-b", "client"],
			["operator-org", "operator"],
		] as const) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [`seat-${slug}`],
				scopes: ["view-own-tasks"],
				displayName: slug,
				isActive: true,
				createdAt: 1,
				orgKind,
			});
		}
		const ids: Record<string, Id<"agents">> = {};
		for (const slug of ["org-a", "org-b"]) {
			const stamp = { clerkOrgSlug: slug, clerkOrgId: testClerkOrgId(slug) };
			const agentId = await ctx.db.insert("agents", {
				orgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				name: `ada-${slug}`,
				normalizedName: `ada-${slug}`,
				isActive: true,
				createdAt: 1,
			});
			ids[slug] = agentId;
			const profileId = `seat-${slug}`;
			const rights = {
				fromAllowList: [`seat-${slug}`],
				namespaceReadPrefixes: [`project/${slug}`],
				namespaceWritePrefixes: [`project/${slug}`],
			};
			await ctx.db.insert("oauth_scope_profiles", {
				profileId,
				description: profileId,
				...rights,
				...stamp,
				createdAt: 1,
				updatedAt: 1,
			});
			await ctx.db.insert("oauth_clients", {
				clientId: `client-${slug}`,
				clientSecretHash: "h",
				name: profileId,
				redirectUris: ["https://localhost/x"],
				scopeProfile: profileId,
				createdAt: 1,
			});
			// A seat grant and a person connection that chose the org's agent.
			for (const kind of ["seat", "person"] as const) {
				const refresh = sha(`refresh-${kind}-${slug}`);
				const person =
					kind === "person" ? { principal: "person" as const, agentId } : {};
				await ctx.db.insert("oauth_access_tokens", {
					tokenHash: sha(`access-${kind}-${slug}`),
					clientId: `client-${slug}`,
					userId: `${kind}-${slug}`,
					scopes: ["mcp:full"],
					scopeProfile: profileId,
					...rights,
					...stamp,
					...person,
					codeHash: `code-${slug}`,
					refreshTokenHash: refresh,
					familyId: refresh,
					expiresAt: Date.now() + 3_600_000,
					createdAt: 1,
				});
				await ctx.db.insert("oauth_refresh_tokens", {
					tokenHash: refresh,
					clientId: `client-${slug}`,
					userId: `${kind}-${slug}`,
					scopeProfile: profileId,
					...stamp,
					...person,
					familyId: refresh,
					expiresAt: Date.now() + 3_600_000,
					createdAt: 1,
				});
			}
			await ctx.db.insert("oauth_person_codes", codeRecord(slug));
		}
		return ids;
	});
	return { t, agentA: agents["org-a"], agentB: agents["org-b"] };
}

function codeRecord(slug: string, codeHash = `code-${slug}`) {
	return {
		codeHash,
		clerkUserId: `person-${slug}`,
		orgId: testClerkOrgId(slug),
		orgSlug: slug,
		orgRole: "org:member",
		clientId: `client-${slug}`,
		redirectUri: "https://localhost/x",
		codeChallenge: "c",
		resource: "r",
		scope: "mcp:full",
		expiresAt: Date.now() + 60_000,
	};
}

const TABLES = [
	"oauth_person_codes",
	"oauth_access_tokens",
	"oauth_refresh_tokens",
	"oauth_scope_profiles",
	"client_org_mapping",
	"queue_coordinators",
	"organization_requests",
	"orgMembership",
] as const;
type Table = (typeof TABLES)[number];
const rows = (t: T, table: Table) =>
	t.run(async (ctx) => ctx.db.query(table).collect());
const rowsOf = async (t: T, table: Table, org: string) =>
	(await rows(t, table)).filter(
		(r) =>
			("clerkOrgId" in r && r.clerkOrgId === testClerkOrgId(org)) ||
			("orgId" in r && r.orgId === testClerkOrgId(org)),
	);

async function refusalOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		const data = (e as { data?: unknown }).data;
		return typeof data === "string" ? data : String(e);
	}
	throw new Error("expected a refusal, got a success");
}

// ── the service-account doors, each with arguments that WOULD write org-b ────
const mintArgs = (profile: string) => ({
	tokenHash: "new-access",
	clientId: "client-org-b",
	userId: "u",
	scopes: ["mcp:full"],
	scopeProfile: profile,
	fromAllowList: ["seat-org-b"],
	namespaceReadPrefixes: ["project/org-b"],
	namespaceWritePrefixes: ["project/org-b"],
	expiresAt: Date.now() + 1000,
});
const provisionArgs = (slug: string, orgId = testClerkOrgId(slug)) => ({
	clerkOrgSlug: slug,
	clerkOrgId: orgId,
	displayName: slug,
	orchestrators: [{ name: `bot-${slug}` }],
});
const REASON = "write-scope test: a reason long enough for the audit trail";

const DOORS: Record<string, (c: Client) => Promise<unknown>> = {
	createAccessToken: (c) =>
		c.mutation(api.oauth.createAccessToken, mintArgs("seat-org-b")),
	createRefreshToken: (c) =>
		c.mutation(api.oauth.createRefreshToken, {
			tokenHash: "new-refresh",
			clientId: "client-org-b",
			userId: "u",
			scopeProfile: "seat-org-b",
			expiresAt: Date.now() + 1000,
		}),
	rotateRefreshToken: (c) =>
		c.mutation(api.oauth.rotateRefreshToken, {
			presentedHash: sha("refresh-seat-org-b"),
			clientId: "client-org-b",
			scopeProfile: "seat-org-b",
			scopes: ["mcp:full"],
			fromAllowList: ["seat-org-b"],
			namespaceReadPrefixes: ["project/org-b"],
			namespaceWritePrefixes: ["project/org-b"],
			accessExpiresAt: Date.now() + 1000,
			refreshExpiresAt: Date.now() + 1000,
		}),
	putPersonCode: (c) =>
		c.mutation(api.oauth.putPersonCode, {
			record: codeRecord("org-b", "forged"),
		}),
	consumePersonCode: (c) =>
		c.mutation(api.oauth.consumePersonCode, { codeHash: "code-org-b" }),
	revokeAccessTokensForCode: (c) =>
		c.mutation(api.oauth.revokeAccessTokensForCode, { codeHash: "code-org-b" }),
	revokeAccessTokensOnly: (c) =>
		c.mutation(api.oauth.revokeAccessTokensOnly, {
			clientId: "client-org-b",
			reason: REASON,
		}),
	deleteClient: (c) =>
		c.mutation(api.oauth.deleteClient, { clientId: "client-org-b" }),
	patchClientScopeAndRefreshTokens: (c) =>
		c.mutation(api.oauth.patchClientScopeAndRefreshTokens, {
			clientId: "client-org-b",
			newScopeProfile: "seat-org-a",
			reason: REASON,
		}),
	patchScopeProfileEmergency: (c) =>
		c.mutation(api.oauth.patchScopeProfileEmergency, {
			profileId: "seat-org-b",
			fromAllowList: ["intruder"],
			cascadeRevokeTokens: true,
			reason: REASON,
		}),
	seedDefaultProfiles: (c) => c.mutation(api.oauth.seedDefaultProfiles, {}),
	provisionOrganizationAsService: (c) =>
		c.mutation(
			api.oauth.provisionOrganizationAsService,
			provisionArgs("org-new"),
		),
	"provisionOrganization+callerToken": (c) =>
		c.mutation(api.oauth.provisionOrganization, {
			...provisionArgs("org-new"),
			callerToken: "anything",
		}),
};

const DOORS_OF = {
	oauth_person_codes: ["putPersonCode", "consumePersonCode"],
	oauth_access_tokens: [
		"createAccessToken",
		"rotateRefreshToken",
		"revokeAccessTokensForCode",
		"revokeAccessTokensOnly",
		"deleteClient",
		"patchClientScopeAndRefreshTokens",
		"patchScopeProfileEmergency",
		"provisionOrganizationAsService",
		"provisionOrganization+callerToken",
	],
	oauth_refresh_tokens: [
		"createRefreshToken",
		"rotateRefreshToken",
		"deleteClient",
		"patchClientScopeAndRefreshTokens",
		"patchScopeProfileEmergency",
		"provisionOrganizationAsService",
		"provisionOrganization+callerToken",
	],
	oauth_scope_profiles: [
		"seedDefaultProfiles",
		"patchScopeProfileEmergency",
		"provisionOrganizationAsService",
		"provisionOrganization+callerToken",
	],
	client_org_mapping: [
		"putPersonCode",
		"provisionOrganizationAsService",
		"provisionOrganization+callerToken",
	],
} as const;

/** Each service door of the table refuses `client` with `reason`; the table is unchanged. */
async function serviceDoorsRefuse(
	t: T,
	table: keyof typeof DOORS_OF,
	client: Client,
	reason: string,
) {
	for (const door of DOORS_OF[table]) {
		const before = await rows(t, table);
		const refusal = await refusalOf(DOORS[door](client));
		expect(refusal, door).toContain("RBAC_DENIED");
		expect(refusal, door).toContain(reason);
		expect(await rows(t, table), door).toEqual(before);
	}
}

/** provisionOrganization without callerToken, on every non-master path. */
async function provisionRefuses(t: T, table: Table, client: Client) {
	for (const args of [provisionArgs("org-b"), provisionArgs("org-new")]) {
		const before = await rows(t, table);
		const refusal = await refusalOf(
			client.mutation(api.oauth.provisionOrganization, args),
		);
		expect(refusal, args.clerkOrgSlug).toContain("RBAC_DENIED");
		expect(await rows(t, table)).toEqual(before);
	}
}

/** An org member and an org admin of org-a both fail to write org-b through any door. */
async function foreignRefused(t: T, table: keyof typeof DOORS_OF) {
	await serviceDoorsRefuse(t, table, member(t), "standing-not-allowed");
	await serviceDoorsRefuse(t, table, admin(t), "standing-not-allowed");
}

/** Signed in with no organisation, and anonymous. */
async function noKeyRefused(t: T, table: keyof typeof DOORS_OF) {
	await serviceDoorsRefuse(t, table, noOrg(t), "scope-not-resolved");
	await serviceDoorsRefuse(t, table, t, "scope-not-resolved");
}

describe("oauth_person_codes (service account only)", () => {
	test("oauth_person_codes W2 foreign: an org-a member or admin cannot write or consume org-b's codes", async () => {
		const { t } = await world();
		await foreignRefused(t, "oauth_person_codes");
	});
	test("oauth_person_codes W3 refuse: no organisation and anonymous write nothing", async () => {
		const { t } = await world();
		await noKeyRefused(t, "oauth_person_codes");
	});
	test("oauth_person_codes W4 master: the service account stores and consumes a code", async () => {
		const { t } = await world();
		await service(t).mutation(api.oauth.putPersonCode, {
			record: codeRecord("org-a", "fresh"),
		});
		await service(t).mutation(api.oauth.consumePersonCode, {
			codeHash: "fresh",
		});
		const row = (await rows(t, "oauth_person_codes")).find(
			(r) => "codeHash" in r && r.codeHash === "fresh",
		);
		expect(row).toMatchObject({
			orgId: ORG_A,
			orgSlug: "org-a",
			connectedAs: "person",
			usedAt: expect.any(Number),
		});
	});
});

describe("oauth_scope_profiles (master only)", () => {
	test("oauth_scope_profiles W2 foreign: an org-a member or admin cannot write org-b's or a new profile", async () => {
		const { t } = await world();
		await foreignRefused(t, "oauth_scope_profiles");
		await provisionRefuses(t, "oauth_scope_profiles", member(t));
		await provisionRefuses(t, "oauth_scope_profiles", admin(t));
	});
	test("oauth_scope_profiles W3 refuse: no organisation and anonymous write nothing", async () => {
		const { t } = await world();
		await noKeyRefused(t, "oauth_scope_profiles");
		await provisionRefuses(t, "oauth_scope_profiles", noOrg(t));
		await provisionRefuses(t, "oauth_scope_profiles", t);
	});
	test("oauth_scope_profiles W4 master: provisioning by the service account stamps slug and org id", async () => {
		const { t } = await world();
		await DOORS.provisionOrganizationAsService(service(t));
		expect(await rowsOf(t, "oauth_scope_profiles", "org-new")).toMatchObject([
			{
				profileId: "bot-org-new-org-new",
				clerkOrgSlug: "org-new",
				clerkOrgId: testClerkOrgId("org-new"),
			},
		]);
	});
});

describe("client_org_mapping (master only)", () => {
	test("client_org_mapping W2 foreign: an org-a member or admin cannot write org-b's or a new mapping", async () => {
		const { t } = await world();
		await foreignRefused(t, "client_org_mapping");
		await provisionRefuses(t, "client_org_mapping", member(t));
		await provisionRefuses(t, "client_org_mapping", admin(t));
		// Own slug, org-b's permanent ID: the admin path must not re-key the row.
		const before = await rows(t, "client_org_mapping");
		const refusal = await refusalOf(
			admin(t).mutation(api.oauth.provisionOrganization, {
				...provisionArgs("org-a", ORG_B),
				orchestrators: [{ name: "seat-org-a" }],
			}),
		);
		expect(refusal).toContain("CLERK_ORG_ID_TAKEN");
		expect(await rows(t, "client_org_mapping")).toEqual(before);
	});
	test("client_org_mapping W3 refuse: no organisation and anonymous write nothing", async () => {
		const { t } = await world();
		await noKeyRefused(t, "client_org_mapping");
		await provisionRefuses(t, "client_org_mapping", noOrg(t));
		await provisionRefuses(t, "client_org_mapping", t);
	});
	test("client_org_mapping W4 master: the service account and the operator admin create a mapping", async () => {
		const { t } = await world();
		await DOORS.provisionOrganizationAsService(service(t));
		await operatorAdmin(t).mutation(
			api.oauth.provisionOrganization,
			provisionArgs("org-op"),
		);
		expect(await rowsOf(t, "client_org_mapping", "org-new")).toMatchObject([
			{ clerkOrgSlug: "org-new", clerkOrgId: testClerkOrgId("org-new") },
		]);
		expect(await rowsOf(t, "client_org_mapping", "org-op")).toMatchObject([
			{
				clerkOrgSlug: "org-op",
				clerkOrgId: testClerkOrgId("org-op"),
				orgKind: "client",
			},
		]);
	});
});

const liveByOrg = async (
	t: T,
	table: "oauth_access_tokens" | "oauth_refresh_tokens",
	org: string,
) =>
	(await rowsOf(t, table, org)).map((r) => ({
		userId: (r as { userId: string }).userId,
		clerkOrgSlug: (r as { clerkOrgSlug?: string }).clerkOrgSlug,
		clerkOrgId: (r as { clerkOrgId?: string }).clerkOrgId,
		revoked: (r as { revokedAt?: number }).revokedAt !== undefined,
	}));

const grant = (kind: string, org: string, revoked: boolean) => ({
	userId: `${kind}-${org}`,
	clerkOrgSlug: org,
	clerkOrgId: testClerkOrgId(org),
	revoked,
});

/** org-a's admin retires its own agent: only that agent's person grant is revoked. */
async function ownRetirement(
	table: "oauth_access_tokens" | "oauth_refresh_tokens",
) {
	const { t, agentA } = await world();
	await admin(t).mutation(api.agents.deactivateAgent, { agentId: agentA });
	expect(await liveByOrg(t, table, "org-a")).toEqual([
		grant("seat", "org-a", false),
		grant("person", "org-a", true),
	]);
	expect(await liveByOrg(t, table, "org-b")).toEqual([
		grant("seat", "org-b", false),
		grant("person", "org-b", false),
	]);
}

async function foreignRetirement(
	table: "oauth_access_tokens" | "oauth_refresh_tokens",
) {
	const { t, agentB } = await world();
	const before = await rows(t, table);
	const refusal = await refusalOf(
		admin(t).mutation(api.agents.deactivateAgent, { agentId: agentB }),
	);
	expect(refusal).toContain("RBAC_DENIED");
	expect(await rows(t, table)).toEqual(before);
	await foreignRefused(t, table);
	await provisionRefuses(t, table, member(t));
	await provisionRefuses(t, table, admin(t));
}

async function retirementNeedsOrg(
	table: "oauth_access_tokens" | "oauth_refresh_tokens",
) {
	const { t, agentB } = await world();
	const before = await rows(t, table);
	for (const [client, reason] of [
		[noOrg(t), "no-verified-organisation"],
		[t, "RBAC_DENIED"],
	] as const) {
		const refusal = await refusalOf(
			client.mutation(api.agents.deactivateAgent, { agentId: agentB }),
		);
		expect(refusal).toContain("RBAC_DENIED");
		expect(refusal).toContain(reason);
		expect(await rows(t, table)).toEqual(before);
	}
	await noKeyRefused(t, table);
	await provisionRefuses(t, table, noOrg(t));
	await provisionRefuses(t, table, t);
}

describe("oauth_access_tokens", () => {
	test("oauth_access_tokens W1 derives: an org admin retiring its agent revokes only its own org's person token", async () => {
		await ownRetirement("oauth_access_tokens");
	});
	test("oauth_access_tokens W2 foreign: org-a cannot mint, revoke or retarget org-b's tokens", async () => {
		await foreignRetirement("oauth_access_tokens");
	});
	test("oauth_access_tokens W3 refuse: no organisation and anonymous write nothing", async () => {
		await retirementNeedsOrg("oauth_access_tokens");
	});
	test("oauth_access_tokens W4 master: the service account mints with slug and org id taken from the profile", async () => {
		const { t } = await world();
		// A foreign label is supplied: the profile's organisation wins.
		await service(t).mutation(api.oauth.createAccessToken, {
			...mintArgs("seat-org-a"),
			clerkOrgSlug: "org-b",
		});
		const row = (await rows(t, "oauth_access_tokens")).find(
			(r) => "tokenHash" in r && r.tokenHash === "new-access",
		);
		expect(row).toMatchObject({ clerkOrgSlug: "org-a", clerkOrgId: ORG_A });
	});
});

describe("oauth_refresh_tokens", () => {
	test("oauth_refresh_tokens W1 derives: an org admin retiring its agent revokes only its own org's person refresh token", async () => {
		await ownRetirement("oauth_refresh_tokens");
	});
	test("oauth_refresh_tokens W2 foreign: org-a cannot issue, rotate or revoke org-b's refresh tokens", async () => {
		await foreignRetirement("oauth_refresh_tokens");
	});
	test("oauth_refresh_tokens W3 refuse: no organisation and anonymous write nothing", async () => {
		await retirementNeedsOrg("oauth_refresh_tokens");
	});
	test("oauth_refresh_tokens W4 master: the service account issues with slug and org id taken from the profile", async () => {
		const { t } = await world();
		await service(t).mutation(api.oauth.createRefreshToken, {
			tokenHash: "new-refresh",
			clientId: "client-org-a",
			userId: "u",
			scopeProfile: "seat-org-a",
			expiresAt: Date.now() + 1000,
		});
		const row = (await rows(t, "oauth_refresh_tokens")).find(
			(r) => "tokenHash" in r && r.tokenHash === "new-refresh",
		);
		expect(row).toMatchObject({ clerkOrgSlug: "org-a", clerkOrgId: ORG_A });
	});
});

// queue_coordinators has one public writer, gated to the admin of the caller's own
// organisation by the session principal. It takes clerkOrgId as a REQUIRED
// argument (judged against the principal), and has no service-account path.
describe("queue_coordinators", () => {
	const set = (c: Client, org: string | undefined, agentIds: Id<"agents">[]) =>
		c.mutation(api.clientOrgMapping.setQueueCoordinators, {
			...(org !== undefined ? { clerkOrgId: org } : {}),
			agentIds,
		});
	const seeded = async () => {
		const w = await world();
		await set(inOrg(w.t, "org-b", "org:admin"), ORG_B, [w.agentB]);
		return w;
	};
	const stored = async (t: T) =>
		(await rows(t, "queue_coordinators")).map((r) => ({
			clerkOrgId: (r as { clerkOrgId: string }).clerkOrgId,
			agentId: (r as { agentId: Id<"agents"> }).agentId,
		}));

	test("queue_coordinators W1 derives: an org admin's list is stored under its own org id only", async () => {
		const { t, agentA, agentB } = await seeded();
		await set(admin(t), ORG_A, [agentA]);
		expect(await stored(t)).toEqual([
			{ clerkOrgId: ORG_B, agentId: agentB },
			{ clerkOrgId: ORG_A, agentId: agentA },
		]);
	});

	test("queue_coordinators W2 foreign: org-a cannot name org-b, nor list org-b's agent", async () => {
		const { t, agentA, agentB } = await seeded();
		const before = await rows(t, "queue_coordinators");
		expect(await refusalOf(set(admin(t), ORG_B, [agentA]))).toContain(
			"RBAC_DENIED",
		);
		expect(await refusalOf(set(admin(t), ORG_B, []))).toContain("RBAC_DENIED");
		expect(await refusalOf(set(admin(t), ORG_A, [agentB]))).toContain(
			"AGENT_NOT_IN_ORG",
		);
		expect(await rows(t, "queue_coordinators")).toEqual(before);
	});

	test("queue_coordinators W3 refuse: no organisation, anonymous and a plain member write nothing", async () => {
		const { t, agentA } = await seeded();
		const before = await rows(t, "queue_coordinators");
		const orgless = await refusalOf(set(noOrg(t), ORG_B, []));
		expect(orgless).toContain("RBAC_DENIED");
		expect(orgless).toContain("no-verified-organisation");
		expect(await set(noOrg(t), undefined, [])).toMatchObject({
			unauthorized: true,
			reason: "org-required",
		});
		expect(await refusalOf(set(t, ORG_B, []))).toContain("RBAC_DENIED");
		expect(await refusalOf(set(member(t), ORG_A, [agentA]))).toContain(
			"RBAC_DENIED",
		);
		expect(await rows(t, "queue_coordinators")).toEqual(before);
	});

	test("queue_coordinators W4 master: the operator admin writes its own list; the service account has no path", async () => {
		const { t } = await seeded();
		const agentId = await t.run(async (ctx) =>
			ctx.db.insert("agents", {
				orgSlug: "operator-org",
				clerkOrgId: testClerkOrgId("operator-org"),
				name: "op",
				normalizedName: "op",
				isActive: true,
				createdAt: 1,
			}),
		);
		await set(operatorAdmin(t), testClerkOrgId("operator-org"), [agentId]);
		expect(await stored(t)).toContainEqual({
			clerkOrgId: testClerkOrgId("operator-org"),
			agentId,
		});
		const before = await rows(t, "queue_coordinators");
		expect(await refusalOf(set(service(t), ORG_B, []))).toContain(
			"RBAC_DENIED",
		);
		expect(await rows(t, "queue_coordinators")).toEqual(before);
	});
});

// organization_requests is keyed by the requester's verified subject; the org
// columns are written only by the operator organisation's admin. The service
// account is refused by every writer, so W4 is that human master.
describe("organization_requests", () => {
	const ask = (c: Client, name: string) =>
		c.mutation(api.organizationRequests.requestOrganization, { name });
	const approve = (c: Client, requestId: Id<"organization_requests">) =>
		c.mutation(api.organizationRequests.decideOrganizationRequest, {
			requestId,
			decision: { status: "approved", clerkOrgId: ORG_B },
		});
	const erase = (c: Client, requestId: Id<"organization_requests">) =>
		c.mutation(api.organizationRequests.deleteOrganizationRequest, {
			requestId,
		});
	const seeded = async () => {
		const { t } = await world();
		const id = await ask(noOrg(t, "user_first"), "First");
		return { t, id };
	};
	// Thunks: each attempt is sent only when awaited.
	const attempts = (c: Client, id: Id<"organization_requests">) => [
		() => approve(c, id),
		() => erase(c, id),
		() =>
			c.mutation(api.oauth.provisionOrganization, {
				...provisionArgs("org-new"),
				organizationRequestId: id,
			}),
	];

	test("organization_requests W1 derives: the row carries the caller's verified subject and no org column", async () => {
		const { t } = await seeded();
		const [row] = await rows(t, "organization_requests");
		expect(row).toMatchObject({
			requesterSubject: "user_first",
			status: "pending",
		});
		expect(row).not.toHaveProperty("clerkOrgId");
		expect(row).not.toHaveProperty("slug");
	});

	test("organization_requests W2 foreign: another person or another org's admin cannot alter the request", async () => {
		const { t, id } = await seeded();
		const [first] = await rows(t, "organization_requests");
		await ask(noOrg(t, "user_second"), "Second");
		const after = await rows(t, "organization_requests");
		expect(after[0]).toEqual(first);
		expect(after[1]).toMatchObject({ requesterSubject: "user_second" });
		for (const client of [admin(t), member(t)]) {
			for (const attempt of attempts(client, id)) {
				expect(await refusalOf(attempt())).toContain("RBAC_DENIED");
			}
		}
		expect(await rows(t, "organization_requests")).toEqual(after);
	});

	test("organization_requests W3 refuse: no organisation decides nothing, anonymous and org members ask nothing", async () => {
		const { t, id } = await seeded();
		const before = await rows(t, "organization_requests");
		for (const attempt of attempts(noOrg(t), id).slice(0, 2)) {
			const refusal = await refusalOf(attempt());
			expect(refusal).toContain("RBAC_DENIED");
			expect(refusal).toContain("no-verified-organisation");
		}
		for (const attempt of [attempts(noOrg(t), id)[2], ...attempts(t, id)]) {
			expect(await refusalOf(attempt())).toContain("RBAC_DENIED");
		}
		expect(await refusalOf(ask(t, "Anon"))).toContain("RBAC_DENIED");
		expect(await refusalOf(ask(member(t), "Member"))).toContain("RBAC_DENIED");
		expect(await rows(t, "organization_requests")).toEqual(before);
	});

	test("organization_requests W4 master: the operator admin approves and stamps slug and org id; the service account is refused", async () => {
		const { t, id } = await seeded();
		const before = await rows(t, "organization_requests");
		for (const attempt of [
			() => ask(service(t), "Svc"),
			() => approve(service(t), id),
			() => erase(service(t), id),
		]) {
			expect(await refusalOf(attempt())).toContain("RBAC_DENIED");
		}
		expect(await rows(t, "organization_requests")).toEqual(before);
		await approve(operatorAdmin(t), id);
		expect(await rows(t, "organization_requests")).toMatchObject([
			{
				requesterSubject: "user_first",
				status: "approved",
				slug: "org-b",
				clerkOrgId: ORG_B,
			},
		]);
	});
});

describe("orgMembership (the admin who provisions; webhook and backfill are internal)", () => {
	const replayOwnOrg = (c: Client) =>
		c.mutation(api.oauth.provisionOrganization, {
			...provisionArgs("org-a"),
			orchestrators: [{ name: "seat-org-a" }],
		});

	test("orgMembership W1 derives: an org-a admin is recorded under its own organisation and subject", async () => {
		const { t } = await world();
		await replayOwnOrg(admin(t));
		expect(await rows(t, "orgMembership")).toMatchObject([
			{
				clerkOrgSlug: "org-a",
				clerkOrgId: ORG_A,
				clerkUserId: "org:admin-of-org-a",
				role: "admin",
			},
		]);
	});
	test("orgMembership W2 foreign: an org-a admin or member records nobody in org-b, and a member not even in org-a", async () => {
		const { t } = await world();
		await provisionRefuses(t, "orgMembership", admin(t));
		await provisionRefuses(t, "orgMembership", member(t));
		// org-b exactly as mapped: only the caller's organisation stands in the way.
		for (const client of [admin(t), member(t)]) {
			const refusal = await refusalOf(
				client.mutation(api.oauth.provisionOrganization, {
					...provisionArgs("org-b"),
					orchestrators: [{ name: "seat-org-b" }],
				}),
			);
			expect(refusal).toContain("RBAC_DENIED");
		}
		// Own slug, org-b's permanent ID.
		const taken = await refusalOf(
			admin(t).mutation(api.oauth.provisionOrganization, {
				...provisionArgs("org-a", ORG_B),
				orchestrators: [{ name: "seat-org-a" }],
			}),
		);
		expect(taken).toContain("CLERK_ORG_ID_TAKEN");
		expect(await refusalOf(replayOwnOrg(member(t)))).toContain("RBAC_DENIED");
		expect(await rows(t, "orgMembership")).toEqual([]);
	});
	test("orgMembership W3 refuse: no organisation and anonymous write nothing", async () => {
		const { t } = await world();
		for (const client of [noOrg(t), t]) {
			await provisionRefuses(t, "orgMembership", client);
			expect(await refusalOf(replayOwnOrg(client))).toContain("RBAC_DENIED");
		}
		expect(await rows(t, "orgMembership")).toEqual([]);
	});
	test("orgMembership W4 master: the operator admin is recorded in the organisation it creates; the service account, not a person, creates one and records nobody", async () => {
		const { t } = await world();
		await DOORS.provisionOrganizationAsService(service(t));
		expect(await rowsOf(t, "client_org_mapping", "org-new")).toHaveLength(1);
		expect(await rows(t, "orgMembership")).toEqual([]);
		await operatorAdmin(t).mutation(
			api.oauth.provisionOrganization,
			provisionArgs("org-op"),
		);
		expect(await rows(t, "orgMembership")).toMatchObject([
			{
				clerkOrgSlug: "org-op",
				clerkOrgId: testClerkOrgId("org-op"),
				clerkUserId: "org:admin-of-operator-org",
				role: "admin",
			},
		]);
	});
});
