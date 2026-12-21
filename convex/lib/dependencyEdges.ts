// dependencyEdges — the table `task_dependency_edges` kept equal to every task's
// `dependsOn` (task k171kw957rhj6yda2b72bvwrp58mh4na).
//
// One edge per (parent, child) pair. EVERY writer of `tasks.dependsOn` goes through
// these helpers, in the same transaction as the write it mirrors:
//   tasks:create / createForWebhook (insertTask)    insertEdgesFor
//   tasks:update dependsOn / addDependsOn           syncEdgesOfChild
//   dependents unlink (settleDependents)            syncEdgesOfChild
//   missionTemplates pass 2                         syncEdgesOfChild
//   tasks:deleteTask, erase (tasks)                 removeEdgesOfChild
//   erase unlink of the erased id's dependents      syncEdgesOfChild
//
// A deleted PARENT keeps the edges that point at it while a child still lists it in
// dependsOn: the edge set stays equal to dependsOn, dangling ids included.

import { ConvexError } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";

/** Most ids one dependsOn may carry (Convex arrays hold at most 8192 values). */
const EDGES_OF_CHILD_CAP = 8192;

/** The distinct ids of a dependsOn array, first occurrence first. */
export function distinctIds(
	ids: ReadonlyArray<Id<"tasks">> | undefined,
): Id<"tasks">[] {
	return [...new Set(ids ?? [])];
}

/** Brings the edges of one child equal to `next` (its dependsOn after the write). Idempotent. */
export async function syncEdgesOfChild(
	ctx: MutationCtx,
	childId: Id<"tasks">,
	next: ReadonlyArray<Id<"tasks">> | undefined,
): Promise<void> {
	const wanted = new Set<string>(distinctIds(next));
	const present = await ctx.db
		.query("task_dependency_edges")
		.withIndex("by_child", (q) => q.eq("childId", childId))
		.take(EDGES_OF_CHILD_CAP + 1);
	if (present.length > EDGES_OF_CHILD_CAP) {
		throw new ConvexError(
			`DEPENDENCY_EDGES_TOO_MANY: task ${childId} holds more than ${EDGES_OF_CHILD_CAP} dependency edges — ${JSON.stringify({ taskId: childId, cap: EDGES_OF_CHILD_CAP })}`,
		);
	}
	const kept = new Set<string>();
	for (const edge of present) {
		if (wanted.has(edge.parentId) && !kept.has(edge.parentId))
			kept.add(edge.parentId);
		else await ctx.db.delete(edge._id);
	}
	for (const parentId of wanted) {
		if (!kept.has(parentId)) {
			await ctx.db.insert("task_dependency_edges", {
				parentId: parentId as Id<"tasks">,
				childId,
			});
		}
	}
}

/** The edges of a task just inserted with `dependsOn` (no edge exists yet). */
export async function insertEdgesFor(
	ctx: MutationCtx,
	childId: Id<"tasks">,
	dependsOn: ReadonlyArray<Id<"tasks">> | undefined,
): Promise<void> {
	for (const parentId of distinctIds(dependsOn)) {
		await ctx.db.insert("task_dependency_edges", { parentId, childId });
	}
}

/** Deletes the edges of a task that is being deleted (its own dependsOn goes with the row). */
export async function removeEdgesOfChild(
	ctx: MutationCtx,
	childId: Id<"tasks">,
): Promise<void> {
	await syncEdgesOfChild(ctx, childId, []);
}

/** Has the backfill marker been written? While it has not, the edge set may be incomplete. */
export async function edgeBackfillComplete(
	db: DatabaseReader,
): Promise<boolean> {
	return (await db.query("task_dependency_edge_backfill").first()) !== null;
}

/**
 * The sync of a door that edits a task on behalf of a caller whose right is a
 * predicate on the task's own fields (tasks:update, the unlink of settleDependents):
 * the MISSING edges are inserted in the transaction, because a missing edge hides a
 * dependent; the STALE ones are removed by `dependencyEdges:reconcile`, scheduled in
 * the same transaction, which re-derives the edge set from the live row. A stale edge
 * is harmless in between: the dependents lookup keeps a child only when its dependsOn
 * still lists the parent. The deletion is a reconciliation of a derived index, not an
 * act the caller is admitted to, so it does not run inside the caller's door.
 */
export async function syncEdgesDeferred(
	ctx: MutationCtx,
	childId: Id<"tasks">,
	next: ReadonlyArray<Id<"tasks">> | undefined,
): Promise<void> {
	const wanted = new Set<string>(distinctIds(next));
	const present = await ctx.db
		.query("task_dependency_edges")
		.withIndex("by_child", (q) => q.eq("childId", childId))
		.take(EDGES_OF_CHILD_CAP + 1);
	if (present.length > EDGES_OF_CHILD_CAP) {
		throw new ConvexError(
			`DEPENDENCY_EDGES_TOO_MANY: task ${childId} holds more than ${EDGES_OF_CHILD_CAP} dependency edges — ${JSON.stringify({ taskId: childId, cap: EDGES_OF_CHILD_CAP })}`,
		);
	}
	const seen = new Set<string>();
	let stale = false;
	for (const edge of present) {
		if (wanted.has(edge.parentId) && !seen.has(edge.parentId))
			seen.add(edge.parentId);
		else stale = true;
	}
	for (const parentId of wanted) {
		if (!seen.has(parentId)) {
			await ctx.db.insert("task_dependency_edges", {
				parentId: parentId as Id<"tasks">,
				childId,
			});
		}
	}
	if (stale)
		await ctx.scheduler.runAfter(0, internal.dependencyEdges.reconcile, {
			childId,
		});
}
