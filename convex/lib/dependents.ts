// dependents — what happens to the tasks that wait on a task when it is closed
// as cancelled or failed (task k174cre4s9jrzyabadtm7t4nax8k7dhr).
//
// A dependent of a cancelled / failed task never becomes startable
// (tasks:nextForAssignee treats a non-done dependency as unmet), and nothing said
// so for two months. So the two doors that close a task WITHOUT finishing it
// (tasks:update status="cancelled", tasks:failTask) refuse while live dependents
// exist, unless the call states what becomes of them:
//
//   dependentsAction "unlink"  this id leaves each dependent's dependsOn
//   dependentsAction "cancel"  each dependent is cancelled too, and its own
//                              dependents after it (breadth first)
//
// Bounds, all fail-closed (a refusal rolls the whole transaction back):
//   DEPENDENTS_SCAN_BUDGET   live rows read per status, in the PARENT's own
//                            organisation only. tasks has no index on dependsOn,
//                            so the dependents are found by reading the org's live
//                            rows once; over the budget the door refuses
//                            (DEPENDENTS_SCAN_TOO_LARGE) and never decides on part
//                            of the table.
//   DEPENDENTS_NAMED_CAP     ids named in the refusal text.
//   DEPENDENTS_CASCADE_CAP   dependents one "cancel" may retire in total.
// Another organisation's rows are never read, named or written.

import { ConvexError, v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { rbacDenied } from "./inboxReader";
import { closeTrailingSegmentOnExit } from "./taskClosureGate";

export const dependentsActionValidator = v.union(v.literal("cancel"), v.literal("unlink"));
export type DependentsAction = "cancel" | "unlink";

export const DEPENDENTS_SCAN_BUDGET = 3000;
export const DEPENDENTS_NAMED_CAP = 20;
export const DEPENDENTS_CASCADE_CAP = 50;

const LIVE_STATUSES = ["todo", "in_progress", "blocked", "review"] as const;

/** parent task id -> the live tasks of ONE organisation that list it in dependsOn. */
async function loadLiveDependents(
	ctx: MutationCtx,
	orgId: Doc<"tasks">["orgId"],
): Promise<Map<string, Doc<"tasks">[]>> {
	const byParent = new Map<string, Doc<"tasks">[]>();
	for (const status of LIVE_STATUSES) {
		let scanned = 0;
		for await (const row of ctx.db
			.query("tasks")
			.withIndex("by_orgId_status", (q) => q.eq("orgId", orgId).eq("status", status))) {
			if (++scanned > DEPENDENTS_SCAN_BUDGET) {
				throw new ConvexError(
					`DEPENDENTS_SCAN_TOO_LARGE: more than ${DEPENDENTS_SCAN_BUDGET} ${status} tasks in this organisation — the dependents cannot be listed in one transaction, so the close is refused rather than decided on part of the table — ${JSON.stringify({ status, budget: DEPENDENTS_SCAN_BUDGET })}`,
				);
			}
			for (const parentId of row.dependsOn ?? []) {
				const list = byParent.get(parentId);
				if (list === undefined) byParent.set(parentId, [row]);
				else list.push(row);
			}
		}
	}
	return byParent;
}

export type SettleDependentsArgs = {
	door: string;
	parent: Doc<"tasks">;
	/** What the caller said: undefined means "no decision given". */
	action: DependentsAction | undefined;
	/** How the parent ended: "cancelled" or "failed" (names the cascade reason). */
	outcome: "cancelled" | "failed";
	/** The parent's own cancelReason / failureNote, carried into the derived reason. */
	reason: string;
	now: number;
	/** May the caller retire (cancel) this dependent? */
	canCancel: (dependent: Doc<"tasks">) => boolean;
	/** May the caller edit this dependent's dependsOn? */
	canUnlink: (dependent: Doc<"tasks">) => boolean;
	cancelledBy: Doc<"tasks">["cancelledBy"];
	cancelledById: string | undefined;
};

/**
 * Applies the caller's decision about the live dependents of `parent`, or refuses
 * (DEPENDENTS_REQUIRE_DECISION) when there are dependents and no decision. A parent
 * with no live dependent is a no-op whatever `action` says.
 */
export async function settleDependents(
	ctx: MutationCtx,
	args: SettleDependentsArgs,
): Promise<{ affected: number }> {
	const { parent, action } = args;
	const byParent = await loadLiveDependents(ctx, parent.orgId);
	const direct = byParent.get(parent._id) ?? [];
	if (direct.length === 0) return { affected: 0 };

	if (action === undefined) {
		const named = direct.slice(0, DEPENDENTS_NAMED_CAP);
		const list = named.map((d) => `${d._id} ("${d.title}", ${d.status})`).join("; ");
		const more = direct.length > named.length ? ` and ${direct.length - named.length} more` : "";
		throw new ConvexError(
			`DEPENDENTS_REQUIRE_DECISION: task ${parent._id} is being ${args.outcome} and ${direct.length} live task(s) depend on it: ${list}${more}. A task that depends on a ${args.outcome} task never becomes startable. Say what happens to them: dependentsAction="unlink" removes this id from their dependsOn, dependentsAction="cancel" cancels them too. If the work was in fact delivered, close the task done (complete_task), never cancelled — ${JSON.stringify({ door: args.door, taskId: parent._id, dependents: named.map((d) => d._id), count: direct.length })}`,
		);
	}

	if (action === "unlink") {
		for (const dep of direct) {
			if (!args.canUnlink(dep)) throw dependentDenied(args, dep, "unlink");
		}
		for (const dep of direct) {
			await ctx.db.patch(dep._id, {
				dependsOn: (dep.dependsOn ?? []).filter((id) => id !== parent._id),
				updatedAt: args.now,
			});
		}
		return { affected: direct.length };
	}

	// "cancel": breadth first through the dependents, each retired once.
	const retired = new Set<string>([parent._id]);
	const order: Array<Doc<"tasks">> = [];
	const queue: Array<Doc<"tasks">> = [...direct];
	while (queue.length > 0) {
		const dep = queue.shift() as Doc<"tasks">;
		if (retired.has(dep._id)) continue;
		if (!args.canCancel(dep)) throw dependentDenied(args, dep, "cancel");
		if (order.length >= DEPENDENTS_CASCADE_CAP) {
			throw new ConvexError(
				`DEPENDENTS_CASCADE_TOO_LARGE: cancelling the dependents of ${parent._id} would retire more than ${DEPENDENTS_CASCADE_CAP} tasks — cancel or unlink in smaller steps, starting from the leaves — ${JSON.stringify({ taskId: parent._id, cap: DEPENDENTS_CASCADE_CAP })}`,
			);
		}
		retired.add(dep._id);
		order.push(dep);
		for (const next of byParent.get(dep._id) ?? []) queue.push(next);
	}
	const reason = `Cascade: dependency ${parent._id} was ${args.outcome} (${args.reason})`;
	for (const dep of order) {
		const patch: Partial<Omit<Doc<"tasks">, "_id" | "_creationTime">> = {
			status: "cancelled",
			cancelReason: reason,
			cancelledBy: args.cancelledBy,
			cancelledById: args.cancelledById,
			updatedAt: args.now,
			queueRank: undefined,
		};
		const closed = closeTrailingSegmentOnExit(dep, dep.status, "cancelled", args.now);
		if (closed !== undefined) patch.workSegments = closed;
		await ctx.db.patch(dep._id, patch);
	}
	return { affected: order.length };
}

function dependentDenied(args: SettleDependentsArgs, dep: Doc<"tasks">, verb: string): ConvexError<string> {
	// The one RBAC_DENIED constructor of the inbox/task readers (inboxReader.rbacDenied),
	// never an open-coded refusal string.
	return rbacDenied(
		args.door,
		"dependents-right-missing",
		`dependentsAction="${verb}" on ${args.parent._id} needs the right to ${verb === "cancel" ? "cancel" : "edit"} its dependent ${dep._id} ("${dep.title}"), which this caller does not hold — nothing was changed`,
	);
}
