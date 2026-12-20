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

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { resolveAgentRef } from "./agentIdentity";
import { isHumanActorName } from "./humanActor";
import type { InboxReader } from "./inboxReader";
import { fleetOperatorSlug } from "./operatorOrg";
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
 * Documents one by_assigneeId_status / by_orgId_status walk may visit. There is no created-by-ID
 * index, so the creator walk reads each visible tenant's live rows and filters inside the stream; hitting the budget sets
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
 */
export async function deadDependenciesOf(
	ctx: Pick<QueryCtx, "db">,
	task: Doc<"tasks">,
	budget: { remaining: number },
): Promise<{ dead: DeadDependency[]; exhausted: boolean }> {
	const dead: DeadDependency[] = [];
	for (const depId of task.dependsOn ?? []) {
		if (budget.remaining <= 0) return { dead, exhausted: true };
		budget.remaining -= 1;
		const status = deadStatusOf(await ctx.db.get(depId));
		if (status !== undefined) dead.push({ taskId: depId, status });
	}
	return { dead, exhausted: false };
}

export type ReaderActorScope = {
	/** The agents-row (or person) IDs this reader answers to, one per tenant it may see. */
	actorIds: string[];
	/** The task `orgId` stamps this reader may see (`undefined` = the unstamped fleet). */
	orgs: Array<string | undefined>;
};

/**
 * Who this reader IS, by ID, and in which tenants. A verified agent reader is one
 * ID. A reader that holds only a name (fleet station, legacy service account,
 * member, org-name) has its label resolved to an ID INSIDE each tenant it may see
 * (resolveAgentRef: an agents row of that org only; a name with no row there names
 * nobody). The legacy "every tenant" reader is confined to the unstamped fleet and
 * the operator org: a name selects nothing in a client organisation.
 */
export async function readerActorScope(ctx: QueryCtx, reader: InboxReader): Promise<ReaderActorScope> {
	const operator = await fleetOperatorSlug(ctx.db);
	const orgs: Array<string | undefined> =
		reader.tenants === "all" ? [undefined, ...(operator !== undefined ? [operator] : [])] : [...reader.tenants];
	if (reader.agentId !== undefined) return { actorIds: [reader.agentId], orgs };
	const ids = new Set<string>();
	if (isHumanActorName(reader.label)) ids.add(reader.label);
	for (const org of orgs) {
		const slug = org ?? operator;
		if (slug === undefined) continue;
		const row = await resolveAgentRef(ctx, {
			label: reader.label,
			orgSlug: slug,
			door: "deadDependencies:readerActorScope",
			arg: "label",
			measure: false,
		});
		if (row !== null) ids.add(row._id);
	}
	return { actorIds: [...ids], orgs };
}

/**
 * The todo / blocked tasks held by one of `actorIds` (role "assignee") or created
 * by one of them for someone else (role "creator") whose dependsOn names a dead
 * task. `visibleAs` is the reader's tenant and agent-ID gate
 * (inboxReader.taskVisibleTo). Oldest first: a frozen chain is old, and the newest
 * rows are the ones least likely to be stuck. A task the reader both holds and
 * created is listed once, as "assignee".
 */
export async function computeDeadDependencies(
	ctx: Pick<QueryCtx, "db">,
	scope: ReaderActorScope,
	visibleAs: (task: Doc<"tasks">, role: "assignee" | "creator") => boolean,
): Promise<DeadDependencyBlock> {
	const entries: DeadDependencyEntry[] = [];
	const seen = new Set<string>();
	const budget = { remaining: DEAD_DEP_LOOKUP_BUDGET };
	let total = 0;
	let truncated = false;

	const consider = async (task: Doc<"tasks">, role: "assignee" | "creator") => {
		if (seen.has(task._id)) return;
		if ((task.dependsOn?.length ?? 0) === 0) return;
		const { dead, exhausted } = await deadDependenciesOf(ctx, task, budget);
		if (exhausted) truncated = true;
		if (dead.length === 0) return;
		seen.add(task._id);
		total += 1;
		if (entries.length < MATCH_ENTRY_CAP) {
			entries.push({ taskId: task._id, title: task.title, role, deadDependencies: dead });
		}
	};

	const mine = new Set<string>(scope.actorIds);
	for (const actorId of mine) {
		for (const status of FROZEN_STATUSES) {
			let scanned = 0;
			for await (const task of ctx.db
				.query("tasks")
				.withIndex("by_assigneeId_status", (q) => q.eq("assignedToId", actorId).eq("status", status))) {
				if (++scanned > DEAD_DEP_SCAN_BUDGET) {
					truncated = true;
					break;
				}
				if (visibleAs(task, "assignee")) await consider(task, "assignee");
			}
		}
	}
	for (const org of scope.orgs) {
		for (const status of FROZEN_STATUSES) {
			let scanned = 0;
			for await (const task of ctx.db
				.query("tasks")
				.withIndex("by_orgId_status", (q) => q.eq("orgId", org).eq("status", status))) {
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
