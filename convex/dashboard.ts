import { filter } from "convex-helpers/server/filter";
import { mergedStream, stream } from "convex-helpers/server/stream";
import { rowsWithinScanCap, SCAN_CAP_CODE } from "./lib/scanCap";
import type { Doc } from "./_generated/dataModel";
import schema from "./schema";
import { v } from "convex/values";
import { query } from "./lib/functions";
import {
	verifiedActorValidator,
	withOrgScope,
	isRowVisibleToScope,
	requireScope,
} from "./lib/auth";
import { requireFleetDoor } from "./lib/fleetStanding";
import { visibleProfiles } from "./lib/profileActors";
import { requireClaimedCaller } from "./lib/taskDoorClaim";
import { resolveVerifiedOrgScope, verifiedOrgValidator } from "./lib/verifiedOrg";

const TASK_STATUSES = schema.tables.tasks.validator.fields.status.members.map(
	(m) => m.value,
);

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
		// Absent when its read stopped at the scan cap: no partial figure.
		tasksInProgress: v.optional(v.number()),
		// Present only when a task read stopped at the scan cap.
		truncated: v.optional(v.literal(true)),
		code: v.optional(v.literal("SCAN_CAP_EXCEEDED")),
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

		// A member's rows are selected by its org's permanent ID in the index range,
		// and its roster is applied by the read, ahead of the bound. The fleet reads
		// the fleet. A member whose mapping carries no ID owns no row.
		const orgId = scope.orgClerkId;
		let truncated = false;
		const onRoster = async (
			read: Parameters<typeof rowsWithinScanCap<Doc<"tasks">>>[1],
		) => {
			const page = await rowsWithinScanCap(
				(t: Doc<"tasks">) => isRowVisibleToScope(scope, t),
				read,
			);
			truncated ||= page.truncated;
			return page;
		};

		// Tasks in progress — uses index, bounded. Left undefined when the read
		// stopped at the scan cap.
		let tasksInProgress: number | undefined = 0;
		if (fleet || orgSlug === null) {
			tasksInProgress = (
				await ctx.db
					.query("tasks")
					.withIndex("by_status", (q) => q.eq("status", "in_progress"))
					.take(DASHBOARD_SCAN_CAP)
			).length;
		} else if (orgId !== undefined) {
			const read = await onRoster((predicate) =>
				filter(
					ctx.db
						.query("tasks")
						.withIndex("by_orgId_status_clerk_id", (q) =>
							q.eq("clerkOrgId", orgId).eq("status", "in_progress"),
						),
					predicate,
				).take(DASHBOARD_SCAN_CAP),
			);
			tasksInProgress = read.truncated ? undefined : read.rows.length;
		}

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
		let recentTasks: Doc<"tasks">[] = [];
		if (fleet || orgSlug === null) {
			recentTasks = await ctx.db.query("tasks").order("desc").take(20);
		} else if (orgId !== undefined) {
			// One range per status (the org-ID index closes on status), merged
			// newest-first.
			for (const status of TASK_STATUSES) {
				const read = await onRoster((predicate) =>
					filter(
						ctx.db
							.query("tasks")
							.withIndex("by_orgId_status_clerk_id", (q) =>
								q.eq("clerkOrgId", orgId).eq("status", status),
							)
							.order("desc"),
						predicate,
					).take(20),
				);
				recentTasks.push(...read.rows);
			}
			recentTasks = recentTasks
				.sort((a, b) => b._creationTime - a._creationTime)
				.slice(0, 20);
		}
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
			...(tasksInProgress !== undefined ? { tasksInProgress } : {}),
			...(truncated
				? { truncated: true as const, code: SCAN_CAP_CODE }
				: {}),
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
	// A served caller whose organisation holds more rows than were read is
	// given the counts of the rows read, marked `truncated`: not a refusal.
	returns: v.union(
		v.array(projectSummaryObject),
		v.object({
			refused: v.literal(true),
			items: v.array(projectSummaryObject),
		}),
		v.object({
			items: v.array(projectSummaryObject),
			truncated: v.literal(true),
			code: v.literal("SCAN_CAP_EXCEEDED"),
		}),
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

		// Member: the org's permanent ID leads the index range and the roster is
		// applied by the read, ahead of the bound, for tasks and missions alike.
		const orgId = scope.orgClerkId;
		let tasks: Doc<"tasks">[] = [];
		let missions: Doc<"missions">[] = [];
		// Each table is read up to DASHBOARD_WIDE_SCAN_CAP rows, plus one to know
		// whether there are more: a count of part of them is never unmarked.
		const onePast = DASHBOARD_WIDE_SCAN_CAP + 1;
		let truncated = false;
		if (fleet || scope.orgSlug === null) {
			const taskRows = await ctx.db.query("tasks").take(onePast);
			const missionRows = await ctx.db.query("missions").take(onePast);
			truncated =
				taskRows.length === onePast || missionRows.length === onePast;
			tasks = taskRows.slice(0, DASHBOARD_WIDE_SCAN_CAP);
			missions = missionRows.slice(0, DASHBOARD_WIDE_SCAN_CAP);
		} else if (orgId !== undefined) {
			// The organisation's tasks in creation order: one range per status (the
			// org-ID index closes on status) merged on creation time. The roster is
			// judged on the first DASHBOARD_WIDE_SCAN_CAP rows of each table.
			const taskRead = await rowsWithinScanCap(
				(t: Doc<"tasks">) => isRowVisibleToScope(scope, t),
				(predicate) =>
					mergedStream(
						TASK_STATUSES.map((status) =>
							stream(ctx.db, schema)
								.query("tasks")
								.withIndex("by_orgId_status_clerk_id", (q) =>
									q.eq("clerkOrgId", orgId).eq("status", status),
								)
								.order("asc"),
						),
						["_creationTime"],
					)
						.filterWith(predicate)
						.take(onePast),
				DASHBOARD_WIDE_SCAN_CAP,
			);
			const missionRead = await rowsWithinScanCap(
				(m: Doc<"missions">) => isRowVisibleToScope(scope, m),
				(predicate) =>
					filter(
						ctx.db
							.query("missions")
							.withIndex("by_orgId_clerk_id", (q) => q.eq("clerkOrgId", orgId)),
						predicate,
					).take(onePast),
				DASHBOARD_WIDE_SCAN_CAP,
			);
			truncated = taskRead.truncated || missionRead.truncated;
			tasks = taskRead.rows;
			missions = missionRead.rows;
		}

		const projectNames = new Set<string>();
		for (const t of tasks) {
			if (t.project !== undefined) projectNames.add(t.project);
		}
		for (const m of missions) {
			if (m.project !== undefined) projectNames.add(m.project);
		}

		const items = Array.from(projectNames).map((project) => {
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
		return truncated
			? { items, truncated: true as const, code: SCAN_CAP_CODE }
			: items;
	},
});
