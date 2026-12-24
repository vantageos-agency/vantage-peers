// A task may reference only a mission of its OWN organisation (task
// k175x770r9f6h01xt0wg0hdd798hf8m4).
//
// ONE predicate, `missionIsOfTenant`, used by every door that stores a
// `missionId` on a task, by the all-done count that auto-completes a mission,
// and by the read-only link count (migrations/taskMissionTenantLinks.ts).
// Organisations are compared by permanent ID only (`sameTenantStamp`), never by
// slug or name.
//
// A mission with NO organisation ID is the fleet's, whatever slug sits beside
// it: the operator organisation's tasks (and rows naming no organisation) may
// name it, a client organisation's may not.

import { type OrgRef, sameTenantStamp } from "@vantageos/cloud-identity";
import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { orgRefOfRow } from "./authOrgMapping";

export function missionIsOfTenant(
	mission: { orgId?: string; clerkOrgId?: string },
	rowTenant: OrgRef,
	operatorRef: OrgRef | undefined,
): boolean {
	return sameTenantStamp(
		mission.clerkOrgId === undefined ? undefined : orgRefOfRow(mission),
		rowTenant,
		operatorRef,
	);
}

/**
 * Refuses a `missionId` naming another organisation's mission; nothing is
 * dropped silently. A mission that does not exist is accepted as before: a
 * dangling reference reaches no other organisation's data. The refusal names the
 * door and the caller's own `missionId`, nothing read from the mission.
 */
export async function requireMissionInTenant(
	ctx: QueryCtx,
	input: {
		missionId: Id<"missions">;
		/** The organisation of the task row that will hold the reference. */
		rowTenant: OrgRef;
		operatorRef: OrgRef | undefined;
		door: string;
	},
): Promise<void> {
	const mission = await ctx.db.get(input.missionId);
	if (mission === null) return;
	if (missionIsOfTenant(mission, input.rowTenant, input.operatorRef)) return;
	throw new ConvexError(
		`MISSION_FOREIGN_TENANT: a task may reference only a mission of its own organisation — ${JSON.stringify({ code: "MISSION_FOREIGN_TENANT", door: input.door, missionId: input.missionId })}`,
	);
}
