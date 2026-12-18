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
 * Documents one by_assignee / by_status walk may visit. There is no by_createdBy
 * index, so the creator walk filters inside the stream; hitting the budget sets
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

/**
 * The todo / blocked tasks `recipient` holds (role "assignee") or created for
 * someone else (role "creator") whose dependsOn names a dead task. `visibleAs`
 * is the reader's tenant and agent-ID gate (inboxReader.taskVisibleTo). Oldest
 * first: a frozen chain is old, and the newest rows are the ones least likely to
 * be stuck. A task the recipient both holds and created is listed once, as
 * "assignee".
 */
export async function computeDeadDependencies(
	ctx: Pick<QueryCtx, "db">,
	recipient: string,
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

	for (const status of FROZEN_STATUSES) {
		let scanned = 0;
		for await (const task of ctx.db
			.query("tasks")
			.withIndex("by_assignee", (q) => q.eq("assignedTo", recipient).eq("status", status))) {
			if (++scanned > DEAD_DEP_SCAN_BUDGET) {
				truncated = true;
				break;
			}
			if (visibleAs(task, "assignee")) await consider(task, "assignee");
		}
	}
	for (const status of FROZEN_STATUSES) {
		let scanned = 0;
		for await (const task of ctx.db
			.query("tasks")
			.withIndex("by_status", (q) => q.eq("status", status))) {
			if (++scanned > DEAD_DEP_SCAN_BUDGET) {
				truncated = true;
				break;
			}
			if (task.createdBy === recipient && task.assignedTo !== recipient && visibleAs(task, "creator")) {
				await consider(task, "creator");
			}
		}
	}
	return { entries, total, truncated };
}
