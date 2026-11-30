/// <reference types="vite/client" />
//
// Consumer-side test for clientOrgMapping:getQueueCoordinators (VantagePeers Cloud
// and Self-host share this backend). It lives OUTSIDE convex/ on purpose: it plays
// the dashboard's queue-coordinators form (task k176jtswm9dq3ehj0ztrcgn9bn8jv61x)
// through the generated `api` reference exactly as a client would.
//
// The form's round trip: an org admin opens the form -> getQueueCoordinators
// pre-selects the current coordinators -> the admin saves -> setQueueCoordinators
// -> the form re-reads and renders the new set. A member who may not write is
// refused: the form shows a refusal, never an empty pre-selection.

import { describe, expect, test } from "vitest";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import schema from "../../convex/schema";
import { convexTest } from "../fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../fixtures/testClerkOrgId";
import { findAgentId } from "../lib/agentIdOf";
import { seedOrgAgents } from "../lib/seedFleetAgents";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../../convex/**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];

const SLUG = "org-form";

const asRole = (t: T, role: string) =>
	t.withIdentity({
		subject: `form-${role}`,
		organizationId: SLUG,
		org_id: testClerkOrgId(SLUG),
		org_role: role,
	} as Identity);

async function world() {
	const t = createT();
	await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: SLUG,
			clerkOrgId: testClerkOrgId(SLUG),
			allowedOrchestrators: ["bob", "cal", "dan"],
			scopes: ["view-own-tasks", "view-own-missions"],
			displayName: SLUG,
			isActive: true,
			createdAt: Date.now(),
		});
		await ctx.db.insert("memberWriterRoles", {
			roles: ["org:admin", "org:editor"],
			updatedAt: Date.now(),
		});
	});
	await seedOrgAgents(t, [
		[SLUG, "bob"],
		[SLUG, "cal"],
		[SLUG, "dan"],
	]);
	return t;
}

const agent = async (t: T, name: string) => (await findAgentId(t, SLUG, name)) as Id<"agents">;

describe("queue-coordinators form consumer of clientOrgMapping:getQueueCoordinators", () => {
	test("the form pre-selection is the stored set, in the shape it renders", async () => {
		const t = await world();
		const cal = await agent(t, "cal");
		await asRole(t, "org:admin").mutation(api.clientOrgMapping.setQueueCoordinators, {
			clerkOrgId: testClerkOrgId(SLUG),
			agentIds: [cal],
		});
		const preselection = await asRole(t, "org:admin").query(
			api.clientOrgMapping.getQueueCoordinators,
			{},
		);
		expect(typeof preselection.clerkOrgId).toBe("string");
		expect(Array.isArray(preselection.coordinatorAgentIds)).toBe(true);
		expect(preselection.clerkOrgId).toBe(testClerkOrgId(SLUG));
		expect(preselection.coordinatorAgentIds).toEqual([cal]);
	});

	test("an org with no coordinators pre-selects an empty array, a success", async () => {
		const t = await world();
		const preselection = await asRole(t, "org:admin").query(
			api.clientOrgMapping.getQueueCoordinators,
			{},
		);
		expect(preselection).toEqual({ clerkOrgId: testClerkOrgId(SLUG), coordinatorAgentIds: [] });
	});

	test("save then re-read: the form round trip returns the new set", async () => {
		const t = await world();
		const [bob, cal, dan] = [await agent(t, "bob"), await agent(t, "cal"), await agent(t, "dan")];
		const admin = asRole(t, "org:admin");
		await admin.mutation(api.clientOrgMapping.setQueueCoordinators, {
			clerkOrgId: testClerkOrgId(SLUG),
			agentIds: [bob],
		});
		const before = await admin.query(api.clientOrgMapping.getQueueCoordinators, {});
		expect(before.coordinatorAgentIds).toEqual([bob]);

		const saved = await admin.mutation(api.clientOrgMapping.setQueueCoordinators, {
			clerkOrgId: before.clerkOrgId,
			agentIds: [cal, dan],
		});
		expect("unauthorized" in saved).toBe(false);

		const after = await admin.query(api.clientOrgMapping.getQueueCoordinators, {});
		expect(after.clerkOrgId).toBe(before.clerkOrgId);
		expect([...after.coordinatorAgentIds].sort()).toEqual([cal, dan].sort());
	});

	test("a non-admin member is refused: a refusal, never an empty pre-selection", async () => {
		const t = await world();
		const cal = await agent(t, "cal");
		await asRole(t, "org:admin").mutation(api.clientOrgMapping.setQueueCoordinators, {
			clerkOrgId: testClerkOrgId(SLUG),
			agentIds: [cal],
		});
		let refusal = "";
		let value: unknown = "no-answer";
		try {
			value = await asRole(t, "org:editor").query(api.clientOrgMapping.getQueueCoordinators, {});
		} catch (e) {
			const data = (e as { data?: unknown }).data;
			refusal = typeof data === "string" ? data : String(e);
		}
		expect(value).toBe("no-answer");
		expect(refusal).toContain("RBAC_DENIED");
		expect(refusal).toContain("clientOrgMapping:getQueueCoordinators");
	});
});
