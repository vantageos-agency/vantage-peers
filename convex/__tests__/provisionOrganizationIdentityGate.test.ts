/// <reference types="vite/client" />
/**
 * oauth provisioning authorises from the VERIFIED caller, never from the value of
 * a `callerToken` argument (task k1757xw9j6cc3bkgdmnhy8gh5h8k4pgy, CR-4).
 *
 * Defect: the master branch of the door was selected by a `callerToken` argument
 * compared with the fleet master secret (BEARER_SECRET_MASTER). The secret
 * travelled in a public door's request body and the authority came from an
 * argument, not from who the caller is.
 *
 * Two doors:
 *   oauth:provisionOrganizationAsService  the fleet service account only.
 *   oauth:provisionOrganization           operator create and org admin, from the
 *           session. EXPAND STEP: a call that carries `callerToken` (the MCP
 *           server deployed today) is judged as the service-account door; the
 *           token's value is never read.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api } from "../_generated/api";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

const MASTER = "test-master-token-identity-gate";

beforeEach(() => {
	vi.stubEnv("BEARER_SECRET_MASTER", MASTER);
});
afterEach(() => {
	vi.unstubAllEnvs();
});

const createT = () => convexTest(schema, modules);

// Mirrors the mcp-server internalClient() identity (vitest.config.ts sets
// CLERK_SERVICE_ACCOUNT_USER_ID to this subject).
const SERVICE_ACCOUNT = { subject: "test-service-account-user-id" };

async function seedOrgMapping(
	t: ReturnType<typeof createT>,
	clerkOrgSlug: string,
	allowedOrchestrators: string[] = ["existing-seat"],
) {
	await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug,
			clerkOrgId: testClerkOrgId(clerkOrgSlug),
			allowedOrchestrators,
			scopes: ["view-own-tasks"],
			displayName: clerkOrgSlug,
			isActive: true,
			createdAt: Date.now(),
		});
	});
}

const memberOf = (org: string) => ({
	subject: `member-of-${org}`,
	organizationSlug: org,
	org_id: testClerkOrgId(org),
	orgRole: "org:member",
});

const adminOf = (org: string) => ({
	subject: `admin-of-${org}`,
	organizationSlug: org,
	org_id: testClerkOrgId(org),
	orgRole: "org:admin",
});

const newOrg = (slug: string, extra: Record<string, unknown> = {}) => ({
	clerkOrgSlug: slug,
	clerkOrgId: testClerkOrgId(slug),
	displayName: slug,
	orchestrators: [{ name: "seat-a" }],
	...extra,
});

describe("provisionOrganization — identity gate", () => {
	test("ALLOW: the service account provisions a new org with NO callerToken", async () => {
		const t = createT();
		const result = await t
			.withIdentity(SERVICE_ACCOUNT)
			.mutation(api.oauth.provisionOrganizationAsService, newOrg("gate-new"));
		expect(result.replay).toBe(false);
		expect(result.orchestrators).toHaveLength(1);
		const mapping = await t.run(async (ctx) => ctx.db.get(result.mappingId));
		expect(mapping?.clerkOrgSlug).toBe("gate-new");
	});

	test("ALLOW: the master secret is never read — an unconfigured secret does not stop the service account", async () => {
		vi.stubEnv("BEARER_SECRET_MASTER", "");
		const t = createT();
		const result = await t
			.withIdentity(SERVICE_ACCOUNT)
			.mutation(api.oauth.provisionOrganizationAsService, newOrg("gate-nosecret"));
		expect(result.replay).toBe(false);
	});

	test("EXPAND: the old door, called by the service account with a callerToken of any value, still provisions (the deployed MCP)", async () => {
		const t = createT();
		const result = await t
			.withIdentity(SERVICE_ACCOUNT)
			.mutation(
				api.oauth.provisionOrganization,
				newOrg("gate-stale", { callerToken: "not-the-secret" }),
			);
		expect(result.replay).toBe(false);
	});

	test("DENY: an ordinary org member presenting the CORRECT master secret is refused (new org)", async () => {
		const t = createT();
		await seedOrgMapping(t, "gate-home");
		await expect(
			t
				.withIdentity(memberOf("gate-home"))
				.mutation(
					api.oauth.provisionOrganization,
					newOrg("gate-takeover", { callerToken: MASTER }),
				),
		).rejects.toThrow(/RBAC_DENIED/);
		const rows = await t.run(async (ctx) =>
			ctx.db
				.query("client_org_mapping")
				.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", "gate-takeover"))
				.collect(),
		);
		expect(rows).toHaveLength(0);
	});

	test("DENY: an ordinary org member presenting the CORRECT master secret cannot re-provision another existing org", async () => {
		const t = createT();
		await seedOrgMapping(t, "gate-home");
		await seedOrgMapping(t, "gate-victim", ["seat-a"]);
		await expect(
			t
				.withIdentity(memberOf("gate-home"))
				.mutation(
					api.oauth.provisionOrganization,
					newOrg("gate-victim", { callerToken: MASTER }),
				),
		).rejects.toThrow(/RBAC_DENIED/);
	});

	test("DENY: an anonymous caller presenting the CORRECT master secret is refused", async () => {
		const t = createT();
		await expect(
			t.mutation(
				api.oauth.provisionOrganization,
				newOrg("gate-anon", { callerToken: MASTER }),
			),
		).rejects.toThrow(/RBAC_DENIED/);
		const rows = await t.run(async (ctx) =>
			ctx.db.query("client_org_mapping").collect(),
		);
		expect(rows).toHaveLength(0);
	});

	test("REGRESSION: the org-admin path (no callerToken, own existing org) is unchanged", async () => {
		const t = createT();
		await seedOrgMapping(t, "gate-x", ["seat-a"]);
		const result = await t
			.withIdentity(adminOf("gate-x"))
			.mutation(api.oauth.provisionOrganization, newOrg("gate-x"));
		expect(result.clerkOrgSlug).toBe("gate-x");
		expect(result.orchestrators[0].name).toBe("seat-a");
	});

	test("DENY: the old door refuses the service account when the call carries no callerToken, and writes nothing", async () => {
		const t = createT();
		await expect(
			t
				.withIdentity(SERVICE_ACCOUNT)
				.mutation(api.oauth.provisionOrganization, newOrg("gate-old-sa")),
		).rejects.toThrow(/RBAC_DENIED/);
		expect(await provisionedRows(t)).toEqual(NOTHING);
	});
});

async function provisionedRows(t: ReturnType<typeof createT>) {
	return await t.run(async (ctx) => ({
		profiles: (await ctx.db.query("oauth_scope_profiles").collect()).length,
		clients: (await ctx.db.query("oauth_clients").collect()).length,
		tokens: (await ctx.db.query("oauth_access_tokens").collect()).length,
		refreshTokens: (await ctx.db.query("oauth_refresh_tokens").collect())
			.length,
		audit: (await ctx.db.query("oauth_audit_log").collect()).length,
	}));
}

const NOTHING = {
	profiles: 0,
	clients: 0,
	tokens: 0,
	refreshTokens: 0,
	audit: 0,
};

const DOOR = "oauth:provisionOrganizationAsService";

async function refusalText(call: Promise<unknown>): Promise<string> {
	try {
		await call;
	} catch (err: unknown) {
		const data = (err as { data?: unknown }).data;
		return `${String(err)} ${JSON.stringify(data)}`;
	}
	throw new Error("expected a refusal, the call succeeded");
}

describe("provisionOrganizationAsService — the fleet service account only", () => {
	const REFUSED: Array<
		[string, ReturnType<typeof adminOf> | { subject: string } | null]
	> = [
		["an anonymous caller", null],
		["an org admin", adminOf("gate-home")],
		["an operator admin", adminOf("gate-operator")],
		["a signed-in caller with no organisation", { subject: "no-org-user" }],
	];

	for (const [who, identity] of REFUSED) {
		test(`DENY: ${who} is refused with RBAC_DENIED naming the door, and nothing is written`, async () => {
			const t = createT();
			await seedOrgMapping(t, "gate-home");
			await seedOrgMapping(t, "gate-operator", ["op-seat"]);
			await t.run(async (ctx) => {
				const row = await ctx.db
					.query("client_org_mapping")
					.withIndex("by_clerk_slug", (q) =>
						q.eq("clerkOrgSlug", "gate-operator"),
					)
					.unique();
				if (row) await ctx.db.patch(row._id, { orgKind: "operator" });
			});
			const client = identity === null ? t : t.withIdentity(identity);
			const text = await refusalText(
				client.mutation(
					api.oauth.provisionOrganizationAsService,
					newOrg("gate-refused"),
				),
			);
			expect(text).toContain("RBAC_DENIED");
			expect(text).toContain(DOOR);
			expect(await provisionedRows(t)).toEqual(NOTHING);
			const mappings = await t.run(async (ctx) =>
				ctx.db.query("client_org_mapping").collect(),
			);
			expect(mappings.map((m) => m.clerkOrgSlug).sort()).toEqual([
				"gate-home",
				"gate-operator",
			]);
		});
	}
});

describe("provisionOrganization — the session paths are unchanged", () => {
	test("operator create mints once; the org admin's replay returns null secrets", async () => {
		const t = createT();
		await seedOrgMapping(t, "gate-operator", ["op-seat"]);
		await t.run(async (ctx) => {
			const row = await ctx.db.query("client_org_mapping").first();
			if (row) await ctx.db.patch(row._id, { orgKind: "operator" });
		});
		const created = await t
			.withIdentity(adminOf("gate-operator"))
			.mutation(api.oauth.provisionOrganization, newOrg("gate-client"));
		expect(created.replay).toBe(false);
		expect(created.orchestrators[0].clientSecret).not.toBeNull();
		const mapping = await t.run(async (ctx) => ctx.db.get(created.mappingId));
		expect(mapping?.orgKind).toBe("client");

		const replay = await t
			.withIdentity(adminOf("gate-client"))
			.mutation(api.oauth.provisionOrganization, newOrg("gate-client"));
		expect(replay.replay).toBe(true);
		expect(replay.orchestrators[0].clientSecret).toBeNull();
		expect(replay.orchestrators[0].accessToken).toBeNull();
		expect(replay.orchestrators[0].refreshToken).toBeNull();
	});
});

async function sha256Hex(text: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(text),
	);
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

async function provisionActors(t: ReturnType<typeof createT>) {
	const rows = await t.run(async (ctx) =>
		ctx.db.query("oauth_audit_log").collect(),
	);
	return rows
		.filter((r) => r.eventType === "organization_provision")
		.map((r) => ({ org: r.targetProfileId, actor: r.actorTokenHash }));
}

// The org-admin path has no case here: it only reaches an existing org, and that
// replay writes no audit row.
describe("provisionOrganization — the audit row names who acted", () => {
	test("operator create records the digest of the person's subject", async () => {
		const t = createT();
		await seedOrgMapping(t, "gate-operator", ["op-seat"]);
		await t.run(async (ctx) => {
			const row = await ctx.db.query("client_org_mapping").first();
			if (row) await ctx.db.patch(row._id, { orgKind: "operator" });
		});
		const operator = adminOf("gate-operator");
		await t
			.withIdentity(operator)
			.mutation(api.oauth.provisionOrganization, newOrg("gate-audited"));
		expect(await provisionActors(t)).toEqual([
			{ org: "gate-audited", actor: await sha256Hex(operator.subject) },
		]);
	});

	test("the service account is recorded as the digest of the fixed master label", async () => {
		const t = createT();
		await t
			.withIdentity(SERVICE_ACCOUNT)
			.mutation(
				api.oauth.provisionOrganizationAsService,
				newOrg("gate-audited"),
			);
		expect(await provisionActors(t)).toEqual([
			{
				org: "gate-audited",
				actor: await sha256Hex("credential:master-bearer"),
			},
		]);
	});
});

describe("provisionOrganization — callerToken from a signed-in org admin", () => {
	for (const callerToken of ["", "x"]) {
		test(`DENY: an admin of their own org passing callerToken ${JSON.stringify(callerToken)} is refused, and nothing is written`, async () => {
			const t = createT();
			await seedOrgMapping(t, "gate-x", ["seat-a"]);
			await expect(
				t
					.withIdentity(adminOf("gate-x"))
					.mutation(
						api.oauth.provisionOrganization,
						newOrg("gate-x", { callerToken }),
					),
			).rejects.toThrow(/RBAC_DENIED/);
			expect(await provisionedRows(t)).toEqual(NOTHING);
		});
	}
});
