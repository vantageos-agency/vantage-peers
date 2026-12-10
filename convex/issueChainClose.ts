//
// Issue-closed chain cancel — shared by the GitHub webhook (`issues` + `closed`)
// and the 6h issueClosedSweep.
//
// A GitHub issue opened through the webhook spawns a mission `Fix #N — <title>`
// plus a T0..T12/13 cascade of automation rows. When the issue is closed those
// rows must leave the open set — but they must be CANCELLED, not completed:
// they were never performed, so "done" would be a false record of work. Only
// rows that are provably untouched are cancelled (status todo, created by the
// automation, never started). A row someone started, a row a human created, and
// every row already past todo are left exactly as they are.
//

import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";

/** Tasks examined per transaction by `cancelUntouchedChain` (R-31). */
export const CHAIN_CANCEL_BATCH_SIZE = 200;

/** Author the automation stamps on the rows it spawns (convex/http.ts webhook). */
const AUTOMATION_CREATOR = "system";

export const cancelUntouchedChain = internalMutation({
	args: {
		missionId: v.id("missions"),
		// "<owner/repo>#N" — named in every cancelReason so the row says why.
		issueRef: v.string(),
		// Why the chain is being closed: the closing path (webhook / sweep).
		reason: v.string(),
		// Continuation cursor over the mission's todo rows (R-31). Callers omit it.
		cursor: v.optional(v.string()),
	},
	returns: v.object({
		cancelled: v.number(),
		leftOpen: v.number(),
	}),
	handler: async (ctx, args) => {
		const now = Date.now();
		const cancelReason = `issue closed on GitHub: ${args.issueRef} — automation chain row never started`;

		// Cancelled, not done: these rows were never performed. A closed row leaves
		// the (mission, "todo") range, so the page cursor keeps walking forward over
		// rows that stay (human-touched / human-created) without re-reading them.
		const page = await ctx.db
			.query("tasks")
			.withIndex("by_mission", (q) =>
				q.eq("missionId", args.missionId).eq("status", "todo"),
			)
			.paginate({
				numItems: CHAIN_CANCEL_BATCH_SIZE,
				cursor: args.cursor ?? null,
			});

		let cancelled = 0;
		let leftOpen = 0;
		for (const task of page.page) {
			const untouched =
				task.createdBy === AUTOMATION_CREATOR &&
				task.startedAt === undefined &&
				(task.workSegments === undefined || task.workSegments.length === 0);
			if (!untouched) {
				leftOpen++;
				continue;
			}
			await ctx.db.patch(task._id, {
				status: "cancelled" as const,
				cancelledBy: AUTOMATION_CREATOR,
				cancelReason,
				updatedAt: now,
				// Leaving the open set clears the explicit queue position.
				queueRank: undefined,
			});
			cancelled++;
		}

		if (!page.isDone) {
			await ctx.scheduler.runAfter(
				0,
				internal.issueChainClose.cancelUntouchedChain,
				{
					missionId: args.missionId,
					issueRef: args.issueRef,
					reason: args.reason,
					cursor: page.continueCursor,
				},
			);
			console.log(
				`[issueChainClose] ${args.reason} missionId=${args.missionId} issueRef=${args.issueRef} cancelled=${cancelled} leftOpen=${leftOpen} (continuing)`,
			);
			return { cancelled, leftOpen };
		}

		// Last page: the mission becomes terminal only when NO open task remains
		// anywhere in it. A started or human row is still live work.
		const mission = await ctx.db.get(args.missionId);
		let anyOpen = false;
		for (const status of ["todo", "in_progress", "review", "blocked"] as const) {
			const row = await ctx.db
				.query("tasks")
				.withIndex("by_mission", (q) =>
					q.eq("missionId", args.missionId).eq("status", status),
				)
				.first();
			if (row !== null) {
				anyOpen = true;
				break;
			}
		}
		if (
			mission !== null &&
			!anyOpen &&
			mission.status !== "cancelled" &&
			mission.status !== "complete"
		) {
			await ctx.db.patch(args.missionId, {
				status: "cancelled" as const,
				cancelledBy: AUTOMATION_CREATOR,
				cancelReason,
				updatedAt: now,
			});
		}

		console.log(
			`[issueChainClose] ${args.reason} missionId=${args.missionId} issueRef=${args.issueRef} cancelled=${cancelled} leftOpen=${leftOpen} missionTerminal=${!anyOpen}`,
		);
		return { cancelled, leftOpen };
	},
});
