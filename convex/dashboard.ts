import { v } from "convex/values";
import { query } from "./lib/functions";
import {
	verifiedActorValidator,
	withOrgScope,
	filterByOrgScope,
	requireScope,
} from "./lib/auth";
import { requireFleetDoor } from "./lib/fleetStanding";
import { visibleProfiles } from "./lib/profileActors";
import { requireClaimedCaller } from "./lib/taskDoorClaim";
import { resolveVerifiedOrgScope, verifiedOrgValidator } from "./lib/verifiedOrg";

// In-progress tasks and mandates are both small, bounded tables today; 500 rows
// is a comfortable ceiling well above observed volume for either.
const DASHBOARD_SCAN_CAP = 500;
// Message receipts and the tasks/missions full scans below are also small
// tables but can grow faster (one receipt per recipient per message), so a
// wider ceiling is used for those bounded scans.
const DASHBOARD_WIDE_SCAN_CAP = 1000;

// ─────────────────────────────────────────────────────────────────────────────
// getDashboardSummary — high-level operational stats for VantagePeers dashboard
// Returns: tasks in progress, active orchestrator profiles, unread message count,
// open mandate count, and the 20 most recent cross-entity activity events.
// ─────────────────────────────────────────────────────────────────────────────

export const getDashboardSummary = query({
	args: {},
	returns: v.object({
		tasksInProgress: v.number(),
		activeOrchestrators: v.array(
			v.object({
				_id: v.id("profiles"),
				_creationTime: v.number(),
				orchestratorId: v.string(),
				instanceId: v.optional(v.string()),
				agentId: v.optional(v.id("agents")),
				name: v.string(),
				static: v.object({
					role: v.string(),
					workspace: v.string(),
					capabilities: v.array(v.string()),
				}),
				dynamic: v.object({
					currentTask: v.optional(v.string()),
					lastSeen: v.number(),
					sessionCount: v.number(),
				}),
			}),
		),
		unreadMessages: v.number(),
		openMandates: v.number(),
		recentActivity: v.array(
			v.object({
				type: v.union(
					v.literal("task"),
					v.literal("message"),
					v.literal("mandate"),
				),
				id: v.string(),
				actor: v.string(),
				excerpt: v.string(),
				status: v.optional(v.string()),
				updatedAt: v.number(),
			}),
		),
	}),
	handler: async (ctx) => {
		// ── Beta multi-tenant scope gate ─────────────────────────────────────
		// Master scope: the whole fleet, unchanged.
		// Client org with view-stats-aggregated: ITS OWN TENANT ONLY — every
		// table read below is keyed on the caller's org (tenant index) or, where
		// a row carries only an orchestrator (profiles), narrowed to the org's
		// roster. `mandates` carries no tenant column (fleet-internal), so a
		// member is served none of it.
		// REFUSALS ARE CODED, NEVER ZEROED (.claude/rules/
		// refusal-is-distinguishable-from-absence.md): anonymous and
		// signed-in-no-org callers RAISE RBAC_DENIED (a zeroed aggregate is a
		// fabricated figure); the dashboard's route error boundary renders that
		// raise as a refusal (app/[locale]/dashboard/error.tsx). A member lacking
		// view-stats-aggregated is refused by requireScope below, same code.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		// isolation-contract: alsoRefusePreOrg raises at a signed-in-no-organisation
		// caller although this read is subscribed. Subscribers (vantage-peers-dashboard):
		// app/[locale]/dashboard/page.tsx:364. The dashboard org gate (lib/auth/dashboardGate.ts, dashboard PR #62 at
		// 0466fac) never mounts a protected page for a session with no organisation
		// (reason "no-organisation" -> redirect to /closed-beta), so no mounted render
		// reaches this read for that caller. Enumeration (run in vantage-peers-dashboard):
		// grep -rn "api\.dashboard\.\|api\.stats\." --include=*.tsx --include=*.ts app components hooks lib contexts providers
		// The fleet is the package's `fleet` standing (the operator human is the
		// fleet for READS); anonymous and signed-in-no-org callers RAISE.
		const fleet = await requireFleetDoor(
			ctx,
			scope,
			"dashboard:getDashboardSummary",
			{ alsoRefusePreOrg: true, operatorHumanMayRead: true },
		);
		if (!fleet) {
			requireScope(scope, "view-stats-aggregated");
		}
		const orgSlug = scope.orgSlug;

		// Tasks in progress — uses index, bounded
		// Member: the tenant index is bound BEFORE the cap (a fleet-wide index
		// capped first and dropped foreign rows after, undercounting the member).
		const inProgressTasksAll =
			fleet || orgSlug === null
				? await ctx.db
						.query("tasks")
						.withIndex("by_status", (q) => q.eq("status", "in_progress"))
						.take(DASHBOARD_SCAN_CAP)
				: await ctx.db
						.query("tasks")
						.withIndex("by_orgId_status", (q) =>
							q.eq("orgId", orgSlug).eq("status", "in_progress"),
						)
						.take(DASHBOARD_SCAN_CAP);
		const inProgressTasks = filterByOrgScope(inProgressTasksAll, scope);

		// Open mandates — fleet-internal, no tenant column: master only. A member
		// has no mandates of its own, so 0 is the count of ITS data, not a refusal.
		const allMandates = fleet
			? await ctx.db.query("mandates").take(DASHBOARD_SCAN_CAP)
			: [];
		const openMandates = allMandates.filter((m) => m.status !== "settled").length;

		// Profiles (small table — one row per instance). A profile belongs to an
		// agent: a member is served the rows whose agent sits in its own org,
		// judged by stored ID (a same-named agent of another org is not its row).
		const allProfiles = await ctx.db.query("profiles").collect();
		const profiles = fleet
			? allProfiles
			: await visibleProfiles(
					ctx,
					scope,
					undefined,
					allProfiles,
					"dashboard:getDashboardSummary",
				);

		// Unread messages — full scan bounded (receipts table is small)
		// Index is composite [recipient, readAt] so we cannot filter by readAt alone.
		// Member: the tenant index is bound BEFORE the cap, never a post-read filter.
		// A-18: a member's receipts are selected by its org's permanent ID
		// (`tenantOrgId`), never by the slug label; a member whose mapping carries no
		// ID is served none.
		const orgId = scope.orgClerkId;
		const allReceipts =
			fleet || orgSlug === null
				? await ctx.db.query("messageReceipts").take(DASHBOARD_WIDE_SCAN_CAP)
				: orgId === undefined
					? []
					: await ctx.db
							.query("messageReceipts")
							.withIndex("by_tenant_clerk_id", (q) => q.eq("tenantOrgId", orgId))
							.take(DASHBOARD_WIDE_SCAN_CAP);
		const unreadMessages = allReceipts.filter((r) => r.readAt === undefined).length;

		// Recent activity — fetch bounded slices of each entity
		// Fetch more tasks before filtering so client-orgs still get 20 items.
		const recentTasksAll =
			fleet || orgSlug === null
				? await ctx.db.query("tasks").order("desc").take(100)
				: await ctx.db
						.query("tasks")
						.withIndex("by_orgId", (q) => q.eq("orgId", orgSlug))
						.order("desc")
						.take(100);
		const recentTasks = filterByOrgScope(recentTasksAll, scope).slice(0, 20);
		const recentMessages =
			fleet || orgSlug === null
				? await ctx.db.query("messages").order("desc").take(20)
				: orgId === undefined
					? []
					: await ctx.db
							.query("messages")
							.withIndex("by_tenant_created_clerk_id", (q) =>
								q.eq("tenantOrgId", orgId),
							)
							.order("desc")
							.take(20);
		const recentMandates = fleet
			? await ctx.db.query("mandates").order("desc").take(20)
			: [];

		type ActivityEvent = {
			type: "task" | "message" | "mandate";
			id: string;
			actor: string;
			excerpt: string;
			status?: string;
			updatedAt: number;
		};

		const events: ActivityEvent[] = [
			...recentTasks.map((t) => ({
				type: "task" as const,
				id: t._id as string,
				actor: t.assignedTo,
				excerpt: t.title,
				status: t.status,
				updatedAt: t.updatedAt,
			})),
			...recentMessages.map((m) => ({
				type: "message" as const,
				id: m._id as string,
				actor: m.from,
				excerpt: m.content.slice(0, 80),
				updatedAt: m.createdAt,
			})),
			...recentMandates.map((m) => ({
				type: "mandate" as const,
				id: m._id as string,
				actor: m.requestedBy,
				excerpt: m.service.slice(0, 50),
				status: m.status,
				updatedAt: m.updatedAt,
			})),
		];

		events.sort((a, b) => b.updatedAt - a.updatedAt);

		return {
			tasksInProgress: inProgressTasks.length,
			// Project ONLY the fields the `returns` validator declares (#1423): a
			// stored field outside it (e.g. `dynamic.endOfDayIndex`) must neither
			// throw ReturnsValidationError nor leave the backend in a raw row echo.
			activeOrchestrators: profiles.map((p) => ({
				_id: p._id,
				_creationTime: p._creationTime,
				orchestratorId: p.orchestratorId,
				...(p.instanceId !== undefined ? { instanceId: p.instanceId } : {}),
				...(p.agentId !== undefined ? { agentId: p.agentId } : {}),
				name: p.name,
				static: {
					role: p.static.role,
					workspace: p.static.workspace,
					capabilities: p.static.capabilities,
				},
				dynamic: {
					...(p.dynamic.currentTask !== undefined
						? { currentTask: p.dynamic.currentTask }
						: {}),
					lastSeen: p.dynamic.lastSeen,
					sessionCount: p.dynamic.sessionCount,
				},
			})),
			unreadMessages,
			openMandates,
			recentActivity: events.slice(0, 20),
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// getProjectSummary — per-project task breakdown + mission counts
// Returns one entry per unique project name found across tasks and missions.
// ─────────────────────────────────────────────────────────────────────────────

const projectSummaryObject = v.object({
	name: v.string(),
	missionCount: v.number(),
	tasksByStatus: v.object({
		todo: v.number(),
		in_progress: v.number(),
		review: v.number(),
		blocked: v.number(),
		done: v.number(),
	}),
	activeOrchestrators: v.array(v.string()),
});

export const getProjectSummary = query({
	args: {
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	// Bare array for a served caller (rows or a genuine absence); the typed
	// refusal envelope for a signed-in caller with no organisation (the
	// dashboard reads `.items` via readList — never the bytes of an absence).
	returns: v.union(
		v.array(projectSummaryObject),
		v.object({ refused: v.literal(true), items: v.array(projectSummaryObject) }),
	),
	handler: async (ctx, args) => {
		// ── Beta multi-tenant scope gate ─────────────────────────────────────
		// R-50: reactively-subscribed public query — see getDashboardSummary
		// above for the typed-empty-not-throw rationale.
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		// R-54: the service account is admitted on a verified claim only: an
		// operator-organisation agent, or the organisation it is served as.
		await requireClaimedCaller(
			ctx,
			transportScope,
			{ verifiedActor: args.verifiedActor, verifiedOrg: args.verifiedOrg },
			"dashboard:getProjectSummary",
		);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"dashboard:getProjectSummary",
		);
		// Anonymous RAISES (no mounted render). Signed-in-no-org is a mounted,
		// subscribed render: typed envelope, never a bare [] (an absence's bytes).
		// A claimed organisation is served as its member: no fleet standing.
		const fleet =
			args.verifiedOrg === undefined &&
			(await requireFleetDoor(ctx, scope, "dashboard:getProjectSummary", {
				operatorHumanMayRead: true,
			}));
		if (scope.refused) {
			return { refused: true as const, items: [] };
		}
		if (!fleet) {
			requireScope(scope, "view-stats-aggregated");
		}

		// Member: tenant index bound BEFORE the cap, for tasks and missions alike.
		const memberOrg = fleet ? null : scope.orgSlug;
		const allTasks =
			memberOrg !== null
				? await ctx.db
						.query("tasks")
						.withIndex("by_orgId", (q) => q.eq("orgId", memberOrg))
						.take(DASHBOARD_WIDE_SCAN_CAP)
				: await ctx.db.query("tasks").take(DASHBOARD_WIDE_SCAN_CAP);
		const allMissions =
			memberOrg !== null
				? await ctx.db
						.query("missions")
						.withIndex("by_orgId", (q) => q.eq("orgId", memberOrg))
						.take(DASHBOARD_WIDE_SCAN_CAP)
				: await ctx.db.query("missions").take(DASHBOARD_WIDE_SCAN_CAP);
		const tasks = filterByOrgScope(allTasks, scope);
		const missions = filterByOrgScope(allMissions, scope);

		const projectNames = new Set<string>();
		for (const t of tasks) {
			if (t.project !== undefined) projectNames.add(t.project);
		}
		for (const m of missions) {
			if (m.project !== undefined) projectNames.add(m.project);
		}

		return Array.from(projectNames).map((project) => {
			const projectTasks = tasks.filter((t) => t.project === project);
			const projectMissions = missions.filter((m) => m.project === project);

			return {
				name: project,
				missionCount: projectMissions.length,
				tasksByStatus: {
					todo: projectTasks.filter((t) => t.status === "todo").length,
					in_progress: projectTasks.filter((t) => t.status === "in_progress").length,
					review: projectTasks.filter((t) => t.status === "review").length,
					blocked: projectTasks.filter((t) => t.status === "blocked").length,
					done: projectTasks.filter((t) => t.status === "done").length,
				},
				activeOrchestrators: [
					...new Set(
						projectTasks
							.filter((t) => t.status !== "done")
							.map((t) => t.assignedTo),
					),
				],
			};
		});
	},
});
