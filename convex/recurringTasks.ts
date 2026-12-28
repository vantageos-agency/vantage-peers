import type { OrderedQuery } from "convex/server";
import { filter } from "convex-helpers/server/filter";
import { incompleteList, rowsWithinScanCap } from "./lib/scanCap";
import { isFleetStamp, sameTenantStamp } from "@vantageos/cloud-identity";
import { v } from "convex/values";
import { ConvexError } from "convex/values";
import type { DataModel, Doc, Id } from "./_generated/dataModel";
import { internalMutation } from "./_generated/server";
import { mutation, query } from "./lib/functions";
import type { MutationCtx } from "./_generated/server";
import { internal, api } from "./_generated/api";
import schema, { creatorValidator } from "./schema";
import { requireId } from "./lib/ids";
import { orgRefOfRow } from "./lib/authOrgMapping";
import {
	isRowVisibleToScope,
	isServiceTransport,
	type VerifiedActor,
	requireResolvedCaller,
	verifiedActorValidator,
	withOrgScope,
	requireOrchestratorOnRoster,
} from "./lib/auth";
import { actingNameOf, type CallerScope, requireAuthenticatedCaller } from "./tasks";
import { resolveHumanActor } from "./lib/humanActor";
import { taskActorIdFields } from "./lib/actorIds";
import {
	requireTargetOrgOfPrincipal,
	requireVerifiedActorPrincipal,
} from "./lib/actingPrincipal";
import { verifiedPersonValidator } from "./lib/personPrincipal";
import {
	assertRowInVerifiedOrg,
	resolveVerifiedOrgScope,
	verifiedOrgValidator,
} from "./lib/verifiedOrg";
import type { VerifiedOrg } from "./lib/verifiedOrg";
import { assigneeIdForRead, requireAssigneeId } from "./lib/taskActors";
import {
	clerkOrgIdForSlug,
	ORG_ID_COLUMNS,
	type OrgStamp,
	requireOrgStamp,
} from "./lib/orgClerkId";
import {
	requireProject,
	taskProjectRefusal,
	trimmedProjectOrNull,
} from "./lib/taskProject";
import { fleetOperatorRef, fleetWriteClerkOrgId } from "./lib/operatorOrg";

// ─────────────────────────────────────────────────────────────────────────────
// Fail-closed multi-tenant fix (defect class: authority attached to an
// anonymously-registered object — see
// .claude/rules/authority-attached-to-anonymous-object.md). create, update,
// pause, resume and remove used to take NO caller-identity check of any
// kind: any caller holding the deployment URL could create, reassign, pause,
// resume or hard-delete ANY recurring-task template. `recurringTasks` carries
// no `orgId` column (it is a cron-config table, not a per-org data table),
// so the fix reuses `requireAuthenticatedCaller` — the SAME resolver
// convex/tasks.ts's nine public mutations already use — rather than writing
// a second one ("write no second resolver", brief). Called with
// `callerOrchestrator=undefined` here: it still (a) refuses an
// unauthenticated caller (AUTH_REQUIRED), and (b) resolves the caller's
// verified OrgScope (isMaster / allowedOrchestrators), without asserting
// that the caller itself IS any particular named orchestrator.
//
// pause/resume/remove are decided HERE, by authorizeScheduleActor, and the MCP
// tools that reach them carry no gate of their own (task
// k170ahhzv5dsczsgsh20mr4fah8hfbk4 removed their master-only guard): the fleet
// master is served; an agent forwarded by the service account (verifiedActor,
// also under an acting org) is served as the schedule's creator or assignee BY
// ID, remove as its creator only; a human member is judged by memberWriterRoles
// (remove: org:admin). Anyone else is refused.
//
// create/update are reachable by ordinary (non-master) org clients too
// (MCP's `guardDelegation`/`scopeFilterGet` gates are "filtered", not
// master-only) — for those, ownership/scope is derived from the row's
// STORED `assignedTo` field against the caller's verified
// `scope.allowedOrchestrators` (reusing the exact membership test
// `filterByOrgScope` already applies at read time), never from a
// caller-supplied argument standing in for that proof.
// ─────────────────────────────────────────────────────────────────────────────

// Issue #1064 slice-6 (FINAL) — same hint for all five single-id handlers
// below, all reads/writes on the recurringTasks table.
const RECURRING_TASK_ID_HINT =
	"Use the full 32-char id returned by list_recurring_tasks or create_recurring_task.";

// M10h: the acting-agent proof the schedule doors take beside their own
// arguments (the same carriers as `tasks:update`). `callerOrchestrator` omitted =
// the human path (or the fleet master); present = the agent path, decided on the
// caller's actor ID derived from the credential / verifiedActor.
//
// S-28 expand: `verifiedOrg` rides beside them, the organisation the MCP
// transport verified for a service-account bearer (convex/lib/verifiedOrg.ts).
// Believed from the service account only; the door then reaches only rows of
// that organisation (`assertScheduleInVerifiedOrg`). Absent = unchanged.
const scheduleActorProofArgs = {
	callerOrchestrator: v.optional(v.string()),
	verifiedActor: v.optional(verifiedActorValidator),
	verifiedOrg: v.optional(verifiedOrgValidator),
};

async function proveScheduleCaller(
	ctx: MutationCtx,
	args: {
		callerOrchestrator?: string;
		verifiedActor?: VerifiedActor;
		verifiedOrg?: VerifiedOrg;
	},
	door: string,
): Promise<CallerScope> {
	return await requireAuthenticatedCaller(
		ctx,
		args.callerOrchestrator,
		args.verifiedActor,
		undefined,
		{ proof: args.verifiedOrg, door },
	);
}

// The schedule must belong to the organisation the transport verified: the
// service account is master-scoped, so the row's tenant gate does not narrow and
// the verified org is the only thing that separates two organisations' rows.
// No-op without a claim. Same helper the task doors use.
async function assertScheduleInVerifiedOrg(
	ctx: MutationCtx,
	scope: CallerScope,
	row: Doc<"recurringTasks">,
	door: string,
): Promise<void> {
	await assertRowInVerifiedOrg(
		ctx,
		row,
		scope.callerVerifiedOrg,
		row._id,
		door,
	);
}

// Open string — any orchestrator name accepted (issue #132)
const assigneeValidator = v.string();

const priorityValidator = v.union(
	v.literal("urgent"),
	v.literal("high"),
	v.literal("medium"),
	v.literal("low"),
);

// ─────────────────────────────────────────────────────────────────────────────
// Simple cron expression → next run time calculator
// Supports: "0 9 * * *" (daily at 9), "0 9 * * 1" (Monday 9am),
// "0 */6 * * *" (every 6 hours), "*/30 * * * *" (every 30 min),
// "0 7 1,15 * *" (1st and 15th at 07:00), "0 7 1 2 *" (1 February).
//
// Day-of-month and month accept only `*` or a comma list of integers. Steps
// (`*/N`) and ranges (`1-5`) are NOT supported for those two fields and are
// refused, never approximated. When day-of-month and day-of-week are both
// restricted they are ANDed (unlike Vixie cron, which ORs them) — unchanged
// day-of-week behaviour.
// ─────────────────────────────────────────────────────────────────────────────

// Scan horizon: 4 years + 1 day, long enough to reach a 29 February from any
// starting point. The scan skips whole days/hours that cannot match, so a
// horizon this long costs ~1.5k iterations, not 2M minutes.
const CRON_SCAN_HORIZON_DAYS = 4 * 365 + 1 + 1;
const DAY_MS = 24 * 60 * 60 * 1000;

export function getNextRunTime(cronExpression: string, after: number = Date.now()): number {
	const parts = cronExpression.trim().split(/\s+/);
	if (parts.length !== 5) {
		throw new Error(`Invalid cron expression: "${cronExpression}" — must have 5 fields`);
	}

	const [minStr, hourStr, domStr, monthStr, dowStr] = parts;

	// Parse a cron field value (supports: *, N, */N)
	function parseField(field: string, current: number, max: number): number[] {
		if (field === "*") {
			return Array.from({ length: max }, (_, i) => i);
		}
		if (field.startsWith("*/")) {
			const step = parseInt(field.slice(2), 10);
			const values: number[] = [];
			for (let i = 0; i < max; i += step) {
				values.push(i);
			}
			return values;
		}
		const vals = field.split(",").map((s) => parseInt(s, 10));
		return vals.filter((n) => !isNaN(n));
	}

	// Day-of-month and month use the cron 1-based convention (day 1-31, month
	// 1-12), so the 0-based `*/N` expansion of parseField would be wrong for
	// them. Only `*` or a plain comma list is accepted; anything else raises.
	// Returned values are compared against `getDate()` (1-31) as-is and
	// against `getMonth() + 1` (JS months are 0-11) below.
	function parseOneBasedField(field: string, name: string): number[] | null {
		if (field === "*") return null;
		if (!/^\d+(,\d+)*$/.test(field)) {
			throw new Error(
				`Invalid cron expression: "${cronExpression}" — ${name} field "${field}" is unsupported (only * or a comma list of integers)`,
			);
		}
		return parseField(field, 0, 0);
	}

	const minutes = parseField(minStr, 0, 60);
	const hours = parseField(hourStr, 0, 24);
	const doms = parseOneBasedField(domStr, "day-of-month");
	const months = parseOneBasedField(monthStr, "month");
	const dows = dowStr === "*" ? null : parseField(dowStr, 0, 7);

	// Start from `after` and scan forward to the horizon.
	const start = new Date(after + 60_000); // at least 1 minute in the future
	const horizon = after + CRON_SCAN_HORIZON_DAYS * DAY_MS;

	const candidate = new Date(start);
	candidate.setSeconds(0, 0);

	while (candidate.getTime() < horizon) {
		if (
			(months !== null && !months.includes(candidate.getMonth() + 1)) ||
			(doms !== null && !doms.includes(candidate.getDate())) ||
			(dows !== null && !dows.includes(candidate.getDay()))
		) {
			// Day cannot match: jump to the start of the next day.
			candidate.setDate(candidate.getDate() + 1);
			candidate.setHours(0, 0, 0, 0);
			continue;
		}
		const h = candidate.getHours();
		if (!hours.includes(h)) {
			candidate.setHours(h + 1, 0, 0, 0);
			continue;
		}
		const m = candidate.getMinutes();
		if (minutes.includes(m)) {
			return candidate.getTime();
		}
		candidate.setMinutes(m + 1, 0, 0);
	}

	// An unresolvable schedule is an UNKNOWN, not a daily one: raise (the
	// per-row catch in processDueTasks isolates it) instead of inventing a time.
	throw new Error(
		`Unresolvable cron expression: "${cronExpression}" — no matching run time within ${CRON_SCAN_HORIZON_DAYS} days`,
	);
}

// ─────────────────────────────────────────────────────────────────────────────
// create — create a new recurring task
// ─────────────────────────────────────────────────────────────────────────────

export const create = mutation({
	args: {
		title: v.string(),
		description: v.optional(v.string()),
		assignedTo: assigneeValidator,
		priority: priorityValidator,
		project: v.optional(v.string()),
		tags: v.optional(v.array(v.string())),
		cronExpression: v.string(),
		// OPTIONAL: omitting it is the HUMAN path (a dashboard org member creating a
		// schedule in its own name, recorded "user:<Clerk subject>").
		createdBy: v.optional(creatorValidator),
		// M10h: the acting agent's proof, the verified actor the MCP transport
		// forwards. It binds `createdBy` to the agent it resolves to.
		verifiedActor: v.optional(verifiedActorValidator),
		// A person reached through the MCP service account.
		verifiedPerson: v.optional(verifiedPersonValidator),
	},
	returns: v.id("recurringTasks"),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("recurringTasks:create", …) at mcp-server/src/tools.ts:6638, and from vantage-peers-dashboard components/recurring/recurring-create-dialog.tsx:48 via useMutation(api.recurringTasks.create) (measured: `git grep -nE "api\.recurringTasks\.create\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		// `createdBy` is the acting identity this schedule (and every task it later
		// spawns) is authored as. It is bound to the caller's own roster through the
		// same resolver `tasks:create` uses (CALLER_IDENTITY_MISMATCH), so a member of
		// one organisation cannot author a schedule as another's orchestrator.
		// `assignedTo` is a different claim (the target of the work) and is bound
		// separately below. Master is unchanged.
		const scope = await requireAuthenticatedCaller(
			ctx,
			args.createdBy,
			args.verifiedActor,
			{ proof: args.verifiedPerson, door: "recurringTasks:create" },
		);
		requireOrchestratorOnRoster(scope, args.assignedTo, "recurringTasks:create", "assignee");
		// The tenant of the schedule, from the scope just resolved, never an argument.
		// The fleet service account forwarding a verified agent of a CLIENT
		// organisation writes in that agent's organisation: the verified actor was
		// resolved by ID above (callerActorOrg), so the row is stamped with it. An
		// agent of the operator organisation, or no forwarded agent, stays fleet
		// (unstamped), exactly as before.
		const forwardedOrg =
			scope.isMaster && args.verifiedActor !== undefined
				? scope.callerActorOrg
				: undefined;
		const forwardedOrgId = await clerkOrgIdForSlug(ctx, forwardedOrg);
		const forwardedIsClient =
			forwardedOrg !== undefined &&
			!isFleetStamp(
				{ id: forwardedOrgId, label: forwardedOrg },
				await fleetOperatorRef(ctx.db),
			);
		const rowOrgId = scope.isMaster
			? forwardedIsClient
				? forwardedOrg
				: undefined
			: (scope.orgSlug ?? undefined);
		const rowClerkOrgId = scope.isMaster
			? forwardedIsClient
				? forwardedOrgId
				: await fleetWriteClerkOrgId(ctx.db, scope.isMaster)
			: scope.orgClerkId;

		// HUMAN path: the schedule is authored as "user:<subject>" (a colon-prefixed
		// value no roster slug can equal, so it grants no creator authority to any
		// agent). processDueTasks copies it to the generated tasks' createdBy and
		// inherits the org stamp below, so the materialised task stays in this org.
		const createdBy =
			args.createdBy !== undefined
				? actingNameOf(scope, args.createdBy)
				: await resolveHumanActor(ctx, scope, { door: "recurringTasks:create" });
		// M10h: the creator BY ID. A person is its own ID; an agent's is the VERIFIED
		// caller's (credential / verifiedActor / own-org lookup), never a typed value.
		// A creator label naming no agent of the org records no ID (nothing guessed).
		const createdById =
			args.createdBy !== undefined ? scope.callerActorId : createdBy;

		// M10h: the assignee BY ID, in the org the row will live in (a fleet row
		// written for a verified agent resolves in the AGENT's org). A label with no
		// active agent there, or registered only in another org, is refused before
		// anything is written.
		const assignedToId = await requireAssigneeId(
			ctx,
			rowOrgId ?? scope.callerActorOrg,
			args.assignedTo,
			"recurringTasks:create",
		);

		// Last check before the write (a caller refused for who they are learns
		// nothing about the project rule). Every task this schedule spawns inherits
		// this project, so a schedule without one could only ever spawn refusals.
		const project = requireProject(args.project, "recurringTasks:create");

		const rowStamp = requireOrgStamp(ORG_ID_COLUMNS, rowOrgId, rowClerkOrgId, "recurringTasks:create");

		const now = Date.now();
		const nextRunAt = getNextRunTime(args.cronExpression, now);

		return await ctx.db.insert("recurringTasks", {
			title: args.title,
			description: args.description,
			assignedTo: args.assignedTo,
			priority: args.priority,
			project,
			tags: args.tags,
			cronExpression: args.cronExpression,
			lastCreatedAt: undefined,
			nextRunAt,
			active: true,
			createdBy,
			assignedToId,
			...(createdById !== undefined ? { createdById } : {}),
			// TENANT of the schedule, from the scope resolved above — never an
			// argument. Every task this schedule later generates inherits it.
			...rowStamp,
			createdAt: now,
			updatedAt: now,
		});
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// list — list recurring tasks with optional filters
// ─────────────────────────────────────────────────────────────────────────────

const listRow = schema.tables.recurringTasks.validator.extend({
	_id: v.id("recurringTasks"),
	_creationTime: v.number(),
});

export const list = query({
	args: {
	fields: v.optional(v.union(v.literal("lite"), v.literal("full"))), // v2.4.12 accept (no-op for now) — closes ArgumentValidationError from MCP wrappers passing fields
		assignedTo: v.optional(assigneeValidator),
		active: v.optional(v.boolean()),
		limit: v.optional(v.number()),
		// S3.3 B8 follow-up batch 1 — cursor paging anchor (forward, newest-first).
		createdBefore: v.optional(v.number()),
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer; the read runs under that org's member scope
		// (convex/lib/verifiedOrg.ts). Absent = unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	// A bare array is a served result. `truncated` marks a list that stopped at
	// the scan cap; with no row found it is also `refused`.
	returns: v.union(
		v.array(listRow),
		v.object({
			refused: v.literal(true),
			items: v.array(listRow),
			truncated: v.literal(true),
			code: v.literal("SCAN_CAP_EXCEEDED"),
		}),
		v.object({
			items: v.array(listRow),
			truncated: v.literal(true),
			code: v.literal("SCAN_CAP_EXCEEDED"),
		}),
	),
	handler: async (ctx, args) => {
		// Fail-closed READ counterpart of this file's own WRITE gate. Measured
		// against LIVE production at commit bd8c60e9: 4 rows served to a caller
		// presenting NO CREDENTIAL AT ALL, while create/update/pause/resume/remove
		// beside it already went through `requireAuthenticatedCaller`.
		//
		// Every `recurringTasks` row names an `assignedTo` orchestrator, which is
		// exactly what `filterByOrgScope` judges against the caller's own
		// `client_org_mapping.allowedOrchestrators` — the SAME roster helper
		// `runTasksList`/`runMissionsList` use for the collection reads of those
		// tables. Mechanism reused, not invented: no second identity layer.
		// Master passes through unfiltered. A caller with no verified organisation
		// has an EMPTY roster, so the one filter refuses it too — no second branch.
		// The ALLOW pole in publicRegistrationResolvesCaller.test.ts pins that an
		// ordinary org member still sees rows on its own roster (a WITHHELD GRANT
		// is as much a defect as the leak).
		// REFUSAL SHAPE — reactively-subscribed public READ (R-50/R-51).
		//
		// REFUSAL SHAPE, CORRECTED (task k177hpz3cx9bb842tc9201wf118f94sa). The
		// paragraph above reasoned correctly about R-50 and then drew the wrong
		// conclusion for the ANONYMOUS pole. A caller with no credential at all has
		// no mounted render for a throw to crash: the only subscribing consumer of
		// this backend is the vantage-peers-dashboard Next.js app, every route of
		// which sits behind `clerkMiddleware`, so no `useQuery` subscription is ever
		// established without a Clerk session. Returning an empty SUCCESS to that
		// caller is the defect — "you may not" and "there is nothing" come out as
		// identical bytes, and a guard reading this door cannot tell a refusal from
		// an absence. `missions:list` has raised RBAC_DENIED at this same pole in
		// production all along while being reactively subscribed
		// (components/missions/mission-board.tsx:25).
		// The roster filter below is UNCHANGED: an ordinary org member's admission
		// set is byte-identical to what it was, so no grant is withheld by this fix.
		// See `.claude/rules/refusal-is-distinguishable-from-absence.md`.
		// isolation-contract: alsoRefusePreOrg raises at a signed-in-no-organisation
		// caller although this read IS subscribed
		// (vantage-peers-dashboard components/recurring/recurring-board.tsx:22). The
		// dashboard org gate (lib/auth/dashboardGate.ts) mounts no protected page for
		// a session with no organisation, so no mounted render reaches this read for
		// that caller.
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"recurringTasks:list",
		);
		requireResolvedCaller(scope, "recurringTasks:list", {
			alsoRefusePreOrg: true,
		});

		const limit = args.limit ?? 50;
		// M10h / R-11: the caller's tenant (its permanent org ID) is the leading
		// equality of the index it reads. The roster and, where the index does not
		// end in creation time, the cursor anchor are applied by the read, ahead of
		// the take. A member whose mapping carries no org ID owns no row.
		const memberOrg = scope.isMaster ? undefined : (scope.orgClerkId ?? null);
		const before = args.createdBefore;
		const anchor = before ?? Number.MAX_VALUE;
		const active = args.active;
		const page = async <Q extends OrderedQuery<DataModel["recurringTasks"]>>(
			source: Q,
			keep?: (row: Doc<"recurringTasks">) => boolean,
		) => {
			if (memberOrg === undefined && keep === undefined) {
				return await source.take(limit);
			}
			const read = await rowsWithinScanCap(
				(row: Doc<"recurringTasks">) =>
					isRowVisibleToScope(scope, row) &&
					(keep === undefined || keep(row)),
				(predicate) => filter(source, predicate).take(limit),
			);
			return read.truncated ? incompleteList(read.rows) : read.rows;
		};

		// The assignee filter is BY ID: the label names an agent of the caller's own
		// org (the operator org for the fleet master); assigneeIdForRead proves, for a
		// member, that the ID is an agents row of its org (RBAC_DENIED otherwise). A
		// label naming no agent there is an absence (empty success).
		if (args.assignedTo !== undefined) {
			const assigneeId = await assigneeIdForRead(ctx, scope, args.assignedTo);
			if (assigneeId === undefined || memberOrg === null) return [];
			const source =
				memberOrg !== undefined
					? ctx.db
							.query("recurringTasks")
							.withIndex("by_clerkOrgId_assigneeId", (q) =>
								q
									.eq("clerkOrgId", memberOrg)
									.eq("assignedToId", assigneeId)
									.lt("_creationTime", anchor),
							)
					: ctx.db
							.query("recurringTasks")
							.withIndex("by_assigneeId", (q) =>
								q.eq("assignedToId", assigneeId).lt("_creationTime", anchor),
							);
			// `active` is a filter of the range, ahead of the take like the roster.
			const ordered = source.order("desc");
			return await page(
				active === undefined
					? ordered
					: ordered.filter((q) => q.eq(q.field("active"), active)),
			);
		}
		if (memberOrg === null) return [];
		if (memberOrg !== undefined) {
			const source =
				active !== undefined
					? ctx.db
							.query("recurringTasks")
							.withIndex("by_clerkOrgId_active", (q) =>
								q
									.eq("clerkOrgId", memberOrg)
									.eq("active", active)
									.lt("_creationTime", anchor),
							)
					: ctx.db
							.query("recurringTasks")
							.withIndex("by_clerkOrgId", (q) =>
								q.eq("clerkOrgId", memberOrg).lt("_creationTime", anchor),
							);
			return await page(source.order("desc"));
		}
		if (active !== undefined) {
			// `by_active` orders by next run, so the anchor cannot be a range of it.
			return await page(
				ctx.db
					.query("recurringTasks")
					.withIndex("by_active", (q) => q.eq("active", active))
					.order("desc"),
				before === undefined ? undefined : (row) => row._creationTime < before,
			);
		}
		return await page(
			ctx.db
				.query("recurringTasks")
				.withIndex("by_creation_time", (q) => q.lt("_creationTime", anchor))
				.order("desc"),
		);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// update — update a recurring task's fields
// ─────────────────────────────────────────────────────────────────────────────

export const update = mutation({
	args: {
		recurringTaskId: v.string(),
		title: v.optional(v.string()),
		description: v.optional(v.string()),
		assignedTo: v.optional(assigneeValidator),
		priority: v.optional(priorityValidator),
		project: v.optional(v.string()),
		tags: v.optional(v.array(v.string())),
		cronExpression: v.optional(v.string()),
		...scheduleActorProofArgs,
	},
	returns: v.id("recurringTasks"),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("recurringTasks:update", …) at mcp-server/src/tools.ts:6964, and from vantage-peers-dashboard components/recurring/recurring-edit-dialog.tsx:54 via useMutation(api.recurringTasks.update) (measured: `git grep -nE "api\.recurringTasks\.update\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		// Resolved BEFORE ctx.db.get (mirrors convex/tasks.ts's
		// requireAuthenticatedCaller call sites and convex/briefingNotes.ts's
		// update/deleteBriefingNote): an unauthenticated caller must get
		// AUTH_REQUIRED, never "Recurring task not found" — a get-then-scope
		// order lets recurringTaskId existence act as an unauthenticated
		// existence oracle.
		const scope = await proveScheduleCaller(ctx, args, "recurringTasks:update");

		const recurringTaskId = requireId(
			ctx,
			"recurringTasks",
			args.recurringTaskId,
			"recurringTaskId",
			RECURRING_TASK_ID_HINT,
		);
		const existing = await ctx.db.get(recurringTaskId);
		if (!existing) throw new Error("Recurring task not found");
		await assertScheduleInVerifiedOrg(ctx, scope, existing, "recurringTasks:update");

		// TENANT GATE first. The roster check below is a NAME membership test and
		// is not a tenant boundary: two organisations whose rosters both carry
		// the same orchestrator would otherwise reach each other's schedules, and
		// `processDueTasks` stamps the tasks it generates with THIS row's orgId —
		// so a cross-org write here is injection into the victim's task queue.
		// Same mechanism as the by-id reads (`isRowVisibleToScope`); the roster
		// check that follows stays as a narrowing intersect, never replaced.
		if (!isRowVisibleToScope(scope, existing)) {
			throw new ConvexError(
				`RBAC_DENIED: caller may not update recurring task ${recurringTaskId} — the schedule does not belong to the caller's organisation`,
			);
		}
		// HUMAN path (no caller arg exists on this door, so every non-master caller
		// is the human): writer role from memberWriterRoles on top of the tenant
		// gate above. The assignee checks below then bind the row's current and any
		// new assignee to the caller's own roster.
		await authorizeScheduleActor(ctx, scope, existing, "recurringTasks:update", {
			callerOrchestrator: args.callerOrchestrator,
			verifiedActor: args.verifiedActor,
		});
		requireOrchestratorOnRoster(scope, existing.assignedTo, "recurringTasks:update", "assignee");

		// The row's STORED assignedTo passed the check above; a caller
		// REASSIGNING the row to a new orchestrator outside its own scope is
		// refused the same way — the patch can never move a row to an owner
		// the caller could not itself have created it under.
		if (args.assignedTo !== undefined) {
			requireOrchestratorOnRoster(scope, args.assignedTo, "recurringTasks:update", "assignee");
		}


		const patch: Record<string, any> = { updatedAt: Date.now() };
		if (args.title !== undefined) patch.title = args.title;
		if (args.description !== undefined) patch.description = args.description;
		if (args.assignedTo !== undefined) {
			patch.assignedTo = args.assignedTo;
			// M10h: the reassignment BY ID, resolved within the schedule's own org. A
			// label naming no active agent there (unknown, or only in another org) is
			// refused before anything is written.
			patch.assignedToId = await requireAssigneeId(
				ctx,
				existing.orgId ?? (scope.isMaster ? scope.callerActorOrg : undefined),
				args.assignedTo,
				"recurringTasks:update",
				existing.clerkOrgId,
			);
		}
		if (args.priority !== undefined) patch.priority = args.priority;
		if (args.project !== undefined) {
			patch.project = requireProject(args.project, "recurringTasks:update");
		}
		if (args.tags !== undefined) patch.tags = args.tags;
		if (args.cronExpression !== undefined) {
			patch.cronExpression = args.cronExpression;
			patch.nextRunAt = getNextRunTime(args.cronExpression, Date.now());
		}

		await ctx.db.patch(recurringTaskId, patch);
		return recurringTaskId;
	},
});

// authorizeScheduleActor — the door-level gate for update / pause / resume /
// remove (task k17d5k5bw741p3681bc0pq76ah8fk4sn). The master is unchanged. Any
// other caller is the HUMAN path: a dashboard org member acting on a schedule
// stamped with its OWN org, in its own name, writer role from memberWriterRoles,
// org:admin for the destructive remove. The row is compared with the readers'
// predicate (tenant stamp, then the assignee on the roster as a narrowing
// intersect). A non-master with no organisation, or a token with no writer role
// claim, is refused RBAC_DENIED by resolveHumanActor (convex/lib/humanActor.ts).
async function authorizeScheduleActor(
	ctx: MutationCtx,
	scope: CallerScope,
	row: Doc<"recurringTasks">,
	door: string,
	opts?: {
		adminOnly?: boolean;
		callerOrchestrator?: string;
		verifiedActor?: VerifiedActor;
	},
): Promise<void> {
	// WHO IS ACTING, by ID. The fleet service account that forwards a verified
	// agent (an MCP seat or credential holder) is judged ON THAT AGENT, never
	// passed through as master; the service account with no forwarded agent keeps
	// the fleet's access. A member naming an agent acts as the ID its proof
	// derived (requireAuthenticatedCaller).
	// The transport is read with isServiceTransport, never isMaster: a client seat
	// reaches this door as the service account ACTING FOR its org (`__actingOrg`),
	// whose scope is an ordinary member scope (isMaster false). Reading isMaster
	// dropped that seat's verified agent and sent it down the HUMAN path, which
	// refuses an agent as role-not-writer (task k170ahhzv5dsczsgsh20mr4fah8hfbk4).
	// requireVerifiedActorPrincipal below binds the agent to the acting org.
	const forwarded = isServiceTransport(scope) ? opts?.verifiedActor : undefined;
	const isMemberAgent = !scope.isMaster && opts?.callerOrchestrator !== undefined;
	if (forwarded === undefined && !isMemberAgent) {
		if (scope.isMaster) return;
		await resolveHumanActor(ctx, scope, {
			door,
			row,
			rowKind: "recurring task",
			rowId: row._id,
			adminOnly: opts?.adminOnly,
		});
		return;
	}
	// AGENT path (M10h): decided on actor IDs. A label equal to the creator's or
	// assignee's NAME is not authority (the same name exists in other orgs). The
	// tenant gate comes first: a row stamped for another org is never reachable,
	// whatever IDs it carries. A fleet-owned row (no stamp) is judged on its IDs
	// alone: an agent ID belongs to exactly one org. The forwarded agent is
	// resolved BY ID through the package and the row's organisation is checked
	// against that principal by the package (`assertTargetBelongsTo`).
	let callerId: string | undefined;
	if (forwarded !== undefined) {
		const principal = await requireVerifiedActorPrincipal(ctx, scope, forwarded, door);
		if (row.orgId !== undefined) {
			await requireTargetOrgOfPrincipal(ctx, principal, row.orgId, door, row.clerkOrgId);
		}
		callerId = principal.principalId;
	} else {
		if (!isRowVisibleToScope(scope, row)) {
			throw new ConvexError(
				`RBAC_DENIED: caller may not act on recurring task ${row._id} — the schedule does not belong to the caller's organisation — ${JSON.stringify({ door })}`,
			);
		}
		callerId = scope.callerActorId;
	}
	if (row.createdById === undefined && row.assignedToId === undefined) {
		// A row with no ID names nobody: refused with a reason an operator can act
		// on, never guessed from the label.
		throw new ConvexError(
			`RBAC_DENIED: recurring task ${row._id} carries no actor IDs yet, so no agent can be shown to own it — run migrations/backfill_recurring_task_actor_ids — ${JSON.stringify({ door, taskId: row._id, reason: "schedule-without-actor-ids" })}`,
		);
	}
	const isActor = (id: string | undefined): boolean =>
		callerId !== undefined && id !== undefined && id === callerId;
	if (!isActor(row.createdById) && !isActor(row.assignedToId)) {
		throw new ConvexError(
			`RBAC_DENIED: the acting agent is not creator or assignee of recurring task ${row._id} — ${JSON.stringify({ door, taskId: row._id, reason: "not-creator-or-assignee-by-id" })}`,
		);
	}
	if (opts?.adminOnly === true && !isActor(row.createdById)) {
		// Destructive: an agent may remove only what it created.
		throw new ConvexError(
			`RBAC_DENIED: the acting agent is not the creator of recurring task ${row._id} — removal is the creator's — ${JSON.stringify({ door, taskId: row._id, reason: "not-creator-by-id" })}`,
		);
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// pause — set active=false
// ─────────────────────────────────────────────────────────────────────────────

export const pause = mutation({
	args: { taskId: v.string(), ...scheduleActorProofArgs },
	returns: v.object({ taskId: v.id("recurringTasks"), active: v.boolean() }),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("recurringTasks:pause", …) at mcp-server/src/tools.ts:6799, and from vantage-peers-dashboard components/recurring/recurring-row.tsx:46 via useMutation(api.recurringTasks.pause) (measured: `git grep -nE "api\.recurringTasks\.pause\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		// The ONLY gate on pause_recurring_task: the MCP tool decides nothing
		// (task k170ahhzv5dsczsgsh20mr4fah8hfbk4). authorizeScheduleActor below
		// serves the master, the creator or assignee agent BY ID, or a writer member.
		const scope = await proveScheduleCaller(ctx, args, "recurringTasks:pause");
		// An unresolvable or pre-organisation caller is refused BEFORE the row is
		// read, so a stranger cannot tell a real schedule id from an absent one.
		requireResolvedCaller(scope, "recurringTasks:pause", { alsoRefusePreOrg: true });
		const taskId = requireId(
			ctx,
			"recurringTasks",
			args.taskId,
			"taskId",
			RECURRING_TASK_ID_HINT,
		);
		const row = await ctx.db.get(taskId);
		if (!row) throw new Error("Recurring task not found");
		await assertScheduleInVerifiedOrg(ctx, scope, row, "recurringTasks:pause");
		await authorizeScheduleActor(ctx, scope, row, "recurringTasks:pause", {
			callerOrchestrator: args.callerOrchestrator,
			verifiedActor: args.verifiedActor,
		});
		await ctx.db.patch(taskId, { active: false, updatedAt: Date.now() });
		return { taskId, active: false };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// resume — set active=true, recalculate nextRunAt
// ─────────────────────────────────────────────────────────────────────────────

export const resume = mutation({
	args: { taskId: v.string(), ...scheduleActorProofArgs },
	returns: v.object({
		taskId: v.id("recurringTasks"),
		active: v.boolean(),
		nextRunAt: v.number(),
	}),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("recurringTasks:resume", …) at mcp-server/src/tools.ts:6836, and from vantage-peers-dashboard components/recurring/recurring-row.tsx:47 via useMutation(api.recurringTasks.resume) (measured: `git grep -nE "api\.recurringTasks\.resume\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		// The only gate is authorizeScheduleActor below — see pause above.
		const scope = await proveScheduleCaller(ctx, args, "recurringTasks:resume");
		// An unresolvable or pre-organisation caller is refused BEFORE the row is
		// read, so a stranger cannot tell a real schedule id from an absent one.
		requireResolvedCaller(scope, "recurringTasks:resume", { alsoRefusePreOrg: true });
		const taskId = requireId(
			ctx,
			"recurringTasks",
			args.taskId,
			"taskId",
			RECURRING_TASK_ID_HINT,
		);
		const task = await ctx.db.get(taskId);
		if (!task) throw new Error("Recurring task not found");
		await assertScheduleInVerifiedOrg(ctx, scope, task, "recurringTasks:resume");
		await authorizeScheduleActor(ctx, scope, task, "recurringTasks:resume", {
			callerOrchestrator: args.callerOrchestrator,
			verifiedActor: args.verifiedActor,
		});

		const nextRunAt = getNextRunTime(task.cronExpression, Date.now());
		await ctx.db.patch(taskId, {
			active: true,
			nextRunAt,
			updatedAt: Date.now(),
		});
		return { taskId, active: true, nextRunAt };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// remove — hard delete
// ─────────────────────────────────────────────────────────────────────────────

export const remove = mutation({
	args: { taskId: v.string(), ...scheduleActorProofArgs },
	returns: v.object({ deleted: v.boolean() }),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("recurringTasks:remove", …) at mcp-server/src/tools.ts:6873, and from vantage-peers-dashboard components/recurring/recurring-row.tsx:48 via useMutation(api.recurringTasks.remove) (measured: `git grep -nE "api\.recurringTasks\.remove\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		// The only gate is authorizeScheduleActor below — see pause above.
		const scope = await proveScheduleCaller(ctx, args, "recurringTasks:remove");
		// An unresolvable or pre-organisation caller is refused BEFORE the row is
		// read, so a stranger cannot tell a real schedule id from an absent one.
		requireResolvedCaller(scope, "recurringTasks:remove", { alsoRefusePreOrg: true });
		const taskId = requireId(
			ctx,
			"recurringTasks",
			args.taskId,
			"taskId",
			RECURRING_TASK_ID_HINT,
		);
		const row = await ctx.db.get(taskId);
		if (!row) throw new Error("Recurring task not found");
		await assertScheduleInVerifiedOrg(ctx, scope, row, "recurringTasks:remove");
		// Destructive: org:admin only.
		await authorizeScheduleActor(ctx, scope, row, "recurringTasks:remove", {
			adminOnly: true,
			callerOrchestrator: args.callerOrchestrator,
			verifiedActor: args.verifiedActor,
		});
		await ctx.db.delete(taskId);
		return { deleted: true };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// processDueTasks (internal — called by cron every 15 min)
// Creates tasks from recurring templates when nextRunAt <= now
// ─────────────────────────────────────────────────────────────────────────────

/** Schedules read per `processDueTasks` transaction (R-31). */
export const PROCESS_DUE_PAGE = 100;

/** Task statuses that count as an OPEN instance of a routine. */
const OPEN_INSTANCE_STATUSES = ["todo", "in_progress", "review", "blocked"] as const;

/**
 * Bound on the legacy same-title lookup, per status bucket (keyed by the
 * assignee agent ID, or by the tenant alone for a schedule without one).
 * If a bucket reaches it, the lookup cannot prove absence, so the answer is
 * "unknown" and the tick SKIPS (creating on an unknown state is the stacking
 * defect itself). A schedule WITHOUT `assignedToId` reads its tenant's whole
 * open bucket (`by_orgId_status`), so a busy tenant leaves it `unknown` (a
 * visible skip reason, never a create) until `lastTaskId` takes over.
 */
export const LEGACY_OPEN_LOOKUP_BOUND = 1000;

/**
 * Rows ALL `loadBucket` calls together may read in ONE `processDueTasks`
 * transaction (same pattern as STATUS_SCAN_BUDGET in lib/taskClosureGate.ts).
 * Once spent, a lookup answers `unknown` and the tick skips with a recorded
 * reason, so a page of 100 schedules over busy assignees cannot approach
 * Convex's per-transaction read limits.
 */
export const PROCESS_DUE_SCAN_BUDGET = 4000;

type OpenInstance =
	| { kind: "open"; taskId: Id<"tasks">; status: string; adopt: boolean }
	| { kind: "none" }
	| { kind: "unknown"; cause: "bound" | "budget" };

type BucketRow = { _id: Id<"tasks">; title: string; orgId: string | undefined };
type Bucket = { rows: BucketRow[]; truncated: boolean; budgetHit: boolean };
/**
 * One scan per bucket per transaction, shared by every schedule in the page,
 * plus the running count of rows read (the shared scan budget).
 */
type BucketCache = { buckets: Map<string, Bucket>; scanned: number };

/** ID-keyed and org-wide buckets never share a key. */
const keyOf = (recurring: Doc<"recurringTasks">, status: string) =>
	recurring.assignedToId !== undefined
		? `${recurring.clerkOrgId ?? recurring.orgId ?? ""}\u0000id:${recurring.assignedToId}\u0000${status}`
		: `${recurring.clerkOrgId ?? recurring.orgId ?? ""}\u0000org\u0000${status}`;

async function loadBucket(
	ctx: MutationCtx,
	recurring: Doc<"recurringTasks">,
	status: (typeof OPEN_INSTANCE_STATUSES)[number],
	cache: BucketCache,
): Promise<Bucket> {
	const key = keyOf(recurring, status);
	const hit = cache.buckets.get(key);
	if (hit) return hit;
	const remaining = PROCESS_DUE_SCAN_BUDGET - cache.scanned;
	if (remaining <= 0) {
		// Not cached: it holds no rows and must not mask a later transaction.
		return { rows: [], truncated: true, budgetHit: true };
	}
	const limit = Math.min(LEGACY_OPEN_LOOKUP_BOUND, remaining);
	// The schedule's tenant by PERMANENT ID (`processDueTasks` passes the one the
	// generated task is stamped with). A named organisation with no ID has no instance (the run refuses it).
	const tenantId = recurring.clerkOrgId;
	if (recurring.orgId !== undefined && tenantId === undefined) {
		return { rows: [], truncated: false, budgetHit: false };
	}
	const operatorRef = await fleetOperatorRef(ctx.db);
	const tenant = orgRefOfRow({ clerkOrgId: tenantId });
	const assigneeId = recurring.assignedToId;
	const rows: Doc<"tasks">[] = [];
	let reached = false;
	if (assigneeId !== undefined) {
		// By agent ID: the ID belongs to exactly one org; the tenant filter below
		// stays as the in-memory defence it has always been.
		const found = await ctx.db
			.query("tasks")
			.withIndex("by_assigneeId_status_updatedAt", (q) =>
				q.eq("assignedToId", assigneeId).eq("status", status),
			)
			.take(limit);
		rows.push(...found);
		reached = found.length >= limit;
	} else {
		// No agent ID on the schedule: the whole open bucket of its tenant,
		// matched on title by the caller. No assignee name is compared, so a
		// same-title open task of another assignee in the same org also counts
		// as open (the tick skips with a recorded reason, never a duplicate).
		// The fleet's tenant is the rows with no ID and the operator's.
		const partitions = isFleetStamp(tenant, operatorRef)
			? [...new Set([undefined, operatorRef?.id ?? undefined])]
			: [tenantId];
		for (const clerkOrgId of partitions) {
			const found = await ctx.db
				.query("tasks")
				.withIndex("by_orgId_status_clerk_id", (q) =>
					q.eq("clerkOrgId", clerkOrgId).eq("status", status),
				)
				.take(limit);
			rows.push(...found);
			reached ||= found.length >= limit;
		}
	}
	cache.scanned += rows.length;
	const bucket: Bucket = {
		rows: rows
			.filter((r) =>
				sameTenantStamp(
					orgRefOfRow({ clerkOrgId: r.clerkOrgId }),
					tenant,
					operatorRef,
				),
			)
			.map((r) => ({ _id: r._id, title: r.title, orgId: r.orgId })),
		truncated: reached,
		budgetHit: reached && limit < LEGACY_OPEN_LOOKUP_BOUND,
	};
	cache.buckets.set(key, bucket);
	return bucket;
}

/**
 * Is the previous instance of this schedule still open?
 *
 * 1. `lastTaskId` set: authoritative. Read that task; open status means open,
 *    closed or deleted means none.
 * 2. Legacy row (no `lastTaskId`): bounded lookup of each open status bucket
 *    (tenant, assignee agent ID, status), matched on title; a schedule without
 *    `assignedToId` reads its tenant's bucket, never an assignee name. Same tenant only: an
 *    unstamped task never blocks a stamped schedule. A bucket that hit the
 *    bound is "unknown", not "none".
 */
async function findOpenInstance(
	ctx: MutationCtx,
	recurring: Doc<"recurringTasks">,
	cache: BucketCache,
): Promise<OpenInstance> {
	if (recurring.lastTaskId !== undefined) {
		const prev = await ctx.db.get(recurring.lastTaskId);
		if (prev !== null && (OPEN_INSTANCE_STATUSES as readonly string[]).includes(prev.status)) {
			return { kind: "open", taskId: prev._id, status: prev.status, adopt: false };
		}
		return { kind: "none" };
	}
	let unknown: "bound" | "budget" | null = null;
	for (const status of OPEN_INSTANCE_STATUSES) {
		const bucket = await loadBucket(ctx, recurring, status, cache);
		const match = bucket.rows.find((r) => r.title === recurring.title);
		if (match) {
			return { kind: "open", taskId: match._id, status, adopt: true };
		}
		if (bucket.truncated) {
			unknown = bucket.budgetHit || unknown === "budget" ? "budget" : "bound";
		}
	}
	return unknown !== null ? { kind: "unknown", cause: unknown } : { kind: "none" };
}

export const processDueTasks = internalMutation({
	args: { cursor: v.optional(v.union(v.string(), v.null())) },
	returns: v.object({ created: v.number(), failed: v.number() }),
	handler: async (ctx, args) => {
		const now = Date.now();

		// Only the DUE schedules (`active` and `nextRunAt <= now`, both inside the
		// index range), a page at a time. A cursor, not a re-read from the start:
		// a poison row (below) keeps its `nextRunAt` and so stays in range, and a
		// re-read would let a few of them starve every later row. Counts are for
		// this page; the rest continues through the scheduler.
		const page = await ctx.db
			.query("recurringTasks")
			.withIndex("by_active", (q) =>
				q.eq("active", true).lte("nextRunAt", now),
			)
			.paginate({ numItems: PROCESS_DUE_PAGE, cursor: args.cursor ?? null });
		const dueTasks = page.page;

		let created = 0;
		let failed = 0;
		let skipped = 0;
		const bucketCache: BucketCache = { buckets: new Map(), scanned: 0 };

		for (const recurring of dueTasks) {

			// Per-row isolation (#1167): a single poison recurring row — e.g. a
			// malformed cronExpression that makes getNextRunTime throw, or an
			// insert that fails validation — must NEVER abort the whole batch.
			// Without this guard the entire mutation aborted every 15-min tick,
			// so no task was ever created and the cron surfaced the generic
			// "Your request couldn't be completed" error indefinitely.
			try {
				// Compute the next run FIRST: a malformed cronExpression makes
				// getNextRunTime throw, and it must throw BEFORE any insert so a
				// poison row creates no task at all (the catch below does not
				// roll back an insert that already succeeded).
				const nextRunAt = getNextRunTime(recurring.cronExpression, now);

				// Create the task
				// M10h: the spawned task carries the schedule's STORED actor IDs, never
				// only names. A schedule written before the ID columns existed (not yet
				// through backfill_recurring_task_actor_ids) is resolved once, by label,
				// in its own org, so the cron withholds nothing; a label naming no agent
				// leaves the column unset (nothing is guessed).
				const needsLookup =
					recurring.assignedToId === undefined || recurring.createdById === undefined;
				const looked = needsLookup
					? await taskActorIdFields(
							ctx,
							recurring.orgId,
							{
								createdBy: recurring.createdBy,
								assignedTo: recurring.assignedTo,
							},
							recurring.clerkOrgId,
						)
					: {};
				const assignedToId = recurring.assignedToId ?? looked.assignedToId;
				const createdById = recurring.createdById ?? looked.createdById;
				const actorIds = {
					...(assignedToId !== undefined ? { assignedToId } : {}),
					...(createdById !== undefined ? { createdById } : {}),
				};

				// ONE OPEN INSTANCE PER ROUTINE (k1770awc8jq7bqa6w78jbz5gqx8cdvxj).
				// DESIGN: SKIP, not "postpone onto the open instance". The open
				// instance already carries the work; re-dating it would rewrite
				// the history of a task someone may be acting on, and the
				// schedule's own cadence stays honest. The skip is not silent: it
				// is logged and recorded on the schedule row (skippedRuns,
				// lastSkippedAt, lastSkipReason). nextRunAt still advances, so the
				// schedule does not re-fire on every 15-minute tick.
				const tenantId =
					recurring.clerkOrgId ?? (await clerkOrgIdForSlug(ctx, recurring.orgId));
				const schedule =
					tenantId === undefined ? recurring : { ...recurring, clerkOrgId: tenantId };
				const open = await findOpenInstance(ctx, schedule, bucketCache);
				if (open.kind !== "none") {
					const reason =
						open.kind === "open"
							? `previous instance ${open.taskId} still open (status ${open.status})`
							: open.cause === "budget"
								? `open-instance lookup scan budget (${PROCESS_DUE_SCAN_BUDGET} rows per transaction) exhausted for assignee ${recurring.assignedTo}; state unknown, not creating`
								: `open-instance lookup hit its bound (${LEGACY_OPEN_LOOKUP_BOUND} per status bucket) for assignee ${recurring.assignedTo}; state unknown, not creating`;
					const log = open.kind === "open" ? console.log : console.error;
					log(`Recurring tasks: skipped schedule ${recurring._id} — ${reason}`);
					await ctx.db.patch(recurring._id, {
						nextRunAt,
						updatedAt: now,
						lastSkippedAt: now,
						skippedRuns: (recurring.skippedRuns ?? 0) + 1,
						lastSkipReason: reason,
						// A legacy row adopts the open task it found, so the next
						// tick reads it directly instead of searching again.
						...(open.kind === "open" && open.adopt ? { lastTaskId: open.taskId } : {}),
					});
					skipped++;
					continue;
				}

				// A task is never inserted without a project, and none is invented. A
				// schedule written before the project was required (or whose project was
				// blanked) is SKIPPED, loudly and on the row, until someone sets one
				// through recurringTasks:update. nextRunAt advances like any skip.
				const project = trimmedProjectOrNull(recurring.project);
				if (project === null) {
					const reason = taskProjectRefusal("recurringTasks:processDueTasks");
					console.error(
						`Recurring tasks: skipped schedule ${recurring._id} — ${reason}`,
					);
					await ctx.db.patch(recurring._id, {
						nextRunAt,
						updatedAt: now,
						lastSkippedAt: now,
						skippedRuns: (recurring.skippedRuns ?? 0) + 1,
						lastSkipReason: reason,
					});
					skipped++;
					continue;
				}

				// The generated task carries the schedule's org columns. A schedule
				// naming an org with no permanent ID is skipped and says why.
				let runStamp: OrgStamp<"orgId", "clerkOrgId">;
				try {
					runStamp = requireOrgStamp(ORG_ID_COLUMNS, recurring.orgId, recurring.clerkOrgId ?? (await clerkOrgIdForSlug(ctx, recurring.orgId)), "recurringTasks:processDueTasks");
				} catch (error) {
					if (!(error instanceof ConvexError)) throw error;
					const reason = String(error.data);
					console.error(
						`Recurring tasks: skipped schedule ${recurring._id} — ${reason}`,
					);
					await ctx.db.patch(recurring._id, {
						nextRunAt,
						updatedAt: now,
						lastSkippedAt: now,
						skippedRuns: (recurring.skippedRuns ?? 0) + 1,
						lastSkipReason: reason,
					});
					failed++;
					continue;
				}

				const insertedId = await ctx.db.insert("tasks", {
					title: recurring.title,
					description: recurring.description,
					assignedTo: recurring.assignedTo,
					priority: recurring.priority,
					project,
					tags: recurring.tags,
					status: "todo",
					createdBy: recurring.createdBy,
					// TENANT: INHERITED from the schedule that generated it. This
					// cron has no caller and therefore no scope of its own, so the
					// tenant cannot be derived here — it is carried on the
					// `recurringTasks` row, stamped when the schedule was created
					// by a verified caller. Inheriting is derivation, not
					// inference: the generated task belongs to whoever owns the
					// schedule, by definition.
					...runStamp,
					...actorIds,
					createdAt: now,
					updatedAt: now,
				});

				// A later schedule in this page with the same title, assignee and
				// tenant must see this instance as open.
				bucketCache.buckets
					.get(keyOf(schedule, "todo"))
					?.rows.push({
						_id: insertedId,
						title: recurring.title,
						orgId: recurring.orgId,
					});

				// Update the recurring task
				await ctx.db.patch(recurring._id, {
					lastCreatedAt: now,
					nextRunAt,
					updatedAt: now,
					lastTaskId: insertedId,
					skippedRuns: 0,
				});

				created++;
			} catch (err) {
				failed++;
				console.error(
					`Recurring tasks: skipped row ${recurring._id} — ${
						err instanceof Error ? err.message : String(err)
					}`,
				);
				continue;
			}
		}

		if (created > 0) {
			console.log(`Recurring tasks: created ${created} task(s)`);
		}
		if (skipped > 0) {
			console.log(
				`Recurring tasks: ${skipped} schedule(s) skipped, previous instance still open`,
			);
		}
		if (failed > 0) {
			console.error(
				`Recurring tasks: ${failed} row(s) skipped due to per-row errors`,
			);
		}

		if (!page.isDone) {
			await ctx.scheduler.runAfter(0, internal.recurringTasks.processDueTasks, {
				cursor: page.continueCursor,
			});
		}

		return { created, failed };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Day 100 — Phase 2 get_by_id surface fix (task k172735brsw6bc3j2dkkkfxqrx88kkjq)
// Single-row read by Convex doc ID. MCP layer applies scope-aware filter.
// ─────────────────────────────────────────────────────────────────────────────

export const getById = query({
	args: {
		recurringTaskId: v.string(),
		// The organisation the MCP transport verified for a service-account bearer
		// (R-54, S-35): the read runs under that org's member scope. Believed from
		// the service account only (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	handler: async (ctx, args) => {
		// isolation-contract: no reactive subscriber exists — enumerated at /root/coding/vantage-peers-dashboard@71da625 with `grep -rn 'api\.recurringTasks\.getById' --include=*.tsx --include=*.ts app components hooks lib contexts providers` -> 0 matches. Its callers are MCP tools via imperative convex.query (mcp-server/src/tools.ts:6938, :10084), not subscriptions. R-50 declared divergence (a claim, verified against that enumeration).
		// REFUSAL SHAPE, chosen deliberately: a refusal RAISES; it is never
		// `null`. `null` already means "no such row" on this query (a deleted id
		// resolves null), so returning null for a refused caller would make two
		// different facts indistinguishable. Raising is safe here because this
		// query is NOT reactively subscribed anywhere: the MCP server calls it
		// one-shot through a Convex HTTP client (`convex.query`, tools.ts) and
		// no other repo caller exists, so there is no subscriber render to crash
		// (contrast `missions.get`, which is subscribed and so refuses with null).
		//
		// ORDER: identity is resolved BEFORE the id is narrowed or the row is
		// fetched (same as `update` above), so an anonymous caller gets the same
		// AUTH_REQUIRED for a real id and an absent one — the id's existence is
		// never an unauthenticated oracle. The MCP layer's `scopeFilterGet` is a
		// control one layer up, not a control at this door.
		const identity = await ctx.auth.getUserIdentity();
		if (identity === null) {
			throw new ConvexError(
				"AUTH_REQUIRED: no verified identity on this call — an unauthenticated caller cannot read a recurring task",
			);
		}
		// S-35 expand: claimless service-account read kept until the MCP forwards verifiedOrg (contract step: refuse it, task k17d4vqbcwfz297b3p9g639av18k1pj1 follow-up).
		const transportScope = await withOrgScope(ctx, { allowNoIdentityMaster: false });
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"recurringTasks:getById",
		);

		const recurringTaskId = requireId(
			ctx,
			"recurringTasks",
			args.recurringTaskId,
			"recurringTaskId",
			RECURRING_TASK_ID_HINT,
		);
		const row = await ctx.db.get(recurringTaskId);
		if (row === null) return null;
		if (!isRowVisibleToScope(scope, row)) {
			throw new ConvexError(
				`RBAC_DENIED: caller may not read recurring task ${recurringTaskId} — the schedule does not belong to the caller's organisation`,
			);
		}
		return row;
	},
});
