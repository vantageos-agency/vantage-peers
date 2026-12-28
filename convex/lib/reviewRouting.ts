import { sameOrg } from "@vantageos/cloud-identity";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { activeBindingForOwner, ownerOfRepo } from "../githubOwnerBinding";
import { actorIdResolver } from "./actorIds";
import { orgMappingLookups } from "./authOrgMapping";
import { findOperatorOrg } from "./operatorOrg";

// ─────────────────────────────────────────────────────────────────────────────
// reviewRouting — WHO reviews an automation review task is DATA.
// (doctrine: no-hardcoded-business-knowledge; task k17b5btg6cr9t9824tndte3w2s8fmzx1)
//
// Sources, in precedence order:
//   reviewer        githubRepoMapping.reviewer          (per-repo)
//                   taskClosureConfig "reviewerDefault"  (fleet default)
//                   (NO owner fallback: a delivery is never reviewed by its author)
//   fallback        githubRepoMapping.fallbackReviewer  (per-repo)
//                   taskClosureConfig "reviewerFallback" (fleet default)
//   stopped         taskClosureConfig "stoppedOrchestrators" (operator-maintained)
//
// PER-ORG ADOPTION (mission k577f8ksjx5ec3gq9bggc1brqd8jwkbh, S1). An org that has
// ADOPTED explicit routing is listed under taskClosureConfig REVIEW_ROUTING_ADOPTED_KEY
// (set by clientOrgMapping:setReviewRoutingAdopted). The flag is NOT in the org's
// `client_org_mapping.scopes`: that array is copied into every caller's authority.
// For that org's repositories the per-repo row is the ONLY source: an absent row, or
// a row with no reviewer, is REVIEWER_UNRESOLVED and the fleet defaults are never
// read. A NON-adopted org (every org today) keeps the precedence above unchanged.
// The org of a repo is derived, never passed: its row's stamp; an unstamped fleet
// row is the operator org's; for a repo with no row, the active owner binding of
// the repo's GitHub owner. A repo that no org can be derived for is nobody's and
// keeps the fleet default.
//   coordinators    taskClosureConfig "reviewCoordinators"   (who may reassign a
//                                                         system review task)
//
// LIVENESS: no explicit stopped/active flag exists server-side. `profiles` carries
// only `dynamic.lastSeen`, which cannot tell "stopped on the operator's order" from
// "idle overnight", so it is NOT used. A station is stopped iff its name is listed
// under the `stoppedOrchestrators` key. taskClosureConfig is the existing
// key/value config table (value: string[]); no schema addition for fleet defaults.
// ─────────────────────────────────────────────────────────────────────────────

export const REVIEWER_DEFAULT_KEY = "reviewerDefault";
export const REVIEWER_FALLBACK_KEY = "reviewerFallback";
export const STOPPED_ORCHESTRATORS_KEY = "stoppedOrchestrators";
export const REVIEW_COORDINATORS_KEY = "reviewCoordinators";
export const AUTOMATION_TASK_CANCELLERS_KEY = "automationTaskCancellers";

const norm = (s: string): string => s.trim().toLowerCase();

export async function readConfigList(
	ctx: QueryCtx,
	key: string,
): Promise<string[]> {
	const row = await ctx.db
		.query("taskClosureConfig")
		.withIndex("by_key", (q) => q.eq("key", key))
		.unique();
	return row === null ? [] : row.value.map(norm).filter((s) => s.length > 0);
}

async function readConfigOne(
	ctx: QueryCtx,
	key: string,
): Promise<string | null> {
	const list = await readConfigList(ctx, key);
	return list.length > 0 ? list[0] : null;
}

async function mappingFor(ctx: QueryCtx, repo: string) {
	return await ctx.db
		.query("githubRepoMapping")
		.withIndex("by_repo", (q) => q.eq("repo", repo))
		.unique();
}

export const REVIEWER_UNRESOLVED = "REVIEWER_UNRESOLVED";

/**
 * The adoption list: taskClosureConfig key whose value names the adopting orgs.
 * Plain configuration, never part of a grant. It only ever NARROWS what an org is
 * served (no fleet default). Entries are `id:<clerkOrgId>` (the permanent id) or,
 * only for a mapping row that holds no id, `slug:<clerkOrgSlug>`. Read RAW (not
 * through `readConfigList`, which lower-cases): a Clerk org id is case-sensitive.
 */
export const REVIEW_ROUTING_ADOPTED_KEY = "reviewRoutingAdoptedOrgs";

type RepoMappingRow = Doc<"githubRepoMapping">;

/**
 * An organisation as the adoption list names it: its permanent id when it has
 * one, and its slug label (the legacy key of an id-less mapping). No mapping row
 * is read to build one from a verified scope or from the operator org.
 */
export type OrgKey = { clerkOrgId?: string; clerkOrgSlug: string };

/** The list entry that names this org: its permanent id when it has one, else its slug. */
export function adoptionEntryOf(org: OrgKey): string {
	return org.clerkOrgId !== undefined
		? `id:${org.clerkOrgId}`
		: `slug:${org.clerkOrgSlug}`;
}

export async function readAdoptedOrgs(ctx: QueryCtx): Promise<string[]> {
	const row = await ctx.db
		.query("taskClosureConfig")
		.withIndex("by_key", (q) => q.eq("key", REVIEW_ROUTING_ADOPTED_KEY))
		.unique();
	return row === null ? [] : row.value;
}

export async function isRoutingAdopted(
	ctx: QueryCtx,
	org: OrgKey | null,
): Promise<boolean> {
	// Deliberately NOT gated on the org's `isActive`: a disabled org that adopted
	// explicit routing must not start reaching the fleet default.
	if (org === null) return false;
	// EITHER form names the org: an org adopted by slug before its mapping gained a
	// permanent id must not lose adoption when the id is stamped (the writer
	// `rewriteAdoptionKey` also migrates the entry; this reader is the net).
	const adopted = await readAdoptedOrgs(ctx);
	return (
		adopted.includes(`slug:${org.clerkOrgSlug}`) ||
		(org.clerkOrgId !== undefined && adopted.includes(`id:${org.clerkOrgId}`))
	);
}

/**
 * Organisations whose pull requests create a review task (and the reviewer's
 * message): entries `id:<permanent org ID>`. Off for every org not listed. Set by
 * clientOrgMapping:setGithubReviewTasks, read at the time of each event.
 */
export const GITHUB_REVIEW_TASKS_KEY = "githubReviewTaskOrgs";

export async function githubReviewTasksOn(
	ctx: QueryCtx,
	clerkOrgId: string | undefined,
): Promise<boolean> {
	if (clerkOrgId === undefined) return false;
	const row = await ctx.db
		.query("taskClosureConfig")
		.withIndex("by_key", (q) => q.eq("key", GITHUB_REVIEW_TASKS_KEY))
		.unique();
	return row?.value.includes(`id:${clerkOrgId}`) === true;
}

/**
 * The ONE writer that follows an identifier change of a mapping row. The org's
 * entry in each per-org list (routing adoption, GitHub review tasks), whichever
 * form it holds now (`slug:<clerkOrgSlug>`, or `id:<previousId>`), becomes
 * `id:<newId>`, in the caller's own transaction, and the list then holds exactly
 * one entry for the org. A list the org is not in is left alone. Every door that
 * changes a mapping row's clerkOrgId calls it: clientOrgMapping:setClerkOrgId
 * and migrations/restamp_clerk_ids (table client_org_mapping). No door changes a
 * mapping's clerkOrgSlug.
 */
export async function rewriteAdoptionKey(
	ctx: MutationCtx,
	org: { clerkOrgSlug: string; previousClerkOrgId: string | undefined },
	newClerkOrgId: string,
): Promise<void> {
	const idEntry = `id:${newClerkOrgId}`;
	const old = new Set([`slug:${org.clerkOrgSlug}`, idEntry]);
	if (org.previousClerkOrgId !== undefined) old.add(`id:${org.previousClerkOrgId}`);
	for (const key of [REVIEW_ROUTING_ADOPTED_KEY, GITHUB_REVIEW_TASKS_KEY]) {
		const config = await ctx.db
			.query("taskClosureConfig")
			.withIndex("by_key", (q) => q.eq("key", key))
			.unique();
		if (config === null || !config.value.some((e) => old.has(e))) continue;
		const rest = config.value.filter((e) => !old.has(e));
		await ctx.db.patch(config._id, {
			value: [...rest, idEntry],
			updatedAt: Date.now(),
		});
	}
}

/** The ONE active operator org, as the package settles it (never guessed), or null. */
async function operatorKey(ctx: QueryCtx): Promise<OrgKey | null> {
	const op = await findOperatorOrg(ctx.db);
	if (op.kind !== "one") return null;
	return {
		clerkOrgSlug: op.slug,
		...(op.clerkOrgId !== undefined ? { clerkOrgId: op.clerkOrgId } : {}),
	};
}

/**
 * The org a WRITE of a new row by `tenant` belongs to. `tenant` and `clerkOrgId`
 * are the writer's own VERIFIED scope (never an argument); undefined tenant = a
 * fleet row = the operator org. No mapping row is read for a member.
 */
export async function orgKeyOfTenant(
	ctx: QueryCtx,
	tenant: string | undefined,
	clerkOrgId: string | undefined,
): Promise<OrgKey | null> {
	if (tenant === undefined) return await operatorKey(ctx);
	return {
		clerkOrgSlug: tenant,
		...(clerkOrgId !== undefined ? { clerkOrgId } : {}),
	};
}

/**
 * The org a repository belongs to, derived from data and never passed: its row's
 * stamp; an unstamped (fleet) row is the operator org's; a repo with no row
 * belongs to the org its GitHub owner is actively bound to. null = no org can be
 * derived.
 */
export async function orgKeyOfRepo(
	ctx: QueryCtx,
	repo: string,
	row: RepoMappingRow | null,
): Promise<OrgKey | null> {
	if (row !== null) {
		if (row.clerkOrgId !== undefined || row.orgId !== undefined) {
			return await orgKeyOfStamp(ctx, row.clerkOrgId, row.orgId);
		}
		return await operatorKey(ctx);
	}
	const owner = ownerOfRepo(repo);
	if (owner === null) return null;
	const binding = await activeBindingForOwner(ctx, owner);
	if (binding === null) return null;
	return await orgKeyOfStamp(ctx, binding.clerkOrgId, binding.orgId);
}

function inSameOrg(a: OrgKey | null, b: OrgKey): boolean {
	return a !== null && sameOrg(
		{ id: a.clerkOrgId, label: a.clerkOrgSlug },
		{ id: b.clerkOrgId, label: b.clerkOrgSlug },
	);
}

/**
 * The org a stamp (permanent id + slug label) names, settled through the
 * package's own lookup adapters (`orgMappingLookups`): by id first, and by label
 * ONLY for the legacy id-less stamp or an id that lags the mapping's own while an
 * identifier change (setClerkOrgId replace, restamp_clerk_ids) is still being
 * propagated to the stamped tables. Losing the org in that window would reopen the
 * fleet default for an adopted org. This only ever decides ADOPTION (a
 * narrowing); it grants nothing. A stamp no mapping answers for stands as its own
 * key, so an entry naming it still holds.
 */
async function orgKeyOfStamp(
	ctx: QueryCtx,
	clerkOrgId: string | undefined,
	label: string | undefined,
): Promise<OrgKey | null> {
	const lookups = orgMappingLookups(ctx);
	if (clerkOrgId !== undefined) {
		const byId = await lookups.orgById(clerkOrgId);
		if (byId) {
			return {
				clerkOrgSlug: byId.label,
				...(typeof byId.id === "string" ? { clerkOrgId: byId.id } : {}),
			};
		}
	}
	if (label !== undefined) {
		const byLabel = await lookups.orgByLabel(label);
		if (byLabel) {
			return {
				clerkOrgSlug: byLabel.label,
				...(typeof byLabel.id === "string" ? { clerkOrgId: byLabel.id } : {}),
			};
		}
		return {
			clerkOrgSlug: label,
			...(clerkOrgId !== undefined ? { clerkOrgId } : {}),
		};
	}
	return null;
}

export type RepoRoute =
	| {
			state: "routed";
			owner: string;
			reviewer: string;
			fallbackReviewer?: string;
			ownerAgentId?: Id<"agents">;
			reviewerAgentId?: Id<"agents">;
			fallbackReviewerAgentId?: Id<"agents">;
	  }
	| { state: "unreviewed"; owner: string; ownerAgentId?: Id<"agents"> }
	| { state: "out-of-scope"; reason: string }
	| { state: "absent" };

/** The route a row states. A row naming no reviewer is `unreviewed`, never defaulted. */
export function routeOfRow(row: RepoMappingRow | null): RepoRoute {
	if (row === null) return { state: "absent" };
	// A row with no orchestrator is out of scope (the only legal shape without one).
	if (row.outOfScope !== undefined || row.orchestrator === undefined) {
		return { state: "out-of-scope", reason: row.outOfScope?.reason ?? "" };
	}
	const ownerId =
		row.orchestratorAgentId !== undefined ? { ownerAgentId: row.orchestratorAgentId } : {};
	if (row.reviewer === undefined) {
		return { state: "unreviewed", owner: row.orchestrator, ...ownerId };
	}
	return {
		state: "routed",
		owner: row.orchestrator,
		reviewer: row.reviewer,
		...(row.fallbackReviewer !== undefined
			? { fallbackReviewer: row.fallbackReviewer }
			: {}),
		...ownerId,
		...(row.reviewerAgentId !== undefined ? { reviewerAgentId: row.reviewerAgentId } : {}),
		...(row.fallbackReviewerAgentId !== undefined
			? { fallbackReviewerAgentId: row.fallbackReviewerAgentId }
			: {}),
	};
}

export type ResolvedReviewer = {
	/** Who the task goes to; null exactly when `unresolved`. */
	assignee: string | null;
	/** True when no usable reviewer exists: nothing configured, or the resolved
	 *  reviewer is the repo's own orchestrator (the author). Code: REVIEWER_UNRESOLVED. */
	unresolved: boolean;
	/** The configured primary, before liveness. */
	reviewer: string | null;
	fallback: string | null;
	usedFallback: boolean;
	/** True when the repo's org adopted explicit routing: no fleet default was read. */
	adopted: boolean;
};

export async function resolveReviewer(
	ctx: QueryCtx,
	repo: string,
): Promise<ResolvedReviewer> {
	const mapping = await mappingFor(ctx, repo);
	const adopted = await isRoutingAdopted(
		ctx,
		await orgKeyOfRepo(ctx, repo, mapping),
	);
	// ADOPTED: the row is the only source. NOT adopted: the row, else the fleet default.
	const reviewerRaw = adopted
		? (mapping?.reviewer ?? null)
		: (mapping?.reviewer ?? (await readConfigOne(ctx, REVIEWER_DEFAULT_KEY)));
	const reviewer = reviewerRaw === null ? null : norm(reviewerRaw);
	const owner =
		mapping === null || mapping.orchestrator === undefined ? null : norm(mapping.orchestrator);
	const fallbackRaw = adopted
		? (mapping?.fallbackReviewer ?? null)
		: (mapping?.fallbackReviewer ??
			(await readConfigOne(ctx, REVIEWER_FALLBACK_KEY)));
	const fallback = fallbackRaw === null ? null : norm(fallbackRaw);
	const stopped = new Set(await readConfigList(ctx, STOPPED_ORCHESTRATORS_KEY));

	const usedFallback =
		reviewer !== null &&
		stopped.has(reviewer) &&
		fallback !== null &&
		!stopped.has(fallback);
	const picked = usedFallback ? fallback : reviewer;
	// Author and reviewer are one agent when the row's agent IDs say so, whatever
	// their labels; only a row (or a fleet default) holding no ID compares labels.
	const ownerId = mapping?.orchestratorAgentId;
	const pickedId = usedFallback ? mapping?.fallbackReviewerAgentId : mapping?.reviewerAgentId;
	const isAuthor =
		ownerId !== undefined && pickedId !== undefined ? pickedId === ownerId : picked === owner;
	if (picked === null || isAuthor) {
		return { assignee: null, unresolved: true, reviewer, fallback, usedFallback, adopted };
	}
	return { assignee: picked, unresolved: false, reviewer, fallback, usedFallback, adopted };
}

/**
 * The reviewers whose approval is accepted for a repo: the configured
 * reviewer, its fallback, and the fleet defaults. Empty when nothing is
 * configured — callers must treat empty as REFUSE (fail closed).
 */
export async function acceptedReviewers(
	ctx: QueryCtx,
	repo: string | undefined,
): Promise<string[]> {
	const out = new Set<string>();
	const mapping = repo === undefined ? null : await mappingFor(ctx, repo);
	// An adopted org's approvers are its own row's only: the fleet defaults are
	// not accepted for its repositories either.
	const adopted =
		repo !== undefined &&
		(await isRoutingAdopted(ctx, await orgKeyOfRepo(ctx, repo, mapping)));
	if (!adopted) {
		for (const key of [REVIEWER_DEFAULT_KEY, REVIEWER_FALLBACK_KEY]) {
			for (const name of await readConfigList(ctx, key)) out.add(name);
		}
	}
	if (repo !== undefined) {
		if (mapping?.reviewer) out.add(norm(mapping.reviewer));
		if (mapping?.fallbackReviewer) out.add(norm(mapping.fallbackReviewer));
	}
	return [...out];
}

/** The repo's own orchestrator (the author side), lower-cased; null if unmapped. */
export async function repoOwner(
	ctx: QueryCtx,
	repo: string | undefined,
): Promise<string | null> {
	if (repo === undefined) return null;
	const mapping = await mappingFor(ctx, repo);
	return mapping === null || mapping.orchestrator === undefined
		? null
		: norm(mapping.orchestrator);
}

/** Coordinator channels from data; empty when none configured. */
export async function reviewCoordinators(ctx: QueryCtx): Promise<string[]> {
	return await readConfigList(ctx, REVIEW_COORDINATORS_KEY);
}

/**
 * May the agent `callerAgentId` reassign a system-created review task? The
 * caller is an agents-row ID (the verified actor's), never a label: a label is
 * held by an agent of every organisation, an ID by one.
 *   - the repo's owner: the agent ID the mapping row stores; a legacy row that
 *     stores only a label names the agent that label has in the ROW'S OWN
 *     organisation (the operator org for a fleet row).
 *   - a coordinator: an agent of the operator organisation the operator-
 *     maintained list (taskClosureConfig "reviewCoordinators") names.
 * An unknown, inactive or absent caller is refused. Fail closed: no coordinator
 * configured and no repo owner -> false.
 */
export async function mayReassignReviewTask(
	ctx: QueryCtx,
	callerAgentId: string | undefined,
	repo: string | undefined,
): Promise<boolean> {
	const id =
		callerAgentId === undefined ? null : ctx.db.normalizeId("agents", callerAgentId);
	if (id === null) return false;
	const caller = await ctx.db.get(id);
	if (caller === null || !caller.isActive) return false;
	const operator = await operatorKey(ctx);
	if (
		operator !== null &&
		// An agent row written before rows carried the permanent ID names its
		// organisation by label; the package's own lookups settle it (orgKeyOfStamp).
		inSameOrg(await orgKeyOfStamp(ctx, caller.clerkOrgId, caller.orgSlug), operator) &&
		(await readConfigList(ctx, REVIEW_COORDINATORS_KEY)).includes(norm(caller.name))
	) {
		return true;
	}
	if (repo === undefined) return false;
	const mapping = await mappingFor(ctx, repo);
	if (mapping === null) return false;
	if (mapping.orchestratorAgentId !== undefined) {
		return mapping.orchestratorAgentId === caller._id;
	}
	if (mapping.orchestrator === undefined) return false;
	const org = await orgKeyOfRepo(ctx, repo, mapping);
	if (org === null) return false;
	const ownerId = await actorIdResolver(
		ctx,
		org.clerkOrgSlug,
		org.clerkOrgId,
	)(mapping.orchestrator);
	return ownerId === caller._id;
}

/**
 * Is `origin` an automation-minted task? `origin` is written only by internal
 * webhook mutations, never accepted as an argument on a public one.
 */
export function isAutomationOrigin(origin: string | undefined): boolean {
	return origin === "automation" || origin === "automation-webhook";
}

/**
 * May `caller` cancel an automation-created task it did not create? Only a
 * caller listed (data) under taskClosureConfig "automationTaskCancellers".
 * Key absent, empty or unreadable -> false (fail closed).
 */
export async function mayCancelAutomationTask(
	ctx: QueryCtx,
	caller: string,
): Promise<boolean> {
	return (await readConfigList(ctx, AUTOMATION_TASK_CANCELLERS_KEY)).includes(
		norm(caller),
	);
}

export const TASK_CANCEL_COORDINATORS_KEY = "taskCancelCoordinators";

// "done" is admitted so that CANNOT_CANCEL_DONE answers it; that refusal comes
// before any write. "cancelled" and "failed" keep the reason they already carry.
const COORDINATOR_CANCEL_STATUSES: ReadonlySet<string> = new Set([
	"todo",
	"in_progress",
	"review",
	"blocked",
	"parked",
	"done",
]);

/**
 * The organisation `callerAgentId` coordinates task cancels in, or null. The
 * caller must be PROVEN by that ID (the door's duty). Listed means the exact
 * agent ID under taskClosureConfig TASK_CANCEL_COORDINATORS_KEY (read raw, never
 * lower-cased, never a name), on an active agents row that carries its org.
 */
export async function cancelCoordinatorOrg(
	ctx: QueryCtx,
	callerAgentId: string | undefined,
): Promise<string | null> {
	const id =
		callerAgentId === undefined
			? null
			: ctx.db.normalizeId("agents", callerAgentId);
	if (id === null) return null;
	const config = await ctx.db
		.query("taskClosureConfig")
		.withIndex("by_key", (q) => q.eq("key", TASK_CANCEL_COORDINATORS_KEY))
		.unique();
	if (!config?.value.includes(id)) return null;
	const agent = await ctx.db.get(id);
	if (agent === null || !agent.isActive) return null;
	return agent.clerkOrgId ?? null;
}

/** May that coordinator cancel this task: its own organisation, by ID, and still open. */
export function coordinatorMayCancel(
	coordinatorOrgId: string | null,
	task: { status: string; clerkOrgId?: string },
): boolean {
	return (
		coordinatorOrgId !== null &&
		COORDINATOR_CANCEL_STATUSES.has(task.status) &&
		task.clerkOrgId !== undefined &&
		sameOrg({ id: task.clerkOrgId }, { id: coordinatorOrgId })
	);
}
