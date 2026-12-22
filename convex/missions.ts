import { ORG_ID_COLUMNS, requireOrgStamp } from "./lib/orgClerkId";
import { v } from "convex/values";
import { ConvexError } from "convex/values";
import { isServiceAccountScope, sameOrg } from "@vantageos/cloud-identity";
import { internalQuery, internalMutation } from "./_generated/server";
import { mutation, query } from "./lib/functions";
import { api } from "./_generated/api";
import {
	afterDeliveryWork,
	claimDeliveryStep,
	deliveryClaimValidator,
} from "./deliveryLedger";
import type { QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { creatorValidator } from "./schema";
import { fleetWriteClerkOrgId } from "./lib/operatorOrg";
import {
	lookupOrgMapping,
	withOrgScope,
	requireAgentCredentialMatch,
	requireScope,
	verifiedActorValidator,
} from "./lib/auth";
import {
	resolveVerifiedOrg,
	resolveVerifiedOrgScope,
	serviceAccountWriteOrg,
	verifiedOrgValidator,
} from "./lib/verifiedOrg";
import type { OrgScope } from "./lib/auth";
import { orgRefOfRow, orgRefOfScope } from "./lib/authOrgMapping";
import { isFleetSystemCaller } from "./lib/systemCaller";
import {
	agentIdOfLabelInOrg,
	keepMissionsOnScopeRoster,
	missionCallerActorId,
	requireAgentIdOfLabelInOrg,
	requireAgentOnScopeRoster,
} from "./lib/missionActors";
import { requireId } from "./lib/ids";
import { resolveHumanActor } from "./lib/humanActor";
import { requireEnglishWorkOrder } from "./lib/workOrderLanguage";
import { fleetRosterNameWords } from "./lib/workOrderRoster";
import {
	resolveVerifiedPerson,
	verifiedPersonValidator,
} from "./lib/personPrincipal";

// ─────────────────────────────────────────────────────────────────────────────
// Shared validators
// ─────────────────────────────────────────────────────────────────────────────

const missionStatusValidator = v.union(
	v.literal("brainstorm"),
	v.literal("plan"),
	v.literal("execute"),
	v.literal("validate"),
	v.literal("complete"),
	v.literal("cancelled"),
);

// Valid mission status values for runtime validation
const MISSION_STATUSES = [
	"brainstorm",
	"plan",
	"execute",
	"validate",
	"complete",
	"cancelled",
] as const;
type MissionStatus = (typeof MISSION_STATUSES)[number];

// ─────────────────────────────────────────────────────────────────────────────
// Status alias expansion helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Expand a status arg (string | string[] | undefined) into a concrete array
 * of MissionStatus values. Handles aliases "open" and "active".
 *
 * - "open"   → ["brainstorm","plan","execute","validate"] (everything except complete)
 * - "active" → ["plan","execute"]
 * - array    → validated element by element; no alias mixing
 * - single   → validated enum value wrapped in array
 * - undefined → undefined (no filter)
 *
 * Throws ConvexError on unknown status values.
 */
function expandMissionStatuses(
	status: string | string[] | undefined,
): MissionStatus[] | undefined {
	if (status === undefined) return undefined;
	if (status === "all") return undefined;

	if (Array.isArray(status)) {
		const result: MissionStatus[] = [];
		for (const s of status) {
			if (s === "open" || s === "active" || s === "all") {
				throw new ConvexError(
					`invalid status: alias "${s}" is not allowed inside an array — use a direct string instead`,
				);
			}
			if (!MISSION_STATUSES.includes(s as MissionStatus)) {
				throw new ConvexError(`invalid status: "${s}"`);
			}
			result.push(s as MissionStatus);
		}
		return result;
	}

	// Single string
	if (status === "open") return ["brainstorm", "plan", "execute", "validate"];
	if (status === "active") return ["plan", "execute"];
	if (!MISSION_STATUSES.includes(status as MissionStatus)) {
		throw new ConvexError(`invalid status: "${status}"`);
	}
	return [status as MissionStatus];
}

// ─────────────────────────────────────────────────────────────────────────────
// Lite projection helpers
// ─────────────────────────────────────────────────────────────────────────────

type MissionLite = {
	_id: string;
	_creationTime: number;
	name: string;
	status: MissionStatus;
	pilot: string;
	priority: "urgent" | "high" | "medium" | "low";
	project: string;
};

function projectMissionLite(doc: Record<string, unknown>): MissionLite {
	return {
		_id: doc._id as string,
		_creationTime: doc._creationTime as number,
		name: doc.name as string,
		status: doc.status as MissionStatus,
		pilot: doc.pilot as string,
		priority: doc.priority as "urgent" | "high" | "medium" | "low",
		project: doc.project as string,
	};
}

const priorityValidator = v.union(
	v.literal("urgent"),
	v.literal("high"),
	v.literal("medium"),
	v.literal("low"),
);

// ─────────────────────────────────────────────────────────────────────────────
// Org-scope owner enforcement (same defect class as convex/messages.ts's
// isOrchestratorAllowedForScope / convex/briefingNotes.ts's
// isOrgAllowedForScope — see
// .claude/rules/authority-attached-to-anonymous-object.md). create, update,
// updateStatus and updateProgress used to take NO caller-identity check at
// all: any caller holding the deployment URL could create a mission under
// any org, or reach into and mutate ANY org's mission.
//
// A mission's owner is its STORED `orgId` (Beta multi-tenant scope field —
// null/undefined = master/internal Alpha). Master scope (no identity with
// legacy opt-in, or the recognized service-account identity) retains
// unrestricted access. A Clerk-org-scoped caller may only act on a mission
// whose `orgId` equals its OWN resolved org slug; a mission with no `orgId`
// (master-created, legacy) is never visible/writable to an org caller.
// ─────────────────────────────────────────────────────────────────────────────

function tenantVerdict(
	scope: OrgScope,
	row: { orgId?: string; clerkOrgId?: string },
): "fleet" | "own" | "other" {
	if (scope.isMaster) return "fleet";
	if (scope.orgSlug === null) return "other";
	return sameOrg(orgRefOfRow(row), orgRefOfScope(scope)) ? "own" : "other";
}

function isOrgAllowedForScope(
	scope: OrgScope,
	row: { orgId?: string; clerkOrgId?: string },
): boolean {
	return tenantVerdict(scope, row) !== "other";
}

// The agents-row IDs of a mission's participant labels, resolved in ONE org
// (`orgSlug`; null = the operator org). An org member's label that names no agent
// of its own org is refused (`strict`), and so is one that is not on the caller's own
// roster by ID (`rosterScope`, passed for an org member: a participant is an identity
// the caller names, bound like the pilot). For the fleet master an unresolvable label
// leaves the whole column unset (a partial list would silently drop a participant).
async function participantIdsOf(
	ctx: QueryCtx,
	strict: boolean,
	orgSlug: string | null | undefined,
	labels: readonly string[],
	door: string,
	rosterScope?: OrgScope,
): Promise<string[] | undefined> {
	const ids: string[] = [];
	for (const label of labels) {
		const id = strict
			? await requireAgentIdOfLabelInOrg(ctx, orgSlug, label, "participant", door)
			: await agentIdOfLabelInOrg(ctx, orgSlug, label, door);
		if (id === undefined) return undefined;
		if (strict && rosterScope !== undefined) {
			await requireAgentOnScopeRoster(ctx, rosterScope, id, "participant", door);
		}
		if (!ids.includes(id)) ids.push(id);
	}
	return ids;
}

// ─────────────────────────────────────────────────────────────────────────────
// create — insert a new mission
// ─────────────────────────────────────────────────────────────────────────────

export const create = mutation({
	args: {
		name: v.string(),
		description: v.optional(v.string()),
		project: v.string(),
		status: missionStatusValidator,
		priority: priorityValidator,
		// pilot is required on BOTH paths (checked at runtime below): optional
		// only so the dashboard's human path shares one args shape.
		pilot: v.optional(creatorValidator),
		agents: v.array(v.string()),
		brief: v.optional(v.string()),
		startDate: v.optional(v.number()),
		targetDate: v.optional(v.number()),
		progress: v.optional(v.number()),
		// Absent = the HUMAN path (a dashboard org member acting in its own name).
		createdBy: v.optional(creatorValidator),
		// A person reached through the MCP service account (convex/lib/personPrincipal.ts).
		verifiedPerson: v.optional(verifiedPersonValidator),
		// The agent the MCP transport verified (lib/auth.ts requireAgentCredentialMatch):
		// its agents-row ID becomes `createdById`. Believed from the service account only.
		verifiedActor: v.optional(verifiedActorValidator),
		// The organisation the MCP transport VERIFIED for a bearer that reaches Convex
		// as the fleet service account (task k176y0q5jcz3m8m673bf61kva98h49js): the
		// mission is created IN that org, never stored with none. Believed from the
		// service account only (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.id("missions"),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("missions:create", …) at mcp-server/src/tools.ts:5473, and from vantage-peers-dashboard components/missions/mission-create-dialog.tsx:45 via useMutation(api.missions.create) (measured: `git grep -nE "api\.missions\.create\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		// Fail-closed multi-tenant fix — create used to insert with NO
		// identity/scope check at all (the `orgId` field simply was not set,
		// leaving every created mission unscoped). withOrgScope is called
		// WITHOUT allowNoIdentityMaster — the MCP server always presents a
		// real Clerk identity (its caller's own org JWT or its
		// service-account token). `orgId` is derived SOLELY from the
		// resolved scope, never a client-supplied argument (there is no
		// `orgId` in this mutation's args) — an org caller may create only
		// for an owner (org) inside its own scope, by construction.
		// The transport's own scope is bound first (the service account, or the
		// dashboard member); resolveVerifiedPerson returns it unchanged unless a
		// person is carried (convex/lib/personPrincipal.ts).
		const transportScope = await withOrgScope(ctx);
		const personScope = await resolveVerifiedPerson(
			ctx,
			transportScope,
			args.verifiedPerson,
			{ door: "missions:create", assertedName: args.createdBy },
		);
		// A create the fleet service account makes FOR a verified org (the bearer's
		// `verifiedOrg`, or the client org of the agent it proved) runs as an
		// ordinary member of that org, so the mission is stamped there and its
		// labels are judged on that org's roster; an org that cannot be resolved is
		// refused, never stored unstamped (k176y0q5jcz3m8m673bf61kva98h49js). The
		// agent proof is checked BY ID before its org is believed.
		let scope = personScope;
		// Resolved BEFORE the master branch so a verifiedOrg from anyone but the
		// service account is REFUSED, never ignored (as tasks:create does).
		const verifiedOrgSlug = await resolveVerifiedOrg(
			ctx,
			transportScope,
			args.verifiedOrg,
			"missions:create",
		);
		if (personScope.isMaster) {
			if (args.verifiedActor !== undefined) {
				await requireAgentCredentialMatch(ctx, undefined, null, {
					scope: transportScope,
					verifiedActor: args.verifiedActor,
				});
			}
			// Each proof's org label is resolved to its stored mapping row here; the
			// decision compares rows (serviceAccountWriteOrg).
			const asServiceAccount = isServiceAccountScope(transportScope);
			const actorLabel = asServiceAccount
				? args.verifiedActor?.orgSlug
				: undefined;
			const forOrg = await serviceAccountWriteOrg(ctx, transportScope, {
				verified:
					asServiceAccount && verifiedOrgSlug !== undefined
						? {
								label: verifiedOrgSlug,
								mapping: await lookupOrgMapping(ctx, verifiedOrgSlug),
							}
						: undefined,
				provenActor:
					actorLabel === undefined
						? undefined
						: {
								label: actorLabel,
								mapping: await lookupOrgMapping(ctx, actorLabel),
							},
				door: "missions:create",
			});
			if (forOrg !== undefined) {
				scope = await withOrgScope(ctx, {
					refuseWithoutThrow: true,
					actForOrgMapping: forOrg.mapping,
				});
			}
		}
		// The fleet's own work orders are written in English (task
		// k176hj04wwnpv5shn5x61dw93s8cepdh). Judged on the FINAL scope, so a create made
		// for a client organisation is never refused here; client organisations write in
		// their own language.
		if (scope.isMaster) {
			requireEnglishWorkOrder(
				{ name: args.name, description: args.description, brief: args.brief },
				"missions:create",
				await fleetRosterNameWords(ctx.db),
			);
		}
		if (!scope.isMaster && scope.orgSlug === null) {
			throw new ConvexError(
				`RBAC_DENIED: caller may not create a mission — ${JSON.stringify({ orgSlug: null })}`,
			);
		}
		// Acting identity and pilot derive from the verified caller: a member
		// may create only as, and assign the pilot role only to, an orchestrator
		// on its OWN resolved roster. Master unchanged.
		if (args.pilot === undefined) {
			throw new ConvexError(
				`PILOT_REQUIRED: a mission needs a pilot — ${JSON.stringify({ door: "missions:create" })}`,
			);
		}
		const {
			pilot,
			createdBy: claimedCreator,
			verifiedPerson: _verifiedPerson,
			verifiedOrg: _verifiedOrg,
			verifiedActor,
			...rest
		} = args;
		// HUMAN path (no createdBy): the actor is the verified Clerk subject, the
		// writer-role allowlist decides, createdBy/lastActedBy are "user:<subject>".
		// A client-supplied createdBy is never an identity on this path: with one
		// present the unchanged agent path below runs and the roster refuses any
		// name that is not an orchestrator of the caller's own org.
		const actor =
			claimedCreator === undefined
				? await resolveHumanActor(ctx, scope, { door: "missions:create" })
				: undefined;
		// IDs, never names. Every label is resolved in ONE org: the caller's own
		// (the operator org for the fleet master), and an org member may name only
		// agents of its own roster by ID. A label that names no agent there - unknown,
		// or registered only in another org - is refused for a member; the fleet
		// master, whose rows may predate the agents registry, stores the column
		// unset instead (the backfill lists it, nothing is guessed).
		const idOrg = scope.orgSlug;
		const isFleet = scope.isMaster;
		let createdById = actor;
		// The label of the VERIFIED row when the call is proven by ID, else the claim.
		let creatorLabel = claimedCreator;
		if (claimedCreator !== undefined) {
			const creator = await missionCallerActorId(
				ctx,
				transportScope,
				claimedCreator,
				verifiedActor,
				idOrg,
				"missions:create",
			);
			createdById = creator.actorId;
			creatorLabel = creator.label ?? claimedCreator;
			if (!isFleet) {
				createdById ??= await requireAgentIdOfLabelInOrg(
					ctx,
					idOrg,
					claimedCreator,
					"actor",
					"missions:create",
				);
				await requireAgentOnScopeRoster(ctx, scope, createdById, "actor", "missions:create");
			}
		}
		let pilotId: string | undefined;
		if (isFleet) {
			pilotId = await agentIdOfLabelInOrg(ctx, idOrg, pilot, "missions:create");
		} else {
			pilotId = await requireAgentIdOfLabelInOrg(ctx, idOrg, pilot, "assignee", "missions:create");
			await requireAgentOnScopeRoster(ctx, scope, pilotId, "assignee", "missions:create");
		}
		const agentIds = await participantIdsOf(
			ctx,
			!isFleet,
			idOrg,
			rest.agents,
			"missions:create",
			scope,
		);
		const now = Date.now();
		return await ctx.db.insert("missions", {
			...rest,
			pilot,
			...(pilotId !== undefined ? { pilotId } : {}),
			...(agentIds !== undefined ? { agentIds } : {}),
			...(createdById !== undefined ? { createdById } : {}),
			createdBy: (creatorLabel ?? actor) as string,
			...(actor !== undefined ? { lastActedBy: actor } : {}),
			createdAt: now,
			updatedAt: now,
			...(await requireOrgStamp(
				ctx,
				ORG_ID_COLUMNS,
				scope.isMaster ? undefined : (scope.orgSlug as string),
				"missions:create",
				scope.isMaster
					? await fleetWriteClerkOrgId(ctx.db, scope.isMaster)
					: scope.orgClerkId,
			)),
		});
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// get — fetch a single mission by ID
// ─────────────────────────────────────────────────────────────────────────────

export const get = query({
	args: {
		missionId: v.string(),
		// The organisation the MCP transport verified for a service-account bearer
		// (R-54, S-35): the read runs under that org's member scope. Believed from
		// the service account only (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.union(
		v.object({
			_id: v.id("missions"),
			_creationTime: v.number(),
			name: v.string(),
			description: v.optional(v.string()),
			project: v.string(),
			status: missionStatusValidator,
			priority: priorityValidator,
			pilot: creatorValidator,
			agents: v.array(v.string()),
			brief: v.optional(v.string()),
			startDate: v.optional(v.number()),
			targetDate: v.optional(v.number()),
			progress: v.optional(v.number()),
			createdBy: creatorValidator,
			createdAt: v.number(),
			updatedAt: v.number(),
			// PR #360 — Beta multi-tenant scope field. Optional so pre-PR #360 docs pass.
			orgId: v.optional(v.string()),
			clerkOrgId: v.optional(v.string()),
			// Day 157 — terminal cancelled status (see schema.ts).
			cancelledBy: v.optional(creatorValidator),
			cancelReason: v.optional(v.string()),
			// Admin CRUD B2 — human actor "user:<subject>" (memberActorOf).
			lastActedBy: v.optional(v.string()),
			// M10e - actor IDs (agents-row _id; a person is "user:<subject>").
			pilotId: v.optional(v.string()),
			agentIds: v.optional(v.array(v.string())),
			createdById: v.optional(v.string()),
			cancelledById: v.optional(v.string()),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const missionId = requireId(
			ctx,
			"missions",
			args.missionId,
			"missionId",
			"Use the full 32-char missionId returned by list_missions or create_mission.",
		);
		// S-35 expand: claimless service-account read kept until the MCP forwards verifiedOrg (contract step: refuse it, task k17d4vqbcwfz297b3p9g639av18k1pj1 follow-up).
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const mission = await ctx.db.get(missionId);
		if (mission === null) return null;
		// RESOURCE-ID class — the authorisation is derived from the TARGET ROW's
		// own organisation (by org ID, through the package's sameOrg) and from the
		// caller's roster BY AGENT ID (the row's `pilotId`), never from an argument,
		// never from a name, and never from the mere existence of a caller
		// organisation. The fleet master reads every row.
		// refuseWithoutThrow: a reactively-subscribed public read refuses with a
		// typed null rather than a throw (R-50/R-51).
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"missions:get",
		);
		const verdict = tenantVerdict(scope, mission);
		if (verdict === "other") return null;
		if (verdict === "own") {
			const visible = await keepMissionsOnScopeRoster(ctx, scope, [mission], "missions:get");
			if (visible.length !== 1) return null;
		}
		return mission;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// list — list missions with optional filters (project, pilot, status)
//
// New in v1.1:
//   fields="lite" — compact projection: {_id,_creationTime,name,status,pilot,priority,project}
//   fields="full" (default) — full doc (backward-compatible)
//   status="open"    — expands to ["brainstorm","plan","execute","validate"]
//   status="active"  — expands to ["plan","execute"]
//   status=["plan","execute"] — multi-value array (no alias mixing)
// ─────────────────────────────────────────────────────────────────────────────

// updatedSince widened-scan fix (same defect class as #1110 on billing, and
// convex/tasks.ts `list`/`listByMission`): the filter used to run in-memory
// after a `.take(limit)` that had already bounded the page in creation-
// descending order — a mission updated recently but created outside that
// page was invisible while the response looked complete. When updatedSince
// is supplied, the per-branch fetch is widened to MISSION_LIST_SCAN_CAP + 1
// rows before the filter runs, then re-sliced to `limit`. If the widened
// scan itself hits its cap, we refuse to return a silently-incomplete page.
export const MISSION_LIST_SCAN_CAP = 2000;

interface MissionsListArgs {
	project?: string;
	pilot?: string;
	status?: string | string[];
	limit?: number;
	fields?: "lite" | "full";
	updatedSince?: number;
	createdBefore?: number;
}

// Internal mirror of `create` for the GitHub webhook's issues.opened cascade.
// The delivery claim is the FIRST write, and `create` then runs as a nested
// mutation in the SAME transaction: the claim and the mission commit together
// or not at all (a throw in `create` rolls the claim back too). null = this
// delivery step was already claimed (a redelivery or a concurrent duplicate).
export const createForWebhookDelivery = internalMutation({
	args: {
		delivery: deliveryClaimValidator,
		name: v.string(),
		project: v.string(),
		status: missionStatusValidator,
		priority: priorityValidator,
		pilot: creatorValidator,
		agents: v.array(v.string()),
		createdBy: creatorValidator,
	},
	returns: v.union(v.id("missions"), v.null()),
	handler: async (ctx, args): Promise<Id<"missions"> | null> => {
		const { delivery, ...mission } = args;
		if (!(await claimDeliveryStep(ctx, delivery))) return null;
		const id = await ctx.runMutation(api.missions.create, mission);
		afterDeliveryWork(delivery.deliveryId);
		return id;
	},
});

// Shared handler body for missions.list (public, org-scoped) and
// missions.listForWebhook (internal, master-scoped — SEC-AUDIT Day 156: the
// only genuine no-identity caller was convex/http.ts's GitHub webhook
// handler, itself gated by HMAC signature verification, not by Clerk
// identity. Splitting the caller lets the public surface go fail-closed
// (withOrgScope default) without breaking that internal, structurally
// unreachable-by-clients call site.
async function runMissionsList(
	ctx: QueryCtx,
	args: MissionsListArgs,
	scope: OrgScope,
) {
	requireScope(scope, "view-own-missions");

	const statuses = expandMissionStatuses(args.status);
	const lite = args.fields === "lite";
	const project = args.project;
	const pilot = args.pilot;
	const updatedSince = args.updatedSince;
	// v2.3.3 — auto-clamp limit when fields=full + no explicit limit
	const explicitLimit = args.limit !== undefined;
	let limit = args.limit ?? 50;
	if (!explicitLimit && !lite) {
		limit = 30;
		console.warn(
			`[missions.list] auto-clamp: limit=30 applied (fields=full, no explicit limit).`,
		);
	}
	// The cursor anchor (task k17fyg55yee3mrxegwq13an69x8cg8em, same defect and fix
	// pattern as k171rbm2txe42jxzddyqakbg7n8ch7zr in convex/tasks.ts): a master
	// read whose index does not end in `_creationTime` (`by_status` ends in
	// `createdAt`) cannot push `createdBefore` into the range, so it widens the scan
	// and drops the rows newer than the anchor BEFORE the page is cut. Every other
	// branch pushes the anchor into its index range and reads `limit` rows.
	const cursorNeedsWideScan =
		args.createdBefore !== undefined &&
		scope.isMaster &&
		project === undefined &&
		pilot === undefined &&
		statuses !== undefined;
	const needsWideScan = updatedSince !== undefined || cursorNeedsWideScan;
	const fetchCap = needsWideScan ? MISSION_LIST_SCAN_CAP + 1 : limit;

	type MissionRow = Doc<"missions">;
	const applyStatusFilter = (rows: MissionRow[]) => {
		if (statuses === undefined) return rows;
		if (statuses.length === 1) return rows.filter((r) => r.status === statuses[0]);
		return rows.filter((r) => statuses.includes(r.status as MissionStatus));
	};

	let allRows: MissionRow[];
	const orgSlug = scope.orgSlug;

	// Guard: project + pilot together is NOT covered by any compound index.
	// The branches below pick ONE of {project, pilot} — silently combining
	// both without a matching index would risk applying only one filter
	// and returning a result silently broader than the question asked.
	// Refuse loudly instead (same class fix as convex/tasks.ts `list`).
	if (project !== undefined && pilot !== undefined) {
		throw new Error(
			`missions.list: project and pilot cannot be combined in a single call ` +
				`(received project="${project}" pilot="${pilot}"). ` +
				`Call list once per filter, or drop one of the two args.`,
		);
	}

	// The pilot filter is an agents-row ID, never a name: the label is resolved in
	// ONE org (the caller's own; the operator org for the fleet master), so a
	// same-named pilot of another org is a different agent and is never matched.
	// A label that names no agent there is an absence: an empty success.
	let pilotId: string | undefined;
	if (pilot !== undefined) {
		pilotId = await agentIdOfLabelInOrg(ctx, orgSlug, pilot, "missions:list");
		if (pilotId === undefined) return [];
	}

	// NON-MASTER callers read through an ORG-KEYED index: the tenant predicate is
	// inside the query, so `take` pages the caller's OWN rows. The earlier shape
	// (fleet-wide take, then filterByOrgScope) consulted the grant AFTER the
	// read — a member whose missions sat behind `limit` newer rows of other
	// orgs was served [] (PR #1394 review). Rows with NO orgId never match
	// `eq("orgId", slug)`, so legacy rows are invisible to a member (the same
	// verdict filterByOrgScope's tenant gate gives); master still reads them.
	if (!scope.isMaster) {
		if (orgSlug === null) return [];
		// createdBefore (cursor anchor) is pushed INTO the index range so the
		// page is the next `limit` rows older than the anchor, not a short page.
		// No anchor = an upper bound no creation time can reach.
		const before = args.createdBefore ?? Number.MAX_VALUE;
		// [orgId, project|pilot, status, _creationTime]: a range on creation time
		// needs `status` pinned, so project/pilot without a status fan out over
		// every status and merge newest-first below.
		const statusList: (MissionStatus | undefined)[] =
			statuses !== undefined
				? (statuses as MissionStatus[])
				: project !== undefined || pilot !== undefined
					? [...MISSION_STATUSES]
					: [undefined];
		const perStatus = await Promise.all(
			statusList.map(async (status) => {
				const q = ctx.db.query("missions");
				if (project !== undefined) {
					return await q
						.withIndex("by_orgId_project_status", (i) => {
							return i
								.eq("orgId", orgSlug)
								.eq("project", project)
								.eq("status", status as MissionStatus)
								.lt("_creationTime", before);
						})
						.order("desc")
						.take(fetchCap);
				}
				if (pilotId !== undefined) {
					return await q
						.withIndex("by_orgId_pilotId_status", (i) => {
							return i
								.eq("orgId", orgSlug)
								.eq("pilotId", pilotId)
								.eq("status", status as MissionStatus)
								.lt("_creationTime", before);
						})
						.order("desc")
						.take(fetchCap);
				}
				if (status !== undefined) {
					return await q
						.withIndex("by_orgId_status", (i) => {
							return i.eq("orgId", orgSlug).eq("status", status).lt("_creationTime", before);
						})
						.order("desc")
						.take(fetchCap);
				}
				const rows = await q
					.withIndex("by_orgId", (i) => {
						return i.eq("orgId", orgSlug).lt("_creationTime", before);
					})
					.order("desc")
					.take(fetchCap);
				return rows;
			}),
		);
		// The tenant is inside the index range above; the caller's roster BY AGENT ID
		// (the row's pilotId) narrows the page, intersect never widen. A row with no
		// pilotId names nobody and is withheld until the actor-ID backfill has run.
		allRows = await keepMissionsOnScopeRoster(
			ctx,
			scope,
			perStatus
				.flat()
				.sort((a, b) => b._creationTime - a._creationTime)
				.slice(0, fetchCap),
			"missions:list",
		);
	}
	// MASTER reads. The cursor anchor is pushed INTO each index range whose index
	// ends in `_creationTime` after the pinned prefix, so the page is the next
	// `limit` rows older than the anchor (never the newest rows minus the ones
	// newer than it, which paged to an empty result).
	else if (project !== undefined || pilotId !== undefined) {
		// [project|pilotId, status, _creationTime]: a range on creation time needs
		// `status` pinned, so a read without a single status fans out over the
		// statuses asked for (all of them when none was) and merges newest-first.
		const before = args.createdBefore ?? Number.MAX_VALUE;
		const statusList = (statuses ?? [...MISSION_STATUSES]) as MissionStatus[];
		const perStatus = await Promise.all(
			statusList.map(async (status) => {
				if (project !== undefined) {
					return await ctx.db
						.query("missions")
						.withIndex("by_project", (q) =>
							q.eq("project", project).eq("status", status).lt("_creationTime", before),
						)
						.order("desc")
						.take(fetchCap);
				}
				return await ctx.db
					.query("missions")
					.withIndex("by_pilotId_status", (q) =>
						q.eq("pilotId", pilotId).eq("status", status).lt("_creationTime", before),
					)
					.order("desc")
					.take(fetchCap);
			}),
		);
		allRows = perStatus
			.flat()
			.sort((a, b) => b._creationTime - a._creationTime)
			.slice(0, fetchCap);
	}
	// Filter by status only: `by_status` is [status, createdAt], which cannot carry
	// a range on `_creationTime`, so a cursor read widens (cursorNeedsWideScan) and
	// the anchor filter runs below, BEFORE the page is cut. One read per status
	// asked for, merged newest-first by creation time.
	else if (statuses !== undefined) {
		const perStatus = await Promise.all(
			(statuses as MissionStatus[]).map(
				async (status) =>
					await ctx.db
						.query("missions")
						.withIndex("by_status", (q) => q.eq("status", status))
						.order("desc")
						.take(fetchCap),
			),
		);
		allRows = perStatus
			.flat()
			.sort((a, b) => b._creationTime - a._creationTime)
			.slice(0, fetchCap);
	}
	// No filters — return all, newest first
	else {
		const before = args.createdBefore;
		allRows = await ctx.db
			.query("missions")
			.withIndex("by_creation_time", (q) =>
				before === undefined ? q : q.lt("_creationTime", before),
			)
			.order("desc")
			.take(fetchCap);
	}

	// Refuse to return a silently-incomplete page: if the widened scan
	// itself hit its cap, there may be matching rows we never looked at.
	// "I couldn't measure" must never render identically to "complete".
	// No branch here was measured to exceed the cap in production (unlike
	// tasks.list's assignedTo branches), so no index was added and the
	// fetch is still a fixed-size widened scan — "shrink the updatedSince
	// window" would be a false remedy and is left out of the message.
	if (needsWideScan && allRows.length > MISSION_LIST_SCAN_CAP) {
		throw new ConvexError(
			`missions.list: SCAN_CAP_EXCEEDED — widened scan for updatedSince hit the cap of ${MISSION_LIST_SCAN_CAP} candidate rows before the filter ran. The result would be incomplete and indistinguishable from a full match. Narrow with project/pilot/status.`,
		);
	}

	// v2.3.3 — updatedSince in-memory filter
	let filtered = allRows;
	if (updatedSince !== undefined) {
		filtered = filtered.filter((r) => (r.updatedAt ?? 0) >= updatedSince);
	}
	// S3.3 B8 follow-up batch 1 — cursor paging anchor: drop rows newer-or-equal to
	// before. It runs BEFORE the page is cut: cutting first and dropping after is
	// the defect that served an empty page 2 while older rows remained.
	if (args.createdBefore !== undefined) {
		const before = args.createdBefore;
		filtered = filtered.filter((r) => r._creationTime < before);
	}
	// Re-bound to the requested page size now that every filter has run over the
	// widened superset (no-op when a wide scan wasn't needed).
	filtered = filtered.slice(0, limit);

	if (lite) return filtered.map(projectMissionLite);
	return filtered;
}

const missionsListArgsValidator = {
	project: v.optional(v.string()),
	pilot: v.optional(creatorValidator),
	status: v.optional(v.union(v.string(), v.array(v.string()))),
	limit: v.optional(v.number()),
	fields: v.optional(v.union(v.literal("lite"), v.literal("full"))),
	updatedSince: v.optional(v.number()),
	// S3.3 B8 follow-up batch 1 — cursor paging anchor (forward, newest-first).
	createdBefore: v.optional(v.number()),
};

export const list = query({
	args: {
		...missionsListArgsValidator,
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer; the read runs under that org's member scope
		// (convex/lib/verifiedOrg.ts). Absent = unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	// Returns validator omitted because union of full+lite produces overly strict types vs Doc<"missions"> optionality
	handler: async (ctx, args) => {
		// ── Beta multi-tenant scope gate — fail-closed default (SEC-AUDIT Day
		// 156): no Clerk identity is no longer master. The only legitimate
		// no-identity caller (GitHub webhook, HMAC-verified) uses
		// listForWebhook (internalQuery) below instead.
		// R-50: reactively-subscribed public query — refuseWithoutThrow
		// narrows the signed-in-no-org branch to a typed-empty result (the
		// pre-existing requireScope inside runMissionsList would otherwise
		// throw for that same caller).
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"missions:list",
		);
		if (scope.refused) return [];
		return await runMissionsList(ctx, args, scope);
	},
});

// Internal-only mirror of `list`, used exclusively by convex/http.ts's
// GitHub webhook handler (HMAC-signature-verified, not Clerk-identity
// gated). `internal.*` functions are never exposed to `api.*` clients — no
// MCP tool, dashboard route, or direct Convex client call can reach this,
// which is the structural (not disciplinary) guard SEC-AUDIT Day 156
// requires for a genuine internal-fleet-only surface.
export const listForWebhook = internalQuery({
	args: missionsListArgsValidator,
	handler: async (ctx, args) => {
		const masterScope: OrgScope = {
			userId: "internal-webhook",
			orgSlug: null,
			allowedOrchestrators: [],
			allowedAgentIds: [],
			fleetWide: true,
			scopes: [
				"cross-tenant-read",
				"view-own-tasks",
				"view-own-missions",
				"view-stats-aggregated",
				"view-orchestrator-summary",
			],
			isMaster: true,
			masterSource: "internal",
		};
		return await runMissionsList(ctx, args, masterScope);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// update — partial update of any mutable mission field
// ─────────────────────────────────────────────────────────────────────────────

export const update = mutation({
	args: {
		missionId: v.id("missions"),
		callerOrchestrator: v.optional(creatorValidator),
		name: v.optional(v.string()),
		description: v.optional(v.string()),
		project: v.optional(v.string()),
		status: v.optional(missionStatusValidator),
		priority: v.optional(priorityValidator),
		pilot: v.optional(creatorValidator),
		agents: v.optional(v.array(v.string())),
		brief: v.optional(v.string()),
		startDate: v.optional(v.number()),
		targetDate: v.optional(v.number()),
		progress: v.optional(v.number()),
		// Mandatory reason when status is being set to "cancelled" (Day 157).
		cancelReason: v.optional(v.string()),
		// A person reached through the MCP service account (convex/lib/personPrincipal.ts).
		verifiedPerson: v.optional(verifiedPersonValidator),
		// The agent the MCP transport verified: its agents-row ID is the caller the
		// creator-only cancel rule compares with `createdById`. Believed from the
		// service account only (lib/auth.ts requireAgentCredentialMatch).
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("missions:update", …) at mcp-server/src/tools.ts:5509, and from vantage-peers-dashboard components/missions/mission-detail-sheet.tsx:114 via useMutation(api.missions.update) (measured: `git grep -nE "api\.missions\.update\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		const {
			missionId,
			callerOrchestrator,
			cancelReason,
			verifiedPerson,
			verifiedActor,
			...fields
		} = args;

		// Fail-closed multi-tenant fix (same defect class as create above) —
		// update used to authorize on NOTHING outside the cancel branch (and
		// the cancel branch itself authorized solely on the client-supplied
		// callerOrchestrator argument): an anonymous caller (or a caller from
		// a DIFFERENT org) could patch any org's mission. withOrgScope is
		// called WITHOUT allowNoIdentityMaster for the same reason as
		// create: the MCP server always presents a real Clerk identity on
		// this path.
		//
		// Resolved BEFORE ctx.db.get(missionId) (mirrors convex/briefingNotes.ts
		// update/deleteBriefingNote, convex/messages.ts deleteMessage): an
		// anonymous caller must get RBAC_DENIED, never "Mission ... not
		// found" — a get-then-scope order lets missionId existence act as an
		// unauthenticated existence oracle.
		// The transport's own scope is bound first (the service account, or the
		// dashboard member); resolveVerifiedPerson returns it unchanged unless a
		// person is carried (convex/lib/personPrincipal.ts).
		const transportScope = await withOrgScope(ctx);
		const scope = await resolveVerifiedPerson(
			ctx,
			transportScope,
			verifiedPerson,
			{ door: "missions:update", assertedName: callerOrchestrator },
		);
		if (!scope.isMaster && scope.orgSlug === null) {
			throw new ConvexError(
				`RBAC_DENIED: caller may not update mission ${missionId} — ${JSON.stringify({ orgSlug: null })}`,
			);
		}

		const mission = await ctx.db.get(missionId);
		if (mission === null) {
			throw new Error(`Mission ${missionId} not found`);
		}

		// `fields` never includes `orgId` (not part of this mutation's args
		// validator) — an org caller can never move a mission into another
		// org's scope via the patch; the org-scope check below binds ONLY to
		// the mission's STORED orgId, never anything caller-supplied.
		if (!isOrgAllowedForScope(scope, mission)) {
			throw new ConvexError(
				`RBAC_DENIED: caller may not update mission ${missionId} (orgId "${mission.orgId ?? "none"}") — ${JSON.stringify({ orgSlug: scope.orgSlug })}`,
			);
		}

		// HUMAN path: a non-master caller with no callerOrchestrator is a dashboard
		// org member acting in its own name. Writer role from the allowlist;
		// cancelling (and reopening a cancelled mission, which undoes a cancel)
		// is destructive and needs org:admin. Master / agent paths unchanged.
		const isCancel = fields.status === "cancelled";
		const humanActor =
			!scope.isMaster && callerOrchestrator === undefined
				? await resolveHumanActor(ctx, scope, {
						door: "missions:update",
						row: mission,
						rowKind: "mission",
						rowId: missionId,
						adminOnly:
							isCancel || (mission.status === "cancelled" && fields.status !== undefined),
					})
				: undefined;

		// IDs, never names. Labels are resolved in ONE org: an org member's own, the
		// fleet master's the MISSION's org (the operator org for a fleet-owned row).
		const isFleet = scope.isMaster;
		const idOrg = isFleet ? mission.orgId : scope.orgSlug;
		const caller = await missionCallerActorId(
			ctx,
			transportScope,
			callerOrchestrator,
			verifiedActor,
			idOrg,
			"missions:update",
		);
		const callerActorId = caller.actorId;
		// The name this door decides on and writes: the VERIFIED row's label when the
		// call is proven by ID, else the asserted string (unproven path unchanged).
		const actingName = caller.label ?? callerOrchestrator;

		// AGENT path owner rule (task k17fmc1xx0sm5484cs5m7tgyk18c5sbq): a write by an
		// agent of any field is authorised only for the mission's creator or pilot,
		// compared by agents-row ID (never by name), or for the fleet system caller.
		// A caller that cannot be proven to an actor ID is refused, not name-matched.
		// The human member path is gated above (resolveHumanActor) and is unchanged;
		// the stricter creator-only rule for cancel is enforced below.
		if (
			callerOrchestrator !== undefined &&
			!isCancel && // cancel keeps its own, stricter creator-only refusal below
			!isFleetSystemCaller(scope, actingName) &&
			(callerActorId === undefined ||
				(mission.createdById !== callerActorId && mission.pilotId !== callerActorId))
		) {
			throw new ConvexError(
				`RBAC_DENIED: caller may not update mission ${missionId} at missions:update — only its creator or pilot may — ${JSON.stringify({ caller: callerOrchestrator, missionId })}`,
			);
		}

		// Build patch object with only provided fields
		const patch: Record<string, any> = { updatedAt: Date.now() };
		for (const [key, value] of Object.entries(fields)) {
			if (value !== undefined) {
				patch[key] = value;
			}
		}
		if (humanActor !== undefined) patch.lastActedBy = humanActor;

		// A pilot reassignment must land on an agent of the mission's own org and,
		// for a member, on the caller's own roster by ID - a member cannot hand a
		// mission to an agent of another organisation, whatever its label.
		if (fields.pilot !== undefined) {
			if (isFleet) {
				patch.pilotId = await agentIdOfLabelInOrg(ctx, idOrg, fields.pilot, "missions:update");
			} else {
				const pilotId = await requireAgentIdOfLabelInOrg(
					ctx,
					idOrg,
					fields.pilot,
					"assignee",
					"missions:update",
				);
				await requireAgentOnScopeRoster(ctx, scope, pilotId, "assignee", "missions:update");
				patch.pilotId = pilotId;
			}
		}
		if (fields.agents !== undefined) {
			patch.agentIds = await participantIdsOf(
				ctx,
				!isFleet,
				idOrg,
				fields.agents,
				"missions:update",
				scope,
			);
		}

		// Day 157 — cancelled is a terminal status, settable only by the
		// mission's CREATOR, and requires a non-empty reason. Mirrors the
		// tasks.update cancel gate (convex/tasks.ts update).
		if (patch.status === "cancelled") {
			// MAJOR #4 (convex-reviewer REVISE) — mirrors the tasks.update guard:
			// a mission already closed as "complete" is terminal and cannot be
			// re-terminated as cancelled.
			if (mission.status === "complete") {
				throw new ConvexError(
					`CANNOT_CANCEL_DONE: mission ${missionId} is already complete — a completed mission cannot be cancelled — ${JSON.stringify({ missionId })}`,
				);
			}
			if (callerOrchestrator === undefined && humanActor === undefined) {
				throw new ConvexError(
					`RBAC_DENIED: callerOrchestrator is required to cancel mission ${missionId} — omitting it is refused, not exempted — ${JSON.stringify({ missionId })}`,
				);
			}
			// The human path replaced the creator-only rule with org:admin above
			// (resolveHumanActor adminOnly); the creator rule binds the agent path.
			if (
				callerOrchestrator !== undefined &&
				!isFleetSystemCaller(scope, actingName) &&
				(callerActorId === undefined || mission.createdById !== callerActorId)
			) {
				throw new ConvexError(
					`RBAC_DENIED: Only ${mission.createdBy} (creator) or system can cancel mission ${missionId} — ${JSON.stringify({ caller: callerOrchestrator, creator: mission.createdBy, missionId })}`,
				);
			}
			if (!cancelReason || cancelReason.trim() === "") {
				throw new ConvexError(
					`CANCEL_REASON_REQUIRED: cancelReason is required to cancel mission ${missionId} — ${JSON.stringify({ missionId })}`,
				);
			}
			patch.cancelledBy = actingName ?? humanActor;
			patch.cancelledById = callerActorId ?? humanActor;
			patch.cancelReason = cancelReason;
		}

		await ctx.db.patch(missionId, patch);
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// updateStatus — shortcut: sets status + updatedAt
// ─────────────────────────────────────────────────────────────────────────────

export const updateStatus = mutation({
	args: {
		missionId: v.id("missions"),
		status: missionStatusValidator,
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer; the write runs under that org's member scope, so
		// the mission must be that org's and the door's human path then applies
		// (convex/lib/verifiedOrg.ts). Absent = unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("missions:updateStatus", …) at mcp-server/src/tools.ts:5816, and from vantage-peers-dashboard components/missions/mission-detail-sheet.tsx:115 via useMutation(api.missions.updateStatus) (measured: `git grep -nE "api\.missions\.updateStatus\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		// Fail-closed multi-tenant fix (same defect class and same fix as
		// `update` above) — updateStatus used to take NO caller-identity
		// check of any kind. Resolved BEFORE ctx.db.get for the same
		// existence-oracle reason documented on `update`.
		const transportScope = await withOrgScope(ctx);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"missions:updateStatus",
		);
		if (!scope.isMaster && scope.orgSlug === null) {
			throw new ConvexError(
				`RBAC_DENIED: caller may not update mission ${args.missionId} — ${JSON.stringify({ orgSlug: null })}`,
			);
		}

		const mission = await ctx.db.get(args.missionId);
		if (mission === null) {
			throw new Error(`Mission ${args.missionId} not found`);
		}

		if (!isOrgAllowedForScope(scope, mission)) {
			throw new ConvexError(
				`RBAC_DENIED: caller may not update mission ${args.missionId} (orgId "${mission.orgId ?? "none"}") — ${JSON.stringify({ orgSlug: scope.orgSlug })}`,
			);
		}

		// HUMAN path: this door has no agent identity argument, so every
		// non-master caller is a dashboard org member — writer role required and
		// recorded. Cancelling is not done here (it needs a reason and org:admin:
		// use `update`), and a cancelled mission is reopened only by an admin.
		// Master unchanged.
		let humanActor: string | undefined;
		if (!scope.isMaster) {
			if (args.status === "cancelled") {
				throw new ConvexError(
					`CANCEL_REASON_REQUIRED: cancel a mission through missions:update with a cancelReason — ${JSON.stringify({ missionId: args.missionId })}`,
				);
			}
			humanActor = await resolveHumanActor(ctx, scope, {
				door: "missions:updateStatus",
				row: mission,
				rowKind: "mission",
				rowId: args.missionId,
				adminOnly: mission.status === "cancelled",
			});
		}
		await ctx.db.patch(args.missionId, {
			status: args.status,
			updatedAt: Date.now(),
			...(humanActor !== undefined ? { lastActedBy: humanActor } : {}),
		});
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// updateProgress — shortcut: sets progress (0-100) + updatedAt
// ─────────────────────────────────────────────────────────────────────────────

export const updateProgress = mutation({
	args: {
		missionId: v.id("missions"),
		progress: v.number(),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: no caller exists outside convex-test — measured 2026-10-01 at origin/main 2498c00 with `grep -rnE "updateProgress" /root/coding/vantage-peers-dashboard/{app,components,hooks,lib,contexts,providers} mcp-server/src --include=*.ts --include=*.tsx` (0 hits in the dashboard and mcp-server/src). A pre-organisation client shell cannot reach this write; the RBAC_DENIED throw below is the R-16 coded refusal of an unauthorised write, never an uncaught pre-org render crash.
		// Fail-closed multi-tenant fix (same defect class and same fix as
		// `update`/`updateStatus` above) — updateProgress used to take NO
		// caller-identity check of any kind. Resolved BEFORE ctx.db.get for
		// the same existence-oracle reason documented on `update`.
		const scope = await withOrgScope(ctx);
		if (!scope.isMaster && scope.orgSlug === null) {
			throw new ConvexError(
				`RBAC_DENIED: caller may not update mission ${args.missionId} — ${JSON.stringify({ orgSlug: null })}`,
			);
		}

		const mission = await ctx.db.get(args.missionId);
		if (mission === null) {
			throw new Error(`Mission ${args.missionId} not found`);
		}

		if (!isOrgAllowedForScope(scope, mission)) {
			throw new ConvexError(
				`RBAC_DENIED: caller may not update mission ${args.missionId} (orgId "${mission.orgId ?? "none"}") — ${JSON.stringify({ orgSlug: scope.orgSlug })}`,
			);
		}

		// HUMAN path (see updateStatus): non-master = org member, writer role.
		const humanActor = !scope.isMaster
			? await resolveHumanActor(ctx, scope, {
					door: "missions:updateProgress",
					row: mission,
					rowKind: "mission",
					rowId: args.missionId,
				})
			: undefined;
		await ctx.db.patch(args.missionId, {
			progress: args.progress,
			updatedAt: Date.now(),
			...(humanActor !== undefined ? { lastActedBy: humanActor } : {}),
		});
		return null;
	},
});
