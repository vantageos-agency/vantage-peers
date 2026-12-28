/// <reference types="vite/client" />
// Write scope of toolUsage:record (table tool_usage), four poles.
// The recorder never fails a tool: a caller with no organisation is answered
// { recorded: false } and nothing is written.

import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api } from "../_generated/api";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("search") && !path.includes("backfill"),
	),
);
const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;

const A_ID = testClerkOrgId("org-a");
const B_ID = testClerkOrgId("org-b");
const B_ROW = {
	orgSlug: "org-b",
	clerkOrgId: B_ID,
	callerKey: "user:user-org-b",
	tool: "recall",
	firstAt: 1,
	lastAt: 1,
	count: 1,
};

async function seed(t: T) {
	await t.run(async (ctx) => {
		for (const slug of ["org-a", "org-b"]) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [],
				scopes: ["view-own-tasks"],
				displayName: slug,
				isActive: true,
				createdAt: 1,
			});
		}
		await ctx.db.insert("tool_usage", B_ROW);
	});
}

const asMemberA = (t: T) =>
	t.withIdentity({
		subject: "user-org-a",
		organizationId: "org-a",
		org_id: A_ID,
		org_role: "org:member",
	} as Parameters<T["withIdentity"]>[0]);

const rows = (t: T) => t.run((ctx) => ctx.db.query("tool_usage").collect());
const newRows = async (t: T) =>
	(await rows(t)).filter((r) => r.callerKey !== B_ROW.callerKey);

describe("tool_usage write scope", () => {
	test("tool_usage W1 derives: a member's record stores its own org and subject, ignoring a typed caller key", async () => {
		const t = createT();
		await seed(t);
		const res = await asMemberA(t).mutation(api.toolUsage.record, {
			toolName: "store_memory",
			caller: B_ROW.callerKey,
		});
		expect(res).toEqual({ recorded: true });
		const mine = await newRows(t);
		expect(mine).toHaveLength(1);
		expect(mine[0]).toMatchObject({
			orgSlug: "org-a",
			clerkOrgId: A_ID,
			callerKey: "user:user-org-a",
			tool: "store_memory",
			count: 1,
		});
	});

	test("tool_usage W2 foreign: a member naming org-b by claim is refused and org-b's row is unchanged", async () => {
		const t = createT();
		await seed(t);
		await expect(
			asMemberA(t).mutation(api.toolUsage.record, {
				toolName: "recall",
				caller: B_ROW.callerKey,
				verifiedOrg: { orgSlug: "org-b", orgId: B_ID },
			}),
		).rejects.toThrow(/RBAC_DENIED/);
		const all = await rows(t);
		expect(all).toHaveLength(1);
		expect(all[0]).toMatchObject(B_ROW);
	});

	test("tool_usage W3 refuse: a signed-in caller with no organisation, and an anonymous one, record nothing", async () => {
		const t = createT();
		await seed(t);
		const preOrg = t.withIdentity({
			subject: "signed-in-with-no-organisation",
		});
		expect(
			await preOrg.mutation(api.toolUsage.record, { toolName: "recall" }),
		).toEqual({ recorded: false });
		expect(
			await t.mutation(api.toolUsage.record, { toolName: "recall" }),
		).toEqual({ recorded: false });
		expect(await rows(t)).toHaveLength(1);
	});

	test("tool_usage W4 master: the service account acting for an org files the forwarded key under that org", async () => {
		const t = createT();
		await seed(t);
		const res = await t
			.withIdentity({ subject: "test-service-account-user-id" })
			.mutation(api.toolUsage.record, {
				toolName: "recall",
				caller: "user:a-person",
				verifiedOrg: { orgSlug: "org-a", orgId: A_ID },
			});
		expect(res).toEqual({ recorded: true });
		const mine = await newRows(t);
		expect(mine).toHaveLength(1);
		expect(mine[0]).toMatchObject({
			orgSlug: "org-a",
			clerkOrgId: A_ID,
			callerKey: "user:a-person",
		});
	});
});
