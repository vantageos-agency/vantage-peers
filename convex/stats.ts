import { hasFleetRead } from "@vantageos/cloud-identity";
import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { query } from "./lib/functions";
import {
	withOrgScope,
	requireResolvedCaller,
	requireScope,
	filterByOrgScope,
	isMcpBoundMaster,
	verifiedActorValidator,
} from "./lib/auth";
import { requireFleetAgentActor } from "./lib/fleetActors";
import { requireFleetDoor } from "./lib/fleetStanding";

// ─────────────────────────────────────────────────────────────────────────────
// orchestratorStats — server-side aggregation for the VantagePeers Dashboard
// /dashboard/stats page.
//
// Replaces the previous client-side flow:
//   tasks.list({}) + profiles.listProfiles + computeOrchestratorStats
//
// Strategy:
//   1. Fetch all tasks in a single bounded pass (cap: 5000 rows).
//      Current task table is <1500 rows. At orchestrator scale > 10-15 the
//      prior client-side approach sent the full payload across the wire and
//      aggregated in the browser. This query keeps aggregation server-side.
//   2. Group tasks in-memory by assignedTo.
//   3. Derive 5 metrics per orchestrator: throughputByDay, queueSize,
//      staleHours, completionRate, blockerCount.
//   4. Only orchestrators that have at least one task are returned. The
//      dashboard consumer merges this with profiles.listProfiles to include
//      zero-task orchestrators if needed.
//
// Median execution time target: < 500ms (verify post-deploy with console.time).
// ─────────────────────────────────────────────────────────────────────────────

// Maximum tasks to load in one pass. Defensive cap.
const TASK_CAP = 5000;

// 30-day ceiling for stale-hours calculation (720h).
const MAX_STALE_HOURS = 720;

type StatsWindow = "24h" | "7d" | "30d";

function windowMs(window: StatsWindow): number { // rate-limit exception: stats-aggregation display window (24h/7d/30d), not a rate limiter; the query is auth-gated (withOrgScope/requireScope) and read-bounded (TASK_CAP=5000).
	switch (window) {
		case "24h":
			return 24 * 60 * 60 * 1_000;
		case "7d":
			return 7 * 24 * 60 * 60 * 1_000;
		case "30d":
			return 30 * 24 * 60 * 60 * 1_000;
	}
}

function numDaysForWindow(window: StatsWindow): number {
	switch (window) {
		case "24h":
			return 1;
		case "7d":
			return 7;
		case "30d":
			return 30;
	}
}

/** Returns ISO date string YYYY-MM-DD for a given timestamp. */
function dayLabel(ts: number): string {
	return new Date(ts).toISOString().slice(0, 10);
}

export const orchestratorStats = query({
	args: {
		window: v.union(v.literal("24h"), v.literal("7d"), v.literal("30d")),
		// The acting agent the MCP transport verified, for a call that reaches
		// Convex as the fleet service account. Required of that account.
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: v.array(
		v.object({
			orchestratorId: v.string(),
			throughputByDay: v.array(
				v.object({ day: v.string(), count: v.number() }),
			),
			queueSize: v.number(),
			staleHours: v.number(),
			completionRate: v.number(),
			blockerCount: v.number(),
		}),
	),
	handler: async (ctx, args) => {
		// ── Beta multi-tenant scope gate ─────────────────────────────────────
		// Master scope (Laurent / Alpha) returns all orchestrators unchanged.
		// Client orgs with "view-stats-aggregated" see their own orchestrators.
		// Client orgs with "cross-tenant-read" bypass orchestrator filtering.
		// R-50: reactively-subscribed public query — refuseWithoutThrow
		// narrows the signed-in-no-org branch to a typed-empty result instead
		// of a throw (the requireScope call below would otherwise throw for
		// that same caller).
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		// R-54: the fleet service account is master over every tenant, so it is
		// served only with the acting agent's verified ID. `requireFleetAgentActor`
		// believes the claim from that account alone, loads the agents row BY ID
		// and refuses an agent of any other organisation than the operator's;
		// with no claim it refuses (RBAC_DENIED `verified-actor-required`). A
		// dashboard session is not the service account and carries no claim.
		if (isMcpBoundMaster(scope) || args.verifiedActor !== undefined) {
			await requireFleetAgentActor(ctx, scope, args.verifiedActor, "stats:orchestratorStats");
		}
		// Coded refusal, never an empty array: anonymous and signed-in-no-org
		// callers RAISE RBAC_DENIED (the dashboard route error boundary renders
		// it as a refusal), a member lacking the scope is refused by requireScope.
		// isolation-contract: alsoRefusePreOrg raises at a signed-in-no-organisation
		// caller although this read is subscribed. Subscribers (vantage-peers-dashboard):
		// app/[locale]/dashboard/stats/page.tsx:43. The dashboard org gate (lib/auth/dashboardGate.ts, dashboard PR #62 at
		// 0466fac) never mounts a protected page for a session with no organisation
		// (reason "no-organisation" -> redirect to /closed-beta), so no mounted render
		// reaches this read for that caller. Enumeration (run in vantage-peers-dashboard):
		// grep -rn "api\.dashboard\.\|api\.stats\." --include=*.tsx --include=*.ts app components hooks lib contexts providers
		// The fleet is the package's `fleet` standing (the operator human is the
		// fleet for READS); anonymous and signed-in-no-org callers RAISE.
		const fleet = await requireFleetDoor(
			ctx,
			scope,
			"stats:orchestratorStats",
			{ alsoRefusePreOrg: true, operatorHumanMayRead: true },
		);
		if (!fleet) {
			requireScope(scope, "view-stats-aggregated");
		}

		// Performance instrumentation — visible in Convex dashboard logs.
		// Remove once median < 500ms is confirmed in production.
		console.time("orchestratorStats");

		const now = Date.now();
		const cutoff = now - windowMs(args.window);
		const numDays = numDaysForWindow(args.window);

		// Single bounded fetch across the full tasks table.
		// No index needed here since we aggregate across ALL orchestrators.
		// The by_assignee index would require N separate index scans (one per
		// orchestrator), which is worse than one linear pass when N > 2.
		// R-55: every caller-dependent predicate is applied BEFORE the cap.
		//   - tenant: the member's own org leads the index range (`by_orgId_clerk_id`), so a
		//     foreign org's row is never read and cannot occupy a slot;
		//   - roster: `filterByOrgScope` runs per streamed row, ahead of the count
		//     that the cap bounds, so a row the roster does not admit never uses a
		//     slot either (a flood of out-of-roster rows older than the cap used to
		//     push a rostered row out of the window and the aggregate silently
		//     dropped it).
		// The aggregates below are computed over this narrowed set.
		// Rows with no organisation ID never match: fleet-only.
		const memberOrg = fleet ? null : (scope.orgClerkId ?? null);
		const tasks: Doc<"tasks">[] = [];
		if (memberOrg !== null) {
			for await (const task of ctx.db
				.query("tasks")
				.withIndex("by_orgId_clerk_id", (q) => q.eq("clerkOrgId", memberOrg))) {
				if (filterByOrgScope([task], scope).length === 0) continue;
				tasks.push(task);
				if (tasks.length >= TASK_CAP) break;
			}
		} else if (hasFleetRead(scope)) {
			tasks.push(...(await ctx.db.query("tasks").take(TASK_CAP)));
		}

		// Group tasks by assignedTo
		type TaskRow = (typeof tasks)[number];
		const byOrchestrator = new Map<string, TaskRow[]>();
		for (const task of tasks) {
			const bucket = byOrchestrator.get(task.assignedTo);
			if (bucket !== undefined) {
				bucket.push(task);
			} else {
				byOrchestrator.set(task.assignedTo, [task]);
			}
		}

		const result = Array.from(byOrchestrator.entries()).map(
			([orchestratorId, mine]) => {
				// ── Throughput: tasks completed within window, grouped by day ─────────
				const byDay: Record<string, number> = {};
				for (const t of mine) {
					if (t.status !== "done") continue;
					const completedTs = t.completedAt ?? t.updatedAt;
					if (completedTs < cutoff) continue;
					const day = dayLabel(completedTs);
					byDay[day] = (byDay[day] ?? 0) + 1;
				}

				// Build zero-filled ascending day series for the window
				const throughputByDay: { day: string; count: number }[] = [];
				for (let i = numDays - 1; i >= 0; i--) {
					const day = dayLabel(now - i * 86_400_000);
					throughputByDay.push({ day, count: byDay[day] ?? 0 });
				}

				// ── Queue size: todo tasks (all-time, not windowed) ───────────────────
				const queueSize = mine.filter((t) => t.status === "todo").length;

				// ── Stale in-progress: max age in hours of any in_progress task ───────
				const inProgress = mine.filter((t) => t.status === "in_progress");
				let staleHours = 0;
				if (inProgress.length > 0) {
					for (const t of inProgress) {
						const ageHours = Math.floor(
							(now - (t.startedAt ?? t.createdAt)) / 3_600_000,
						);
						const capped = Math.min(ageHours, MAX_STALE_HOURS);
						if (capped > staleHours) staleHours = capped;
					}
				}

				// ── Completion rate: done / total (all-time, per orchestrator) ────────
				const total = mine.length;
				const doneCount = mine.filter((t) => t.status === "done").length;
				const completionRate =
					total === 0 ? 0 : Math.round((doneCount / total) * 100);

				// ── Blocker count: tasks in blocked status ────────────────────────────
				const blockerCount = mine.filter((t) => t.status === "blocked").length;

				return {
					orchestratorId,
					throughputByDay,
					queueSize,
					staleHours,
					completionRate,
					blockerCount,
				};
			},
		);

		console.timeEnd("orchestratorStats");

		return result;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// fleetStats — REAL, server-side totals for the VantagePeers Cloud fleet.
//
// Problem: MCP tools (list_missions/list_tasks) paginate with a SCAN_CAP
// (~2000 rows) so they can only ever report a floor ("at least N"), never a
// true total. Counting must happen server-side, inside Convex, where a single
// tool call has no MCP response cap — but a single Convex function execution
// still has a 16MB data limit.
//
// Approach chosen: STREAMING COUNT via `for await (const row of query)`, the
// idiom Convex's own guidelines specify for exactly this situation ("When
// using async iteration, don't use `.collect()` or `.take(n)` on the result
// of a query — instead use `for await` syntax"). This streams rows lazily
// from the database rather than materializing the whole matching set in
// memory, so it cannot OOM regardless of table size. It is ALSO the correct
// choice operationally: Convex only permits a single `.paginate()` cursor per
// function execution (verified against the real dev deployment — a second
// `.paginate()` call, even from a separate nested `ctx.runQuery`, throws
// "This query or mutation function ran multiple paginated queries"), so
// `.paginate()` cannot be looped 10+ times (once per status) inside one
// query. `for await` has no such restriction and can be used any number of
// times in a single execution.
//   - missions and tasks are counted PER STATUS using `.withIndex("by_status",
//     ...)` (both tables have a `by_status` index — see convex/schema.ts) —
//     one `for await` stream per status, only incrementing a counter, never
//     buffering matched rows.
//   - businessUnits ("bus") and missionTemplates have no status dimension to
//     slice by, so they are counted with the SAME streaming pattern against
//     the full table (no index needed — small control tables).
//   - Every status enum literal is initialized to 0 before the loop runs, so a
//     status with zero rows is returned as an explicit 0, never omitted
//     (measurement-integrity: a missing key would be indistinguishable from
//     "didn't check").
//
// Auth: internal fleet-operations surface, same gate as orchestratorStats —
// master scope (Laurent / Alpha) sees the full fleet; client orgs need the
// "view-stats-aggregated" scope. There is no per-row org filtering here
// (these are fleet-wide totals, not tenant-scoped data), so a client org
// without that scope is rejected outright rather than silently filtered.
// ─────────────────────────────────────────────────────────────────────────────

const MISSION_STATUSES = [
	"brainstorm",
	"plan",
	"execute",
	"validate",
	"complete",
] as const;

// T1 status-completeness fix (same class as the mcp-server createTaskOutputSchema
// gap) — this list was missing "cancelled" (a first-class terminal status,
// undercounting `tasksTotal` for every cancelled task fleet-wide) before this
// change; T1 adds "failed" and this fix adds "cancelled" in the same pass so
// the byStatus breakdown + total are a complete mirror of every terminal
// status in convex/schema.ts's tasks.status union, not just "done".
const TASK_STATUSES = [
	"todo",
	"in_progress",
	"review",
	"blocked",
	"done",
	"cancelled",
	"failed",
	"parked",
] as const;

/**
 * Streams every row of `table` and counts it. Never `.collect()`/`.take()` —
 * `for await` lazily pulls one row at a time from the database, so a table of
 * any size cannot be materialized in memory at once and cannot OOM.
 */
async function countAllStreamed(
	ctx: QueryCtx,
	table: "businessUnits" | "missionTemplates" | "messages",
): Promise<number> {
	let total = 0;
	for await (const _row of ctx.db.query(table)) {
		total++;
	}
	return total;
}

/**
 * Streams every row of `table` matching `status` via the table's `by_status`
 * index and counts it. Same streaming guarantee as `countAllStreamed` — bounds
 * the working set to one row at a time, cannot OOM.
 */
async function countByStatusStreamed(
	ctx: QueryCtx,
	table: "missions" | "tasks",
	status: string,
): Promise<number> {
	let total = 0;
	for await (const _row of ctx.db
		.query(table)
		.withIndex("by_status", (q) => q.eq("status", status as never))) {
		total++;
	}
	return total;
}

/**
 * Streams every row of `messageReceipts` and splits the count into
 * read/unread buckets.
 *
 * Modeling decision: read state lives on `messageReceipts.readAt` (see
 * convex/schema.ts) — `undefined` means unread, a numeric ms-epoch means
 * read. There is one receipt row PER RECIPIENT per message (a broadcast
 * message fans out into N receipt rows), so this counts receipts, not
 * messages — the correct unit for "how many read/unread notifications exist
 * across the fleet". `by_recipient_unread` and `by_instance_unread` both
 * require an equality prefix (recipient / recipientInstanceId) that a
 * fleet-wide count does not have, so — same as `countAllStreamed` — this
 * streams the full table via `for await`, never `.collect()`/`.take()`.
 */
async function countReceiptsByReadStatusStreamed(
	ctx: QueryCtx,
): Promise<{ read: number; unread: number }> {
	let read = 0;
	let unread = 0;
	for await (const receipt of ctx.db.query("messageReceipts")) {
		if (receipt.readAt === undefined) {
			unread++;
		} else {
			read++;
		}
	}
	return { read, unread };
}

// ─────────────────────────────────────────────────────────────────────────────
// openTaskCountsByOrchestrator — TRUE, non-page-capped, per-orchestrator open
// task counts (VP task k17f9ssm4jbpc4jyfwembkdmnd8dfekn).
//
// Problem: the MCP `list_tasks` path pages at 200 rows, so it can never total
// a station beyond that cap ("at least N"), which is how a client incident
// sat urgent+open 40 days unseen at a station whose open queue exceeded 200.
//
// Approach: stream the `tasks` table ONCE via `for await` (same streaming
// guarantee as `countAllStreamed`/`countByStatusStreamed` above — never
// `.collect()`, cannot OOM regardless of table size) and bucket every row by
// `assignedTo` in memory, counting only the four OPEN states
// {todo, in_progress, blocked, review}. A second single pass over `profiles`
// (also streamed) folds in every orchestrator that has a peer profile but zero
// open tasks, so a station with an empty queue is returned as an explicit
// 0-row rather than being silently absent from the array — the required
// positive control (measurement-integrity: "missing" must never be
// indistinguishable from "checked and found zero").
// ─────────────────────────────────────────────────────────────────────────────

const OPEN_TASK_STATUSES = ["todo", "in_progress", "blocked", "review"] as const;

type OpenBucket = {
	todo: number;
	inProgress: number;
	blocked: number;
	review: number;
	totalOpen: number;
	oldestOpenMs: number | null;
};

function emptyBucket(): OpenBucket {
	return { todo: 0, inProgress: 0, blocked: 0, review: 0, totalOpen: 0, oldestOpenMs: null };
}

export const openTaskCountsByOrchestrator = query({
	args: {
		// The acting agent the MCP transport verified, for a call that reaches
		// Convex as the fleet service account (which carries no organisation of
		// its own). Required of that account: the claimless call is refused.
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: v.array(
		v.object({
			orchestrator: v.string(),
			todo: v.number(),
			inProgress: v.number(),
			blocked: v.number(),
			review: v.number(),
			totalOpen: v.number(),
			oldestOpenMs: v.union(v.number(), v.null()),
		}),
	),
	handler: async (ctx, args) => {
		// Fleet-operations surface — same gate as fleetStats.
		// R-50: reactively-subscribed public query — refuseWithoutThrow
		// narrows the signed-in-no-org branch to a typed-empty result instead
		// of a throw.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		// R-54: the fleet service account is master over every tenant, so it is
		// served only with the acting agent's verified ID. `requireFleetAgentActor`
		// believes the claim from that account alone, loads the agents row BY ID
		// and refuses an agent of any other organisation than the operator's;
		// with no claim it refuses (RBAC_DENIED `verified-actor-required`). A
		// dashboard session is not the service account and carries no claim.
		if (isMcpBoundMaster(scope) || args.verifiedActor !== undefined) {
			await requireFleetAgentActor(ctx, scope, args.verifiedActor, "stats:openTaskCountsByOrchestrator");
		}
		if (scope.refused) return [];
		if (!scope.isMaster) {
			requireScope(scope, "view-stats-aggregated");
		}

		const byOrchestrator = new Map<string, OpenBucket>();

		// Buckets one OPEN task by assignedTo x status. Non-open statuses
		// (done/cancelled/failed) are never counted.
		const countTask = (task: Doc<"tasks">) => {
			const status = task.status as (typeof OPEN_TASK_STATUSES)[number] | string;
			const isOpen = (OPEN_TASK_STATUSES as readonly string[]).includes(status);
			if (!isOpen) return;

			let bucket = byOrchestrator.get(task.assignedTo);
			if (bucket === undefined) {
				bucket = emptyBucket();
				byOrchestrator.set(task.assignedTo, bucket);
			}

			if (status === "todo") bucket.todo++;
			else if (status === "in_progress") bucket.inProgress++;
			else if (status === "blocked") bucket.blocked++;
			else if (status === "review") bucket.review++;
			bucket.totalOpen++;

			if (bucket.oldestOpenMs === null || task._creationTime < bucket.oldestOpenMs) {
				bucket.oldestOpenMs = task._creationTime;
			}
		};

		if (scope.isMaster) {
			// Master: a single streamed pass over the ENTIRE tasks table — never
			// `.collect()` or `.take()`. Non-open statuses are read but not counted,
			// which is still a single linear pass (no per-status re-query).
			for await (const task of ctx.db.query("tasks")) {
				countTask(task);
			}
			// Second streamed pass over profiles: fold in every orchestrator that
			// has a peer profile but zero open tasks, so it appears as an explicit
			// 0-row instead of being absent from the result.
			for await (const profile of ctx.db.query("profiles")) {
				if (!byOrchestrator.has(profile.orchestratorId)) {
					byOrchestrator.set(profile.orchestratorId, emptyBucket());
				}
			}
		} else if (scope.orgClerkId !== undefined) {
			// R-11: an org member's tenant predicate is the LEADING EQUALITY of the
			// index it reads (`by_orgId_status_clerk_id`, keyed on the org's permanent
			// ID — the key `sameOrg` compares), one range per OPEN status, so a
			// foreign org's task is never read, counted or bucketed: no "read
			// everything, then filter" pass. A member whose org has no ID yet
			// (expand phase) matches no row under `sameOrg`, so it reads none. The
			// roster narrowing stays a per-row intersect ON TOP of the tenant range
			// (`filterByOrgScope`, the same helper as `orchestratorStats`): a client
			// org sees its OWN orchestrators only (doctrine comment stats.ts:82).
			const orgClerkId = scope.orgClerkId;
			for (const status of OPEN_TASK_STATUSES) {
				for await (const task of ctx.db
					.query("tasks")
					.withIndex("by_orgId_status_clerk_id", (q) =>
						q.eq("clerkOrgId", orgClerkId).eq("status", status),
					)) {
					if (filterByOrgScope([task], scope).length === 0) continue;
					countTask(task);
				}
			}
			// No profile zero-fill for a member, as before: a profile row carries no
			// tenant stamp, so the roster filter this pass used to apply admitted
			// none of them for an org-scoped caller. Skipping the pass changes no
			// served row and stops reading the fleet's profiles on a member's behalf.
		}

		return Array.from(byOrchestrator.entries()).map(([orchestrator, bucket]) => ({
			orchestrator,
			todo: bucket.todo,
			inProgress: bucket.inProgress,
			blocked: bucket.blocked,
			review: bucket.review,
			totalOpen: bucket.totalOpen,
			oldestOpenMs: bucket.oldestOpenMs,
		}));
	},
});

export const fleetStats = query({
	args: {
		// The acting agent the MCP transport verified, for a call that reaches
		// Convex as the fleet service account (which carries no organisation of
		// its own). Required of that account: the claimless call is refused.
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: v.object({
		bus: v.object({ total: v.number() }),
		missions: v.object({
			total: v.number(),
			byStatus: v.object({
				brainstorm: v.number(),
				plan: v.number(),
				execute: v.number(),
				validate: v.number(),
				complete: v.number(),
			}),
		}),
		tasks: v.object({
			total: v.number(),
			byStatus: v.object({
				todo: v.number(),
				in_progress: v.number(),
				review: v.number(),
				blocked: v.number(),
				done: v.number(),
				cancelled: v.number(),
				failed: v.number(),
				parked: v.number(),
			}),
		}),
		missionTemplates: v.object({ total: v.number() }),
		messages: v.object({
			total: v.number(),
			byReadStatus: v.object({
				read: v.number(),
				unread: v.number(),
			}),
		}),
		generatedAt: v.number(),
	}),
	handler: async (ctx, args) => {
		// ── Beta multi-tenant scope gate ─────────────────────────────────────
		// R-50: reactively-subscribed public query — refuseWithoutThrow
		// narrows the signed-in-no-org branch to a typed-empty (all-zero)
		// result instead of a throw.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		// R-54: the fleet service account is master over every tenant, so it is
		// served only with the acting agent's verified ID. `requireFleetAgentActor`
		// believes the claim from that account alone, loads the agents row BY ID
		// and refuses an agent of any other organisation than the operator's;
		// with no claim it refuses (RBAC_DENIED `verified-actor-required`). A
		// dashboard session is not the service account and carries no claim.
		if (isMcpBoundMaster(scope) || args.verifiedActor !== undefined) {
			await requireFleetAgentActor(ctx, scope, args.verifiedActor, "stats:fleetStats");
		}
		if (scope.refused) {
			return {
				bus: { total: 0 },
				missions: {
					total: 0,
					byStatus: {
						brainstorm: 0,
						plan: 0,
						execute: 0,
						validate: 0,
						complete: 0,
					},
				},
				tasks: {
					total: 0,
					byStatus: {
						todo: 0,
						in_progress: 0,
						review: 0,
						blocked: 0,
						done: 0,
						cancelled: 0,
						failed: 0,
						parked: 0,
					},
				},
				missionTemplates: { total: 0 },
				messages: {
					total: 0,
					byReadStatus: { read: 0, unread: 0 },
				},
				generatedAt: Date.now(),
			};
		}
		// FLEET MASTER ONLY (R-11). These are fleet-wide totals over tables that
		// are not all tenant-keyed (missions, missionTemplates and businessUnits
		// carry no org index), and an org member holding `view-stats-aggregated`
		// used to be served every tenant's counts. A member is refused, and
		// refused by RAISING: a zeroed or narrowed aggregate would be a fabricated
		// figure, not an absent one (.claude/rules/refusal-is-distinguishable-from-
		// absence.md). isolation-contract: no reactive subscriber. Enumerated by
		// command against vantage-peers-dashboard (bd52245):
		//   grep -rn "fleetStats" --include=*.tsx --include=*.ts app components hooks lib contexts providers -> 0 hits
		// and mcp-server/src (grep -rn fleetStats mcp-server/src -> 0 hits). The
		// signed-in-no-organisation caller keeps its typed result above, unchanged.
		requireResolvedCaller(scope, "stats:fleetStats", { masterOnly: true });

		// bus (businessUnits) — no status dimension, count all rows.
		const busTotal = await countAllStreamed(ctx, "businessUnits");

		// missions — per-status via by_status index, explicit 0 for empty statuses.
		const missionsByStatus: Record<(typeof MISSION_STATUSES)[number], number> = {
			brainstorm: 0,
			plan: 0,
			execute: 0,
			validate: 0,
			complete: 0,
		};
		for (const status of MISSION_STATUSES) {
			missionsByStatus[status] = await countByStatusStreamed(ctx, "missions", status);
		}
		const missionsTotal = Object.values(missionsByStatus).reduce((a, b) => a + b, 0);

		// tasks — per-status via by_status index, explicit 0 for empty statuses.
		const tasksByStatus: Record<(typeof TASK_STATUSES)[number], number> = {
			todo: 0,
			in_progress: 0,
			review: 0,
			blocked: 0,
			done: 0,
			cancelled: 0,
			failed: 0,
			parked: 0,
		};
		for (const status of TASK_STATUSES) {
			tasksByStatus[status] = await countByStatusStreamed(ctx, "tasks", status);
		}
		const tasksTotal = Object.values(tasksByStatus).reduce((a, b) => a + b, 0);

		// missionTemplates — no status dimension, count all rows.
		const missionTemplatesTotal = await countAllStreamed(ctx, "missionTemplates");

		// messages — total message rows (streamed), plus read/unread split
		// sourced from messageReceipts.readAt (see modeling note above the
		// helper). Both explicit-0-safe: an empty table yields { read: 0,
		// unread: 0 } via the initialized counters in the helper, never an
		// omitted key.
		const messagesTotal = await countAllStreamed(ctx, "messages");
		const messagesByReadStatus = await countReceiptsByReadStatusStreamed(ctx);

		return {
			bus: { total: busTotal },
			missions: { total: missionsTotal, byStatus: missionsByStatus },
			tasks: { total: tasksTotal, byStatus: tasksByStatus },
			missionTemplates: { total: missionTemplatesTotal },
			messages: { total: messagesTotal, byReadStatus: messagesByReadStatus },
			generatedAt: Date.now(),
		};
	},
});
