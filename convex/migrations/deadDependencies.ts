// deadDependencies -- the fleet-wide sweep behind check_messages' `deadDependencies`
// block (task k174cre4s9jrzyabadtm7t4nax8k7dhr).
//
//   migrations/deadDependencies:inventory   (read-only, one page per call)
//       every live todo / blocked task, across all organisations, whose dependsOn
//       names a cancelled, failed or deleted task. Call it once per status and pass
//       {"cursor": <continueCursor>} until isDone. scripts/dead-dependencies-sweep.mjs
//       does the loop and prints the list and the count.
//
// Internal: reachable only with the deployment admin credential. Nothing is written.
// Ids, titles, organisation slugs and assignee names only; no task body.

import { ConvexError, v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { internalQuery } from "../_generated/server";
import { type DeadDependency, DEAD_DEP_LOOKUP_BUDGET, deadDependenciesOf } from "../lib/deadDependencies";
import { fleetOperatorRef } from "../lib/operatorOrg";

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;

const entryValidator = v.object({
	taskId: v.id("tasks"),
	title: v.string(),
	status: v.string(),
	orgId: v.union(v.string(), v.null()),
	assignedTo: v.union(v.string(), v.null()),
	createdBy: v.union(v.string(), v.null()),
	deadDependencies: v.array(
		v.object({
			taskId: v.id("tasks"),
			status: v.union(v.literal("cancelled"), v.literal("failed"), v.literal("missing")),
		}),
	),
});

export const inventory = internalQuery({
	args: {
		status: v.union(v.literal("todo"), v.literal("blocked")),
		cursor: v.optional(v.union(v.string(), v.null())),
		numItems: v.optional(v.number()),
	},
	returns: v.object({
		entries: v.array(entryValidator),
		// Frozen tasks in THIS page. The fleet count is the sum over every page of
		// both statuses; a lookup budget hit makes the page `partial`.
		deadCount: v.number(),
		scanned: v.number(),
		partial: v.boolean(),
		isDone: v.boolean(),
		continueCursor: v.string(),
	}),
	handler: async (ctx, args) => {
		const numItems = args.numItems ?? DEFAULT_PAGE_SIZE;
		if (!Number.isInteger(numItems) || numItems < 1 || numItems > MAX_PAGE_SIZE) {
			throw new ConvexError(
				`BAD_ARGS: numItems = ${numItems} is out of expected range 1-${MAX_PAGE_SIZE}.`,
			);
		}
		const page = await ctx.db
			.query("tasks")
			.withIndex("by_status", (q) => q.eq("status", args.status))
			.paginate({ numItems, cursor: args.cursor ?? null });
		const budget = { remaining: DEAD_DEP_LOOKUP_BUDGET };
		const operatorRef = await fleetOperatorRef(ctx.db);
		let partial = false;
		const entries: Array<{
			taskId: Id<"tasks">;
			title: string;
			status: string;
			orgId: string | null;
			assignedTo: string | null;
			createdBy: string | null;
			deadDependencies: DeadDependency[];
		}> = [];
		for (const task of page.page) {
			if ((task.dependsOn?.length ?? 0) === 0) continue;
			const { dead, exhausted } = await deadDependenciesOf(ctx, task, budget, operatorRef);
			if (exhausted) partial = true;
			if (dead.length === 0) continue;
			entries.push({
				taskId: task._id,
				title: task.title,
				status: task.status,
				orgId: task.orgId ?? null,
				assignedTo: task.assignedTo ?? null,
				createdBy: task.createdBy ?? null,
				deadDependencies: dead,
			});
		}
		return {
			entries,
			deadCount: entries.length,
			scanned: page.page.length,
			partial,
			isDone: page.isDone,
			continueCursor: page.continueCursor,
		};
	},
});
