// The organisation a GitHub repo mapping's work belongs to, read at the time of
// the event and by PERMANENT ID, and whether a task row is that organisation's.
// Used by the webhook's task doors (issue, comment, assignment, review) and by
// the owner-binding routing rule, so they cannot disagree.
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { orgMappingRows } from "./authOrgMapping";
import { fleetOperatorRef } from "./operatorOrg";

export type MappingOrg = {
	/** The org's CURRENT label; absent for a fleet (unstamped) mapping row. */
	orgSlug?: string;
	/** The permanent Clerk org ID. */
	clerkOrgId?: string;
	/** The operator's own work: a fleet row, or a row of the operator org. */
	isOperator: boolean;
};

type MappingStamp = Pick<Doc<"githubRepoMapping">, "orgId" | "clerkOrgId">;

/**
 * A row naming no org is the fleet's. A row naming one is that of the ACTIVE
 * organisation holding the row's permanent ID, or nobody's (null): a label that
 * another org has since taken over names nothing here.
 */
export async function mappingOrg(
	ctx: QueryCtx | MutationCtx,
	row: MappingStamp | null,
): Promise<MappingOrg | null> {
	const operatorId = (await fleetOperatorRef(ctx.db))?.id ?? undefined;
	if (row === null || row.orgId === undefined) {
		const clerkOrgId = row?.clerkOrgId ?? operatorId;
		return {
			...(clerkOrgId !== undefined ? { clerkOrgId } : {}),
			isOperator: true,
		};
	}
	if (row.clerkOrgId === undefined) return null;
	// Two rows claiming one ID make the organisation undecidable: not routed.
	const rows = await orgMappingRows(ctx.db, { clerkOrgId: row.clerkOrgId });
	const mapping = rows.length === 1 ? rows[0] : undefined;
	if (mapping === undefined || !mapping.isActive) return null;
	return {
		orgSlug: mapping.clerkOrgSlug,
		clerkOrgId: row.clerkOrgId,
		isOperator: row.clerkOrgId === operatorId,
	};
}

/**
 * Is this task one of that organisation's? By permanent ID. The operator's own
 * work also includes the rows that name no organisation at all.
 */
export function isTaskOfOrg(
	task: Pick<Doc<"tasks">, "orgId" | "clerkOrgId">,
	org: MappingOrg,
): boolean {
	if (task.clerkOrgId !== undefined) return task.clerkOrgId === org.clerkOrgId;
	return org.isOperator && task.orgId === undefined;
}

/** The mapping row of a repo, by its exact name. */
export async function mappingRowOfRepo(
	ctx: QueryCtx | MutationCtx,
	repo: string,
): Promise<Doc<"githubRepoMapping"> | null> {
	return await ctx.db
		.query("githubRepoMapping")
		.withIndex("by_repo", (q) => q.eq("repo", repo))
		.unique();
}

/**
 * The agent ID a mapping row stores for a role, when it names an active agent of
 * that organisation; else undefined and the label is resolved in the org.
 */
export async function storedRouteAgentId(
	ctx: QueryCtx | MutationCtx,
	agentId: Doc<"githubRepoMapping">["orchestratorAgentId"],
	org: MappingOrg,
): Promise<string | undefined> {
	if (agentId === undefined) return undefined;
	const agent = await ctx.db.get(agentId);
	if (agent === null || !agent.isActive) return undefined;
	return agent.clerkOrgId === org.clerkOrgId ? agent._id : undefined;
}
