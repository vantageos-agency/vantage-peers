// dependencyEdges — builds `task_dependency_edges` for the tasks whose dependsOn predates it
// (task k171kw957rhj6yda2b72bvwrp58mh4na).
//
// Deploy order (the PR states it too):
//   1. deploy the schema and the code. Every writer of dependsOn now keeps the edges
//      equal to it. The dependents lookup still SCANS the organisation, because the
//      marker below is absent, so nothing is missed in the meantime.
//   2. migrations/dependencyEdges:inventory   read-only dry run, one page per call.
//      Pass {"cursor": <continueCursor>} until isDone; sum the counts.
//   3. migrations/dependencyEdges:backfill    writes the missing edges, one page per call,
//      same cursor loop. Idempotent: an edge that exists is never written twice.
//   4. run the inventory again; missingEdges must sum to 0.
//   5. migrations/dependencyEdges:markComplete  writes the marker; from then on the
//      dependents lookup reads the edges and no organisation size can block a close.
//   ROLLBACK  migrations/dependencyEdges:rollback  removes the marker FIRST (the lookup
//      falls back to the scan at once), then deletes the edges, `numItems` per call
//      until isDone. dependsOn itself is never touched by any door here.
//
// Internal: reachable only with the deployment admin credential. Ids and counts only.

import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import { distinctIds } from "../lib/dependencyEdges";

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;
/** Edges of one task read per page row; a dependsOn array holds at most 8192 ids. */
const EDGES_OF_TASK_CAP = 8193;
/** Missing pairs LISTED per page (the count is exact whatever this is). */
const MISSING_LIST_CAP = 200;

function pageSize(raw: number | undefined): number {
	const numItems = raw ?? DEFAULT_PAGE_SIZE;
	if (!Number.isInteger(numItems) || numItems < 1 || numItems > MAX_PAGE_SIZE) {
		throw new ConvexError(
			`BAD_ARGS: numItems = ${numItems} is out of expected range 1-${MAX_PAGE_SIZE}.`,
		);
	}
	return numItems;
}

type Comparison = {
	missing: Id<"tasks">[];
	present: number;
	stale: number;
	expected: number;
};

/** One task's dependsOn against the edges it has: what is missing, present, and stale. */
async function compare(
	task: Doc<"tasks">,
	edgesOf: (id: Id<"tasks">) => Promise<Array<Doc<"task_dependency_edges">>>,
): Promise<Comparison> {
	const wanted = distinctIds(task.dependsOn);
	const edges = await edgesOf(task._id);
	const have = new Set<string>(edges.map((e) => e.parentId));
	const want = new Set<string>(wanted);
	return {
		missing: wanted.filter((id) => !have.has(id)),
		present: wanted.length - wanted.filter((id) => !have.has(id)).length,
		stale: [...have].filter((id) => !want.has(id)).length,
		expected: wanted.length,
	};
}

export const inventory = internalQuery({
	args: {
		cursor: v.optional(v.union(v.string(), v.null())),
		numItems: v.optional(v.number()),
	},
	returns: v.object({
		scanned: v.number(),
		tasksWithDependsOn: v.number(),
		expectedEdges: v.number(),
		presentEdges: v.number(),
		missingEdges: v.number(),
		staleEdges: v.number(),
		missing: v.array(
			v.object({ childId: v.id("tasks"), parentId: v.id("tasks") }),
		),
		isDone: v.boolean(),
		continueCursor: v.string(),
	}),
	handler: async (ctx, args) => {
		const page = await ctx.db.query("tasks").paginate({
			numItems: pageSize(args.numItems),
			cursor: args.cursor ?? null,
		});
		const edgesOf = (id: Id<"tasks">) =>
			ctx.db
				.query("task_dependency_edges")
				.withIndex("by_child", (q) => q.eq("childId", id))
				.take(EDGES_OF_TASK_CAP);
		let tasksWithDependsOn = 0;
		let expectedEdges = 0;
		let presentEdges = 0;
		let missingEdges = 0;
		let staleEdges = 0;
		const missing: Array<{ childId: Id<"tasks">; parentId: Id<"tasks"> }> = [];
		for (const task of page.page) {
			const c = await compare(task, edgesOf);
			if (c.expected > 0) tasksWithDependsOn++;
			expectedEdges += c.expected;
			presentEdges += c.present;
			missingEdges += c.missing.length;
			staleEdges += c.stale;
			for (const parentId of c.missing) {
				if (missing.length < MISSING_LIST_CAP)
					missing.push({ childId: task._id, parentId });
			}
		}
		return {
			scanned: page.page.length,
			tasksWithDependsOn,
			expectedEdges,
			presentEdges,
			missingEdges,
			staleEdges,
			missing,
			isDone: page.isDone,
			continueCursor: page.continueCursor,
		};
	},
});

export const backfill = internalMutation({
	args: {
		cursor: v.optional(v.union(v.string(), v.null())),
		numItems: v.optional(v.number()),
	},
	returns: v.object({
		scanned: v.number(),
		inserted: v.number(),
		isDone: v.boolean(),
		continueCursor: v.string(),
	}),
	handler: async (ctx, args) => {
		const page = await ctx.db.query("tasks").paginate({
			numItems: pageSize(args.numItems),
			cursor: args.cursor ?? null,
		});
		const edgesOf = (id: Id<"tasks">) =>
			ctx.db
				.query("task_dependency_edges")
				.withIndex("by_child", (q) => q.eq("childId", id))
				.take(EDGES_OF_TASK_CAP);
		let inserted = 0;
		for (const task of page.page) {
			if ((task.dependsOn?.length ?? 0) === 0) continue;
			const c = await compare(task, edgesOf);
			for (const parentId of c.missing) {
				await ctx.db.insert("task_dependency_edges", {
					parentId,
					childId: task._id,
				});
				inserted++;
			}
		}
		return {
			scanned: page.page.length,
			inserted,
			isDone: page.isDone,
			continueCursor: page.continueCursor,
		};
	},
});

export const markComplete = internalMutation({
	args: {},
	returns: v.object({ marked: v.boolean() }),
	handler: async (ctx) => {
		const existing = await ctx.db
			.query("task_dependency_edge_backfill")
			.first();
		if (existing !== null) return { marked: false };
		await ctx.db.insert("task_dependency_edge_backfill", {
			completedAt: Date.now(),
		});
		return { marked: true };
	},
});

export const rollback = internalMutation({
	args: { numItems: v.optional(v.number()) },
	returns: v.object({
		markerRemoved: v.boolean(),
		deleted: v.number(),
		isDone: v.boolean(),
	}),
	handler: async (ctx, args) => {
		const limit = pageSize(args.numItems);
		let markerRemoved = false;
		for (const marker of await ctx.db
			.query("task_dependency_edge_backfill")
			.take(10)) {
			await ctx.db.delete(marker._id);
			markerRemoved = true;
		}
		const edges = await ctx.db.query("task_dependency_edges").take(limit);
		for (const edge of edges) await ctx.db.delete(edge._id);
		return {
			markerRemoved,
			deleted: edges.length,
			isDone: edges.length < limit,
		};
	},
});
