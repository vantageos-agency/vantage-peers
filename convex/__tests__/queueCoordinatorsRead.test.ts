/// <reference types="vite/client" />
//
// clientOrgMapping:getQueueCoordinators — the read twin of setQueueCoordinators.
// VantagePeers Cloud (multi-tenant) and Self-host share this backend.
//
// Admitted population = exactly what the writer admits: an ADMINISTRATOR of the
// organisation, resolved from the verified session. The organisation is the
// caller's own (never an argument). Five poles: ADMIT, ABSENT, REFUSE anonymous,
// REFUSE a member without the writer's right, CROSS-ORG.

import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { findAgentId } from "../../tests/lib/agentIdOf";
import { seedOrgAgents } from "../../tests/lib/seedFleetAgents";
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

const person = (t: T, role: string, slug = "org-b") =>
	t.withIdentity({
		subject: `p-${role}-${slug}`,
		organizationId: slug,
		org_id: testClerkOrgId(slug),
		org_role: role,
	} as Identity);

async function fixture() {
	const t = createT();
	for (const [slug, allowed] of [
		["org-b", ["bob", "cal", "dan"]],
		["org-c", ["zed"]],
	] as const) {
		await t.run(async (ctx) => {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [...allowed],
				scopes: ["view-own-tasks", "view-own-missions"],
				displayName: slug,
				isActive: true,
				createdAt: Date.now(),
			});
		});
	}
	await t.run(async (ctx) => {
		await ctx.db.insert("memberWriterRoles", {
			roles: ["org:admin", "org:editor"],
			updatedAt: Date.now(),
		});
	});
	await seedOrgAgents(t, [
		["org-b", "bob"],
		["org-b", "cal"],
		["org-b", "dan"],
		["org-c", "zed"],
	]);
	return t;
}

async function refusalOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		const data = (e as { data?: unknown }).data;
		return typeof data === "string" ? data : String(e);
	}
	throw new Error("expected a refusal, got a success");
}

const idOf = async (t: T, slug: string, name: string) =>
	(await findAgentId(t, slug, name)) as Id<"agents">;

describe("clientOrgMapping:getQueueCoordinators", () => {
	test("ADMIT: an org admin reads exactly the ids setQueueCoordinators wrote", async () => {
		const t = await fixture();
		const cal = await idOf(t, "org-b", "cal");
		const dan = await idOf(t, "org-b", "dan");
		await person(t, "org:admin").mutation(api.clientOrgMapping.setQueueCoordinators, {
			clerkOrgId: testClerkOrgId("org-b"),
			agentIds: [cal, dan],
		});
		const answer = await person(t, "org:admin").query(api.clientOrgMapping.getQueueCoordinators, {});
		expect(answer.clerkOrgId).toBe(testClerkOrgId("org-b"));
		expect([...answer.coordinatorAgentIds].sort()).toEqual([cal, dan].sort());
	});

	test("ABSENT: an admitted caller whose org has no row gets an empty array, a success", async () => {
		const t = await fixture();
		const answer = await person(t, "org:admin").query(api.clientOrgMapping.getQueueCoordinators, {});
		expect(answer).toEqual({ clerkOrgId: testClerkOrgId("org-b"), coordinatorAgentIds: [] });
	});

	test("REFUSE: an anonymous caller is raised RBAC_DENIED naming the door", async () => {
		const t = await fixture();
		const refusal = await refusalOf(t.query(api.clientOrgMapping.getQueueCoordinators, {}));
		expect(refusal).toContain("RBAC_DENIED");
		expect(refusal).toContain("clientOrgMapping:getQueueCoordinators");
	});

	test("REFUSE: a member without the writer's right (org:editor) is raised RBAC_DENIED, even over a seeded table", async () => {
		const t = await fixture();
		const cal = await idOf(t, "org-b", "cal");
		await person(t, "org:admin").mutation(api.clientOrgMapping.setQueueCoordinators, {
			clerkOrgId: testClerkOrgId("org-b"),
			agentIds: [cal],
		});
		const refusal = await refusalOf(
			person(t, "org:editor").query(api.clientOrgMapping.getQueueCoordinators, {}),
		);
		expect(refusal).toContain("RBAC_DENIED");
	});

	test("CROSS-ORG: the admin of org C reads its own (empty) list, never org B's ids", async () => {
		const t = await fixture();
		const cal = await idOf(t, "org-b", "cal");
		await person(t, "org:admin").mutation(api.clientOrgMapping.setQueueCoordinators, {
			clerkOrgId: testClerkOrgId("org-b"),
			agentIds: [cal],
		});
		const answer = await person(t, "org:admin", "org-c").query(
			api.clientOrgMapping.getQueueCoordinators,
			{},
		);
		expect(answer).toEqual({ clerkOrgId: testClerkOrgId("org-c"), coordinatorAgentIds: [] });
	});
});
