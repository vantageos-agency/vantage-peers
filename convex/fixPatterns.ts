import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { requireVerifiedActorPrincipal } from "./lib/actingPrincipal";
import {
	isOrchestratorOnOrgRoster,
	type OrgScope,
	requireResolvedCaller,
	verifiedActorValidator,
	withOrgScope,
} from "./lib/auth";
import { performFixPatternErase } from "./lib/eraseFixPattern";
import { resolveEraseCaller } from "./lib/eraseRow";
import { fleetPartyId, requireFleetAgentActor } from "./lib/fleetActors";
import { requireFleetDoor, scopeWithFleetStanding } from "./lib/fleetStanding";
import { mutation, query } from "./lib/functions";
import { requireId } from "./lib/ids";
import { rbacDenied } from "./lib/inboxReader";
import { verifiedPersonValidator } from "./lib/personPrincipal";
import { requireClaimedCaller } from "./lib/taskDoorClaim";
import {
	FLEET_ONLY_REFUSAL,
	resolveVerifiedOrgScope,
	verifiedOrgValidator,
} from "./lib/verifiedOrg";
import { creatorValidator, severityValidator } from "./schema";

// ─────────────────────────────────────────────────────────────────────────────
// requireFleetMaster — fixPatterns.ts's own single authority gate.
//
// `fixPatterns` carries NO orgId/tenant field (see schema.ts:851) — it is the
// fleet's shared cross-project bug-fix knowledge base (sourceProject is a
// repo name, createdBy is a fleet orchestrator). There is no per-tenant row
// to scope against, so the only sound authority boundary is: the caller must
// be the verified fleet master (the real master secret / recognised
// service-account carve-out — convex/lib/auth.ts's withOrgScope). These
// mutations previously took NO identity check at all (defect class:
// .claude/rules/authority-attached-to-anonymous-object.md).
// ─────────────────────────────────────────────────────────────────────────────
async function requireFleetMaster(
	ctx: Parameters<typeof withOrgScope>[0],
	action: string,
): Promise<OrgScope> {
	const transport = await withOrgScope(ctx);
	// The master bit is the package's standing (convex/lib/fleetStanding.ts),
	// carried on the scope handed back: a refusal on the verified scope.
	const scope = await scopeWithFleetStanding(
		ctx,
		transport,
		"fixPatterns:write",
	);
	if (!scope.isMaster) {
		throw new ConvexError(
			`RBAC_DENIED: caller may not ${action} — fixPatterns are fleet-internal, master-only — ${JSON.stringify({ orgSlug: scope.orgSlug })}`,
		);
	}
	return scope;
}

// ─────────────────────────────────────────────────────────────────────────────
// create — create a new fix pattern, schedule RAG embedding
// ─────────────────────────────────────────────────────────────────────────────

export const create = mutation({
	args: {
		symptom: v.string(),
		rootCause: v.string(),
		validatedFix: v.optional(v.string()),
		files: v.optional(v.array(v.string())),
		tags: v.array(v.string()),
		stack: v.array(v.string()),
		sourceProject: v.string(),
		linkedIssueIds: v.optional(v.array(v.string())),
		createdBy: creatorValidator,
		severity: severityValidator,
	},
	returns: v.id("fixPatterns"),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("fixPatterns:create", …) at mcp-server/src/tools.ts:8594 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireFleetMaster(ctx, "create a fix pattern");
		const now = Date.now();

		const patternId = await ctx.db.insert("fixPatterns", {
			symptom: args.symptom,
			rootCause: args.rootCause,
			validatedFix: args.validatedFix,
			files: args.files,
			tags: args.tags,
			stack: args.stack,
			sourceProject: args.sourceProject,
			linkedIssueIds: args.linkedIssueIds,
			createdBy: args.createdBy,
			severity: args.severity,
			createdAt: now,
			updatedAt: now,
		});

		// Schedule RAG embedding — combines symptom + rootCause for semantic search
		const ragText = `Symptom: ${args.symptom}\nRoot cause: ${args.rootCause}${args.validatedFix ? `\nValidated fix: ${args.validatedFix}` : ""}`;
		await ctx.scheduler.runAfter(0, internal.ragSync.addFixPatternRagEntry, {
			patternId,
			content: ragText,
			sourceProject: args.sourceProject,
		});

		return patternId;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// addAttempt — add a fix attempt to a pattern (separate table)
// ─────────────────────────────────────────────────────────────────────────────

export const addAttempt = mutation({
	args: {
		patternId: v.id("fixPatterns"),
		description: v.string(),
		commit: v.optional(v.string()),
		worked: v.boolean(),
		why: v.string(),
		createdBy: creatorValidator,
		// The agent the MCP transport verified. A fix pattern is a fleet-owned row
		// (no organisation column): when the transport names the acting agent, that
		// agent must belong to the operator organisation, so a seat of a client
		// organisation cannot append attempts to a fleet pattern.
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: v.id("fixAttempts"),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("fixPatterns:addAttempt", …) at mcp-server/src/tools.ts:8651 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		const scope = await requireFleetMaster(
			ctx,
			`add an attempt to fix pattern ${args.patternId}`,
		);
		// requireFleetMaster above admits the fleet service account only; an
		// ordinary or non-master caller never reaches this line. A seat of a client
		// organisation always reaches Convex through that account WITH its
		// verified agent (the MCP wrapper forwards it on this door), and is refused
		// below unless it belongs to the operator organisation. The fleet's own
		// master bearer carries no agent and keeps the access it had.
		if (args.verifiedActor !== undefined) {
			await requireFleetAgentActor(
				ctx,
				scope,
				args.verifiedActor,
				"fixPatterns:addAttempt",
			);
		}
		const pattern = await ctx.db.get(args.patternId);
		if (pattern === null) {
			throw new Error(`Fix pattern ${args.patternId} not found`);
		}

		const attemptId = await ctx.db.insert("fixAttempts", {
			patternId: args.patternId,
			description: args.description,
			commit: args.commit,
			worked: args.worked,
			why: args.why,
			createdBy: args.createdBy,
			createdAt: Date.now(),
		});

		// If this attempt worked, update the pattern's validatedFix
		if (args.worked && !pattern.validatedFix) {
			await ctx.db.patch(args.patternId, {
				validatedFix: args.description,
				updatedAt: Date.now(),
			});

			// Re-index RAG with updated content
			const ragText = `Symptom: ${pattern.symptom}\nRoot cause: ${pattern.rootCause}\nValidated fix: ${args.description}`;
			await ctx.scheduler.runAfter(0, internal.ragSync.addFixPatternRagEntry, {
				patternId: args.patternId,
				content: ragText,
				sourceProject: pattern.sourceProject,
			});
		}

		return attemptId;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// validate — set the validated fix on a pattern
// ─────────────────────────────────────────────────────────────────────────────

export const validate = mutation({
	args: {
		patternId: v.id("fixPatterns"),
		validatedFix: v.string(),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("fixPatterns:validate", …) at mcp-server/src/tools.ts:8701 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireFleetMaster(ctx, `validate fix pattern ${args.patternId}`);
		const pattern = await ctx.db.get(args.patternId);
		if (pattern === null) {
			throw new Error(`Fix pattern ${args.patternId} not found`);
		}

		await ctx.db.patch(args.patternId, {
			validatedFix: args.validatedFix,
			updatedAt: Date.now(),
		});

		// Re-index RAG with validated fix
		const ragText = `Symptom: ${pattern.symptom}\nRoot cause: ${pattern.rootCause}\nValidated fix: ${args.validatedFix}`;
		await ctx.scheduler.runAfter(0, internal.ragSync.addFixPatternRagEntry, {
			patternId: args.patternId,
			content: ragText,
			sourceProject: pattern.sourceProject,
		});

		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// linkIssue — link a VantagePeers issue to a pattern
// ─────────────────────────────────────────────────────────────────────────────

export const linkIssue = mutation({
	args: {
		patternId: v.id("fixPatterns"),
		issueId: v.string(),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("fixPatterns:linkIssue", …) at mcp-server/src/tools.ts:8961 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		await requireFleetMaster(
			ctx,
			`link an issue to fix pattern ${args.patternId}`,
		);
		const pattern = await ctx.db.get(args.patternId);
		if (pattern === null) {
			throw new Error(`Fix pattern ${args.patternId} not found`);
		}

		const existing = pattern.linkedIssueIds ?? [];
		if (!existing.includes(args.issueId)) {
			await ctx.db.patch(args.patternId, {
				linkedIssueIds: [...existing, args.issueId],
				updatedAt: Date.now(),
			});
		}

		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// get — fetch a single pattern with its attempts
// returns-projection: attempts omit patternId — already implied by the parent pattern being fetched
// ─────────────────────────────────────────────────────────────────────────────
export const get = query({
	args: {
		patternId: v.string(),
		// The identities the MCP transport VERIFIED for a non-master bearer (its
		// roster, from the verified oauthContext). `fixPatterns` is a fleet-
		// internal table with no tenant column, so the only narrowing available is
		// the creator: when this is present the pattern is read, gated on its
		// creator BEFORE its attempts are read, and a pattern the bearer's roster
		// does not name is REFUSED with RBAC_DENIED (never null: null is the bytes of
		// an absent id, the MCP tool's "not found"; an id that does not exist stays
		// null). Narrowing only: absent means the master reads
		// the row unchanged, and a claim never widens what this master-only door
		// admits (a non-master caller is refused above, before any row is read).
		callerIdentities: v.optional(v.array(v.string())),
		// The agent the MCP transport VERIFIED for the bearer (its ID, never a
		// name). When present the pattern is read only if the pattern's creator IS
		// that agent, judged by agents-row ID; `callerIdentities` (names) is then
		// not consulted. Absent, the legacy roster of names narrows as before (the
		// MCP that predates the claim, or an org-level bearer with no single agent).
		verifiedActor: v.optional(verifiedActorValidator),
		// The organisation the MCP transport verified for a service-account bearer
		// (S-28 / S-35). Believed from the service account only. The table has no
		// tenant column, so the claim narrows by creator: the pattern is read only
		// when its creator is on that organisation's roster (RBAC_DENIED otherwise,
		// the refusal this door already gives a creator outside the roster).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.union(
		v.object({
			_id: v.id("fixPatterns"),
			_creationTime: v.number(),
			symptom: v.string(),
			rootCause: v.string(),
			validatedFix: v.optional(v.string()),
			files: v.optional(v.array(v.string())),
			tags: v.array(v.string()),
			stack: v.array(v.string()),
			sourceProject: v.string(),
			linkedIssueIds: v.optional(v.array(v.string())),
			createdBy: creatorValidator,
			severity: severityValidator,
			createdAt: v.number(),
			updatedAt: v.number(),
			attempts: v.array(
				v.object({
					_id: v.id("fixAttempts"),
					description: v.string(),
					commit: v.optional(v.string()),
					worked: v.boolean(),
					why: v.string(),
					createdBy: creatorValidator,
					createdAt: v.number(),
				}),
			),
		}),
		v.null(),
	),
	handler: async (ctx, args) => {
		// GATE — fleet master only, resolved BEFORE any row is read. `fixPatterns`
		// carries no orgId/tenant column (fleet-internal), so there is no per-org
		// slice to scope a member to: serving any member would serve every
		// tenant's rows. Same helper and code as `issues:listByStatus`.
		// isolation-contract: no reactive subscriber. Enumerated by command
		// against vantage-peers-dashboard:
		//   grep -rn "api\.fixPatterns\." --include=*.tsx --include=*.ts \
		//     app components hooks lib contexts providers  -> 0 hits
		// The only reader is the MCP tool (one-shot query, service account).
		// See .claude/rules/refusal-is-distinguishable-from-absence.md.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		await requireFleetDoor(ctx, scope, "fixPatterns:get", {
			alsoRefusePreOrg: true,
			masterOnly: true,
			operatorHumanMayRead: true,
		});
		// S-28 / S-35: the claim is resolved before any row is read (service account
		// only; an unknown or inactive org is refused). Absent, nothing changes.
		const orgScope = await resolveVerifiedOrgScope(
			ctx,
			scope,
			args.verifiedOrg,
			"fixPatterns:get",
		);
		// The verified acting agent is judged BY ID before any row is read: the
		// service account only, the agents row active and in the org the transport
		// verified it in.
		if (args.verifiedActor !== undefined) {
			await requireVerifiedActorPrincipal(
				ctx,
				scope,
				args.verifiedActor,
				"fixPatterns:get",
			);
		}
		const patternId = requireId(
			ctx,
			"fixPatterns",
			args.patternId,
			"patternId",
			"Use the full 32-char patternId returned when the fix pattern was created, listed or searched.",
		);
		const pattern = await ctx.db.get(patternId);
		if (pattern === null) return null;
		if (
			args.verifiedOrg !== undefined &&
			!orgScope.fleetWide &&
			!isOrchestratorOnOrgRoster(orgScope, pattern.createdBy)
		) {
			throw rbacDenied(
				"fixPatterns:get",
				"not-in-creator-roster",
				`the caller may not read fix pattern ${args.patternId}: it was created by an agent outside the verified organisation's roster. This is a refusal, not an absence`,
			);
		}
		if (args.verifiedActor !== undefined) {
			// The roster check by ID: the pattern's creator is an agent of the
			// operator organisation (a stamped ID, else its label resolved once there);
			// a client organisation's agent bearing the same label is another agent.
			const creatorId = await fleetPartyId(ctx, undefined, pattern.createdBy);
			if (creatorId !== args.verifiedActor.agentId) {
				throw rbacDenied(
					"fixPatterns:get",
					"not-in-creator-roster",
					`the caller may not read fix pattern ${args.patternId}: it was created by another agent. This is a refusal, not an absence`,
				);
			}
		} else if (
			args.callerIdentities !== undefined &&
			!args.callerIdentities.includes(pattern.createdBy)
		) {
			throw rbacDenied(
				"fixPatterns:get",
				"not-in-creator-roster",
				`the caller may not read fix pattern ${args.patternId}: it was created by another agent. This is a refusal, not an absence`,
			);
		}

		const attempts = await ctx.db
			.query("fixAttempts")
			.withIndex("by_pattern", (q) => q.eq("patternId", patternId))
			.order("asc")
			.take(100);

		return {
			...pattern,
			attempts: attempts.map((a) => ({
				_id: a._id,
				description: a.description,
				commit: a.commit,
				worked: a.worked,
				why: a.why,
				createdBy: a.createdBy,
				createdAt: a.createdAt,
			})),
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listByProject — list patterns for a given project
// ─────────────────────────────────────────────────────────────────────────────

// PR #635 wide-scan-cap pattern (see convex/tasks.ts TASK_LIST_SCAN_CAP,
// convex/profiles.ts PROFILES_LIST_SCAN_CAP, lot 1 mission k574p02m). When
// paginating via `createdBefore`, the post-take filter only finds rows
// older than the cursor if the FETCH is wide enough to include them —
// mission k574p02m DEFECT 2, lot 2.
export const FIX_PATTERNS_LIST_BY_PROJECT_SCAN_CAP = 2000;

export const listByProject = query({
	args: {
		sourceProject: v.string(),
		limit: v.optional(v.number()),
		fields: v.optional(v.union(v.literal("lite"), v.literal("full"))), // no-op for now — closes ArgumentValidationError from MCP wrapper (mcp-server/src/tools.ts) which always sends `fields`, mirroring the v2.4.12 fix already applied to fixPatterns:listAll.
		// S3.3 B8 follow-up batch 2 — cursor paging anchor (newest-first).
		createdBefore: v.optional(v.number()),
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer (convex/lib/verifiedOrg.ts). A claim naming a
		// client organisation is refused as that organisation's member is
		// (RBAC_DENIED not-fleet-master). Absent = unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.array(
		v.object({
			_id: v.id("fixPatterns"),
			_creationTime: v.number(),
			symptom: v.string(),
			rootCause: v.string(),
			validatedFix: v.optional(v.string()),
			files: v.optional(v.array(v.string())),
			tags: v.array(v.string()),
			stack: v.array(v.string()),
			sourceProject: v.string(),
			linkedIssueIds: v.optional(v.array(v.string())),
			createdBy: creatorValidator,
			severity: severityValidator,
			createdAt: v.number(),
			updatedAt: v.number(),
		}),
	),
	handler: async (ctx, args) => {
		// GATE — fleet master only, resolved BEFORE any row is read. `fixPatterns`
		// carries no orgId/tenant column (fleet-internal), so there is no per-org
		// slice to scope a member to: serving any member would serve every
		// tenant's rows. Same helper and code as `issues:listByStatus`.
		// isolation-contract: no reactive subscriber. Enumerated by command
		// against vantage-peers-dashboard:
		//   grep -rn "api\.fixPatterns\." --include=*.tsx --include=*.ts \
		//     app components hooks lib contexts providers  -> 0 hits
		// The only reader is the MCP tool (one-shot query, service account).
		// See .claude/rules/refusal-is-distinguishable-from-absence.md.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const clientClaim = await resolveVerifiedOrgScope(
			ctx,
			scope,
			args.verifiedOrg,
			"fixPatterns:listByProject",
			true,
		);
		if (clientClaim !== undefined) {
			requireResolvedCaller(
				clientClaim,
				"fixPatterns:listByProject",
				FLEET_ONLY_REFUSAL,
			);
		}
		await requireFleetDoor(ctx, scope, "fixPatterns:listByProject", {
			alsoRefusePreOrg: true,
			masterOnly: true,
			operatorHumanMayRead: true,
		});
		const limit = args.limit ?? 50;
		const needsWideScan = args.createdBefore !== undefined;
		const fetchCap = needsWideScan
			? FIX_PATTERNS_LIST_BY_PROJECT_SCAN_CAP + 1
			: limit;
		let rows = await ctx.db
			.query("fixPatterns")
			.withIndex("by_project", (q) => q.eq("sourceProject", args.sourceProject))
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
// listAll — list all patterns ordered by creation time (newest first)
// ─────────────────────────────────────────────────────────────────────────────

export const FIX_PATTERNS_LIST_ALL_SCAN_CAP = 2000;

export const listAll = query({
	args: {
		fields: v.optional(v.union(v.literal("lite"), v.literal("full"))), // v2.4.12 accept (no-op for now) — closes ArgumentValidationError from MCP wrappers passing fields
		limit: v.optional(v.number()),
		// S3.3 B8 follow-up batch 2 — cursor paging anchor (newest-first).
		createdBefore: v.optional(v.number()),
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer (convex/lib/verifiedOrg.ts). A claim naming a
		// client organisation is answered as that organisation's member is, the
		// typed empty list. Absent = unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.array(
		v.object({
			_id: v.id("fixPatterns"),
			_creationTime: v.number(),
			symptom: v.string(),
			rootCause: v.string(),
			validatedFix: v.optional(v.string()),
			files: v.optional(v.array(v.string())),
			tags: v.array(v.string()),
			stack: v.array(v.string()),
			sourceProject: v.string(),
			linkedIssueIds: v.optional(v.array(v.string())),
			createdBy: creatorValidator,
			severity: severityValidator,
			createdAt: v.number(),
			updatedAt: v.number(),
		}),
	),
	handler: async (ctx, args) => {
		// Fail-closed READ counterpart of this file's own master-only WRITE gate
		// (`requireFleetMaster` above). Measured against LIVE production at commit
		// bd8c60e9: 50 rows served to a caller presenting NO CREDENTIAL AT ALL —
		// no identity was consulted at any point. `fixPatterns` carries no
		// orgId/tenant column, so the read admits exactly what the write admits:
		// master, nobody else (an ordinary member of an active org included).
		// REFUSAL SHAPE — typed empty, never a throw: reactively-subscribed public
		// READ, and a throw crashes the subscriber's render (R-50/R-51).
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
		//   grep -rn "api\.fixPatterns\." --include=*.tsx app components hooks lib → 0 hits.
		// So `alsoRefusePreOrg` is safe: there is no mounted render for the
		// signed-in-but-not-yet-onboarded caller's throw to crash, and that caller
		// must not be handed a fabricated absence either.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		const clientClaim = await resolveVerifiedOrgScope(
			ctx,
			scope,
			args.verifiedOrg,
			"fixPatterns:listAll",
			true,
		);
		const fleet = await requireFleetDoor(ctx, scope, "fixPatterns:listAll", {
			alsoRefusePreOrg: true,
			operatorHumanMayRead: true,
		});
		if (!fleet || clientClaim !== undefined) return [];

		const limit = args.limit ?? 50;
		const needsWideScan = args.createdBefore !== undefined;
		const fetchCap = needsWideScan ? FIX_PATTERNS_LIST_ALL_SCAN_CAP + 1 : limit;
		let rows = await ctx.db.query("fixPatterns").order("desc").take(fetchCap);
		if (args.createdBefore !== undefined) {
			const before = args.createdBefore;
			rows = rows.filter((r) => r._creationTime < before);
		}
		return rows.slice(0, limit);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listByStack — list patterns matching a stack technology
// Uses full scan with filter (no array index in Convex)
// ─────────────────────────────────────────────────────────────────────────────

export const listByStack = query({
	args: {
		stack: v.string(),
		limit: v.optional(v.number()),
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: v.array(
		v.object({
			_id: v.id("fixPatterns"),
			_creationTime: v.number(),
			symptom: v.string(),
			rootCause: v.string(),
			validatedFix: v.optional(v.string()),
			files: v.optional(v.array(v.string())),
			tags: v.array(v.string()),
			stack: v.array(v.string()),
			sourceProject: v.string(),
			linkedIssueIds: v.optional(v.array(v.string())),
			createdBy: creatorValidator,
			severity: severityValidator,
			createdAt: v.number(),
			updatedAt: v.number(),
		}),
	),
	handler: async (ctx, args) => {
		// GATE — fleet master only, resolved BEFORE any row is read. `fixPatterns`
		// carries no orgId/tenant column (fleet-internal), so there is no per-org
		// slice to scope a member to: serving any member would serve every
		// tenant's rows. Same helper and code as `issues:listByStatus`.
		// isolation-contract: no reactive subscriber. Enumerated by command
		// against vantage-peers-dashboard:
		//   grep -rn "api\.fixPatterns\." --include=*.tsx --include=*.ts \
		//     app components hooks lib contexts providers  -> 0 hits
		// The only reader is the MCP tool (one-shot query, service account).
		// See .claude/rules/refusal-is-distinguishable-from-absence.md.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		// R-54: fleet-only. The service account is admitted only as a verified
		// operator-organisation agent; a claimless call is refused.
		await requireClaimedCaller(
			ctx,
			scope,
			{ verifiedActor: args.verifiedActor },
			"fixPatterns:listByStack",
		);
		await requireFleetDoor(ctx, scope, "fixPatterns:listByStack", {
			alsoRefusePreOrg: true,
			masterOnly: true,
			operatorHumanMayRead: true,
		});
		const limit = args.limit ?? 50;
		const results = [];

		for await (const pattern of ctx.db.query("fixPatterns").order("desc")) {
			if (pattern.stack.includes(args.stack)) {
				results.push({
					_id: pattern._id,
					_creationTime: pattern._creationTime,
					symptom: pattern.symptom,
					rootCause: pattern.rootCause,
					validatedFix: pattern.validatedFix,
					files: pattern.files,
					tags: pattern.tags,
					stack: pattern.stack,
					sourceProject: pattern.sourceProject,
					linkedIssueIds: pattern.linkedIssueIds,
					createdBy: pattern.createdBy,
					severity: pattern.severity,
					createdAt: pattern.createdAt,
					updatedAt: pattern.updatedAt,
				});
				if (results.length >= limit) break;
			}
		}

		return results;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// erase — permanently erase one fix pattern, under the SAME rule as erase:eraseRow
// (convex/lib/eraseRow.ts `assertMayErase`) for a row with no stored author ID: an admin of
// the owning organisation erases it, anyone else is refused RBAC_DENIED and the row is
// unchanged. A fix pattern has no organisation column and no author ID; it is fleet-owned,
// so the owning organisation is the OPERATOR organisation (the active `orgKind: "operator"`
// mapping, convex/lib/operatorOrg.ts) and only its admin may erase (convex/lib/eraseFixPattern.ts).
//
// The pattern, every attempt that exists only for it, and its search entry are DELETED.
// ─────────────────────────────────────────────────────────────────────────────

const eraseResultValidator = v.object({
	patternId: v.string(),
	erased: v.literal(true),
	cascaded: v.record(v.string(), v.number()),
});

export const erase = mutation({
	args: {
		patternId: v.string(),
		// A person signed in through the MCP OAuth flow: the bearer hash, resolved by the door.
		verifiedPerson: v.optional(verifiedPersonValidator),
		// A seat: the agent the transport verified, by its agents-row ID.
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: eraseResultValidator,
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("fixPatterns:erase", …) in tools.ts erase_fix_pattern (imperative); 0 dashboard hits for api.fixPatterns.erase; never a subscribing pre-org client shell. Every refusal is the coded RBAC_DENIED the MCP layer relays.
		const door = "fixPatterns:erase";
		// A caller that cannot be resolved at all is refused by RAISING before any proof is read.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		requireResolvedCaller(scope, door);
		const caller = await resolveEraseCaller(ctx, scope, {
			door,
			verifiedPerson: args.verifiedPerson,
			verifiedActor: args.verifiedActor,
		});
		return await performFixPatternErase(ctx, {
			rawId: args.patternId,
			caller,
			door,
		});
	},
});

// The operator's reach over every pattern (`npx convex run`); no client can call it.
export const eraseFleet = internalMutation({
	args: { patternId: v.string() },
	returns: eraseResultValidator,
	handler: async (ctx, args) =>
		await performFixPatternErase(ctx, {
			rawId: args.patternId,
			caller: { kind: "fleet" },
			door: "fixPatterns:eraseFleet",
		}),
});
