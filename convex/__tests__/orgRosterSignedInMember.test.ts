/// <reference types="vite/client" />
//
// The MCP delegation check of a Clerk sign-in: orgRoster:getMyOrgRoster is called
// with the member's OWN token and no argument at all (mcp-server/src/tools.ts
// guardDelegation; authenticatedConvexClient.ts forwards the JWT). A signed-in
// member of an organisation is served its roster (task k17bqmh6a4b6nw0rzab50tf98x8fyepa).

import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api } from "../_generated/api";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const ORG = "delegation-org";

describe("orgRoster:getMyOrgRoster for a signed-in member", () => {
	test.each(["org:admin", "org:member"])(
		"%s is served the roster",
		async (role) => {
			const t = convexTest(schema, modules);
			await t.run(async (ctx) => {
				await ctx.db.insert("client_org_mapping", {
					clerkOrgSlug: ORG,
					clerkOrgId: testClerkOrgId(ORG),
					allowedOrchestrators: ["alice", "bob"],
					scopes: ["vantage:read", "vantage:write"],
					displayName: ORG,
					isActive: true,
					createdAt: 1,
				});
			});
			const member = t.withIdentity({
				subject: "user_member",
				org_id: testClerkOrgId(ORG),
				org_slug: ORG,
				org_role: role,
			} as Parameters<typeof t.withIdentity>[0]);
			await expect(
				member.query(api.orgRoster.getMyOrgRoster, {}),
			).resolves.toEqual(["alice", "bob"]);
		},
	);
});
