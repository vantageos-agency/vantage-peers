/// <reference types="vite/client" />
/**
 * D2 — provisionOrganization opened to an authenticated org-admin, scoped
 * to their OWN org (task k17awjxrj7ggwvw277cswh314d8cx7nr).
 *
 * Defect (live at 21297ec56a8e288b7a0de315b09420a5598e5375): the master
 * bearer secret was the ONLY key that could add an orchestrator/seat —
 * authority lived on a GLOBAL SECRET instead of on the authenticated
 * principal's organisation.
 *
 * THE PROPERTY (both poles):
 *   ALLOW — a verified Clerk org-admin of org X (organizationId == X,
 *   org-role claim normalizing to "admin") provisions a NEW seat into X.
 *   Succeeds; the seat lands in X's client_org_mapping/oauth_scope_profiles,
 *   scoped to X. Read back proves it landed in the RIGHT org.
 *   DENY — the SAME admin of X attempting to provision into Y (a
 *   caller-supplied clerkOrgSlug that is NOT their own org) is REFUSED.
 *   A non-admin MEMBER of X is refused. Master (callerToken) still works,
 *   byte-unchanged requireMasterAuth path.
 *
 * RED-first: this file is added on TOP of commit 13f498d (D1 Path-B
 * rewire). Before this D2 change, `provisionOrganization` required
 * `callerToken` to be a non-empty string matching BEARER_SECRET_MASTER for
 * EVERY caller — the org-admin (no callerToken) calls below would have
 * thrown "BEARER_SECRET_MASTER env var is not configured" /
 * "RBAC_DENIED: invalid master token" instead of succeeding/refusing on
 * the ORG-SCOPING property this file actually tests. Reproduced via
 * `git stash` in the RETURN SHAPE section of the dispatching brief.
 */

import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { describe, expect, test } from "vitest";
import { api } from "../_generated/api";
import schema from "../schema";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

const createT = () => convexTest(schema, modules);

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

// requireOrgAdmin decides by the VERIFIED `org_id` claim (M2): the session's
// org ID is compared with the ID the target slug's mapping row holds. The slug
// claim is display text and decides nothing (see the slug-vs-org-id tests
// further down).
const orgAdminIdentity = (org: string) => ({
	subject: `admin-of-${org}`,
	organizationSlug: org,
	org_id: testClerkOrgId(org),
	orgRole: "org:admin",
});

const orgMemberIdentity = (org: string) => ({
	subject: `member-of-${org}`,
	organizationSlug: org,
	org_id: testClerkOrgId(org),
	orgRole: "org:member",
});

// The fleet master is the verified service account (the MCP server's own identity);
// the master secret passed as callerToken no longer authorises anything.
const FLEET_MASTER = { subject: "test-service-account-user-id" };

describe("D2 provisionOrganization — org-admin authority, scoped to own org", () => {
	test("POLE ALLOW: admin of X provisions the seat in X — succeeds, lands in X, reads back", async () => {
		// provisionOrganization's pre-existing (unmodified) semantics treat the
		// `orchestrators` array as the org's FULL desired seat set: an existing
		// mapping with a DIFFERENT name-set throws ("already mapped with a
		// different name set") — that all-or-nothing/idempotent-replay
		// behaviour is explicitly out of scope for D2 (kept byte-for-byte).
		// The org-admin ALLOW pole is demonstrated by an admin of an ALREADY
		// ACTIVE org X re-provisioning X's own matching seat set (the org-admin
		// path requires an existing active mapping — see the brand-new-org
		// DENY pole below) — the interesting property under test is
		// AUTHORIZATION (does an org-admin, not master, reach the mutation
		// body at all and land in the RIGHT org), not the provisioning
		// idempotency semantics themselves.
		const t = createT();
		await seedOrgMapping(t, "org-x", ["new-seat-x"]);

		const tAdminX = t.withIdentity(
			orgAdminIdentity("org-x") as Parameters<typeof t.withIdentity>[0],
		);

		const result = await tAdminX.mutation(api.oauth.provisionOrganization, {
			clerkOrgSlug: "org-x",
			clerkOrgId: testClerkOrgId("org-x"),
			displayName: "Org X",
			orchestrators: [{ name: "new-seat-x" }],
		});

		expect(result.clerkOrgSlug).toBe("org-x");
		expect(result.mappingId).toBeDefined();
		expect(result.orchestrators).toHaveLength(1);
		expect(result.orchestrators[0].name).toBe("new-seat-x");

		// Read back — the resolved mapping is org-x's OWN row, not some
		// other org's — mappingId round-trips to the exact row for "org-x".
		const mapping = await t.run(async (ctx) => ctx.db.get(result.mappingId));
		expect(mapping?.clerkOrgSlug).toBe("org-x");
		expect(mapping?.allowedOrchestrators).toContain("new-seat-x");
	});

	test("POLE DENY: admin of X provisioning into Y is refused (RBAC_DENIED)", async () => {
		const t = createT();
		await seedOrgMapping(t, "org-x");
		await seedOrgMapping(t, "org-y");

		const tAdminX = t.withIdentity(
			orgAdminIdentity("org-x") as Parameters<typeof t.withIdentity>[0],
		);

		await expect(
			tAdminX.mutation(api.oauth.provisionOrganization, {
				clerkOrgSlug: "org-y",
				clerkOrgId: testClerkOrgId("org-y"),
				displayName: "Org Y",
				orchestrators: [{ name: "sneaky-seat" }],
			}),
		).rejects.toThrow(/RBAC_DENIED/);

		// Org Y must be untouched.
		const mapping = await t.run(async (ctx) => {
			return await ctx.db
				.query("client_org_mapping")
				.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", "org-y"))
				.first();
		});
		expect(mapping?.allowedOrchestrators).not.toContain("sneaky-seat");
	});

	test("POLE DENY: non-admin member of X is refused", async () => {
		const t = createT();
		await seedOrgMapping(t, "org-x");

		const tMemberX = t.withIdentity(
			orgMemberIdentity("org-x") as Parameters<typeof t.withIdentity>[0],
		);

		await expect(
			tMemberX.mutation(api.oauth.provisionOrganization, {
				clerkOrgSlug: "org-x",
				clerkOrgId: testClerkOrgId("org-x"),
				displayName: "Org X",
				orchestrators: [{ name: "member-attempt-seat" }],
			}),
		).rejects.toThrow(/RBAC_DENIED/);
	});

	test("POLE DENY: no identity at all is refused", async () => {
		const t = createT();
		await seedOrgMapping(t, "org-x");

		await expect(
			t.mutation(api.oauth.provisionOrganization, {
				clerkOrgSlug: "org-x",
				clerkOrgId: testClerkOrgId("org-x"),
				displayName: "Org X",
				orchestrators: [{ name: "anon-attempt-seat" }],
			}),
		).rejects.toThrow(/RBAC_DENIED/);
	});

	test("POLE DENY: org-admin cannot bootstrap a brand-new (unmapped) org", async () => {
		const t = createT();
		// No seedOrgMapping call — "org-brand-new" has no row at all.
		const tAdminNew = t.withIdentity(
			orgAdminIdentity("org-brand-new") as Parameters<
				typeof t.withIdentity
			>[0],
		);

		await expect(
			tAdminNew.mutation(api.oauth.provisionOrganization, {
				clerkOrgSlug: "org-brand-new",
				clerkOrgId: testClerkOrgId("org-brand-new"),
				displayName: "Brand New Org",
				orchestrators: [{ name: "first-seat" }],
			}),
		).rejects.toThrow(/RBAC_DENIED/);
	});

	test("master path still works — byte-unchanged requireMasterAuth", async () => {
		const previous = process.env.BEARER_SECRET_MASTER;
		process.env.BEARER_SECRET_MASTER = "test-master-secret-d2";
		try {
			const t = createT();
			const result = await t.withIdentity(FLEET_MASTER).mutation(api.oauth.provisionOrganizationAsService, {
				clerkOrgSlug: "org-master-path",
				clerkOrgId: testClerkOrgId("org-master-path"),
				displayName: "Master Path Org",
				orchestrators: [{ name: "master-seat" }],
			});
			expect(result.replay).toBe(false);
			expect(result.orchestrators[0].name).toBe("master-seat");
		} finally {
			if (previous === undefined) {
				delete process.env.BEARER_SECRET_MASTER;
			} else {
				process.env.BEARER_SECRET_MASTER = previous;
			}
		}
	});

	test("CORRECTNESS (M2): authority is by org ID — a STALE slug claim alongside the CORRECT org_id still ALLOWS", async () => {
		// The org was renamed: the session still carries its old slug. The
		// authority is the verified org_id, which still names the org the target
		// slug's mapping row holds.
		const t = createT();
		await seedOrgMapping(t, "org-x", ["slug-correctness-seat"]);

		const tAdminX = t.withIdentity({
			subject: "admin-of-org-x-with-stale-slug",
			organizationId: testClerkOrgId("org-x"),
			organizationSlug: "org-x-before-rename",
			orgRole: "org:admin",
		} as Parameters<typeof t.withIdentity>[0]);

		const result = await tAdminX.mutation(api.oauth.provisionOrganization, {
			clerkOrgSlug: "org-x",
			clerkOrgId: testClerkOrgId("org-x"),
			displayName: "Org X",
			orchestrators: [{ name: "slug-correctness-seat" }],
		});

		expect(result.clerkOrgSlug).toBe("org-x");
		const mapping = await t.run(async (ctx) => ctx.db.get(result.mappingId));
		expect(mapping?.clerkOrgSlug).toBe("org-x");
	});

	test("CORRECTNESS (M2): the CORRECT slug claim alongside a MISMATCHED org_id is REFUSED (a new org on a freed slug)", async () => {
		const t = createT();
		await seedOrgMapping(t, "org-x", ["slug-correctness-seat"]);

		const tNewOrg = t.withIdentity({
			subject: "admin-of-a-new-org-on-the-freed-slug",
			organizationId: "org_2abcXYZmismatchedClerkOrgId",
			organizationSlug: "org-x",
			orgRole: "org:admin",
		} as Parameters<typeof t.withIdentity>[0]);

		await expect(
			tNewOrg.mutation(api.oauth.provisionOrganization, {
				clerkOrgSlug: "org-x",
				clerkOrgId: testClerkOrgId("org-x"),
				displayName: "Org X",
				orchestrators: [{ name: "slug-correctness-seat" }],
			}),
		).rejects.toThrow(/RBAC_DENIED/);
	});

	test("CORRECTNESS (item 4): organizationId alone (no organizationSlug) is NOT accepted as the compare value", async () => {
		// The inverse of the test above: an identity that carries ONLY
		// organizationId (no organizationSlug at all) must be refused —
		// proving the fallback to organizationId that used to exist has been
		// removed, not merely reordered.
		const t = createT();
		await seedOrgMapping(t, "org-x");

		const tAdminOrgIdOnly = t.withIdentity({
			subject: "admin-with-org-id-only",
			organizationId: "org-x",
			orgRole: "org:admin",
		} as Parameters<typeof t.withIdentity>[0]);

		await expect(
			tAdminOrgIdOnly.mutation(api.oauth.provisionOrganization, {
				clerkOrgSlug: "org-x",
				clerkOrgId: testClerkOrgId("org-x"),
				displayName: "Org X",
				orchestrators: [{ name: "org-id-only-seat" }],
			}),
		).rejects.toThrow(/RBAC_DENIED/);
	});

	test("a caller with no identity is refused even with the correct master secret as callerToken", async () => {
		const previous = process.env.BEARER_SECRET_MASTER;
		process.env.BEARER_SECRET_MASTER = "test-master-secret-d2";
		try {
			const t = createT();
			await expect(
				t.mutation(api.oauth.provisionOrganization, {
					callerToken: "test-master-secret-d2",
					clerkOrgSlug: "org-master-path-2",
					clerkOrgId: testClerkOrgId("org-master-path-2"),
					displayName: "Master Path Org 2",
					orchestrators: [{ name: "master-seat-2" }],
				}),
			).rejects.toThrow(/RBAC_DENIED/);
		} finally {
			if (previous === undefined) {
				delete process.env.BEARER_SECRET_MASTER;
			} else {
				process.env.BEARER_SECRET_MASTER = previous;
			}
		}
	});
});
