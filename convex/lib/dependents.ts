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
// Where the dependents come from (task k171kw957rhj6yda2b72bvwrp58mh4na): the table
// `task_dependency_edges` (lib/dependencyEdges.ts), read by_parent. One edge per
// (parent, child) of a dependsOn array; each child is loaded and kept when it is live,
// of the parent's tenant, and still lists the parent. The cost is the fan-out of ONE
// task, never the size of the organisation, and the lookup is keyed on the task id, so a
// dependent stamped with clerkOrgId only is found like any other.
//
// Until migrations/dependencyEdges:markComplete has run, the edge set may be incomplete
// and the lookup falls back to a read of the parent's organisation by permanent ID
// (below), so a dependent is never silently missed.
//
// Bounds, all fail-closed (a refusal rolls the whole transaction back):
//   DEPENDENTS_EDGE_CAP      edges of ONE parent the lookup reads; over it the door
//                            refuses (DEPENDENTS_FANOUT_TOO_LARGE).
//   DEPENDENTS_SCAN_BUDGET   FALLBACK ONLY (marker absent): live rows read per status,
//                            per organisation partition read; over it the door refuses
//                            (DEPENDENTS_SCAN_TOO_LARGE) and never decides on part of
//                            the table.
//   DEPENDENTS_NAMED_CAP     ids named in the refusal text.
//   DEPENDENTS_CASCADE_CAP   dependents one "cancel" may retire in total.
// Another organisation's rows are never read for a decision, named or written.

import {
	isFleetStamp,
	type OrgRef,
	sameTenantStamp,
} from "@vantageos/cloud-identity";
import { ConvexError, v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { orgRefOfRow } from "./authOrgMapping";
import { edgeBackfillComplete, syncEdgesDeferred } from "./dependencyEdges";
import { rbacDenied } from "./inboxReader";
import { fleetOperatorRef } from "./operatorOrg";
import { closeTrailingSegmentOnExit } from "./taskClosureGate";

export const dependentsActionValidator = v.union(
	v.literal("cancel"),
	v.literal("unlink"),
);
export type DependentsAction = "cancel" | "unlink";

export const DEPENDENTS_SCAN_BUDGET = 3000;
export const DEPENDENTS_EDGE_CAP = 1000;
export const DEPENDENTS_NAMED_CAP = 20;
export const DEPENDENTS_CASCADE_CAP = 50;

const LIVE_STATUSES = ["todo", "in_progress", "blocked", "review"] as const;

/**
 * FALLBACK (the edge backfill has not completed): parent task id -> the live tasks
 * that list it in dependsOn, read by permanent organisation ID. A fleet parent
 * (no ID, or the operator's) reads the fleet's rows: no ID and the operator ID. A
 * client parent reads its own ID and the rows with NO ID: such a dependent is not
 * the client's, so the door's rights check decides it and may refuse the whole
 * close. Another ID's rows are never read.
 */
async function loadLiveDependents(
	ctx: MutationCtx,
	parent: Doc<"tasks">,
	operatorRef: OrgRef | undefined,
): Promise<Map<string, Doc<"tasks">[]>> {
	const orgIds = new Set<string | undefined>(
		isFleetStamp(orgRefOfRow({ clerkOrgId: parent.clerkOrgId }), operatorRef)
			? [undefined, operatorRef?.id ?? undefined]
			: [parent.clerkOrgId, undefined],
	);
	const byParent = new Map<string, Doc<"tasks">[]>();
	for (const orgId of orgIds) {
		for (const status of LIVE_STATUSES) {
			let scanned = 0;
			for await (const row of ctx.db
				.query("tasks")
				.withIndex("by_orgId_status_clerk_id", (q) =>
					q.eq("clerkOrgId", orgId).eq("status", status),
				)) {
				if (++scanned > DEPENDENTS_SCAN_BUDGET) {
					throw new ConvexError(
						`DEPENDENTS_SCAN_TOO_LARGE: more than ${DEPENDENTS_SCAN_BUDGET} ${status} tasks in one organisation partition — the dependents cannot be listed in one transaction, so the close is refused rather than decided on part of the table — ${JSON.stringify({ status, budget: DEPENDENTS_SCAN_BUDGET })}`,
					);
				}
				for (const parentId of new Set(row.dependsOn)) {
					const list = byParent.get(parentId);
					if (list === undefined) byParent.set(parentId, [row]);
					else list.push(row);
				}
			}
		}
	}
	for (const [parentId, rows] of byParent) {
		byParent.set(parentId, oldestFirst(rows));
	}
	return byParent;
}

/** Both lookups name, unlink and cancel in this order. */
const oldestFirst = (rows: Doc<"tasks">[]) =>
	[...rows].sort((a, b) => a._creationTime - b._creationTime);

/** The live dependents of a task, of the tenant the closing task belongs to. */
type DependentsLookup = (
	parentId: Doc<"tasks">["_id"],
) => Promise<Doc<"tasks">[]>;

/** Reads the dependents of a task from its edges, one parent at a time. */
function edgeLookup(
	ctx: MutationCtx,
	root: Doc<"tasks">,
	operatorRef: Awaited<ReturnType<typeof fleetOperatorRef>>,
): DependentsLookup {
	const owner = orgRefOfRow({ clerkOrgId: root.clerkOrgId });
	return async (parentId) => {
		const edges = await ctx.db
			.query("task_dependency_edges")
			.withIndex("by_parent", (q) => q.eq("parentId", parentId))
			.take(DEPENDENTS_EDGE_CAP + 1);
		if (edges.length > DEPENDENTS_EDGE_CAP) {
			throw new ConvexError(
				`DEPENDENTS_FANOUT_TOO_LARGE: more than ${DEPENDENTS_EDGE_CAP} tasks depend on ${parentId}, so its dependents cannot be listed in one transaction — the close is refused rather than decided on part of them — ${JSON.stringify({ taskId: parentId, cap: DEPENDENTS_EDGE_CAP })}`,
			);
		}
		const live: Doc<"tasks">[] = [];
		for (const edge of edges) {
			const child = await ctx.db.get(edge.childId);
			if (
				child === null ||
				!(LIVE_STATUSES as readonly string[]).includes(child.status)
			)
				continue;
			// An edge is a pointer, dependsOn is the fact: a stale edge names no dependent.
			if (!(child.dependsOn ?? []).includes(parentId)) continue;
			// The fallback's selection, row by row: the parent's tenant, or no ID at
			// all. Another organisation's row is never named, decided on or written.
			const stamp = orgRefOfRow({ clerkOrgId: child.clerkOrgId });
			if (
				!sameTenantStamp(stamp, owner, operatorRef) &&
				!isFleetStamp(stamp, undefined)
			)
				continue;
			live.push(child);
		}
		return oldestFirst(live);
	};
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
	const operatorRef = await fleetOperatorRef(ctx.db);
	let lookup: DependentsLookup;
	if (await edgeBackfillComplete(ctx.db)) {
		lookup = edgeLookup(ctx, parent, operatorRef);
	} else {
		const byParent = await loadLiveDependents(ctx, parent, operatorRef);
		lookup = async (id) => byParent.get(id) ?? [];
	}
	const direct = await lookup(parent._id);
	if (direct.length === 0) return { affected: 0 };

	if (action === undefined) {
		const named = direct.slice(0, DEPENDENTS_NAMED_CAP);
		const list = named
			.map((d) => `${d._id} (${titleFor(parent, d, operatorRef)}${d.status})`)
			.join("; ");
		const more =
			direct.length > named.length
				? ` and ${direct.length - named.length} more`
				: "";
		throw new ConvexError(
			`DEPENDENTS_REQUIRE_DECISION: task ${parent._id} is being ${args.outcome} and ${direct.length} live task(s) depend on it: ${list}${more}. A task that depends on a ${args.outcome} task never becomes startable. Say what happens to them: dependentsAction="unlink" removes this id from their dependsOn, dependentsAction="cancel" cancels them too. If the work was in fact delivered, close the task done (complete_task), never cancelled — ${JSON.stringify({ door: args.door, taskId: parent._id, dependents: named.map((d) => d._id), count: direct.length })}`,
		);
	}

	if (action === "unlink") {
		for (const dep of direct) {
			if (!args.canUnlink(dep))
				throw dependentDenied(args, dep, "unlink", operatorRef);
		}
		for (const dep of direct) {
			const remaining = (dep.dependsOn ?? []).filter((id) => id !== parent._id);
			await ctx.db.patch(dep._id, {
				dependsOn: remaining,
				updatedAt: args.now,
			});
			await syncEdgesDeferred(ctx, dep._id, remaining);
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
		if (!args.canCancel(dep))
			throw dependentDenied(args, dep, "cancel", operatorRef);
		if (order.length >= DEPENDENTS_CASCADE_CAP) {
			throw new ConvexError(
				`DEPENDENTS_CASCADE_TOO_LARGE: cancelling the dependents of ${parent._id} would retire more than ${DEPENDENTS_CASCADE_CAP} tasks — cancel or unlink in smaller steps, starting from the leaves — ${JSON.stringify({ taskId: parent._id, cap: DEPENDENTS_CASCADE_CAP })}`,
			);
		}
		retired.add(dep._id);
		order.push(dep);
		for (const next of await lookup(dep._id)) queue.push(next);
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
		const closed = closeTrailingSegmentOnExit(
			dep,
			dep.status,
			"cancelled",
			args.now,
		);
		if (closed !== undefined) patch.workSegments = closed;
		await ctx.db.patch(dep._id, patch);
	}
	return { affected: order.length };
}

/** `"title", ` for a dependent of the parent's organisation, nothing otherwise. */
function titleFor(
	parent: Doc<"tasks">,
	dependent: Doc<"tasks">,
	operatorRef: OrgRef | undefined,
): string {
	return sameTenantStamp(
		orgRefOfRow({ clerkOrgId: dependent.clerkOrgId }),
		orgRefOfRow({ clerkOrgId: parent.clerkOrgId }),
		operatorRef,
	)
		? `"${dependent.title}", `
		: "";
}

function dependentDenied(
	args: SettleDependentsArgs,
	dep: Doc<"tasks">,
	verb: string,
	operatorRef: OrgRef | undefined,
): ConvexError<string> {
	// The one RBAC_DENIED constructor of the inbox/task readers (inboxReader.rbacDenied),
	// never an open-coded refusal string.
	return rbacDenied(
		args.door,
		"dependents-right-missing",
		`dependentsAction="${verb}" on ${args.parent._id} needs the right to ${verb === "cancel" ? "cancel" : "edit"} its dependent ${dep._id} (${titleFor(args.parent, dep, operatorRef)}${dep.status}), which this caller does not hold — nothing was changed`,
	);
}
