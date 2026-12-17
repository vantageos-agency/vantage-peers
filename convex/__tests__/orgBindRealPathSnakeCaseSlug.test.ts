/// <reference types="vite/client" />
/**
 * Real-path org-bind check (withOrgScope casing-class follow-up).
 *
 * Before the fix, `withOrgScope` (convex/lib/auth.ts) resolved `orgSlug`
 * from camelCase `organizationSlug ?? organizationId` ONLY. A Clerk-native
 * caller whose token carries snake_case `org_slug` therefore hit the
 * `!orgSlug` branch and was REFUSED (RBAC_DENIED) before ever reaching
 * `sendMessage`'s [P-T5] THE LOCK (`requireAgentCredentialMatch`,
 * `scope.orgSlug` as `targetOrgSlug`) — the org-bind assertion for such a
 * caller could previously only be exercised through a harness that
 * synthesized `scope.orgSlug` directly, bypassing `withOrgScope` entirely.
 *
 * This test exercises the REAL `sendMessage` mutation (no harness): a
 * snake_case-org_slug identity now resolves a real, populated
 * `scope.orgSlug` via the fixed `withOrgScope`, so `requireAgentCredentialMatch`
 * receives a real `targetOrgSlug` and refuses a same-named agent credential
 * minted in a DIFFERENT organisation with ORG_MISMATCH — proving the org
 * bind is now live end-to-end for this claim shape, not just unit-tested on
 * withOrgScope in isolation.
 */

import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { describe, expect, test } from "vitest";
import { api } from "../_generated/api";
import schema from "../schema";
import { agentIdOf } from "../../tests/lib/agentIdOf";
import { ownAgent } from "../../tests/lib/ownAgent";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

const createT = () => convexTest(schema, modules);

const orgAdminIdentity = (org: string) => ({
	subject: `admin-of-${org}`,
	org_slug: org,
	org_id: testClerkOrgId(org),
	org_role: "org:admin",
});

async function seedOrgMapping(
	t: ReturnType<typeof createT>,
	clerkOrgSlug: string,
	allowedOrchestrators: string[] = ["b", "c", "recipient-role"],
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

async function seedProfile(t: ReturnType<typeof createT>, orchestratorId: string) {
	await t.run(async (ctx) => {
		await ctx.db.insert("profiles", {
			orchestratorId,
			name: orchestratorId,
			static: { role: orchestratorId, workspace: "test", capabilities: [] },
			dynamic: { lastSeen: Date.now(), sessionCount: 1 },
		});
	});
}

// Registers the agent and returns the verifiedActor the MCP would derive for
// it from the credential header (no credential travels as an argument).
async function registerVerified(
	t: ReturnType<typeof createT>,
	org: string,
	agentName: string,
) {
	const tAdmin = t.withIdentity(
		orgAdminIdentity(org) as Parameters<typeof t.withIdentity>[0],
	);
	const agentId = await tAdmin.mutation(api.agents.registerAgent, {
		name: agentName,
	});
	await ownAgent(t, org, agentName);
	return { agentId, orgSlug: org };
}

describe("REAL-PATH org-bind — snake_case org_slug caller, no harness", () => {
	test("DENY: snake_case-org caller presenting a same-named agent credential minted in a DIFFERENT org is refused ORG_MISMATCH via the REAL sendMessage path", async () => {
		const t = createT();
		await seedOrgMapping(t, "org-home");
		await seedOrgMapping(t, "org-foreign");
		await seedProfile(t, "b");
		await seedProfile(t, "recipient-role");

		// Agent "b" minted in a DIFFERENT org than the caller's own.
		const foreignActor = await registerVerified(t, "org-foreign", "b");

		// The MCP reaches Convex as the service account carrying the verified
		// agent of ANOTHER org; the call targets org-home. No harness: this goes
		// through the real sendMessage mutation.
		const asService = t.withIdentity({ subject: "test-service-account-user-id" });
		await expect(
			asService.mutation(api.messages.sendMessage, {
				from: "b",
				channel: "recipient-role",
				content: "cross-org credential attempt",
				tenantId: "org-home",
				verifiedActor: foreignActor,
			}),
		).rejects.toThrow(/ORG_MISMATCH/);
	});

	test("ALLOW: snake_case-org caller presenting a same-org agent credential is accepted via the REAL sendMessage path", async () => {
		const t = createT();
		await seedOrgMapping(t, "org-home");
		await seedProfile(t, "b");
		await seedProfile(t, "recipient-role");

		const homeActor = await registerVerified(t, "org-home", "b");

		const asService = t.withIdentity({ subject: "test-service-account-user-id" });
		const messageId = await asService.mutation(api.messages.sendMessage, {
			from: "b",
			channel: "recipient-role",
			content: "same-org credential, allowed",
			tenantId: "org-home",
			verifiedActor: homeActor,
		});
		expect(messageId).toBeTruthy();
	});
});
