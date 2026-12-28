import { requireProject } from "./lib/taskProject";
import { sameOrg } from "@vantageos/cloud-identity";
import { v } from "convex/values";
import { ConvexError } from "convex/values";
import {
	type QueryCtx,
	internalMutation,
} from "./_generated/server";
import { mutation, query } from "./lib/functions";
import { creatorValidator } from "./schema";
import {
	isOrchestratorOnOrgRoster,
	requireResolvedCaller,
	verifiedActorValidator,
	withOrgScope,
} from "./lib/auth";
import {
	presentedRosterAdmits,
	presentedRosterValidator,
	resolveVerifiedOrgScope,
	verifiedOrgValidator,
} from "./lib/verifiedOrg";
import { orgRefOfRow, orgRefOfScope } from "./lib/authOrgMapping";
import { taskActorIdFields } from "./lib/actorIds";
import { hasFleetStanding, requireFleetDoor } from "./lib/fleetStanding";
import { memberActorOf } from "./lib/humanActor";
import { clerkOrgIdForSlug, ORG_ID_COLUMNS, requireOrgStamp } from "./lib/orgClerkId";
import { requireLabelOnScopeRoster } from "./lib/rosterLabels";
import { loadMemberWriterRoles } from "./memberWriterRoles";
import { relayIdentityRefusal } from "./lib/identityRefusalWire";
import { requireWriterRole } from "@vantageos/cloud-identity";
import { RETIREMENT, liveOrNull } from "./lib/retired";
import { syncEdgesOfChild } from "./lib/dependencyEdges";
import { requireClaimedCaller } from "./lib/taskDoorClaim";

// ─────────────────────────────────────────────────────────────────────────────
// Fail-closed multi-tenant fix (defect class: authority attached to an
// anonymously-registered object — see
// .claude/rules/authority-attached-to-anonymous-object.md). upsert,
// softDelete and instantiateTemplateIntoMission used to take NO
// caller-identity check of any kind: any caller holding the deployment URL
// could rewrite or delete the FLEET-WIDE shared template catalog (the
// `missionTemplates` table carries no `orgId` — it is a single global set
// of reusable blueprints, e.g. "issue-resolution-v2", keyed by fleet
// orchestrator name — see convex/schema.ts's missionTemplates doc comment),
// or fan out tasks into ANY org's mission.
//
// upsert/softDelete manage the SHARED catalog itself: a write here changes
// behaviour for every org that later instantiates the template, so — same
// as the MCP server's own pre-existing `soft_delete_mission_template`
// tool-guard (`{ kind: "master" }`, mcp-server/src/tools.ts) — both are
// restricted to the verified MASTER scope only. Per
// .claude/rules/http-boundary-derives-from-principal.md's sibling doctrine
// ("a guard in the MCP server is NOT a defence"), Convex re-derives and
// re-enforces this independently: the fleet's own orchestrators (alpha,
// proxima, ...) all authenticate to Convex through the MCP server's ONE
// shared service-account identity, which always resolves to
// `scope.isMaster === true` (convex/lib/auth.ts's
// stored-service-account resolution in convex/lib/serviceAccount.ts) — so this is byte-behaviour-
// unchanged for that live path and closes the door for anyone else holding
// the deployment URL directly.
//
// instantiateTemplateIntoMission READS the shared (unscoped) template
// catalog but WRITES tasks into a caller-supplied, org-scoped `missionId` —
// so unlike upsert/softDelete it is not master-restricted (Beta org
// clients legitimately use it against their OWN missions, mirroring the
// MCP tool's "filtered", not master-only, guard kind). Authority is
// derived from the TARGET MISSION's stored org ID against the caller's
// verified org ID (the package's `sameOrg`), never from a caller-supplied
// argument; a member also needs a writer role, and every step assignee must be
// an agent of its own org on its roster BY ID (M10g).
//
// "Is the caller the fleet?" is the package's `fleet` standing
// (lib/fleetStanding.ts), not a flag read off the resolved scope.
// ─────────────────────────────────────────────────────────────────────────────

// missionTemplates is a small, curated table (one row per named template);
// 1000 is a generous ceiling well above any realistic template count.
const MISSION_TEMPLATES_SCAN_CAP = 1000;

// ─────────────────────────────────────────────────────────────────────────────
// Shared validator for a single template step
// ─────────────────────────────────────────────────────────────────────────────

const stepValidator = v.object({
	title: v.string(),
	description: v.string(),
	tags: v.optional(v.array(v.string())),
	assignedTo: v.optional(v.string()),
	assignedToInstance: v.optional(v.string()),
	dependsOn: v.optional(v.array(v.number())),
});

const templateDocValidator = v.object({
	_id: v.id("missionTemplates"),
	_creationTime: v.number(),
	name: v.string(),
	description: v.optional(v.string()),
	brief: v.optional(v.string()),
	steps: v.array(stepValidator),
	isDefault: v.boolean(),
	createdBy: creatorValidator,
	createdAt: v.number(),
	updatedAt: v.number(),
	deletedAt: v.optional(v.number()),
});

// ─────────────────────────────────────────────────────────────────────────────
// getByName — fetch a template by its unique name
// ─────────────────────────────────────────────────────────────────────────────

// Shared body of the public door and its internal twin.
async function lookupTemplateByName(ctx: QueryCtx, name: string) {
	const template = await ctx.db
		.query("missionTemplates")
		.withIndex("by_name", (q) => q.eq("name", name))
		.unique();
	// Soft-deleted templates are invisible to reads, like a superseded memory.
	return liveOrNull("missionTemplates", template);
}

// Public door. Fleet-master only: the catalog is shared fleet-wide with no
// orgId column, so there is no tenant predicate — same admission as
// `listNames` and the `upsert`/`softDelete` writes. An ordinary org member is
// REFUSED by raising (`masterOnly`), never answered with a null that would
// read as "no such template".
// isolation-contract: no reactive subscriber. Enumerated by command against
// the only subscribing consumer (vantage-peers-dashboard):
//   grep -rn "api\.missionTemplates\." --include=*.tsx --include=*.ts app components hooks lib → 0 hits.
// So `alsoRefusePreOrg` is safe: no mounted render exists for the throw to crash.
// The webhook in convex/http.ts no longer reads templates.
export const getByName = query({
	args: {
		name: v.string(),
		// The organisation the MCP transport verified for a service-account bearer
		// (R-54, S-35): the read applies that organisation's roster inside the read.
		// Believed from the service account only (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
		// The roster of a non-master bearer the MCP could resolve NO organisation
		// for (S-35, task k17edzy4wpq0ng4cbytgj8ev6n8k0hsd): the read admits the
		// template when its creator is on this roster, by the package's `passesScopeFilter`, the very predicate the MCP's
		// after-read `scopeFilterGet` applies (a "*" entry is its deprecated master
		// signal, so it passes, as it does in the MCP). Believed from the service account only and
		// ignored from anyone else; `verifiedOrg` wins when both are carried.
		callerRoster: presentedRosterValidator,
	},
	returns: v.union(templateDocValidator, v.null()),
	handler: async (ctx, args) => {
		// S-35: the caller's verified org, or failing that its own roster, is applied inside the read (tasks k177e1a9wfz01c1f0h4y4bgz3s8k11m6, k17edzy4wpq0ng4cbytgj8ev6n8k0hsd); a claimless read with neither is served unchanged.
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		requireResolvedCaller(transportScope, "missionTemplates:getByName", {
			alsoRefusePreOrg: true,
			masterOnly: true,
		});
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"missionTemplates:getByName",
		);
		const template = await lookupTemplateByName(ctx, args.name);
		if (template === null) return null;
		// The catalog has no org column; visibility is the MCP's scopeFilterGet rule
		// for a row with a `createdBy` and no `namespace`: the creator is on the
		// caller's roster, or the scope is fleet-wide (the roster's "*" is carried as `fleetWide`). With a claim the scope is
		// the verified org's member scope; without one it is the transport's (master)
		// and nothing narrows.
		if (
			args.verifiedOrg !== undefined &&
			!scope.fleetWide &&
			!isOrchestratorOnOrgRoster(scope, template.createdBy)
		) {
			return null;
		}
		// A presented roster counts for the service-account transport only, and only
		// when no organisation was verified (the verified org's roster decided above).
		// The decision is the package's predicate, in convex/lib/verifiedOrg.ts.
		if (
			!presentedRosterAdmits(
				transportScope,
				args.verifiedOrg,
				args.callerRoster,
				template,
			)
		) {
			return null;
		}
		return template;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listNames — the live source of truth for "which template names exist".
//
// Root cause this closes (Day 159): the mission-template guard hook
// (enforce-mission-template.py) can only be as good as the source it probes.
// Without a query exposing the LIVE table, the only sources available were a
// hardcoded whitelist or a cached/static manifest file — both drift the moment
// a new template is upserted (e.g. orchestrator-config-update-v1), refusing a
// template that genuinely exists. This query IS the live source: wire
// MISSION_TEMPLATE_PROBE_CMD at each station to a command that calls it, so
// the guard always interrogates the real table instead of a stale copy.
//
// Mirrors getByName's soft-delete convention: a template with deletedAt set is
// invisible, exactly like a superseded memory.
// ─────────────────────────────────────────────────────────────────────────────

export const listNames = query({
	args: {
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: v.array(v.string()),
	handler: async (ctx, args) => {
		// Fail-closed READ counterpart of this file's own master-only WRITE gate
		// (`upsert`/`softDelete` below: "the mission-template catalog is shared
		// fleet-wide, never per-org"). Measured against LIVE production at commit
		// bd8c60e9: 33 template names served to a caller presenting NO CREDENTIAL
		// AT ALL. A catalog shared fleet-wide has no tenant to scope to, so the
		// read admits exactly what the write admits: master, nobody else.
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
		//   grep -rn "api\.missionTemplates\." --include=*.tsx app components hooks lib → 0 hits.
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
			"missionTemplates:listNames",
		);
		const fleet = await requireFleetDoor(
			ctx,
			scope,
			"missionTemplates:listNames",
			{ alsoRefusePreOrg: true, operatorHumanMayRead: true },
		);
		if (!fleet) return [];

		// Retired (soft-deleted) templates are narrowed out BEFORE the bound.
		const templates = await ctx.db
			.query("missionTemplates")
			.filter((q) => q.eq(q.field(RETIREMENT.missionTemplates.field), undefined))
			.take(MISSION_TEMPLATES_SCAN_CAP);
		return templates.map((t) => t.name);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// upsert — create or update a template by name
// ─────────────────────────────────────────────────────────────────────────────

export const upsert = mutation({
	args: {
		name: v.string(),
		description: v.optional(v.string()),
		brief: v.optional(v.string()),
		steps: v.array(stepValidator),
		isDefault: v.optional(v.boolean()),
		createdBy: creatorValidator,
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer (convex/lib/verifiedOrg.ts). The catalog is the
		// fleet's: the claim makes the door answer as that organisation's member is
		// (RBAC_DENIED, master-only). Absent = unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.id("missionTemplates"),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("missionTemplates:upsert", …) at mcp-server/src/tools.ts:9109 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		// Master-only fail-closed fix — see the file-header comment block
		// above for the full rationale (shared, unscoped catalog write).
		const transportScope = await withOrgScope(ctx);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"missionTemplates:upsert",
		);
		if (!scope.isMaster) {
			throw new ConvexError(
				"RBAC_DENIED: update_mission_template is a master-only operation — the mission-template catalog is shared fleet-wide, never per-org",
			);
		}

		const now = Date.now();
		// retirement-read: write path (upsert addresses the row by name, retired or not)
		const existing = await ctx.db
			.query("missionTemplates")
			.withIndex("by_name", (q) => q.eq("name", args.name))
			.unique();

		if (existing !== null) {
			await ctx.db.patch(existing._id, {
				description: args.description,
				brief: args.brief ?? existing.brief,
				steps: args.steps,
				isDefault: args.isDefault ?? existing.isDefault,
				updatedAt: now,
			});
			return existing._id;
		}

		return await ctx.db.insert("missionTemplates", {
			name: args.name,
			description: args.description,
			brief: args.brief,
			steps: args.steps,
			isDefault: args.isDefault ?? false,
			createdBy: args.createdBy,
			createdAt: now,
			updatedAt: now,
		});
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// softDelete — marks a mission template as no longer active (audit-preserving)
// Mirrors memories.softDeleteMemory's motif: PATCH a flag rather than hard
// `ctx.db.delete`, so the row (and its history) survives for audit. Templates
// carry no RAG entries, so only the flag-patch half of that motif applies.
// ─────────────────────────────────────────────────────────────────────────────

export const softDelete = mutation({
	args: {
		templateId: v.optional(v.id("missionTemplates")),
		name: v.optional(v.string()),
		// S-28 expand: see `upsert`. A claim is answered as that organisation's
		// member is (RBAC_DENIED, master-only). Absent = unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("missionTemplates:softDelete", …) at mcp-server/src/tools.ts:9276 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
		// Master-only fail-closed fix — see the file-header comment block
		// above for the full rationale (shared, unscoped catalog write).
		// Mirrors the MCP server's own pre-existing `guardMasterOnly` gate on
		// this same tool (soft_delete_mission_template).
		const transportScope = await withOrgScope(ctx);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"missionTemplates:softDelete",
		);
		if (!scope.isMaster) {
			throw new ConvexError(
				"RBAC_DENIED: soft-deleting a mission template is a master-only operation — the mission-template catalog is shared fleet-wide, never per-org",
			);
		}

		if (args.templateId === undefined && args.name === undefined) {
			throw new Error("Provide either templateId or name");
		}

		const template = args.templateId
			? await ctx.db.get(args.templateId)
			: // retirement-read: write path (softDelete is idempotent on a retired row)
				await ctx.db
					.query("missionTemplates")
					.withIndex("by_name", (q) => q.eq("name", args.name as string))
					.unique();

		if (template === null || template === undefined) {
			const ref = args.templateId ?? args.name;
			throw new Error(`Mission template ${ref} not found`);
		}

		await ctx.db.patch(template._id, {
			deletedAt: Date.now(),
			updatedAt: Date.now(),
		});

		return null;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// seed — internal mutation that seeds the "issue-resolution-v2" template
// Call once during initial deployment or via npx convex run missionTemplates:seed
// ─────────────────────────────────────────────────────────────────────────────

export const seed = internalMutation({
	args: {},
	returns: v.id("missionTemplates"),
	handler: async (ctx) => {
		const now = Date.now();
		const name = "issue-resolution-v3";

		const steps = [
			{
				title: "Acknowledge",
				description:
					"Auto-posted GitHub comment confirming receipt and assignment of the issue to the AI orchestrator.",
				tags: ["automated", "github"],
			},
			{
				title: "KB Search",
				description:
					'Search fixPatterns and episodes for similar issues using recall queries. Run: recall query="[issue keywords]" and recall query="[error message]". If match found: document which fix pattern applies in completionNote. If no match: document "No prior pattern found". completionNote is MANDATORY before proceeding.',
				tags: ["research", "kb"],
			},
			{
				title: "Identify & Run Tests",
				description:
					"Grep test suites related to the affected component. Run identified tests and document PASS/FAIL. If the issue involves an external API: run REAL integration tests with actual API calls, not just unit tests.",
				tags: ["testing", "analysis"],
			},
			{
				title: "Write Missing Tests",
				description:
					'Write a test that reproduces the bug. The test MUST FAIL against the current code (this proves the bug exists). Commit the failing test. completionNote MUST contain "X tests FAIL" as proof.',
				tags: ["testing", "tdd"],
			},
			{
				title: "Fix",
				description:
					'Delegate the fix to the appropriate specialist agent. The test written in T3 MUST PASS after the fix is applied. No fix is accepted if the T3 test still fails. completionNote MUST contain "X tests PASS (including regression test)" as proof.',
				tags: ["implementation"],
			},
			{
				title: "Run ALL Tests",
				description:
					"Run the full test suite. Zero regressions are acceptable. Document any failures and resolve them before proceeding.",
				tags: ["testing", "qa"],
			},
			{
				title: "Deploy Dev + Push",
				description:
					"Run `npx convex dev --once` to verify Convex compilation. Push to upstream (NOT origin/fork): `git push upstream fix/issue-{number}`. Then IMMEDIATELY create a PR: `gh pr create --repo {repo} --base main --head fix/issue-{number} --title 'Fix #{number}: ...' --body '...'`. The PR is MANDATORY — never push without creating a PR in the same step.",
				tags: ["deployment", "ci"],
			},
			{
				title: "Verification Preview",
				description:
					"Test the fix on the preview deployment. Confirm the original issue is resolved. Request human confirmation before closing.",
				tags: ["verification", "human-review"],
			},
			{
				title: "Code Review",
				description:
					"Run the code-reviewer agent on the diff. Address all blocking feedback. Document the review outcome and any changes made. Update KB: store the fix pattern in VantagePeers fixPatterns table.",
				tags: ["review", "quality"],
			},
		];

		// retirement-read: write path (seed patches or inserts by name)
		const existing = await ctx.db
			.query("missionTemplates")
			.withIndex("by_name", (q) => q.eq("name", name))
			.unique();

		if (existing !== null) {
			await ctx.db.patch(existing._id, {
				steps,
				description:
					"Issue Resolution Protocol v3 — 9-step structured process (T0-T8) for investigating, fixing, and documenting GitHub issues.",
				isDefault: true,
				updatedAt: now,
			});
			return existing._id;
		}

		return await ctx.db.insert("missionTemplates", {
			name,
			description:
				"Issue Resolution Protocol v3 — 9-step structured process (T0-T8) for investigating, fixing, and documenting GitHub issues.",
			steps,
			isDefault: true,
			createdBy: "system",
			createdAt: now,
			updatedAt: now,
		});
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// instantiateTemplateIntoMission
//
// Creates N tasks from a mission template in one call, one task per step.
// Each task is pre-assigned to the step's declared orchestrator (assignedTo),
// falling back to mission.pilot when the step has none.
//
// After all tasks are inserted (pass 1), a second pass resolves dependsOn
// step-indexes to actual task IDs and patches each dependent task.
// ─────────────────────────────────────────────────────────────────────────────

export const instantiateTemplateIntoMission = mutation({
	args: {
		templateName: v.string(),
		missionId: v.id("missions"),
		context: v.optional(v.record(v.string(), v.string())),
		titlePrefix: v.optional(v.string()),
		callerOrchestrator: v.optional(v.string()),
		// S-28 expand: the organisation the MCP transport verified for a
		// service-account bearer (convex/lib/verifiedOrg.ts). The door then runs
		// as that organisation's member: the mission must be its own and every
		// assignee on its roster. Absent = unchanged.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({
		taskIds: v.array(v.id("tasks")),
		count: v.number(),
	}),
	handler: async (ctx, args) => {
		// write-contract: MCP-transport-only — issued via mcp-server client.mutation("missionTemplates:instantiateTemplateIntoMission", …) at mcp-server/src/tools.ts:9206 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main 2498c00); never a subscribing pre-org client shell. The RBAC_DENIED throw is the R-16 coded refusal the MCP layer catches, not an uncaught Server Error.
		// Fail-closed multi-tenant fix — see the file-header comment block
		// above for the full rationale. Resolved BEFORE either fetch below
		// (mirrors convex/missions.ts update / convex/briefingNotes.ts
		// update): an anonymous caller must get RBAC_DENIED, never "Mission
		// not found" — a get-then-scope order lets missionId existence act
		// as an unauthenticated existence oracle.
		const door = "missionTemplates:instantiateTemplateIntoMission";
		const transportScope = await withOrgScope(ctx);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			door,
		);
		requireResolvedCaller(scope, door, { alsoRefusePreOrg: true });
		// A claim makes the service account act for that organisation: no fleet
		// standing, and no human writer role to judge (as `__actingOrg` does).
		const fleet =
			args.verifiedOrg === undefined && (await hasFleetStanding(ctx, door));

		// 1. Fetch template
		const template = liveOrNull(
			"missionTemplates",
			await ctx.db
				.query("missionTemplates")
				.withIndex("by_name", (q) => q.eq("name", args.templateName))
				.unique(),
		);
		// A soft-deleted template is invisible to reads, like a superseded memory.
		if (template === null) {
			throw new Error(`Template not found: "${args.templateName}"`);
		}

		// 2. Fetch mission
		const mission = await ctx.db.get(args.missionId);
		if (!mission) {
			throw new Error(`Mission not found: ${args.missionId}`);
		}

		// The template catalog is shared/global (no orgId to check), but the
		// TARGET MISSION is org-scoped — a caller may only fan tasks out
		// into its OWN org's mission, never a foreign org's, regardless of
		// which (shared) template name it names. The org is compared by ID.
		if (!fleet && !sameOrg(orgRefOfRow(mission), orgRefOfScope(scope))) {
			throw new ConvexError(
				`RBAC_DENIED: caller may not instantiate a template into mission ${args.missionId} — ${JSON.stringify({ orgSlug: scope.orgSlug, door, reason: "mission-not-in-caller-org" })}`,
			);
		}

		// A member writes only with a writer role, names an acting identity only
		// from its own roster, and may assign a step only to an agent of its own
		// org on its roster -- all by agent ID. The fleet keeps what it had.
		const assigneeLabels = new Set<string>();
		for (const step of template.steps) {
			assigneeLabels.add(step.assignedTo ?? mission.pilot);
		}
		if (!fleet) {
			if (args.verifiedOrg === undefined && scope.serviceTransport !== true) {
				const writerRoles = await loadMemberWriterRoles(ctx, scope.orgSlug);
				relayIdentityRefusal(() =>
					requireWriterRole({ role: scope.orgRole, writerRoles, door, orgSlug: scope.orgSlug }),
				);
			}
			if (args.callerOrchestrator !== undefined) {
				await requireLabelOnScopeRoster(
					ctx,
					scope,
					args.callerOrchestrator,
					"actor",
					door,
				);
			}
			for (const label of assigneeLabels) {
				await requireLabelOnScopeRoster(ctx, scope, label, "assignee", door);
			}
		}
		const now = Date.now();
		// The tasks' tenant: a member's is its own verified org (the mission was just
		// proved to be in it); the fleet's is the target mission's.
		const taskOrgId = fleet ? mission.orgId : (scope.orgSlug ?? undefined);
		// Inherited org columns: a slug only with its permanent ID, else refused.
		const taskClerkOrgId =
			mission.clerkOrgId ?? (await clerkOrgIdForSlug(ctx, mission.orgId));
		// Who created the tasks: the named acting identity, else the fleet's own
		// word for a fleet call, else the verified member (never the fleet word).
		const createdBy =
			args.callerOrchestrator ?? (fleet ? "system" : memberActorOf(scope));

		// Copy the template's brief onto the mission ONLY when the mission
		// doesn't already carry one. Instance-specific fields supplied by the
		// caller at mission creation (pilot, project, name, dates, ...) are
		// never touched here — this patches `brief` alone.
		if (template.brief !== undefined && mission.brief === undefined) {
			await ctx.db.patch(args.missionId, {
				brief: template.brief,
				updatedAt: now,
			});
		}

		// Helper: simple {{key}} interpolation
		const contextMap = args.context;
		function interpolate(text: string): string {
			if (!contextMap) return text;
			return text.replace(/\{\{(\w+)\}\}/g, (match, key) => {
				const val = contextMap[key];
				return val !== undefined ? val : match;
			});
		}

		// Every task inherits the mission's project (billing line). A mission whose
		// project is empty cannot give one, and none is invented: refused before
		// the first insert.
		const taskProject = requireProject(mission.project, door);

		// Pass 1: insert all tasks, record ids by step index
		const taskIds: Array<string & { __tableName: "tasks" }> = [];

		for (const step of template.steps) {
			const title = args.titlePrefix
				? `${args.titlePrefix} ${step.title}`
				: step.title;

			const taskId = await ctx.db.insert("tasks", {
				title,
				description: interpolate(step.description),
				tags: step.tags,
				assignedTo: step.assignedTo ?? mission.pilot,
				assignedToInstance: step.assignedToInstance,
				missionId: args.missionId,
				project: taskProject,
				status: "todo",
				priority: mission.priority,
				createdBy,
				// TENANT: INHERITED from the target mission, not re-derived from
				// the caller. This is genuinely derivable rather than inferred —
				// the task is a child of exactly one mission, and
				// `isMissionAllowedForScope` above has already refused any caller
				// whose scope does not own that mission. Inheriting keeps parent
				// and children in one tenant; re-deriving from the caller could
				// split them if a master caller instantiated into a client's
				// mission (the children would become fleet rows inside a client
				// mission, invisible to the client that owns the parent).
				...(taskOrgId === undefined
					? { clerkOrgId: taskClerkOrgId }
					: {
							orgId: taskOrgId,
							clerkOrgId: requireOrgStamp(
								ORG_ID_COLUMNS,
								taskOrgId,
								taskClerkOrgId,
								door,
							).clerkOrgId,
						}),
				...(await taskActorIdFields(ctx, mission.orgId, {
					createdBy,
					assignedTo: step.assignedTo ?? mission.pilot,
				})),
				createdAt: now,
				updatedAt: now,
			});
			taskIds.push(taskId);
		}

		// Pass 2: resolve dependsOn indexes → task ids
		for (let i = 0; i < template.steps.length; i++) {
			const step = template.steps[i];
			if (!step.dependsOn || step.dependsOn.length === 0) continue;

			for (const depIndex of step.dependsOn) {
				if (depIndex < 0 || depIndex >= taskIds.length) {
					throw new Error(
						`Step ${i} has dependsOn index ${depIndex} which is out of range (template has ${taskIds.length} steps)`,
					);
				}
			}

			const resolvedDeps = step.dependsOn.map((idx) => taskIds[idx]);
			await ctx.db.patch(taskIds[i], { dependsOn: resolvedDeps });
			await syncEdgesOfChild(ctx, taskIds[i], resolvedDeps);
		}

		return { taskIds, count: taskIds.length };
	},
});
