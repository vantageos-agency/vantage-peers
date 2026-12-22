/// <reference types="vite/client" />
/**
 * oauth:provisionOrganization — one admin mutation creates an org and seats.
 * T4 k17eywf5pk6snpbc6ncb3anw7n8cx2hm. Spec pin e936a5eb §2.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../_generated/api";
import schema from "../schema";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

const MASTER = "test-master-token-provision-org";

beforeEach(() => {
	vi.stubEnv("BEARER_SECRET_MASTER", MASTER);
});
afterEach(() => {
	vi.unstubAllEnvs();
});

function createTestConvex() {
	return convexTest(schema, modules);
}

// getScopeProfile now requires master/service-account scope (SEC fix,
// task-local to convex/__tests__/oauthScopeProfileRead.test.ts) -- this
// fixture mirrors the mcp-server internalClient() service-account identity
// (vitest.config.ts sets CLERK_SERVICE_ACCOUNT_USER_ID to this exact
// subject) so pre-existing test infrastructure that reads a profile's
// fromAllowList/prefixes keeps working without going through anonymous
// access.
function asServiceAccount(t: ReturnType<typeof createTestConvex>) {
	return t.withIdentity({ subject: "test-service-account-user-id" });
}

// The fleet master is the verified service account (the MCP server's own identity);
// the master secret passed as callerToken no longer authorises anything.
const FLEET_MASTER = { subject: "test-service-account-user-id" };

describe("oauth:provisionOrganization", () => {
	test("one call creates mapping + two seats with clerkOrgSlug on profile and token", async () => {
		const t = createTestConvex();
		const result = await t.withIdentity(FLEET_MASTER).mutation(api.oauth.provisionOrganizationAsService, {
			clerkOrgSlug: "plan-org-alpha",
			clerkOrgId: testClerkOrgId("plan-org-alpha"),
			displayName: "Plan org alpha",
			orchestrators: [{ name: "orch-a" }, { name: "orch-b" }],
		});
		expect(result.replay).toBe(false);
		expect(result.orchestrators).toHaveLength(2);
		expect(result.orchestrators[0].clientSecret).toBeTruthy();
		expect(result.orchestrators[0].accessToken).toBeTruthy();
		expect(result.orchestrators[1].name).toBe("orch-b");

		const mapping = await t.run(async (ctx) =>
			ctx.db
				.query("client_org_mapping")
				.withIndex("by_clerk_slug", (q) =>
					q.eq("clerkOrgSlug", "plan-org-alpha"),
				)
				.unique(),
		);
		expect(mapping?.allowedOrchestrators).toEqual(["orch-a", "orch-b"]);
		expect(mapping?.isActive).toBe(true);

		const profile = await asServiceAccount(t).query(api.oauth.getScopeProfile, {
			profileId: "orch-a-plan-org-alpha",
		});
		expect(profile?.clerkOrgSlug).toBe("plan-org-alpha");
		expect(profile?.fromAllowList).toEqual(["orch-a"]);
		expect(profile?.namespaceReadPrefixes).not.toContain("*");

		const tokenHash = await t.run(async () => {
			const raw = result.orchestrators[0].accessToken as string;
			const buf = await crypto.subtle.digest(
				"SHA-256",
				new TextEncoder().encode(raw),
			);
			return Array.from(new Uint8Array(buf))
				.map((b) => b.toString(16).padStart(2, "0"))
				.join("");
		});
		// The lookup admits the service account only (closeDoorsOauth.test.ts).
		const tokenCtx = await t
			.withIdentity({ subject: "test-service-account-user-id" })
			.query(api.oauth.getAccessTokenByHash, { tokenHash });
		expect(tokenCtx?.clerkOrgSlug).toBe("plan-org-alpha");
	});

	test("replay identical name set returns public ids, no secrets", async () => {
		const t = createTestConvex();
		const first = await t.withIdentity(FLEET_MASTER).mutation(api.oauth.provisionOrganizationAsService, {
			clerkOrgSlug: "plan-org-alpha",
			clerkOrgId: testClerkOrgId("plan-org-alpha"),
			displayName: "Plan org alpha",
			orchestrators: [{ name: "orch-a" }, { name: "orch-b" }],
		});
		const second = await t.withIdentity(FLEET_MASTER).mutation(api.oauth.provisionOrganizationAsService, {
			clerkOrgSlug: "plan-org-alpha",
			clerkOrgId: testClerkOrgId("plan-org-alpha"),
			displayName: "Plan org alpha",
			orchestrators: [{ name: "orch-a" }, { name: "orch-b" }],
		});
		expect(second.replay).toBe(true);
		expect(second.mappingId).toBe(first.mappingId);
		expect(second.orchestrators[0].clientSecret).toBeNull();
		expect(second.orchestrators[0].accessToken).toBeNull();
		// The service-account fixture seeds its own operator mapping row on first
		// use, so count the rows of THIS slug.
		const mappings = await t.run(async (ctx) =>
			ctx.db
				.query("client_org_mapping")
				.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", "plan-org-alpha"))
				.collect(),
		);
		expect(mappings).toHaveLength(1);
	});

	test("refuses empty orchestrators, reserved names, different name set, caller without identity", async () => {
		const t = createTestConvex();
		await expect(
			t.withIdentity(FLEET_MASTER).mutation(api.oauth.provisionOrganizationAsService, {
				clerkOrgSlug: "x",
				clerkOrgId: testClerkOrgId("x"),
				displayName: "x",
				orchestrators: [],
			}),
		).rejects.toThrow(/non-empty/);
		await expect(
			t.withIdentity(FLEET_MASTER).mutation(api.oauth.provisionOrganizationAsService, {
				clerkOrgSlug: "x",
				clerkOrgId: testClerkOrgId("x"),
				displayName: "x",
				orchestrators: [{ name: "master" }],
			}),
		).rejects.toThrow(/reserved/);
		await t.withIdentity(FLEET_MASTER).mutation(api.oauth.provisionOrganizationAsService, {
			clerkOrgSlug: "x",
			clerkOrgId: testClerkOrgId("x"),
			displayName: "x",
			orchestrators: [{ name: "a" }, { name: "b" }],
		});
		await expect(
			t.withIdentity(FLEET_MASTER).mutation(api.oauth.provisionOrganizationAsService, {
				clerkOrgSlug: "x",
				clerkOrgId: testClerkOrgId("x"),
				displayName: "x",
				orchestrators: [{ name: "a" }, { name: "c" }],
			}),
		).rejects.toThrow(/different name set/);
		await expect(
			t.mutation(api.oauth.provisionOrganization, {
				// The master secret in the argument grants an anonymous caller nothing.
				callerToken: MASTER,
				clerkOrgSlug: "y",
				clerkOrgId: testClerkOrgId("y"),
				displayName: "y",
				orchestrators: [{ name: "a" }],
			}),
		).rejects.toThrow(/RBAC_DENIED/);
	});

	test("registerPublicClient args have no clerkOrgSlug (DCR cannot take an org)", () => {
		const here = dirname(fileURLToPath(import.meta.url));
		const src = readFileSync(join(here, "../oauth.ts"), "utf8");
		const start = src.indexOf("export const registerPublicClient");
		const block = src.slice(start, src.indexOf("handler:", start));
		expect(block).not.toMatch(/clerkOrgSlug/);
	});
});
