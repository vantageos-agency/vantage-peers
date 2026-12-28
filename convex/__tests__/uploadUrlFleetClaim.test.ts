/// <reference types="vite/client" />
//
// kbMutations:generateUploadUrl admits the fleet service account on a verified
// operator-organisation agent; without a proof, or with a client organisation's
// agent, it is refused (task k17bqmh6a4b6nw0rzab50tf98x8fyepa).

import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import {
	seedOperatorOrg,
	seedRosterAgents,
} from "../../tests/lib/seedRosterAgents";
import { api } from "../_generated/api";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const OPERATOR = "upload-operator-org";
const CLIENT = "upload-client-org";

async function world() {
	const t = convexTest(schema, modules);
	await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: CLIENT,
			clerkOrgId: testClerkOrgId(CLIENT),
			allowedOrchestrators: ["clio"],
			scopes: ["vantage:read", "vantage:write"],
			displayName: CLIENT,
			isActive: true,
			createdAt: 1,
		});
	});
	const client = await seedRosterAgents(t);
	const fleet = await seedOperatorOrg(t, ["sigma"], OPERATOR);
	const service = t.withIdentity({
		subject: process.env.CLERK_SERVICE_ACCOUNT_USER_ID as string,
	});
	const call = (extra: Record<string, unknown>) =>
		service.mutation(api.kbMutations.generateUploadUrl, {
			orgId: CLIENT,
			namespace: `team/${CLIENT}`,
			...extra,
		} as never);
	return { call, sigma: fleet.sigma, clio: client[`${CLIENT}/clio`] };
}

describe("kbMutations:generateUploadUrl from the fleet service account", () => {
	test("an operator-organisation agent proof is served a URL", async () => {
		const { call, sigma } = await world();
		await expect(
			call({ verifiedActor: { agentId: sigma, orgSlug: OPERATOR } }),
		).resolves.toEqual(expect.any(String));
	});

	test("no proof is refused claimless", async () => {
		const { call } = await world();
		await expect(call({})).rejects.toThrow(/claimless-service-account/);
	});

	test("a client organisation's agent is refused", async () => {
		const { call, clio } = await world();
		await expect(
			call({ verifiedActor: { agentId: clio, orgSlug: CLIENT } }),
		).rejects.toThrow(/RBAC_DENIED|ORG_MISMATCH/);
	});
});
