/// <reference types="vite/client" />
// reviewerAuthorByAgentId — review routing tells the author from the reviewer by
// agent ID (task k17bqmh6a4b6nw0rzab50tf98x8fyepa, lot B).

import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { resolveReviewer } from "../lib/reviewRouting";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

async function route(reviewerIsOwner: boolean, withIds: boolean) {
	const t = convexTest(schema, modules);
	return await t.run(async (ctx) => {
		const agent = (name: string) =>
			ctx.db.insert("agents", {
				orgSlug: "raid-op",
				clerkOrgId: testClerkOrgId("raid-op"),
				name,
				normalizedName: name,
				isActive: true,
				createdAt: 1,
			});
		const owner = await agent("sigma");
		const other = await agent("eta");
		await ctx.db.insert("githubRepoMapping", {
			repo: "raid/app",
			orchestrator: "sigma",
			reviewer: "eta",
			project: "p",
			active: true,
			...(withIds
				? {
						orchestratorAgentId: owner,
						reviewerAgentId: reviewerIsOwner ? owner : other,
					}
				: {}),
		});
		return await resolveReviewer(ctx, "raid/app");
	});
}

describe("review routing compares the author and the reviewer by agent ID", () => {
	test("the author under another label is never its own reviewer", async () => {
		expect((await route(true, true)).unresolved).toBe(true);
	});
	test("another agent reviews", async () => {
		expect((await route(false, true)).assignee).toBe("eta");
	});
	test("a row without IDs is unchanged", async () => {
		expect((await route(false, false)).assignee).toBe("eta");
	});
});
