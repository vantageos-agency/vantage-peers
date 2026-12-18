/// <reference types="vite/client" />
/**
 * oauth:provisionOrganization authorises from the VERIFIED caller, never from a
 * `callerToken` argument (task k1757xw9j6cc3bkgdmnhy8gh5h8k4pgy, CR-4).
 *
 * Defect: the master branch of the door was selected by a non-empty
 * `callerToken` argument compared with the fleet master secret
 * (BEARER_SECRET_MASTER). The secret travelled in a public door's request body
 * and the authority came from an argument, not from who the caller is.
 *
 * Poles:
 *   ALLOW   the fleet service account (the MCP server's own verified identity)
 *           provisions with NO callerToken, and with the secret unconfigured.
 *   DENY    an ordinary org member and an anonymous caller who present the
 *           CORRECT master secret as callerToken are REFUSED (RBAC_DENIED):
 *           the secret grants nothing.
 *   KEEP    the argument is still accepted (expand/contract) and ignored; the
 *           org-admin path is unchanged.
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
			.mutation(api.oauth.provisionOrganization, newOrg("gate-new"));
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
			.mutation(api.oauth.provisionOrganization, newOrg("gate-nosecret"));
		expect(result.replay).toBe(false);
	});

	test("KEEP: a stale callerToken (wrong value) is accepted and ignored for the service account", async () => {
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
});
