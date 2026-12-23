import type { GenericMutationCtx } from "convex/server";
import type { DataModel } from "../../convex/_generated/dataModel";
import { GITHUB_REVIEW_TASKS_KEY } from "../../convex/lib/reviewRouting";
import { testClerkOrgId } from "../fixtures/testClerkOrgId";

type Runner = {
	run: <Output>(
		func: (ctx: GenericMutationCtx<DataModel>) => Promise<Output>,
	) => Promise<Output>;
};

/**
 * TEST FIXTURE ONLY. Switches GitHub review tasks ON for the organisation
 * `slug`, or for the operator organisation (created when the test has none),
 * whose setting governs fleet mapping rows.
 */
export async function enableGithubReviewTasks(t: Runner, slug?: string) {
	await t.run(async (ctx) => {
		const mappings = await ctx.db.query("client_org_mapping").collect();
		let row = mappings.find((m) =>
			slug === undefined
				? m.isActive && m.orgKind === "operator"
				: m.clerkOrgSlug === slug,
		);
		let clerkOrgId = row?.clerkOrgId;
		if (row === undefined) {
			const name = slug ?? "fleet-operator";
			clerkOrgId = testClerkOrgId(name);
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: name,
				clerkOrgId,
				allowedOrchestrators: [],
				scopes: [],
				displayName: name,
				isActive: true,
				createdAt: 1,
				...(slug === undefined ? { orgKind: "operator" as const } : {}),
			});
		}
		const config = await ctx.db
			.query("taskClosureConfig")
			.withIndex("by_key", (q) => q.eq("key", GITHUB_REVIEW_TASKS_KEY))
			.unique();
		const value = [...(config?.value ?? []), `id:${clerkOrgId}`];
		if (config === null) {
			await ctx.db.insert("taskClosureConfig", {
				key: GITHUB_REVIEW_TASKS_KEY,
				value,
				updatedAt: 1,
			});
		} else {
			await ctx.db.patch(config._id, { value });
		}
	});
}
