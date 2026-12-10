import { sameOrg } from "@vantageos/cloud-identity";
import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { ROUTE_OVERRIDE_MIN } from "./codeWorkTask";
import { rbacDenied } from "./inboxReader";
import {
	type OrgKey,
	isRoutingAdopted,
	orgKeyOfRepo,
	orgKeyOfTenant,
	routeOfRow,
} from "./reviewRouting";

// ─────────────────────────────────────────────────────────────────────────────
// taskRouting — a task is assigned the way its organisation ROUTED the repository
// (mission k577f8ksjx5ec3gq9bggc1brqd8jwkbh, S2; task k1730d1b6wzwepjyyth266xq958jxfv0).
//
// Only an org that ADOPTED explicit routing (reviewRouting.isRoutingAdopted) is
// judged here; every other org keeps today's behaviour with no read of its table.
// The route is the judged org's own row (a row of another org, or of the fleet for
// a member, is ABSENT: no content leaks).
//
// WHO is compared by agent ID (R-53): the route row stores labels; they are
// resolved to agents-row IDs in the row's own org and compared with the
// assignee's ID. A label that names no agent there matches nobody.
// Refusals are RBAC_DENIED through `rbacDenied` (lib/inboxReader.ts), the one
// refusal constructor, with a typed `reason` and the route's own names in the text.
// ─────────────────────────────────────────────────────────────────────────────

// The same organisation, as the package decides it (permanent id first, label otherwise).
function inSameOrganisation(a: OrgKey | null, b: OrgKey | null): boolean {
	if (a === null || b === null) return false;
	return sameOrg(
		{ id: a.clerkOrgId, label: a.clerkOrgSlug },
		{ id: b.clerkOrgId, label: b.clerkOrgSlug },
	);
}

// The two titles a review task carries (case-insensitive tag, anything may follow):
//   `[REVIEW] PR #<n> <owner/name> — <scope>`   the sanctioned open-pr flow
//   `[Review] <owner/name> PR #<n>: <title>`     the webhook's own form
const REPO = String.raw`([\w.-]+/[\w.-]+)`;
const REVIEW_TITLE_REPOS = [
	new RegExp(String.raw`^\[review\]\s+PR\s+#\d+\s+${REPO}(?![\w./-])`, "i"),
	new RegExp(String.raw`^\[review\]\s+${REPO}\s+PR\s+#\d+`, "i"),
];

/** The repo a review task is about: the one passed, else the one its title names (either form). */
export function repoOfReviewTask(
	title: string,
	repo: string | undefined,
): string | undefined {
	if (repo !== undefined) return repo;
	for (const re of REVIEW_TITLE_REPOS) {
		const found = re.exec(title)?.[1];
		if (found !== undefined) return found;
	}
	return undefined;
}

const REVIEW_TITLE_PR_NUMBER = new RegExp(
	String.raw`^\[review\]\s+(?:PR\s+#(\d+)(?!\d)|${REPO}\s+PR\s+#(\d+)(?!\d))`,
	"i",
);

/** The PR number a review task's title names (either form), or undefined when it names none. */
export function prNumberOfReviewTask(title: string): number | undefined {
	const m = REVIEW_TITLE_PR_NUMBER.exec(title);
	const digits = m?.[1] ?? m?.[3];
	return digits === undefined ? undefined : parseInt(digits, 10);
}

type RoutedInput = {
	door: string;
	repo: string;
	taskId: Id<"tasks">;
	isReview: boolean;
	/** The org whose adoption and table decide (the verified org of the write, or the repo's own). */
	org: OrgKey | null;
	/** A recorded override reason: excuses ONLY the assignee comparison, never the repo's declaration. */
	overridden?: boolean;
	/** The assignment changes an EXISTING task (the update door), never a creation. */
	reassignment?: boolean;
};

/**
 * The route override a caller passes, validated: undefined when absent, the trimmed reason
 * when it carries ROUTE_OVERRIDE_MIN+ characters, INVALID_ROUTE_OVERRIDE otherwise.
 */
export function validRouteOverride(
	reason: string | undefined,
	door: string,
): string | undefined {
	if (reason === undefined) return undefined;
	const trimmed = reason.trim();
	if (trimmed.length < ROUTE_OVERRIDE_MIN) {
		throw new ConvexError(
			`INVALID_ROUTE_OVERRIDE: routeOverrideReason must be at least ${ROUTE_OVERRIDE_MIN} characters — ${JSON.stringify({ door })}`,
		);
	}
	return trimmed;
}

// The one judgement: adoption, the org's own row, then the assignee compared BY AGENT ID
// with the id(s) the route names. Both public doors below reach it; neither compares.
async function requireRouted(ctx: QueryCtx, input: RoutedInput): Promise<void> {
	if (!(await isRoutingAdopted(ctx, input.org))) return;
	const row = await ctx.db
		.query("githubRepoMapping")
		.withIndex("by_repo", (q) => q.eq("repo", input.repo))
		.unique();
	if (
		row === null ||
		!inSameOrganisation(input.org, await orgKeyOfRepo(ctx, input.repo, row))
	) {
		throw rbacDenied(
			input.door,
			"repo-not-declared",
			`repo "${input.repo}" has no routing entry in this organisation; declare the repo first (add_repo_mapping) with its owner and reviewer`,
		);
	}
	const route = routeOfRow(row);
	if (route.state === "absent") return; // unreachable: row is non-null
	if (route.state === "out-of-scope") {
		throw rbacDenied(
			input.door,
			"repo-out-of-scope",
			`repo "${input.repo}" is out of scope (${route.reason}); route it with the add_repo_mapping tool and an owner before a task can name it`,
		);
	}
	if (input.isReview && route.state === "unreviewed") {
		throw rbacDenied(
			input.door,
			"repo-has-no-reviewer",
			`repo "${input.repo}" is declared with no reviewer; add one with the add_repo_mapping tool before a review task can be assigned`,
		);
	}
	// A review task is assigned to the routed reviewer or its fallback. On a REASSIGNMENT of an
	// existing review task the repo's route owner is admitted too: the REVISE handoff returns the
	// task to its author. Never at creation: a delivery is never reviewed by its author
	// (lib/reviewRouting.ts).
	const routedIds =
		input.isReview && route.state === "routed"
			? [
					row.reviewerAgentId,
					row.fallbackReviewerAgentId,
					...(input.reassignment === true ? [row.orchestratorAgentId] : []),
				]
			: [row.orchestratorAgentId];
	if (routedIds.every((id) => id === undefined)) {
		throw rbacDenied(
			input.door,
			"route-has-no-agent-ids",
			`repo "${input.repo}" is declared without agent IDs; re-save it with the add_repo_mapping tool`,
		);
	}
	if (input.overridden === true) return;
	const stored = await ctx.db.get(input.taskId);
	if (
		stored === null ||
		stored.assignedToId === undefined ||
		!routedIds.includes(stored.assignedToId as never)
	) {
		throw rbacDenied(
			input.door,
			input.isReview ? "reviewer-not-routed" : "repo-routed-to-other-owner",
			input.isReview
				? `repo "${input.repo}" is routed to reviewer "${route.state === "routed" ? route.reviewer : ""}"; a review task is assigned to the routed reviewer`
				: `repo "${input.repo}" is routed to owner "${route.owner}"; a task naming it is assigned to that owner`,
		);
	}
}

/**
 * Refuses a task whose assignment contradicts the route its adopted org declared.
 *   repo absent from the org's table  -> repo-not-declared ("declare the repo first (add_repo_mapping)")
 *   a non-review task, assignee not the repo's owner -> repo-routed-to-other-owner
 *   a review task, assignee not the routed reviewer (or its fallback) -> reviewer-not-routed
 *     (on a reassignment of an existing review task the route OWNER is admitted as well, for the
 *     REVISE handoff back to the author; at creation the owner stays refused)
 *   a review task on a row naming no reviewer -> repo-has-no-reviewer
 * A no-op for an org that has not adopted routing, and when no repo is named.
 *
 * `tenant` / `clerkOrgId` are the VERIFIED org of the write (never arguments);
 * undefined tenant = a fleet row = the operator org.
 */
export async function requireTaskRoutedAsDeclared(
	ctx: QueryCtx,
	input: {
		door: string;
		repo: string | undefined;
		taskId: Id<"tasks">;
		isReview: boolean;
		tenant: string | undefined;
		clerkOrgId: string | undefined;
		/** The task is code work (convex/lib/codeWorkTask.ts): it must name its repo. */
		codeWork?: boolean;
		/** A validated route override (validRouteOverride): excuses the assignee comparison only. */
		overridden?: boolean;
		/** True from the update door only: an existing review task may be handed back to the route owner. */
		reassignment?: boolean;
	},
): Promise<void> {
	if (input.repo === undefined) {
		// An adopted org's review or code-work task must say which repository it is about:
		// without it the route cannot be judged, and silence would be a way around it.
		if (!input.isReview && input.codeWork !== true) return;
		const org = await orgKeyOfTenant(ctx, input.tenant, input.clerkOrgId);
		if (!(await isRoutingAdopted(ctx, org))) return;
		if (!input.isReview) {
			throw rbacDenied(
				input.door,
				"repo-required-for-code-work",
				"this task is code work (a PR reference, a branch, or a TESTS block with RED:/GREEN: lines) and names no repository; pass `repo` (owner/name)",
			);
		}
		throw rbacDenied(
			input.door,
			"review-repo-unresolved",
			"the repository of this review task cannot be derived; pass `repo` (owner/name) or title it `[REVIEW] PR #<n> <owner/name>`",
		);
	}
	await requireRouted(ctx, {
		door: input.door,
		repo: input.repo,
		taskId: input.taskId,
		isReview: input.isReview,
		org: await orgKeyOfTenant(ctx, input.tenant, input.clerkOrgId),
		overridden: input.overridden === true,
		reassignment: input.reassignment === true,
	});
}

/**
 * The review-task twin, for the webhook-driven door that has no caller scope: the
 * repo's own org decides adoption, and an explicit `assignedTo` must be the routed
 * reviewer or its fallback. Same codes, same texts.
 */
export async function requireReviewOverrideRouted(
	ctx: QueryCtx,
	door: string,
	repo: string,
	taskId: Id<"tasks">,
): Promise<void> {
	const row = await ctx.db
		.query("githubRepoMapping")
		.withIndex("by_repo", (q) => q.eq("repo", repo))
		.unique();
	await requireRouted(ctx, {
		door,
		repo,
		taskId,
		isReview: true,
		org: await orgKeyOfRepo(ctx, repo, row),
	});
}
