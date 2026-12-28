import { requireProject } from "./lib/taskProject";
import {
	clippedOverlapMs,
	loadBillingSegmentCeilingMinutes,
	minutesBetween,
	msToMinutes,
} from "./lib/billingSegments";
import { requireNoBacklogMarkerAsTodo } from "./lib/backlogMarkers";
import {
	type ActingPrincipal,
	assertOrgAdmin,
	hasFleetRead,
	isFleetStamp,
	isServiceAccountScope,
	resolveAgentWriterFromIdentity,
	sameOrg,
	sameTenantStamp,
} from "@vantageos/cloud-identity";
import type { OrgRef } from "@vantageos/cloud-identity";
import { v } from "convex/values";
import { ConvexError } from "convex/values";
import {
	paginationOptsValidator,
	type NamedTableInfo,
	type OrderedQuery,
} from "convex/server";
import { internalMutation, internalQuery } from "./_generated/server";
import { mutation, query } from "./lib/functions";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { DataModel, Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { creatorValidator, taskOriginValidator } from "./schema";
import {
	deliverableDivergenceOf,
	deliverableDivergenceValidator,
	deliverableProblem,
	deliverableStateValidator,
	deliverableValidator,
	sameDeliverable,
	withDeliverableDivergence,
} from "./lib/taskDeliverable";
import { normalizeOrchestratorId } from "./_helpers/normalizeOrchestratorId";
import {
	filterByOrgScope,
	isMcpBoundMaster,
	isOrchestratorOnOrgRoster,
	isRowVisibleToScope,
	requireAgentCredentialMatch,
	verifiedActorValidator,
	requireResolvedCaller,
	lookupOrgMapping,
	requireScope,
	withOrgScope,
	requireOrchestratorOnRoster,
	ORG_ADMIN_ROLES,
	refusalError,
} from "./lib/auth";
import { assigneeNotInOrgRefusal } from "./lib/actingPrincipal";
import type { OrgScope, VerifiedActor } from "./lib/auth";
import { requireId } from "./lib/ids";
import { computeBlockedOnMe } from "./lib/blockedOnMe";
import { rbacDenied, resolveInboxReader } from "./lib/inboxReader";
import { agentLinkAdmits } from "./lib/agentLinks";
import { mappingIsProven, ownerOfRepo } from "./githubOwnerBinding";
import {
	isTaskOfOrg,
	mappingOrg,
	mappingRowOfRepo,
	storedRouteAgentId,
} from "./lib/webhookOrg";
import { isCodeWorkTask, isReviewTitleOrTags } from "./lib/codeWorkTask";
import {
	prNumberOfReviewTask,
	repoOfReviewTask,
	requireReviewOverrideRouted,
	requireTaskRoutedAsDeclared,
	validRouteOverride,
} from "./lib/taskRouting";
import {
	afterDeliveryWork,
	claimDeliveryStep,
	deliveryClaimValidator,
} from "./deliveryLedger";
import {
	FLEET_AUDIENCE,
	audienceForOrg,
	issueMatchesMapping,
	mappingInAudience,
	type MappingAudience,
} from "./lib/repoMappingTenant";
import {
	resolveVerifiedPerson,
	type VerifiedPerson,
	verifiedPersonValidator,
} from "./lib/personPrincipal";
import {
	assertRowInVerifiedOrg,
	resolveDoorVerifiedOrg,
	resolveVerifiedOrgMapping,
	resolveVerifiedOrgScope,
	serviceAccountWriteOrg,
	verifiedOrgValidator,
} from "./lib/verifiedOrg";
import type { VerifiedOrg } from "./lib/verifiedOrg";
import {
	assertTaskVisibleToCaller,
	humanStandingOf,
	resolveHumanActor,
} from "./lib/humanActor";
import {
	githubReviewTasksOn,
	isAutomationOrigin,
	mayCancelAutomationTask,
	cancelCoordinatorOrg,
	coordinatorMayCancel,
	mayReassignReviewTask,
	repoOwner,
	resolveReviewer,
} from "./lib/reviewRouting";
import { isFleetSystemCaller } from "./lib/systemCaller";
import {
	assigneeIdFromAgentIdForRead,
	compareQueueOrder,
	firstReadyInQueue,
	loadTaskOfPrincipalOrg,
	OPEN_QUEUE_STATUSES,
	QUEUE_MAX_TASKS,
	queueRefusal,
} from "./lib/taskQueue";
import { loadAgentOfPrincipalOrg, resolveSessionCaller } from "./lib/agentIdentity";
import { orgByIdLookups, orgByIdPrincipalLookups, serviceAccountIdentityLookups } from "./lib/orgIdLookups";
import { missionIsOfTenant, requireMissionInTenant } from "./lib/missionTenant";
import {
	fleetOperatorRef,
	fleetWriteClerkOrgId,
	operatorClerkOrgId,
} from "./lib/operatorOrg";
import { orgRefOfRow } from "./lib/authOrgMapping";
import {
	closeSegmentsForCompletion,
	enforceClosureGate,
	closeTrailingSegmentOnExit,
	getMaxSegmentMinutes,
	getStartTaskInProgressCap,
} from "./lib/taskClosureGate";
import type { WorkSegment } from "./lib/taskClosureGate";
import { insertEdgesFor, removeEdgesOfChild, syncEdgesDeferred } from "./lib/dependencyEdges";
import { dependentsActionValidator, settleDependents } from "./lib/dependents";
import { actorIdResolver, actorOrgFor, taskActorIdFields } from "./lib/actorIds";
import { resolveAgentIdArg } from "./lib/agentIdArgs";
import { appendCommit } from "./lib/commitSha";
import { recordNameOnlyCall } from "./lib/nameOnlyCalls";
import {
	assigneeIdForRead,
	callerActorOf,
	requireAssigneeId,
} from "./lib/taskActors";
import {
	clerkOrgIdForSlug,
	ORG_ID_COLUMNS,
	orgStampOrNull,
	requireOrgStamp,
	TENANT_ID_COLUMNS,
} from "./lib/orgClerkId";
import { requireEnglishWorkOrder } from "./lib/workOrderLanguage";
import { fleetRosterNameWords } from "./lib/workOrderRoster";
import {
	refuseClaimlessServiceAccount,
	requireClaimedCaller,
} from "./lib/taskDoorClaim";
import {
	taskRowFilter,
	taskScopeReach,
	type TaskFilterBuilder,
	type TaskRowPredicate,
} from "./lib/taskScopeFilter";

// ─────────────────────────────────────────────────────────────────────────────
// Shared validators
// ─────────────────────────────────────────────────────────────────────────────

// Open string — any orchestrator name accepted (issue #132)
const assigneeValidator = v.string();

const priorityValidator = v.union(
	v.literal("urgent"),
	v.literal("high"),
	v.literal("medium"),
	v.literal("low"),
);

const statusValidator = v.union(
	v.literal("todo"),
	v.literal("in_progress"),
	v.literal("review"),
	v.literal("blocked"),
	v.literal("done"),
	v.literal("cancelled"),
	// T1 — see convex/schema.ts:status for the full rationale.
	v.literal("failed"),
	// A task that must not be worked now — see convex/schema.ts:status.
	v.literal("parked"),
);

// Valid task status values for runtime validation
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
type TaskStatus = (typeof TASK_STATUSES)[number];

// T1 — the structured outcome discriminator (see convex/schema.ts:
// completionOutcome for the full rationale). Never accepted as a public
// mutation arg on `complete` or `failTask` — each hardcodes its own value,
// so there is no validator for a caller-supplied outcome to satisfy.
export type CompletionOutcome = "succeeded" | "failed";

// deriveTerminalStatus — PURE function, completionOutcome -> status. The
// only place a terminal status string is produced from an outcome. Neither
// `complete` nor `failTask` writes `status` as an independent literal;
// both call this against a hardcoded outcome.
export function deriveTerminalStatus(
	outcome: CompletionOutcome,
): "done" | "failed" {
	return outcome === "succeeded" ? "done" : "failed";
}

// ─────────────────────────────────────────────────────────────────────────────
// Status alias expansion helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Expand a status arg (string | string[] | undefined) into a concrete array
 * of TaskStatus values. Handles aliases "open" and "active".
 *
 * - "open"   → ["todo","in_progress","review","blocked"] (everything except done)
 * - "active" → ["todo","in_progress"]
 * - array    → validated element by element; no alias mixing (conservative choice)
 * - single   → validated enum value wrapped in array
 * - undefined → undefined (no filter)
 *
 * Throws ConvexError on unknown status values.
 */

// ─────────────────────────────────────────────────────────────────────────────
// assertTaskCallerAuthorized — resource-derived ownership gate, shared by
// update/complete/start. Authorization is derived from the TARGET task
// (createdBy/assignedTo), never from the caller's own claim alone.
//
// Cross-tenant fix (S0 campaign k17b9z5yjgd8301r6dfawefpzs8b3a03): the prior
// shape wrapped the entire check in `if (callerOrchestrator !== undefined)`,
// so omitting the argument skipped verification instead of failing it — the
// omission deleted the control rather than degrading it. Omitting the caller
// now REFUSES (RBAC_DENIED), it never bypasses. A matching creator/assignee
// passes INSIDE the caller's own organisation only (tenant gate first), and
// "system" passes only for a caller whose VERIFIED scope is master — never for
// a caller that merely typed the word (see isFleetSystemCaller).
// ─────────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────
// The scope a task door authorises with: the verified OrgScope plus, when the
// caller asserted an actor, that actor's ID and org (see callerActorOf).
export type CallerScope = OrgScope & {
	callerActorId?: string;
	// The org the caller's agent ID lives in (absent for a person).
	callerActorOrg?: string;
	// The label of the VERIFIED agent row, set only when the call is proven BY ID
	// (a verifiedActor or a presented agent credential) and a name was asserted.
	// A door that decides on, or writes, the caller's NAME reads this in place of
	// the asserted string (see actingNameOf); absent on every unproven call.
	callerLabel?: string;
	// The organisation the MCP transport verified for the bearer (`verifiedOrg`,
	// believed from the service account only and resolved ACTIVE), when the door
	// was handed one. A create door reads it to stamp the row (serviceAccountWriteOrg).
	callerVerifiedOrg?: string;
};

// The name a door acts under: the verified row's label when the call is proven
// BY ID, else the asserted string unchanged (service account / master with no
// proof keeps today's behaviour). Names no one: it only chooses between two
// strings the lock has already reconciled.
// Exported for the mission-adjacent doors that call requireAuthenticatedCaller
// (recurring tasks, briefing notes): one derivation, no per-file variant.
export function actingNameOf(callerScope: CallerScope, asserted: string): string;
export function actingNameOf(
	callerScope: CallerScope,
	asserted: string | undefined,
): string | undefined;
export function actingNameOf(
	callerScope: CallerScope,
	asserted: string | undefined,
): string | undefined {
	return callerScope.callerLabel ?? asserted;
}

// requireAuthenticatedCaller — SECURITY REMEDIATION (task
// k1712yrxjr570m6ks81rnhjh5n8cryf0, ruled by Pi). Closes the open door: none
// of the nine public task mutations consulted ctx.auth before this — any
// caller holding the deployment URL could invoke create/update/blockTask/
// complete/failTask/start/checkout/deleteTask/bulkComplete by simply
// asserting a `callerOrchestrator` string, with zero identity verification.
//
// CORE-A (closes the door): every public task mutation now requires a
// verified Convex/Clerk identity. `ctx.auth.getUserIdentity() === null` is
// refused unconditionally — no exception path.
//
// STEP 3 finding (for Pi): the verified identity yields `.subject` (Clerk
// user id) and an org claim (organizationId/organizationSlug — see
// convex/lib/auth.ts withOrgScope). It does NOT yield a single orchestrator
// name (sigma/eta/...): the MCP server's non-browser path authenticates as
// ONE SHARED service-account identity for every orchestrator (see
// stored service-account resolution in withOrgScope), and a client org
// maps to a LIST of allowedOrchestrators, not a single name. An orchestrator
// name is therefore NOT individually derivable from the JWT alone today.
// Comparing `callerOrchestrator` against a single "derived actor" name would
// be vacuous, so this function instead checks MEMBERSHIP of the asserted
// name in the scope's `allowedOrchestrators` list (or a master/service-
// account bypass) — that IS what's derivable. Closing the sigma-vs-eta gap
// requires a per-orchestrator claim upstream (a Clerk JWT template / custom
// claim); flagged to Pi as a FINDING, not fabricated here.
//
// STEP 4 semantics (Pi's exact three-way rule, applied against what's
// actually derivable):
//   Agreeing:      callerOrchestrator is in scope.allowedOrchestrators (or
//                  scope.isMaster) -> pass.
//   Contradicting: callerOrchestrator is supplied and is NOT in the derived
//                  scope's allowed set -> explicit refusal naming BOTH the
//                  asserted name and the derived scope (allowedOrchestrators
//                  + orgSlug).
//   Absent:        no callerOrchestrator supplied -> the derived scope
//                  stands alone (membership check skipped; CORE-A above
//                  still required an identity to exist at all).
// ─────────────────────────────────────────────────────────────────────────────
// Exported (Day 203 slice, task class: authority attached to an
// anonymously-registered object — .claude/rules/authority-attached-to-anonymous-object.md)
// so convex/recurringTasks.ts, convex/missions.ts and convex/missionTemplates.ts
// can derive caller identity through this SAME resolver instead of hand-rolling
// a second one. "Write no second resolver — one identity layer, and a second
// is itself the defect" (brief). Behaviour is byte-unchanged for every
// existing tasks.ts call site; only the export keyword is new.
export async function requireAuthenticatedCaller(
	ctx: MutationCtx,
	callerOrchestrator: string | undefined,
	verifiedActor?: VerifiedActor,
	verifiedPerson?: { proof: VerifiedPerson | undefined; door: string },
	// The organisation the MCP transport verified for the bearer. Believed from
	// the fleet service account only (resolveVerifiedOrg refuses anyone else); it
	// is the one org an asserted label may be resolved in when the call carries no
	// agent proof of its own.
	verifiedOrg?: { proof: VerifiedOrg | undefined; door: string },
): Promise<CallerScope> {
	const identity = await ctx.auth.getUserIdentity();
	if (identity === null) {
		throw new ConvexError(
			`AUTH_REQUIRED: no verified identity on this call — an unauthenticated caller cannot mutate tasks — ${JSON.stringify({ callerOrchestrator: callerOrchestrator ?? null })}`,
		);
	}

	// withOrgScope re-derives the same identity into an OrgScope (org lookup,
	// service-account carve-out, fail-closed default). Explicitly opt OUT of
	// allowNoIdentityMaster here — CORE-A already proved an identity exists,
	// but this call site must never silently upgrade a no-identity call to
	// master; that fail-open path is reserved for pre-audited internal call
	// sites (see convex/lib/auth.ts doc comment), not this public surface.
	const transportScope = await withOrgScope(ctx, {
		allowNoIdentityMaster: false,
	});
	// The organisation the transport verified for the bearer (service account
	// only; anyone else presenting it is refused, before any proof is weighed).
	const verifiedOrgMapping =
		verifiedOrg?.proof !== undefined
			? await resolveVerifiedOrgMapping(
					ctx,
					transportScope,
					verifiedOrg.proof,
					verifiedOrg.door,
				)
			: undefined;
	const verifiedOrgSlug = verifiedOrgMapping?.clerkOrgSlug;
	// verifiedPerson (k176ch9tamzab3dnhye94kga1d8fkbhm): a PERSON reached through
	// the MCP service account. Believed from the service account only; the
	// person's scope is rebuilt from its token row (convex/lib/personPrincipal.ts)
	// and every check below then runs on the PERSON, never on the service account.
	// Absent, the scope is the transport's, byte-unchanged.
	const scope: CallerScope = await resolveVerifiedPerson(
		ctx,
		transportScope,
		verifiedPerson?.proof,
		{
			door: verifiedPerson?.door ?? "tasks",
			assertedName: callerOrchestrator,
			agentProof: verifiedActor !== undefined,
		},
	);

	// [P-T5] THE LOCK — `verifiedActor` (the MCP's own header verification, no
	// credential travels as an argument) is believed only from the service
	// account, and the asserted `callerOrchestrator` MUST equal the agent
	// identity it names (see requireAgentCredentialMatch). A callerOrchestrator
	// that resolves to a registered agent with no verifiedActor is refused
	// AGENT_CREDENTIAL_REQUIRED.
	// [Pi ruling k1746tn3jy22k0jphbx48vzmvd8d0y50] ORG BIND: `scope.orgSlug`
	// (just derived above, never re-derived) is threaded through as the
	// operation's target org — a same-named verified agent from a
	// DIFFERENT organisation is refused (ORG_MISMATCH) even though the name
	// matches.
	const provenLabel = await requireAgentCredentialMatch(
		ctx,
		callerOrchestrator,
		scope.orgSlug,
		{ scope, verifiedActor },
	);
	if (provenLabel !== undefined) scope.callerLabel = provenLabel;

	// LIMIT of this reconciliation (containment scope only — removed by T2
	// k172bccwcqajfetcrmm5wtasps8cs7tc when single-actor equality lands): it
	// refuses a callerOrchestrator that falls OUTSIDE the org's allowed list,
	// but it does NOT distinguish one orchestrator from another INSIDE that
	// list. On the MCP path the shared service account resolves
	// allowedOrchestrators ["*"] + isMaster, so every in-org name passes this
	// check. Membership ≠ single-actor identity; the equality gate is T2's job.
	// A non-master (including the operator human in a mutation, who resolves as an
	// ordinary member of the operator org) is held to its org's roster: compared
	// after normalizeOrchestratorId on both sides, and a "*" entry names nobody
	// (an org's own openness to READ, never licence to act as another name).
	if (
		callerOrchestrator !== undefined &&
		!scope.isMaster &&
		!scope.allowedOrchestrators.some(
			(entry) =>
				entry !== "*" &&
				normalizeOrchestratorId(entry) ===
					normalizeOrchestratorId(callerOrchestrator),
		)
	) {
		throw new ConvexError(
			`CALLER_IDENTITY_MISMATCH: asserted callerOrchestrator "${callerOrchestrator}" is outside the authenticated org's allowed-orchestrator list — this compares an ASSERTED name against the org's allowlist (org=${scope.orgSlug ?? "none"} allows ${JSON.stringify(scope.allowedOrchestrators)}); it does NOT verify the caller IS any particular orchestrator inside that list — ${JSON.stringify({ asserted: callerOrchestrator, derivedAllowedOrchestrators: scope.allowedOrchestrators, orgSlug: scope.orgSlug })}`,
		);
	}

	// M7: the caller as an ACTOR ID, from the proof already verified above. Every
	// task door that authorises by actor compares this against the row's
	// createdById / assignedToId; the asserted label decides nothing.
	const actor = await callerActorOf(ctx, scope, callerOrchestrator, {
		verifiedActor,
		verifiedOrgSlug,
		verifiedOrgId: verifiedOrgMapping?.clerkOrgId,
	});
	if (actor !== undefined) {
		scope.callerActorId = actor.id;
		if (actor.orgSlug !== undefined) scope.callerActorOrg = actor.orgSlug;
	}
	if (verifiedOrgSlug !== undefined) scope.callerVerifiedOrg = verifiedOrgSlug;
	return scope;
}

// computeIsReviewTask — title/tags heuristic, evaluated ONCE at CREATE time and
// frozen into the immutable `isReviewTask` field (below). A task counts as a review
// task when its title is tagged "[REVIEW]"/"[Review]" OR its tags array includes
// "review". This is NEVER read at authorization time — see isReviewTask (Eta REVISE
// #1254): title and tags are patchable through `update`, so a caller who is currently
// the assignee could stamp review-ness onto any task it holds, hand it away, and keep
// the authority it should have lost at handoff (derive-never-type: authorization must
// not be decided by a caller-supplied, post-create-mutable value).
const computeIsReviewTask = isReviewTitleOrTags; // convex/lib/codeWorkTask.ts

// isReviewTask — the authorization predicate gating the reviewer-reclaim branch
// (task k17e1ar4s7pspb0rs74ms25hmd8dhv01). Reads ONLY the immutable `isReviewTask`
// field stamped at create — `update` cannot patch it, so review-ness cannot be forged
// after the fact to retain authority through a handoff (Eta REVISE #1254). A row
// created before this field exists has `isReviewTask === undefined` and cannot be
// reclaimed — correct for an authorization field: no row silently inherits a right.
function isReviewTask(task: { isReviewTask?: boolean }): boolean {
	return task.isReviewTask === true;
}

// isFleetSystemCaller — the ONLY way the word "system" carries authority — lives in
// convex/lib/systemCaller.ts so every site that reads the word shares ONE predicate.

// assertTaskVisibleToCaller / memberActorOf / resolveHumanActor live in
// convex/lib/humanActor.ts — ONE decision shared by every door a dashboard
// human reaches (no per-door copies).

// authorizeTaskActor — the door-facing gate. `callerOrchestrator` present: the
// agent path, assertTaskCallerAuthorized unchanged. Absent: the HUMAN path
// (resolveHumanActor), returning the "user:<subject>" actor to record.
async function authorizeTaskActor(
	ctx: QueryCtx | MutationCtx,
	task: Parameters<typeof assertTaskCallerAuthorized>[0],
	callerOrchestrator: string | undefined,
	taskId: string,
	callerScope: CallerScope,
	door: string,
	opts?: { adminOnly?: boolean; reviewReassignGranted?: boolean },
): Promise<string | undefined> {
	if (callerOrchestrator === undefined) {
		return await resolveHumanActor(ctx, callerScope, { door, task, taskId, adminOnly: opts?.adminOnly });
	}
	return assertTaskCallerAuthorized(task, callerOrchestrator, taskId, callerScope, opts?.reviewReassignGranted);
}

function assertTaskCallerAuthorized(
	task: {
		orgId?: string;
		createdBy: string;
		createdById?: string;
		assignedTo?: string;
		assignedToId?: string;
		lastAssignedToId?: string;
		isReviewTask?: boolean;
	},
	callerOrchestrator: string | undefined,
	taskId: string,
	callerScope: CallerScope,
	reviewReassignGranted?: boolean,
): undefined {
	if (callerOrchestrator === undefined) {
		// Omitting the caller REFUSES here. The human member-acting path is not
		// this function: doors that admit it call authorizeTaskActor.
		throw new ConvexError(
			`RBAC_DENIED: callerOrchestrator is required — omitting it is refused, not exempted — ${JSON.stringify({ taskId })}`,
		);
	}
	// TENANT GATE FIRST — a name match is only meaningful INSIDE the caller's
	// own organisation. Two orgs whose rosters both carry "sigma" are
	// separated by the row's stamp and by nothing else.
	assertTaskVisibleToCaller(task, callerScope, taskId);
	// Reviewer-reclaim (k17e1ar4s7pspb0rs74ms25hmd8dhv01) — narrowly scoped
	// THIRD branch: the caller is neither creator nor current assignee, but
	// IS the immediately PRIOR assignee of a REVIEW task (decided from the
	// lastAssignedTo field, never from history). This closes the
	// no-blocked-limbo doctrine's reclaim gap (a reviewer that reassigned a
	// [REVIEW] task to its author could never take it back) WITHOUT widening
	// authorization on non-review tasks — a prior assignee of a plain task
	// remains refused, same as before this branch existed.
	// M7: authority is decided on ACTOR IDs. A label equal to the caller's name
	// is not authority (a renamed agent, or the same name in another org, carries
	// the label of a different agent); a row with no ID names nobody.
	const callerId = callerScope.callerActorId;
	const actingName = actingNameOf(callerScope, callerOrchestrator);
	const isActor = (rowActorId: string | undefined): boolean =>
		callerId !== undefined && rowActorId !== undefined && rowActorId === callerId;
	const isReviewerReclaim =
		isReviewTask(task) && isActor(task.lastAssignedToId);
	const isAuthorized =
		isCreatorOrAssignee(task, callerScope) ||
		isFleetSystemCaller(callerScope, actingName) ||
		isReviewerReclaim ||
		reviewReassignGranted === true;
	if (!isAuthorized) {
		throw new ConvexError(
			`RBAC_DENIED: ${actingName} is not creator or assignee of task ${taskId} — ${JSON.stringify({ caller: actingName, taskId })}`,
		);
	}
	return undefined;
}

// The right to edit a dependent's dependsOn (dependentsAction="unlink"), decided
// by the SAME gate every task door uses (assertTaskCallerAuthorized: creator or
// assignee BY ID inside the caller's tenant, or the verified fleet system), and
// never by an inline field compare. The reviewer-reclaim branch is switched off
// (the dependent is not being reclaimed), so the gate admits nothing it did not
// admit before. A refusal of the gate reads as "no right".
function mayEditDependentAsActor(
	dep: Doc<"tasks">,
	callerOrchestrator: string | undefined,
	callerScope: CallerScope,
): boolean {
	if (callerOrchestrator === undefined) return false;
	try {
		assertTaskCallerAuthorized(
			{ ...dep, lastAssignedToId: undefined },
			callerOrchestrator,
			dep._id,
			callerScope,
		);
		return true;
	} catch {
		return false;
	}
}

// The caller is the task's creator or its assignee, both BY ID: a row whose creator
// or assignee carries no ID admits nobody by name. assertTaskCallerAuthorized adds
// the reviewer-reclaim branch to it; an agent's own right to CANCEL is this rule
// (tasks:update and, for a dependent, tasks:failTask): a prior assignee may reclaim
// a review task, never cancel it. tasks:update also admits the two listed grants
// (automation cancellers, task coordinators).
function isCreatorOrAssignee(
	task: { createdById?: string; assignedToId?: string },
	callerScope: CallerScope,
): boolean {
	const callerId = callerScope.callerActorId;
	return (
		callerId !== undefined &&
		(task.createdById === callerId || task.assignedToId === callerId)
	);
}

function expandTaskStatuses(
	status: string | string[] | undefined,
): TaskStatus[] | undefined {
	if (status === undefined) return undefined;
	if (status === "all") return undefined;

	if (Array.isArray(status)) {
		const result: TaskStatus[] = [];
		for (const s of status) {
			if (s === "open" || s === "active" || s === "all") {
				throw new ConvexError(
					`invalid status: alias "${s}" is not allowed inside an array — use a direct string instead`,
				);
			}
			if (!TASK_STATUSES.includes(s as TaskStatus)) {
				throw new ConvexError(`invalid status: "${s}"`);
			}
			result.push(s as TaskStatus);
		}
		return result;
	}

	// Single string
	if (status === "open") return ["todo", "in_progress", "review", "blocked"];
	if (status === "active") return ["todo", "in_progress"];
	if (!TASK_STATUSES.includes(status as TaskStatus)) {
		throw new ConvexError(`invalid status: "${status}"`);
	}
	return [status as TaskStatus];
}

// ─────────────────────────────────────────────────────────────────────────────
// Lite projection helpers
// ─────────────────────────────────────────────────────────────────────────────

const taskFullValidator = v.object({
	_id: v.id("tasks"),
	_creationTime: v.number(),
	title: v.string(),
	description: v.optional(v.string()),
	project: v.optional(v.string()),
	tags: v.optional(v.array(v.string())),
	assignedTo: assigneeValidator,
	priority: priorityValidator,
	status: statusValidator,
	completionNote: v.optional(v.string()),
	assignedToInstance: v.optional(v.string()),
	claimedByInstance: v.optional(v.string()),
	dependsOn: v.optional(v.array(v.id("tasks"))),
	missionId: v.optional(v.id("missions")),
	estimatedMinutes: v.optional(v.number()),
	actualMinutes: v.optional(v.number()),
	startedAt: v.optional(v.number()),
	completedAt: v.optional(v.number()),
	dueDate: v.optional(v.number()),
	createdBy: creatorValidator,
	createdAt: v.number(),
	updatedAt: v.number(),
	// PR #360 — Beta multi-tenant scope field. Optional so pre-PR #360 docs pass.
	orgId: v.optional(v.string()),
	clerkOrgId: v.optional(v.string()),
	// Day 130 follow-up #2 — inforgeable automation signal (see schema.ts).
	origin: v.optional(taskOriginValidator),
	// Day 157 — terminal cancelled status (see schema.ts).
	cancelledBy: v.optional(creatorValidator),
	cancelReason: v.optional(v.string()),
	// A parked task that was explicitly unparked (tasks:unpark) — see convex/schema.ts.
	unparkedAt: v.optional(v.number()),
	unparkedBy: v.optional(v.string()),
	unparkedById: v.optional(v.string()),
	// Day 159 — block_task commitment fields (see schema.ts:293,298).
	blockedOnTaskId: v.optional(v.id("tasks")),
	blockedOnNobodyReason: v.optional(v.string()),
	// T1 — see convex/schema.ts:blockedCause for the full rationale.
	blockedCause: v.optional(
		v.union(
			v.literal("peer_task"),
			v.literal("human"),
			v.literal("authorisation"),
			v.literal("other"),
		),
	),
	// T1 — see convex/schema.ts:completionOutcome for the full rationale.
	completionOutcome: v.optional(
		v.union(v.literal("succeeded"), v.literal("failed")),
	),
	// Task k1798y530ytkgsd7259nj2heb58cszv4 — see convex/schema.ts:
	// reviewArtifactRef for the full rationale. Written only by
	// attachReviewArtifact, never by `update`.
	reviewArtifactRef: v.optional(v.string()),
	reviewArtifactAttachedBy: v.optional(creatorValidator),
	lastAssignedTo: v.optional(v.string()),
	lastAssignedToId: v.optional(v.string()),
	cancelledById: v.optional(v.string()),
	reviewArtifactAttachedById: v.optional(v.string()),
	createdById: v.optional(v.string()),
	assignedToId: v.optional(v.string()),
	// Position in the assignee's work queue (see convex/schema.ts queueRank).
	queueRank: v.optional(v.number()),
	// Why a queue coordinator started this task out of queue order (tasks:start).
	outOfOrderReason: v.optional(v.string()),
	// The repository this task is about, and why it was assigned against its route (schema.ts).
	repo: v.optional(v.string()),
	routeOverrideReason: v.optional(v.string()),
	lastActedBy: v.optional(v.string()), // human actor "user:<subject>" (memberActorOf)
	isReviewTask: v.optional(v.boolean()), // create-time review-ness, immutable (Eta REVISE #1254)
	// R-18 import idempotency key; only OKF-imported rows carry it.
	contentHash: v.optional(v.string()),
	workSegments: v.optional(
		v.array(
			v.object({
				start: v.number(),
				end: v.optional(v.number()),
				correction: v.optional(
					v.object({
						originalStart: v.number(),
						originalEnd: v.optional(v.number()),
						reason: v.string(),
						by: v.string(),
						at: v.number(),
					}),
				),
			}),
		),
	),
	pausedAt: v.optional(v.number()),
	durationSource: v.optional(v.union(v.literal("segments"), v.literal("legacy"))),
	// Issue #1293 -- see convex/schema.ts for the full rationale.
	reviewPrRepoFullName: v.optional(v.string()),
	reviewPrNumber: v.optional(v.number()),
	// Delivery state (see convex/schema.ts deliverable / deliverableState).
	deliverable: v.optional(deliverableValidator),
	deliverableState: v.optional(deliverableStateValidator),
	// DERIVED in the reader from the two stored fields above and `status`.
	deliverableDivergence: v.optional(deliverableDivergenceValidator),
});

type TaskLite = {
	_id: string;
	_creationTime: number;
	title: string;
	status: TaskStatus;
	priority: "urgent" | "high" | "medium" | "low";
	assignedTo: string;
	missionId?: string;
	deliverableDivergence?: "delivered-but-open";
	queueRank?: number;
};

function projectTaskLite(doc: Record<string, unknown>): TaskLite {
	return {
		_id: doc._id as string,
		_creationTime: doc._creationTime as number,
		title: doc.title as string,
		status: doc.status as TaskStatus,
		priority: doc.priority as "urgent" | "high" | "medium" | "low",
		assignedTo: doc.assignedTo as string,
		...(doc.missionId !== undefined
			? { missionId: doc.missionId as string }
			: {}),
		// Only a ranked task carries it: an unranked lite row stays byte-identical.
		...(doc.queueRank !== undefined ? { queueRank: doc.queueRank as number } : {}),
		// Derived beside the typed status; present only when it is set.
		...(deliverableDivergenceOf(doc as { status: string; deliverableState?: { state: string } }) !==
		undefined
			? { deliverableDivergence: "delivered-but-open" as const }
			: {}),
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// create — insert a new task
// ─────────────────────────────────────────────────────────────────────────────

const createTaskArgsValidator = {
	title: v.string(),
	description: v.optional(v.string()),
	project: v.optional(v.string()),
	tags: v.optional(v.array(v.string())),
	assignedTo: assigneeValidator,
	assignedToInstance: v.optional(v.string()),
	priority: priorityValidator,
	status: statusValidator,
	dependsOn: v.optional(v.array(v.id("tasks"))),
	missionId: v.optional(v.id("missions")),
	estimatedMinutes: v.optional(v.number()),
	dueDate: v.optional(v.number()),
	createdBy: creatorValidator,
};

// [P-T5] THE LOCK — public `create` only (never `createForWebhook`, which is
// HMAC-gated and has no orchestrator identity to lock at all). See
// requireAgentCredentialMatch: a `verifiedActor` requires `createdBy` to equal
// the verified agent identity. No credential travels as an argument.
const createTaskArgsValidatorWithCredential = {
	...createTaskArgsValidator,
	// The assignee by NAME or by AGENT ID (list_peers `agentId`), at least one.
	// When the ID is given it alone decides (a name beside it is ignored). The ID is
	// resolved by ID in the org the row will live in (lib/agentIdArgs.ts); a name
	// alone still works and is counted (lib/nameOnlyCalls.ts).
	assignedTo: v.optional(assigneeValidator),
	assignedToAgentId: v.optional(v.string()),
	// Optional on the PUBLIC door only: omitted = a dashboard human creating in
	// its own name (recorded "user:<subject>"). The webhook door keeps it required.
	createdBy: v.optional(creatorValidator),
	verifiedActor: v.optional(verifiedActorValidator),
	// A person reached through the MCP service account (convex/lib/personPrincipal.ts).
	verifiedPerson: v.optional(verifiedPersonValidator),
	// The organisation the MCP transport VERIFIED for a bearer that reaches Convex
	// as the fleet service account (task k176y0q5jcz3m8m673bf61kva98h49js). Without
	// it a seat or org-level token's task was stored with no org and its own reads
	// filtered it out. Believed from the service account only (lib/verifiedOrg.ts).
	verifiedOrg: v.optional(verifiedOrgValidator),
	// The artifact this task claims to deliver. Setting it schedules the machine
	// reading of that artifact (convex/taskDeliverable.ts). Public door only: the
	// webhook mirror does not accept it.
	deliverable: v.optional(deliverableValidator),
	// The repository ("owner/name") this task is about. STORED on the task. For an
	// organisation that adopted explicit routing the assignment must follow the route
	// that org declared for it, and code work with no repo is refused (lib/taskRouting.ts).
	repo: v.optional(v.string()),
	// Why this task is assigned against the repo's route (10+ chars). Excuses the
	// assignee comparison only, and is RECORDED on the task.
	routeOverrideReason: v.optional(v.string()),
};

interface CreateTaskArgs {
	repo?: string;
	routeOverrideReason?: string;
	title: string;
	description?: string;
	project?: string;
	tags?: string[];
	assignedTo: string;
	assignedToInstance?: string;
	priority: "urgent" | "high" | "medium" | "low";
	status: TaskStatus;
	dependsOn?: Array<import("./_generated/dataModel").Id<"tasks">>;
	missionId?: import("./_generated/dataModel").Id<"missions">;
	estimatedMinutes?: number;
	dueDate?: number;
	createdBy: string;
	lastActedBy?: string;
	deliverable?: { pkg: string; export: string };
	// The by_review_pr key, stamped by `create` for a review task whose PR its title names.
	reviewPrRepoFullName?: string;
	reviewPrNumber?: number;
}

// Shared insert body for `create` (public, identity-gated) and
// `createForWebhook` (internal, HMAC-gated — see below). Splitting the
// caller keeps the public surface requiring a verified identity without
// breaking the GitHub webhook's structurally unreachable-by-clients path.
async function insertTask(
	ctx: MutationCtx,
	args: CreateTaskArgs,
	// THE TENANT STAMP. Required — not optional, and deliberately NOT defaulted:
	// a task row's tenancy must be a decision every caller makes explicitly at
	// the call site, because an omitted stamp is exactly the defect this closes.
	// `undefined` means "fleet/master-owned" and is reachable ONLY from a
	// verified master scope or an internal automation path that has no client
	// org by construction — see each call site's own justification. It is never
	// the result of forgetting.
	orgId: string | undefined,
	// Server-only automation stamp: only internal callers pass it, never a
	// public argument (createTaskArgsValidator has no `origin`).
	origin?: "automation-webhook",
	// The actors BY ID when the caller already holds them from a VERIFIED proof
	// (`create`). Absent (the internal webhook / derivation paths, which have no
	// caller) the ids are resolved from the labels within the row's own org.
	actorIds?: { createdById?: string; assignedToId: string },
	// The operator organisation's permanent ID for a FLEET-MASTER row (`orgId`
	// undefined, written by the master scope): the slug-less stamp the erase rule
	// reads. Only `create` passes it; the webhook and derivation paths have no master.
	fleetClerkOrgId?: string,
	// True only for the fleet master acting for no organisation (`create`): it
	// may link any organisation's mission.
	actsAsMaster?: boolean,
): Promise<import("./_generated/dataModel").Id<"tasks">> {
	// Day 130 follow-up #2 (Eta REVISE, PR #1089) — the closure-gate
	// exemption is NOT driven by `createdBy` (see taskClosureGate.ts):
	// it reads `origin`, which this public mutation never accepts as an
	// arg and never writes — only the internal webhook path
	// (createOrUpdateReviewTask) can write it. `createdBy: "system"` is
	// intentionally still accepted here because it is used elsewhere in
	// this codebase as a plain non-billing convention (RBAC-bypass
	// semantics on update/complete/bulkComplete/start/deleteTask, and as
	// a generic creator string in stats/bridge-automation flows) — see
	// convex/__tests__/tasksMutationConvexErrors.test.ts and
	// convex/stats.test.ts. An earlier attempt to reject it outright
	// here regressed 44 pre-existing tests; that reservation attempt
	// was scoped back out. The billing-bypass vulnerability itself is
	// fully closed by the `origin`-based gate, independent of this
	// value.
	// The org columns together: a slug is written with its permanent ID or the
	// create is refused; a fleet row carries the operator's ID alone, when known.
	const orgStamp = requireOrgStamp(ORG_ID_COLUMNS, orgId, (await clerkOrgIdForSlug(ctx, orgId)) ?? fleetClerkOrgId, "tasks:create");
	const now = Date.now();
	if (args.deliverable !== undefined) {
		const problem = deliverableProblem(args.deliverable);
		if (problem !== null) {
			throw new ConvexError(
				`INVALID_DELIVERABLE: ${problem} — ${JSON.stringify({ door: "tasks:create" })}`,
			);
		}
	}
	// dependsOn names tasks of the NEW row's own tenant, or none: judged on the
	// stamp the row is about to carry, before anything is written.
	if (args.dependsOn !== undefined && args.dependsOn.length > 0) {
		const owner: OrgRef = { id: orgStamp.clerkOrgId, label: orgId };
		const operatorRef = await fleetOperatorRef(ctx.db);
		for (const depId of new Set(args.dependsOn)) {
			await requireDependencyInTenant(
				ctx,
				depId,
				owner,
				operatorRef,
				{ door: "tasks:create" },
				"the new task's",
			);
		}
	}
	// A mission of the NEW row's own organisation, or none.
	if (args.missionId !== undefined && actsAsMaster !== true) {
		await requireMissionInTenant(ctx, {
			missionId: args.missionId,
			rowTenant: { id: orgStamp.clerkOrgId, label: orgId },
			operatorRef: await fleetOperatorRef(ctx.db),
			door: origin === undefined ? "tasks:create" : "tasks:createForWebhook",
		});
	}
	const insertedId = await ctx.db.insert("tasks", {
		...args,
		// Stamp review-ness ONCE at create from the title/tags, into an immutable field
		// `update` cannot patch (Eta REVISE #1254) — the reviewer-reclaim authorization
		// reads this, never the mutable title/tags.
		isReviewTask: computeIsReviewTask(args.title, args.tags),
		// Stamp the TENANT once at create, from the caller's verified scope.
		// `isRowVisibleToScope` leg 3 reads this and nothing else; a row that
		// reaches the database unstamped is readable by no org caller at all.
		// (`orgStamp` below: both columns or neither slug.)
		// R-53: the actors BY ID, resolved within the row's own org (the operator
		// org for a fleet row) from the already-verified createdBy / assignedTo.
		...(actorIds !== undefined
			? {
					assignedToId: actorIds.assignedToId,
					...(actorIds.createdById !== undefined
						? { createdById: actorIds.createdById }
						: {}),
				}
			: await taskActorIdFields(ctx, orgId, {
					createdBy: args.createdBy,
					assignedTo: args.assignedTo,
				})),
		...orgStamp,
		...(origin !== undefined ? { origin } : {}),
		createdAt: now,
		updatedAt: now,
	});
	// dependency edges: the dependsOn the row was inserted with
	await insertEdgesFor(ctx, insertedId, args.dependsOn);
	if (args.deliverable !== undefined) {
		await ctx.scheduler.runAfter(0, internal.taskDeliverable.resolveTaskDeliverable, {
			taskId: insertedId,
			pkg: args.deliverable.pkg,
			export: args.deliverable.export,
		});
	}
	return insertedId;
}

/**
 * Derives the `orgId` to stamp on a row from an already-resolved, verified
 * scope — the ONLY permitted source. There is no argument to distrust here:
 * `tasks.create` accepts no `orgId` and never will, so an org caller can
 * create only inside its own tenant, by construction.
 *
 * REFUSES rather than softening. A caller that is neither master nor resolved
 * to an organisation has no tenant to stamp, and a row with no tenant is a row
 * no org can ever read — so writing it would manufacture an orphan instead of
 * reporting the problem. Who counts as resolved is `requireResolvedCaller`'s
 * decision (the one refusal helper of this backend): an anonymous scope and a
 * signed-in scope with no organisation are raised RBAC_DENIED. What is left is
 * a fleet master (no org by construction: its `orgSlug` is null, the row is
 * fleet-owned) or an organisation member (its `orgSlug` is the stamp).
 * `withOrgScope` already throws for a signed-in caller with no org, which makes
 * this defence-in-depth rather than the primary gate; it is here so that a
 * future change to that upstream behaviour surfaces as a refusal at the write,
 * not as silent data loss.
 */
function orgIdForWrite(scope: OrgScope, door: string): string | undefined {
	// isolation-contract: the only caller is tasks:create, a MUTATION, never a subscribed read: the pre-organisation refusal (alsoRefusePreOrg) reaches a submit handler, not a render. Enumerated with `grep -rn "api\.tasks\.create\b" app components hooks lib contexts providers` in vantage-peers-dashboard bd52245 -> 1 hit, components/tasks/task-create-dialog.tsx:39 `useMutation(api.tasks.create)` (imperative); MCP: client.mutation("tasks:create").
	requireResolvedCaller(scope, door, { alsoRefusePreOrg: true });
	return scope.orgSlug ?? undefined;
}

// The assignee BY ID when it is an agent of ANOTHER organisation that the PROVEN
// calling agent may reach under an explicit agent link (task
// k17965eh23twqzsbjc8mjgfcmx8gpxmh), else undefined and the ordinary same-org
// resolution (and its refusals) apply unchanged. Only a call carrying an agent
// PROOF (a verifiedActor or a presented credential, whose id is
// `callerActorId`) can use a link; the decision is the package's
// (convex/lib/agentLinks.ts).
async function linkedAssigneeOf(
	ctx: MutationCtx,
	input: {
		callerActorId: string | undefined;
		proven: boolean;
		assignedToAgentId: string | undefined;
		door: string;
	},
): Promise<Doc<"agents"> | undefined> {
	if (
		!input.proven ||
		input.callerActorId === undefined ||
		input.assignedToAgentId === undefined
	) {
		return undefined;
	}
	const id = ctx.db.normalizeId("agents", input.assignedToAgentId);
	if (id === null) return undefined;
	const row = await ctx.db.get(id);
	// A same-organisation assignee is never reached through a link: the package
	// refuses a link whose two agents share an organisation ID.
	if (row === null) return undefined;
	return (await agentLinkAdmits(ctx, input.callerActorId, row, input.door))
		? row
		: undefined;
}

export const create = mutation({
	args: createTaskArgsValidatorWithCredential,
	returns: v.id("tasks"),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("tasks:create", …) at mcp-server/src/tools.ts:4117, and from vantage-peers-dashboard components/tasks/task-create-dialog.tsx:39 via useMutation(api.tasks.create) (measured: `git grep -nE "api\.tasks\.create\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		const {
			verifiedActor,
			verifiedPerson,
			verifiedOrg,
			assignedTo: assignedToName,
			assignedToAgentId,
			repo,
			routeOverrideReason,
			...taskArgs
		} = args;
		// SECURITY REMEDIATION (task k1712yrxjr570m6ks81rnhjh5n8cryf0) — this
		// is the PUBLIC client-facing path; it now requires a verified
		// identity. See requireAuthenticatedCaller for the full rationale.
		const callerScope = await requireAuthenticatedCaller(
			ctx,
			args.createdBy,
			verifiedActor,
			{ proof: verifiedPerson, door: "tasks:create" },
			{ proof: verifiedOrg, door: "tasks:create" },
		);
		let scope: CallerScope = callerScope;
		// createdBy is already bound to the roster inside requireAuthenticatedCaller
		// (CALLER_IDENTITY_MISMATCH). assignedTo is NOT an asserted caller name but
		// the target of an assignment: it must also be on the caller's own roster,
		// so a member cannot assign work into another organisation. Master unchanged.
		// A NAME is checked here, before the tenant is derived (the order callers
		// have always seen); an ID needs the tenant first and is checked by the
		// same roster rule once it has become the row's label.
		if (assignedToAgentId === undefined && assignedToName !== undefined) {
			requireOrchestratorOnRoster(scope, assignedToName, "tasks:create", "assignee");
		}
		// The tenant is derived from the SCOPE just resolved above, never from
		// anything the client sent.
		// A write the fleet service account makes FOR a verified org (the bearer's
		// `verifiedOrg`, or the client org of the agent it proved) is stamped with
		// that org, or refused; never stored unstamped (k176y0q5jcz3m8m673bf61kva98h49js).
		// Each proof's org label is resolved to its stored mapping row here; the
		// decision compares rows (serviceAccountWriteOrg). Only the service account
		// can carry either proof into a stamp, so no other caller pays the reads.
		const asServiceAccount = isServiceAccountScope(scope);
		const verifiedLabel = asServiceAccount ? scope.callerVerifiedOrg : undefined;
		const actorLabel =
			asServiceAccount && verifiedActor !== undefined
				? scope.callerActorOrg
				: undefined;
		const forOrg = await serviceAccountWriteOrg(ctx, scope, {
			verified:
				verifiedLabel === undefined
					? undefined
					: {
							label: verifiedLabel,
							mapping: await lookupOrgMapping(ctx, verifiedLabel),
						},
			provenActor:
				actorLabel === undefined
					? undefined
					: { label: actorLabel, mapping: await lookupOrgMapping(ctx, actorLabel) },
			door: "tasks:create",
		});
		// A stamped create runs as an ordinary member of the stamped org, exactly
		// like missions:create: its creator and assignee are judged on THAT org's
		// roster, not waved through by the service account's master scope. The
		// proofs already carried (actor ID, label, verified org) travel with it.
		if (forOrg !== undefined) {
			const memberScope: CallerScope = await withOrgScope(ctx, {
				refuseWithoutThrow: true,
				actForOrgMapping: forOrg.mapping,
			});
			if (callerScope.callerActorId !== undefined)
				memberScope.callerActorId = callerScope.callerActorId;
			if (callerScope.callerActorOrg !== undefined)
				memberScope.callerActorOrg = callerScope.callerActorOrg;
			if (callerScope.callerLabel !== undefined)
				memberScope.callerLabel = callerScope.callerLabel;
			if (callerScope.callerVerifiedOrg !== undefined)
				memberScope.callerVerifiedOrg = callerScope.callerVerifiedOrg;
			scope = memberScope;
			// The same roster rule requireAuthenticatedCaller applies to createdBy,
			// now on the stamped org (an actForOrgMapping scope is never master).
			if (
				args.createdBy !== undefined &&
				!isOrchestratorOnOrgRoster(scope, args.createdBy)
			) {
				throw new ConvexError(
					`CALLER_IDENTITY_MISMATCH: asserted callerOrchestrator "${args.createdBy}" is outside the stamped organisation's allowed-orchestrator list — ${JSON.stringify({ asserted: args.createdBy, orgSlug: scope.orgSlug, door: "tasks:create" })}`,
				);
			}
			if (assignedToAgentId === undefined && assignedToName !== undefined) {
				requireOrchestratorOnRoster(scope, assignedToName, "tasks:create", "assignee");
			}
		}
		const rowOrgId = forOrg?.orgSlug ?? orgIdForWrite(scope, "tasks:create");
		// The fleet's own work orders are written in English (task
		// k176hj04wwnpv5shn5x61dw93s8cepdh). Judged on the FINAL scope, after a stamped
		// create has become an ordinary member of its org: a client organisation writes
		// in its own language and is never refused here. Judged after the caller is
		// verified, so a refused caller learns nothing of the rule.
		if (scope.isMaster) {
			requireEnglishWorkOrder(
				{ title: taskArgs.title, description: taskArgs.description },
				"tasks:create",
				await fleetRosterNameWords(ctx.db),
			);
		}
		// M7: the assignee BY ID, in the org the row will live in. A label with no
		// active agent there (unknown, or registered only in another org) is
		// refused before anything is written.
		// A fleet-scoped row written for a verified agent (a seat reaching Convex as
		// the service account) resolves its assignee in the AGENT's org.
		let assignedTo: string;
		let assignedToId: string;
		// A task assigned across organisations under an agent link is stamped in
		// the ASSIGNEE's organisation (below), so its members, and only they, read
		// it. Absent a link the assignee is resolved in the row's own org, as ever.
		const linkedAssignee = await linkedAssigneeOf(ctx, {
			callerActorId: scope.callerActorId,
			proven: verifiedActor !== undefined,
			assignedToAgentId,
			door: "tasks:create",
		});
		if (linkedAssignee !== undefined) {
			assignedTo = linkedAssignee.name;
			assignedToId = linkedAssignee._id;
		} else if (assignedToAgentId !== undefined) {
			const assignee = await resolveAgentIdArg(ctx, {
				orgSlug: await actorOrgFor(ctx.db, rowOrgId ?? scope.callerActorOrg),
				agentId: assignedToAgentId,
				field: "assignedToAgentId",
				door: "tasks:create",
			});
			assignedTo = assignee.name;
			assignedToId = assignee._id;
			requireOrchestratorOnRoster(scope, assignedTo, "tasks:create", "assignee");
		} else if (assignedToName !== undefined) {
			assignedTo = assignedToName;
			assignedToId = await requireAssigneeId(
				ctx,
				rowOrgId ?? scope.callerActorOrg,
				assignedTo,
				"tasks:create",
			);
			await recordNameOnlyCall(ctx, "tasks:create:assignedTo");
		} else {
			throw new ConvexError(
				`INVALID_ASSIGNEE: tasks:create needs the assignee, as \`assignedTo\` (a name) or \`assignedToAgentId\` (an agent ID from list_peers \`agentId\`) — ${JSON.stringify({ door: "tasks:create" })}`,
			);
		}
		// An org that adopted explicit routing assigns a task the way it declared the
		// repository's route; any other org is not read here. Judged after the caller
		// and the assignee are verified, so a refused caller learns nothing of a route.
		if (repo !== undefined && ownerOfRepo(repo) === null) {
			throw new ConvexError(
				`INVALID_REPO: repo must be "owner/name" — ${JSON.stringify({ repo, door: "tasks:create" })}`,
			);
		}
		const isReview = computeIsReviewTask(taskArgs.title, taskArgs.tags);
		// The route is judged on the STORED task (its assignedToId), after the insert, inside
		// the same transaction: a refusal rolls the insert back.
		const routedRepo = isReview ? repoOfReviewTask(taskArgs.title, repo) : repo;
		const override = validRouteOverride(routeOverrideReason, "tasks:create");
		const routeFields = {
			...(routedRepo !== undefined ? { repo: routedRepo } : {}),
			...(override !== undefined ? { routeOverrideReason: override } : {}),
		};
		const judgeRoute = async (taskId: Id<"tasks">): Promise<Id<"tasks">> => {
			await requireTaskRoutedAsDeclared(ctx, {
				door: "tasks:create",
				repo: routedRepo,
				taskId,
				isReview,
				tenant: rowOrgId,
				clerkOrgId: scope.orgClerkId,
				codeWork: isCodeWorkTask(taskArgs),
				overridden: override !== undefined,
			});
			return taskId;
		};
		// ONE open review task per PR, decided by the by_review_pr key in this same
		// mutation (serializable: the check and the insert cannot interleave with another
		// create or the webhook). Only rows of the tenant the new row will live in are
		// judged, so a refusal never names another organisation's task.
		const reviewPrNumber = isReview ? prNumberOfReviewTask(taskArgs.title) : undefined;
		const reviewKey =
			routedRepo !== undefined && reviewPrNumber !== undefined
				? { reviewPrRepoFullName: routedRepo, reviewPrNumber }
				: {};
		if (routedRepo !== undefined && reviewPrNumber !== undefined) {
			const tenant = linkedAssignee?.orgSlug ?? rowOrgId;
			// The ID the new row will be stamped with. A named organisation with no
			// ID has no row to find: the insert below refuses it.
			const tenantId =
				tenant === undefined
					? await fleetWriteClerkOrgId(ctx.db, scope.isMaster)
					: await clerkOrgIdForSlug(ctx, tenant);
			const open =
				tenant !== undefined && tenantId === undefined
					? []
					: await findOpenReviewTasksInOrg(ctx, tenantId, routedRepo, reviewPrNumber);
			if (open.length > 0) {
				throw new ConvexError(
					`REVIEW_TASK_EXISTS: ${routedRepo} PR #${reviewPrNumber} already has an open review task ${open[0]._id}; reuse it (update or comment on it) instead of creating another — ${JSON.stringify({ code: "REVIEW_TASK_EXISTS", taskId: open[0]._id, repo: routedRepo, prNumber: reviewPrNumber, door: "tasks:create" })}`,
				);
			}
		}
		// A fleet-master row (no organisation slug) carries the operator organisation's
		// permanent ID, so the erase rule can place it.
		const fleetClerkOrgId =
			(linkedAssignee?.orgSlug ?? rowOrgId) === undefined
				? await fleetWriteClerkOrgId(ctx.db, scope.isMaster)
				: undefined;
		if (taskArgs.createdBy === undefined) {
			// HUMAN path: createdBy is the actor "user:<subject>" (schema keeps it a
			// string; the prefix means it can never equal a roster slug, so it grants
			// no creator authority to any agent) and lastActedBy records the same.
			const actor = await resolveHumanActor(ctx, scope, { door: "tasks:create" });
			// Last check before the write: a caller refused for who they are
			// learns nothing about the project rule.
			taskArgs.project = requireProject(taskArgs.project, "tasks:create");
			await requireNoBacklogMarkerAsTodo(ctx, { ...taskArgs, door: "tasks:create" });
			return await judgeRoute(
				await insertTask(
					ctx,
					{ ...taskArgs, ...routeFields, ...reviewKey, assignedTo, createdBy: actor, lastActedBy: actor },
					linkedAssignee?.orgSlug ?? rowOrgId,
					undefined,
					{ createdById: actor, assignedToId },
					fleetClerkOrgId,
					scope.isMaster && verifiedOrg === undefined,
				),
			);
		}
		// M7: createdById is the VERIFIED caller's ID (scope.callerActorId, from the
		// credential / verifiedActor / own-org lookup), never a value the client
		// typed. A creator label that names no agent of the caller's org (the fleet
		// "system", an automation label) records no ID: nothing is guessed, and a
		// row with no creator ID gives no actor creator authority.
		const createdById = scope.callerActorId;
		// Last check before the write (see the human path above).
		taskArgs.project = requireProject(taskArgs.project, "tasks:create");
		await requireNoBacklogMarkerAsTodo(ctx, { ...taskArgs, door: "tasks:create" });
		return await judgeRoute(
			await insertTask(
				ctx,
				{
					...taskArgs,
					...routeFields,
					...reviewKey,
					assignedTo,
					createdBy: scope.callerLabel ?? taskArgs.createdBy,
				},
				linkedAssignee?.orgSlug ?? rowOrgId,
				undefined,
				{ ...(createdById !== undefined ? { createdById } : {}), assignedToId },
				fleetClerkOrgId,
				scope.isMaster && verifiedOrg === undefined,
			),
		);
	},
});

// Internal-only mirror of `create`, used exclusively by convex/http.ts's
// GitHub webhook handler (HMAC-signature-verified, not Clerk-identity
// gated — same split as `create`/`createForWebhook` above). `internal.*`
// functions are never exposed to `api.*` clients — no MCP tool, dashboard
// route, or direct Convex client call can reach this.
export const createForWebhook = internalMutation({
	// `mappingRepo`: the repo whose mapping row names the organisation the task
	// belongs to. The stamp is derived here from that row, never passed.
	args: { ...createTaskArgsValidator, mappingRepo: v.optional(v.string()) },
	returns: v.id("tasks"),
	handler: async (ctx, rawArgs) => {
		const { mappingRepo, ...args } = rawArgs;
		// TENANT: this path is the HMAC-verified GitHub webhook; there is no Clerk
		// principal. The organisation is the repo mapping row's (a client's task is
		// that client's only); with no repo named it is the fleet's (no slug, the
		// operator organisation's permanent ID). The error monitor writes its tasks
		// through this branch (errorMonitorTask.ts).
		// ORIGIN: "automation-webhook", server-stamped — the unforgeable signal
		// that lets a configured canceller close the incident-chain tasks no
		// station may cancel as their creator (taskClosureConfig
		// "automationTaskCancellers"). Deliberately NOT "automation": that
		// literal exempts a row from the billing closure gate.
		const task = {
			...args,
			project: requireProject(args.project, "tasks:createForWebhook"),
		};
		if (mappingRepo === undefined) {
			return await insertTask(
				ctx,
				task,
				undefined,
				"automation-webhook",
				undefined,
				await operatorClerkOrgId(ctx.db),
			);
		}
		const row = await mappingRowOfRepo(ctx, mappingRepo);
		const org = row === null ? null : await mappingOrg(ctx, row);
		if (row === null || org === null || !(await mappingIsProven(ctx, row))) {
			throw new ConvexError(
				`MAPPING_UNPROVEN: repo "${mappingRepo}" has no routable mapping — ${JSON.stringify({ repo: mappingRepo })}`,
			);
		}
		const assignedToId = await storedRouteAgentId(ctx, row.orchestratorAgentId, org);
		return await insertTask(
			ctx,
			task,
			org.orgSlug,
			"automation-webhook",
			assignedToId === undefined ? undefined : { assignedToId },
			org.orgSlug === undefined ? org.clerkOrgId : undefined,
		);
	},
});

/**
 * Does an open task of the repo's organisation already cover this issue: it names
 * the issue's URL, or "#N" together with the repo's exact full name ("owner/name")?
 * A project holds several repositories, so it names none of them.
 */
async function issueAlreadyCovered(
	ctx: QueryCtx,
	repo: string,
	issue: { number: number; url: string },
): Promise<boolean> {
	const org = await mappingOrg(ctx, await mappingRowOfRepo(ctx, repo));
	if (org === null) return false;
	const url = new RegExp(`${issue.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\d)`);
	const ref = new RegExp(`#${issue.number}\\b`);
	const named = new RegExp(
		`(?<![\\w.-])${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`,
	);
	for (const status of REVIEW_OPEN_STATUSES) {
		// The organisation's rows by its permanent ID. The operator's own work
		// also includes the rows that name no organisation.
		const open = await ctx.db
			.query("tasks")
			.withIndex("by_orgId_status_clerk_id", (q) =>
				q.eq("clerkOrgId", org.clerkOrgId).eq("status", status),
			)
			.order("desc")
			.take(200);
		if (org.isOperator && org.clerkOrgId !== undefined) {
			open.push(
				...(await ctx.db
					.query("tasks")
					.withIndex("by_orgId_status_clerk_id", (q) =>
						q.eq("clerkOrgId", undefined).eq("status", status),
					)
					.order("desc")
					.take(200)),
			);
		}
		const covered = open.some((t) => {
			if (!isTaskOfOrg(t, org)) return false;
			const text = `${t.title}\n${t.description ?? ""}`;
			return url.test(text) || (ref.test(text) && named.test(text));
		});
		if (covered) return true;
	}
	return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// get — fetch a single task by ID
// ─────────────────────────────────────────────────────────────────────────────

export const get = query({
	args: {
		taskId: v.id("tasks"),
		// The organisation the MCP transport verified for a service-account bearer
		// (S-28 expand): the read runs under that org's member scope, so a task of
		// another org answers null. Believed from the service account only
		// (convex/lib/verifiedOrg.ts). Absent = unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.union(
		v.object({
			_id: v.id("tasks"),
			_creationTime: v.number(),
			title: v.string(),
			description: v.optional(v.string()),
			project: v.optional(v.string()),
			tags: v.optional(v.array(v.string())),
			assignedTo: assigneeValidator,
			priority: priorityValidator,
			status: statusValidator,
			completionNote: v.optional(v.string()),
			assignedToInstance: v.optional(v.string()),
			claimedByInstance: v.optional(v.string()),
			dependsOn: v.optional(v.array(v.id("tasks"))),
			missionId: v.optional(v.id("missions")),
			estimatedMinutes: v.optional(v.number()),
			actualMinutes: v.optional(v.number()),
			startedAt: v.optional(v.number()),
			completedAt: v.optional(v.number()),
			dueDate: v.optional(v.number()),
			createdBy: creatorValidator,
			createdAt: v.number(),
			updatedAt: v.number(),
			// PR #360 — Beta multi-tenant scope field. Optional so pre-PR #360 docs pass.
			orgId: v.optional(v.string()),
			clerkOrgId: v.optional(v.string()),
			// Day 130 follow-up #2 — inforgeable automation signal (see schema.ts).
			origin: v.optional(taskOriginValidator),
			// Day 157 — terminal cancelled status (see schema.ts).
			cancelledBy: v.optional(creatorValidator),
			cancelReason: v.optional(v.string()),
			unparkedAt: v.optional(v.number()),
			unparkedBy: v.optional(v.string()),
			unparkedById: v.optional(v.string()),
			// Day 159 — block_task commitment fields (see schema.ts:293,298).
			blockedOnTaskId: v.optional(v.id("tasks")),
			blockedOnNobodyReason: v.optional(v.string()),
			// T1 — see convex/schema.ts:blockedCause for the full rationale.
			blockedCause: v.optional(
				v.union(
					v.literal("peer_task"),
					v.literal("human"),
					v.literal("authorisation"),
					v.literal("other"),
				),
			),
			completionOutcome: v.optional(
				v.union(v.literal("succeeded"), v.literal("failed")),
			),
			// Task k1798y530ytkgsd7259nj2heb58cszv4 — see convex/schema.ts:
			// reviewArtifactRef for the full rationale.
			reviewArtifactRef: v.optional(v.string()),
			reviewArtifactAttachedBy: v.optional(creatorValidator),
			lastAssignedTo: v.optional(v.string()),
			lastAssignedToId: v.optional(v.string()),
			cancelledById: v.optional(v.string()),
			reviewArtifactAttachedById: v.optional(v.string()),
			createdById: v.optional(v.string()),
			assignedToId: v.optional(v.string()),
			queueRank: v.optional(v.number()), // position in the assignee's queue (schema.ts)
			outOfOrderReason: v.optional(v.string()), // coordinator's reason for an out-of-order start (schema.ts)
			repo: v.optional(v.string()), // the repository this task is about (schema.ts)
			routeOverrideReason: v.optional(v.string()), // why it was assigned against the route (schema.ts)
			lastActedBy: v.optional(v.string()), // human actor "user:<subject>" (memberActorOf)
			isReviewTask: v.optional(v.boolean()), // create-time review-ness, immutable (Eta REVISE #1254)
			// R-18 import idempotency key; only OKF-imported rows carry it.
			contentHash: v.optional(v.string()),
			workSegments: v.optional(
				v.array(
					v.object({
						start: v.number(),
						end: v.optional(v.number()),
						correction: v.optional(
							v.object({
								originalStart: v.number(),
								originalEnd: v.optional(v.number()),
								reason: v.string(),
								by: v.string(),
								at: v.number(),
							}),
						),
					}),
				),
			),
			pausedAt: v.optional(v.number()),
			durationSource: v.optional(
				v.union(v.literal("segments"), v.literal("legacy")),
			),
			// Issue #1293 -- see convex/schema.ts for the full rationale.
			reviewPrRepoFullName: v.optional(v.string()),
			reviewPrNumber: v.optional(v.number()),
			// Delivery state (see convex/schema.ts deliverable / deliverableState).
			deliverable: v.optional(deliverableValidator),
			deliverableState: v.optional(deliverableStateValidator),
			// DERIVED in the reader from the stored fields above and `status`.
			deliverableDivergence: v.optional(deliverableDivergenceValidator),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const task = await ctx.db.get(args.taskId);
		if (task === null) return null;
		// RESOURCE-ID class — the authorisation is derived from the TARGET ROW's
		// own organisation, not from any argument (there is none to distrust here)
		// and not from the mere existence of a caller organisation. See
		// isRowVisibleToScope in convex/lib/auth.ts for the four legs and for the
		// explicit decision on a row carrying no orgId. refuseWithoutThrow: this
		// is a reactively-subscribed public read, so a signed-in caller with no
		// organisation yet gets the same typed null as a denied one rather than a
		// throw that would crash the subscriber's render (R-50/R-51).
		// S-28 expand: claimless service-account read kept until the contract step that refuses it.
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"tasks:get",
		);
		if (!isRowVisibleToScope(scope, task)) return null;
		return withDeliverableDivergence(task);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// getById — alias of get, exposed for /api/eta/verify-publish-token HTTP action
// (Feature D spec requirement, hook v1.2.0).
// ─────────────────────────────────────────────────────────────────────────────
export const getById = query({
	// Accept a raw string, not `v.id("tasks")`: the v.id() validator runs BEFORE
	// the handler, so a wrong-table ID is rejected with a message Convex redacts
	// in prod (`Server Error`, `error.data` undefined — measured). Narrowing
	// inside the handler via requireId() throws a ConvexError whose payload
	// survives redaction. Same contract as PR #1069 (markAsRead), on a read.
	args: {
		taskId: v.string(),
		// The organisation the MCP transport verified for a service-account bearer
		// (R-54, S-35): the read runs under that org's member scope. Believed from
		// the service account only (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.union(
		v.object({
			_id: v.id("tasks"),
			_creationTime: v.number(),
			title: v.string(),
			description: v.optional(v.string()),
			project: v.optional(v.string()),
			tags: v.optional(v.array(v.string())),
			assignedTo: assigneeValidator,
			priority: priorityValidator,
			status: statusValidator,
			completionNote: v.optional(v.string()),
			assignedToInstance: v.optional(v.string()),
			claimedByInstance: v.optional(v.string()),
			dependsOn: v.optional(v.array(v.id("tasks"))),
			missionId: v.optional(v.id("missions")),
			estimatedMinutes: v.optional(v.number()),
			actualMinutes: v.optional(v.number()),
			startedAt: v.optional(v.number()),
			completedAt: v.optional(v.number()),
			dueDate: v.optional(v.number()),
			createdBy: creatorValidator,
			createdAt: v.number(),
			updatedAt: v.number(),
			// PR #360 — Beta multi-tenant scope field. Optional so pre-PR #360 docs pass.
			orgId: v.optional(v.string()),
			clerkOrgId: v.optional(v.string()),
			// Day 130 follow-up #2 — inforgeable automation signal (see schema.ts).
			origin: v.optional(taskOriginValidator),
			// Day 157 — terminal cancelled status (see schema.ts).
			cancelledBy: v.optional(creatorValidator),
			cancelReason: v.optional(v.string()),
			unparkedAt: v.optional(v.number()),
			unparkedBy: v.optional(v.string()),
			unparkedById: v.optional(v.string()),
			// Day 159 — block_task commitment fields (see schema.ts:293,298).
			blockedOnTaskId: v.optional(v.id("tasks")),
			blockedOnNobodyReason: v.optional(v.string()),
			// T1 — see convex/schema.ts:blockedCause for the full rationale.
			blockedCause: v.optional(
				v.union(
					v.literal("peer_task"),
					v.literal("human"),
					v.literal("authorisation"),
					v.literal("other"),
				),
			),
			completionOutcome: v.optional(
				v.union(v.literal("succeeded"), v.literal("failed")),
			),
			// Task k1798y530ytkgsd7259nj2heb58cszv4 — see convex/schema.ts:
			// reviewArtifactRef for the full rationale.
			reviewArtifactRef: v.optional(v.string()),
			reviewArtifactAttachedBy: v.optional(creatorValidator),
			lastAssignedTo: v.optional(v.string()),
			lastAssignedToId: v.optional(v.string()),
			cancelledById: v.optional(v.string()),
			reviewArtifactAttachedById: v.optional(v.string()),
			createdById: v.optional(v.string()),
			assignedToId: v.optional(v.string()),
			queueRank: v.optional(v.number()), // position in the assignee's queue (schema.ts)
			outOfOrderReason: v.optional(v.string()), // coordinator's reason for an out-of-order start (schema.ts)
			repo: v.optional(v.string()), // the repository this task is about (schema.ts)
			routeOverrideReason: v.optional(v.string()), // why it was assigned against the route (schema.ts)
			lastActedBy: v.optional(v.string()), // human actor "user:<subject>" (memberActorOf)
			isReviewTask: v.optional(v.boolean()), // create-time review-ness, immutable (Eta REVISE #1254)
			// R-18 import idempotency key; only OKF-imported rows carry it.
			contentHash: v.optional(v.string()),
			workSegments: v.optional(
				v.array(
					v.object({
						start: v.number(),
						end: v.optional(v.number()),
						correction: v.optional(
							v.object({
								originalStart: v.number(),
								originalEnd: v.optional(v.number()),
								reason: v.string(),
								by: v.string(),
								at: v.number(),
							}),
						),
					}),
				),
			),
			pausedAt: v.optional(v.number()),
			durationSource: v.optional(
				v.union(v.literal("segments"), v.literal("legacy")),
			),
			// Issue #1293 -- see convex/schema.ts for the full rationale.
			reviewPrRepoFullName: v.optional(v.string()),
			reviewPrNumber: v.optional(v.number()),
			// Delivery state (see convex/schema.ts deliverable / deliverableState).
			deliverable: v.optional(deliverableValidator),
			deliverableState: v.optional(deliverableStateValidator),
			// DERIVED in the reader from the stored fields above and `status`.
			deliverableDivergence: v.optional(deliverableDivergenceValidator),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		const taskId = requireId(
			ctx,
			"tasks",
			args.taskId,
			"taskId",
			"Use the full 32-char taskId returned by list_tasks or create_task.",
		);
		// A well-formed tasks ID pointing at a deleted doc stays a null return.
		const task = await ctx.db.get(taskId);
		if (task === null) return null;
		// RESOURCE-ID class — same control as `get` above, same helper, same
		// single identity layer. This site is also the one the inventory script
		// used to DROP: its args window was cut at the word "handler" inside the
		// comment above `args`, so it matched no org-shaped field and never
		// appeared in the count (scripts/check-public-fn-org-arg-identity.py).
		// S-35 expand: claimless service-account read kept until the MCP forwards verifiedOrg (contract step: refuse it, task k17d4vqbcwfz297b3p9g639av18k1pj1 follow-up).
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"tasks:getById",
		);
		if (!isRowVisibleToScope(scope, task)) return null;
		return withDeliverableDivergence(task);
	},
});

// Internal-only mirror of `getById`, used exclusively by convex/http.ts's
// `/api/eta/verify-publish-token` endpoint — the SAME split as
// `create`/`createForWebhook` above, for the same
// reason. That endpoint authenticates with a timing-safe comparison against
// `BEARER_SECRET_MASTER` and runs as an `httpAction`, so it has NO Clerk
// identity for `withOrgScope` to resolve: routing it through the public
// `getById` (now gated on the target row's own organisation) resolved the
// anonymous fail-closed scope and turned every legitimate verification into
// `task-not-found`. `internal.*` functions are never exposed under `api.*` — no
// MCP tool, dashboard route or direct Convex client call can reach this, which
// is the STRUCTURAL (not disciplinary) guard this repo requires for a
// genuinely fleet-internal surface. Callers enumerated by command, not assumed:
//   grep -rn "tasks.getByIdForWebhook" convex/ mcp-server/src/
// returns this definition and the single convex/http.ts call site.
export const getByIdForWebhook = internalQuery({
	args: { taskId: v.string() },
	returns: v.union(taskFullValidator, v.null()),
	handler: async (ctx, args) => {
		const taskId = requireId(
			ctx,
			"tasks",
			args.taskId,
			"taskId",
			"Use the full 32-char taskId returned by list_tasks or create_task.",
		);
		return await ctx.db.get(taskId);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// list — list tasks with optional filters (assignedTo, status, project)
//
// New in v1.1:
//   fields="lite" — compact projection: {_id,_creationTime,title,status,priority,assignedTo,missionId}
//   fields="full" (default) — full doc (current behavior, backward-compatible)
//   status="open"    — expands to ["todo","in_progress","review","blocked"]
//   status="active"  — expands to ["todo","in_progress"]
//   status=["todo","in_progress"] — multi-value array (no alias mixing)
//
// updatedSince/createdBy widened-scan fix (same defect class as #1110 on
// billing): these two filters used to be applied IN-MEMORY after a
// `.take(limit)` that had already bounded the page in creation-descending
// order — so a row updated recently but created outside that page was
// invisible, while the response looked like a complete list. When either
// filter is supplied, the per-branch fetch is widened to
// TASK_LIST_SCAN_CAP + 1 rows BEFORE the filter runs, then re-sliced to
// `limit` afterwards. If even the widened scan hits its cap, we refuse to
// return a silently-incomplete page — see the SCAN_CAP_EXCEEDED throw below.
// ─────────────────────────────────────────────────────────────────────────────

export const TASK_LIST_SCAN_CAP = 2000;

const tasksListArgsValidator = {
	assignedTo: v.optional(assigneeValidator),
	assignedToInstance: v.optional(v.string()),
	status: v.optional(v.union(v.string(), v.array(v.string()))),
	project: v.optional(v.string()),
	limit: v.optional(v.number()),
	fields: v.optional(v.union(v.literal("lite"), v.literal("full"))),
	createdBy: v.optional(creatorValidator),
	updatedSince: v.optional(v.number()),
	// S3.3 B8 — cursor paging anchor. When provided, rows with
	// _creationTime >= createdBefore are filtered out (newest-first
	// forward pagination). Used by MCP list_* cursor layer.
	createdBefore: v.optional(v.number()),
	// updatedSince cursor — the `updatedAt` of the last row of the previous page.
	// An `updatedSince` window is served in the index's order (updatedAt desc, then
	// _creationTime desc), so its resume position is the PAIR (updatedAt,
	// _creationTime) of the last row served: this field carries the first half and
	// `createdBefore` the second. Requires `createdBefore`. Ignored by reads that
	// are not an updatedSince window (they page by `createdBefore` alone).
	updatedCursor: v.optional(v.number()),
	// PR-E — cron-spam filter. When true, excludes tasks that are
	// auto-generated by the scheduler:
	//   - createdBy matches /^cron-/i  (dash required; "cronus"/"cron" not filtered)
	//   - title    matches /^\/?check-messages$/i  (exact whole-string)
	// Filter is applied in-memory after page-fetch but before cursor anchor +
	// envelope assembly. Trade-off: filtered-out rows do NOT count toward the
	// limit, so the post-filter page may be smaller than `limit`. Acceptable
	// for this use case: cron catalog is small and the filter is narrowly targeted.
	excludeAutoGenerated: v.optional(v.boolean()),
	// Dashboard B1 — priority filter. When provided, only tasks with the given
	// priority are returned (in-memory filter after page-fetch).
	priority: v.optional(priorityValidator),
	// Dashboard B1 — orgId passthrough. Accepted and ignored at the query layer;
	// multi-tenant scoping is handled server-side by withOrgScope (Clerk JWT).
	// Accepting the field prevents ArgumentValidationError when the dashboard
	// passes orgId from useActiveOrg().
	orgId: v.optional(v.string()),
};

interface TasksListArgs {
	assignedTo?: string;
	assignedToInstance?: string;
	status?: string | string[];
	project?: string;
	limit?: number;
	fields?: "lite" | "full";
	createdBy?: string;
	updatedSince?: number;
	createdBefore?: number;
	updatedCursor?: number;
	excludeAutoGenerated?: boolean;
	priority?: "urgent" | "high" | "medium" | "low";
	orgId?: string;
	sort?: "queue";
}

// Handler body of tasks.list.
async function runTasksList(ctx: QueryCtx, args: TasksListArgs, scope: OrgScope) {
	requireScope(scope, "view-own-tasks");

	const statuses = expandTaskStatuses(args.status);
		const lite = args.fields === "lite";
		// v2.3.3 — auto-clamp limit when fields=full + no explicit limit (overflow protection)
		const explicitLimit = args.limit !== undefined;
		let limit = args.limit ?? 50;
		if (!explicitLimit && !lite) {
			limit = 30;
			console.warn(
				`[tasks.list] auto-clamp: limit=30 applied (fields=full, no explicit limit). Pass fields="lite" or explicit limit to override.`,
			);
		}
		// Capture to local consts so TypeScript narrows inside closures without assertions
		const assignedToInstance = args.assignedToInstance;
		const assignedTo = args.assignedTo;
		const project = args.project;
		const createdBy = args.createdBy;
		const updatedSince = args.updatedSince;
		const priorityFilter = args.priority;
		const before = args.createdBefore;
		const updatedCursor = args.updatedCursor;
		// sort="queue": the assignee's explicit queue order (rank asc, then priority,
		// then age asc) decides which rows survive the `limit` slice, so a read keyed
		// on an assignee widens its per-bucket fetch to the scan cap before the sort,
		// like createdBy. Without an assignee the order is applied to the rows read.
		const queueSort = args.sort === "queue";
		if (updatedCursor !== undefined && before === undefined) {
			throw new ConvexError(
				"tasks.list: updatedCursor requires createdBefore. A resume position is the pair (updatedAt, _creationTime) of the last row served; pass both from that row.",
			);
		}
		// An updatedSince window is PAGED in index order (updatedAt desc, _creationTime
		// desc) unless the caller resumes with a createdBefore-only cursor minted before
		// the position existed: that cursor means creation-time order, which the window
		// index cannot serve, so it keeps the old whole-window read under the old cap.
		const pagedWindow =
			updatedSince !== undefined &&
			!(before !== undefined && updatedCursor === undefined);
		let windowPaged = false;

		// R-55: the caller's predicates are INSIDE every read below, before the bound.
		// The tenant gate and the roster (taskScopeReach) and the priority narrow the
		// query itself; cutting the window to `limit` first and dropping rows
		// afterwards returned a short or empty page while more of the caller's rows
		// existed. The fleet's reach is the whole table, as before.
		const reach = taskScopeReach(scope);
		if (reach.reach === "none") return [];
		const rowFilter: TaskRowPredicate | undefined = taskRowFilter(
			reach,
			...(priorityFilter === undefined
				? []
				: [(q: TaskFilterBuilder) => q.eq(q.field("priority"), priorityFilter)]),
		);
		// The fleet with no priority narrows nothing: the query is left as it was.
		const narrow = <Q extends OrderedQuery<NamedTableInfo<DataModel, "tasks">>>(
			query: Q,
		): Q => (rowFilter === undefined ? query : query.filter(rowFilter));

		// History (Day 163, Eta on PR #1194): the cursor (`createdBefore`) and a
		// multi-status request used to widen a fixed-size scan whose rows came back in
		// the index's field order (status first), then filtered in memory. Every read
		// below is now one index range PER STATUS BUCKET, newest-created first, so the
		// merged page is the true newest `limit` of the status union and the cursor is
		// part of the range. See the block above the chain for what is still refused.
		//
		// UNFILTERED READ (`tasks.list {}` — what the dashboard's activity feed and
		// blockers widget send, measured at vantage-peers-dashboard origin/main
		// e2dc58f): with no status, no assignee/instance/project and no
		// createdBy/updatedSince/createdBefore there is NO pre-slice filter, so the
		// widening protects nothing — and once the table holds more than
		// TASK_LIST_SCAN_CAP rows it threw SCAN_CAP_EXCEEDED at every such caller.
		// The newest `limit` rows of the whole table are exactly `.take(limit)` for
		// a master (scope filter is a no-op); a non-master reads the newest `limit`
		// rows of its OWN org through `by_orgId` below (no scan cap involved).
		const isUnfilteredRead =
			statuses === undefined &&
			assignedToInstance === undefined &&
			assignedTo === undefined &&
			project === undefined &&
			createdBy === undefined &&
			updatedSince === undefined &&
			before === undefined;
		// Holds for a member too: the roster narrowing (filterByOrgScope) runs
		// AFTER the re-bound to `limit`, so fetching the newest `limit` rows of
		// the member's own org (by_orgId, newest-first) yields the same page as
		// fetching the cap and slicing. Widening there only manufactured a throw
		// for any org holding more than the cap.
		// Non-master caller with a resolved org and a filtered read: served from
		// the org-keyed indexes (see the member branch below). The unfiltered
		// member read keeps its own by_orgId branch at the end of the chain.
		// The member's organisation by PERMANENT ID (a tenant reach always holds one).
		const memberOrgId = reach.reach === "tenant" ? scope.orgClerkId : undefined;
		const memberOrg =
			memberOrgId !== undefined && !isUnfilteredRead ? memberOrgId : null;

		type TaskRow = Doc<"tasks">;

		let allRows: TaskRow[];

		// ── Guard: mutually-exclusive index-backed filters ────────────────────────
		// assignedToInstance and assignedTo are both index-backed but there is no
		// compound index covering both together (and combining them via post-filter
		// would risk the same silent-narrowing-that-looks-complete failure mode
		// this fix closes). Refuse loudly rather than silently pick one side.
		if (assignedToInstance !== undefined && assignedTo !== undefined) {
			throw new Error(
				`tasks.list: assignedToInstance and assignedTo cannot be combined in a single call ` +
					`(received assignedToInstance="${assignedToInstance}" assignedTo="${assignedTo}"). ` +
					`Call list once per filter, or drop one of the two args.`,
			);
		}

		// ── Org member: ORG-KEYED index, never the fleet-wide one ───────────────
		// The branches below read fleet-wide indexes (by_assignee, by_project, …)
		// that carry NO tenant field, and `filterByOrgScope` drops foreign rows
		// only AFTER the fetch. For a member that meant the widened scan
		// (multi-status / no-status / createdBy / updatedSince) read the FLEET's
		// rows for that assignee, hit TASK_LIST_SCAN_CAP, and threw
		// SCAN_CAP_EXCEEDED although the member's own org held a handful of
		// rows (measured on prod: tasks:list {assignedTo:"sigma", limit:5}).
		// Here the tenant is the leading equality of the index, so the cap
		// bounds the member's own org. Rows with no `orgId` never match
		// `eq("orgId", slug)`: unstamped rows stay master-only (same verdict as
		// filterByOrgScope's tenant gate). One query per status bucket (each
		// newest-first because `status` is pinned), merged by creation time
		// below, so the page is the true newest `limit` of the status union.
		//
		// ── Assignee filter: BY ID (M7) ──────────────────────────────────────────
		// The label names an agent of the caller's own org (the operator org for the
		// fleet master). assigneeIdForRead PROVES, for a member, that the resolved ID
		// is an agents row of the caller's org (RBAC_DENIED otherwise), then rows are
		// read through the assignee-ID indexes, whose leading equality is that
		// agent's ID. An agent ID belongs to exactly one org, so a same-named agent
		// of another org, or a renamed agent's old rows, can never match; and
		// filterByOrgScope below still drops any row whose orgId is not the caller's,
		// so a row stamped for another org that names this agent is never served.
		// A label naming no agent there is an absence (empty success).
		// Every read below is an index RANGE: the caller's tenant (or the assignee's
		// agent ID, which belongs to one org) leads the index, the status is pinned
		// per bucket, and the date bound is a range clause on the index's own field.
		// The scan cap therefore bounds the ANSWER (the rows a window or a creator
		// really holds), not the population of the status bucket the answer sits in.
		//
		//  - no date bound: `_creationTime` ends the index, so `createdBefore` is
		//    `.lt("_creationTime", …)` in the range and `limit` rows per bucket suffice;
		//  - `updatedSince`: the index ends in `updatedAt`; the window is PAGED in that
		//    index's order, updatedAt desc then _creationTime desc (the implicit last
		//    field of every index). The resume position is the pair of the last row
		//    served: `updatedCursor` (its updatedAt) + `createdBefore` (its
		//    _creationTime). A resumed page is two index ranges per status, each cut at
		//    `limit` rows: the rows tied on updatedAt that were created before the
		//    cursor's row, then the rows strictly older by updatedAt. Statuses are
		//    disjoint, so the per-status ranges merge by (updatedAt, _creationTime) and
		//    ONE position resumes all of them exactly. A window of any size comes back
		//    complete; the scan cap does not apply to it. `createdBy` rides in the query
		//    filter of that read. Two rows tied on BOTH updatedAt and _creationTime in
		//    one status bucket are not told apart by the position (not seen: the
		//    creation time is a per-document timestamp);
		//  - `createdBy`: a creator-keyed index ends in `_creationTime`, so a creator's
		//    rows page exactly like an unfiltered bucket.
		//
		// Refused, loudly, never a partial page (each is a DECLARED limit; the message
		// the caller reads names what to drop, and docs/cloud lists them): `createdBy`
		// combined with an assignee, a project or an instance (no index carries both
		// keys); `updatedSince` combined with a project or an instance (same); each on
		// a bucket that itself exceeds TASK_LIST_SCAN_CAP; `createdBy` over an
		// updatedSince window when more than TASK_LIST_SCAN_CAP rows must be read to
		// fill the page (no index carries the creator together with updatedAt); and an updatedSince window
		// resumed with a createdBefore-only cursor (minted before the position existed)
		// above the cap, which is asked to repeat the query without the cursor.
		const statusList: TaskStatus[] =
			statuses !== undefined ? statuses : [...TASK_STATUSES];
		const upper = before ?? Number.MAX_VALUE;
		const capRows = TASK_LIST_SCAN_CAP + 1;
		// The creator test, written once: the in-memory pass below and the paged
		// window's page-filling loop both read it.
		const keepCreator =
			createdBy === undefined
				? undefined
				: (row: TaskRow) => row.createdBy === createdBy;
		type WindowRange = "from" | "tie" | "older";
		const scanCapRefusal = (kind: "window-cursor" | "key" | "assignee-creator" | "creator-window" | "queue") => {
			const what =
				kind === "queue"
					? "sort=queue"
					: kind === "window-cursor"
					? "an updatedSince window resumed with a createdBefore-only cursor"
					: kind === "assignee-creator"
						? "assignedTo combined with createdBy"
						: kind === "creator-window"
							? "createdBy combined with an updatedSince window in which that creator is rare: the window"
							: "createdBy/updatedSince combined with project or assignedToInstance";
			const advice =
				kind === "queue"
					? "Declared limit: the queue order is computed over the rows read, which are capped. Narrow with status or project."
					: kind === "window-cursor"
					? "Repeat the query without the cursor: the first page and every page after it carry the updatedAt position, and an updatedSince window of any size then comes back complete."
					: kind === "assignee-creator"
						? "Declared limit: no index carries both keys. Drop createdBy or assignedTo, or narrow with status."
						: kind === "creator-window"
							? "Declared limit: no index carries createdBy together with updatedAt. Raise updatedSince to shorten the window, narrow with status, or drop createdBy."
						: "Declared limit: no index carries project/assignedToInstance together with a date key. Drop project/assignedToInstance, or narrow with status.";
			return new ConvexError(
				`tasks.list: SCAN_CAP_EXCEEDED — ${what} holds more than ${TASK_LIST_SCAN_CAP} candidate rows before the filter ran, so the page would be incomplete and indistinguishable from a full match. ${advice}`,
			);
		};
		// One status bucket of an updatedSince window, read in index order. A resumed
		// read is two ranges of the same index, never an offset: the rows tied on the
		// cursor's updatedAt that were created before the cursor's row, then the rows
		// strictly older by updatedAt. Each is bounded by `limit`, so a page costs at
		// most `limit` rows per status however large the window is.
		const windowBucket = async (
			since: number,
			read: (
				range: WindowRange,
				n: number,
				updatedAtPos: number,
				creationPos: number,
			) => Promise<TaskRow[]>,
			keep: ((row: TaskRow) => boolean) | undefined,
		): Promise<TaskRow[]> => {
			if (!pagedWindow) return await read("from", capRows, 0, 0);
			// One page of the bucket after a position: the tied rows, then the older ones.
			const after = async (
				pos: { updatedAt: number; creation: number } | undefined,
				n: number,
			): Promise<TaskRow[]> => {
				if (pos === undefined) return await read("from", n, 0, 0);
				if (pos.updatedAt < since) return [];
				const tie = await read("tie", n, pos.updatedAt, pos.creation);
				if (tie.length >= n || pos.updatedAt === since) return tie;
				return [
					...tie,
					...(await read("older", n - tie.length, pos.updatedAt, pos.creation)),
				];
			};
			let pos =
				updatedCursor !== undefined && before !== undefined
					? { updatedAt: updatedCursor, creation: before }
					: undefined;
			if (keep === undefined) return await after(pos, limit);
			// A creator has no index ending in updatedAt (the index budget is spent), so the
			// creator is matched on the rows the window index yields, `limit` at a time,
			// until the page is full or the bucket's window ends. Resuming at the last
			// MATCHING row is exact: the non-matching rows between are simply read again.
			// A scan that crosses the cap without filling the page is refused, because a
			// short page would read as the end of the window.
			const out: TaskRow[] = [];
			let scanned = 0;
			for (;;) {
				const raw = await after(pos, limit);
				scanned += raw.length;
				for (const r of raw) if (keep(r)) out.push(r);
				if (out.length >= limit) return out.slice(0, limit);
				if (raw.length < limit) return out;
				if (scanned > TASK_LIST_SCAN_CAP) throw scanCapRefusal("creator-window");
				const last = raw[raw.length - 1];
				pos = { updatedAt: last.updatedAt ?? 0, creation: last._creationTime };
			}
		};
		const windowBucketsExceedCap = (buckets: TaskRow[][]) =>
			!pagedWindow && buckets.reduce((n, b) => n + b.length, 0) > TASK_LIST_SCAN_CAP;

		if (assignedTo !== undefined) {
			const assigneeId = await assigneeIdForRead(ctx, scope, assignedTo);
			if (assigneeId === undefined) {
				allRows = [];
			} else if (project !== undefined) {
				// by_assigneeId_project_status: creation-ordered, the cursor is in the range.
				const wide = createdBy !== undefined || updatedSince !== undefined || queueSort;
				const buckets = await Promise.all(
					statusList.map(async (status) =>
						narrow(
							ctx.db
								.query("tasks")
								.withIndex("by_assigneeId_project_status", (i) =>
									i
										.eq("assignedToId", assigneeId)
										.eq("project", project)
										.eq("status", status)
										.lt("_creationTime", upper),
								)
								.order("desc"),
						).take(wide ? capRows : limit),
					),
				);
				if (wide && buckets.some((b) => b.length > TASK_LIST_SCAN_CAP)) {
					throw scanCapRefusal(queueSort ? "queue" : "key");
				}
				allRows = buckets.flat();
			} else if (updatedSince !== undefined) {
				// by_assigneeId_status_updatedAt: the window is the range, read in index
				// order a page at a time (see windowBucket).
				windowPaged = pagedWindow;
				const since = updatedSince;
				const buckets = await Promise.all(
					statusList.map((status) =>
						windowBucket(since, (range, n, uc, bf) =>
							narrow(
								ctx.db
									.query("tasks")
									.withIndex("by_assigneeId_status_updatedAt", (i) => {
										const base = i
											.eq("assignedToId", assigneeId)
											.eq("status", status);
										if (range === "from") return base.gte("updatedAt", since);
										if (range === "tie") {
											return base
												.eq("updatedAt", uc)
												.lt("_creationTime", bf);
										}
										return base
											.gte("updatedAt", since)
											.lt("updatedAt", uc);
									})
									.order("desc"),
							).take(n),
							keepCreator,
						),
					),
				);
				if (windowBucketsExceedCap(buckets)) {
					throw scanCapRefusal("window-cursor");
				}
				allRows = buckets.flat();
			} else {
				// by_assigneeId_status: creation-ordered. `createdBy` has no index beside the
				// assignee, so it is applied after the read and the bucket is capped.
				const wide = createdBy !== undefined || queueSort;
				const buckets = await Promise.all(
					statusList.map(async (status) =>
						narrow(
							ctx.db
								.query("tasks")
								.withIndex("by_assigneeId_status", (i) =>
									i
										.eq("assignedToId", assigneeId)
										.eq("status", status)
										.lt("_creationTime", upper),
								)
								.order("desc"),
						).take(wide ? capRows : limit),
					),
				);
				if (wide && buckets.some((b) => b.length > TASK_LIST_SCAN_CAP)) {
					throw scanCapRefusal(createdBy !== undefined ? "assignee-creator" : "queue");
				}
				allRows = buckets.flat();
			}
		} else if (memberOrg !== null) {
			const keyedOnProjectOrInstance =
				assignedToInstance !== undefined || project !== undefined;
			const wide = createdBy !== undefined || updatedSince !== undefined;
			let windowRead = false;
			const buckets = await Promise.all(
				statusList.map(async (status) => {
					const q = ctx.db.query("tasks");
					if (assignedToInstance !== undefined && project !== undefined) {
						return await narrow(
							q
								.withIndex("by_orgId_instance_project_status_clerk_id", (i) =>
									i
										.eq("clerkOrgId", memberOrg)
										.eq("assignedToInstance", assignedToInstance)
										.eq("project", project)
										.eq("status", status)
										.lt("_creationTime", upper),
								)
								.order("desc"),
						).take(wide ? capRows : limit);
					}
					if (assignedToInstance !== undefined) {
						return await narrow(
							q
								.withIndex("by_orgId_instance_status_clerk_id", (i) =>
									i
										.eq("clerkOrgId", memberOrg)
										.eq("assignedToInstance", assignedToInstance)
										.eq("status", status)
										.lt("_creationTime", upper),
								)
								.order("desc"),
						).take(wide ? capRows : limit);
					}
					if (project !== undefined) {
						return await narrow(
							q
								.withIndex("by_orgId_project_status_clerk_id", (i) =>
									i
										.eq("clerkOrgId", memberOrg)
										.eq("project", project)
										.eq("status", status)
										.lt("_creationTime", upper),
								)
								.order("desc"),
						).take(wide ? capRows : limit);
					}
					if (updatedSince !== undefined) {
						windowRead = true;
						return await windowBucket(updatedSince, (range, n, uc, bf) =>
							narrow(
								q
									.withIndex("by_orgId_status_updatedAt_clerk_id", (i) => {
										const base = i.eq("clerkOrgId", memberOrg).eq("status", status);
										if (range === "from") return base.gte("updatedAt", updatedSince);
										if (range === "tie") {
											return base
												.eq("updatedAt", uc)
												.lt("_creationTime", bf);
										}
										return base
											.gte("updatedAt", updatedSince)
											.lt("updatedAt", uc);
									})
									.order("desc"),
							).take(n),
							keepCreator,
						);
					}
					if (createdBy !== undefined) {
						return await narrow(
							q
								.withIndex("by_orgId_createdBy_status_clerk_id", (i) =>
									i
										.eq("clerkOrgId", memberOrg)
										.eq("createdBy", createdBy)
										.eq("status", status)
										.lt("_creationTime", upper),
								)
								.order("desc"),
						).take(limit);
					}
					return await narrow(
						q
							.withIndex("by_orgId_status_clerk_id", (i) =>
								i
									.eq("clerkOrgId", memberOrg)
									.eq("status", status)
									.lt("_creationTime", upper),
							)
							.order("desc"),
					).take(limit);
				}),
			);
			if (windowRead) {
				windowPaged = pagedWindow;
				if (windowBucketsExceedCap(buckets)) {
					throw scanCapRefusal("window-cursor");
				}
			} else if (
				keyedOnProjectOrInstance &&
				wide &&
				buckets.some((b) => b.length > TASK_LIST_SCAN_CAP)
			) {
				throw scanCapRefusal("key");
			}
			allRows = buckets.flat();
		} else if (isUnfilteredRead && memberOrgId !== undefined) {
			// No filters — a non-master caller with an org reads its own rows through
			// `by_orgId_clerk_id` (tenant predicate inside the index range).
			allRows = await narrow(
				ctx.db
					.query("tasks")
					.withIndex("by_orgId_clerk_id", (q) => q.eq("clerkOrgId", memberOrgId))
					.order("desc"),
			).take(limit);
		} else if (
			statuses === undefined &&
			assignedToInstance === undefined &&
			project === undefined &&
			createdBy === undefined &&
			updatedSince === undefined
		) {
			// Whole table, newest first: the creation-time index IS the range.
			allRows = await narrow(
				ctx.db
					.query("tasks")
					.withIndex("by_creation_time", (q) => q.lt("_creationTime", upper))
					.order("desc"),
			).take(limit);
		} else {
			// Fleet reach (master), fleet-wide indexes. A project/instance key keeps its
			// own index; otherwise the status leads, then the date bound.
			const keyedOnProjectOrInstance =
				assignedToInstance !== undefined || project !== undefined;
			const wide = createdBy !== undefined || updatedSince !== undefined;
			let windowRead = false;
			const buckets = await Promise.all(
				statusList.map(async (status) => {
					const q = ctx.db.query("tasks");
					if (assignedToInstance !== undefined && project !== undefined) {
						return await narrow(
							q
								.withIndex("by_instance_project", (i) =>
									i
										.eq("assignedToInstance", assignedToInstance)
										.eq("project", project)
										.eq("status", status)
										.lt("_creationTime", upper),
								)
								.order("desc"),
						).take(wide ? capRows : limit);
					}
					if (assignedToInstance !== undefined) {
						return await narrow(
							q
								.withIndex("by_instance", (i) =>
									i
										.eq("assignedToInstance", assignedToInstance)
										.eq("status", status)
										.lt("_creationTime", upper),
								)
								.order("desc"),
						).take(wide ? capRows : limit);
					}
					if (project !== undefined) {
						return await narrow(
							q
								.withIndex("by_project", (i) =>
									i
										.eq("project", project)
										.eq("status", status)
										.lt("_creationTime", upper),
								)
								.order("desc"),
						).take(wide ? capRows : limit);
					}
					if (updatedSince !== undefined) {
						windowRead = true;
						return await windowBucket(updatedSince, (range, n, uc, bf) =>
							narrow(
								q
									.withIndex("by_status_updatedAt", (i) => {
										const base = i.eq("status", status);
										if (range === "from") return base.gte("updatedAt", updatedSince);
										if (range === "tie") {
											return base
												.eq("updatedAt", uc)
												.lt("_creationTime", bf);
										}
										return base
											.gte("updatedAt", updatedSince)
											.lt("updatedAt", uc);
									})
									.order("desc"),
							).take(n),
							keepCreator,
						);
					}
					if (createdBy !== undefined) {
						return await narrow(
							q
								.withIndex("by_createdBy_status", (i) =>
									i
										.eq("createdBy", createdBy)
										.eq("status", status)
										.lt("_creationTime", upper),
								)
								.order("desc"),
						).take(limit);
					}
					return await narrow(
						q
							.withIndex("by_status_creation", (i) =>
								i.eq("status", status).lt("_creationTime", upper),
							)
							.order("desc"),
					).take(limit);
				}),
			);
			if (windowRead) {
				windowPaged = pagedWindow;
				if (windowBucketsExceedCap(buckets)) {
					throw scanCapRefusal("window-cursor");
				}
			} else if (
				keyedOnProjectOrInstance &&
				wide &&
				buckets.some((b) => b.length > TASK_LIST_SCAN_CAP)
			) {
				throw scanCapRefusal("key");
			}
			allRows = buckets.flat();
		}
		// v2.3.3 — apply createdBy + updatedSince filters in-memory
		let filtered = allRows;
		if (keepCreator !== undefined) {
			filtered = filtered.filter(keepCreator);
		}
		if (updatedSince !== undefined) {
			filtered = filtered.filter((r) => (r.updatedAt ?? 0) >= updatedSince);
		}
		// Day 163 fix — the cursor (createdBefore) filter MUST run BEFORE the
		// re-bound to `limit`, never after. This is idempotent/no-op on the
		// branches above that already pushed the bound into the index (every
		// row is already < before), and is the actual correctness fix on the
		// branches that fell back to the widened scan: applying it after
		// slicing to `limit` was silently discarding the very rows the
		// cursor was supposed to select, independent of the fetchCap defect.
		if (before !== undefined && !windowPaged) {
			filtered = filtered.filter((r) => r._creationTime < before);
		}
		// Eta REVISE on PR #1194 @147d260 — widening the fetch (above) was
		// necessary but NOT sufficient. A branch that queries a compound
		// index with only a LEADING field pinned (e.g. by_assignee with
		// `assignedTo` pinned but `status` NOT pinned, for a multi-status or
		// no-status request) returns rows ordered by the index's remaining
		// fields — `status` first, THEN `_creationTime` — not by
		// `_creationTime` alone. Filtering that array down to matching
		// statuses preserves that scrambled order: a plain `.slice(0,
		// limit)` after such a fetch grabs `limit` rows skewed toward
		// whichever status sorts first, never the true `limit` most-recent
		// of the filtered UNION. Re-sorting by `_creationTime` desc here is
		// a no-op (stable) on branches that were already creation-time
		// ordered (single-status index-push, plain table scans) and is the
		// actual fix on the scrambled branches. Sort BEFORE the re-bound so
		// `limit` always yields the N genuinely most-recent survivors.
		// A PAGED updatedSince window is in the window index's order instead: the
		// merge of the per-status ranges by (updatedAt desc, _creationTime desc), the
		// order its cursor resumes in. The cursor bound is already inside each range.
		filtered = [...filtered].sort(
			windowPaged
				? (a, b) =>
						(b.updatedAt ?? 0) - (a.updatedAt ?? 0) ||
						b._creationTime - a._creationTime
				: queueSort
					? compareQueueOrder
					: (a, b) => b._creationTime - a._creationTime,
		);
		// Re-bound to the requested page size now that every filter AND the
		// creation-time re-sort have run over the full candidate set.
		filtered = filtered.slice(0, limit);
		// PR-E — cron-spam filter: exclude auto-generated tasks when requested.
		// Two signals (OR logic):
		//   1. createdBy starts with "cron-" (dash required — "cronus"/"cron" pass through)
		//   2. title is exactly "/check-messages" or "check-messages" (case-insensitive)
		if (args.excludeAutoGenerated === true) {
			filtered = filtered.filter((r) => {
				const isCronCreator = /^cron-/i.test(r.createdBy ?? "");
				const isSyntheticTitle = /^\/?check-messages$/i.test(r.title ?? "");
				return !isCronCreator && !isSyntheticTitle;
			});
		}
		// Dashboard B1 — the priority filter and the tenant gate / roster ran inside
		// the reads above (rowFilter), before each bound.
	if (lite) return filtered.map(projectTaskLite);
	return filtered.map(withDeliverableDivergence);
}

export const list = query({
	args: {
		...tasksListArgsValidator,
		// The organisation the MCP transport VERIFIED for a bearer that reaches
		// Convex as the fleet service account. Believed from the service account
		// only; the read then runs under that org's member scope, so the org-keyed
		// index ranges of `runTasksList` ARE the read (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
		// "queue": the assignee's explicit queue order (rank asc, then priority, then
		// age asc), applied before the limit slice. Absent: today's order, untouched.
		sort: v.optional(v.literal("queue")),
	},
	// Returns: array of full task docs OR array of lite projections.
	// Validator omitted because v.union of full+lite produces overly-strict
	// inferred types that conflict with Doc<"tasks"> field optionality.
	handler: async (ctx, args) => {
		// ── Beta multi-tenant scope gate — fail-closed default (SEC-AUDIT Day
		// 156): no Clerk identity is no longer master. The only legitimate
		// no-identity caller (GitHub webhook, HMAC-verified)
		// uses internal mutations instead.
		// R-50: reactively-subscribed public query — refuseWithoutThrow
		// narrows the signed-in-no-org branch to a typed-empty result (the
		// pre-existing requireScope inside runTasksList would otherwise throw
		// for that same caller).
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		if (transportScope.refused) return [];
		const { verifiedOrg, ...listArgs } = args;
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			verifiedOrg,
			"tasks:list",
		);
		return await runTasksList(ctx, listArgs, scope);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listPaginated — dashboard-native paginated query (Day 116 B1 fix)
//
// The dashboard TaskBoard calls usePaginatedQuery which injects paginationOpts
// into the args. This dedicated query uses .paginate() and returns the expected
// PaginationResult shape. The dashboard must call api.tasks.listPaginated
// instead of api.tasks.list.
//
// Supported filters (maps to dashboard TaskBoard queryArgs):
//   assignedTo    — index-backed (by_assignee)
//   status        — single enum value; index-backed (by_status or by_assignee+status)
//   priority      — in-memory filter on the page
//   orgId         — accepted and ignored; scoping via withOrgScope (Clerk JWT)
// ─────────────────────────────────────────────────────────────────────────────

export const listPaginated = query({
	args: {
		paginationOpts: paginationOptsValidator,
		assignedTo: v.optional(assigneeValidator),
		status: v.optional(statusValidator),
		priority: v.optional(priorityValidator),
		// orgId is accepted and ignored — multi-tenant scoping via Clerk JWT
		orgId: v.optional(v.string()),
		// R-54: the fleet service account is served only inside a transport-verified
		// organisation (convex/lib/taskDoorClaim.ts). A dashboard session carries neither.
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({
		page: v.array(taskFullValidator),
		isDone: v.boolean(),
		continueCursor: v.string(),
	}),
	handler: async (ctx, args) => {
		// R-50: this is the dashboard TaskBoard's own reactively-subscribed
		// paginated query (usePaginatedQuery) — refuseWithoutThrow narrows
		// the signed-in-no-org branch to a typed-empty page instead of a
		// throw, which would otherwise crash the board's render.
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		if (transportScope.refused) {
			return { page: [], isDone: true, continueCursor: "" };
		}
		await requireClaimedCaller(
			ctx,
			transportScope,
			{ verifiedActor: args.verifiedActor, verifiedOrg: args.verifiedOrg },
			"tasks:listPaginated",
		);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"tasks:listPaginated",
		);
		requireScope(scope, "view-own-tasks");

		// R-55: the caller's tenant gate, roster and priority are INSIDE the paginated
		// scan, so a page holds rows the caller may see and every non-final page is
		// full. Cutting the window first returned short or empty pages while more of
		// the caller's rows existed.
		const reach = taskScopeReach(scope);
		if (reach.reach === "none") {
			return { page: [], isDone: true, continueCursor: "" };
		}
		const priority = args.priority;
		const rowFilter = taskRowFilter(
			reach,
			...(priority === undefined
				? []
				: [(q: TaskFilterBuilder) => q.eq(q.field("priority"), priority)]),
		);

		type TaskRow = Doc<"tasks">;

		// Org member: the tenant is the LEADING equality of the index, so a page
		// holds the member's OWN rows. Paging a fleet-wide index and dropping
		// foreign rows afterwards returned short or empty non-final pages (the
		// board stalled on "load more") while own rows existed. Rows with no
		// `orgId` never match `eq("orgId", slug)`: unstamped rows stay
		// master-only. filterByOrgScope below still applies the roster narrowing.
		const memberOrg =
			reach.reach === "tenant" ? (scope.orgClerkId ?? null) : null;

		// Assignee filter BY ID (M7): the label names an agent of the caller's own
		// org (the operator org for the fleet master); a label naming no agent
		// there is an absence, answered with an empty success page.
		const assigneeId =
			args.assignedTo !== undefined
				? await assigneeIdForRead(ctx, scope, args.assignedTo)
				: undefined;
		if (args.assignedTo !== undefined && assigneeId === undefined) {
			return { page: [], isDone: true, continueCursor: "" };
		}

		// Select the most specific index available for the paginated scan.
		let baseQuery;
		if (assigneeId !== undefined) {
			// By assignee ID, for member and master alike. assigneeIdForRead has
			// already proved (member) that the ID is an agents row of the caller's
			// org; filterByOrgScope below drops any row whose orgId is not the
			// caller's. The page is ordered by (status, updatedAt) desc, or by
			// updatedAt desc once a status is pinned.
			const status = args.status;
			baseQuery =
				status !== undefined
					? ctx.db
							.query("tasks")
							.withIndex("by_assigneeId_status_updatedAt", (q) =>
								q.eq("assignedToId", assigneeId).eq("status", status),
							)
							.order("desc")
					: ctx.db
							.query("tasks")
							.withIndex("by_assigneeId_status_updatedAt", (q) =>
								q.eq("assignedToId", assigneeId),
							)
							.order("desc");
		} else if (memberOrg !== null) {
			const status = args.status;
			if (status !== undefined) {
				baseQuery = ctx.db
					.query("tasks")
					.withIndex("by_orgId_status_clerk_id", (q) =>
						q.eq("clerkOrgId", memberOrg).eq("status", status),
					)
					.order("desc");
			} else {
				baseQuery = ctx.db
					.query("tasks")
					.withIndex("by_orgId_clerk_id", (q) => q.eq("clerkOrgId", memberOrg))
					.order("desc");
			}
		} else if (args.status !== undefined) {
			const status = args.status;
			baseQuery = ctx.db
				.query("tasks")
				.withIndex("by_status", (q) => q.eq("status", status))
				.order("desc");
		} else {
			baseQuery = ctx.db.query("tasks").order("desc");
		}

		// By assignee ID the index carries no tenant field, and rows of one agent ID
		// can sit under another stamp (an unstamped fleet-owned row assigned to an
		// operator-org agent). The tenant gate therefore runs in the filter as well
		// as in the index range, so every non-final page is full.
		const scanned =
			rowFilter === undefined ? baseQuery : baseQuery.filter(rowFilter);
		const paginatedResult = await scanned.paginate(args.paginationOpts);

		return {
			page: (paginatedResult.page as TaskRow[]).map(withDeliverableDivergence),
			isDone: paginatedResult.isDone,
			continueCursor: paginatedResult.continueCursor,
		};
	},
});

/**
 * Is the agent a reassignment would hand a review task to the repo's OWN
 * orchestrator (the author side of the delivery)? Decided BY ID: the repo
 * mapping's owner label and the typed target are each resolved to an agents-row
 * ID within the task's own organisation (the operator org for a fleet-owned
 * row), and the two IDs are compared. A spelling of the same agent that differs
 * only in case, whitespace or Unicode form is the same ID; the same label held
 * by an agent of another organisation is a different one. A label that resolves
 * to no agent there is no owner, and the assignment is refused later by
 * `requireAssigneeId` (an assignee must be an agent of the task's org).
 */
async function assigneeIsRepoOwnerAgent(
	ctx: MutationCtx,
	task: Doc<"tasks">,
	assignee: string,
): Promise<boolean> {
	// A row with no organisation ID is the operator organisation's.
	const resolveInTaskOrg = actorIdResolver(
		ctx,
		task.clerkOrgId === undefined ? undefined : task.orgId,
		task.clerkOrgId,
	);
	const ownerId = await resolveInTaskOrg(
		(await repoOwner(ctx, task.reviewPrRepoFullName)) ?? undefined,
	);
	return ownerId !== undefined && ownerId === (await resolveInTaskOrg(assignee));
}

/**
 * A dependency the task's own organisation may name: the row exists AND carries
 * the same tenant stamp as the dependent (compared by ID, the operator org
 * counting as its own fleet). A row of another tenant is refused with the very
 * same words as a missing one, so the refusal says nothing about whether the id
 * exists elsewhere. The ONE check of every door that stores a dependency
 * (`appendDependencies`, the `dependsOn` replace of `update`, `create`).
 */
async function requireDependencyInTenant(
	ctx: MutationCtx,
	depId: Id<"tasks">,
	owner: OrgRef,
	operatorRef: OrgRef | undefined,
	payload: Record<string, unknown>,
	subject: string,
): Promise<void> {
	const dep = await ctx.db.get(depId);
	if (dep === null || !sameTenantStamp(orgRefOfRow({ clerkOrgId: dep.clerkOrgId }), owner, operatorRef)) {
		throw new ConvexError(
			`DEPENDENCY_NOT_FOUND: task ${depId} does not exist in ${subject} organisation — ${JSON.stringify({ ...payload, dependency: depId })}`,
		);
	}
}

/** Most task rows the mission all-done scan reads before it leaves the mission open. */
export const MISSION_OPEN_SCAN_CAP = 500;
/** Most ids one `addDependsOn` may carry. */
export const ADD_DEPENDENCIES_MAX_IDS = 100;
/** Most tasks the cycle walk may visit before the call is refused. */
export const DEPENDENCY_WALK_CAP = 500;

/**
 * The task's dependsOn with `incoming` appended: existing entries first, then
 * the new ids in the order given, deduplicated. Every NEW id must be a task of
 * the SAME organisation (another tenant's task is reported exactly as a missing
 * one), not the task itself, and must not (transitively) depend on the task.
 * All-or-nothing: the first bad id throws before anything is written.
 */
async function appendDependencies(
	ctx: MutationCtx,
	task: Doc<"tasks">,
	incoming: Array<Id<"tasks">>,
): Promise<Array<Id<"tasks">>> {
	if (incoming.length > ADD_DEPENDENCIES_MAX_IDS) {
		throw new ConvexError(
			`DEPENDENCY_LIST_TOO_LONG: ${incoming.length} ids given, at most ${ADD_DEPENDENCIES_MAX_IDS} per call — ${JSON.stringify({ taskId: task._id, max: ADD_DEPENDENCIES_MAX_IDS })}`,
		);
	}
	const existing = task.dependsOn ?? [];
	const operatorRef = await fleetOperatorRef(ctx.db);
	const seen = new Set<string>(existing);
	const added: Array<Id<"tasks">> = [];
	for (const depId of incoming) {
		if (seen.has(depId)) continue; // already present, or repeated in this call
		if (depId === task._id) {
			throw new ConvexError(
				`DEPENDENCY_SELF: task ${task._id} cannot depend on itself — ${JSON.stringify({ taskId: task._id })}`,
			);
		}
		await requireDependencyInTenant(
			ctx,
			depId,
			orgRefOfRow({ clerkOrgId: task.clerkOrgId }),
			operatorRef,
			{ taskId: task._id },
			"this task's",
		);
		seen.add(depId);
		added.push(depId);
	}
	if (added.length === 0) return existing;

	// No new dependency may (transitively) depend on this task.
	const visited = new Set<string>();
	const stack = [...added];
	while (stack.length > 0) {
		const current = stack.pop() as Id<"tasks">;
		if (visited.has(current)) continue;
		if (visited.size >= DEPENDENCY_WALK_CAP) {
			throw new ConvexError(
				`DEPENDENCY_GRAPH_TOO_LARGE: more than ${DEPENDENCY_WALK_CAP} tasks to walk for the cycle check — ${JSON.stringify({ taskId: task._id })}`,
			);
		}
		visited.add(current);
		const row = await ctx.db.get(current);
		for (const next of row?.dependsOn ?? []) {
			if (next === task._id) {
				throw new ConvexError(
					`DEPENDENCY_CYCLE: adding ${current} would make task ${task._id} wait on itself — ${JSON.stringify({ taskId: task._id, via: current })}`,
				);
			}
			stack.push(next);
		}
	}
	return [...existing, ...added];
}

// ─────────────────────────────────────────────────────────────────────────────
// update — partial update of any mutable task field
// ─────────────────────────────────────────────────────────────────────────────

export const update = mutation({
	args: {
		taskId: v.id("tasks"),
		callerOrchestrator: v.optional(creatorValidator),
		title: v.optional(v.string()),
		description: v.optional(v.string()),
		project: v.optional(v.string()),
		tags: v.optional(v.array(v.string())),
		assignedTo: v.optional(assigneeValidator),
		// The new assignee by AGENT ID (list_peers `agentId`), resolved in the
		// task's own org. Given beside `assignedTo` it alone decides.
		assignedToAgentId: v.optional(v.string()),
		priority: v.optional(priorityValidator),
		status: v.optional(statusValidator),
		missionId: v.optional(v.id("missions")),
		estimatedMinutes: v.optional(v.number()),
		actualMinutes: v.optional(v.number()),
		startedAt: v.optional(v.number()),
		completedAt: v.optional(v.number()),
		dueDate: v.optional(v.number()),
		// REPLACES the whole dependency list (an empty array clears it).
		dependsOn: v.optional(v.array(v.id("tasks"))),
		// APPENDS to the existing list: new ids land after the existing ones,
		// deduplicated, each validated (exists, same organisation, not the task
		// itself, no cycle). Mutually exclusive with `dependsOn`.
		addDependsOn: v.optional(v.array(v.id("tasks"))),
		completionNote: v.optional(v.string()),
		assignedToInstance: v.optional(v.string()),
		// Mandatory reason when status is being set to "cancelled" (Day 157).
		cancelReason: v.optional(v.string()),
		// What becomes of the live tasks that depend on this one when it is
		// cancelled: "unlink" removes this id from their dependsOn, "cancel"
		// cancels them too (convex/lib/dependents.ts). Required when such tasks
		// exist (DEPENDENTS_REQUIRE_DECISION); refused on any other update.
		dependentsAction: v.optional(dependentsActionValidator),
		// [P-T5] THE LOCK — see requireAgentCredentialMatch. `callerOrchestrator`
		// (the asserted actor) must equal the verifiedActor's identity.
		verifiedActor: v.optional(verifiedActorValidator),
		// The organisation the MCP transport VERIFIED for the caller. Believed from
		// the fleet service account ONLY (any other caller presenting it is
		// refused); when present the target task's orgId must equal it, else the
		// call is refused with no row changed (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
		verifiedPerson: v.optional(verifiedPersonValidator),
		// The artifact this task claims to deliver. Goes through the same
		// authorisation as every other field of this update; a change clears the
		// stale `deliverableState` and schedules a fresh reading.
		deliverable: v.optional(deliverableValidator),
		// Why a reassignment goes against the route of the task's stored repo (10+
		// chars). Excuses the assignee comparison only; recorded on the task.
		routeOverrideReason: v.optional(v.string()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("tasks:update", …) at mcp-server/src/tools.ts:4586,4950,5022, and from vantage-peers-dashboard components/tasks/task-detail-sheet.tsx:220 via useMutation(api.tasks.update), vantage-peers-dashboard components/tasks/task-queue-view.tsx:41 via useMutation(api.tasks.update) (measured: `git grep -nE "api\.tasks\.update\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 2 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		const {
			taskId,
			callerOrchestrator,
			cancelReason,
			dependentsAction,
			verifiedActor,
			verifiedPerson,
			verifiedOrg,
			assignedToAgentId,
			...fields
		} = args;
		const callerScope = await requireAuthenticatedCaller(
			ctx,
			callerOrchestrator,
			verifiedActor,
			{ proof: verifiedPerson, door: "tasks:update" },
			{ proof: verifiedOrg, door: "tasks:update" },
		);
		const actingName = actingNameOf(callerScope, callerOrchestrator);
		const verifiedOrgSlug = await resolveDoorVerifiedOrg(ctx, verifiedOrg, "tasks:update");
		const task = await ctx.db.get(taskId);
		if (task === null) {
			throw new ConvexError(
				`TASK_NOT_FOUND: Task ${taskId} not found — ${JSON.stringify({ taskId })}`,
			);
		}
		await assertRowInVerifiedOrg(ctx, task, verifiedOrgSlug, taskId, "tasks:update");
		// The assignee BY ID, resolved in the task's own org; it becomes the row's
		// label so every decision below reads the same string a name would carry.
		// A cross-organisation REASSIGN is refused, link or not (task
		// k17965eh23twqzsbjc8mjgfcmx8gpxmh, Pi ruling): an agent link admits a task
		// only at tasks:create. Moving a task between tenants is a tenant move, never
		// a side effect of reassigning, so the assignee is always resolved in the
		// task's own org (ORG_MISMATCH for an agent of another org). A caller of a
		// CLIENT organisation that holds a task of ANOTHER organisation (it created
		// it there through a link) may not re-assign it at all.
		if (
			(assignedToAgentId !== undefined || fields.assignedTo !== undefined) &&
			callerScope.callerActorOrg !== undefined &&
			(task.orgId !== undefined || task.clerkOrgId !== undefined)
		) {
			const actorMapping = await lookupOrgMapping(ctx, callerScope.callerActorOrg);
			if (
				actorMapping?.orgKind !== "operator" &&
				!sameOrg({ id: actorMapping?.clerkOrgId }, { id: task.clerkOrgId })
			) {
				throw assigneeNotInOrgRefusal(
					assignedToAgentId ?? String(fields.assignedTo),
					callerScope.callerActorOrg,
					"tasks:update",
				);
			}
		}
		const assigneeById =
			assignedToAgentId === undefined
				? undefined
				: await resolveAgentIdArg(ctx, {
						orgSlug: await actorOrgFor(
							ctx.db,
							task.clerkOrgId === undefined ? undefined : task.orgId,
						),
						agentId: assignedToAgentId,
						field: "assignedToAgentId",
						door: "tasks:update",
						// The row's own stamp: its slug label may since have been taken over.
						...(task.orgId !== undefined && task.clerkOrgId !== undefined
							? { orgClerkId: task.clerkOrgId }
							: {}),
					});
		if (assigneeById !== undefined) fields.assignedTo = assigneeById.name;
		// System-review reassignment grant (k17b5btg6cr9t9824tndte3w2s8fmzx1): an
		// automation review task (origin "automation" + isReviewTask: system-created, only createOrUpdateReviewTask writes both) has no human
		// creator, so nobody could move it off a stopped reviewer. The coordinator
		// (taskClosureConfig "reviewCoordinators") or the repo's owner orchestrator
		// may change ONLY assignedTo (and its instance pin) on such a row. Every
		// other task, every other field, every other caller: unchanged.
		const nonReassignFields = Object.entries(fields).filter(
			([k, val]) => val !== undefined && k !== "assignedTo" && k !== "assignedToInstance",
		);
		const reviewReassignGranted =
			actingName !== undefined &&
			task.origin === "automation" &&
			task.isReviewTask === true &&
			fields.assignedTo !== undefined &&
			nonReassignFields.length === 0 &&
			(await mayReassignReviewTask(
				ctx,
				callerScope.callerActorId,
				task.reviewPrRepoFullName,
			));
		// A delivery is never reviewed by its author: the grant refuses a target
		// equal to the repo's own orchestrator, for every caller (coordinator
		// included). The row's own creator/assignee keep the ordinary path.
		if (
			reviewReassignGranted &&
			fields.assignedTo !== undefined &&
			callerScope.callerActorId !== task.assignedToId &&
			callerScope.callerActorId !== task.createdById &&
			(await assigneeIsRepoOwnerAgent(ctx, task, fields.assignedTo))
		) {
			throw new ConvexError(
				`RBAC_DENIED: ${actingName} may not assign review task ${taskId} to ${fields.assignedTo} — it is the repo's own orchestrator (the author); a delivery is never reviewed by its author — ${JSON.stringify({ caller: actingName, taskId, assignedTo: fields.assignedTo })}`,
			);
		}
		// Automation-task cancel grant (k17d351cphxtad91yqeqrhmhqx8fnktg): an
		// automation-minted task has no station creator, so none could cancel
		// it. A caller listed under taskClosureConfig "automationTaskCancellers"
		// may set status="cancelled" WITH a non-empty cancelReason on such a row
		// and change nothing else. Key absent/empty -> refused, as before.
		const nonCancelFields = Object.entries(fields).filter(
			([k, val]) => val !== undefined && k !== "status",
		);
		const automationCancelGranted =
			actingName !== undefined &&
			isAutomationOrigin(task.origin) &&
			fields.status === "cancelled" &&
			cancelReason !== undefined &&
			cancelReason.trim() !== "" &&
			nonCancelFields.length === 0 &&
			(await mayCancelAutomationTask(ctx, actingName));
		// Coordinator cancel grant (k17aqj7r1y9vy9tgbgrga422qh8mwt6s): an agent
		// listed BY ID under "taskCancelCoordinators" may cancel an open task of its
		// own organisation. `callerLabel` is set only on a call proven by ID, so an
		// asserted name earns nothing. Read once; each dependent reuses it below.
		const coordinatorOrgId =
			fields.status === "cancelled" && callerScope.callerLabel !== undefined
				? await cancelCoordinatorOrg(ctx, callerScope.callerActorId)
				: null;
		const coordinatorCancelGranted =
			nonCancelFields.length === 0 &&
			coordinatorMayCancel(coordinatorOrgId, task);
		const memberActor = await authorizeTaskActor(ctx, task, actingName, taskId, callerScope, "tasks:update", {
			reviewReassignGranted:
				reviewReassignGranted ||
				automationCancelGranted ||
				coordinatorCancelGranted,
		});

		// An ASSIGNMENT target is not an asserted caller name, so the caller
		// lock above does not cover it: without this, the cross-org assignment
		// `create` refuses is one `update` call away. Same helper, same rule
		// (roster-only, "*" admits nobody for a member, master unchanged).
		if (fields.assignedTo !== undefined) {
			requireOrchestratorOnRoster(callerScope, fields.assignedTo, "tasks:update", "assignee");
			if (assigneeById === undefined) {
				await recordNameOnlyCall(ctx, "tasks:update:assignedTo");
			}
		}

		// An update that omits `project` leaves it untouched (legacy rows without
		// one keep working); one that SETS it must set a real value. Checked after
		// authorisation, so a refused caller learns nothing about the rule.
		if (fields.project !== undefined) {
			fields.project = requireProject(fields.project, "tasks:update");
		}
		// The route override, validated and trimmed before it can be recorded.
		const routeOverride = validRouteOverride(fields.routeOverrideReason, "tasks:update");
		if (routeOverride !== undefined) fields.routeOverrideReason = routeOverride;

		// A parked task leaves "parked" only through tasks:unpark, the explicit
		// decision; update_task cannot move it back to todo. Judged after
		// authorisation, so a refused caller learns nothing about the row.
		if (task.status === "parked" && fields.status === "todo") {
			throw new ConvexError(
				`TASK_PARKED_USE_UNPARK: task ${taskId} is parked — update_task cannot set it to "todo". Use unpark_task (tasks:unpark), the explicit decision that it should be worked now — ${JSON.stringify({ code: "TASK_PARKED_USE_UNPARK", taskId, use: "unpark" })}`,
			);
		}
		// A backlog marker cannot be stored as todo. Judged on the row AS IT WILL BE
		// STORED, and only when this call sets status todo or rewrites the title or
		// description: an unrelated edit of a legacy row is not refused for text it did
		// not touch (the park migration moves those).
		const effectiveStatus = fields.status ?? task.status;
		if (
			effectiveStatus === "todo" &&
			(fields.status === "todo" ||
				fields.title !== undefined ||
				fields.description !== undefined)
		) {
			await requireNoBacklogMarkerAsTodo(ctx, {
				status: effectiveStatus,
				title: fields.title ?? task.title,
				description: fields.description ?? task.description,
				door: "tasks:update",
			});
		}

		// A mission of THIS task's organisation, judged after authorisation so a
		// refused caller learns nothing about the mission. A link already stored is
		// not re-judged: only a `missionId` named by this call is.
		if (
			fields.missionId !== undefined &&
			!(callerScope.isMaster && verifiedOrgSlug === undefined)
		) {
			await requireMissionInTenant(ctx, {
				missionId: fields.missionId,
				rowTenant: orgRefOfRow({ clerkOrgId: task.clerkOrgId }),
				operatorRef: await fleetOperatorRef(ctx.db),
				door: "tasks:update",
			});
		}

		// Build patch object with only provided fields
		const patch: Record<string, any> = { updatedAt: Date.now() };
		for (const [key, value] of Object.entries(fields)) {
			if (value !== undefined) {
				patch[key] = value;
			}
		}
		if (memberActor !== undefined) patch.lastActedBy = memberActor;

		// addDependsOn APPENDS; it is validated AFTER authorisation (a refused
		// caller learns nothing about other rows). The raw arg is never stored.
		delete patch.addDependsOn;
		if (fields.addDependsOn !== undefined) {
			if (fields.dependsOn !== undefined) {
				throw new ConvexError(
					`DEPENDENCY_MODE_AMBIGUOUS: dependsOn REPLACES the list and addDependsOn APPENDS to it; send one of them — ${JSON.stringify({ taskId })}`,
				);
			}
			patch.dependsOn = await appendDependencies(ctx, task, fields.addDependsOn);
		}

		// dependsOn REPLACES the list: every id it adds must be a task of THIS
		// task's organisation (exists, same tenant), judged after authorisation like
		// addDependsOn. Ids the row already holds are not re-judged (a legacy row's
		// own list is read masked by tasks:start).
		if (fields.dependsOn !== undefined) {
			const held = new Set<string>(task.dependsOn ?? []);
			const operatorRef = await fleetOperatorRef(ctx.db);
			for (const depId of new Set(fields.dependsOn)) {
				if (held.has(depId)) continue;
				await requireDependencyInTenant(
					ctx,
					depId,
					orgRefOfRow({ clerkOrgId: task.clerkOrgId }),
					operatorRef,
					{ taskId },
					"this task's",
				);
			}
		}

		// The deliverable: validated AFTER authorisation (a refused caller learns
		// nothing about the value's shape). A value identical to the stored one is
		// a no-op: no stale-state reset, no new job.
		let resolveDeliverable: { pkg: string; export: string } | undefined;
		if (fields.deliverable !== undefined) {
			const problem = deliverableProblem(fields.deliverable);
			if (problem !== null) {
				throw new ConvexError(
					`INVALID_DELIVERABLE: ${problem} — ${JSON.stringify({ taskId, door: "tasks:update" })}`,
				);
			}
			if (sameDeliverable(fields.deliverable, task.deliverable)) {
				delete patch.deliverable;
			} else {
				// undefined in a patch removes the field: the previous artifact's
				// reading must never sit beside the new claim.
				patch.deliverableState = undefined;
				resolveDeliverable = fields.deliverable;
			}
		}

		// Reviewer-reclaim (k17e1ar4s7pspb0rs74ms25hmd8dhv01) — whenever
		// assignedTo CHANGES, capture the OLD (pre-change) value into
		// lastAssignedTo in the SAME patch. This is the field
		// assertTaskCallerAuthorized's reclaim branch reads; it is written
		// unconditionally on every reassignment (review task or not) so the
		// gate can decide review-tasks-only scoping at read time.
		if (patch.assignedTo !== undefined && patch.assignedTo !== task.assignedTo) {
			patch.lastAssignedTo = task.assignedTo;
			// R-53: the same reassignment BY ID, resolved within the task's own org.
			// A name that resolves to no agents row clears the stale ID (patch with
			// undefined removes the field) rather than leaving the previous
			// assignee's ID beside the new name.
			patch.assignedToId =
				assigneeById?._id ??
				(await requireAssigneeId(
					ctx,
					task.clerkOrgId === undefined ? undefined : task.orgId,
					patch.assignedTo,
					"tasks:update",
					task.clerkOrgId,
				));
			patch.lastAssignedToId = task.assignedToId;
		}

		// Day 159 — the anonymous-block gate must live at the STATUS boundary,
		// not the verb. `blockTask` refuses an anonymous block, but `update`
		// accepts `status: statusValidator` (which includes "blocked") with no
		// verification — a second, ungated door to the exact defect blockTask
		// exists to close. Refuse here and redirect to block_task.
		if (patch.status === "blocked") {
			throw new ConvexError(
				`BLOCK_VIA_UPDATE_REFUSED: setting status="blocked" through update_task is refused — a block must name the task charged to lift it. Use block_task with blockedOnTaskId=<live task owned by someone else>, or a "# blocked-on-nobody: <reason>" marker for a genuinely ownerless obstacle — ${JSON.stringify({ taskId })}`,
			);
		}

		// T1 — the same ungated-door defect, terminal side. `update` accepts
		// `status: statusValidator` (which now includes "failed") with no
		// verification — a second door to exactly the "closer picks between
		// finished and failed" defect `failTask` exists to close (Pi: "a
		// closer who can pick between finished and failed will pick finished
		// — that is what an enum with two plausible values does to anyone in
		// a hurry"). Refuse here and redirect to fail_task, the same shape as
		// BLOCK_VIA_UPDATE_REFUSED above.
		if (patch.status === "failed") {
			throw new ConvexError(
				`FAILED_VIA_UPDATE_REFUSED: setting status="failed" through update_task is refused — recording a failure requires fail_task with a failureNote describing how the work ended. Use fail_task, or complete_task if the work in fact succeeded — ${JSON.stringify({ taskId })}`,
			);
		}

		// Day 157 — cancelled is a terminal status, settable by the task's CREATOR
		// or its ASSIGNEE, by agent ID (isCreatorOrAssignee; operator decision of
		// 2026-12-27), or by one of the two listed grants above, and requires a
		// non-empty reason. deleteTask stays creator-only: a cancel never deletes data.
		if (dependentsAction !== undefined && patch.status !== "cancelled") {
			throw new ConvexError(
				`DEPENDENTS_ACTION_NOT_APPLICABLE: dependentsAction was provided but this call does not cancel task ${taskId} — pass status="cancelled" with it, or omit dependentsAction — ${JSON.stringify({ taskId })}`,
			);
		}
		if (patch.status === "cancelled") {
			// MAJOR #4 (convex-reviewer REVISE) — a task already closed as "done"
			// carries a billable completedAt/actualMinutes. Flipping it to
			// cancelled would silently erode billingSummaryByProject while
			// keeping the stale timestamps. Done is a terminal state; it cannot
			// be re-terminated as cancelled.
			if (task.status === "done") {
				throw new ConvexError(
					`CANNOT_CANCEL_DONE: task ${taskId} is already done — a completed task cannot be cancelled — ${JSON.stringify({ taskId })}`,
				);
			}
			if (memberActor !== undefined) {
				// HUMAN path: cancelling is terminal like delete — org:admin only.
				await resolveHumanActor(ctx, callerScope, {
					door: "tasks:update",
					adminOnly: true,
				});
			} else if (
				!automationCancelGranted &&
				!coordinatorCancelGranted &&
				!isFleetSystemCaller(callerScope, actingName) &&
				!isCreatorOrAssignee(task, callerScope)
			) {
				throw new ConvexError(
					`RBAC_DENIED: Only ${task.createdBy} (creator), ${task.assignedTo} (assignee), a listed task coordinator or system can cancel task ${taskId} — ${JSON.stringify({ caller: actingName, creator: task.createdBy, assignee: task.assignedTo, taskId })}`,
				);
			}
			if (!cancelReason || cancelReason.trim() === "") {
				throw new ConvexError(
					`CANCEL_REASON_REQUIRED: cancelReason is required to cancel task ${taskId} — ${JSON.stringify({ taskId })}`,
				);
			}
			patch.cancelledBy = memberActor ?? actingName;
			// R-53: the canceller BY ID, within the task's own org (a person is
			// its own "user:<subject>" ID). Unresolvable stays unset.
			patch.cancelledById = memberActor ?? callerScope.callerActorId;
			patch.cancelReason = cancelReason;
			// Task k174cre4s9jrzyabadtm7t4nax8k7dhr — a task others wait on is not
			// retired silently: its live dependents would never become startable.
			// Refuses (DEPENDENTS_REQUIRE_DECISION) unless dependentsAction says what
			// happens to them; the refusal rolls the whole transaction back.
			const mayRetire = (dep: Doc<"tasks">): boolean =>
				memberActor !== undefined ||
				isFleetSystemCaller(callerScope, actingName) ||
				isCreatorOrAssignee(dep, callerScope) ||
				coordinatorMayCancel(coordinatorOrgId, dep);
			await settleDependents(ctx, {
				door: "tasks:update",
				parent: task,
				action: dependentsAction,
				outcome: "cancelled",
				reason: cancelReason,
				now: Date.now(),
				canCancel: mayRetire,
				canUnlink: (dep) =>
					mayRetire(dep) ||
					mayEditDependentAsActor(dep, callerOrchestrator, callerScope),
				cancelledBy: patch.cancelledBy,
				cancelledById: patch.cancelledById,
			});
		} else if (cancelReason !== undefined) {
			// MINOR #6 (convex-reviewer REVISE) — cancelReason must never be
			// silently dropped. If the task is already cancelled and this call
			// isn't changing status away from it, persist the updated reason.
			// Otherwise (task isn't cancelled and this call isn't cancelling
			// it), refuse rather than accept-and-discard the field.
			if (task.status === "cancelled") {
				patch.cancelReason = cancelReason;
			} else {
				throw new ConvexError(
					`CANCEL_REASON_NOT_APPLICABLE: cancelReason was provided but task ${taskId} is not being cancelled and is not already cancelled (status="${task.status}") — pass status="cancelled" to cancel, or omit cancelReason — ${JSON.stringify({ taskId, status: task.status })}`,
				);
			}
		}

		// "done" closes below via the gate; every other exit needs it here,
		// or start refuses the row forever.
		if (patch.status !== undefined && patch.status !== "done") {
			const closedSegments = closeTrailingSegmentOnExit(
				task,
				task.status,
				patch.status,
				patch.updatedAt as number,
			);
			if (closedSegments !== undefined) {
				patch.workSegments = closedSegments;
			}
		}

		// Day 130 closure gate — `update` is a second path that can also
		// transition status to "done" (e.g. generic MCP update_task call).
		// Gate it the same way as `complete` so billable-project closures
		// can't bypass the machine-timestamp requirement via this path.
		if (patch.status === "done") {
			const now = Date.now();
			const { actualMinutes, durationSource, closedSegments } = await enforceClosureGate(
				ctx,
				task,
				patch.completionNote ?? task.completionNote,
				now,
			);
			if (patch.completedAt === undefined) {
				patch.completedAt = now;
			}
			if (actualMinutes !== undefined && patch.actualMinutes === undefined) {
				patch.actualMinutes = actualMinutes;
			}
			if (durationSource !== undefined) {
				patch.durationSource = durationSource;
			}
			if (closedSegments !== undefined) {
				patch.workSegments = closedSegments;
			}
			// T1 — hardcoded, not read from args: `update` has no
			// `completionOutcome` arg, so there is nothing for a caller to
			// pick here either. Keeps every "done" row consistent with
			// `complete`, which does the same.
			patch.completionOutcome = "succeeded";
		}

		// The task leaves its assignee's queue when it changes hands or closes
		// (done / cancelled / failed): the rank belongs to (assignee, queue) and
		// must not follow the task. Patching undefined removes the field.
		if (
			task.queueRank !== undefined &&
			((patch.assignedTo !== undefined && patch.assignedTo !== task.assignedTo) ||
				patch.status === "done" ||
				patch.status === "cancelled" ||
				patch.status === "failed" ||
				patch.status === "parked")
		) {
			patch.queueRank = undefined;
		}

		await ctx.db.patch(taskId, patch);
		// dependency edges follow dependsOn (replace and append both land in `patch.dependsOn`)
		if (patch.dependsOn !== undefined) await syncEdgesDeferred(ctx, taskId, patch.dependsOn);
		// A reassignment is judged against the route of the task's STORED repo, in the
		// same transaction: a refusal rolls the patch back. A task with no stored repo
		// (a row from before it was stored) is not judged; an org that did not adopt
		// routing is not read (lib/taskRouting.ts).
		if (
			task.repo !== undefined &&
			patch.assignedTo !== undefined &&
			patch.assignedTo !== task.assignedTo
		) {
			await requireTaskRoutedAsDeclared(ctx, {
				door: "tasks:update",
				repo: task.repo,
				taskId,
				isReview: task.isReviewTask === true,
				// The organisation's CURRENT label, read by its ID; a row with no ID
				// is routed as the operator organisation's.
				tenant:
					task.clerkOrgId === undefined
						? undefined
						: ((await lookupOrgMapping(ctx, { clerkOrgId: task.clerkOrgId }))
								?.clerkOrgSlug ?? task.orgId),
				clerkOrgId: task.clerkOrgId,
				overridden: routeOverride !== undefined,
				reassignment: true,
			});
		}

		if (resolveDeliverable !== undefined) {
			await ctx.scheduler.runAfter(0, internal.taskDeliverable.resolveTaskDeliverable, {
				taskId,
				pkg: resolveDeliverable.pkg,
				export: resolveDeliverable.export,
			});
		}

		if (patch.status === "done") {
			await unblockWaitersOn(ctx, taskId, patch.completedAt ?? Date.now());
		}

		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// unpark — the ONLY way a parked task returns to todo. An identity-bound door, the
// shape of `reorderQueue`: the caller is the principal the package resolves from the
// verified session (a person, who must administer the organisation) or from the
// transport's `verifiedActor` claim (an agent, judged by ID); no name is argued and
// no organisation is taken from an argument. Admitted: the task's creator
// BY AGENT ID, the fleet principal, or an organisation admin person. The
// backlog-marker check does not apply: unparking is the explicit decision that the
// task should be worked now. Records unparkedAt, unparkedBy (the resolved agent's
// label) and unparkedById (its ID).
// ─────────────────────────────────────────────────────────────────────────────

export const unpark = mutation({
	args: {
		taskId: v.id("tasks"),
		// An AGENT caller: the claim the MCP transport verified, judged by the package
		// against the fleet service account. Absent = a signed-in person.
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("tasks:unpark", …) (imperative); the dashboard has no unpark control. The AUTH_REQUIRED/RBAC_DENIED throw is a refusal the MCP layer catches, never a render crash.
		const door = "tasks:unpark";
		// WHO: an agent is resolved by the package from the transport and the service
		// account's claim; a person from the verified session, who must administer
		// the organisation. Neither takes an organisation from an argument.
		let principal: ActingPrincipal;
		if (args.verifiedActor === undefined) {
			const caller = await resolveSessionCaller(ctx, door);
			const admin = assertOrgAdmin(caller.principal, caller.org.id, {
				adminRoles: ORG_ADMIN_ROLES,
				door: door,
			});
			if (!admin.ok) throw refusalError(admin.refusal);
			principal = caller.principal;
		} else {
			const agentId = args.verifiedActor.agentId;
			const stamped = (await ctx.db.get(agentId))?.clerkOrgId;
			const writer = await resolveAgentWriterFromIdentity(
				ctx.auth,
				{ verifiedActor: stamped === undefined ? null : { agentId, orgId: stamped } },
				{
					principalLookups: orgByIdPrincipalLookups(ctx),
					orgLookups: orgByIdLookups(ctx),
					serviceAccountLookups: serviceAccountIdentityLookups(ctx),
				},
				{ door },
			);
			if (!writer.ok) throw refusalError(writer.refusal);
			principal = writer.principal;
		}

		// The task, read by ID and judged against the principal's organisation by the
		// package: another organisation's task is REFUSED naming the task, never
		// unparked and never reported as absent; a task that does not exist is
		// TASK_NOT_FOUND.
		const task = await loadTaskOfPrincipalOrg(ctx, principal, args.taskId, door);

		// A claimless call (the fleet service account with no verifiedActor) resolves no
		// organisation in the session branch above and is refused there, as at reorderQueue.
		// The task's stored tenant must be the principal's own before anything is written
		// (same guard as the reorderQueue patch, reading the row's own orgId and clerkOrgId: a row
		// stamped with no tenant is nobody's).
		const stored = await ctx.db.get(args.taskId);
		if (
			stored === null ||
			(stored.orgId === undefined && stored.clerkOrgId === undefined) ||
			!sameOrg({ id: stored.clerkOrgId }, { id: principal.orgId })
		) {
			throw rbacDenied(
				door,
				"unpark-task-other-organisation",
				`task ${args.taskId} belongs to another organisation`,
			);
		}
		// WHAT: the task's CREATOR, compared BY AGENT ID, releases it: a parked task is
		// released by whoever set it aside, never by the assignee working its own
		// backlog. An administrator person was admitted above; the fleet principal is
		// the package's verdict.
		if (
			args.verifiedActor !== undefined &&
			principal.kind !== "fleet" &&
			task.createdById !== principal.principalId
		) {
			throw rbacDenied(
				door,
				"unpark-not-creator",
				`caller is not the creator of task ${args.taskId}; only the creator, an organisation admin or the fleet releases a parked task`,
			);
		}
		if (task.status !== "parked") {
			throw new ConvexError(
				`TASK_NOT_PARKED: task ${args.taskId} is "${task.status}", not parked — only a parked task can be unparked — ${JSON.stringify({ code: "TASK_NOT_PARKED", taskId: args.taskId, status: task.status })}`,
			);
		}
		const actorRow =
			args.verifiedActor === undefined ? null : await ctx.db.get(args.verifiedActor.agentId);
		const now = Date.now();
		await ctx.db.patch(stored._id, {
			status: "todo",
			unparkedAt: now,
			unparkedBy: actorRow?.name ?? principal.principalId,
			unparkedById: principal.principalId,
			updatedAt: now,
		});
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// reorderQueue / nextForAssignee — the explicit per-assignee task queue
// (task k174gp4nejkdmh4wt6zb7tgy1x8jvhpc). Additive: a caller that never ranks
// sees today's order everywhere.
//
// reorderQueue is a FULL REPLACEMENT of one assignee's queue: the listed tasks get
// queueRank 1..N in the order given, and every other open task of that assignee in
// the same organisation loses its rank. Authority is decided in lib/taskQueue.ts
// (assignee, listed queue coordinator, or org admin) from the verified principal
// and the live organisation mapping; the whole call is validated before the first
// write, so a refusal changes nothing.
// ─────────────────────────────────────────────────────────────────────────────

const reorderQueueSummaryValidator = v.object({
	ranked: v.number(),
	cleared: v.number(),
});

export const reorderQueue = mutation({
	args: {
		// The assignee, by its `agents` row ID (list_peers `agentId`): a name never
		// selects a queue.
		assignedToAgentId: v.id("agents"),
		// The new queue, first = next. At most QUEUE_MAX_TASKS, no repeats; [] clears it.
		taskIds: v.array(v.id("tasks")),
		// An AGENT caller: the claim the MCP transport verified, judged by the package
		// against the fleet service account. Absent = a signed-in person.
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: reorderQueueSummaryValidator,
	handler: async (ctx, args) => {
		// write-contract: imperative, never a render — the MCP tool for queue order ships in a later task; today's caller is vantage-peers-dashboard components/tasks/use-queue-reorder.ts:14 via useMutation(api.tasks.reorderQueue) (measured: `git grep -nE "api\.tasks\.reorderQueue\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		const door = "tasks:reorderQueue";
		// WHO: an agent is resolved by the package from the transport and the service
		// account's claim; a person from the verified session, who must administer
		// the organisation. Neither takes an organisation from an argument.
		let principal: ActingPrincipal;
		if (args.verifiedActor === undefined) {
			const caller = await resolveSessionCaller(ctx, door);
			const admin = assertOrgAdmin(caller.principal, caller.org.id, {
				adminRoles: ORG_ADMIN_ROLES,
				door: door,
			});
			if (!admin.ok) throw refusalError(admin.refusal);
			principal = caller.principal;
		} else {
			const agentId = args.verifiedActor.agentId;
			const stamped = (await ctx.db.get(agentId))?.clerkOrgId;
			const writer = await resolveAgentWriterFromIdentity(
				ctx.auth,
				{ verifiedActor: stamped === undefined ? null : { agentId, orgId: stamped } },
				{
					principalLookups: orgByIdPrincipalLookups(ctx),
					orgLookups: orgByIdLookups(ctx),
					serviceAccountLookups: serviceAccountIdentityLookups(ctx),
				},
				{ door },
			);
			if (!writer.ok) throw refusalError(writer.refusal);
			principal = writer.principal;
		}

		if (args.taskIds.length > QUEUE_MAX_TASKS) {
			throw queueRefusal(
				"QUEUE_TOO_LONG",
				null,
				`${args.taskIds.length} tasks given, at most ${QUEUE_MAX_TASKS} per call`,
			);
		}

		// The assignee's row, read by ID; another organisation's agent is REFUSED
		// by the package's target check, never reported as absent.
		const assignee = await loadAgentOfPrincipalOrg(ctx, principal, args.assignedToAgentId, door);
		if (assignee === null) {
			throw queueRefusal(
				"QUEUE_ASSIGNEE_NOT_AGENT",
				null,
				"the assignee is not an agent of this organisation; only an agent's queue can be reordered",
			);
		}

		// WHAT: an agent reorders its own queue, or the queue of anyone when the
		// organisation lists it (read live from `queue_coordinators` by the principal's own
		// organisation ID). An administrator person was admitted above.
		const callerAgentId = args.verifiedActor?.agentId;
		if (callerAgentId !== undefined && callerAgentId !== assignee._id) {
			const entry = await ctx.db
				.query("queue_coordinators")
				.withIndex("by_agent", (q) => q.eq("agentId", callerAgentId))
				.take(8);
			const listed = entry.some((row) => sameOrg({ id: row.clerkOrgId }, { id: principal.orgId }));
			if (!listed) {
				throw rbacDenied(
					door,
					"queue-not-assignee-or-coordinator",
					"caller is neither the assignee of this queue, a queue coordinator of its organisation, nor an org admin",
				);
			}
		}

		// Every listed task is read, judged against the principal's organisation by the
		// package, checked for assignee and status, and ranked. A refusal anywhere
		// rolls the whole mutation back: nothing is half-written.
		const listed = new Set<string>();
		let position = 0;
		for (const taskId of args.taskIds) {
			if (listed.has(taskId)) {
				throw queueRefusal("QUEUE_TASK_DUPLICATE", taskId, `task ${taskId} is listed more than once`);
			}
			listed.add(taskId);
			const task = await loadTaskOfPrincipalOrg(ctx, principal, taskId, door);
			if (task.assignedToId !== assignee._id) {
				throw queueRefusal(
					"QUEUE_TASK_NOT_ASSIGNED",
					taskId,
					`task ${taskId} is not assigned to this assignee`,
				);
			}
			if (!(OPEN_QUEUE_STATUSES as readonly string[]).includes(task.status)) {
				throw queueRefusal(
					"QUEUE_TASK_NOT_OPEN",
					taskId,
					`task ${taskId} is ${task.status}; only an open task (todo, in_progress, review, blocked) is queued`,
				);
			}
			position += 1;
			if (task.queueRank !== position) await ctx.db.patch(task._id, { queueRank: position });
		}

		// Every OTHER open task of the assignee in this organisation that still holds a rank.
		let cleared = 0;
		for (const status of OPEN_QUEUE_STATUSES) {
			const rows = await ctx.db
				.query("tasks")
				.withIndex("by_assigneeId_status", (q) =>
					q.eq("assignedToId", assignee._id).eq("status", status),
				)
				.take(TASK_LIST_SCAN_CAP + 1);
			if (rows.length > TASK_LIST_SCAN_CAP) {
				throw queueRefusal(
					"QUEUE_TOO_LARGE",
					null,
					`this assignee holds more than ${TASK_LIST_SCAN_CAP} ${status} tasks; nothing was changed`,
				);
			}
			for (const row of rows) {
				if (row.queueRank === undefined || listed.has(row._id)) continue;
				// A row stamped with no tenant at all is nobody's to touch; any other row is
				// touched only when its permanent organisation ID is the principal's own.
				if (row.orgId === undefined && row.clerkOrgId === undefined) continue;
				if (!sameOrg({ id: row.clerkOrgId }, { id: principal.orgId })) continue;
				await ctx.db.patch(row._id, { queueRank: undefined });
				cleared += 1;
			}
		}
		return { ranked: position, cleared };
	},
});

// returns-projection: tasks:nextForAssignee returns the one task to take next as a compact row (identity, title, description, status, priority, assignee, mission, rank) — the full task document is fetched via tasks.get
const nextTaskValidator = v.object({
	_id: v.id("tasks"),
	_creationTime: v.number(),
	title: v.string(),
	description: v.optional(v.string()),
	status: statusValidator,
	priority: priorityValidator,
	assignedTo: assigneeValidator,
	missionId: v.optional(v.id("missions")),
	deliverableDivergence: v.optional(deliverableDivergenceValidator),
	queueRank: v.optional(v.number()),
});

/**
 * The next task an assignee should take: among its todo tasks the caller may see,
 * the first in queue order (ranked by rank, then unranked by priority and age)
 * whose dependsOn are ALL done. A dependency that no longer exists is not done: the
 * task is skipped, never handed out on a prerequisite nobody can show finished.
 * Same tenant gate and scope as `tasks:list`.
 */
export const nextForAssignee = query({
	args: {
		assignedTo: v.optional(assigneeValidator),
		assignedToAgentId: v.optional(v.string()),
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({ found: v.boolean(), task: v.optional(nextTaskValidator) }),
	handler: async (ctx, args) => {
		const door = "tasks:nextForAssignee";
		// No subscriber exists for this read (a new door), so a refused caller is
		// RAISED at — anonymous and signed-in-without-organisation alike — never
		// answered with the bytes of an absence.
		const transportScope = await withOrgScope(ctx);
		// R-5: the caller is resolved from the verified credential before any claim is
		// read; an unresolved caller (no credential) is refused here by RAISING.
		requireResolvedCaller(transportScope, door);
		await requireClaimedCaller(
			ctx,
			transportScope,
			{ verifiedActor: args.verifiedActor, verifiedOrg: args.verifiedOrg },
			door,
		);
		const scope = await resolveVerifiedOrgScope(ctx, transportScope, args.verifiedOrg, door);
		requireScope(scope, "view-own-tasks");
		if (args.assignedTo === undefined && args.assignedToAgentId === undefined) {
			throw queueRefusal(
				"QUEUE_ASSIGNEE_REQUIRED",
				null,
				"name the assignee: assignedTo (a name) or assignedToAgentId (an agent ID)",
			);
		}
		const assigneeId =
			args.assignedToAgentId !== undefined
				? await assigneeIdFromAgentIdForRead(ctx, scope, args.assignedToAgentId, "assignedToAgentId", door)
				: await assigneeIdForRead(ctx, scope, args.assignedTo as string);
		if (assigneeId === undefined) return { found: false };

		const rows = await ctx.db
			.query("tasks")
			.withIndex("by_assigneeId_status", (q) =>
				q.eq("assignedToId", assigneeId).eq("status", "todo"),
			)
			.take(TASK_LIST_SCAN_CAP + 1);
		if (rows.length > TASK_LIST_SCAN_CAP) {
			throw queueRefusal(
				"QUEUE_TOO_LARGE",
				null,
				`this assignee holds more than ${TASK_LIST_SCAN_CAP} todo tasks; narrow the queue before asking for the next one`,
			);
		}
		const visible = rows.filter((row) => isRowVisibleToScope(scope, row));
		const row = await firstReadyInQueue(ctx, visible);
		if (row !== undefined) {
			return {
				found: true,
				task: {
					_id: row._id,
					_creationTime: row._creationTime,
					title: row.title,
					status: row.status,
					priority: row.priority,
					assignedTo: row.assignedTo,
					...(row.description !== undefined ? { description: row.description } : {}),
					...(row.missionId !== undefined ? { missionId: row.missionId } : {}),
					...(row.queueRank !== undefined ? { queueRank: row.queueRank } : {}),
					...(deliverableDivergenceOf(row) !== undefined
						? { deliverableDivergence: "delivered-but-open" as const }
						: {}),
				},
			};
		}
		return { found: false };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// attachReviewArtifact — task k1798y530ytkgsd7259nj2heb58cszv4. ONE narrow
// server-side permission, deliberately carved OUT of `update`'s ownership
// gate rather than added to it: the AUTHOR of an artifact (e.g. a PR) may
// attach that artifact's REFERENCE to an existing review task it neither
// created nor owns — without gaining any other write on the task.
//
// `update` is unchanged: every other field (assignee, status, criteria,
// cancel) still routes through assertTaskCallerAuthorized, so the same
// non-owner caller attempting a reassign/rewrite/close via `update` is
// refused exactly as before this mutation existed. This mutation touches
// ONLY reviewArtifactRef and reviewArtifactAttachedBy — no other field is
// writable through it.
//
// Two refusals, both consulted INSIDE the mutation (never a post-hoc filter):
//   - callerOrchestrator omitted → RBAC_DENIED, same shape as
//     assertTaskCallerAuthorized (omission refuses, never bypasses).
//   - a ref already attached by a DIFFERENT orchestrator →
//     REVIEW_ARTIFACT_ALREADY_ATTACHED (first-writer wins; a caller who is
//     not the original attacher attaches nothing over it). The SAME
//     orchestrator re-attaching (e.g. an updated PR URL) is allowed.
// ─────────────────────────────────────────────────────────────────────────────

export const attachReviewArtifact = mutation({
	args: {
		taskId: v.id("tasks"),
		callerOrchestrator: v.optional(creatorValidator),
		artifactRef: v.string(),
		// [P-T5] THE LOCK — see requireAgentCredentialMatch. When presented,
		// `callerOrchestrator` (the asserted actor, also written verbatim to
		// `reviewArtifactAttachedBy`) must equal the resolved agent identity;
		// no-op if omitted.
		verifiedActor: v.optional(verifiedActorValidator),
		// R-54: the organisation the MCP transport VERIFIED for the caller. The fleet
		// service account is admitted only with it, and the target task must be that
		// organisation's (convex/lib/verifiedOrg.ts), like `update`.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// CORE-A: the tenth public door — closes k17675gzd2bwtnvgp0qzmtx35h8csg23
		// / PR #1211, matching the gate #1213 applied to the other nine.
		// write-contract: no mcp-server/src/tools.ts wiring exists for
		// "tasks:attachReviewArtifact" (grepped, none found) — its only current
		// callers are convex-test's direct t.mutation(api.tasks.attachReviewArtifact, …)
		// in convex/__tests__/. This repo has no subscribing pre-org client shell
		// (no React render path); the RBAC_DENIED/AUTH_REQUIRED throw is reachable
		// only via an imperative SDK/test call, never an ordinary render.
		// R-54: the fleet service account acts inside the organisation the transport
		// verified for it (`verifiedOrg`, or the org of the agent it verified,
		// `verifiedActor`). With neither it is refused, never served as master over
		// every tenant's review tasks.
		const transportScope = await withOrgScope(ctx, {
			allowNoIdentityMaster: false,
		});
		refuseClaimlessServiceAccount(
			transportScope,
			{ verifiedActor: args.verifiedActor, verifiedOrg: args.verifiedOrg },
			"tasks:attachReviewArtifact",
		);
		const callerScope = await requireAuthenticatedCaller(
			ctx,
			args.callerOrchestrator,
			args.verifiedActor,
			undefined,
			{ proof: args.verifiedOrg, door: "tasks:attachReviewArtifact" },
		);
		const actingName = actingNameOf(callerScope, args.callerOrchestrator);
		if (actingName === undefined) {
			throw new ConvexError(
				`RBAC_DENIED: callerOrchestrator is required to attach a review artifact — omitting it is refused, not exempted — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}
		if (args.artifactRef.trim() === "") {
			throw new ConvexError(
				`ARTIFACT_REF_REQUIRED: artifactRef must be a non-empty reference (e.g. a PR URL) — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}
		const task = await ctx.db.get(args.taskId);
		if (task === null) {
			throw new ConvexError(
				`TASK_NOT_FOUND: Task ${args.taskId} not found — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}

		// Tenant gate: "any orchestrator" means any orchestrator OF THE CALLER'S
		// OWN ORGANISATION — never a member of another tenant.
		assertTaskVisibleToCaller(task, callerScope, args.taskId);
		await assertRowInVerifiedOrg(
			ctx,
			task,
			callerScope.callerVerifiedOrg,
			args.taskId,
			"tasks:attachReviewArtifact",
		);
		// With only a verified agent the organisation is that agent's: the task must be
		// its tenant's (the fleet's own rows, unstamped or operator-stamped, are one
		// tenant for an operator-org agent), compared by stored org ID, never by name.
		if (isServiceAccountScope(transportScope) && callerScope.callerVerifiedOrg === undefined) {
			const actorOrg = callerScope.callerActorOrg;
			const actorMapping =
				actorOrg === undefined ? null : await lookupOrgMapping(ctx, actorOrg);
			if (
				actorMapping === null ||
				!sameTenantStamp(
					orgRefOfRow({ clerkOrgId: task.clerkOrgId }),
					{ id: actorMapping.clerkOrgId, label: actorMapping.clerkOrgSlug },
					await fleetOperatorRef(ctx.db),
				)
			) {
				throw rbacDenied(
					"tasks:attachReviewArtifact",
					"row-outside-actor-org",
					`task ${args.taskId} is outside the organisation of the verified agent (tenant boundary)`,
				);
			}
		}

		// Deliberately NOT assertTaskCallerAuthorized — this is the narrow
		// permission the mutation exists to grant: ANY orchestrator may attach
		// a review artifact reference, even when neither creator nor assignee.
		if (
			task.reviewArtifactRef !== undefined &&
			task.reviewArtifactAttachedBy !== undefined &&
			(callerScope.callerActorId === undefined ||
				task.reviewArtifactAttachedById !== callerScope.callerActorId)
		) {
			throw new ConvexError(
				`REVIEW_ARTIFACT_ALREADY_ATTACHED: task ${args.taskId} already carries a review artifact attached by ${task.reviewArtifactAttachedBy} — ${actingName} may not overwrite it. Ask ${task.reviewArtifactAttachedBy} to update it, or attach on a different task — ${JSON.stringify({ taskId: args.taskId, attachedBy: task.reviewArtifactAttachedBy, caller: actingName })}`,
			);
		}

		await ctx.db.patch(args.taskId, {
			reviewArtifactRef: args.artifactRef,
			reviewArtifactAttachedBy: actingName,
			// R-53: the attacher BY ID, from the verified caller.
			reviewArtifactAttachedById: callerScope.callerActorId,
			updatedAt: Date.now(),
		});
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// unblockWaitersOn — reciprocal half of the block_task commitment (Day 159).
// When `closedTaskId` reaches a TERMINAL state, every task that named it via
// blockedOnTaskId is notified. `outcome` distinguishes the two terminals
// that can trigger this (T1, Eta REVISE on PR #1208 @ def85c45):
//
//   "succeeded" — the ORIGINAL behaviour, unchanged: the waiter is swept
//   back to "todo" (the precondition it was waiting on now holds, so an
//   autonomous pick is safe) and blockedOnTaskId is cleared (the pointer
//   to a resolved prerequisite has no further use). Message says "is now
//   done" — true for this path only.
//
//   "failed" — the blocker did NOT resolve. Three things Eta's review
//   named as wrong in the first cut are the three things this branch
//   refuses to do: (1) it does NOT reset status to "todo" — no autonomous
//   pick may treat the failed prerequisite as though it held; (2) it does
//   NOT erase blockedOnTaskId — the pointer to the failed prerequisite is
//   the only way to find it, and is needed in the SAME transaction that
//   creates the reason to look for it; (3) the notification NAMES the
//   failure, never "is now done". The waiter stays "blocked", now
//   pointing at a task everyone can see is "failed" — visible, not
//   silently made ready, and left for a human/orchestrator to re-route.
//
// Called from `complete`/`update` (outcome "succeeded") and `failTask`
// (outcome "failed") — the three terminal-closing paths (Day 130
// closure-gate comment on `update` below covers the first two).
// ─────────────────────────────────────────────────────────────────────────────

//
// Third trigger, "erased" (task k178me753hrgdfyef9chs868xd8hgp4w): the blocker was ERASED by
// its owner (erase:eraseRow). The waiter takes the same transition as "succeeded" (back to
// "todo", pointer cleared) because the prerequisite no longer exists to wait on, but the notice
// says the task was erased, never "done", and it does not repeat the erased task's title (an
// erase must not leave the content in another row). Only waiters of `onlyClerkOrgId` are
// touched when it is given; the erase door passes the erased row's own organisation, so a
// waiter of another tenant is left alone. Returns the number of waiters released.
export type UnblockOutcome = CompletionOutcome | "erased";

export async function unblockWaitersOn(
	ctx: MutationCtx,
	closedTaskId: import("./_generated/dataModel").Id<"tasks">,
	now: number,
	outcome: UnblockOutcome = "succeeded",
	onlyClerkOrgId?: string,
): Promise<number> {
	const closedTask = await ctx.db.get(closedTaskId);
	const waiters = await ctx.db
		.query("tasks")
		.withIndex("by_blockedOnTaskId", (q) => q.eq("blockedOnTaskId", closedTaskId))
		.collect();
	const operatorRef = await fleetOperatorRef(ctx.db);
	let released = 0;

	for (const waiter of waiters) {
		if (waiter.status !== "blocked") continue;
		// A waiter of ANOTHER organisation (a legacy pointer written before
		// blockTask judged the org) is skipped whole: no unblock, no notice. A
		// notice without the title would still tell that org that a foreign task
		// closed, and with which outcome; and a foreign task's closing must not
		// move a row it does not own. The waiter stays blocked for its own org to
		// re-route. An unreadable closing task is skipped too: a lookup that
		// cannot name the org denies.
		if (
			closedTask === null ||
			!sameTenantStamp(
				orgRefOfRow({ clerkOrgId: closedTask.clerkOrgId }),
				orgRefOfRow({ clerkOrgId: waiter.clerkOrgId }),
				operatorRef,
			)
		) {
			continue;
		}
		if (onlyClerkOrgId !== undefined && waiter.clerkOrgId !== onlyClerkOrgId) continue;

		let content: string;

		if (outcome === "succeeded" || outcome === "erased") {
			await ctx.db.patch(waiter._id, {
				status: "todo",
				blockedOnTaskId: undefined,
				updatedAt: now,
			});

			released += 1;

			content =
				outcome === "erased"
					? `UNBLOCKED: task ${waiter._id} ("${waiter.title}") is unblocked — ` +
						`${closedTaskId} was erased by its owner and no longer exists. Status reset to todo — ${JSON.stringify(
							{ taskId: waiter._id, unblockedBy: closedTaskId, reason: "blocker-erased" },
						)}`
					: `UNBLOCKED: task ${waiter._id} ("${waiter.title}") is unblocked — ` +
						`${closedTaskId} ("${closedTask.title}") is now done. Status reset to todo — ${JSON.stringify(
							{ taskId: waiter._id, unblockedBy: closedTaskId },
						)}`;
		} else {
			// "failed" — deliberately no db.patch of waiter.status/blockedOnTaskId:
			// the waiter stays "blocked", still pointing at closedTaskId, so
			// nothing treats the failed prerequisite as resolved.
			content =
				`BLOCKER_FAILED: task ${waiter._id} ("${waiter.title}") is still blocked — ` +
				`${closedTaskId} ("${closedTask.title}") FAILED, not done. ` +
				`The prerequisite did not resolve; this task needs re-routing (a new blockedOnTaskId, ` +
				`a "# blocked-on-nobody:" reason, or manual unblocking) — it will NOT auto-unblock — ${JSON.stringify(
					{ taskId: waiter._id, failedBlocker: closedTaskId },
				)}`;
		}

		// A system notice takes the organisation of the task it speaks of, the
		// operator's included (ruling of 2026-12-28): the shape of any message,
		// permanent ID plus slug. A waiter with no
		// permanent ID keeps the notice unstamped; an ID is never derived from a slug.
		// No new mapping read: the operator's slug is the reference already read
		// above (the fleet's own rows carry none), a client's is the task's.
		const noticeSlug = sameOrg({ id: waiter.clerkOrgId }, { id: operatorRef?.id })
			? operatorRef?.label
			: waiter.orgId;
		const noticeStamp =
			waiter.clerkOrgId === undefined
				? {}
				: orgStampOrNull(TENANT_ID_COLUMNS, noticeSlug, waiter.clerkOrgId);
		// R-53: a waiter is addressed by its stored assignee ID and by nothing else. A waiter
		// with no assignedToId (a row written before the actor IDs existed, or one the
		// backfill listed as unknown/ambiguous) is still released above, but no notice and no
		// receipt are written: a recipient is never guessed from a name.
		if (waiter.assignedToId === undefined) continue;
		const messageId = await ctx.db.insert("messages", {
			// erase-author-exempt: a system notification has no author; only an org admin may erase it
			from: "system",
			channel: waiter.assignedTo,
			content,
			createdAt: now,
			...noticeStamp,
		});
		await ctx.db.insert("messageReceipts", {
			messageId,
			recipient: waiter.assignedTo,
			recipientId: waiter.assignedToId,
			readAt: undefined,
			...noticeStamp,
		});
	}
	return released;
}

// ─────────────────────────────────────────────────────────────────────────────
// blockTask — server-side gate for the "who is charged to unblock me" defect
// (Day 159). A block note is a journal; a task in the responder's queue is a
// commitment. Extends the same layer/refusal shape as the complete_task
// closure gate: this refusal lives on the server, so it holds for every
// station without distribution.
//
// Two accepted shapes, ANONYMOUS blocking forbidden in both:
//   1. blockedOnTaskId set — cited task must (a) exist, (b) be neither done
//      nor cancelled, (c) be assigned to someone OTHER than this task's own
//      assignee (you don't wait on yourself).
//   2. blockedOnTaskId omitted — an obstacle nobody in the fleet owns
//      (operator decision, third-party outage). REQUIRES an explicit
//      "# blocked-on-nobody: <reason>" marker in `reason`; the reason is
//      stored in blockedOnNobodyReason.
// ─────────────────────────────────────────────────────────────────────────────

const BLOCKED_ON_NOBODY_MARKER = /#\s*blocked-on-nobody:\s*(.+)/is;

// T1 — the structured cause discriminator (see convex/schema.ts:blockedCause
// for the full rationale). Kept as its own union so `deriveBlockedWaitingOn`
// below has a single, exported type to derive from.
const blockedCauseValidator = v.union(
	v.literal("peer_task"),
	v.literal("human"),
	v.literal("authorisation"),
	v.literal("other"),
);
export type BlockedCause = "peer_task" | "human" | "authorisation" | "other";

// deriveBlockedWaitingOn — PURE function, {status, blockedCause} -> the
// waiting-on state. This is the derivation itself: no caller ever writes
// "human" or "authorisation" as a status; they write `blockedCause` (what
// is being waited on) via blockTask, and this function is the only place
// that turns that into a presentation label. A task not in "blocked"
// carries no waiting-on state regardless of a stale blockedCause value.
export function deriveBlockedWaitingOn(task: {
	status: string;
	blockedCause?: BlockedCause;
}): BlockedCause | null {
	if (task.status !== "blocked") return null;
	return task.blockedCause ?? "other";
}

export const blockTask = mutation({
	args: {
		taskId: v.id("tasks"),
		callerOrchestrator: v.optional(creatorValidator),
		reason: v.optional(v.string()),
		blockedOnTaskId: v.optional(v.id("tasks")),
		// T1 — optional (not required): old MCP callers redeploy independently
		// of Convex (.claude/rules/railway-mcp-redeploy.md) and do not yet send
		// this arg. Omission defaults to "other" below, never rejected.
		blockedCause: v.optional(blockedCauseValidator),
		// [P-T5] THE LOCK — see requireAgentCredentialMatch. `callerOrchestrator`
		// (the asserted actor) must equal the verifiedActor's identity.
		verifiedActor: v.optional(verifiedActorValidator),
		// The organisation the MCP transport VERIFIED for the caller. Believed from
		// the fleet service account ONLY (any other caller presenting it is
		// refused); when present the target task's orgId must equal it, else the
		// call is refused with no row changed (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("tasks:blockTask", …) at mcp-server/src/tools.ts:5177, and from vantage-peers-dashboard components/tasks/task-detail-sheet.tsx:219 via useMutation(api.tasks.blockTask) (measured: `git grep -nE "api\.tasks\.blockTask\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		const callerScope = await requireAuthenticatedCaller(
			ctx,
			args.callerOrchestrator,
			args.verifiedActor,
			undefined,
			{ proof: args.verifiedOrg, door: "tasks:blockTask" },
		);
		const verifiedOrgSlug = await resolveDoorVerifiedOrg(ctx, args.verifiedOrg, "tasks:blockTask");
		const task = await ctx.db.get(args.taskId);
		if (task === null) {
			throw new ConvexError(
				`TASK_NOT_FOUND: Task ${args.taskId} not found — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}
		await assertRowInVerifiedOrg(ctx, task, verifiedOrgSlug, args.taskId, "tasks:blockTask");
		const memberActor = await authorizeTaskActor(ctx, task, actingNameOf(callerScope, args.callerOrchestrator), args.taskId, callerScope, "tasks:blockTask");

		// Eta rider on PR #1208 @ def85c45 — cheap, one-directional consistency
		// check: blockedCause="peer_task" literally means "waiting on a peer
		// task", so it is meaningless without one cited. NOT the reverse
		// (blockedOnTaskId set does NOT require blockedCause="peer_task" — a
		// cited task can legitimately be an authorisation gate, e.g. a review
		// awaiting merge; that asymmetry is intentional, already covered by
		// the "blockedOnTaskId form also accepts a structured cause" test).
		if (args.blockedCause === "peer_task" && args.blockedOnTaskId === undefined) {
			throw new ConvexError(
				`BLOCKED_CAUSE_PEER_TASK_REQUIRES_LINK: blockedCause="peer_task" names a peer task as the cause, but no blockedOnTaskId was cited — either cite the peer task via blockedOnTaskId, or pick "human"/"authorisation"/"other" for an obstacle nobody owns — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}

		const blockedNow = Date.now();
		const patch: Record<string, unknown> = {
			status: "blocked",
			updatedAt: blockedNow,
			blockedOnTaskId: undefined,
			blockedOnNobodyReason: undefined,
			blockedCause: args.blockedCause ?? "other",
		};
		if (memberActor !== undefined) patch.lastActedBy = memberActor;

		// Blocking is an exit like any other; the open segment closes here.
		const closedSegmentsOnBlock = closeTrailingSegmentOnExit(
			task,
			task.status,
			"blocked",
			blockedNow,
		);
		if (closedSegmentsOnBlock !== undefined) {
			patch.workSegments = closedSegmentsOnBlock;
		}

		if (args.blockedOnTaskId !== undefined) {
			const blocker = await ctx.db.get(args.blockedOnTaskId);
			// A task of ANOTHER organisation is a missing task: same code, same
			// message, decided by permanent org ID (the fleet's unstamped and
			// operator-stamped rows are one tenant), BEFORE its status or assignee
			// is read, so no refusal tells a caller anything about a foreign row.
			if (
				blocker === null ||
				!sameTenantStamp(
					orgRefOfRow({ clerkOrgId: blocker.clerkOrgId }),
					orgRefOfRow({ clerkOrgId: task.clerkOrgId }),
					await fleetOperatorRef(ctx.db),
				)
			) {
				throw new ConvexError(
					`BLOCKED_ON_TASK_NOT_FOUND: cited task ${args.blockedOnTaskId} does not exist — cite a real, live task ID, or omit blockedOnTaskId and mark the reason with "# blocked-on-nobody: <reason>" if no one owns this obstacle — ${JSON.stringify({ taskId: args.taskId, blockedOnTaskId: args.blockedOnTaskId })}`,
				);
			}
			if (blocker.status === "done" || blocker.status === "cancelled") {
				throw new ConvexError(
					`BLOCKED_ON_TASK_CLOSED: cited task ${args.blockedOnTaskId} is already "${blocker.status}" — a closed request blocks no one. Cite a live task, or complete it and let the reciprocal unblock fire — ${JSON.stringify({ taskId: args.taskId, blockedOnTaskId: args.blockedOnTaskId, blockerStatus: blocker.status })}`,
				);
			}
			if (
				blocker.assignedToId !== undefined &&
				blocker.assignedToId === task.assignedToId
			) {
				throw new ConvexError(
					`BLOCKED_ON_OWN_TASK: cited task ${args.blockedOnTaskId} is assigned to ${blocker.assignedTo}, the same assignee as ${args.taskId} — you cannot block on your own task. Cite a task owned by someone else, or omit blockedOnTaskId and mark the reason with "# blocked-on-nobody: <reason>" — ${JSON.stringify({ taskId: args.taskId, blockedOnTaskId: args.blockedOnTaskId, assignedTo: task.assignedTo })}`,
				);
			}
			patch.blockedOnTaskId = args.blockedOnTaskId;
			if (args.reason) patch.completionNote = args.reason;
		} else {
			const reason = args.reason ?? "";
			const marker = reason.match(BLOCKED_ON_NOBODY_MARKER);
			if (!marker || marker[1].trim() === "") {
				throw new ConvexError(
					`BLOCKED_LINK_REQUIRED: block_task requires EITHER blockedOnTaskId citing a live task assigned to someone else, OR an explicit "# blocked-on-nobody: <reason>" marker in reason (for an obstacle nobody in the fleet owns — operator decision, third-party outage). Anonymous blocking is refused, never blocking itself — ${JSON.stringify({ taskId: args.taskId })}`,
				);
			}
			patch.blockedOnNobodyReason = reason;
			patch.completionNote = reason;
		}

		await ctx.db.patch(args.taskId, patch);
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listUnlinkedBlocked — migration inventory query (Day 159). Lists tasks
// ALREADY in status="blocked" carrying neither blockedOnTaskId nor
// blockedOnNobodyReason — pre-existing rows from before this gate shipped.
// Read-only: never mutates. This is the invisible-debt inventory Pi's audit
// asked for.
// ─────────────────────────────────────────────────────────────────────────────

export const listUnlinkedBlocked = query({
	args: {
		// R-54: the fleet service account is served only inside a transport-verified
		// organisation (convex/lib/taskDoorClaim.ts).
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.array(
		v.object({
			taskId: v.id("tasks"),
			title: v.string(),
			assignedTo: v.string(),
			createdBy: v.string(),
			updatedAt: v.number(),
		}),
	),
	handler: async (ctx, args) => {
		// SMALLEST POSSIBLE EDIT — convex/tasks.ts is owned by another specialist
		// on a different branch, so this touches only this handler and nothing
		// else in this file or convex/missions.ts.
		//
		// Measured against LIVE production at commit bd8c60e9: 159 task rows — the
		// largest of the fourteen — served to a caller presenting NO CREDENTIAL AT
		// ALL. Every other collection read of this table (`runTasksList`) already
		// applies `filterByOrgScope`; this one applied nothing. Reuses that SAME
		// roster helper, so the single-purpose read admits exactly what `list`
		// admits: no new grant, and no lost one. Master unfiltered; a caller with
		// no verified organisation has an empty roster and so is refused by the
		// same filter.
		// REFUSAL SHAPE — typed empty, never a throw: reactively-subscribed public
		// READ (R-50/R-51).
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
		// isolation-contract: no reactive subscriber. Enumerated by command against
		// the only subscribing consumer (vantage-peers-dashboard):
		//   grep -rn "api\.tasks\." --include=*.tsx app components hooks lib → no hit
		// on this registration. So `alsoRefusePreOrg` is safe: no mounted render
		// exists for that caller's throw to crash.
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		requireResolvedCaller(transportScope, "tasks:listUnlinkedBlocked", {
			alsoRefusePreOrg: true,
		});
		await requireClaimedCaller(
			ctx,
			transportScope,
			{ verifiedActor: args.verifiedActor, verifiedOrg: args.verifiedOrg },
			"tasks:listUnlinkedBlocked",
		);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"tasks:listUnlinkedBlocked",
		);
		// R-11: the tenant predicate is inside the read. Master reads the fleet's
		// blocked tasks (`by_status`); an org member reads only the index range of
		// its OWN org (`by_orgId_status_clerk_id`, keyed on the org's permanent ID
		// — the key `sameOrg` compares), so a foreign org's blocked task is never
		// read. A member whose org has no ID yet (expand phase) matches no row
		// under `sameOrg`, so it reads none. `filterByOrgScope` below stays as the
		// roster intersect (the tenant gate it also applies removes nothing here).
		let blocked: Doc<"tasks">[] = [];
		const orgClerkId = scope.orgClerkId;
		if (scope.isMaster) {
			blocked = await ctx.db
				.query("tasks")
				.withIndex("by_status", (q) => q.eq("status", "blocked"))
				.collect();
		} else if (orgClerkId !== undefined) {
			blocked = await ctx.db
				.query("tasks")
				.withIndex("by_orgId_status_clerk_id", (q) =>
					q.eq("clerkOrgId", orgClerkId).eq("status", "blocked"),
				)
				.collect();
		}
		return filterByOrgScope(blocked, scope)
			.filter((t) => t.blockedOnTaskId === undefined && t.blockedOnNobodyReason === undefined)
			.map((t) => ({
				taskId: t._id,
				title: t.title,
				assignedTo: t.assignedTo,
				createdBy: t.createdBy,
				updatedAt: t.updatedAt,
			}));
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listBlockedOnMe — the dedicated opt-in read of "who is waiting on me".
//
// For each LIVE task assigned to the reader, the `blocked` tasks that cite it
// through `blockedOnTaskId`. It is NOT part of the check_messages envelope
// (operator ruling: check_messages returns messages only). Who the reader is
// comes from the verified identity through `resolveInboxReader` (the same
// resolution checkNewMessagesEnvelope uses) -- a `recipient` name is honoured
// only for the callers that door already honours it for, never as authority.
// Four callers (.claude/rules/refusal-is-distinguishable-from-absence.md):
//   anonymous / signed in with no organisation   RAISES RBAC_DENIED
//   a reader                                      the list; a real absence is
//                                                 an empty SUCCESS (entries: [])
// ─────────────────────────────────────────────────────────────────────────────

const blockedOnMeEntryValidator = v.object({
	blockedTaskId: v.id("tasks"),
	blockedTitle: v.string(),
	blockedAssignee: v.string(),
	onTaskId: v.id("tasks"),
	onTaskTitle: v.string(),
	age: v.number(),
});

export const listBlockedOnMe = query({
	args: {
		recipient: v.optional(creatorValidator),
		tenantId: v.optional(v.string()),
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({
		entries: v.array(blockedOnMeEntryValidator),
		total: v.number(),
		truncated: v.boolean(),
		oldestAge: v.number(),
	}),
	handler: async (ctx, args) => {
		// isolation-contract: no reactive subscriber. Enumerated by command against
		// the only subscribing consumer (vantage-peers-dashboard):
		//   grep -rn "api\.tasks\.listBlockedOnMe" --include=*.tsx app components hooks lib
		// -> no hit (the function is new; the MCP tool list_blocked_on_me is its only
		// caller). So `alsoRefusePreOrg` is safe: no mounted render exists for that
		// caller's throw to crash.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		requireResolvedCaller(scope, "tasks:listBlockedOnMe", {
			alsoRefusePreOrg: true,
		});
		// R-54: the claimless service-account call is refused, never served as master.
		if (
			isMcpBoundMaster(scope) &&
			args.verifiedActor === undefined &&
			args.verifiedOrg === undefined
		) {
			throw rbacDenied(
				"tasks:listBlockedOnMe",
				"claimless-service-account",
				"the service account reads who is blocked on an agent only with that agent's verified identity",
			);
		}
		const reader = await resolveInboxReader(
			ctx,
			scope,
			{
				recipient: args.recipient,
				tenantId: args.tenantId,
				verifiedActor: args.verifiedActor,
				verifiedOrg: args.verifiedOrg,
			},
			"tasks:listBlockedOnMe",
		);
		return await computeBlockedOnMe(ctx, reader, Date.now());
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// complete — shortcut: sets status=done, updatedAt=now
// ─────────────────────────────────────────────────────────────────────────────

export const complete = mutation({
	args: {
		taskId: v.id("tasks"),
		callerOrchestrator: v.optional(creatorValidator),
		completionNote: v.optional(v.string()),
		// [P-T5] THE LOCK — see requireAgentCredentialMatch. `callerOrchestrator`
		// (the asserted actor) must equal the verifiedActor's identity.
		verifiedActor: v.optional(verifiedActorValidator),
		// The organisation the MCP transport VERIFIED for the caller. Believed from
		// the fleet service account ONLY (any other caller presenting it is
		// refused); when present the target task's orgId must equal it, else the
		// call is refused with no row changed (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
		verifiedPerson: v.optional(verifiedPersonValidator),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: a user-initiated click, never a render-time call, and unreachable pre-org — issued by (a) the dashboard components/tasks/task-detail-sheet.tsx:124 (useMutation(api.tasks.complete), called only inside the handleComplete click handler, try/finally with no catch), reachable only from the task board behind clerkMiddleware + lib/auth/dashboardGate.ts, which admits a session only on a served NON-EMPTY orgRoster so a signed-in no-organisation shell never mounts it; and (b) the imperative MCP client.mutation("tasks:complete") at mcp-server/src/tools.ts:4733. Measured 2026-10-03: `grep -rnE "api\.tasks\.(start|complete)\b" --include=*.ts --include=*.tsx .` in a fresh clone of elpiarthera/vantage-peers-dashboard at origin/main 34f6d22 -> task-detail-sheet.tsx:99,100 only. The AUTH_REQUIRED / org throw is the R-16 coded refusal of an unauthorised write at a click, never a render crash.
		const callerScope = await requireAuthenticatedCaller(
			ctx,
			args.callerOrchestrator,
			args.verifiedActor,
			{ proof: args.verifiedPerson, door: "tasks:complete" },
			{ proof: args.verifiedOrg, door: "tasks:complete" },
		);
		const verifiedOrgSlug = await resolveDoorVerifiedOrg(ctx, args.verifiedOrg, "tasks:complete");
		const task = await ctx.db.get(args.taskId);
		if (task === null) {
			throw new ConvexError(
				`TASK_NOT_FOUND: Task ${args.taskId} not found — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}
		await assertRowInVerifiedOrg(ctx, task, verifiedOrgSlug, args.taskId, "tasks:complete");
		const memberActor = await authorizeTaskActor(ctx, task, actingNameOf(callerScope, args.callerOrchestrator), args.taskId, callerScope, "tasks:complete");

		if (!args.completionNote || args.completionNote.trim() === "") {
			throw new ConvexError(
				`COMPLETION_NOTE_REQUIRED: completionNote is required for task ${args.taskId}. Describe what was actually done (≥40 chars with verifiable proof token) — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}

		const now = Date.now();

		// Day 130 closure gate — billable-project tasks must carry a
		// machine-recorded startedAt (or an explicit structured override)
		// before they can close. Billing derives actualMinutes from
		// startedAt→completedAt, never a hand-typed time line.
		const { actualMinutes, durationSource, closedSegments } = await enforceClosureGate(
			ctx,
			task,
			args.completionNote,
			now,
		);

		// T1 — hardcoded "succeeded", never read from args: `complete` has no
		// outcome arg for a caller to set. status is DERIVED from that
		// hardcoded outcome via deriveTerminalStatus, not written as an
		// independent literal.
		const outcome: CompletionOutcome = "succeeded";
		const patch: Record<string, any> = {
			status: deriveTerminalStatus(outcome),
			completionOutcome: outcome,
			completedAt: now,
			updatedAt: now,
			// Leaves the assignee's queue (patching undefined removes the field).
			queueRank: undefined,
		};
		if (memberActor !== undefined) patch.lastActedBy = memberActor;

		if (args.completionNote !== undefined) {
			patch.completionNote = args.completionNote;
		}

		if (durationSource !== undefined) {
			patch.durationSource = durationSource;
		}

		if (closedSegments !== undefined) {
			patch.workSegments = closedSegments;
		}

		if (actualMinutes !== undefined) {
			patch.actualMinutes = actualMinutes;
		}

		await ctx.db.patch(args.taskId, patch);

		await unblockWaitersOn(ctx, args.taskId, now);

		// Tenant of every repo-mapping side effect below (auto-link, IRP comments,
		// fixPattern): the task's server-stamped orgId, never the caller-chosen
		// `project` string. See convex/lib/repoMappingTenant.ts and
		// `resolveRepoMappingForTask`.

		// Auto-link: if task title contains #NNN, update the corresponding issue
		const issueMatch = task.title.match(/#(\d+)/);
		if (issueMatch) {
			const issueNumber = parseInt(issueMatch[1], 10);
			// Find repo from project via githubRepoMapping — issue #1276-class
			// fix: this used to be an unbounded `.collect()` of the WHOLE
			// githubRepoMapping table on EVERY task completion whose title
			// contains "#NNN", the same corpus-unbounded shape #1276's cron sweep
			// had. `resolveGithubRepoMappingForProject` reads ONLY this project's
			// own rows via `by_project`. Ignoring `truncated` here is a
			// deliberate degrade, not an oversight: this auto-link is a best-
			// effort convenience (link a GitHub issue to the completed task) —
			// silently skipping the link on an (structurally near-impossible)
			// per-project overflow is strictly safer than throwing and blocking
			// the task-completion write itself.
			if (task.project) {
					const { row: mapping } = await resolveRepoMappingForTask(ctx, task);
				if (mapping) {
					// Find the issue
					const issue = await ctx.db
						.query("issues")
						.withIndex("by_repo_number", (q) =>
							q.eq("repo", mapping.repo).eq("issueNumber", issueNumber),
						)
						.unique();
						if (issue && issueMatchesMapping(issue, mapping)) {
							// Link the task
						const existingTaskIds = issue.linkedTaskIds || [];
						if (!existingTaskIds.includes(args.taskId as string)) {
							await ctx.db.patch(issue._id, {
								linkedTaskIds: [...existingTaskIds, args.taskId as string],
							});
						}
						// Check if completionNote mentions fix/fixed/commit SHA
						const note = args.completionNote || "";
						const hasFix =
							/\bfix(ed)?\b/i.test(note) || /\b[0-9a-f]{7,40}\b/.test(note);
						if (hasFix) {
							// Extract commit SHA if present
							const shaMatch = note.match(/\b([0-9a-f]{7,40})\b/);
							await ctx.db.patch(issue._id, {
								status: "fixed",
								fixedBy: task.assignedTo,
								fixedAt: Date.now(),
								...(shaMatch
									? {
											fixCommits: appendCommit(issue.fixCommits ?? [], shaMatch[1]),
										}
									: {}),
							});
						}
					}
				}
			}
		}

		// IRP auto-comments: post a GitHub comment when key IRP steps are completed.
		// IRP task titles follow the pattern "[#NNN] TN — <step name>".
		const irpStepMatch = task.title.match(/\[#(\d+)\] T(\d+)/);
		if (irpStepMatch && task.project) {
			const irpIssueNumber = parseInt(irpStepMatch[1], 10);
			const stepNumber = parseInt(irpStepMatch[2], 10);

			// Extract issue author stored in task description by the webhook
			const authorMatch = task.description?.match(/Issue author: @(\S+)/);
			const author = authorMatch ? authorMatch[1] : null;
			const authorMention = author ? `@${author} ` : "";

			const { row: repoMapping } = await resolveRepoMappingForTask(ctx, task);

			// The resolver already filters by the task's tenant; the effects below (a
			// GitHub comment on this repo, a fleet-corpus write) re-check the TARGET
			// row's own tenant against the task's, so the guard sits on the write: the
			// row is the fleet's (unstamped) or the task's own org's, never another's.
			if (
				repoMapping &&
				(isFleetStamp(orgRefOfRow(repoMapping), undefined) ||
					sameOrg(orgRefOfRow(repoMapping), orgRefOfRow(task)))
			) {
				const dateStr = new Date().toISOString().split("T")[0];
				const orch = task.assignedTo;
				const orchCapitalized = orch.charAt(0).toUpperCase() + orch.slice(1);
				const signature = `Orchestrator: ${orchCapitalized} | ${dateStr}`;
				let commentBody: string | null = null;

				if (stepNumber === 6) {
					commentBody = `${authorMention}Bug reproduced in test suite. Root cause identified. Fix in progress.\n\n${signature}`;
				} else if (stepNumber === 8) {
					commentBody = `${authorMention}Fix ready. All tests pass (including new regression test). Awaiting review and deploy.\n\n${signature}`;
				} else if (stepNumber === 11) {
					commentBody = `${authorMention}Fixed and deployed to production. Regression test added to prevent recurrence. Closing.\n\n${signature}`;
				}

				if (commentBody !== null) {
					await ctx.scheduler.runAfter(0, internal.githubComments.postComment, {
						repo: repoMapping.repo,
						issueNumber: irpIssueNumber,
						body: commentBody,
					});
				}

				// IRP auto-store fixPattern when the Fix step (T7) is completed
				// fixPatterns and its RAG entry are a GLOBAL fleet corpus with no
				// tenant column: only a FLEET mapping may feed it. A client org's own
				// repo still gets the GitHub comment above, never a row here.
				if (stepNumber === 7 && args.completionNote && isFleetStamp(orgRefOfRow(repoMapping), undefined)) {
					const note = args.completionNote;

					// Parse structured completionNote: "Root cause: ... Fix: ... Files: ..."
					const rootCauseMatch = note.match(
						/Root cause:\s*(.+?)(?=\s*Fix:|$)/is,
					);
					const fixMatch = note.match(/Fix:\s*(.+?)(?=\s*Files:|$)/is);
					const filesMatch = note.match(/Files:\s*(.+?)$/is);

					if (rootCauseMatch) {
						// Extract a clean symptom from the task title: "[#282] T7 — Fix" -> "Fix #282"
						const issueTitle = `Issue #${irpIssueNumber}: ${task.title.replace(/^\[#\d+\] T\d+ — /, "")}`;
						const rootCause = rootCauseMatch[1].trim();
						const validatedFix = fixMatch ? fixMatch[1].trim() : undefined;

						// Use assignedTo directly — creatorValidator is now v.string() (issue #132)
						const fixPatternCreatedBy: string = task.assignedTo;

						const patternId = await ctx.db.insert("fixPatterns", {
							symptom: issueTitle,
							rootCause,
							validatedFix,
							files: filesMatch
								? filesMatch[1]
										.trim()
										.split(",")
										.map((f) => f.trim())
										.filter((f) => f.length > 0)
								: undefined,
							tags: task.tags ?? [],
							stack: [],
							sourceProject: task.project,
							linkedIssueIds: [`#${irpIssueNumber}`],
							createdBy: fixPatternCreatedBy,
							severity: "major" as const,
							createdAt: Date.now(),
							updatedAt: Date.now(),
						});

						// Schedule RAG embedding — matches fixPatterns.create behaviour
						const ragText = `Symptom: ${issueTitle}\nRoot cause: ${rootCause}${validatedFix ? `\nValidated fix: ${validatedFix}` : ""}`;
						await ctx.scheduler.runAfter(
							0,
							internal.ragSync.addFixPatternRagEntry,
							{
								patternId,
								content: ragText,
								sourceProject: task.project,
							},
						);
					}
				}
			}
		}

		// Auto-complete mission: if this task belongs to a mission, check if all tasks are done
		if (task.missionId) {
			const missionId = task.missionId;
			const mission = await ctx.db.get(missionId);
			const operatorRef = await fleetOperatorRef(ctx.db);
			// R-52 — `task.missionId` is set by the caller (create/update accept
			// it as an argument), so the mission is a caller-chosen target. It is
			// closed only when it is of the task's own organisation. A foreign
			// mission is left untouched; the task completion is not refused.
			if (
				mission &&
				mission.status !== "complete" &&
				missionIsOfTenant(mission, orgRefOfRow({ clerkOrgId: task.clerkOrgId }), operatorRef)
			) {
				// "Every task of the mission is done" is an EXISTENCE question: is there
				// any OTHER task of the mission's organisation whose status is not
				// "done"? Two index ranges either side of "done" (`by_mission` is
				// [missionId, status]). A task of another organisation naming this
				// mission (stored before the reference was refused) is skipped. The
				// scan is bounded: more rows than the cap leave the mission open.
				let scanned = 0;
				let blocked = false;
				for (const side of ["lt", "gt"] as const) {
					for await (const t of ctx.db
						.query("tasks")
						.withIndex("by_mission", (q) =>
							side === "lt"
								? q.eq("missionId", missionId).lt("status", "done")
								: q.eq("missionId", missionId).gt("status", "done"),
						)) {
						if (++scanned > MISSION_OPEN_SCAN_CAP) {
							blocked = true;
							break;
						}
						if (t._id === args.taskId) continue;
						if (missionIsOfTenant(mission, orgRefOfRow({ clerkOrgId: t.clerkOrgId }), operatorRef)) {
							blocked = true;
							break;
						}
					}
					if (blocked) break;
				}
				if (!blocked) {
					await ctx.db.patch(missionId, {
						status: "complete",
						updatedAt: Date.now(),
					});
				}
			}
		}

		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// failTask — T1 (PRD-evevantage-v1 §7.1) — the FAILED terminal, distinct
// from "done" (succeeded) and "cancelled" (retired before/without
// attempting the work). Mirrors `blockTask`: a dedicated, purpose-named
// verb rather than a raw status/outcome value a caller can pick between
// two plausible options. `update` refuses status="failed"
// (FAILED_VIA_UPDATE_REFUSED) the same way it refuses status="blocked" —
// this is the only door. `completionOutcome` is hardcoded "failed" here,
// never read from args; `status` is DERIVED from it via
// deriveTerminalStatus. failureNote carries the same evidence discipline
// as `complete`'s completionNote (non-empty, describes how the work
// ended) and is stored in the shared `completionNote` field — reuse, not
// a parallel note field.
// ─────────────────────────────────────────────────────────────────────────────

export const failTask = mutation({
	args: {
		taskId: v.id("tasks"),
		callerOrchestrator: v.optional(creatorValidator),
		failureNote: v.string(),
		// What becomes of the live tasks that depend on this one: "unlink" removes
		// this id from their dependsOn, "cancel" cancels them too. Required when
		// such tasks exist (DEPENDENTS_REQUIRE_DECISION).
		dependentsAction: v.optional(dependentsActionValidator),
		// [P-T5] THE LOCK — see requireAgentCredentialMatch. `callerOrchestrator`
		// (the asserted actor) must equal the verifiedActor's identity.
		verifiedActor: v.optional(verifiedActorValidator),
		// The organisation the MCP transport VERIFIED for the caller. Believed from
		// the fleet service account ONLY (any other caller presenting it is
		// refused); when present the target task's orgId must equal it, else the
		// call is refused with no row changed (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("tasks:failTask", …) at mcp-server/src/tools.ts:4766, and from vantage-peers-dashboard components/tasks/task-detail-sheet.tsx:223 via useMutation(api.tasks.failTask) (measured: `git grep -nE "api\.tasks\.failTask\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		const callerScope = await requireAuthenticatedCaller(
			ctx,
			args.callerOrchestrator,
			args.verifiedActor,
			undefined,
			{ proof: args.verifiedOrg, door: "tasks:failTask" },
		);
		const verifiedOrgSlug = await resolveDoorVerifiedOrg(ctx, args.verifiedOrg, "tasks:failTask");
		const task = await ctx.db.get(args.taskId);
		if (task === null) {
			throw new ConvexError(
				`TASK_NOT_FOUND: Task ${args.taskId} not found — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}
		await assertRowInVerifiedOrg(ctx, task, verifiedOrgSlug, args.taskId, "tasks:failTask");
		const memberActor = await authorizeTaskActor(ctx, task, actingNameOf(callerScope, args.callerOrchestrator), args.taskId, callerScope, "tasks:failTask");

		if (!args.failureNote || args.failureNote.trim() === "") {
			throw new ConvexError(
				`FAILURE_NOTE_REQUIRED: failureNote is required for task ${args.taskId}. Describe how the work ended in failure — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}

		// A closed task cannot be re-terminated — same rule complete/cancel
		// already carry (CANNOT_CANCEL_DONE); a task already "done" or
		// "cancelled" is not eligible to be re-recorded as "failed" after
		// the fact (that reclassification-after-close question is the
		// extended migration decision, answered in README/CHANGELOG, not a
		// live mutation path).
		if (
			task.status === "done" ||
			task.status === "cancelled" ||
			task.status === "failed"
		) {
			throw new ConvexError(
				`CANNOT_FAIL_CLOSED_TASK: task ${args.taskId} is already "${task.status}" — a closed task cannot be re-terminated as failed — ${JSON.stringify({ taskId: args.taskId, status: task.status })}`,
			);
		}

		const now = Date.now();

		// Task k174cre4s9jrzyabadtm7t4nax8k7dhr — a failed task's live dependents
		// would never become startable; the failer says what happens to them. The
		// rights over a dependent are never borrowed from the failer's right to fail
		// THIS task: creator or assignee of the dependent, fleet system, or an org
		// admin (human).
		const failActingName = actingNameOf(callerScope, args.callerOrchestrator);
		const failerIsAdmin =
			memberActor !== undefined &&
			(await humanStandingOf(ctx, callerScope, "tasks:failTask")).standing === "admin";
		const mayRetireOnFail = (dep: Doc<"tasks">): boolean =>
			failerIsAdmin ||
			isFleetSystemCaller(callerScope, failActingName) ||
			isCreatorOrAssignee(dep, callerScope);
		await settleDependents(ctx, {
			door: "tasks:failTask",
			parent: task,
			action: args.dependentsAction,
			outcome: "failed",
			reason: args.failureNote,
			now,
			canCancel: mayRetireOnFail,
			canUnlink: (dep) =>
				mayRetireOnFail(dep) ||
				mayEditDependentAsActor(dep, args.callerOrchestrator, callerScope),
			cancelledBy: memberActor ?? failActingName,
			cancelledById: memberActor ?? callerScope.callerActorId,
		});

		// T1 — hardcoded "failed", never read from args: `failTask` has no
		// outcome arg for a caller to set. status is DERIVED from that
		// hardcoded outcome via deriveTerminalStatus, not written as an
		// independent literal.
		const outcome: CompletionOutcome = "failed";
		const patch: Record<string, any> = {
			status: deriveTerminalStatus(outcome),
			completionOutcome: outcome,
			completionNote: args.failureNote,
			completedAt: now,
			updatedAt: now,
			// Leaves the assignee's queue (patching undefined removes the field).
			queueRank: undefined,
		};
		if (memberActor !== undefined) patch.lastActedBy = memberActor;

		// Terminal exit: nothing later would ever close this segment.
		const closedSegmentsOnFail = closeTrailingSegmentOnExit(
			task,
			task.status,
			patch.status,
			now,
		);
		if (closedSegmentsOnFail !== undefined) {
			patch.workSegments = closedSegmentsOnFail;
		}

		await ctx.db.patch(args.taskId, patch);

		// Eta REVISE on PR #1208 @ def85c45 — a failed blocker does NOT
		// silently ready its waiters (they stay "blocked", blockedOnTaskId
		// intact) and the notification NAMES the failure — see
		// unblockWaitersOn's outcome="failed" branch above for the full
		// reasoning. This is not the success-path sweep; it is the visible,
		// non-auto-unblocking notification a failed prerequisite requires.
		await unblockWaitersOn(ctx, args.taskId, now, outcome);

		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// assertNoConcurrentInProgress — at most `startTaskInProgressCap`
// (taskClosureConfig, default 1) in_progress tasks per orchestrator per
// distinct `project`. Shared by start and resume so re-entering the clock
// via either verb is gated identically.
// ─────────────────────────────────────────────────────────────────────────────

async function assertNoConcurrentInProgress(
	ctx: MutationCtx,
	actingName: string | undefined,
	taskId: Id<"tasks">,
	project: string | undefined,
	callerScope: CallerScope,
): Promise<void> {
	// The fleet skips the per-orchestrator concurrency gate ONLY on its verified
	// (master) scope — a typed "system" from an ordinary caller is checked like
	// any other name.
	if (!actingName || isFleetSystemCaller(callerScope, actingName))
		return;
	const cap = await getStartTaskInProgressCap(ctx);
	// take(cap + 1): the target itself may be among the rows, so cap + 1 rows
	// are enough to decide "at least `cap` OTHER open tasks".
	// M7: the caller's in_progress rows BY ACTOR ID. A same-named agent of another
	// org holds a different ID and so never counts against this caller. A caller
	// with no ID holds no rows to count.
	const callerId = callerScope.callerActorId;
	if (callerId === undefined) return;
	// R-55: the target itself is excluded INSIDE the read, before the bound, so it
	// never takes a slot of the window.
	const others = await ctx.db
		.query("tasks")
		.withIndex("by_assigneeId_project_status", (q) =>
			q
				.eq("assignedToId", callerId)
				.eq("project", project)
				.eq("status", "in_progress"),
		)
		.filter((q) => q.neq(q.field("_id"), taskId))
		.take(TASK_LIST_SCAN_CAP + 1);
	if (others.length >= cap) {
		const conflict = others[0];
		const openIds = others.map((t) => t._id);
		throw new ConvexError(
			`TASK_START_BLOCKED: Cannot start task ${taskId} — caller ${actingName} already holds ${others.length} unclosed in_progress task(s) in project ${JSON.stringify(project ?? null)} (cap ${cap}): ${openIds.join(", ")}; first "${conflict.title}". Call complete_task with completionNote first — ${JSON.stringify({ currentInProgressTaskId: conflict._id, currentInProgressTitle: conflict.title, openInProgressTaskIds: openIds, cap, attemptedTaskId: taskId, project: project ?? null })}`,
		);
	}
}

/** Shortest reason a queue coordinator may give for starting a task out of order. */
const OUT_OF_ORDER_REASON_MIN = 10;

// assertStartRespectsQueue - the order gate of tasks:start (task k178zmwzqvcd7famznxc37shns8kq8wm).
//
// A task may be started only when it is the one `tasks:nextForAssignee` would hand
// out (the same `firstReadyInQueue` rule) - but only for an assignee that has at
// least one READY ranked task: an unranked queue, or one whose ranked tasks are all
// blocked on unfinished dependencies, keeps today's behaviour. A task blocked on
// dependencies is never the expected one, so it never makes ANOTHER task wait. The
// requested task itself, when its dependencies are unfinished, is refused
// DEPENDENCY_NOT_DONE by the check before this call; a dependency that no longer
// exists is not caught there (it ignores a missing row), so such a task is not ready
// here either and the refusal is QUEUE_ORDER_VIOLATION naming the task to take.
// An assignee holding more than TASK_LIST_SCAN_CAP todo tasks: when none of the
// scanned rows is ranked the gate is skipped (an unranked queue is unchanged, D2);
// when a ranked row is seen the full queue cannot be judged and the start is refused
// QUEUE_TOO_LARGE, as `nextForAssignee` refuses. Applies to every agent of every org:
// no name is read here.
//
// WHO may start out of order, with an explicit reason: a queue coordinator of the
// task's organisation, read live from `queue_coordinators` by the caller's VERIFIED
// agent ID (callerActorId) and the task's permanent organisation ID, or the signed-in
// org:admin person of that organisation (resolveHumanActor already proved tenant and
// membership). Never the fleet service account's master flag: on the MCP path every
// agent resolves as master, so it names nobody.
//
// Returns the reason to store on the task, or undefined for an in-order start.
async function assertStartRespectsQueue(
	ctx: MutationCtx,
	task: Doc<"tasks">,
	callerScope: CallerScope,
	memberActor: string | undefined,
	outOfOrderReason: string | undefined,
): Promise<string | undefined> {
	const door = "tasks:start";
	if (task.status !== "todo" || task.assignedToId === undefined) return undefined;
	const assigneeId = task.assignedToId;
	const rows = await ctx.db
		.query("tasks")
		.withIndex("by_assigneeId_status", (q) =>
			q.eq("assignedToId", assigneeId).eq("status", "todo"),
		)
		.take(TASK_LIST_SCAN_CAP + 1);
	if (rows.length > TASK_LIST_SCAN_CAP) {
		if (!rows.some((row) => row.queueRank !== undefined)) return undefined;
		throw queueRefusal(
			"QUEUE_TOO_LARGE",
			task._id,
			`this assignee holds more than ${TASK_LIST_SCAN_CAP} todo tasks; narrow the queue before starting one`,
		);
	}
	// The queue is the assignee's tasks of THIS task's organisation.
	const queue = rows.filter((row) => row.clerkOrgId === task.clerkOrgId);
	const expected = await firstReadyInQueue(ctx, queue);
	if (expected === undefined || expected.queueRank === undefined) return undefined;
	if (expected._id === task._id) return undefined;

	const instead = `take ${expected._id} ("${expected.title}") instead`;
	if (outOfOrderReason === undefined) {
		throw queueRefusal(
			"QUEUE_ORDER_VIOLATION",
			task._id,
			`task ${task._id} is not first in the assignee's queue - ${instead}; a queue coordinator may pass outOfOrderReason (10+ characters) to start out of order [takeInstead=${expected._id}]`,
		);
	}
	const reason = outOfOrderReason.trim();
	if (reason.length < OUT_OF_ORDER_REASON_MIN) {
		throw queueRefusal(
			"QUEUE_ORDER_REASON_TOO_SHORT",
			task._id,
			`outOfOrderReason must be at least ${OUT_OF_ORDER_REASON_MIN} characters`,
		);
	}
	let coordinator = false;
	if (memberActor !== undefined) {
		coordinator = (await humanStandingOf(ctx, callerScope, door)).standing === "admin";
	} else if (callerScope.callerActorId !== undefined && task.clerkOrgId !== undefined) {
		const callerAgentId = callerScope.callerActorId as Id<"agents">;
		const taskOrgId = task.clerkOrgId;
		const entries = await ctx.db
			.query("queue_coordinators")
			.withIndex("by_agent", (q) => q.eq("agentId", callerAgentId))
			.take(8);
		coordinator = entries.some((row) => sameOrg({ id: row.clerkOrgId }, { id: taskOrgId }));
	}
	if (!coordinator) {
		throw rbacDenied(
			door,
			"queue-order-not-coordinator",
			`task ${task._id} is not first in the assignee's queue (${instead}); only a queue coordinator or an org admin may start out of order`,
		);
	}
	return reason;
}

// Resumes when the task already carries a segment, keeping the original
// startedAt; otherwise sets startedAt and opens the first segment.
// ─────────────────────────────────────────────────────────────────────────────

export const start = mutation({
	args: {
		taskId: v.id("tasks"),
		callerOrchestrator: v.optional(creatorValidator),
		// [P-T5] THE LOCK — see requireAgentCredentialMatch. `callerOrchestrator`
		// (the asserted actor) must equal the verifiedActor's identity.
		verifiedActor: v.optional(verifiedActorValidator),
		// The organisation the MCP transport VERIFIED for the caller. Believed from
		// the fleet service account ONLY (any other caller presenting it is
		// refused); when present the target task's orgId must equal it, else the
		// call is refused with no row changed (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
		verifiedPerson: v.optional(verifiedPersonValidator),
		// A queue coordinator (or org admin) starting this task out of queue order
		// states why: at least 10 characters, stored on the task. Not stored when the
		// start is in order.
		outOfOrderReason: v.optional(v.string()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: a user-initiated click, never a render-time call, and unreachable pre-org — issued by (a) the dashboard components/tasks/task-detail-sheet.tsx:113 (useMutation(api.tasks.start), called only inside the handleStart click handler, try/finally with no catch), reachable only from the task board behind clerkMiddleware + lib/auth/dashboardGate.ts, which admits a session only on a served NON-EMPTY orgRoster so a signed-in no-organisation shell never mounts it; and (b) the imperative MCP client.mutation("tasks:start") at mcp-server/src/tools.ts:4843. Measured 2026-10-03: `grep -rnE "api\.tasks\.(start|complete)\b" --include=*.ts --include=*.tsx .` in a fresh clone of elpiarthera/vantage-peers-dashboard at origin/main 34f6d22 -> task-detail-sheet.tsx:99,100 only. The AUTH_REQUIRED / org throw is the R-16 coded refusal of an unauthorised write at a click, never a render crash.
		const callerScope = await requireAuthenticatedCaller(
			ctx,
			args.callerOrchestrator,
			args.verifiedActor,
			{ proof: args.verifiedPerson, door: "tasks:start" },
			{ proof: args.verifiedOrg, door: "tasks:start" },
		);
		const verifiedOrgSlug = await resolveDoorVerifiedOrg(ctx, args.verifiedOrg, "tasks:start");
		const task = await ctx.db.get(args.taskId);
		if (task === null) {
			throw new ConvexError(
				`TASK_NOT_FOUND: Task ${args.taskId} not found — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}
		await assertRowInVerifiedOrg(ctx, task, verifiedOrgSlug, args.taskId, "tasks:start");
		const memberActor = await authorizeTaskActor(ctx, task, actingNameOf(callerScope, args.callerOrchestrator), args.taskId, callerScope, "tasks:start");

		// Block if any dependsOn tasks are not yet done.
		if (task.dependsOn && task.dependsOn.length > 0) {
			const depDocs = await Promise.all(
				task.dependsOn.map((depId) => ctx.db.get(depId)),
			);
			// A dependency of another tenant (a legacy pointer that crosses orgs) is read
			// as a MISSING one: it is neither a blocker nor named, so its title and
			// status never leave its own organisation.
			const operatorRef = await fleetOperatorRef(ctx.db);
			const blockers = depDocs
				.filter(
					(d): d is NonNullable<typeof d> =>
						d !== null &&
						sameTenantStamp(orgRefOfRow({ clerkOrgId: d.clerkOrgId }), orgRefOfRow({ clerkOrgId: task.clerkOrgId }), operatorRef) &&
						d.status !== "done",
				)
				.map((d) => ({ taskId: d._id, title: d.title, status: d.status }));
			if (blockers.length > 0) {
				throw new ConvexError(
					`DEPENDENCY_NOT_DONE: Cannot start task ${args.taskId} — ${blockers.length} dependency(ies) not yet done — ${JSON.stringify({ taskId: args.taskId, blockers })}`,
				);
			}
		}

		// The assignee's explicit queue: only the task `next_task` would hand out may
		// start, unless a queue coordinator states a reason.
		const outOfOrderReason = await assertStartRespectsQueue(
			ctx,
			task,
			callerScope,
			memberActor,
			args.outOfOrderReason,
		);

		// Block if caller has a different unclosed in_progress task IN THE SAME
		// One in_progress task per orchestrator per project; an undefined
		// project is one shared stream.
		await assertNoConcurrentInProgress(
			ctx,
			actingNameOf(callerScope, args.callerOrchestrator),
			args.taskId,
			task.project,
			callerScope,
		);

		const segments = task.workSegments ?? [];
		const lastIndex = segments.length - 1;
		if (lastIndex >= 0 && segments[lastIndex].end === undefined) {
			throw new ConvexError(
				`START_REFUSED_OPEN_SEGMENT: task ${args.taskId} already has an open work segment — call resume_task if it was paused, or nothing at all if work is already in flight — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}

		const now = Date.now();
		const hasSegments = segments.length > 0;
		const patch: Record<string, unknown> = {
			status: "in_progress" as const,
			updatedAt: now,
			pausedAt: undefined,
		};
		if (memberActor !== undefined) patch.lastActedBy = memberActor;
		if (outOfOrderReason !== undefined) patch.outOfOrderReason = outOfOrderReason;
		if (hasSegments) {
			// Resume — original startedAt is never overwritten, just a new
			// segment opened on top of the existing history.
			const segments: WorkSegment[] = [...(task.workSegments ?? []), { start: now }];
			patch.workSegments = segments;
		} else {
			patch.startedAt = now;
			patch.workSegments = [{ start: now }] satisfies WorkSegment[];
		}
		await ctx.db.patch(args.taskId, patch);
		return null;
	},
});

// Closes the open segment and stops the clock without ending the task.
// Paused is not blocked: the work is still there, just off the clock.

export const pause = mutation({
	args: {
		taskId: v.id("tasks"),
		callerOrchestrator: v.optional(creatorValidator),
		// [P-T5] THE LOCK — see requireAgentCredentialMatch. `callerOrchestrator`
		// (the asserted actor) must equal the verifiedActor's identity.
		verifiedActor: v.optional(verifiedActorValidator),
		// The organisation the MCP transport VERIFIED for the caller. Believed from
		// the fleet service account ONLY (any other caller presenting it is
		// refused); when present the target task's orgId must equal it, else the
		// call is refused with no row changed (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("tasks:pause", …) at mcp-server/src/tools.ts:4867, and from vantage-peers-dashboard components/tasks/task-detail-sheet.tsx:221 via useMutation(api.tasks.pause) (measured: `git grep -nE "api\.tasks\.pause\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		const callerScope = await requireAuthenticatedCaller(
			ctx,
			args.callerOrchestrator,
			args.verifiedActor,
			undefined,
			{ proof: args.verifiedOrg, door: "tasks:pause" },
		);
		const verifiedOrgSlug = await resolveDoorVerifiedOrg(ctx, args.verifiedOrg, "tasks:pause");
		const task = await ctx.db.get(args.taskId);
		if (task === null) {
			throw new ConvexError(
				`TASK_NOT_FOUND: Task ${args.taskId} not found — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}
		await assertRowInVerifiedOrg(ctx, task, verifiedOrgSlug, args.taskId, "tasks:pause");
		const memberActor = await authorizeTaskActor(ctx, task, actingNameOf(callerScope, args.callerOrchestrator), args.taskId, callerScope, "tasks:pause");

		const segments = task.workSegments ?? [];
		const lastIndex = segments.length - 1;
		if (lastIndex < 0 || segments[lastIndex].end !== undefined) {
			throw new ConvexError(
				`PAUSE_REFUSED_NO_OPEN_SEGMENT: task ${args.taskId} has no open work segment to pause — call start_task or resume_task first — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}

		const now = Date.now();
		// Close the trailing segment in place and hand the WHOLE array back —
		// never a fresh array containing only the just-closed segment, which
		// would silently drop every prior segment's history.
		const closedSegments: WorkSegment[] = [
			...segments.slice(0, lastIndex),
			{ ...segments[lastIndex], end: now },
		];

		await ctx.db.patch(args.taskId, {
			status: "todo" as const,
			pausedAt: now,
			workSegments: closedSegments,
			updatedAt: now,
			...(memberActor !== undefined ? { lastActedBy: memberActor } : {}),
		});
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// resume — opens a new work segment on a paused task and returns it to
// in_progress. Mirrors start's concurrency gate and never restarts the clock.
// ─────────────────────────────────────────────────────────────────────────────

export const resume = mutation({
	args: {
		taskId: v.id("tasks"),
		callerOrchestrator: v.optional(creatorValidator),
		// [P-T5] THE LOCK — see requireAgentCredentialMatch. `callerOrchestrator`
		// (the asserted actor) must equal the verifiedActor's identity.
		verifiedActor: v.optional(verifiedActorValidator),
		// The organisation the MCP transport VERIFIED for the caller. Believed from
		// the fleet service account ONLY (any other caller presenting it is
		// refused); when present the target task's orgId must equal it, else the
		// call is refused with no row changed (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("tasks:resume", …) at mcp-server/src/tools.ts:4916, and from vantage-peers-dashboard components/tasks/task-detail-sheet.tsx:222 via useMutation(api.tasks.resume) (measured: `git grep -nE "api\.tasks\.resume\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		const callerScope = await requireAuthenticatedCaller(
			ctx,
			args.callerOrchestrator,
			args.verifiedActor,
			undefined,
			{ proof: args.verifiedOrg, door: "tasks:resume" },
		);
		const verifiedOrgSlug = await resolveDoorVerifiedOrg(ctx, args.verifiedOrg, "tasks:resume");
		const task = await ctx.db.get(args.taskId);
		if (task === null) {
			throw new ConvexError(
				`TASK_NOT_FOUND: Task ${args.taskId} not found — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}
		await assertRowInVerifiedOrg(ctx, task, verifiedOrgSlug, args.taskId, "tasks:resume");
		const memberActor = await authorizeTaskActor(ctx, task, actingNameOf(callerScope, args.callerOrchestrator), args.taskId, callerScope, "tasks:resume");

		if (task.pausedAt === undefined) {
			throw new ConvexError(
				`RESUME_REFUSED_NOT_PAUSED: task ${args.taskId} is not paused — call pause_task first — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}

		await assertNoConcurrentInProgress(
			ctx,
			actingNameOf(callerScope, args.callerOrchestrator),
			args.taskId,
			task.project,
			callerScope,
		);

		const now = Date.now();
		const segments: WorkSegment[] = [...(task.workSegments ?? []), { start: now }];
		await ctx.db.patch(args.taskId, {
			status: "in_progress" as const,
			pausedAt: undefined,
			workSegments: segments,
			updatedAt: now,
			...(memberActor !== undefined ? { lastActedBy: memberActor } : {}),
		});
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// correctSegment — restates the real boundaries of ONE recorded work
// segment (e.g. a station's session ended without pause_task, leaving a
// segment open for days). The original machine-recorded span is kept,
// never overwritten: the corrected segment carries a `correction` object
// naming the original bounds, who corrected it, why, and when. A
// correction can only SHRINK a span to lie inside what the machine
// recorded — it can never extend it or move it outside that span, and the
// cap (getMaxSegmentMinutes) still applies to the corrected duration. One
// correction per segment; a segment already corrected is refused. A DONE
// task is correctable too (billing corrections): completedAt is untouched and
// actualMinutes/durationSource are re-derived from the corrected segments by
// the closure gate's own derivation. A cancelled task is refused.
// ─────────────────────────────────────────────────────────────────────────────

export const correctSegment = mutation({
	args: {
		taskId: v.id("tasks"),
		segmentIndex: v.number(),
		start: v.number(),
		end: v.number(),
		reason: v.string(),
		callerOrchestrator: v.optional(creatorValidator),
		// [P-T5] THE LOCK — see requireAgentCredentialMatch. `callerOrchestrator`
		// (the asserted actor) must equal the verifiedActor's identity.
		verifiedActor: v.optional(verifiedActorValidator),
		// The organisation the MCP transport VERIFIED for the caller. Believed from
		// the fleet service account ONLY (any other caller presenting it is
		// refused); when present the target task's orgId must equal it, else the
		// call is refused with no row changed (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("tasks:correctSegment", …) at mcp-server/src/tools.ts:4985 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		const callerScope = await requireAuthenticatedCaller(
			ctx,
			args.callerOrchestrator,
			args.verifiedActor,
			undefined,
			{ proof: args.verifiedOrg, door: "tasks:correctSegment" },
		);
		const verifiedOrgSlug = await resolveDoorVerifiedOrg(ctx, args.verifiedOrg, "tasks:correctSegment");
		const task = await ctx.db.get(args.taskId);
		if (task === null) {
			throw new ConvexError(
				`TASK_NOT_FOUND: Task ${args.taskId} not found — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}
		await assertRowInVerifiedOrg(ctx, task, verifiedOrgSlug, args.taskId, "tasks:correctSegment");
		assertTaskCallerAuthorized(task, args.callerOrchestrator, args.taskId, callerScope);
		// assertTaskCallerAuthorized above already refuses an undefined
		// callerOrchestrator (RBAC_DENIED) — this narrows the type for the
		// `correction.by` write below, mirroring attachReviewArtifact's
		// explicit undefined check.
		const callerOrchestrator = actingNameOf(callerScope, args.callerOrchestrator);
		if (callerOrchestrator === undefined) {
			throw new ConvexError(
				`RBAC_DENIED: callerOrchestrator is required to correct a work segment — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		}

		// A cancelled task is not billed: its segments stay frozen. A DONE task is
		// billed, so its segments MUST be correctable (task
		// k170j2ywx4pc9deyqrk8k6ak8x8m0wvw) — without reopening it, which would
		// re-stamp completedAt and move the billing month.
		if (task.status === "cancelled") {
			throw new ConvexError(
				`SEGMENT_CORRECTION_REFUSED: task ${args.taskId} is cancelled — a cancelled task is not billed, so its work segments cannot be corrected — ${JSON.stringify({ taskId: args.taskId, status: task.status })}`,
			);
		}

		const reason = args.reason.trim();
		if (reason.replace(/\s/g, "").length < 12) {
			throw new ConvexError(
				`SEGMENT_CORRECTION_REFUSED: reason must be at least 12 non-space characters — ${JSON.stringify({ taskId: args.taskId, segmentIndex: args.segmentIndex, reason: args.reason })}`,
			);
		}

		const segments = task.workSegments ?? [];
		const original = segments[args.segmentIndex];
		if (original === undefined) {
			throw new ConvexError(
				`SEGMENT_CORRECTION_REFUSED: task ${args.taskId} has no work segment at index ${args.segmentIndex} — ${JSON.stringify({ taskId: args.taskId, segmentIndex: args.segmentIndex, segmentCount: segments.length })}`,
			);
		}
		if (original.correction !== undefined) {
			throw new ConvexError(
				`SEGMENT_CORRECTION_REFUSED: task ${args.taskId} segment ${args.segmentIndex} was already corrected — one correction per segment keeps the audit simple — ${JSON.stringify({ taskId: args.taskId, segmentIndex: args.segmentIndex, priorCorrection: original.correction })}`,
			);
		}

		if (args.start >= args.end) {
			throw new ConvexError(
				`SEGMENT_CORRECTION_REFUSED: corrected start must be before end — ${JSON.stringify({ taskId: args.taskId, segmentIndex: args.segmentIndex, start: args.start, end: args.end })}`,
			);
		}

		const now = Date.now();
		const originalEndBound = original.end ?? now;
		if (args.start < original.start || args.end > originalEndBound) {
			throw new ConvexError(
				`SEGMENT_CORRECTION_REFUSED: corrected span [${args.start}, ${args.end}] must lie inside the recorded span [${original.start}, ${originalEndBound}] — a correction can only shrink a span, never extend it or move it outside what the machine recorded — ${JSON.stringify({ taskId: args.taskId, segmentIndex: args.segmentIndex, originalStart: original.start, originalEnd: original.end ?? null, correctedStart: args.start, correctedEnd: args.end })}`,
			);
		}

		const maxMinutes = await getMaxSegmentMinutes(ctx);
		const correctedMinutes = Math.round((args.end - args.start) / 60_000);
		if (correctedMinutes > maxMinutes) {
			throw new ConvexError(
				`SEGMENT_CORRECTION_REFUSED: corrected span is ${correctedMinutes} minutes, exceeding the configured maximum of ${maxMinutes} minutes — the cap still applies; a correction states real boundaries, it does not exceed them — ${JSON.stringify({ taskId: args.taskId, segmentIndex: args.segmentIndex, correctedMinutes, maxMinutes })}`,
			);
		}

		const originalStart = original.start;
		const originalEnd = original.end;
		const correctedSegment: WorkSegment = {
			start: args.start,
			end: args.end,
			correction: {
				originalStart,
				originalEnd,
				reason,
				by: callerOrchestrator,
				at: now,
			},
		};

		const newSegments: WorkSegment[] = [
			...segments.slice(0, args.segmentIndex),
			correctedSegment,
			...segments.slice(args.segmentIndex + 1),
		];

		// A done task's billed total is derived from its segments at closure, so it
		// is re-derived here with the closure gate's OWN derivation
		// (closeSegmentsForCompletion — no second formula). The original
		// completionNote is passed so an attested over-cap session is derived the
		// same way it was at closure. completedAt is never in this patch.
		const rederived =
			task.status === "done"
				? await closeSegmentsForCompletion(
						ctx,
						{ _id: task._id, workSegments: newSegments },
						now,
						task.completionNote,
					)
				: undefined;

		await ctx.db.patch(args.taskId, {
			workSegments: newSegments,
			...(rederived !== undefined
				? {
						actualMinutes: rederived.actualMinutes,
						durationSource: rederived.durationSource,
					}
				: {}),
			updatedAt: now,
		});

		console.log(
			"SEGMENT_CORRECTED",
			JSON.stringify({
				taskId: args.taskId,
				segmentIndex: args.segmentIndex,
				originalStart,
				originalEnd,
				start: args.start,
				end: args.end,
				reason,
				by: callerOrchestrator,
			}),
		);

		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// checkout — atomically claim a task (only if status=todo)
// ─────────────────────────────────────────────────────────────────────────────

export const checkout = mutation({
	args: {
		taskId: v.id("tasks"),
		callerOrchestrator: creatorValidator,
		callerInstance: v.optional(v.string()),
		// [P-T5] THE LOCK — see requireAgentCredentialMatch. `callerOrchestrator`
		// (the asserted actor) must equal the verifiedActor's identity.
		verifiedActor: v.optional(verifiedActorValidator),
		// The organisation the MCP transport VERIFIED for the caller. Believed from
		// the fleet service account ONLY (any other caller presenting it is
		// refused); when present the target task's orgId must equal it, else the
		// call is refused with no row changed (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({ claimed: v.boolean(), reason: v.optional(v.string()) }),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("tasks:checkout", …) at mcp-server/src/tools.ts:5040 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		const callerScope = await requireAuthenticatedCaller(
			ctx,
			args.callerOrchestrator,
			args.verifiedActor,
			undefined,
			{ proof: args.verifiedOrg, door: "tasks:checkout" },
		);
		const verifiedOrgSlug = await resolveDoorVerifiedOrg(ctx, args.verifiedOrg, "tasks:checkout");
		const task = await ctx.db.get(args.taskId);
		if (!task) {
			return { claimed: false, reason: "Task not found" };
		}
		await assertRowInVerifiedOrg(ctx, task, verifiedOrgSlug, args.taskId, "tasks:checkout");
		// Tenant gate — claiming a row is a write on it.
		assertTaskVisibleToCaller(task, callerScope, args.taskId);
		if (task.status !== "todo") {
			return {
				claimed: false,
				reason: `Task already ${task.status}${task.claimedByInstance ? ` by ${task.claimedByInstance}` : ""}`,
			};
		}
		// A paused task is also status "todo" — without this guard anyone
		// could reclaim it here and overwrite the original startedAt below.
		if (task.pausedAt !== undefined) {
			return {
				claimed: false,
				reason: "Task is paused — resume_task, not checkout_task, to reclaim it",
			};
		}
		// A "todo" task can carry an open trailing segment: block_task leaves
		// one open, and the reciprocal unblock doesn't close it either.
		// Overwriting workSegments here would silently strand that time,
		// same as a bare double-start.
		const existingSegments = task.workSegments ?? [];
		const lastExistingIndex = existingSegments.length - 1;
		if (
			lastExistingIndex >= 0 &&
			existingSegments[lastExistingIndex].end === undefined
		) {
			return {
				claimed: false,
				reason: "Task already has an open work segment — resume_task, not checkout_task, to reclaim it",
			};
		}
		const now = Date.now();
		await ctx.db.patch(args.taskId, {
			status: "in_progress",
			claimedByInstance: args.callerInstance,
			startedAt: now,
			workSegments: [{ start: now }] satisfies WorkSegment[],
			updatedAt: now,
		});
		return { claimed: true };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// deleteTask — hard delete, owner-only (createdBy must match caller)
// ─────────────────────────────────────────────────────────────────────────────

export const deleteTask = mutation({
	args: {
		taskId: v.id("tasks"),
		callerOrchestrator: v.optional(creatorValidator),
		// [P-T5] THE LOCK — see requireAgentCredentialMatch. `callerOrchestrator`
		// (the asserted actor) must equal the verifiedActor's identity.
		verifiedActor: v.optional(verifiedActorValidator),
		// The organisation the MCP transport VERIFIED for the caller. Believed from
		// the fleet service account ONLY (any other caller presenting it is
		// refused); when present the target task's orgId must equal it, else the
		// call is refused with no row changed (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({ deleted: v.boolean() }),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("tasks:deleteTask", …) at mcp-server/src/tools.ts:4861, and from vantage-peers-dashboard components/tasks/task-detail-sheet.tsx:224 via useMutation(api.tasks.deleteTask) (measured: `git grep -nE "api\.tasks\.deleteTask\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		const callerScope = await requireAuthenticatedCaller(
			ctx,
			args.callerOrchestrator,
			args.verifiedActor,
			undefined,
			{ proof: args.verifiedOrg, door: "tasks:deleteTask" },
		);
		const verifiedOrgSlug = await resolveDoorVerifiedOrg(ctx, args.verifiedOrg, "tasks:deleteTask");
		const task = await ctx.db.get(args.taskId);
		if (!task)
			throw new ConvexError(
				`TASK_NOT_FOUND: Task ${args.taskId} not found — ${JSON.stringify({ taskId: args.taskId })}`,
			);
		await assertRowInVerifiedOrg(ctx, task, verifiedOrgSlug, args.taskId, "tasks:deleteTask");
		// Tenant gate — a hard delete of another organisation's row is the
		// worst case of the write surface.
		assertTaskVisibleToCaller(task, callerScope, args.taskId);

		if (args.callerOrchestrator === undefined) {
			// HUMAN path: own-org task (checked above and again in the helper),
			// writer role AND org:admin. The actor is recorded by the helper's
			// contract; a hard delete leaves no row to carry it.
			await resolveHumanActor(ctx, callerScope, {
				door: "tasks:deleteTask",
				task,
				taskId: args.taskId,
				adminOnly: true,
			});
			await removeEdgesOfChild(ctx, args.taskId);
			await ctx.db.delete(args.taskId);
			return { deleted: true };
		}
		const actingName = actingNameOf(callerScope, args.callerOrchestrator);
		if (
			!isFleetSystemCaller(callerScope, actingName) &&
			(callerScope.callerActorId === undefined ||
				task.createdById !== callerScope.callerActorId)
		) {
			throw new ConvexError(
				`RBAC_DENIED: Only ${task.createdBy} (creator) or system can delete task ${args.taskId} — ${JSON.stringify({ caller: actingName, creator: task.createdBy, taskId: args.taskId })}`,
			);
		}

		await removeEdgesOfChild(ctx, args.taskId);
		await ctx.db.delete(args.taskId);
		return { deleted: true };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listByMission — list tasks filtered by missionId
//
// New in v1.1 (same pattern as `list`):
//   fields="lite" — compact projection: {_id,_creationTime,title,status,priority,assignedTo,missionId}
//   fields="full" (default) — full doc (backward-compatible)
//   status="open"    — expands to ["todo","in_progress","review","blocked"]
//   status="active"  — expands to ["todo","in_progress"]
//   status=["todo","in_progress"] — multi-value array (no alias mixing)
// ─────────────────────────────────────────────────────────────────────────────

export const listByMission = query({
	args: {
		missionId: v.id("missions"),
		status: v.optional(v.union(v.string(), v.array(v.string()))),
		limit: v.optional(v.number()),
		fields: v.optional(v.union(v.literal("lite"), v.literal("full"))),
		createdBy: v.optional(creatorValidator),
		updatedSince: v.optional(v.number()),
		// S3.3 B8 follow-up batch 2 — cursor paging anchor (newest-first).
		createdBefore: v.optional(v.number()),
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer; the read runs under that org's member scope
		// (convex/lib/verifiedOrg.ts). Absent = unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	// Returns validator omitted because union of full+lite produces overly strict types vs Doc<"tasks"> optionality
	handler: async (ctx, args) => {
		// Same mechanism as `list`: the verified scope, fail-closed. Anonymous /
		// no-organisation callers get a typed-empty result; an org member is
		// served only rows its own tenant stamped (filterByOrgScope below).
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"tasks:listByMission",
		);
		if (scope.refused) return [];
		if (!scope.isMaster && scope.orgClerkId === undefined) return [];
		const statuses = expandTaskStatuses(args.status);
		const lite = args.fields === "lite";
		const missionId = args.missionId;
		const createdBy = args.createdBy;
		const updatedSince = args.updatedSince;
		// v2.3.3 — auto-clamp limit when fields=full + no explicit limit
		const explicitLimit = args.limit !== undefined;
		let limit = args.limit ?? 50;
		if (!explicitLimit && !lite) {
			limit = 30;
			console.warn(
				`[tasks.listByMission] auto-clamp: limit=30 applied (fields=full, no explicit limit).`,
			);
		}

		// Day 163 (Pi, k171rbm2txe42jxzddyqakbg7n8ch7zr) — same defect and same
		// fix as `runTasksList` above: `createdBefore` was omitted from
		// `needsWideScan`, so a cursor-only call fetched only `limit` rows and
		// then filtered them all out. Included here too.
		const before = args.createdBefore;
		// Eta REVISE on PR #1194 @147d260 — same multi-status/no-status
		// widen-gap as `runTasksList` above: `by_mission` is
		// ["missionId","status"], so with only `missionId` pinned the
		// remaining rows are ordered by `status` first, then
		// `_creationTime` — not pure creation-time order. A narrow
		// `.take(limit)` on a multi-status (or no-status) request grabs
		// `limit` rows skewed to one status bucket, not the union's
		// most-recent. Always widen for those; single-status is unaffected
		// (untouched, per Eta's confirmation on the assignee/index-push path).
		const needsWideScan =
			createdBy !== undefined ||
			updatedSince !== undefined ||
			before !== undefined ||
			statuses === undefined ||
			statuses.length > 1;
		const fetchCap = needsWideScan ? TASK_LIST_SCAN_CAP + 1 : limit;
		// Preferred fix — push the cursor bound into the `by_mission` index
		// range (["missionId","status"], `_creationTime` implicit last field)
		// when a single status is pinned and updatedSince doesn't already
		// occupy the range slot. Unbounded, no SCAN_CAP dependency.
		const canPushCursorIntoIndex =
			before !== undefined &&
			updatedSince === undefined &&
			statuses !== undefined &&
			statuses.length === 1;

		type TaskRow = Doc<"tasks">;
		// The overflow guard below counts the population the INDEX RETURNED, never
		// what survives this in-memory filter: a truncated scan whose window holds
		// no row of the requested statuses filters down to nothing and would
		// otherwise pass the guard as a complete (empty) answer.
		let rawScanCount: number | undefined;
		const applyStatusFilter = (rows: TaskRow[]) => {
			rawScanCount = rows.length;
			if (statuses === undefined) return rows;
			if (statuses.length === 1)
				return rows.filter((r) => r.status === statuses[0]);
			return rows.filter((r) => statuses.includes(r.status));
		};

		let allRows: TaskRow[];

		// Org member: ORG-KEYED index, never the fleet-wide by_mission. The tenant
		// is the leading equality, so another org's rows of this mission id are
		// never fetched and the scan cap bounds the member's own mission. Rows
		// with no `orgId` never match `eq("orgId", slug)`: unstamped rows stay
		// master-only. One query per status bucket (newest-first because `status`
		// is pinned), each bounded by the cursor inside the index range; merged
		// by creation time below, so the page is the true newest `limit` of the
		// status union.
		const memberOrg = !scope.isMaster ? (scope.orgClerkId ?? null) : null;
		if (memberOrg !== null) {
			const statusList: TaskStatus[] =
				statuses !== undefined ? statuses : [...TASK_STATUSES];
			const memberWide = createdBy !== undefined || updatedSince !== undefined;
			const memberFetch = memberWide ? TASK_LIST_SCAN_CAP + 1 : limit;
			const upper = before ?? Number.MAX_VALUE;
			const buckets = await Promise.all(
				statusList.map(
					async (status) =>
						await ctx.db
							.query("tasks")
							.withIndex("by_orgId_mission_status_clerk_id", (i) =>
								i
									.eq("clerkOrgId", memberOrg)
									.eq("missionId", missionId)
									.eq("status", status)
									.lt("_creationTime", upper),
							)
							.order("desc")
							.take(memberFetch),
				),
			);
			if (memberWide && buckets.some((b) => b.length > TASK_LIST_SCAN_CAP)) {
				throw new ConvexError(
					`tasks.listByMission: SCAN_CAP_EXCEEDED — widened scan for updatedSince/createdBy hit the cap of ${TASK_LIST_SCAN_CAP} candidate rows of your organisation before the filter ran. The result would be incomplete and indistinguishable from a full match. Narrow with status.`,
				);
			}
			allRows = buckets.flat();
		} else if (statuses !== undefined && statuses.length === 1) {
			allRows = await ctx.db
				.query("tasks")
				.withIndex("by_mission", (q) => {
					const base = q.eq("missionId", missionId).eq("status", statuses[0]);
					return canPushCursorIntoIndex
						? base.lt("_creationTime", before as number)
						: base;
				})
				.order("desc")
				.take(canPushCursorIntoIndex ? limit : fetchCap);
		} else {
			const base = await ctx.db
				.query("tasks")
				.withIndex("by_mission", (q) => q.eq("missionId", missionId))
				.order("desc")
				.take(fetchCap);
			allRows = applyStatusFilter(base);
		}

		// Refuse a silently-incomplete page — see `list` above for rationale.
		// Unlike `list`, this branch (missionId) was not measured to exceed the
		// cap in production, so no index was added here — the fetch is still a
		// fixed-size widened scan and "shrink the updatedSince window" would be
		// a false remedy (narrowing the window doesn't change what got fetched).
		// Left out of the message on purpose.
		if (
			memberOrg === null &&
			needsWideScan &&
			(rawScanCount ?? allRows.length) > TASK_LIST_SCAN_CAP
		) {
			throw new ConvexError(
				`tasks.listByMission: SCAN_CAP_EXCEEDED — widened scan for updatedSince/createdBy/createdBefore hit the cap of ${TASK_LIST_SCAN_CAP} candidate rows before the filter ran. The result would be incomplete and indistinguishable from a full match. Narrow with status.`,
			);
		}

		// v2.3.3 — apply createdBy + updatedSince in-memory
		// Tenant gate + roster (see the scope resolved at the top).
		let filtered = filterByOrgScope(allRows, scope);
		if (createdBy !== undefined) {
			filtered = filtered.filter((r) => r.createdBy === createdBy);
		}
		if (updatedSince !== undefined) {
			filtered = filtered.filter((r) => (r.updatedAt ?? 0) >= updatedSince);
		}
		// Day 163 fix — cursor filter MUST run BEFORE the re-bound to `limit`
		// (same ordering bug as `runTasksList`). No-op on the index-pushed
		// branch above; the actual fix on the wide-scan fallback branch.
		if (before !== undefined) {
			filtered = filtered.filter((r) => r._creationTime < before);
		}
		// Eta REVISE on PR #1194 @147d260 — same re-sort fix as
		// `runTasksList`: the multi-status/no-status branch above fetches
		// through `by_mission` with only `missionId` pinned, so the returned
		// array is ordered by `status` first, then `_creationTime` — not
		// creation-time alone. No-op on the single-status index-push branch.
		filtered = [...filtered].sort((a, b) => b._creationTime - a._creationTime);
		// Re-bound to the requested page size now that every filter AND the
		// creation-time re-sort — including the cursor — has run over the
		// full candidate set.
		filtered = filtered.slice(0, limit);

		if (lite) return filtered.map(projectTaskLite);
		return filtered.map(withDeliverableDivergence);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listOverdue — fetch tasks that are past their due date
// ─────────────────────────────────────────────────────────────────────────────

export const listOverdue = query({
	args: {
		assignedTo: v.optional(assigneeValidator),
		limit: v.optional(v.number()),
		// R-54: the fleet service account is served only inside a transport-verified
		// organisation (convex/lib/taskDoorClaim.ts).
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	handler: async (ctx, args) => {
		// Same mechanism as `list`: the verified scope, fail-closed. An
		// anonymous caller, or one signed in with no organisation, is served a
		// typed-empty result; an org member is served only its own tenant's
		// rows (tenant gate, then roster).
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		if (transportScope.refused) return [];
		await requireClaimedCaller(
			ctx,
			transportScope,
			{ verifiedActor: args.verifiedActor, verifiedOrg: args.verifiedOrg },
			"tasks:listOverdue",
		);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"tasks:listOverdue",
		);
		const now = Date.now();
		const limit = args.limit ?? 50;

		// R-55: every caller predicate is INSIDE the read, before `.take(limit)`:
		// the tenant gate and roster (taskScopeReach), and the assignee. Cutting the
		// window first let another tenant's, or a non-admitted assignee's, overdue
		// rows fill it and left the caller's own out.
		const reach = taskScopeReach(scope);
		if (reach.reach === "none") return [];
		// M7: the assignee BY ID, in the caller's own org; a label naming no agent
		// there matches nothing.
		const assigneeId =
			args.assignedTo === undefined || args.assignedTo === ""
				? undefined
				: await assigneeIdForRead(ctx, scope, args.assignedTo);
		if (args.assignedTo && assigneeId === undefined) return [];
		const scopeFilter = taskRowFilter(
			reach,
			...(assigneeId === undefined
				? []
				: [(q: TaskFilterBuilder) => q.eq(q.field("assignedToId"), assigneeId)]),
		);

		// A tenant caller's organisation ID is also the index range. The fleet
		// scans the table as before.
		const memberOrgId = reach.reach === "tenant" ? scope.orgClerkId : undefined;
		const candidates =
			memberOrgId === undefined
				? ctx.db.query("tasks")
				: ctx.db
						.query("tasks")
						.withIndex("by_orgId_clerk_id", (q) =>
							q.eq("clerkOrgId", memberOrgId),
						);

		const overdue = candidates.filter((q) =>
			q.and(
				q.neq(q.field("status"), "done"),
				// Day 157 — a cancelled task is a terminal, non-actionable state;
				// it must never surface as "overdue" (MAJOR #2, convex-reviewer).
				q.neq(q.field("status"), "cancelled"),
				q.neq(q.field("dueDate"), undefined),
				q.lt(q.field("dueDate"), now),
			),
		);
		const rows = await (scopeFilter === undefined
			? overdue
			: overdue.filter(scopeFilter)
		).take(limit);
		return rows.map(withDeliverableDivergence);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// DEPLOY TASK TITLE PATTERN
// "[Deploy] PR #<prNumber> merged — deploy <repo> to prod"
// ─────────────────────────────────────────────────────────────────────────────
const DEPLOY_TITLE_RE =
	/^\[Deploy\] PR #(\d+) merged — deploy ([\w-]+) to prod$/;

/**
 * Parse a deploy task title into (prNumber, repo) tuple.
 * Returns null if the title does not match the expected pattern.
 */
function parseDeployTitle(
	title: string,
): { prNumber: number; repo: string } | null {
	const m = DEPLOY_TITLE_RE.exec(title);
	if (!m) return null;
	return { prNumber: parseInt(m[1], 10), repo: m[2] };
}

// A project's own githubRepoMapping row count (distinct repos mapped to one
// project slug, e.g. a monorepo split across a few repos) — structurally a
// handful, never fleet-wide. 200 is generous headroom; CAP+1 proves
// truncation rather than silently guessing a tiebreak winner from a partial
// set. Shared by every call site below that used to run its own unbounded
// `ctx.db.query("githubRepoMapping").collect()` (issue #1276's class, not
// just its cron instance — see resolveStaleDeployTasksForProject usage at
// `complete` and createDeployTaskWithDedup below).
export const REPO_MAPPING_PER_PROJECT_SCAN_CAP = 200;

/**
 * Resolve the single "winning" githubRepoMapping row for a project, reading
 * ONLY that project's own rows via the `by_project` index — never the whole
 * table. Bug-5 tiebreaker (unchanged from the pre-#1276-fix inline logic
 * duplicated across three call sites): prefer the row with the most-recent
 * `lastDeployedAt > 0`; fall back to the newest `_creationTime`.
 *
 * `truncated: true` means this project's own row set overflowed its cap —
 * the caller must treat the mapping as UNRESOLVED (never guess a winner
 * from a partial set), exactly the "measure or refuse, never guess"
 * doctrine `resolveStaleDeployTasks`'s `truncated` field already reports.
 */
/**
 * The repo mapping a completing task may reach: its `project`, resolved inside
 * the audience of the task's own server-stamped orgId (fleet task: fleet rows;
 * operator-org task: fleet + own rows; client-org task: own rows only).
 */
async function resolveRepoMappingForTask(
	ctx: MutationCtx,
	task: Doc<"tasks">,
): Promise<{ row: Doc<"githubRepoMapping"> | null; truncated: boolean }> {
	if (!task.project) return { row: null, truncated: false };
	const audience = await audienceForOrg(ctx, task);
	return await resolveGithubRepoMappingForProject(ctx, task.project, audience);
}

async function resolveGithubRepoMappingForProject(
	ctx: MutationCtx,
	project: string,
	audience: MappingAudience,
): Promise<{ row: Doc<"githubRepoMapping"> | null; truncated: boolean }> {
	const projectRows = await ctx.db
		.query("githubRepoMapping")
		.withIndex("by_project", (q) => q.eq("project", project))
		.take(REPO_MAPPING_PER_PROJECT_SCAN_CAP + 1);
	if (projectRows.length > REPO_MAPPING_PER_PROJECT_SCAN_CAP) {
		return { row: null, truncated: true };
	}
	// TENANT: `project` is a free string two orgs may both use. Only the rows
	// the acting task's own tenant may reach take part in the tiebreak below.
	// PROOF: an org-owned row routes only while its GitHub-owner binding is
	// active; a revoked binding drops the row out of every consumer below.
	const group: Doc<"githubRepoMapping">[] = [];
	for (const m of projectRows) {
		if (mappingInAudience(m, audience) && (await mappingIsProven(ctx, m))) group.push(m);
	}
	if (group.length === 0) {
		return { row: null, truncated: false };
	}
	const withDeploy = group.filter(
		(m) => m.lastDeployedAt !== undefined && m.lastDeployedAt > 0,
	);
	const winner =
		withDeploy.length > 0
			? withDeploy.reduce((a, b) =>
					(a.lastDeployedAt ?? 0) >= (b.lastDeployedAt ?? 0) ? a : b,
				)
			: group.reduce((a, b) => (a._creationTime >= b._creationTime ? a : b));
	return { row: winner, truncated: false };
}

// ─────────────────────────────────────────────────────────────────────────────
// createDeployTaskWithDedup — Fix 1 + Fix 3
//
// Fix 1 (pre-create dedup): if an open deploy task already exists for the same
//   (repo, prNumber) tuple, skip creating a new one and return the existing ID.
//
// Fix 3 (post-create supersede): after creating a new deploy task, mark every
//   other older open deploy task for the same (repo, prNumber) as "done" with
//   completionNote "[SUPERSEDED-BY-k<newId>] <originalTitle>\nfriction_observed:
//   superseded-by-newer-deploy-task".
//
// Called from convex/http.ts GitHub webhook handler (PR merged event).
// ─────────────────────────────────────────────────────────────────────────────
/** Open tasks of one project read per status by createDeployTaskWithDedup (R-31). */
const DEPLOY_DEDUP_SCAN_CAP = 500;

export const createDeployTaskWithDedup = internalMutation({
	args: {
		title: v.string(),
		description: v.optional(v.string()),
		project: v.optional(v.string()),
		assignedTo: assigneeValidator,
		priority: priorityValidator,
		createdBy: creatorValidator,
		tags: v.optional(v.array(v.string())),
		// Day 98 (k173yr5n1) Mechanism (a) — PR merge timestamp (Unix ms).
		// If githubRepoMapping.lastDeployedAt > prMergedAt, the PR was shipped
		// via a bundled deploy that completed AFTER it merged; no per-PR Deploy
		// task is created and null is returned. Omit to disable the dedup
		// (preserves pre-Day 98 behavior for callers not yet plumbing mergedAt).
		prMergedAt: v.optional(v.number()),
	},
	returns: v.union(v.id("tasks"), v.null()),
	handler: async (ctx, rawArgs) => {
		// Both inserts below write `project` from these args; refused up front so
		// neither path (parsed title / free-form title) can write a project-less row.
		const args = {
			...rawArgs,
			project: requireProject(
				rawArgs.project,
				"tasks:createDeployTaskWithDedup",
			),
		};
		const parsed = parseDeployTitle(args.title);
		if (!parsed) {
			// Unexpected title format — fall through to plain create with no dedup.
			const now = Date.now();
			// Strip Day 98 arg (not a task column).
			const { prMergedAt: _ignored, ...taskArgs } = args;
			return await ctx.db.insert("tasks", {
				...taskArgs,
				status: "todo" as const,
				// TENANT: fleet/master, decided explicitly. This internalMutation
				// is the deploy-task automation driven by this repo's own GitHub
				// events; it has no Clerk principal and no client org could own a
				// deploy chore for the fleet's own PRs. Master reads it via leg 1.
				orgId: undefined,
				...(await taskActorIdFields(ctx, undefined, {
					createdBy: args.createdBy,
					assignedTo: args.assignedTo,
				})),
				createdAt: now,
				updatedAt: now,
			});
		}

		const { prNumber, repo } = parsed;

		// ── Day 98 Mechanism (a): bundled-deploy dedup by timestamp ───────────
		// If we have prMergedAt AND the repo has a lastDeployedAt newer than
		// the PR merge, this PR was shipped as part of a bundled deploy chain
		// (e.g. C5/Day93 release that bundled #683 + #684 + #685). No new task.
		//
		// Day 98 F1 — the slug captured by DEPLOY_TITLE_RE is the project name
		// (e.g. "vantage-memory") because http.ts builds titles from
		// `mapping.project`. Production githubRepoMapping rows are keyed by
		// full path (`repo: "vantageos-agency/vantage-peers"`), so the prior
		// withIndex by_repo lookup never matched — `lastDeployedAt` was
		// effectively unreadable here. Fix: look up by `project` field.
		//
		// Issue #1276-class fix (this task) — the "scan is fine, ≲ 50 mappings
		// fleet-wide" comment above was exactly the config-corpus assumption
		// that stopped being safe once githubRepoMapping accumulates over the
		// fleet's entire lifetime; this ran on EVERY GitHub PR-merge webhook,
		// not just a 6-hourly cron. `resolveGithubRepoMappingForProject` reads
		// ONLY this project's own rows via `by_project` — same shared helper
		// `resolveStaleDeployTasks` and `complete` now use, same Bug-5
		// tiebreaker, zero behavior change.
		if (args.prMergedAt !== undefined) {
			const { row: mapping, truncated: mappingTruncated } =
				await resolveGithubRepoMappingForProject(ctx, repo, FLEET_AUDIENCE);
			if (mappingTruncated) {
				// This project's own mapping-row set overflowed its cap (structurally
				// near-impossible — see REPO_MAPPING_PER_PROJECT_SCAN_CAP). Refuse to
				// guess: fall through to normal dedup/create rather than silently
				// treating an unresolved mapping as "no bundled deploy happened".
			} else if (
				mapping &&
				mapping.lastDeployedAt !== undefined &&
				mapping.lastDeployedAt > args.prMergedAt
			) {
				return null;
			}
		}

		// ── Fix 1: pre-create dedup ───────────────────────────────────────────
		// Scan open tasks with "by_status" index for statuses that are not done,
		// then filter in memory for matching (repo, prNumber) in title.
		// We check the four open statuses to keep the query bounded.
		const OPEN_STATUSES = ["todo", "in_progress", "review", "blocked"] as const;

		// Bounded (R-31): read through `by_project` ([project, status]) — the deploy
		// title's repo slug IS the project the task is created under (see the
		// Day 98 F1 note above) — at most DEPLOY_DEDUP_SCAN_CAP rows per status,
		// never the whole open-task population. A deploy task filed under another
		// project is a different partition and is not scanned.
		const existing: Doc<"tasks">[] = [];
		for (const status of OPEN_STATUSES) {
			const batch = await ctx.db
				.query("tasks")
				.withIndex("by_project", (q) =>
					q.eq("project", repo).eq("status", status),
				)
				.take(DEPLOY_DEDUP_SCAN_CAP);
			for (const t of batch) {
				const p = parseDeployTitle(t.title);
				if (p && p.prNumber === prNumber && p.repo === repo) {
					existing.push(t);
				}
			}
		}

		if (existing.length > 0) {
			// At least one open deploy task for the same (repo, prNumber) exists.
			// Skip creating a duplicate — return the most-recently-created one.
			const newest = existing.reduce((a, b) =>
				a.createdAt > b.createdAt ? a : b,
			);
			return newest._id;
		}

		// ── Create the new deploy task ────────────────────────────────────────
		const now = Date.now();
		// Strip Day 98 arg (not a task column).
		const { prMergedAt: _ignoredMergedAt, ...taskArgs } = args;
		const newId = await ctx.db.insert("tasks", {
			...taskArgs,
			status: "todo" as const,
			// TENANT: fleet/master — same deploy-automation justification as the
			// early-return insert above in this same mutation.
			orgId: undefined,
			...(await taskActorIdFields(ctx, undefined, {
				createdBy: args.createdBy,
				assignedTo: args.assignedTo,
			})),
			createdAt: now,
			updatedAt: now,
		});

		// ── Fix 3: post-create supersede ─────────────────────────────────────
		// Find any open deploy tasks for (repo, prNumber) created before newId.
		// (There should be none due to Fix 1, but defend against race conditions.)
		const toSupersede: Doc<"tasks">[] = [];
		for (const status of OPEN_STATUSES) {
			const batch = await ctx.db
				.query("tasks")
				.withIndex("by_project", (q) =>
					q.eq("project", repo).eq("status", status),
				)
				.take(DEPLOY_DEDUP_SCAN_CAP);
			for (const t of batch) {
				if (t._id === newId) continue;
				const p = parseDeployTitle(t.title);
				if (p && p.prNumber === prNumber && p.repo === repo) {
					toSupersede.push(t);
				}
			}
		}

		for (const stale of toSupersede) {
			const closedSegmentsOnSupersede = closeTrailingSegmentOnExit(
				stale,
				stale.status,
				"done",
				now,
			);
			await ctx.db.patch(stale._id, {
				status: "done" as const,
				completionOutcome: "succeeded" as const,
				completedAt: now,
				updatedAt: now,
				queueRank: undefined,
				completionNote: `[SUPERSEDED-BY-k${newId}] ${stale.title}\nfriction_observed: superseded-by-newer-deploy-task`,
				...(closedSegmentsOnSupersede !== undefined
					? { workSegments: closedSegmentsOnSupersede }
					: {}),
			});
		}

		return newId;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Day 98 (k173yr5n1) Mechanism (c2) — auto-resolver extension for Deploy tasks
//
// Cron entry: sweeps open `[Deploy] PR #N` tasks. For each, parses the title
// to extract (repo, prNumber), then looks up the repo's lastDeployedAt in
// githubRepoMapping. If lastDeployedAt > task.createdAt, the PR was shipped
// via a bundled deploy after the task was created — close it with an
// evidence-bound completionNote citing the deploy SHA + timestamp.
//
// Pair with Mechanism (a): (a) prevents NEW per-PR Deploy tasks from
// spawning when a deploy already covered the PR. (c2) catches the residual
// ones already created before the orchestrator called recordDeployment.
//
// Issue #1276 (original): four unbounded `by_status` collects over the whole
// open-task population, run every 6 hours, grew past the request's
// operation budget as the table grew. Issue #1276 recurrence: a SEPARATE
// unbounded upfront `githubRepoMapping.collect()` in the same function did
// the same thing (see the comment on `resolveGithubRepoMappingForProject`
// above and on the `githubRepoMapping` index in convex/schema.ts) — fixed by
// reading that table only per-project, on demand, via `by_project`.
//
// Issue #1294 (this task, k17ajx58pqr5bjq68e5sq7y8es8ezphf) — a THIRD defect
// in the same function, found after both of the above were already fixed. A
// `.take(CAP + 1)` window over `by_status`, taken BEFORE `parseDeployTitle`
// ever ran, capped the RAW ROW COUNT of the window, not the count of Deploy
// tasks inside it. On a status holding more than CAP open non-Deploy tasks,
// every Deploy task in that status — regardless of its own age — was
// crowded out of the window entirely: the job reported
// `scanned: 0, truncated: true` having examined none of its actual subject.
// Measured directly against hosted DEV, before and after the #1276 fix,
// with the identical `{closed: 0, scanned: 0, truncated: true}` result both
// times — proof the live seeded task never entered the window, not that it
// was too new to close.
//
// `by_status` stays ascending (oldest-first) — that direction was never the
// defect and MUST NOT be reversed: stale means old, and oldest-first is the
// direction that reaches the rows this job exists to close.
//
// FIRST fix attempt for #1294 (reverted in this same task, see git history)
// streamed every row of a status via `for await` before applying any cap,
// bounding the cap on MATCHED Deploy tasks instead of raw rows. That closed
// the crowding defect but reopened the ORIGINAL #1276 class one level up:
// the READ footprint of a single execution once again tracked the size of
// the whole open-task population in a status, unbounded by anything but the
// corpus itself — on a large enough backlog this is exactly
// "Your request timed out performing too many system operations" again,
// just moved from "raw rows" to "rows glanced at looking for a match".
//
// ACTUAL fix: bounded pages + self-scheduling — the SAME idiom this table
// already uses for `backfillReviewPrLinkFields` (convex/migrations.ts),
// which is itself modeled on `backfillBriefingNoteParticipants`'s documented
// justification against Convex's 16 MiB per-execution read-byte budget, and
// the pattern convex/_generated/ai/guidelines.md itself prescribes: "If a
// mutation needs to process more documents than fit in a single
// transaction... process a batch with `.take(n)` and then call
// `ctx.scheduler.runAfter(0, ...)` to schedule itself to continue." Each
// execution reads at most ONE bounded page (`RESOLVE_STALE_DEPLOY_TASKS_
// BATCH_SIZE` rows) of ONE status via `.paginate()`, resolves + patches
// within that SAME transaction, then reschedules itself with the
// continuation cursor — or advances to the next status once the current one
// is drained — until every open status is exhausted. No single execution's
// read footprint depends on corpus size, matched or not: crowding can no
// longer hide a Deploy task (every row of every status is visited,
// eventually, across the chain), and no single execution can blow its
// budget doing so (each is bounded by BATCH_SIZE alone).
//
// Cost, honestly: reaching a Deploy task sitting behind a very large
// same-status backlog now costs several CHAINED bounded executions instead
// of one unbounded one — proportional to (backlog size / BATCH_SIZE), same
// as `backfillReviewPrLinkFields` draining this identical table. Each
// scheduled continuation fires immediately (`runAfter(0, ...)`), so the
// chain runs back-to-back rather than waiting for the next 6-hour cron
// tick; a backlog many times BATCH_SIZE still finishes in seconds, not
// hours. One accepted, undefended gap shared with every other self-
// scheduling drain on this table (`backfillReviewPrLinkFields` included):
// if a drain chain from one cron tick is still in flight when the NEXT
// 6-hour tick fires, two chains could interleave over the same status. Each
// page's `.patch` is idempotent (closing an already-closed task is a no-op
// status-wise), so this cannot corrupt data — at worst a page's `closed`
// count could double-report the same task across the two chains' logs. Not
// engineered around here, same as its precedent.
//
// `RESOLVE_STALE_DEPLOY_TASKS_BATCH_SIZE = 200` reuses the value already
// vetted for THIS EXACT table by `backfillReviewPrLinkFields`
// (`BACKFILL_REVIEW_LINK_BATCH_SIZE`, convex/migrations.ts) — same table,
// same `by_status` index, same typical row size, so the same page-size
// justification against the 16 MiB per-execution read-byte budget applies
// without re-deriving it.
//
// The return value is a PER-PAGE count, not a corpus-wide total — the drain
// spans multiple scheduled executions, same discipline as
// `backfillBriefingNoteParticipants`'s and `backfillReviewPrLinkFields`'s
// own NOTE comments. `isDone` is the only field that means "the whole sweep
// finished", not "this page found nothing". The Bug-5 "most-recent-wins"
// tiebreaker inside `resolveGithubRepoMappingForProject` is unchanged.
// ─────────────────────────────────────────────────────────────────────────────
const RESOLVE_DEPLOY_OPEN_STATUSES = [
	"todo",
	"in_progress",
	"review",
	"blocked",
] as const;

export const RESOLVE_STALE_DEPLOY_TASKS_BATCH_SIZE = 200;

export const resolveStaleDeployTasks = internalMutation({
	args: {
		// Resume state threaded across self-reschedules. Both omitted (the
		// cron's own kickoff call, and every direct test call below) means
		// "start the drain from status 0, page 1".
		statusIndex: v.optional(v.number()),
		cursor: v.optional(v.union(v.string(), v.null())),
	},
	returns: v.object({
		scanned: v.number(),
		closed: v.number(),
		skipped: v.number(),
		isDone: v.boolean(),
	}),
	handler: async (ctx, args) => {
		const statusIndex = args.statusIndex ?? 0;
		if (statusIndex >= RESOLVE_DEPLOY_OPEN_STATUSES.length) {
			console.log("[Mechanism c2] resolveStaleDeployTasks: drain complete.");
			return { scanned: 0, closed: 0, skipped: 0, isDone: true };
		}
		const status = RESOLVE_DEPLOY_OPEN_STATUSES[statusIndex];

		const page = await ctx.db
			.query("tasks")
			.withIndex("by_status", (q) => q.eq("status", status))
			.paginate({
				cursor: args.cursor ?? null,
				numItems: RESOLVE_STALE_DEPLOY_TASKS_BATCH_SIZE,
			});

		let scanned = 0;
		let closed = 0;
		let skipped = 0;

		// Cache repoMapping lookups within this ONE page — keyed by the parsed
		// project slug (DEPLOY_TITLE_RE's capture). Uses the SHARED
		// resolveGithubRepoMappingForProject (issue #1276 recurrence fix — no
		// upfront whole-table snapshot; the same helper `complete` and
		// createDeployTaskWithDedup use). The cache does not persist across
		// pages (each page is its own transaction) — that costs at most one
		// extra `by_project` lookup per distinct project per page, still
		// bounded by that page's own distinct-project count, never the
		// fleet-wide repo corpus.
		// TENANT: the cache key carries the task's own orgId — two orgs may map
		// the same project slug and must never read each other's deploy state.
		const repoCache = new Map<string, Doc<"githubRepoMapping"> | null>();
		const audienceCache = new Map<string, MappingAudience>();

		async function resolveMappingForProject(
			project: string,
			org: { orgId?: string; clerkOrgId?: string },
		): Promise<Doc<"githubRepoMapping"> | null> {
			const audKey = org.clerkOrgId ?? org.orgId ?? "";
			const key = `${audKey}\u0000${project}`;
			const cached = repoCache.get(key);
			if (cached !== undefined) return cached;
			let audience = audienceCache.get(audKey);
			if (audience === undefined) {
				audience = await audienceForOrg(ctx, org);
				audienceCache.set(audKey, audience);
			}

			// A single project's own mapping-row set overflowing its cap is
			// structurally near-impossible (see REPO_MAPPING_PER_PROJECT_SCAN_CAP)
			// — when it happens, refuse to guess a tiebreak winner from a
			// partial set (`row` is null) rather than silently treating an
			// unresolved mapping as "no bundled deploy happened".
			const { row } = await resolveGithubRepoMappingForProject(ctx, project, audience);
			repoCache.set(key, row);
			return row;
		}

		for (const t of page.page) {
			const parsed = parseDeployTitle(t.title);
			if (!parsed) continue;
			scanned++;

			const mapping = await resolveMappingForProject(parsed.repo, t);

			if (
				!mapping ||
				mapping.lastDeployedAt === undefined ||
				mapping.lastDeployedAt <= t.createdAt
			) {
				skipped++;
				continue;
			}

			const sha = mapping.lastDeployedSHA ?? "unknown-sha";
			const at = new Date(mapping.lastDeployedAt).toISOString();
			const now = Date.now();
			const closedSegmentsOnAutoResolve = closeTrailingSegmentOnExit(
				t,
				t.status,
				"done",
				now,
			);
			await ctx.db.patch(t._id, {
				status: "done" as const,
				completionOutcome: "succeeded" as const,
				completedAt: now,
				updatedAt: now,
				queueRank: undefined,
				completionNote: `Auto-resolved by Day 98 Mechanism (c2) — repo ${parsed.repo} deployed at ${sha} on ${at} (after task createdAt ${new Date(t.createdAt).toISOString()}). PR #${parsed.prNumber} shipped via bundled deploy chain.\nfriction_observed: per-PR Deploy task accumulated before Mechanism (a) was live — cron sweep closes residue.`,
				...(closedSegmentsOnAutoResolve !== undefined
					? { workSegments: closedSegmentsOnAutoResolve }
					: {}),
			});
			closed++;
		}

		let isDone = false;
		if (!page.isDone) {
			await ctx.scheduler.runAfter(0, internal.tasks.resolveStaleDeployTasks, {
				statusIndex,
				cursor: page.continueCursor,
			});
		} else if (statusIndex + 1 < RESOLVE_DEPLOY_OPEN_STATUSES.length) {
			await ctx.scheduler.runAfter(0, internal.tasks.resolveStaleDeployTasks, {
				statusIndex: statusIndex + 1,
				cursor: null,
			});
		} else {
			isDone = true;
		}

		console.log(
			`[Mechanism c2] resolveStaleDeployTasks page: status=${status} scanned=${scanned} closed=${closed} skipped=${skipped} isDone=${isDone}`,
		);
		// NOTE (same discipline as backfillBriefingNoteParticipants /
		// backfillReviewPrLinkFields): this is a per-page count, not a
		// corpus-wide total — the drain spans multiple scheduled executions.
		return { scanned, closed, skipped, isDone };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// bulkComplete — PR-F bulk close matching tasks (cron-spam cleanup)
//
// Safety: dryRun defaults to true — callers must explicitly pass dryRun=false
// to mutate. When dryRun=true returns {count, sampleIds} preview without
// touching any task. When dryRun=false, closes all matched tasks and returns
// {count, sampleIds, bulkRunId, executedAt}.
//
// Cron detection signals (same as PR-E excludeAutoGenerated):
//   1. createdBy matches /^cron-/i  (dash required)
//   2. title    matches /^\/?check-messages$/i  (exact whole-string)
//
// RBAC: rows outside the caller's organisation are never matched. When
// callerOrchestrator is provided and the caller is not the verified fleet
// (master scope typing "system"), every matched task must have
// createdBy === callerOrchestrator OR assignedTo === callerOrchestrator.
// If any matched task violates this, throws RBAC_DENIED.
// ─────────────────────────────────────────────────────────────────────────────

/** Day 1 = 2026-03-06 UTC (project epoch). */
const PROJECT_EPOCH_MS = Date.UTC(2026, 2, 6); // month is 0-indexed

function computeDayNumber(nowMs: number): number {
	return Math.floor((nowMs - PROJECT_EPOCH_MS) / 86_400_000) + 1;
}

function randomHex(bytes: number): string {
	const chars = "0123456789abcdef";
	let result = "";
	for (let i = 0; i < bytes * 2; i++) {
		result += chars[Math.floor(Math.random() * chars.length)];
	}
	return result;
}

function renderTemplate(
	template: string,
	vars: { day: number; bulkRunId: string; executedAt: number },
): string {
	return template
		.replace(/\{\{day\}\}/g, String(vars.day))
		.replace(/\{\{bulkRunId\}\}/g, vars.bulkRunId)
		.replace(/\{\{executedAt\}\}/g, String(vars.executedAt));
}

/** Hard cap to prevent blast radius beyond a realistic cron-spam batch. */
const BULK_COMPLETE_HARD_CAP = 500;

const bulkCompleteFilterValidator = v.object({
	autoGeneratedOnly: v.optional(v.boolean()),
	assignedTo: v.optional(v.string()),
	// Day 163 — narrows the scan to a single open status instead of the
	// full todo/in_progress/review/blocked sweep. Counts as a reductive
	// predicate on its own (it directly bounds what the index scan sees).
	status: v.optional(
		v.union(
			v.literal("todo"),
			v.literal("in_progress"),
			v.literal("review"),
			v.literal("blocked"),
		),
	),
});

/** Every task status: a hard delete (bulkDelete) may reach finished rows, a close may not. */
type BulkTaskStatus = Doc<"tasks">["status"];

const BULK_OPEN_STATUSES: readonly BulkTaskStatus[] = [
	"todo",
	"in_progress",
	"review",
	"blocked",
];

interface BulkCompleteFilter {
	autoGeneratedOnly?: boolean;
	assignedTo?: string;
	status?: BulkTaskStatus;
}

/**
 * Scans non-done tasks through the `by_status` index and returns at most
 * BULK_COMPLETE_HARD_CAP + 1 matches (the +1 is the overflow sentinel). The
 * tenant gate (`isRowVisibleToScope`) is applied to every row; a row outside
 * the caller's organisation is never matched.
 */
async function scanBulkCompleteMatches(
	ctx: MutationCtx,
	filter: BulkCompleteFilter,
	scope: OrgScope,
	// The verified org the transport forwarded (`verifiedOrg`). A service-account
	// call is master-scoped, so `scope` alone reaches every tenant and the
	// creator/assignee check is a NAME, and names collide across orgs (an org-a
	// "eta" matched org-b's "eta" tasks). When present, only rows STATING this org
	// are matched. Absent (the master / fleet path) nothing narrows.
	onlyOrgId?: string,
	// The same org's permanent ID. When present it decides: a row is matched when
	// its stored org ID is this one, so a slug stamp another org now holds (or the
	// former holder's old stamp) matches nothing it should not. A narrowing that
	// carries only `onlyOrgId` (a slug, no ID) matches no row.
	onlyClerkOrgId?: string,
	// The statuses swept when the filter names none. bulkComplete sweeps the four
	// open ones (a close of a finished task is meaningless); bulkDelete sweeps
	// every status, so a purge reaches done/cancelled/failed rows too.
	sweep: readonly BulkTaskStatus[] = BULK_OPEN_STATUSES,
): Promise<Doc<"tasks">[]> {
	const hasAutoGeneratedOnly = filter.autoGeneratedOnly === true;
	const hasAssignedTo = filter.assignedTo !== undefined && filter.assignedTo !== "";
	// M7: the assignee filter names an agent by its label. A row matches when the
	// agent its assignedToId points at CARRIES that label now: the row's stored
	// label string is never read, so a renamed agent's old rows and the same label
	// held by another org's agent resolve to what the ID says. One read per ID.
	const filterLabel = hasAssignedTo
		? normalizeOrchestratorId(filter.assignedTo ?? "")
		: undefined;
	const assigneeMatches = new Map<string, boolean>();
	const assigneeCarriesFilterLabel = async (
		assignedToId: string | undefined,
	): Promise<boolean> => {
		if (filterLabel === undefined || assignedToId === undefined) return false;
		const cached = assigneeMatches.get(assignedToId);
		if (cached !== undefined) return cached;
		const agentId = ctx.db.normalizeId("agents", assignedToId);
		const agent = agentId === null ? null : await ctx.db.get(agentId);
		const carries =
			agent !== null && normalizeOrchestratorId(agent.name) === filterLabel;
		assigneeMatches.set(assignedToId, carries);
		return carries;
	};
	const matched: Doc<"tasks">[] = [];
	const statuses: readonly BulkTaskStatus[] =
		filter.status !== undefined ? [filter.status] : sweep;

	for (const status of statuses) {
		const cursor = ctx.db
			.query("tasks")
			.withIndex("by_status", (q) => q.eq("status", status));
		for await (const task of cursor) {
			const cronMatch =
				hasAutoGeneratedOnly &&
				(/^cron-/i.test(task.createdBy ?? "") ||
					/^\/?check-messages$/i.test(task.title ?? ""));
			const assignedMatch =
				hasAssignedTo && (await assigneeCarriesFilterLabel(task.assignedToId));

			let include: boolean;
			if (hasAutoGeneratedOnly && hasAssignedTo) {
				include = cronMatch && assignedMatch;
			} else if (hasAutoGeneratedOnly) {
				include = cronMatch;
			} else if (hasAssignedTo) {
				include = assignedMatch;
			} else {
				// status-only filter: every row in this status matches.
				include = true;
			}

			if (
				include &&
				(onlyClerkOrgId !== undefined
					? sameOrg(orgRefOfRow(task), { id: onlyClerkOrgId })
					: onlyOrgId === undefined) &&
				isRowVisibleToScope(scope, task)
			) {
				matched.push(task);
				// Collect cap+1 to detect overflow without scanning entire table.
				if (matched.length > BULK_COMPLETE_HARD_CAP) return matched;
			}
		}
	}
	return matched;
}

/**
 * RBAC for a batch: unless the caller is the verified fleet "system", every
 * task must have createdBy or assignedTo equal to the caller. Returns the
 * first violating task, or undefined.
 */
function findBulkCompleteDenied(
	batch: Doc<"tasks">[],
	callerActorId: string | undefined,
): Doc<"tasks"> | undefined {
	return batch.find(
		(r) =>
			callerActorId === undefined ||
			(r.createdById !== callerActorId && r.assignedToId !== callerActorId),
	);
}

type BulkGateResults = Awaited<ReturnType<typeof enforceClosureGate>>[];

/** Closure gate for the WHOLE batch, before any row is written. */
async function gateBulkCompleteBatch(
	ctx: MutationCtx,
	batch: Doc<"tasks">[],
	note: string,
	now: number,
): Promise<BulkGateResults> {
	return await Promise.all(
		batch.map((task) => enforceClosureGate(ctx, task, note, now)),
	);
}

async function writeBulkCompleteBatch(
	ctx: MutationCtx,
	batch: Doc<"tasks">[],
	gateResults: BulkGateResults,
	note: string,
	now: number,
): Promise<void> {
	for (let i = 0; i < batch.length; i++) {
		const task = batch[i];
		const { actualMinutes, durationSource, closedSegments } = gateResults[i];
		await ctx.db.patch(task._id, {
			status: "done" as const,
			completionOutcome: "succeeded" as const,
			completedAt: now,
			updatedAt: now,
			queueRank: undefined,
			completionNote: note,
			...(actualMinutes !== undefined ? { actualMinutes } : {}),
			...(durationSource !== undefined ? { durationSource } : {}),
			...(closedSegments !== undefined ? { workSegments: closedSegments } : {}),
		});
	}
}

/**
 * Day 130 closure gate + close for one batch. The gate runs up front for the
 * WHOLE batch so a single billable-but-never-started task aborts the batch
 * loudly rather than silently closing it with a false actualMinutes.
 */
async function closeBulkCompleteBatch(
	ctx: MutationCtx,
	batch: Doc<"tasks">[],
	note: string,
	now: number,
): Promise<void> {
	const gateResults = await gateBulkCompleteBatch(ctx, batch, note, now);
	await writeBulkCompleteBatch(ctx, batch, gateResults, note, now);
}

/**
 * Day 163 (Pi, k171rbm2txe42jxzddyqakbg7n8ch7zr) — bulkComplete's live path
 * used to REFUSE outright once matched > cap ("Narrow your filter and
 * retry"), even when both filter fields were already at their narrowest
 * (autoGeneratedOnly + assignedTo both set). That instruction had no
 * followable next step. Fixed two ways:
 *   1. A third filter dimension — `status` — lets a caller narrow the scan
 *      to a single open status instead of all four.
 *   2. The live path now DRAINS in cap-sized batches instead of throwing:
 *      it closes up to BULK_COMPLETE_HARD_CAP matching tasks and reports
 *      `remaining: true` when more exist. Because the scan is over
 *      non-done statuses, closing this batch removes it from the NEXT
 *      call's candidate set automatically — repeated calls with the same
 *      filter terminate the whole pile without any external purge script.
 *   The count is exact when the scan didn't hit the cap, and explicitly
 *   labelled (`cappedAt` + `remaining: true`) when it did — never a bare
 *   scan-stop sentinel presented as a total.
 */
export const bulkComplete = mutation({
	args: {
		filter: bulkCompleteFilterValidator,
		dryRun: v.optional(v.boolean()),
		completionNoteTemplate: v.optional(v.string()),
		callerOrchestrator: v.optional(v.string()),
		// [P-T5] THE LOCK — see requireAgentCredentialMatch. `callerOrchestrator`
		// (the asserted actor) must equal the verifiedActor's identity.
		verifiedActor: v.optional(verifiedActorValidator),
		// The organisation the MCP transport VERIFIED for the caller (the bearer's
		// agent-credential org or the org on its access-token row). Believed from
		// the fleet service account ONLY — any other caller presenting it is
		// refused — and resolved against an ACTIVE client_org_mapping. It stamps
		// the run's status row and nothing else (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({
		count: v.number(),
		sampleIds: v.array(v.id("tasks")),
		bulkRunId: v.string(),
		executedAt: v.optional(v.number()),
		cappedAt: v.optional(v.number()),
		// Day 163 — true when the scan stopped at the cap and more matching
		// (non-done) rows may exist beyond it. On the live path this also
		// means: call again with the same filter to drain the remainder,
		// because this batch is now "done" and drops out of the next scan.
		remaining: v.optional(v.boolean()),
	}),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("tasks:bulkComplete", …) at mcp-server/src/tools.ts:4303 (imperative), never a subscribing pre-org client shell; the AUTH_REQUIRED/RBAC_DENIED throw is an R-16 refusal the MCP layer catches, not an uncaught Server Error.
		// SECURITY REMEDIATION (task k1712yrxjr570m6ks81rnhjh5n8cryf0) — required
		// on the dry-run preview path too, not only the live write path: a
		// dry-run still discloses task titles/ids/counts to whoever calls it.
		const callerScope = await requireAuthenticatedCaller(
			ctx,
			args.callerOrchestrator,
			args.verifiedActor,
			undefined,
			{ proof: args.verifiedOrg, door: "tasks:bulkComplete" },
		);
		// Refuses a non-service-account caller that names an org, on a preview as
		// on a live call, before anything is read.
		const verifiedOrgMapping = await resolveVerifiedOrgMapping(
			ctx,
			callerScope,
			args.verifiedOrg,
			"tasks:bulkComplete",
		);
		const verifiedOrgSlug = verifiedOrgMapping?.clerkOrgSlug;

		// Default dryRun to true (safety).
		const dryRun = args.dryRun !== false;

		// Must-fix #3: dryRun=false requires callerOrchestrator.
		if (!dryRun && !args.callerOrchestrator) {
			throw new ConvexError(
				"BULK_CALLER_REQUIRED: callerOrchestrator must be provided for live (dryRun=false) bulk operations.",
			);
		}

		// Must-fix #1: require at least one reductive predicate before scanning.
		const hasAutoGeneratedOnly = args.filter.autoGeneratedOnly === true;
		const hasAssignedTo =
			args.filter.assignedTo !== undefined && args.filter.assignedTo !== "";
		const hasStatus = args.filter.status !== undefined;
		if (!hasAutoGeneratedOnly && !hasAssignedTo && !hasStatus) {
			throw new ConvexError(
				"BULK_FILTER_TOO_BROAD: at least one reductive predicate required (autoGeneratedOnly, assignedTo, or status).",
			);
		}

		// Non-done tasks via the by_status index, early-stop at cap+1 (the +1
		// lets a dry-run report "more than cap" without scanning the whole table).
		const matched = await scanBulkCompleteMatches(
			ctx,
			args.filter,
			callerScope,
			verifiedOrgSlug,
			verifiedOrgMapping?.clerkOrgId,
		);

		const exceeded = matched.length > BULK_COMPLETE_HARD_CAP;
		// Truncate to cap (the +1 overflow sentinel is not included in results).
		// Day 163 — the live path no longer throws BULK_HARD_CAP_EXCEEDED here;
		// it drains this batch and reports `remaining: true` instead (see the
		// doc comment above the mutation for why repeated calls terminate).
		const cappedResults = matched.slice(0, BULK_COMPLETE_HARD_CAP);

		// RBAC check: when callerOrchestrator is provided and the caller is not
		// the verified fleet (master scope typing "system"), every matched task
		// must have createdBy or assignedTo equal to caller.
		// NOT the same class as the update/complete/start/deleteTask bug: this
		// `!== undefined` is only reachable on the READ-ONLY dryRun preview path
		// (any write requires dryRun=false, and BULK_CALLER_REQUIRED above
		// already makes callerOrchestrator mandatory before a write can happen —
		// omission never bypasses a mutation here, class sweep 2026-07-23).
		const actingName = actingNameOf(callerScope, args.callerOrchestrator);
		const isFleetSystem = isFleetSystemCaller(callerScope, actingName);
		if (actingName !== undefined && !isFleetSystem) {
			const caller = actingName;
			const denied = findBulkCompleteDenied(cappedResults, callerScope.callerActorId);
			if (denied !== undefined) {
				throw new ConvexError(
					`RBAC_DENIED: ${caller} is not creator or assignee of task ${denied._id} — bulk close denied`,
				);
			}
		}

		const count = cappedResults.length;
		const sampleIds = cappedResults.slice(0, 10).map((r) => r._id);

		const now = Date.now();
		const bulkRunId = `bulk-${now}-${randomHex(4)}`;

		if (dryRun) {
			return {
				count,
				sampleIds,
				bulkRunId,
				executedAt: undefined as number | undefined,
				...(exceeded
					? { cappedAt: BULK_COMPLETE_HARD_CAP, remaining: true }
					: {}),
			};
		}

		// dryRun=false — mutate.
		const executedAt = now;
		const day = computeDayNumber(now);
		const template =
			args.completionNoteTemplate ??
			"bulk-cleanup: cron-spam day {{day}} runId={{bulkRunId}} executedAt={{executedAt}}";
		const note = renderTemplate(template, { day, bulkRunId, executedAt });

		// The run row's org columns, judged before anything is closed: the verified
		// org the transport carried, else the caller's own; neither for a fleet run.
		const runStamp = requireOrgStamp(ORG_ID_COLUMNS, verifiedOrgSlug ?? callerScope.orgSlug ?? undefined, verifiedOrgMapping?.clerkOrgId ?? (await clerkOrgIdForSlug(ctx, verifiedOrgSlug ?? callerScope.orgSlug ?? undefined)), "tasks:bulkComplete");

		// Day 130 closure gate — bulkComplete is the SECOND closure path
		// (tasks.complete is the first); see closeBulkCompleteBatch.
		await closeBulkCompleteBatch(ctx, cappedResults, note, now);

		// R-31 — the pile beyond this batch is drained by a self-scheduled
		// continuation (`ctx.scheduler.runAfter(0, …)`), not left to the caller to
		// re-call. The continuation re-scans the same filter: this batch is now
		// "done" and has left the non-done scan, so it terminates. The caller's
		// verified scope is forwarded as data (it was resolved above, never taken
		// from the request) because a scheduled function has no auth context.
		// The run's status row — what a client polls (tasks:getBulkCompleteRun)
		// with the bulkRunId this call returns. Written on the live path only.
		await ctx.db.insert("bulk_complete_runs", {
			bulkRunId,
			// The run's org: the verified one the transport carried, else the
			// caller's own scope; absent only for a fleet-master run.
			...runStamp,
			createdBy: actingName ?? "",
			status: exceeded ? "running" : "complete",
			closed: count,
			remaining: exceeded,
			startedAt: now,
			updatedAt: now,
		});

		if (exceeded) {
			await ctx.scheduler.runAfter(0, internal.tasks.bulkCompleteContinue, {
				filter: args.filter,
				scope: {
					userId: callerScope.userId,
					orgSlug: callerScope.orgSlug,
					// The org's permanent ID: rows are matched by ID only (M4), so a
					// continuation without it would match none of the caller's rows.
					...(callerScope.orgClerkId !== undefined
						? { orgClerkId: callerScope.orgClerkId }
						: {}),
					allowedOrchestrators: callerScope.allowedOrchestrators,
					isMaster: callerScope.isMaster,
					// Which grant made the scope master: the standing of the rebuilt scope
					// (scopeStanding) refuses a master scope that does not say.
					...(callerScope.masterSource !== undefined
						? { masterSource: callerScope.masterSource }
						: {}),
				},
				callerOrchestrator: actingName ?? "",
				...(callerScope.callerActorId !== undefined
					? { callerActorId: callerScope.callerActorId }
					: {}),
				isFleetSystem,
				note,
				bulkRunId,
				...(verifiedOrgSlug !== undefined ? { onlyOrgId: verifiedOrgSlug } : {}),
				...(verifiedOrgMapping?.clerkOrgId !== undefined
					? { onlyClerkOrgId: verifiedOrgMapping.clerkOrgId }
					: {}),
			});
		}

		return {
			count,
			sampleIds,
			bulkRunId,
			executedAt,
			...(exceeded
				? { cappedAt: BULK_COMPLETE_HARD_CAP, remaining: true }
				: {}),
		};
	},
});

/**
 * bulkCompleteContinue — the self-scheduled continuation of `bulkComplete`
 * (R-31, standard §15:420). Internal only: `bulkComplete` authenticated the
 * caller and forwards the scope it resolved; this function re-applies the same
 * tenant gate, the same creator/assignee check and the same closure gate to
 * every further batch, with the SAME completion note (same bulkRunId), then
 * reschedules itself while a full batch remains.
 *
 * A violation (RBAC, closure gate) in a later batch ends the drain — the rows
 * stay open and nothing is closed past the check (the checks all precede the
 * first patch). It is never skipped: a skipped row would match again and the
 * drain would not end. Where it is readable: the run's status row
 * (`bulk_complete_runs`, read through `getBulkCompleteRun` / the MCP tool
 * `get_bulk_complete_run`) is set to "failed" with the reason, and the reason is
 * logged with the bulkRunId. The failure is recorded and NOT rethrown: a rethrow
 * would roll the run row back with the batch. Re-calling the same filter meets
 * the same refusal in the foreground. Pinned in bulkCompleteSelfScheduled.test.ts.
 */
export const bulkCompleteContinue = internalMutation({
	args: {
		filter: bulkCompleteFilterValidator,
		scope: v.object({
			userId: v.string(),
			orgSlug: v.union(v.string(), v.null()),
			orgClerkId: v.optional(v.string()),
			allowedOrchestrators: v.array(v.string()),
			isMaster: v.boolean(),
			masterSource: v.optional(
				v.union(
					v.literal("service-account"),
					v.literal("internal"),
					v.literal("operator-admin"),
				),
			),
		}),
		callerOrchestrator: v.string(),
		// The caller's actor ID (M7), carried from the first call so every batch
		// is checked against the same verified actor.
		callerActorId: v.optional(v.string()),
		isFleetSystem: v.boolean(),
		note: v.string(),
		bulkRunId: v.string(),
		// Carried from the first call's verifiedOrg so every batch keeps the narrowing.
		// `onlyClerkOrgId` is the org's permanent ID and decides; `onlyOrgId` alone
		// (a slug, from a job scheduled before the ID was carried) matches no row.
		onlyOrgId: v.optional(v.string()),
		onlyClerkOrgId: v.optional(v.string()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const run = await ctx.db
			.query("bulk_complete_runs")
			.withIndex("by_bulkRunId", (q) => q.eq("bulkRunId", args.bulkRunId))
			.first();
		const now = Date.now();

		let batch: Doc<"tasks">[];
		let exceeded: boolean;
		let gates: BulkGateResults;
		try {
			const scope: OrgScope = {
				...args.scope,
				allowedAgentIds: [],
				fleetWide: args.scope.isMaster,
				scopes: [],
			};
			const matched = await scanBulkCompleteMatches(
				ctx,
				args.filter,
				scope,
				args.onlyOrgId,
				args.onlyClerkOrgId,
			);
			exceeded = matched.length > BULK_COMPLETE_HARD_CAP;
			batch = matched.slice(0, BULK_COMPLETE_HARD_CAP);

			if (args.callerOrchestrator !== "" && !args.isFleetSystem) {
				const denied = findBulkCompleteDenied(batch, args.callerActorId);
				if (denied !== undefined) {
					throw new ConvexError(
						`RBAC_DENIED: ${args.callerOrchestrator} is not creator or assignee of task ${denied._id} — bulk close denied`,
					);
				}
			}
			gates = await gateBulkCompleteBatch(ctx, batch, args.note, now);
		} catch (err) {
			// Nothing has been written yet (scan, RBAC and the closure gate all
			// precede the first patch), so recording the failure here commits ONLY
			// the run row: status "failed" + the reason, `remaining` true. The drain
			// stops. Not rethrown on purpose: a rethrow would roll the run row back
			// with the batch and the client would see nothing.
			const reason = (
				err instanceof ConvexError ? String(err.data) : String(err)
			).slice(0, 500);
			console.error(`[bulkCompleteContinue] run ${args.bulkRunId} stopped: ${reason}`);
			if (run !== null) {
				await ctx.db.patch(run._id, {
					status: "failed" as const,
					remaining: true,
					failureReason: reason,
					updatedAt: now,
				});
			}
			return null;
		}

		await writeBulkCompleteBatch(ctx, batch, gates, args.note, now);

		if (run !== null) {
			await ctx.db.patch(run._id, {
				status: exceeded ? ("running" as const) : ("complete" as const),
				closed: run.closed + batch.length,
				remaining: exceeded,
				updatedAt: now,
			});
		}
		if (exceeded) {
			await ctx.scheduler.runAfter(0, internal.tasks.bulkCompleteContinue, args);
		}
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// bulkDelete — hard-delete the tasks matching a filter (purge of test/cron rows)
//
// DESIGN: a new mutation, not a delete mode on bulkComplete. It reuses the cap and
// the self-scheduled drain of bulkComplete, but not its caller resolution: WHO acts is
// decided the way tasks:reorderQueue and tasks:unpark decide it, by the package
// from the transport's claim (an agent: `verifiedActor`, judged BY ID) or from
// the verified session (a person, who must administer the organisation). The
// claimless service account resolves no organisation and is refused. The
// organisation is the principal's own permanent ID: it is never an argument, and
// the scan reads only that organisation's rows.
//
// WHO MAY DELETE ROWS THEY DID NOT CREATE: an organisation administrator (a
// signed-in person, as tasks:deleteTask's human path) and the fleet principal.
// An agent deletes only rows whose `createdById` is its own agent ID; the
// assignee, who may COMPLETE a row, may not delete it. A row the agent did not
// create refuses the whole call (RBAC_DENIED, nothing deleted), preview included.
//
// Contract (same as bulkComplete): the filter must narrow (autoGeneratedOnly,
// assignedToAgentId or status; each only narrows); dryRun defaults to TRUE and
// writes nothing; at most BULK_COMPLETE_HARD_CAP rows go per call and
// `remaining: true` + `cappedAt` say so; the rest drains in the background
// (bulkDeleteContinue) or by re-calling the same filter (deleted rows leave the
// scan). Difference: `status` may be ANY task status, and without it every status
// is swept, so finished rows are purgeable.
// ─────────────────────────────────────────────────────────────────────────────

const bulkDeleteFilterValidator = v.object({
	autoGeneratedOnly: v.optional(v.boolean()),
	// The assignee, by its `agents` row ID (list_peers `agentId`): a name never
	// selects the rows to delete.
	assignedToAgentId: v.optional(v.id("agents")),
	status: v.optional(
		v.union(
			v.literal("todo"),
			v.literal("in_progress"),
			v.literal("review"),
			v.literal("blocked"),
			v.literal("done"),
			v.literal("cancelled"),
			v.literal("failed"),
			v.literal("parked"),
		),
	),
});

interface BulkDeleteFilter {
	autoGeneratedOnly?: boolean;
	assignedToAgentId?: Id<"agents">;
	status?: BulkTaskStatus;
}

const BULK_DELETE_STATUSES: readonly BulkTaskStatus[] = [
	...BULK_OPEN_STATUSES,
	"done",
	"cancelled",
	"failed",
	"parked",
];

/**
 * The matching rows of ONE organisation (its permanent ID), read through the
 * organisation+status index, at most BULK_COMPLETE_HARD_CAP + 1 (the +1 is the
 * overflow sentinel). `onlyCreatorId` narrows to the rows that agent created.
 */
async function scanBulkDeleteMatches(
	ctx: MutationCtx,
	filter: BulkDeleteFilter,
	orgId: string,
	onlyCreatorId?: string,
): Promise<Doc<"tasks">[]> {
	const matched: Doc<"tasks">[] = [];
	const statuses = filter.status !== undefined ? [filter.status] : BULK_DELETE_STATUSES;
	for (const status of statuses) {
		const cursor = ctx.db
			.query("tasks")
			.withIndex("by_orgId_status_clerk_id", (q) =>
				q.eq("clerkOrgId", orgId).eq("status", status),
			);
		for await (const task of cursor) {
			if (
				filter.assignedToAgentId !== undefined &&
				task.assignedToId !== filter.assignedToAgentId
			)
				continue;
			if (
				filter.autoGeneratedOnly === true &&
				!(
					/^cron-/i.test(task.createdBy ?? "") ||
					/^\/?check-messages$/i.test(task.title ?? "")
				)
			)
				continue;
			if (onlyCreatorId !== undefined && task.createdById !== onlyCreatorId) continue;
			matched.push(task);
			if (matched.length > BULK_COMPLETE_HARD_CAP) return matched;
		}
	}
	return matched;
}

/** Deletes one batch: the row's own dependency edges first (as deleteTask), then the row. */
async function deleteBulkDeleteBatch(
	ctx: MutationCtx,
	batch: Doc<"tasks">[],
): Promise<void> {
	for (const task of batch) {
		await removeEdgesOfChild(ctx, task._id);
		await ctx.db.delete(task._id);
	}
}

export const bulkDelete = mutation({
	args: {
		filter: bulkDeleteFilterValidator,
		dryRun: v.optional(v.boolean()),
		// An AGENT caller: the claim the MCP transport verified, judged by the package
		// against the fleet service account. Absent = a signed-in person.
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: v.object({
		count: v.number(),
		sampleIds: v.array(v.id("tasks")),
		bulkRunId: v.string(),
		executedAt: v.optional(v.number()),
		cappedAt: v.optional(v.number()),
		remaining: v.optional(v.boolean()),
	}),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("tasks:bulkDelete", …) (imperative), never a subscribing pre-org client shell; the refusal is an R-16 refusal the MCP layer catches, not an uncaught Server Error.
		const door = "tasks:bulkDelete";
		// WHO: an agent is resolved by the package from the transport and the service
		// account's claim; a person from the verified session, who must administer
		// the organisation. Neither takes an organisation from an argument.
		let principal: ActingPrincipal;
		if (args.verifiedActor === undefined) {
			const caller = await resolveSessionCaller(ctx, door);
			const admin = assertOrgAdmin(caller.principal, caller.org.id, {
				adminRoles: ORG_ADMIN_ROLES,
				door: door,
			});
			if (!admin.ok) throw refusalError(admin.refusal);
			principal = caller.principal;
		} else {
			const agentId = args.verifiedActor.agentId;
			const stamped = (await ctx.db.get(agentId))?.clerkOrgId;
			const writer = await resolveAgentWriterFromIdentity(
				ctx.auth,
				{ verifiedActor: stamped === undefined ? null : { agentId, orgId: stamped } },
				{
					principalLookups: orgByIdPrincipalLookups(ctx),
					orgLookups: orgByIdLookups(ctx),
					serviceAccountLookups: serviceAccountIdentityLookups(ctx),
				},
				{ door },
			);
			if (!writer.ok) throw refusalError(writer.refusal);
			principal = writer.principal;
		}

		const dryRun = args.dryRun !== false;
		const hasStatus = args.filter.status !== undefined;
		const hasAssignee = args.filter.assignedToAgentId !== undefined;
		if (args.filter.autoGeneratedOnly !== true && !hasAssignee && !hasStatus) {
			throw new ConvexError(
				"BULK_FILTER_TOO_BROAD: at least one reductive predicate required (autoGeneratedOnly, assignedToAgentId, or status).",
			);
		}
		// The assignee, read by ID; another organisation's agent is REFUSED by the
		// package's target check, never reported as absent.
		if (args.filter.assignedToAgentId !== undefined) {
			const assignee = await loadAgentOfPrincipalOrg(
				ctx,
				principal,
				args.filter.assignedToAgentId,
				door,
			);
			if (assignee === null) {
				throw new ConvexError(
					`AGENT_NOT_FOUND: agent ${args.filter.assignedToAgentId} does not exist — ${JSON.stringify({ code: "AGENT_NOT_FOUND" })}`,
				);
			}
		}

		const matched = await scanBulkDeleteMatches(ctx, args.filter, principal.orgId);
		const exceeded = matched.length > BULK_COMPLETE_HARD_CAP;
		const batch = matched.slice(0, BULK_COMPLETE_HARD_CAP);

		// WHAT: an agent that is not the fleet deletes only the rows it created,
		// compared BY AGENT ID. One row it did not create refuses the whole call,
		// on the preview as on the live run, before anything is written.
		const creatorOnly =
			args.verifiedActor !== undefined && principal.kind !== "fleet"
				? principal.principalId
				: undefined;
		const notOwn =
			creatorOnly === undefined
				? undefined
				: batch.find((r) => r.createdById !== creatorOnly);
		if (notOwn !== undefined) {
			throw rbacDenied(
				door,
				"bulk-delete-not-creator",
				`caller is not the creator of task ${notOwn._id}; an agent deletes only the tasks it created, an organisation admin or the fleet any task of the organisation`,
			);
		}

		const count = batch.length;
		const sampleIds = batch.slice(0, 10).map((r) => r._id);
		const now = Date.now();
		// The evidence token of the call. No run row is written: bulk_complete_runs is
		// read by an org-slug door a principal-resolved write cannot stamp (CR-3), and
		// the continuation only narrows, so it has no refusal to record; re-calling
		// the same filter reports what is left.
		const bulkRunId = `bulkdel-${now}-${randomHex(4)}`;
		const capped = exceeded
			? { cappedAt: BULK_COMPLETE_HARD_CAP, remaining: true }
			: {};

		if (dryRun) {
			return {
				count,
				sampleIds,
				bulkRunId,
				executedAt: undefined as number | undefined,
				...capped,
			};
		}

		for (const task of batch) {
			// The row's stored tenant must be the principal's own before it is deleted
			// (the scan already read by that organisation's index; a row stamped with
			// no tenant is nobody's and is never deleted).
			if (
				(task.orgId === undefined && task.clerkOrgId === undefined) ||
				!sameOrg({ id: task.clerkOrgId }, { id: principal.orgId })
			) {
				throw rbacDenied(
					door,
					"bulk-delete-other-organisation",
					`task ${task._id} belongs to another organisation`,
				);
			}
			await removeEdgesOfChild(ctx, task._id);
			await ctx.db.delete(task._id);
		}

		if (exceeded) {
			await ctx.scheduler.runAfter(0, internal.tasks.bulkDeleteContinue, {
				filter: args.filter,
				orgId: principal.orgId,
				...(creatorOnly !== undefined ? { onlyCreatorId: creatorOnly } : {}),
			});
		}

		return { count, sampleIds, bulkRunId, executedAt: now, ...capped };
	},
});

/**
 * bulkDeleteContinue — the self-scheduled continuation of `bulkDelete`.
 * Internal only: `bulkDelete` resolved the principal and forwards its
 * organisation ID and, for an agent, its own agent ID as DATA. The continuation
 * decides nothing about identity: it only NARROWS the scan to that organisation
 * and, for an agent, to the rows that agent created (a row it may not delete is
 * never matched, so the drain ends). It deletes one batch and reschedules itself
 * while a full batch remains.
 */
export const bulkDeleteContinue = internalMutation({
	args: {
		filter: bulkDeleteFilterValidator,
		orgId: v.string(),
		onlyCreatorId: v.optional(v.string()),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const matched = await scanBulkDeleteMatches(
			ctx,
			args.filter,
			args.orgId,
			args.onlyCreatorId,
		);
		const exceeded = matched.length > BULK_COMPLETE_HARD_CAP;
		const batch = matched.slice(0, BULK_COMPLETE_HARD_CAP);
		await deleteBulkDeleteBatch(ctx, batch);
		if (exceeded) {
			await ctx.scheduler.runAfter(0, internal.tasks.bulkDeleteContinue, args);
		}
		return null;
	},
});

/**
 * getBulkCompleteRun — the status of one live bulkComplete run, by the
 * `bulkRunId` its first call returned. Poll it: `running` while batches
 * remain, `complete` when the pile is drained, `failed` with `failureReason`
 * when a later batch was refused (RBAC or closure gate) — the rows that were
 * not closed stay open and re-calling bulkComplete with the same filter meets
 * the same refusal.
 *
 * Who reads it: the run's own organisation (the row's `orgId` is the caller's
 * org at the time of the run) and the fleet master. Anyone else — another
 * organisation, or a member asking about a fleet-master run — gets `null`,
 * exactly as tasks:getById does for a row it will not serve, so the id is not
 * an existence oracle; an anonymous caller is REFUSED (RBAC_DENIED), never
 * answered with the bytes of an absence. An unknown id is `null` too.
 */
export const getBulkCompleteRun = query({
	args: {
		bulkRunId: v.string(),
		// The organisation the MCP transport verified for a service-account bearer
		// (R-54, S-35): the read runs under that org's member scope. Believed from
		// the service account only (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.union(
		v.object({
			bulkRunId: v.string(),
			orgId: v.optional(v.string()),
			createdBy: v.string(),
			status: v.union(
				v.literal("running"),
				v.literal("complete"),
				v.literal("failed"),
			),
			closed: v.number(),
			remaining: v.boolean(),
			failureReason: v.optional(v.string()),
			startedAt: v.number(),
			updatedAt: v.number(),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		// isolation-contract: NO reactive subscriber — enumerated 2026-10-05 with `grep -rn "getBulkCompleteRun" convex mcp-server/src` -> the only caller is the MCP tool get_bulk_complete_run (imperative convex.query); the dashboard has no reference. The anonymous refusal stays a RAISE; no render exists for a throw to crash.
		// S-35 expand: claimless service-account read kept until the MCP forwards verifiedOrg (contract step: refuse it, task k17d4vqbcwfz297b3p9g639av18k1pj1 follow-up).
		const transportScope = await withOrgScope(ctx, { allowNoIdentityMaster: false });
		requireResolvedCaller(transportScope, "tasks:getBulkCompleteRun");
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"tasks:getBulkCompleteRun",
		);
		const row = await ctx.db
			.query("bulk_complete_runs")
			.withIndex("by_bulkRunId", (q) => q.eq("bulkRunId", args.bulkRunId))
			.first();
		if (row === null) return null;
		if (!hasFleetRead(scope) && !sameOrg({ id: row.clerkOrgId }, { id: scope.orgClerkId })) {
			return null;
		}
		return {
			bulkRunId: row.bulkRunId,
			orgId: row.orgId,
			createdBy: row.createdBy,
			status: row.status,
			closed: row.closed,
			remaining: row.remaining,
			failureReason: row.failureReason,
			startedAt: row.startedAt,
			updatedAt: row.updatedAt,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// billingSummaryByProject — Day 130 (k17dhcmzqafve1ayzvh833kf558ae019),
// reworked by k17d4e09m026jvsmpgv2bmn00s8hh68z: billing is derived from CLOSED
// WORK SEGMENTS clipped to [startDate, endDate], never from the start-to-end
// span of a task. A task opened in July and closed in September bills only the
// minutes actually worked inside the period asked for.
//
// Contract (c) (Pi ruling on #1921), pinned by
// convex/__tests__/billingAttestationContract.test.ts and
// convex/__tests__/billingSummarySegments.test.ts:
//   - totalMinutes = sum over closed segments of the overlap with the period.
//     `startedAt`→`completedAt` is never summed. An open segment (no `end`) is
//     never summed.
//   - A task with NO closed segment completed inside the period bills its
//     actualMinutes (legacy fallback).
//   - An actualMinutes LOWER than the task's WHOLE closed-segment sum caps the task as a whole, split across periods pro rata; one
//     at or above it never raises it. Nothing is rounded up to be safe.
//   - A single closed segment longer than the configured ceiling (RAW length,
//     before clipping) is not summed; it is listed in `toCorrect`. The ceiling
//     is one row of `taskClosureConfig` (convex/lib/billingSegments.ts); with no
//     row nothing is flagged and `segmentCeilingMinutes` is null.
//   - A done task completed inside the period with a project, no closed
//     segment and no actualMinutes is listed in `noTime`, never summed as zero.
//
// Population: done tasks with completedAt >= startDate and NO upper bound (a
// task closed after endDate can still hold segments inside the period). The
// scan is bounded BY THE INDEX on [status, completedAt] (or [status, project,
// completedAt]); `truncated: true` therefore means "the rows from startDate
// onward exceeded the cap", the oldest being read first.
//
// Two different times, stated apart (task k172aqp10zxfzedqg3gbc25jv58fq3k9).
// With startTaskInProgressCap > 1 one assignee can have several tasks open at
// once, and each task bills its own segments:
//   totalMinutes       AGENT RUN TIME: the sum of each task's own minutes. Two
//                      tasks run side by side for 30 minutes bill 60.
//   wallClockMinutes   ORCHESTRATOR WALL-CLOCK: per assignee, the UNION of the
//                      spans their tasks were worked (overlaps merged), summed
//                      over assignees. The same two tasks are 30.
//   overlapMinutes     time billed more than once because tasks ran in
//                      parallel, and nothing else.
// Invariants (pinned in convex/__tests__/billingParallelTime.test.ts):
//   overlapMinutes = round(sum of measured span ms / 60000)
//                  - round(union of measured span ms / 60000)
//   wallClockMinutes = totalMinutes - overlapMinutes
// Both rounded figures come from the same measured spans, so a rounding
// difference between the per-task minutes in totalMinutes and the union can
// never show up as an overlap. Because a union is never longer than the sum of
// its spans, overlapMinutes >= 0, and it is exactly 0 when no two spans of one
// assignee intersect (10 sequential 30 s tasks: total 5, overlap 0, wall 5).
// A task's billed spans are its closed work segments clipped to the period and
// not held back by the ceiling (the same ms that make up totalMinutes). A task is placed on the clock only when its
// span AGREES with its minutes: round(sum of span ms / 60000) === actualMinutes
// (the closure gate's own rounding, taskClosureGate.ts closeSegmentsForCompletion),
// and it was never reassigned: a work segment stores no actor, so every segment
// of a reassigned task would land in its FINAL assignee's union and a review
// ping-pong (sigma 09:00-09:30, then minos 09:30-10:00, beside a minos task
// 09:00-09:30) would read as parallel work. The only stored trace of a reassignment
// is lastAssignedTo / lastAssignedToId (written by tasks:update alone, no
// timestamp), so ANY reassigned task is routed out, including one reassigned
// before it was ever started: conservative, it only hides overlap, never invents it.
// The gate on whether a task may be placed on the clock reads the task's RAW
// segments (an open one closed at completedAt) against its stored actualMinutes;
// the spans placed are the clipped billed ones. Otherwise (no known span, no stored actualMinutes, an attested session whose billed minutes are below
// its raw span, a typed actualMinutes, a reassigned task) it counts in wallClockUnmeasuredTaskCount,
// its minutes stay in totalMinutes and wallClockMinutes as they are, and it
// takes no part in overlapMinutes.
// The union is taken per project; parallel work ACROSS projects is not merged.
// ─────────────────────────────────────────────────────────────────────────────

type SpanMs = { start: number; end: number };

/** Length in ms of the union of the spans (overlapping and touching spans merged). */
function unionLengthMs(spans: SpanMs[]): number {
	const sorted = spans
		.filter((s) => s.end > s.start)
		.sort((a, b) => a.start - b.start || a.end - b.end);
	let total = 0;
	let curStart = 0;
	let curEnd = 0;
	let open = false;
	for (const s of sorted) {
		if (!open) {
			curStart = s.start;
			curEnd = s.end;
			open = true;
		} else if (s.start <= curEnd) {
			if (s.end > curEnd) curEnd = s.end;
		} else {
			total += curEnd - curStart;
			curStart = s.start;
			curEnd = s.end;
		}
	}
	if (open) total += curEnd - curStart;
	return total;
}

/**
 * The spans a done task was worked, or null when none can be placed on the
 * clock. An open segment (no end) on a done task is closed at completedAt.
 */
function taskSpans(task: {
	workSegments?: Array<{ start: number; end?: number }>;
	startedAt?: number;
	completedAt?: number;
	actualMinutes: number;
	lastAssignedTo?: string;
	lastAssignedToId?: string;
}): SpanMs[] | null {
	// A segment records no actor, so a reassigned task cannot be split among the
	// people who worked it. tasks:update writes lastAssignedTo / lastAssignedToId
	// on every assignee change and nothing else does: either one present means
	// more than one actor may have worked this task.
	if (task.lastAssignedTo !== undefined || task.lastAssignedToId !== undefined) {
		return null;
	}
	const spans = rawTaskSpans(task);
	if (spans === null) return null;
	let spanMs = 0;
	for (const s of spans) spanMs += Math.max(0, s.end - s.start);
	// Same rounding as the closure gate: the span must reproduce the minutes.
	if (Math.round(spanMs / 60_000) !== task.actualMinutes) return null;
	return spans;
}

function rawTaskSpans(task: {
	workSegments?: Array<{ start: number; end?: number }>;
	startedAt?: number;
	completedAt?: number;
}): SpanMs[] | null {
	if (task.workSegments !== undefined && task.workSegments.length > 0) {
		const spans: SpanMs[] = [];
		for (const seg of task.workSegments) {
			const end = seg.end ?? task.completedAt;
			if (end === undefined) return null;
			spans.push({ start: seg.start, end });
		}
		return spans;
	}
	if (task.startedAt !== undefined && task.completedAt !== undefined) {
		return [{ start: task.startedAt, end: task.completedAt }];
	}
	return null;
}

/**
 * What one done task bills for the period [from, to], contract (c):
 *  - its CLOSED work segments, each clipped to the period; a single segment
 *    longer than the ceiling is held back (heldBack), not summed;
 *  - no closed segment at all: its stored actualMinutes (legacy fallback),
 *    when the task completed inside the period;
 *  - an actualMinutes attestation LOWER than the task's WHOLE closed-segment
 *    sum (unclipped, all time, ceiling-held segments left out) caps the task as
 *    a whole; each period then bills its clipped minutes x attested / whole, so
 *    the periods of one task never sum above the attestation. One at or above
 *    the whole sum never raises it. An open segment is never work.
 * The prorated minutes are NOT rounded: totalMinutes is already a fractional
 * figure, and rounding each period could push the sum above the attestation.
 * Pure: reads only the row it is given.
 */
function billTaskForPeriod(
	task: Doc<"tasks">,
	from: number,
	to: number,
	ceilingMinutes: number | null,
): {
	billedMs: number;
	contributes: boolean;
	fallback: boolean;
	noTime: boolean;
	completedAt: number;
	spans: SpanMs[] | null;
	heldBack: Array<{ segmentStart: number; segmentEnd: number; rawMinutes: number }>;
} {
	const segments = (task.workSegments ?? []).filter(
		(seg): seg is { start: number; end: number } => seg.end !== undefined,
	);
	const heldBack: Array<{ segmentStart: number; segmentEnd: number; rawMinutes: number }> = [];
	const billedSpans: SpanMs[] = [];
	let segmentMs = 0;
	let wholeMs = 0;
	for (const seg of segments) {
		const overlapMs = clippedOverlapMs(seg.start, seg.end, from, to);
		const rawMinutes = minutesBetween(seg.start, seg.end);
		const aberrant = ceilingMinutes !== null && rawMinutes > ceilingMinutes;
		if (!aberrant) wholeMs += seg.end - seg.start;
		if (overlapMs > 0 && aberrant) {
			heldBack.push({ segmentStart: seg.start, segmentEnd: seg.end, rawMinutes });
		}
		if (overlapMs > 0 && !aberrant) {
			segmentMs += overlapMs;
			billedSpans.push({ start: Math.max(seg.start, from), end: Math.min(seg.end, to) });
		}
	}
	const completedAt = task.completedAt ?? 0;
	const completedInPeriod = task.completedAt !== undefined && completedAt >= from && completedAt <= to;
	const attested =
		task.actualMinutes !== undefined && task.actualMinutes >= 0 ? task.actualMinutes : undefined;
	const hasClosed = segments.length > 0;

	const fallback = !hasClosed && completedInPeriod && attested !== undefined && attested > 0;
	const attestedMs = (attested ?? 0) * 60_000;
	const capped = attested !== undefined && hasClosed && wholeMs > 0 && attestedMs < wholeMs;
	// capped: this period's share of the attested total, multiplied before it
	// is divided so a whole-number split stays exact.
	const billedMs = fallback ? attestedMs : capped ? (segmentMs * attestedMs) / wholeMs : segmentMs;
	const contributes = billedMs > 0;
	// On the clock only when the spans reproduce the billed minutes. A capped
	// task's segments say more than was billed, so it is never placed.
	const spans = !contributes || capped || task.actualMinutes === undefined
		? null
		: fallback
			? taskSpans({ ...task, actualMinutes: task.actualMinutes })
			: taskSpans({ ...task, actualMinutes: task.actualMinutes }) === null
				? null
				: billedSpans;
	return {
		billedMs,
		contributes,
		fallback,
		noTime: !hasClosed && completedInPeriod && !fallback,
		completedAt,
		spans,
		heldBack,
	};
}

const BILLING_SUMMARY_SCAN_CAP = 5000;
// listNoDuration returns at most this many rows; the rest is reported as
// noDurationTasksTruncated: true, never silently dropped.
const BILLING_NO_DURATION_LIST_CAP = 200;
// noTimeTasks and toCorrect are bounded the same way; the counts stay exact
// (noTimeCount) or the flag says the list was cut (toCorrectTruncated).
const BILLING_NO_TIME_LIST_CAP = 200;
const BILLING_TO_CORRECT_LIST_CAP = 200;

export const billingSummaryByProject = query({
	args: {
		startDate: v.number(), // Unix ms, inclusive
		endDate: v.number(), // Unix ms, inclusive
		// Optional — when supplied, pushed into the index-backed query itself
		// (by_status_project_completedAt), never applied as a post-hoc filter
		// over an unfiltered scan (that would reproduce the same "bound applied
		// after the fetch" defect this handler was fixed for).
		project: v.optional(v.string()),
		// When true, also return `noDurationTasks` (the done tasks that have a
		// project but no measured duration), capped at BILLING_NO_DURATION_LIST_CAP.
		listNoDuration: v.optional(v.boolean()),
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer; the summary runs under that org's member scope
		// (convex/lib/verifiedOrg.ts). Absent = unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({
		byProject: v.array(
			v.object({
				project: v.string(),
				// Sum of closed segments clipped to the period, in minutes (not
				// rounded), capped per task by a lower actualMinutes; a task with no
				// closed segment contributes its actualMinutes.
				totalMinutes: v.number(),
				// Tasks that contributed at least one clipped minute above zero.
				taskCount: v.number(),
				// The legacy fallback: done tasks completed in the period with NO
				// closed segment and a positive actualMinutes. legacyMinutes is the
				// part of totalMinutes they supply.
				legacyTaskCount: v.number(),
				legacyMinutes: v.number(),
				// Orchestrator wall-clock: per assignee the union of their task spans
				// (overlaps merged), summed. totalMinutes is the agent run time
				// (each task's own minutes, overlap counted per task).
				wallClockMinutes: v.number(),
				// totalMinutes - wallClockMinutes: time billed more than once because
				// an assignee's tasks ran in parallel. Not clamped.
				overlapMinutes: v.number(),
				// Tasks with minutes but no span to place on the clock; their minutes
				// are in wallClockMinutes as-is, never as an overlap.
				wallClockUnmeasuredTaskCount: v.number(),
			}),
		),
		unattributedTaskCount: v.number(), // done tasks in the population with no project or no actualMinutes (= noProjectCount + noDurationCount; kept for compatibility)
		// The two causes of unattributedTaskCount, apart. A task with NEITHER a
		// project nor a duration counts in noProjectCount only, so the two never
		// double-count and always sum to unattributedTaskCount. A task without a
		// project is never billed (no group to bill it to), whatever its segments.
		noProjectCount: v.number(),
		noDurationCount: v.number(),
		// Present only when `listNoDuration` was asked. A duration is never
		// estimated or filled in: these rows are listed so a human can fix them.
		noDurationTasks: v.optional(
			v.array(
				v.object({
					taskId: v.id("tasks"),
					assignedTo: v.string(),
					project: v.string(),
					completedAt: v.number(),
				}),
			),
		),
		noDurationTasksTruncated: v.optional(v.boolean()),
		// Informational since segments became the source: rows whose stored
		// actualMinutes < 0 (an impossible value). Their segments are still
		// billed; the count tells the caller the stored figure was unusable.
		invalidDurationTaskCount: v.number(),
		truncated: v.boolean(),
		// ADDITIVE (segment billing). Absent only on the typed-empty answer to a
		// caller that has no organisation yet.
		// The ceiling in force in minutes, or null when none is configured
		// (no row, or a value that is not a number above zero). Null means NO
		// segment was flagged: it is not "a ceiling of zero".
		segmentCeilingMinutes: v.optional(v.union(v.number(), v.null())),
		// Closed segments overlapping the period whose RAW length exceeds the
		// ceiling. Not summed. Capped; toCorrectTruncated says so.
		toCorrect: v.optional(
			v.array(
				v.object({
					taskId: v.id("tasks"),
					project: v.string(),
					segmentStart: v.number(),
					segmentEnd: v.number(),
					rawMinutes: v.number(),
				}),
			),
		),
		toCorrectTruncated: v.optional(v.boolean()),
		// Done tasks completed inside [startDate, endDate] with a project and no
		// closed segment at all (whatever their actualMinutes). Never billed.
		noTimeCount: v.optional(v.number()),
		noTimeTasks: v.optional(
			v.array(
				v.object({
					taskId: v.id("tasks"),
					assignedTo: v.string(),
					project: v.string(),
					completedAt: v.number(),
				}),
			),
		),
		noTimeTasksTruncated: v.optional(v.boolean()),
	}),
	handler: async (ctx, args) => {
		if (args.endDate < args.startDate) {
			throw new ConvexError(
				`INVALID_RANGE: endDate (${args.endDate}) must be >= startDate (${args.startDate})`,
			);
		}

		// R-50: reactively-subscribed public query — refuseWithoutThrow
		// narrows the signed-in-no-org branch to a typed-empty summary
		// instead of a throw.
		// R-54 is NOT closed here: the `billing_summary_by_project` MCP tool calls this
		// door with no claim for the master bearer (mcp-server/src/tools.ts, kind
		// "master"), so refusing the claimless service account would break it. It
		// needs the MCP to forward a claim first (task k17er5a6yyccvxdh6gjcm5cand8fztkv).
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"tasks:billingSummaryByProject",
		);
		// The additive segment fields are left out of the typed-empty answer: a
		// refused caller must not read `segmentCeilingMinutes: null` as "no ceiling".
		const emptySummary = {
			byProject: [],
			unattributedTaskCount: 0,
			noProjectCount: 0,
			noDurationCount: 0,
			invalidDurationTaskCount: 0,
			truncated: false,
			...(args.listNoDuration === true
				? { noDurationTasks: [], noDurationTasksTruncated: false }
				: {}),
		};
		if (scope.refused) return emptySummary;
		requireScope(scope, "view-own-tasks");

		const project = args.project;

		// R-55: a member's tenant gate and roster are INSIDE the read, before the
		// scan cap. The date indexes below span every tenant. Cut first, another
		// tenant's done tasks of the period filled the window and a member was
		// summed over nothing. A member reads its OWN done tasks (the tenant-keyed
		// index) and the period start and project narrow in the same query; the
		// fleet reads the period index, as it always did.
		const reach = taskScopeReach(scope);
		if (reach.reach === "none") return emptySummary;
		const memberOrgId = reach.reach === "tenant" ? scope.orgClerkId : undefined;
		const memberFilter = taskRowFilter(
			reach,
			(q) =>
				q.and(
					q.neq(q.field("completedAt"), undefined),
					q.gte(q.field("completedAt"), args.startDate),
				),
			...(project === undefined
				? []
				: [(q: TaskFilterBuilder) => q.eq(q.field("project"), project)]),
		);

		// Index-bounded scan: the period start (and project, when supplied)
		// bounds the QUERY, not an in-memory filter applied after the fetch. No
		// upper bound on completedAt: a task closed after endDate can hold
		// segments inside the period.
		const doneTasks =
			memberOrgId !== undefined && memberFilter !== undefined
				? await ctx.db
						.query("tasks")
						.withIndex("by_orgId_status_clerk_id", (q) =>
							q.eq("clerkOrgId", memberOrgId).eq("status", "done"),
						)
						.filter(memberFilter)
						.take(BILLING_SUMMARY_SCAN_CAP + 1)
				: project !== undefined
				? await ctx.db
						.query("tasks")
						.withIndex("by_status_project_completedAt", (q) =>
							q
								.eq("status", "done")
								.eq("project", project)
								.gte("completedAt", args.startDate),
						)
						.take(BILLING_SUMMARY_SCAN_CAP + 1)
				: await ctx.db
						.query("tasks")
						.withIndex("by_status_completedAt", (q) =>
							q.eq("status", "done").gte("completedAt", args.startDate),
						)
						.take(BILLING_SUMMARY_SCAN_CAP + 1);

		const truncated = doneTasks.length > BILLING_SUMMARY_SCAN_CAP;
		const scoped = doneTasks.slice(0, BILLING_SUMMARY_SCAN_CAP);

		const segmentCeilingMinutes = await loadBillingSegmentCeilingMinutes(ctx);

		const totals = new Map<
			string,
			{
				clippedMs: number;
				taskCount: number;
				legacyTaskCount: number;
				legacyMinutes: number;
				wallClockUnmeasuredTaskCount: number;
				// sum of the measured spans' lengths, overlaps counted every time
				measuredSpanMs: number;
				// assignee -> spans of that assignee's counted tasks in this project
				spansByAssignee: Map<string, SpanMs[]>;
			}
		>();
		const aggOf = (proj: string) => {
			let agg = totals.get(proj);
			if (agg === undefined) {
				agg = {
					clippedMs: 0,
					taskCount: 0,
					legacyTaskCount: 0,
					legacyMinutes: 0,
					wallClockUnmeasuredTaskCount: 0,
					measuredSpanMs: 0,
					spansByAssignee: new Map<string, SpanMs[]>(),
				};
				totals.set(proj, agg);
			}
			return agg;
		};
		let noProjectCount = 0;
		let noDurationCount = 0;
		let invalidDurationTaskCount = 0;
		let noDurationListCut = false;
		const noDurationTasks: Array<{
			taskId: Id<"tasks">;
			assignedTo: string;
			project: string;
			completedAt: number;
		}> = [];
		let noTimeCount = 0;
		const noTimeTasks: Array<{
			taskId: Id<"tasks">;
			assignedTo: string;
			project: string;
			completedAt: number;
		}> = [];
		const toCorrect: Array<{
			taskId: Id<"tasks">;
			project: string;
			segmentStart: number;
			segmentEnd: number;
			rawMinutes: number;
		}> = [];
		let toCorrectCut = false;

		for (const task of scoped) {
			// Split rule: no project -> noProjectCount (whatever its duration);
			// a project but no actualMinutes -> noDurationCount. Exclusive.
			if (task.project === undefined) {
				noProjectCount++;
				continue;
			}
			if (task.actualMinutes === undefined) {
				noDurationCount++;
				// A row with no completedAt cannot be listed (the list entry's
				// completedAt is a number) and is not "cut by the cap": only a
				// listable row that finds the list full sets the flag.
				if (args.listNoDuration === true && task.completedAt !== undefined) {
					if (noDurationTasks.length < BILLING_NO_DURATION_LIST_CAP) {
						noDurationTasks.push({
							taskId: task._id,
							assignedTo: task.assignedTo,
							project: task.project,
							completedAt: task.completedAt,
						});
					} else {
						noDurationListCut = true;
					}
				}
			} else if (task.actualMinutes < 0) {
				invalidDurationTaskCount++;
			}

			const bill = billTaskForPeriod(task, args.startDate, args.endDate, segmentCeilingMinutes);
			for (const flagged of bill.heldBack) {
				if (toCorrect.length < BILLING_TO_CORRECT_LIST_CAP) {
					toCorrect.push({ taskId: task._id, project: task.project, ...flagged });
				} else {
					toCorrectCut = true;
				}
			}
			const agg = aggOf(task.project);
			agg.clippedMs += bill.billedMs;
			agg.taskCount += bill.contributes ? 1 : 0;
			agg.legacyTaskCount += bill.fallback ? 1 : 0;
			agg.legacyMinutes += bill.fallback ? bill.billedMs / 60_000 : 0;
			// Parallel-time split (k172aqp10zxfzedqg3gbc25jv58fq3k9): a billed task
			// is placed on the clock only when its spans reproduce its minutes.
			agg.wallClockUnmeasuredTaskCount += bill.contributes && bill.spans === null ? 1 : 0;
			for (const sp of bill.spans ?? []) agg.measuredSpanMs += sp.end - sp.start;
			if (bill.spans !== null) {
				const bucket = agg.spansByAssignee.get(task.assignedTo) ?? [];
				bucket.push(...bill.spans);
				agg.spansByAssignee.set(task.assignedTo, bucket);
			}
			noTimeCount += bill.noTime ? 1 : 0;
			if (bill.noTime && noTimeTasks.length < BILLING_NO_TIME_LIST_CAP) {
				noTimeTasks.push({
					taskId: task._id,
					assignedTo: task.assignedTo,
					project: task.project,
					completedAt: bill.completedAt,
				});
			}
		}

		const byProject = Array.from(totals.entries())
			.map(([proj, agg]) => {
				let unionMs = 0;
				for (const spans of agg.spansByAssignee.values()) unionMs += unionLengthMs(spans);
				const overlapMinutes =
					Math.round(agg.measuredSpanMs / 60_000) - Math.round(unionMs / 60_000);
				const totalMinutes = msToMinutes(agg.clippedMs);
				return {
					project: proj,
					totalMinutes,
					taskCount: agg.taskCount,
					legacyTaskCount: agg.legacyTaskCount,
					legacyMinutes: agg.legacyMinutes,
					wallClockMinutes: totalMinutes - overlapMinutes,
					overlapMinutes,
					wallClockUnmeasuredTaskCount: agg.wallClockUnmeasuredTaskCount,
				};
			})
			.sort((a, b) => b.totalMinutes - a.totalMinutes);

		return {
			byProject,
			unattributedTaskCount: noProjectCount + noDurationCount,
			noProjectCount,
			noDurationCount,
			invalidDurationTaskCount,
			truncated,
			segmentCeilingMinutes,
			toCorrect,
			toCorrectTruncated: toCorrectCut,
			noTimeCount,
			noTimeTasks,
			noTimeTasksTruncated: noTimeCount > noTimeTasks.length,
			...(args.listNoDuration === true
				? {
						noDurationTasks,
						noDurationTasksTruncated: noDurationListCut,
					}
				: {}),
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// taskDurationDistribution — feat/duration-distribution-instrument.
// billingSummaryByProject excludes NEGATIVE actualMinutes (a sign check) but
// has no view on aberrant POSITIVE values: a single task can carry 74904 or
// 64734 minutes (weeks of wall-clock) straight into an invoice. This query
// measures the distribution so an aberration threshold can be DERIVED from
// real data — it corrects nothing, it never mutates, never estimates.
//
// Same index-bounded-scan discipline as billingSummaryByProject: the period
// (and project, when supplied) bounds the QUERY via by_status_completedAt /
// by_status_project_completedAt — never a post-hoc filter over an unrelated
// fixed-size scan.
// ─────────────────────────────────────────────────────────────────────────────

const DURATION_DISTRIBUTION_SCAN_CAP = 5000;

// count === 0 must never render as "a flat distribution" (all-zero
// percentiles read exactly like "every task took 0 minutes", which is a
// false measurement, not an absence of one). This sentinel is the explicit
// "could not measure" value — the caller must branch on `count === 0` rather
// than read the percentiles as data.
const NO_DATA_SENTINEL = -1;

function percentile(sorted: number[], p: number): number {
	if (sorted.length === 0) return NO_DATA_SENTINEL;
	if (sorted.length === 1) return sorted[0];
	const rank = (p / 100) * (sorted.length - 1);
	const lower = Math.floor(rank);
	const upper = Math.ceil(rank);
	if (lower === upper) return sorted[lower];
	const weight = rank - lower;
	return sorted[lower] + (sorted[upper] - sorted[lower]) * weight;
}

export const taskDurationDistribution = query({
	args: {
		from: v.optional(v.number()), // Unix ms, inclusive
		to: v.optional(v.number()), // Unix ms, inclusive
		project: v.optional(v.string()),
		// R-54: the fleet service account is served only inside a transport-verified
		// organisation (convex/lib/taskDoorClaim.ts).
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({
		count: v.number(),
		percentiles: v.object({
			p50: v.number(),
			p75: v.number(),
			p90: v.number(),
			p95: v.number(),
			p99: v.number(),
			max: v.number(),
		}),
		negativeCount: v.number(),
		withProjectCount: v.number(),
		withoutProjectCount: v.number(),
		truncated: v.boolean(),
	}),
	handler: async (ctx, args) => {
		if (args.from !== undefined && args.to !== undefined && args.to < args.from) {
			throw new ConvexError(
				`INVALID_RANGE: to (${args.to}) must be >= from (${args.from})`,
			);
		}

		// R-50: reactively-subscribed public query — refuseWithoutThrow
		// narrows the signed-in-no-org branch to a typed "no data" result
		// instead of a throw.
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const noData = {
			count: 0,
			percentiles: {
				p50: NO_DATA_SENTINEL,
				p75: NO_DATA_SENTINEL,
				p90: NO_DATA_SENTINEL,
				p95: NO_DATA_SENTINEL,
				p99: NO_DATA_SENTINEL,
				max: NO_DATA_SENTINEL,
			},
			negativeCount: 0,
			withProjectCount: 0,
			withoutProjectCount: 0,
			truncated: false,
		};
		if (transportScope.refused) return noData;
		await requireClaimedCaller(
			ctx,
			transportScope,
			{ verifiedActor: args.verifiedActor, verifiedOrg: args.verifiedOrg },
			"tasks:taskDurationDistribution",
		);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"tasks:taskDurationDistribution",
		);
		requireScope(scope, "view-own-tasks");

		const project = args.project;
		const from = args.from ?? -Infinity;
		const to = args.to ?? Infinity;

		// R-55: same as billingSummaryByProject. The fleet-wide period index is the
		// fleet's read; a member reads its OWN done tasks, with the period, project
		// and roster in the same query, before the scan cap.
		const reach = taskScopeReach(scope);
		if (reach.reach === "none") return noData;
		const memberOrgId = reach.reach === "tenant" ? scope.orgClerkId : undefined;
		const memberFilter = taskRowFilter(
			reach,
			(q) =>
				q.and(
					q.neq(q.field("completedAt"), undefined),
					q.gte(q.field("completedAt"), from),
					q.lte(q.field("completedAt"), to),
				),
			...(project === undefined
				? []
				: [(q: TaskFilterBuilder) => q.eq(q.field("project"), project)]),
		);

		// Index-bounded scan: the period (and project, when supplied) bounds
		// the QUERY, not an in-memory filter applied after the fetch.
		const doneTasks =
			memberOrgId !== undefined && memberFilter !== undefined
				? await ctx.db
						.query("tasks")
						.withIndex("by_orgId_status_clerk_id", (q) =>
							q.eq("clerkOrgId", memberOrgId).eq("status", "done"),
						)
						.filter(memberFilter)
						.take(DURATION_DISTRIBUTION_SCAN_CAP + 1)
				: project !== undefined
				? await ctx.db
						.query("tasks")
						.withIndex("by_status_project_completedAt", (q) =>
							q.eq("status", "done").eq("project", project).gte("completedAt", from).lte("completedAt", to),
						)
						.take(DURATION_DISTRIBUTION_SCAN_CAP + 1)
				: await ctx.db
						.query("tasks")
						.withIndex("by_status_completedAt", (q) =>
							q.eq("status", "done").gte("completedAt", from).lte("completedAt", to),
						)
						.take(DURATION_DISTRIBUTION_SCAN_CAP + 1);

		const truncated = doneTasks.length > DURATION_DISTRIBUTION_SCAN_CAP;
		const scoped = doneTasks.slice(0, DURATION_DISTRIBUTION_SCAN_CAP);

		let negativeCount = 0;
		let withProjectCount = 0;
		let withoutProjectCount = 0;
		const durations: number[] = [];

		for (const task of scoped) {
			if (task.actualMinutes === undefined) continue;
			if (task.actualMinutes < 0) {
				negativeCount++;
				continue;
			}
			if (task.project === undefined) {
				withoutProjectCount++;
			} else {
				withProjectCount++;
			}
			durations.push(task.actualMinutes);
		}

		durations.sort((a, b) => a - b);
		const count = durations.length;

		// count === 0: no positive-duration rows measured in the period. The
		// sentinel makes this explicit rather than silently reporting zeros
		// that would read as "every task took 0 minutes" — a false measurement
		// distinct from "we could not measure".
		const percentiles =
			count === 0
				? {
						p50: NO_DATA_SENTINEL,
						p75: NO_DATA_SENTINEL,
						p90: NO_DATA_SENTINEL,
						p95: NO_DATA_SENTINEL,
						p99: NO_DATA_SENTINEL,
						max: NO_DATA_SENTINEL,
					}
				: {
						p50: percentile(durations, 50),
						p75: percentile(durations, 75),
						p90: percentile(durations, 90),
						p95: percentile(durations, 95),
						p99: percentile(durations, 99),
						max: durations[durations.length - 1],
					};

		return {
			count,
			percentiles,
			negativeCount,
			withProjectCount,
			withoutProjectCount,
			truncated,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Day 102 v2.11.0 — CRUD baseline PR-C-bis option B (mission k575kc1r).
// BM25 keyword search over task titles via Convex native .searchIndex().
//
// Backed by the `search_title` searchIndex declared in schema.ts. Filter fields
// (assignedTo, status, project, missionId) are pushed into the index so the
// scoped + filtered query stays sub-linear at fleet scale (~2 - 30k tasks).

export const searchTasksByKeyword = query({
	args: {
		query: v.string(),
		assignedTo: v.optional(assigneeValidator),
		status: v.optional(
			v.union(
				v.literal("todo"),
				v.literal("in_progress"),
				v.literal("review"),
				v.literal("blocked"),
				v.literal("done"),
				v.literal("parked"),
			),
		),
		project: v.optional(v.string()),
		missionId: v.optional(v.id("missions")),
		limit: v.optional(v.number()),
		fields: v.optional(v.union(v.literal("lite"), v.literal("full"))),
		// Transport-verified org of a service-account bearer (see `list`).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	handler: async (ctx, args) => {
		// R-50: reactively-subscribed public query — refuseWithoutThrow
		// narrows the signed-in-no-org branch to a typed-empty result instead
		// of a throw.
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		if (transportScope.refused) return [];
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"tasks:searchTasksByKeyword",
		);
		requireScope(scope, "view-own-tasks");

		const limit = Math.min(Math.max(args.limit ?? 20, 1), 200);
		const lite = args.fields === "lite";

		// R-55: the roster (and the tenant gate) is a filter on the search itself,
		// applied before `.take(limit)`; the search index carries the tenant slug only.
		const reach = taskScopeReach(scope);
		if (reach.reach === "none") return [];
		const scopeFilter = taskRowFilter(reach);
		const search = ctx.db
			.query("tasks")
			.withSearchIndex("search_title", (q) => {
				let qb = q.search("title", args.query);
				if (args.assignedTo !== undefined) {
					qb = qb.eq("assignedTo", args.assignedTo);
				}
				if (args.status !== undefined) {
					qb = qb.eq("status", args.status);
				}
				if (args.project !== undefined) {
					qb = qb.eq("project", args.project);
				}
				if (args.missionId !== undefined) {
					qb = qb.eq("missionId", args.missionId);
				}
				if (reach.reach === "tenant") {
					qb = qb.eq("clerkOrgId", scope.orgClerkId);
				}
				return qb;
			});
		const filtered = await (
			scopeFilter === undefined ? search : search.filter(scopeFilter)
		).take(limit);

		if (!lite) return filtered;
		return filtered.map((t) => ({
			_id: t._id,
			title: t.title,
			status: t.status,
			priority: t.priority,
			assignedTo: t.assignedTo,
			missionId: t.missionId,
		}));
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// REVIEW TASK LIFECYCLE — Day 127 (repo /root/coding/vantage-memory)
//
// Measured bug: on a real Eta queue of 28 "[Review]" todo tasks, ~20 were dead
// (their PR already MERGED, task never closed) and 6 were strict duplicates
// (PR #1073 x4 — 1 opened + 3 pushes; #1075/#1076/#1078/#1071/#250 x2 each).
//
// Title pattern created by convex/http.ts on pull_request opened/synchronize:
//   "[Review] <repoFullName> PR #<prNumber>: <prTitle>"
//
// This mirrors the createDeployTaskWithDedup mechanism (Fix 1 pre-create
// dedup) but with a DIFFERENT resolution on repeat events: rather than
// superseding (create-new + mark-old-done), a repeat synchronize UPDATES the
// existing open review task in place (new title/description/tags) — a review
// task represents "please review the current state of PR #N", not a series
// of independent events, so there is nothing to supersede, only to refresh.
// ─────────────────────────────────────────────────────────────────────────────

// repoFullName may contain "/" (e.g. "org/repo"); prTitle may contain
// arbitrary text including ":" — greedy `.+` naturally backtracks to the
// rightmost " PR #<digits>: " split point, which matches how the title was
// built (repoFullName is always the first token group, with no user-supplied
// wildcards ahead of " PR #").
const REVIEW_TITLE_RE = /^\[Review\] (.+) PR #(\d+): ([\s\S]*)$/;

/**
 * Parse a "[Review] <repoFullName> PR #<prNumber>: <prTitle>" task title.
 * Returns null if the title does not match the expected pattern.
 */
export function parseReviewTitle(
	title: string,
): { repoFullName: string; prNumber: number; prTitle: string } | null {
	const m = REVIEW_TITLE_RE.exec(title);
	if (!m) return null;
	return { repoFullName: m[1], prNumber: parseInt(m[2], 10), prTitle: m[3] };
}

// Exported (in addition to the internal REVIEW_OPEN_STATUSES usages below) so
// migrations.ts backfillReviewPrLinkFields can scan the exact same open-status
// set when backfilling legacy rows — issue #1293.
export const REVIEW_OPEN_STATUSES = ["todo", "in_progress", "review", "blocked"] as const;

/**
 * Find all currently-open "[Review]" tasks matching a (repoFullName,
 * prNumber) tuple.
 *
 * Issue #1293: this used to scan the by_status index per open status
 * (4 unbounded `.collect()` calls over EVERY row in that status, fleet-wide)
 * and filter in memory by parsing each row's title, on EVERY call — and
 * "no match" (a new PR with no review task yet, or a PR whose review task is
 * already closed) is the COMMON case, so that unbounded scan ran on most
 * webhook events, not just the sweep's multiplied calls.
 *
 * Now bound by the `by_review_pr` index (reviewPrRepoFullName, reviewPrNumber,
 * status) ONLY — this is the sole lookup on the hot path, deliberately with
 * no scan-based fallback. Each of the 4 lookups below only ever touches rows
 * that share this exact PR link and this exact status — typically 0 or 1
 * rows — no matter how large the `tasks` table grows or how many calls find
 * nothing to close. No title parsing on this path.
 *
 * Every row created by createOrUpdateReviewTask is stamped with these
 * fields at insert, so this index sees every row this mutation itself ever
 * creates. Rows that predate this field (or were seeded directly, bypassing
 * createOrUpdateReviewTask) are invisible to this index BY DESIGN — see
 * migrations.ts `backfillReviewPrLinkFields` (must run once immediately
 * after this deploy) and reviewBacklogSweep.ts, which closes exactly those
 * legacy rows in the interim by passing `closeReviewTasksForPr` the row's
 * own `taskId` (a direct `ctx.db.get`, not a scan) rather than relying on
 * this function to find them.
 */
export async function findOpenReviewTasks(
	ctx: MutationCtx,
	repoFullName: string,
	prNumber: number,
): Promise<Doc<"tasks">[]> {
	const matches: Doc<"tasks">[] = [];
	for (const status of REVIEW_OPEN_STATUSES) {
		const batch = await ctx.db
			.query("tasks")
			.withIndex("by_review_pr", (q) =>
				q
					.eq("reviewPrRepoFullName", repoFullName)
					.eq("reviewPrNumber", prNumber)
					.eq("status", status),
			)
			.collect();
		matches.push(...batch);
	}
	return matches;
}

/**
 * findOpenReviewTasksInOrg — the tenant-scoped twin of findOpenReviewTasks, for the
 * tasks:create duplicate check. The tenant's permanent ID is the FIRST index-range
 * field (`by_org_review_pr_clerk_id`), so rows of another organisation are never
 * read. The fleet's tenant is the rows with no ID and the operator organisation's.
 */
export async function findOpenReviewTasksInOrg(
	ctx: MutationCtx,
	tenantId: string | undefined,
	repoFullName: string,
	prNumber: number,
): Promise<Doc<"tasks">[]> {
	const operatorRef = await fleetOperatorRef(ctx.db);
	const partitions = isFleetStamp({ id: tenantId }, operatorRef)
		? [...new Set([undefined, operatorRef?.id ?? undefined])]
		: [tenantId];
	const matches: Doc<"tasks">[] = [];
	for (const clerkOrgId of partitions) {
		for (const status of REVIEW_OPEN_STATUSES) {
			const batch = await ctx.db
				.query("tasks")
				.withIndex("by_org_review_pr_clerk_id", (q) =>
					q
						.eq("clerkOrgId", clerkOrgId)
						.eq("reviewPrRepoFullName", repoFullName)
						.eq("reviewPrNumber", prNumber)
						.eq("status", status),
				)
				.collect();
			matches.push(...batch);
		}
	}
	return matches;
}

/**
 * createOrUpdateReviewTask — dedup key is (repoFullName, prNumber), NOT
 * prNumber alone (fixes cross-repo collisions on shared PR numbers).
 *
 * - No open review task for this tuple -> insert a new one.
 * - An open review task already exists -> UPDATE it in place (new title,
 *   description, tags, updatedAt) instead of creating a duplicate. This is
 *   what makes repeated `synchronize` events on the same PR collapse to a
 *   single row.
 */
export const createOrUpdateReviewTask = internalMutation({
	args: {
		repoFullName: v.string(),
		prNumber: v.number(),
		prTitle: v.string(),
		description: v.optional(v.string()),
		// Optional explicit override. Absent (the webhook path) = the reviewer is
		// resolved from data, liveness-aware (convex/lib/reviewRouting.ts).
		assignedTo: v.optional(assigneeValidator),
		project: v.optional(v.string()),
		priority: priorityValidator,
		createdBy: creatorValidator,
		tags: v.optional(v.array(v.string())),
	},
	// null = REVIEWER_UNRESOLVED: nothing was inserted (see resolveReviewer).
	// An already-open task is still updated in place and its id returned.
	returns: v.union(v.id("tasks"), v.null()),
	handler: async (ctx, args) => {
		const title = `[Review] ${args.repoFullName} PR #${args.prNumber}: ${args.prTitle}`;
		const now = Date.now();

		// The organisation is the repo mapping row's (the fleet's when there is no
		// row), and the duplicate check looks inside it only.
		const row = await mappingRowOfRepo(ctx, args.repoFullName);
		const org = await mappingOrg(ctx, row);
		if (org === null) {
			throw new ConvexError(
				`MAPPING_UNPROVEN: repo "${args.repoFullName}" is mapped to an organisation that is not active — ${JSON.stringify({ repo: args.repoFullName })}`,
			);
		}
		const existing = (
			await findOpenReviewTasks(ctx, args.repoFullName, args.prNumber)
		).filter((t) => isTaskOfOrg(t, org));

		if (existing.length > 0) {
			// A task a station wrote (create_task) is the authority for this PR: its
			// human brief is never overwritten by the webhook boilerplate.
			const stationWritten = existing.find((row) => row.origin !== "automation");
			if (stationWritten !== undefined) return stationWritten._id;
			// Update the most-recently-created open review task in place.
			const target = existing.reduce((a, b) =>
				a.createdAt > b.createdAt ? a : b,
			);
			// NOTE (Eta REVISE #1254): title/tags are re-patched here but `isReviewTask`
			// is DELIBERATELY NOT re-stamped — review-ness is fixed at create and must
			// not change afterwards (that immutability is the whole point of the field).
			// Do NOT "fix" this by recomputing isReviewTask on update: it would reopen the
			// forgery from inside the automation.
			await ctx.db.patch(target._id, {
				title,
				description: args.description,
				tags: args.tags,
				priority: args.priority,
				updatedAt: now,
				// Re-stamp on every update too, so a legacy row backfilled by
				// migrations.ts backfillReviewPrLinkFields (or a row that somehow
				// drifted) is always corrected back to the args this call was
				// actually invoked with — issue #1293.
				reviewPrRepoFullName: args.repoFullName,
				reviewPrNumber: args.prNumber,
			});
			return target._id;
		}

		const assignedTo =
			args.assignedTo ?? (await resolveReviewer(ctx, args.repoFullName)).assignee;
		// REVIEWER_UNRESOLVED: no task is created — never one on the author.
		// The caller (convex/http.ts) surfaces it to the coordinator channel(s).
		if (assignedTo === null) return null;
		// An already-open review task was updated above and keeps its own project;
		// a NEW row is never written without one.
		const project = requireProject(
			args.project,
			"tasks:createOrUpdateReviewTask",
		);

		const insertedId = await ctx.db.insert("tasks", {
			title,
			description: args.description,
			project,
			assignedTo,
			priority: args.priority,
			status: "todo" as const,
			createdBy: args.createdBy,
			tags: args.tags,
			// Stamp review-ness at CREATE from the automation-built title (Eta REVISE
			// #1254): this internalMutation is the PR-sync path that makes EVERY review
			// task in a reviewer's real queue — its "[Review] <repo> PR #<n>: …" title makes
			// computeIsReviewTask true, so the reviewer-reclaim branch fires for them.
			isReviewTask: computeIsReviewTask(title, args.tags),
			// TENANT: the mapping row's organisation, both columns (a fleet row
			// carries the operator's ID alone).
			...requireOrgStamp(
				ORG_ID_COLUMNS,
				org.orgSlug,
				org.clerkOrgId,
				"tasks:createOrUpdateReviewTask",
			),
			...(await taskActorIdFields(ctx, org.orgSlug, {
				createdBy: args.createdBy,
				assignedTo,
			})),
			createdAt: now,
			updatedAt: now,
			// Day 130 follow-up #2 — the inforgeable automation signal. This
			// internalMutation is the ONLY code path that writes `origin`;
			// it is unreachable from the public MCP surface (webhook-only).
			origin: "automation" as const,
			// Issue #1293 — the bound lookup key for findOpenReviewTasks /
			// closeReviewTasksForPr (`by_review_pr` index), stamped directly from
			// this call's own args rather than re-parsed from the title later.
			reviewPrRepoFullName: args.repoFullName,
			reviewPrNumber: args.prNumber,
		});
		// An explicit reviewer is the routed one (or its fallback) for an org that adopted
		// routing; judged on the STORED row, so an override is never a way around the route.
		if (args.assignedTo !== undefined) {
			await requireReviewOverrideRouted(
				ctx,
				"tasks:createOrUpdateReviewTask",
				args.repoFullName,
				insertedId,
			);
		}
		return insertedId;
	},
});

/**
 * closeReviewTasksForPr — closes every OPEN "[Review]" task matching
 * (repoFullName, prNumber). Called from convex/http.ts on `pull_request`
 * `closed`, REGARDLESS of whether the PR was merged: once the PR is closed,
 * there is nothing left to review either way (merged -> covered by the
 * separate Deploy-task flow; closed-without-merge -> review is moot).
 *
 * Keyed on the ROW's title-embedded PR link (repoFullName + prNumber),
 * NEVER on `createdBy`/`origin` — findOpenReviewTasks matches ANY row whose
 * title parses to this (repoFullName, prNumber) tuple, regardless of which
 * code path inserted it. This is what makes the close idempotent: rows
 * already "done" are excluded by findOpenReviewTasks (it only scans open
 * statuses through the `by_review_pr` index), so a webhook delivered twice
 * for the same PR finds zero matches on the second pass and changes nothing
 * (delta zero) — and a row a human already closed by hand stays closed for
 * the same reason.
 *
 * `mergeCommitSha` (optional) is appended to the completion note so the
 * merge commit is carried on the row without adding a new schema field.
 *
 * `taskId` (optional, issue #1293) — when the CALLER already knows the exact
 * row to close (reviewBacklogSweep's loop gets `_id` straight from
 * listReviewBacklogByLineage), pass it here to close that ONE row by direct
 * `ctx.db.get` instead of re-deriving it through findOpenReviewTasks. This is
 * what actually multiplied production's system-operations budget: the sweep
 * calls this mutation once PER BACKLOG ROW, and every one of those calls used
 * to re-run the full lookup from scratch. `repoFullName`/`prNumber` are still
 * required and are re-checked against the fetched row (by the stamped
 * reviewPrRepoFullName/reviewPrNumber fields when present, else by re-parsing
 * the title) before closing it, so a caller-supplied `taskId` can narrow but
 * never widen which row this call is allowed to close.
 */
export const closeReviewTasksForPr = internalMutation({
	args: {
		repoFullName: v.string(),
		prNumber: v.number(),
		completionNote: v.string(),
		mergeCommitSha: v.optional(v.string()),
		taskId: v.optional(v.id("tasks")),
	},
	returns: v.object({ closed: v.number() }),
	handler: async (ctx, args) => {
		const now = Date.now();
		let matches: Doc<"tasks">[];
		if (args.taskId !== undefined) {
			const row = await ctx.db.get(args.taskId);
			const linkMatches =
				row !== null &&
				(row.reviewPrRepoFullName !== undefined ||
				row.reviewPrNumber !== undefined
					? row.reviewPrRepoFullName === args.repoFullName &&
						row.reviewPrNumber === args.prNumber
					: parseReviewTitle(row.title)?.repoFullName === args.repoFullName &&
						parseReviewTitle(row.title)?.prNumber === args.prNumber);
			matches =
				row !== null &&
				linkMatches &&
				(REVIEW_OPEN_STATUSES as readonly string[]).includes(row.status)
					? [row]
					: [];
		} else {
			// Only the tasks of the organisation the repo's mapping names.
			const org = await mappingOrg(
				ctx,
				await mappingRowOfRepo(ctx, args.repoFullName),
			);
			matches =
				org === null
					? []
					: (
							await findOpenReviewTasks(ctx, args.repoFullName, args.prNumber)
						).filter((t) => isTaskOfOrg(t, org));
		}

		const note = args.mergeCommitSha
			? `${args.completionNote} (merge commit ${args.mergeCommitSha})`
			: args.completionNote;

		for (const t of matches) {
			const closedSegmentsOnClose = closeTrailingSegmentOnExit(
				t,
				t.status,
				"done",
				now,
			);
			await ctx.db.patch(t._id, {
				status: "done" as const,
				completionOutcome: t.completionOutcome ?? ("succeeded" as const),
				completedAt: now,
				updatedAt: now,
				queueRank: undefined,
				// A verdict a station already wrote is kept; the PR's end is added.
				completionNote: t.completionNote ? `${t.completionNote}\n${note}` : note,
				...(closedSegmentsOnClose !== undefined
					? { workSegments: closedSegmentsOnClose }
					: {}),
			});
		}

		return { closed: matches.length };
	},
});

/**
 * listReviewBacklogByLineage — backlog-sweep support query (task
 * k17bh19d6zzf73417j6a9623nn8dh8ek). Scans every OPEN review-tagged row and
 * splits it by lineage:
 *   - "automation": title parses as "[Review] <repo> PR #<n>: …"
 *     (createOrUpdateReviewTask's format) — carries a reliable PR link and
 *     CAN be closed by closeReviewTasksForPr once the PR's terminal state is
 *     known.
 *   - "bootstrap": isReviewTask (tags include "review" or a "[review]"
 *     title) but the title does NOT parse to a (repoFullName, prNumber)
 *     tuple — e.g. the IRP mission-template "Code Review" step
 *     (missionTemplates.ts), whose title is "[#<issueNumber>] T<i> — Code
 *     Review" and links only to a GitHub ISSUE (via missionId), never to a
 *     PR. These rows carry NO reliable PR link at all — a PR-terminal-state
 *     sweep cannot key on a link that does not exist for them. Their actual
 *     closer is `issueClosedSweepDb.cascadeCloseMission`, triggered when the
 *     linked GH ISSUE (not PR) closes.
 */
export const listReviewBacklogByLineage = internalQuery({
	args: {},
	returns: v.object({
		automation: v.array(
			// returns-projection: backlog-sweep identity row (id, title, parsed PR link) — the sweep closes by id and never reads the rest of the task document
			v.object({
				_id: v.id("tasks"),
				title: v.string(),
				repoFullName: v.string(),
				prNumber: v.number(),
			}),
		),
		bootstrapNoPrLink: v.array(
			// returns-projection: backlog-sweep identity row (id, title) for review tasks with no parseable PR link — reported for manual triage, the rest of the task document is not needed
			v.object({
				_id: v.id("tasks"),
				title: v.string(),
			}),
		),
	}),
	handler: async (ctx) => {
		const automation: { _id: Id<"tasks">; title: string; repoFullName: string; prNumber: number }[] = [];
		const bootstrapNoPrLink: { _id: Id<"tasks">; title: string }[] = [];

		for (const status of REVIEW_OPEN_STATUSES) {
			const batch = await ctx.db
				.query("tasks")
				.withIndex("by_status", (q) => q.eq("status", status))
				.collect();
			for (const t of batch) {
				const parsed = parseReviewTitle(t.title);
				if (parsed) {
					automation.push({
						_id: t._id,
						title: t.title,
						repoFullName: parsed.repoFullName,
						prNumber: parsed.prNumber,
					});
					continue;
				}
				if (isReviewTask(t) || t.tags?.includes("review")) {
					bootstrapNoPrLink.push({ _id: t._id, title: t.title });
				}
			}
		}

		return { automation, bootstrapNoPrLink };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Delivery-keyed mirrors for the GitHub webhook (idempotency per
// `x-github-delivery`). Each claims its (delivery, step) as the FIRST write and
// then runs the existing internal mutation as a NESTED mutation in the SAME
// transaction: claim and task commit together or not at all, so a throw after
// the claim rolls the claim back and a redelivery redoes exactly the work that
// never committed. A duplicate or concurrent redelivery gets null / "duplicate".
// ─────────────────────────────────────────────────────────────────────────────

export const createForWebhookDelivery = internalMutation({
	args: {
		...createTaskArgsValidator,
		mappingRepo: v.optional(v.string()),
		delivery: deliveryClaimValidator,
		// Create nothing when an open task already covers this issue;
		// `noticeStep` is then claimed too, so a redelivery sends no notice.
		unlessCovers: v.optional(
			v.object({ number: v.number(), url: v.string(), noticeStep: v.string() }),
		),
	},
	// null = this delivery step was already claimed; "covered" = see above.
	returns: v.union(v.id("tasks"), v.null(), v.literal("covered")),
	handler: async (ctx, rawArgs): Promise<Id<"tasks"> | null | "covered"> => {
		const { delivery, unlessCovers, ...args } = rawArgs;
		if (!(await claimDeliveryStep(ctx, delivery))) return null;
		if (
			unlessCovers !== undefined &&
			args.mappingRepo !== undefined &&
			(await issueAlreadyCovered(ctx, args.mappingRepo, unlessCovers))
		) {
			await claimDeliveryStep(ctx, { ...delivery, step: unlessCovers.noticeStep });
			return "covered" as const;
		}
		const id = await ctx.runMutation(internal.tasks.createForWebhook, args);
		afterDeliveryWork(delivery.deliveryId);
		return id;
	},
});

export const createOrUpdateReviewTaskDelivery = internalMutation({
	args: {
		delivery: deliveryClaimValidator,
		repoFullName: v.string(),
		prNumber: v.number(),
		prTitle: v.string(),
		description: v.optional(v.string()),
		assignedTo: v.optional(assigneeValidator),
		project: v.optional(v.string()),
		priority: priorityValidator,
		createdBy: creatorValidator,
		tags: v.optional(v.array(v.string())),
	},
	// null = REVIEWER_UNRESOLVED (as in createOrUpdateReviewTask);
	// "duplicate" = this delivery step was already claimed;
	// "off" = the repo's organisation has not switched review tasks on.
	returns: v.union(
		v.id("tasks"),
		v.null(),
		v.literal("duplicate"),
		v.literal("off"),
	),
	handler: async (
		ctx,
		rawArgs,
	): Promise<Id<"tasks"> | null | "duplicate" | "off"> => {
		const { delivery, ...args } = rawArgs;
		const row = await mappingRowOfRepo(ctx, args.repoFullName);
		const org = row === null ? null : await mappingOrg(ctx, row);
		if (org === null || !(await githubReviewTasksOn(ctx, org.clerkOrgId))) {
			return "off" as const;
		}
		if (!(await claimDeliveryStep(ctx, delivery))) return "duplicate" as const;
		const id = await ctx.runMutation(
			internal.tasks.createOrUpdateReviewTask,
			args,
		);
		afterDeliveryWork(delivery.deliveryId);
		return id;
	},
});
