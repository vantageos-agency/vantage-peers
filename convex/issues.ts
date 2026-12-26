import { clerkOrgIdForSlug, ORG_ID_COLUMNS, requireOrgStamp } from "./lib/orgClerkId";
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
// convex-strict-mode-doc-type-import-needed-when-refactoring-list-query-from-early-return-to-accumulator-post-filter
import type { Doc } from "./_generated/dataModel";
import {
	internalMutation,
	internalQuery,
	type QueryCtx,
} from "./_generated/server";
import { mappingIsProven } from "./githubOwnerBinding";
import {
	requireResolvedCaller,
	verifiedActorValidator,
	withOrgScope,
} from "./lib/auth";
import { appendCommit, normaliseCommitSha } from "./lib/commitSha";
import { requireFleetDoor, scopeWithFleetStanding } from "./lib/fleetStanding";
import { mutation, query } from "./lib/functions";
import {
	FLEET_ONLY_REFUSAL,
	resolveVerifiedOrgScope,
	verifiedOrgValidator,
} from "./lib/verifiedOrg";
import { requireClaimedCaller } from "./lib/taskDoorClaim";

// ─────────────────────────────────────────────────────────────────────────────
// Auth — fleet-internal surface, no per-org owner field
// (.claude/rules/authority-attached-to-anonymous-object.md)
//
// The `issues` table tracks GitHub issues across the WHOLE fleet — it has no
// `orgId`/owner field, and no client_org_mapping `scopes` entry exists for
// "manage fleet github issues". The mutations below used to take NO
// identity check at all; any caller holding the deployment URL could mutate
// fleet issue-tracking state. There is no legitimate non-master authority
// for this data, so the closure is MASTER-ONLY: resolve the verified caller
// via `withOrgScope` (same join every other fixed site in this repo uses),
// then refuse anyone who is not the verified master / recognised
// service-account identity — mirrors `convex/orgRoster.ts`'s
// `getForAccessToken` (the same "master-only, no org-scope fallback"
// idiom for a fleet-internal, non-multi-tenant surface).
// ─────────────────────────────────────────────────────────────────────────────

async function requireMasterScope(ctx: Parameters<typeof withOrgScope>[0]) {
	const scope = await withOrgScope(ctx);
	const standing = await scopeWithFleetStanding(ctx, scope, "issues:write");
	if (!standing.isMaster) {
		throw new ConvexError(
			"RBAC_DENIED: this mutation requires master or service-account scope " +
				"— fleet github-issue tracking has no org-scoped write authority.",
		);
	}
}

// getStats aggregates counts across the whole issues table (or a project
// slice of it); 1000 is a bounded scan ceiling for that small, fleet-wide
// table, not an expected true total.
const ISSUES_STATS_SCAN_CAP = 1000;

// ─────────────────────────────────────────────────────────────────────────────
// Shared validators
// ─────────────────────────────────────────────────────────────────────────────

const issueStatusValidator = v.union(
	v.literal("open"),
	v.literal("in_progress"),
	v.literal("fixed"),
	v.literal("verified"),
	v.literal("closed"),
);

const issuePriorityValidator = v.union(
	v.literal("urgent"),
	v.literal("high"),
	v.literal("medium"),
	v.literal("low"),
);

// ─────────────────────────────────────────────────────────────────────────────
// Helper: derive priority from GitHub labels (case-insensitive)
// ─────────────────────────────────────────────────────────────────────────────

function derivePriority(
	labels: string[],
): "urgent" | "high" | "medium" | "low" {
	const lower = labels.map((l) => l.toLowerCase());
	if (
		lower.some(
			(l) => l.includes("p0") || l.includes("urgent") || l.includes("critical"),
		)
	) {
		return "urgent";
	}
	if (
		lower.some(
			(l) => l.includes("p1") || l.includes("high") || l.includes("important"),
		)
	) {
		return "high";
	}
	if (lower.some((l) => l.includes("p2") || l.includes("medium"))) {
		return "medium";
	}
	return "low";
}

// ─────────────────────────────────────────────────────────────────────────────
// upsertFromGitHub — upsert by repo+issueNumber
//
// INTERNAL — the only enumerated caller is convex/http.ts's `/github/webhook`
// httpAction, which verifies the GitHub HMAC signature itself
// (GITHUB_WEBHOOK_SECRET) and then calls this via `ctx.runMutation`; that
// httpAction presents no Clerk identity to Convex, so a `ctx.auth`-based
// guard would refuse the ONLY legitimate caller. Converting to
// internalMutation (never internalMutation has no ctx.auth check to write:
// it is unreachable from the public Convex API at all) closes the
// "any anonymous caller with the deployment URL" hole without touching the
// webhook's own HMAC verification.
// ─────────────────────────────────────────────────────────────────────────────

export const upsertFromGitHub = internalMutation({
	args: {
		repo: v.string(),
		issueNumber: v.number(),
		title: v.string(),
		body: v.string(),
		htmlUrl: v.string(),
		labels: v.array(v.string()),
		status: issueStatusValidator,
		githubCreatedAt: v.number(),
		githubUpdatedAt: v.number(),
	},
	handler: async (ctx, args): Promise<string> => {
		// Truncate body to 2000 chars
		const body = args.body.slice(0, 2000);

		// Get assignedOrchestrator + project from repo mapping
		const mapping = await ctx.runQuery(
			internal.githubRepoMapping.getByRepoInternal,
			{
				repo: args.repo,
			},
		);
		// An org-owned mapping whose GitHub-owner binding is no longer active does
		// not route. The webhook gates earlier; this is the defence in depth.
		if (mapping !== null && !(await mappingIsProven(ctx, mapping))) {
			throw new ConvexError(
				`MAPPING_UNPROVEN: repo "${args.repo}" is mapped to an org whose GitHub owner binding is not active — ${JSON.stringify({ repo: args.repo })}`,
			);
		}
		const assignedOrchestrator: string = mapping?.orchestrator ?? "sigma";
		const project: string = mapping?.project ?? args.repo;
		// TENANT: the issue belongs to whoever owns the repo's mapping row —
		// copied from the server's own row, never from the webhook payload.
		// A mapping naming an org by slug needs its permanent ID: without one the
		// event is refused (the webhook answers 500 and nothing is written).
		const mappedStamp = requireOrgStamp(ORG_ID_COLUMNS, mapping?.orgId, mapping?.clerkOrgId ?? (await clerkOrgIdForSlug(ctx, mapping?.orgId)), "issues:upsertFromGitHub");

		// Derive priority from labels
		const priority = derivePriority(args.labels);

		// Check if issue already exists
		const existing = await ctx.db
			.query("issues")
			.withIndex("by_repo_number", (q) =>
				q.eq("repo", args.repo).eq("issueNumber", args.issueNumber),
			)
			.unique();

		if (existing) {
			await ctx.db.patch(existing._id, {
				title: args.title,
				body,
				htmlUrl: args.htmlUrl,
				labels: args.labels,
				status: args.status,
				priority,
				assignedOrchestrator,
				project,
				// An event never clears a stamp: a mapping naming no org leaves the
				// row's own columns, and an ID alone never lands beside another slug.
				...(existing.orgId !== undefined && mapping?.orgId === undefined
					? {}
					: mappedStamp),
				githubUpdatedAt: args.githubUpdatedAt,
			});
			return existing._id;
		}

		return await ctx.db.insert("issues", {
			repo: args.repo,
			issueNumber: args.issueNumber,
			title: args.title,
			body,
			htmlUrl: args.htmlUrl,
			labels: args.labels,
			status: args.status,
			priority,
			assignedOrchestrator,
			project,
			...mappedStamp,
			githubCreatedAt: args.githubCreatedAt,
			githubUpdatedAt: args.githubUpdatedAt,
		});
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// updateStatus — update issue status by repo+issueNumber
// ─────────────────────────────────────────────────────────────────────────────

export const updateStatus = mutation({
	args: {
		repo: v.string(),
		issueNumber: v.number(),
		status: issueStatusValidator,
	},
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("issues:updateStatus", …) at mcp-server/src/tools.ts:8354 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireMasterScope(ctx);
		const existing = await ctx.db
			.query("issues")
			.withIndex("by_repo_number", (q) =>
				q.eq("repo", args.repo).eq("issueNumber", args.issueNumber),
			)
			.unique();
		if (!existing)
			throw new Error(`Issue ${args.repo}#${args.issueNumber} not found`);
		await ctx.db.patch(existing._id, { status: args.status });
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// linkCommit — append a commit SHA to fixCommits, set fixedBy + fixedAt
// ─────────────────────────────────────────────────────────────────────────────

export const linkCommit = mutation({
	args: {
		repo: v.string(),
		issueNumber: v.number(),
		commitSha: v.string(),
		fixedBy: v.string(),
	},
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("issues:linkCommit", …) at mcp-server/src/tools.ts:8406 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireMasterScope(ctx);
		const incoming = normaliseCommitSha(args.commitSha);
		if (incoming === null) {
			throw new ConvexError(
				`INVALID_COMMIT_SHA: a commit SHA is 7-40 hex characters — ${JSON.stringify(
					{
						door: "issues:linkCommit",
						reason: "not-7-to-40-hex",
					},
				)}`,
			);
		}
		const existing = await ctx.db
			.query("issues")
			.withIndex("by_repo_number", (q) =>
				q.eq("repo", args.repo).eq("issueNumber", args.issueNumber),
			)
			.unique();
		if (!existing)
			throw new Error(`Issue ${args.repo}#${args.issueNumber} not found`);
		// Same commit = convex/lib/commitSha.ts (trimmed, lowercased, prefix only between
		// values of >= 7 chars). A repeat is skipped, not appended; fixedBy / fixedAt are
		// still refreshed. A value that is not 7-40 hex is refused, never matched loosely.
		const fixCommits = appendCommit(existing.fixCommits ?? [], incoming);
		await ctx.db.patch(existing._id, {
			fixCommits,
			fixedBy: args.fixedBy,
			fixedAt: Date.now(),
		});
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// linkTask — append a taskId to linkedTaskIds
//
// INTERNAL — zero callers enumerated anywhere in mcp-server/ or
// vantage-peers-dashboard (grepped both; no `link_task`-shaped MCP tool
// exists and no other convex/ function calls it). No external caller needs
// this surface today, so it is converted to internalMutation rather than
// guarded — the safer closure when nothing is proven to depend on public
// reachability.
// ─────────────────────────────────────────────────────────────────────────────

export const linkTask = internalMutation({
	args: {
		repo: v.string(),
		issueNumber: v.number(),
		taskId: v.string(),
	},
	handler: async (ctx, args) => {
		const existing = await ctx.db
			.query("issues")
			.withIndex("by_repo_number", (q) =>
				q.eq("repo", args.repo).eq("issueNumber", args.issueNumber),
			)
			.unique();
		if (!existing)
			throw new Error(`Issue ${args.repo}#${args.issueNumber} not found`);
		const linkedTaskIds = [...(existing.linkedTaskIds ?? []), args.taskId];
		await ctx.db.patch(existing._id, { linkedTaskIds });
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// verify — set verifiedBy + verifiedAt, change status to "verified"
// ─────────────────────────────────────────────────────────────────────────────

export const verify = mutation({
	args: {
		repo: v.string(),
		issueNumber: v.number(),
		verifiedBy: v.string(),
	},
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("issues:verify", …) at mcp-server/src/tools.ts:8458 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireMasterScope(ctx);
		const existing = await ctx.db
			.query("issues")
			.withIndex("by_repo_number", (q) =>
				q.eq("repo", args.repo).eq("issueNumber", args.issueNumber),
			)
			.unique();
		if (!existing)
			throw new Error(`Issue ${args.repo}#${args.issueNumber} not found`);
		await ctx.db.patch(existing._id, {
			status: "verified",
			verifiedBy: args.verifiedBy,
			verifiedAt: Date.now(),
		});
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// close — set status to "closed"
//
// INTERNAL — zero callers enumerated anywhere in mcp-server/ or
// vantage-peers-dashboard (grepped both; no MCP tool wraps `issues:close`).
// Converted to internalMutation for the same reason as linkTask above.
// ─────────────────────────────────────────────────────────────────────────────

export const close = internalMutation({
	args: {
		repo: v.string(),
		issueNumber: v.number(),
	},
	handler: async (ctx, args) => {
		const existing = await ctx.db
			.query("issues")
			.withIndex("by_repo_number", (q) =>
				q.eq("repo", args.repo).eq("issueNumber", args.issueNumber),
			)
			.unique();
		if (!existing)
			throw new Error(`Issue ${args.repo}#${args.issueNumber} not found`);
		await ctx.db.patch(existing._id, { status: "closed" });
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// getByRepoNumber — fetch a single issue by repo+issueNumber
// ─────────────────────────────────────────────────────────────────────────────

export const getByRepoNumber = query({
	args: {
		repo: v.string(),
		issueNumber: v.number(),
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer (convex/lib/verifiedOrg.ts). `issues` is the
		// fleet's own table: a claim naming a client organisation is refused as
		// that organisation's member is (RBAC_DENIED not-fleet-master). Absent =
		// unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	handler: async (ctx, args) => {
		// S-35: fleet-master-only door — no per-tenant rows; nothing to scope inside the read.
		// GATE — fleet master only, resolved BEFORE any row is read. `issues`
		// carries no orgId/tenant column (fleet-internal), so there is no per-org
		// slice to scope a member to: serving any member would serve every
		// tenant's rows. Same helper and code as `issues:listByStatus`.
		// isolation-contract: no reactive subscriber. Enumerated by command
		// against vantage-peers-dashboard:
		//   grep -rn "api\.issues\." --include=*.tsx --include=*.ts \
		//     app components hooks lib contexts providers  -> 0 hits
		// The only reader is the MCP tool (one-shot query, service account).
		// See .claude/rules/refusal-is-distinguishable-from-absence.md.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const clientClaim = await resolveVerifiedOrgScope(
			ctx,
			scope,
			args.verifiedOrg,
			"issues:getByRepoNumber",
			true,
		);
		if (clientClaim !== undefined) {
			requireResolvedCaller(
				clientClaim,
				"issues:getByRepoNumber",
				FLEET_ONLY_REFUSAL,
			);
		}
		await requireFleetDoor(ctx, scope, "issues:getByRepoNumber", {
			alsoRefusePreOrg: true,
			masterOnly: true,
			operatorHumanMayRead: true,
		});
		return await ctx.db
			.query("issues")
			.withIndex("by_repo_number", (q) =>
				q.eq("repo", args.repo).eq("issueNumber", args.issueNumber),
			)
			.unique();
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listByProject — list issues by project with optional status filter
// ─────────────────────────────────────────────────────────────────────────────

// PR #635 wide-scan-cap pattern (see convex/tasks.ts TASK_LIST_SCAN_CAP,
// convex/profiles.ts PROFILES_LIST_SCAN_CAP, lot 1 mission k574p02m). When
// paginating via `createdBefore`, the post-take filter only finds rows
// older than the cursor if the FETCH is wide enough to include them —
// mission k574p02m DEFECT 2, lot 2.
export const ISSUES_LIST_BY_PROJECT_SCAN_CAP = 2000;

export const listByProject = query({
	args: {
		fields: v.optional(v.union(v.literal("lite"), v.literal("full"))), // v2.4.12 accept (no-op for now) — closes ArgumentValidationError from MCP wrappers passing fields
		project: v.string(),
		status: v.optional(issueStatusValidator),
		limit: v.optional(v.number()),
		// S3.3 B8 follow-up batch 2 — cursor paging anchor (newest-first).
		createdBefore: v.optional(v.number()),
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer (convex/lib/verifiedOrg.ts). `issues` is the
		// fleet's own table: a claim naming a client organisation is refused as
		// that organisation's member is (RBAC_DENIED not-fleet-master). Absent =
		// unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	handler: async (ctx, args) => {
		// GATE — fleet master only, resolved BEFORE any row is read. `issues`
		// carries no orgId/tenant column (fleet-internal), so there is no per-org
		// slice to scope a member to: serving any member would serve every
		// tenant's rows. Same helper and code as `issues:listByStatus`.
		// isolation-contract: no reactive subscriber. Enumerated by command
		// against vantage-peers-dashboard:
		//   grep -rn "api\.issues\." --include=*.tsx --include=*.ts \
		//     app components hooks lib contexts providers  -> 0 hits
		// The only reader is the MCP tool (one-shot query, service account).
		// See .claude/rules/refusal-is-distinguishable-from-absence.md.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const clientClaim = await resolveVerifiedOrgScope(
			ctx,
			scope,
			args.verifiedOrg,
			"issues:listByProject",
			true,
		);
		if (clientClaim !== undefined) {
			requireResolvedCaller(
				clientClaim,
				"issues:listByProject",
				FLEET_ONLY_REFUSAL,
			);
		}
		await requireFleetDoor(ctx, scope, "issues:listByProject", {
			alsoRefusePreOrg: true,
			masterOnly: true,
			operatorHumanMayRead: true,
		});
		const limit = args.limit ?? 50;
		const needsWideScan = args.createdBefore !== undefined;
		const fetchCap = needsWideScan
			? ISSUES_LIST_BY_PROJECT_SCAN_CAP + 1
			: limit;
		// Both caller filters are applied INSIDE the index range (by_project_status
		// when a status is named): narrowing the project's newest rows in memory
		// after the take answered a short page with no cursor while older matching
		// rows existed.
		const status = args.status;
		const before = args.createdBefore;
		let results =
			status !== undefined
				? await ctx.db
						.query("issues")
						.withIndex("by_project_status", (q) =>
							q.eq("project", args.project).eq("status", status),
						)
						.order("desc")
						.take(fetchCap)
				: await ctx.db
						.query("issues")
						.withIndex("by_project", (q) => q.eq("project", args.project))
						.order("desc")
						.take(fetchCap);

		if (before !== undefined) {
			results = results.filter((r) => r._creationTime < before);
		}
		return results.slice(0, limit);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listByOrchestrator — list issues by assignedOrchestrator with optional status
// ─────────────────────────────────────────────────────────────────────────────

export const ISSUES_LIST_BY_ORCHESTRATOR_SCAN_CAP = 2000;

export const listByOrchestrator = query({
	args: {
		fields: v.optional(v.union(v.literal("lite"), v.literal("full"))), // v2.4.12 accept (no-op for now) — closes ArgumentValidationError from MCP wrappers passing fields
		assignedOrchestrator: v.string(),
		status: v.optional(issueStatusValidator),
		limit: v.optional(v.number()),
		// S3.3 B8 follow-up batch 2 — cursor paging anchor (newest-first).
		createdBefore: v.optional(v.number()),
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer (convex/lib/verifiedOrg.ts). `issues` is the
		// fleet's own table: a claim naming a client organisation is refused as
		// that organisation's member is (RBAC_DENIED not-fleet-master). Absent =
		// unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	handler: async (ctx, args) => {
		// GATE — fleet master only, resolved BEFORE any row is read. `issues`
		// carries no orgId/tenant column (fleet-internal), so there is no per-org
		// slice to scope a member to: serving any member would serve every
		// tenant's rows. Same helper and code as `issues:listByStatus`.
		// isolation-contract: no reactive subscriber. Enumerated by command
		// against vantage-peers-dashboard:
		//   grep -rn "api\.issues\." --include=*.tsx --include=*.ts \
		//     app components hooks lib contexts providers  -> 0 hits
		// The only reader is the MCP tool (one-shot query, service account).
		// See .claude/rules/refusal-is-distinguishable-from-absence.md.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const clientClaim = await resolveVerifiedOrgScope(
			ctx,
			scope,
			args.verifiedOrg,
			"issues:listByOrchestrator",
			true,
		);
		if (clientClaim !== undefined) {
			requireResolvedCaller(
				clientClaim,
				"issues:listByOrchestrator",
				FLEET_ONLY_REFUSAL,
			);
		}
		await requireFleetDoor(ctx, scope, "issues:listByOrchestrator", {
			alsoRefusePreOrg: true,
			masterOnly: true,
			operatorHumanMayRead: true,
		});
		const limit = args.limit ?? 50;
		const needsWideScan = args.createdBefore !== undefined;
		const fetchCap = needsWideScan
			? ISSUES_LIST_BY_ORCHESTRATOR_SCAN_CAP + 1
			: limit;
		let rows: Doc<"issues">[];
		if (args.status !== undefined) {
			const statusFilter = args.status;
			rows = await ctx.db
				.query("issues")
				.withIndex("by_assigned", (q) =>
					q
						.eq("assignedOrchestrator", args.assignedOrchestrator)
						.eq("status", statusFilter),
				)
				.order("desc")
				.take(fetchCap);
		} else {
			rows = await ctx.db
				.query("issues")
				.withIndex("by_assigned", (q) =>
					q.eq("assignedOrchestrator", args.assignedOrchestrator),
				)
				.order("desc")
				.take(fetchCap);
		}
		if (args.createdBefore !== undefined) {
			const before = args.createdBefore;
			rows = rows.filter((r) => r._creationTime < before);
		}
		return rows.slice(0, limit);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listByStatus — list all issues matching a given status (no orchestrator filter)
// ─────────────────────────────────────────────────────────────────────────────

export const ISSUES_LIST_BY_STATUS_SCAN_CAP = 2000;

export const listByStatus = query({
	args: {
		fields: v.optional(v.union(v.literal("lite"), v.literal("full"))), // v2.4.12 accept (no-op for now) — closes ArgumentValidationError from MCP wrappers passing fields
		status: issueStatusValidator,
		limit: v.optional(v.number()),
		// S3.3 B8 follow-up batch 2 — cursor paging anchor (newest-first).
		createdBefore: v.optional(v.number()),
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer (convex/lib/verifiedOrg.ts). `issues` is the
		// fleet's own table: a claim naming a client organisation is refused as
		// that organisation's member is (RBAC_DENIED not-fleet-master). Absent =
		// unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.array(v.any()),
	handler: async (ctx, args) => {
		// GATE — fleet master only, resolved BEFORE any row is read. Measured
		// against the serving deployment: this query served 50 rows (titles,
		// bodies, repo and project names, orchestrator assignments) to a caller
		// presenting NO CREDENTIAL AT ALL.
		//
		// WHY master-only and not "an org member sees its rows": `issues` carries
		// no orgId/tenantId column — it is the fleet's own GitHub-issue tracking,
		// the same table whose writes are already master-only (`requireMasterScope`)
		// and whose sibling reads `getStats` / `listExternalOpen` are master-only.
		// There is no per-org slice to scope a member to, so serving any member
		// would serve every org's rows. Same helper as `getStats`, same code
		// (`requireResolvedCaller` with `masterOnly`), no new mechanism. The
		// predicate is the grant itself, evaluated before the read — not a filter
		// on rows after it.
		//
		// REFUSAL SHAPE — a RAISE, at every non-master caller. isolation-contract:
		// no reactive subscriber. Enumerated by command against the only
		// subscribing consumer of this backend (vantage-peers-dashboard):
		//   grep -rn "api\.issues\.\|api\.messages\." --include=*.tsx --include=*.ts \
		//     app components hooks lib contexts providers | grep "listByStatus"  -> 0 hits
		// The one consumer is the MCP `list_issues` tool (one-shot `convex.query`,
		// service-account identity). So `alsoRefusePreOrg` is safe (no render to
		// crash) and `masterOnly` is used on a list read because a typed envelope
		// has no consumer to read it.
		// See .claude/rules/refusal-is-distinguishable-from-absence.md.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const clientClaim = await resolveVerifiedOrgScope(
			ctx,
			scope,
			args.verifiedOrg,
			"issues:listByStatus",
			true,
		);
		if (clientClaim !== undefined) {
			requireResolvedCaller(
				clientClaim,
				"issues:listByStatus",
				FLEET_ONLY_REFUSAL,
			);
		}
		await requireFleetDoor(ctx, scope, "issues:listByStatus", {
			alsoRefusePreOrg: true,
			masterOnly: true,
			operatorHumanMayRead: true,
		});

		const limit = args.limit ?? 50;
		const needsWideScan = args.createdBefore !== undefined;
		const fetchCap = needsWideScan ? ISSUES_LIST_BY_STATUS_SCAN_CAP + 1 : limit;
		let rows: Doc<"issues">[] = await ctx.db
			.query("issues")
			.withIndex("by_status", (q) => q.eq("status", args.status))
			.order("desc")
			.take(fetchCap);
		if (args.createdBefore !== undefined) {
			const before = args.createdBefore;
			rows = rows.filter((r) => r._creationTime < before);
		}
		return rows.slice(0, limit);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// getStats — count issues per status, optionally filtered by project
// ─────────────────────────────────────────────────────────────────────────────

export const getStats = query({
	args: {
		project: v.optional(v.string()),
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer (convex/lib/verifiedOrg.ts). `issues` is the
		// fleet's own table: a claim naming a client organisation is refused as
		// that organisation's member is (RBAC_DENIED not-fleet-master). Absent =
		// unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({
		open: v.number(),
		in_progress: v.number(),
		fixed: v.number(),
		verified: v.number(),
		closed: v.number(),
		total: v.number(),
	}),
	handler: async (ctx, args) => {
		// S-35: fleet-master-only door — no per-tenant rows; nothing to scope inside the read.
		const stats = {
			open: 0,
			in_progress: 0,
			fixed: 0,
			verified: 0,
			closed: 0,
			total: 0,
		};

		// Fail-closed READ counterpart of this file's own master-only WRITE gate
		// (`requireMasterScope`, used by updateStatus/linkCommit/verify). Measured
		// against LIVE production at commit bd8c60e9: this query served real counts
		// to a caller presenting NO CREDENTIAL AT ALL. `issues` carries no orgId
		// column — it is the fleet's own GitHub-issue tracking. Master only,
		// exactly as the writes already are.
		// REFUSAL SHAPE — the ZEROED counts object, never a throw: reactively-
		// subscribed public READ (a throw crashes the subscriber's render,
		// R-50/R-51). Returning the zeroed aggregate rather than `{}` keeps the
		// refusal the same SHAPE as a real answer, so no consumer has to branch.
		//
		// REFUSAL SHAPE, CORRECTED (task k177hpz3cx9bb842tc9201wf118f94sa). The
		// paragraph above was wrong in the one way that matters, and this site was
		// the worst instance of it. Measured against live production, a refused
		// caller received `{closed:0, fixed:0, in_progress:0, open:0, total:0,
		// verified:0}` — not an ABSENT figure but a FALSE one. A refused reader was
		// told there are zero open issues. Keeping "the same SHAPE as a real
		// answer" is exactly what makes a refusal unreadable: it is the defect,
		// not the courtesy. An unresolvable caller is now RAISED at, carrying
		// RBAC_DENIED, by the same helper every other site of this class uses.
		//
		// isolation-contract: no reactive subscriber exists for this read.
		// Enumerated by command against the only subscribing consumer of this
		// backend (vantage-peers-dashboard):
		//   grep -rn "api\.issues\." --include=*.tsx app components hooks lib → 0 hits.
		// So `alsoRefusePreOrg` is safe here: there is no mounted render for the
		// signed-in-but-not-yet-onboarded caller's throw to crash, and that caller
		// must not be handed a fabricated zero either.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const clientClaim = await resolveVerifiedOrgScope(
			ctx,
			scope,
			args.verifiedOrg,
			"issues:getStats",
			true,
		);
		if (clientClaim !== undefined) {
			requireResolvedCaller(clientClaim, "issues:getStats", FLEET_ONLY_REFUSAL);
		}
		// `masterOnly`: an ORDINARY member of an active org is resolved (so the
		// anonymous / pre-org checks pass them) but is not the fleet master, and
		// this table carries no orgId to scope a count to. They used to receive
		// `stats` — six zeros, a FABRICATED MEASUREMENT that reads as "no open
		// issues". They are now RAISED at, with the same RBAC_DENIED code.
		await requireFleetDoor(ctx, scope, "issues:getStats", {
			alsoRefusePreOrg: true,
			masterOnly: true,
			operatorHumanMayRead: true,
		});

		let issues;
		if (args.project) {
			issues = await ctx.db
				.query("issues")
				.withIndex("by_project", (q) => q.eq("project", args.project!))
				.take(ISSUES_STATS_SCAN_CAP);
		} else {
			issues = await ctx.db.query("issues").take(ISSUES_STATS_SCAN_CAP);
		}

		for (const issue of issues) {
			stats[issue.status as keyof typeof stats]++;
			stats.total++;
		}

		return stats;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// External issue tracking (for Zeta contributions to third-party repos)
//
// INTERNAL — zero callers enumerated anywhere in mcp-server/ or
// vantage-peers-dashboard (grepped both; no MCP tool wraps
// `issues:createExternal`). Converted to internalMutation for the same
// reason as linkTask/close above.
// ─────────────────────────────────────────────────────────────────────────────

export const createExternal = internalMutation({
	args: {
		externalRepo: v.string(),
		externalIssueNumber: v.number(),
		externalIssueUrl: v.string(),
		title: v.string(),
		body: v.string(),
		assignedOrchestrator: v.string(),
		project: v.optional(v.string()),
		priority: v.optional(
			v.union(
				v.literal("urgent"),
				v.literal("high"),
				v.literal("medium"),
				v.literal("low"),
			),
		),
		forkRepo: v.optional(v.string()),
	},
	returns: v.id("issues"),
	handler: async (ctx, args) => {
		const now = Date.now();
		return await ctx.db.insert("issues", {
			repo: args.externalRepo,
			issueNumber: args.externalIssueNumber,
			title: args.title,
			body: args.body.slice(0, 2000),
			htmlUrl: args.externalIssueUrl,
			labels: [],
			status: "open",
			priority: args.priority ?? "medium",
			assignedOrchestrator: args.assignedOrchestrator,
			project: args.project ?? "external",
			githubCreatedAt: now,
			githubUpdatedAt: now,
			externalRepo: args.externalRepo,
			externalIssueNumber: args.externalIssueNumber,
			externalIssueUrl: args.externalIssueUrl,
			forkRepo: args.forkRepo,
		});
	},
});

// INTERNAL — the only enumerated caller is convex/prMonitor.ts's
// `pollOpenPRs` internalAction (fired by the "pr monitor" cron), which has
// no ctx.auth identity to present. Converted to internalMutation — zero
// external callers enumerated in mcp-server/ or vantage-peers-dashboard.
export const updatePrStatus = internalMutation({
	args: {
		repo: v.string(),
		issueNumber: v.number(),
		prUrl: v.string(),
		prStatus: v.union(
			v.literal("draft"),
			v.literal("open"),
			v.literal("merged"),
			v.literal("closed"),
		),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const issue = await ctx.db
			.query("issues")
			.withIndex("by_repo_number", (q) =>
				q.eq("repo", args.repo).eq("issueNumber", args.issueNumber),
			)
			.unique();
		if (!issue) return null;

		await ctx.db.patch(issue._id, {
			prUrl: args.prUrl,
			prStatus: args.prStatus,
			githubUpdatedAt: Date.now(),
		});
		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listExternalOpen — the ONE site of the fourteen that needed a SPLIT, because
// closing it naively would have broken a real caller.
//
// WHAT WAS MEASURED. Against LIVE production at commit bd8c60e9 this query
// served an external-PR row to a caller presenting NO CREDENTIAL AT ALL.
//
// THE REAL CALLER, NAMED. `convex/prMonitor.ts::pollOpenPRs` is an
// `internalAction` driven by a cron. It runs with NO Clerk identity BY
// CONSTRUCTION — there is no `ctx.auth` identity for `withOrgScope` to resolve —
// so a master-only guard on the PUBLIC query would have silently returned an
// empty page and killed fleet-wide PR monitoring. Not breaking that caller and
// not leaving the door open are both required, so the read is SPLIT exactly the
// way `tasks.create` / `tasks.createForWebhook` are split:
//
//   * `readExternalOpen` below — the shared body. One implementation, so the two
//     doors can never drift apart.
//   * `listExternalOpenForMonitor` — an `internalQuery`. Registered ONLY under
//     the `internal` tree (see convex/_generated/api.d.ts), therefore
//     structurally unreachable from `api.*` and from the open internet; it
//     cannot become a second public door. This is what the cron calls.
//   * `listExternalOpen` — the PUBLIC query, now master-only, matching this
//     file's own `requireMasterScope` write gate.
// ─────────────────────────────────────────────────────────────────────────────

const externalOpenArgs = {
	prStatus: v.optional(
		v.union(
			v.literal("draft"),
			v.literal("open"),
			v.literal("merged"),
			v.literal("closed"),
		),
	),
	limit: v.optional(v.number()),
	paginationToken: v.optional(v.union(v.string(), v.null())),
};

// returns-projection: external-PR tracking dashboard summary row — full issue fetched via issues.get when a row is opened
const externalOpenReturns = v.object({
	issues: v.array(
		v.object({
			_id: v.id("issues"),
			_creationTime: v.number(),
			repo: v.string(),
			issueNumber: v.number(),
			title: v.string(),
			status: v.string(),
			externalRepo: v.optional(v.string()),
			externalIssueUrl: v.optional(v.string()),
			prUrl: v.optional(v.string()),
			prStatus: v.optional(v.string()),
			assignedOrchestrator: v.string(),
		}),
	),
	nextPageToken: v.union(v.string(), v.null()),
});

/** The shared body behind both doors. Contains NO authority of its own. */
async function readExternalOpen(
	ctx: QueryCtx,
	args: {
		prStatus?: "draft" | "open" | "merged" | "closed";
		limit?: number;
		paginationToken?: string | null;
	},
) {
	const numItems = args.limit ?? 50;

	const result = await ctx.db
		.query("issues")
		.filter((q) => {
			let expr = q.neq(q.field("externalRepo"), undefined);
			if (args.prStatus !== undefined) {
				expr = q.and(expr, q.eq(q.field("prStatus"), args.prStatus));
			}
			return expr;
		})
		.paginate({ numItems, cursor: args.paginationToken ?? null });

	return {
		issues: result.page.map((i) => ({
			_id: i._id,
			_creationTime: i._creationTime,
			repo: i.repo,
			issueNumber: i.issueNumber,
			title: i.title,
			status: i.status,
			externalRepo: i.externalRepo,
			externalIssueUrl: i.externalIssueUrl,
			prUrl: i.prUrl,
			prStatus: i.prStatus as string | undefined,
			assignedOrchestrator: i.assignedOrchestrator,
		})),
		nextPageToken: result.isDone ? null : result.continueCursor,
	};
}

// PUBLIC-NO-IDENTITY: internalQuery — registered only under the `internal` tree
// (convex/_generated/api.d.ts), structurally unreachable from api.* and from the
// open internet. Its sole caller is the identity-less prMonitor cron; the public
// door beside it carries the master-only guard.
export const listExternalOpenForMonitor = internalQuery({
	args: externalOpenArgs,
	// returns-projection: external-PR tracking dashboard summary row — full issue fetched via issues.get when a row is opened
	returns: externalOpenReturns,
	handler: async (ctx, args) => await readExternalOpen(ctx, args),
});

export const listExternalOpen = query({
	args: {
		...externalOpenArgs,
		verifiedActor: v.optional(verifiedActorValidator),
	},
	// returns-projection: external-PR tracking dashboard summary row — full issue fetched via issues.get when a row is opened
	returns: externalOpenReturns,
	handler: async (ctx, args) => {
		// Fail-closed READ counterpart of this file's own master-only WRITE gate
		// (`requireMasterScope`). See the block comment above for the split that
		// keeps the prMonitor cron working.
		// REFUSAL SHAPE — the typed empty ENVELOPE, never a throw: reactively-
		// subscribed public READ (a throw crashes the subscriber's render,
		// R-50/R-51). The envelope shape keeps the refusal valid against the
		// declared `returns`.
		//
		// REFUSAL SHAPE, CORRECTED (task k177hpz3cx9bb842tc9201wf118f94sa). The
		// paragraph above reasoned correctly about R-50 and then drew the wrong
		// conclusion for the ANONYMOUS pole. A caller with no credential at all
		// has no mounted render for a throw to crash: the only subscribing
		// consumer of this backend is the vantage-peers-dashboard Next.js app,
		// every route of which sits behind `clerkMiddleware`, so no `useQuery`
		// subscription is ever established without a Clerk session. Returning an
		// empty SUCCESS to that caller is the defect — "you may not" and "there is
		// nothing" come out as identical bytes, and a guard reading this door
		// cannot tell a refusal from an absence. `missions:list` has raised
		// RBAC_DENIED at this same pole in production all along while being
		// reactively subscribed (components/missions/mission-board.tsx:25).
		// See `.claude/rules/refusal-is-distinguishable-from-absence.md`.
		// isolation-contract: no reactive subscriber. Enumerated by command against
		// the only subscribing consumer (vantage-peers-dashboard):
		//   grep -rn "api\.issues\." --include=*.tsx app components hooks lib → 0 hits.
		// So `alsoRefusePreOrg` is safe: there is no mounted render for the
		// signed-in-but-not-yet-onboarded caller's throw to crash, and that caller
		// must not be handed a fabricated absence either.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		// R-54: fleet-only. The service account is admitted only as a verified
		// operator-organisation agent; a claimless call is refused.
		await requireClaimedCaller(
			ctx,
			scope,
			{ verifiedActor: args.verifiedActor },
			"issues:listExternalOpen",
		);
		const fleet = await requireFleetDoor(
			ctx,
			scope,
			"issues:listExternalOpen",
			{
				alsoRefusePreOrg: true,
				operatorHumanMayRead: true,
			},
		);
		if (!fleet) return { issues: [], nextPageToken: null };

		return await readExternalOpen(ctx, args);
	},
});
