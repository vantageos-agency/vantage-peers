// deadDependencies — a live task whose dependsOn names a task that can never be
// "done" again (task k174cre4s9jrzyabadtm7t4nax8k7dhr).
//
// tasks:nextForAssignee treats every non-done dependency as unmet, so a todo task
// that depends on a CANCELLED or FAILED task (or on an id that no longer exists)
// is never handed out and, until this door, nothing said so: three tasks of one
// chain froze for two months. The reading is shared by three doors, so the three
// cannot drift:
//   - checkNewMessagesEnvelope.deadDependencies   (the assignee and the creator)
//   - migrations/deadDependencies:inventory       (the fleet-wide sweep)
// Both are READ-ONLY and bounded by index; nothing here writes.

import { type OrgRef, sameTenantStamp } from "@vantageos/cloud-identity";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { orgRefOfRow } from "./authOrgMapping";
import type { InboxReader } from "./inboxReader";
import { fleetOperatorRef } from "./operatorOrg";
import { MATCH_ENTRY_CAP } from "./taskClosureGate";

export type DeadDependencyStatus = "cancelled" | "failed" | "missing";

export type DeadDependency = {
	taskId: Id<"tasks">;
	status: DeadDependencyStatus;
};

export type DeadDependencyEntry = {
	taskId: Id<"tasks">;
	title: string;
	role: "assignee" | "creator";
	deadDependencies: DeadDependency[];
};

export type DeadDependencyBlock = {
	entries: DeadDependencyEntry[];
	total: number;
	truncated: boolean;
};

/**
 * Documents one by_assigneeId_status / by-organisation walk may visit. There is no created-by-ID
 * index, so the creator walk reads each visible organisation's live rows and filters inside the stream; hitting the budget sets
 * `truncated`, and `total` is then a lower bound. Smaller than STATUS_SCAN_BUDGET
 * because this block shares one query execution with the stuck blocks and the
 * unread receipts.
 */
export const DEAD_DEP_SCAN_BUDGET = 2000;

/** Dependency documents one execution may read in total (across every task). */
export const DEAD_DEP_LOOKUP_BUDGET = 1000;

/** The live statuses a frozen task can sit in. */
const FROZEN_STATUSES = ["todo", "blocked"] as const;

/** The dead state of one dependency row, or undefined when it can still finish. */
export function deadStatusOf(dep: Doc<"tasks"> | null): DeadDependencyStatus | undefined {
	if (dep === null) return "missing";
	if (dep.status === "cancelled" || dep.status === "failed") return dep.status;
	return undefined;
}

/**
 * The dead dependencies of `task`, reading at most `budget.remaining` dependency
 * rows (decremented in place). `exhausted` is true when the list was cut short.
 * A dependency of ANOTHER organisation reads as "missing", whatever its own status
 * (tenant sameness is firstReadyInQueue's: `sameTenantStamp`), so a foreign row
 * neither leaks its status nor decides the result. `operatorRef` is the fleet
 * operator org, resolved once by the caller (`fleetOperatorRef`).
 */
export async function deadDependenciesOf(
	ctx: Pick<QueryCtx, "db">,
	task: Doc<"tasks">,
	budget: { remaining: number },
	operatorRef: OrgRef | undefined,
): Promise<{ dead: DeadDependency[]; exhausted: boolean }> {
	const dead: DeadDependency[] = [];
	for (const depId of task.dependsOn ?? []) {
		if (budget.remaining <= 0) return { dead, exhausted: true };
		budget.remaining -= 1;
		const row = await ctx.db.get(depId);
		const sameOrg = row !== null && sameTenantStamp(orgRefOfRow(row), orgRefOfRow(task), operatorRef);
		const status = deadStatusOf(sameOrg ? row : null);
		if (status !== undefined) dead.push({ taskId: depId, status });
	}
	return { dead, exhausted: false };
}

/**
 * The IDs the reader answers to. A verified agent reader IS one ID. A reader that
 * holds only a name carries the ID its label names in the caller's own org
 * (`nameActorIds`, set by the inbox reader through the read-door resolver); a name
 * that names nobody leaves none, and a task row that carries no ID is held by
 * nobody.
 */
const actorIdsOf = (reader: InboxReader): string[] =>
	reader.agentId !== undefined ? [reader.agentId] : (reader.nameActorIds ?? []);

/**
 * Where the creator walk reads: the reader's permanent org IDs, plus the rows
 * with no ID for a reader of the operator organisation or the fleet. A master
 * that named a tenant label reads that label's rows (a narrowing).
 */
function creatorLegs(
	reader: InboxReader,
	operatorId: string | undefined,
): Array<{ orgId: string | undefined } | { label: string | undefined }> {
	if (reader.tenantOrgs === "all" && reader.tenants !== "all") {
		return reader.tenants.map((label) => ({ label }));
	}
	const ids = new Set(
		reader.tenantOrgs === "all" ? [undefined, operatorId] : reader.tenantOrgs,
	);
	if (operatorId !== undefined && ids.has(operatorId)) ids.add(undefined);
	return [...ids].map((orgId) => ({ orgId }));
}

/**
 * The todo / blocked tasks held by the reader's IDs (role "assignee") or created
 * by one of them for someone else (role "creator") whose dependsOn names a dead
 * task. `visibleAs` is the reader's tenant and agent-ID gate
 * (inboxReader.taskVisibleTo). Oldest first: a frozen chain is old, and the newest
 * rows are the ones least likely to be stuck. A task the reader both holds and
 * created is listed once, as "assignee".
 */
export async function computeDeadDependencies(
	ctx: QueryCtx,
	reader: InboxReader,
	visibleAs: (task: Doc<"tasks">, role: "assignee" | "creator") => boolean,
): Promise<DeadDependencyBlock> {
	const entries: DeadDependencyEntry[] = [];
	const seen = new Set<string>();
	const budget = { remaining: DEAD_DEP_LOOKUP_BUDGET };
	let total = 0;
	let truncated = false;
	const operatorRef = await fleetOperatorRef(ctx.db);

	const consider = async (task: Doc<"tasks">, role: "assignee" | "creator") => {
		if (seen.has(task._id)) return;
		if ((task.dependsOn?.length ?? 0) === 0) return;
		const { dead, exhausted } = await deadDependenciesOf(ctx, task, budget, operatorRef);
		if (exhausted) truncated = true;
		if (dead.length === 0) return;
		seen.add(task._id);
		total += 1;
		if (entries.length < MATCH_ENTRY_CAP) {
			entries.push({ taskId: task._id, title: task.title, role, deadDependencies: dead });
		}
	};

	const mine = new Set<string>(actorIdsOf(reader));
	for (const actorId of mine) {
		for (const status of FROZEN_STATUSES) {
			let scanned = 0;
			for await (const task of ctx.db
				.query("tasks")
				.withIndex("by_assigneeId_status", (q) => q.eq("assignedToId", actorId as Id<"agents">).eq("status", status))) {
				if (++scanned > DEAD_DEP_SCAN_BUDGET) {
					truncated = true;
					break;
				}
				if (visibleAs(task, "assignee")) await consider(task, "assignee");
			}
		}
	}
	for (const leg of creatorLegs(reader, operatorRef?.id ?? undefined)) {
		for (const status of FROZEN_STATUSES) {
			const rows =
				"orgId" in leg
					? ctx.db
							.query("tasks")
							.withIndex("by_orgId_status_clerk_id", (q) =>
								q.eq("clerkOrgId", leg.orgId).eq("status", status),
							)
					: ctx.db
							.query("tasks")
							.withIndex("by_orgId_status", (q) =>
								q.eq("orgId", leg.label).eq("status", status),
							);
			let scanned = 0;
			for await (const task of rows) {
				if (++scanned > DEAD_DEP_SCAN_BUDGET) {
					truncated = true;
					break;
				}
				const createdByMe = task.createdById !== undefined && mine.has(task.createdById);
				const heldByMe = task.assignedToId !== undefined && mine.has(task.assignedToId);
				if (createdByMe && !heldByMe && visibleAs(task, "creator")) {
					await consider(task, "creator");
				}
			}
		}
	}
	return { entries, total, truncated };
}
