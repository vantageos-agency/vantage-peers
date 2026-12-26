// ─────────────────────────────────────────────────────────────────────────────
// errorMonitorFilters
// ─────────────────────────────────────────────────────────────────────────────
// False-positive filtering for the auto-IRP bot. Two recurring noise classes
// were creating GitHub issues + IRP missions that did not represent real bugs:
//
//   1. RBAC deny-by-default rejections from `tasks:complete` and friends, e.g.
//      `Unauthorized: sigma is not creator or assignee of this task`. These
//      are correct security behavior per memory j573cwcs3znp0xsvtg34x435jh84b0eg
//      ("Never skip auth checks when the field is undefined") — not bugs.
//
//   2. The bot's own self-cascade: `missions:update` ArgumentValidationError
//      with truncated/empty `missionId` values that re-trigger the auto-IRP
//      loop, creating a noise feedback amplifier.
//
// Design notes :
// - Patterns are runtime-configurable via the `errorMonitorFilterRules` table
//   (NOT hardcoded), so Pi/Sigma can tune filters without redeploying. The
//   `DEFAULT_FILTER_RULES` array below is seeded into that table on first run
//   and serves as the in-process fallback if the table is empty (deny-by-noise).
// - `evaluateFilter()` is a pure synchronous function — taking a candidate
//   error + a list of rules — so it is trivially unit-testable without the
//   Convex sandbox. The Convex action layer is responsible for loading rules.
// - Severity semantics :
//     "skip"          → do NOT upsert / create issue
//     "log-only"      → emit console.log, do NOT create issue
//     "create-issue"  → normal flow (default for unmatched errors)
//
// Linked artefacts :
//   memory j573cwcs3znp0xsvtg34x435jh84b0eg  — RBAC review pattern
//   pattern m978zeg4b2e9nx67z2hg5rwgfs85hf7f — root-cause analysis
//   parent  k1794bfcmbv13790cht8aaagp585g9pa — Pi directive Day 50
//   mission k5700zmc41dsa0sav8sft4dpcd85g2a7 — this implementation
// ─────────────────────────────────────────────────────────────────────────────

import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { query } from "./lib/functions";
import {
	requireResolvedCaller,
	verifiedActorValidator,
	withOrgScope,
} from "./lib/auth";
import { requireClaimedCaller } from "./lib/taskDoorClaim";

// Admin-config table (filter rules), not tenant data — 500 active rows is a
// generous bound for the idempotency dedup scan below; the authoritative
// cleanup path (dedupeFilterRules) pages through the full table instead.
const ACTIVE_FILTER_RULES_SCAN_CAP = 500;

// ─────────────────────────────────────────────────────────────────────────────
// Types — pure, no Convex deps so this file can be imported by test code
// ─────────────────────────────────────────────────────────────────────────────

export type FilterSeverity = "skip" | "log-only" | "create-issue";

export interface FilterRule {
	functionName: string; // exact match against Convex identifier ("tasks:complete")
	errorMessageRegex: RegExp;
	reason: string;
	severity: FilterSeverity;
	// v1.0.1 — higher = evaluated first. Treat undefined as 0.
	priority?: number;
	// v1.0.1 — stable tiebreak when two rules share the same priority. Lower
	// `_creationTime` wins (older rule first). Optional because in-process
	// DEFAULT_FILTER_RULES have no creation time; treat undefined as 0.
	creationTime?: number;
	// v1.0.1 — opaque ruleId so the action layer can fire-and-forget a
	// `incrementRuleMatch` mutation when a skip/log-only rule fires. Optional
	// because the in-process DEFAULT_FILTER_RULES fallback has no row.
	ruleId?: string;
}

export interface FilterRuleSerialized {
	functionName: string;
	errorMessageRegex: string; // serialized RegExp source
	regexFlags?: string;
	reason: string;
	severity: FilterSeverity;
	priority?: number;
	creationTime?: number;
	ruleId?: string;
}

export interface FilterDecision {
	shouldCreateIssue: boolean;
	matchedRule: FilterRule | null;
	severity: FilterSeverity; // "create-issue" if no rule matched
}

// ─────────────────────────────────────────────────────────────────────────────
// Default filter rules
// ─────────────────────────────────────────────────────────────────────────────
// Seeded into `errorMonitorFilterRules` on first run; also acts as the
// in-process fallback when the runtime table is empty.

export const DEFAULT_FILTER_RULES: ReadonlyArray<FilterRule> = [
	{
		functionName: "tasks:complete",
		errorMessageRegex: /Unauthorized: \w+ is not creator or assignee/,
		reason: "RBAC deny-by-default — by design per memory j573cwcs",
		severity: "skip",
	},
	{
		functionName: "missions:update",
		// Truncated id ends in `...` (≤15 chars before the ellipsis) OR empty
		// string. Two alternatives joined under a single regex for the canonical
		// validator-error shape emitted by Convex.
		errorMessageRegex:
			/ArgumentValidationError.*Path: \.missionId.*Value: "(?:[^"]{0,15}\.\.\."|")/,
		reason: "Truncated/empty missionId — likely self-cascade from auto-IRP bot",
		severity: "skip",
	},
	// Day 90 — transient retry-class entry. Issue #632 surfaced a Convex
	// "Server Error\nRequest ID: ..." wrapping a ConvexError that succeeded on
	// the immediate caller-side retry. These transient envelope errors should
	// NEVER produce a GitHub issue + IRP cascade. The wildcard functionName
	// "*" is detected by evaluateFilter() as a match-any.
	{
		functionName: "*",
		errorMessageRegex: /Server Error\s*\n\s*Request ID:/,
		reason: "Transient retry-class error (Server Error + Request ID envelope) — D90 #632",
		severity: "skip",
		priority: 100,
	},
	// Day 98 (k17fzba8) — ConvexError typed business-error filter. Audit Day 92
	// surfaced 11 of 15 open auto-IRP issues as typed business errors (CLIENT_REVOKED,
	// TASK_BLOCKED, TASK_UNAUTHORIZED, NOT_FOUND, reason-too-short, etc.). These are
	// the contract's deliberate refusals — `throw new ConvexError({code,...})` shapes
	// surfacing as "Uncaught ConvexError:" in the platform log — NOT real bugs and
	// NOT crashes. They belong in audit logs + occurrence counters, not in the IRP
	// cascade. Severity = "log-only": the poll logs the group and drops it BEFORE any
	// errorLogs row is written (no row, no GitHub issue), and counts the drop under
	// the `filter-log-only` predicate (`errorMonitor:listMonitorHealth` `drops`). "Uncaught Error:" (without
	// "ConvexError") still produces an issue because that is a real unhandled crash.
	{
		functionName: "*",
		errorMessageRegex: /Uncaught ConvexError:/,
		reason: "Typed ConvexError business error — expected contract refusal, not a bug. Day 98 Cat D k17fzba8.",
		severity: "log-only",
		priority: 90,
	},
	// Issue #1132 -- stale/pre-rename Convex function identifiers. Diagnostic
	// confirmed the caller-side defect is ALREADY FIXED: no live code
	// references these 9 names anymore (callers were migrated to the correct
	// post-rename identifiers, e.g. `memories:getMemory`, `issues:getByRepoNumber`,
	// `tasks:list`). The recurring "Could not find public function for 'X'"
	// noise now originates from old-deployed/external clients still calling
	// pre-rename mappings, not from a live bug in this repo. Demoted to
	// "log-only" (still recorded for trend analysis) instead of "skip" so the
	// catalogue keeps visibility if the volume spikes. The alternation is
	// closed on both sides by the literal quotes surrounding the function
	// name in the error message, so it matches ONLY these 9 exact names --
	// a genuinely new missing-function error (any other name) still falls
	// through to "create-issue".
	{
		functionName: "*",
		errorMessageRegex:
			/Could not find public function for '(?:tasks:listTasks|memories:getById|memories:list|memories:get|memories:recall|diary:getById|licenses:get|issues:get|missionTemplates:getMissionTemplateByName)'/,
		reason:
			"Stale pre-rename function identifier from old-deployed/external caller -- #1132, caller-side already fixed on live code",
		severity: "log-only",
		priority: 80,
	},
];

// ─────────────────────────────────────────────────────────────────────────────
// Transient classification — pure, no Convex deps
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns true iff the error message matches a known TRANSIENT retry-class
 * shape — typically a Convex `Server Error\nRequest ID: <id>` envelope that
 * succeeded on immediate retry. These messages should never escalate to a
 * GitHub issue or IRP cascade regardless of recurrence count.
 *
 * Day 90 #632 specific shape :
 *   Server Error
 *   Request ID: deadbeef
 *   ConvexError: {"code":"TASK_START_BLOCKED",...}
 */
export function isTransientErrorMessage(errorMessage: string): boolean {
	return /Server Error\s*\n\s*Request ID:/.test(errorMessage);
}

// ─────────────────────────────────────────────────────────────────────────────
// Pure evaluator — the unit-testable core
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Decide whether an error should propagate to GitHub-issue creation.
 * Pure function — no I/O, no globals. Caller passes in the rule set.
 *
 * Rule match = (functionName === rule.functionName) AND
 *              rule.errorMessageRegex.test(errorMessage).
 *
 * v1.0.1 — rules are evaluated in priority order: highest `priority` first,
 * with `_creationTime` ascending as the stable tiebreaker. Treat undefined
 * priority as 0 and undefined creationTime as 0. The first match wins.
 *
 * On match : returns the rule's severity. "skip" / "log-only" → no issue.
 * No match : returns severity "create-issue", shouldCreateIssue = true.
 */
export function evaluateFilter(
	candidate: { functionName: string; errorMessage: string },
	rules: ReadonlyArray<FilterRule> = DEFAULT_FILTER_RULES,
): FilterDecision {
	// Sort copy — don't mutate the caller's array.
	const sorted = [...rules].sort((a, b) => {
		const pa = a.priority ?? 0;
		const pb = b.priority ?? 0;
		if (pa !== pb) return pb - pa; // higher priority first
		const ca = a.creationTime ?? 0;
		const cb = b.creationTime ?? 0;
		return ca - cb; // older creation time first (stable tiebreak)
	});
	for (const rule of sorted) {
		// "*" matches any functionName (D90 transient classifier hook)
		if (
			rule.functionName !== "*" &&
			rule.functionName !== candidate.functionName
		)
			continue;
		// Re-create RegExp per call to avoid stateful `lastIndex` if /g is used.
		const re = new RegExp(
			rule.errorMessageRegex.source,
			rule.errorMessageRegex.flags,
		);
		if (re.test(candidate.errorMessage)) {
			return {
				shouldCreateIssue: rule.severity === "create-issue",
				matchedRule: rule,
				severity: rule.severity,
			};
		}
	}
	return {
		shouldCreateIssue: true,
		matchedRule: null,
		severity: "create-issue",
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Pending-alias release helpers — pure, no Convex deps
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The set of Convex function names that accept a `status` field which may
 * carry a new status alias during the pre-deploy smoke window.
 */
const ALIAS_FUNCTION_NAMES = [
	"tasks:list",
	"missions:list",
	"tasks:listByMission",
	"briefingNotes:list",
] as const;

/**
 * Synthesise transient FilterRules for status aliases that are part of an
 * in-flight release but have not yet reached prod. For each alias, one rule
 * per function name is produced so ArgumentValidationError noise during
 * pre-deploy smoke does not spawn GitHub issues.
 *
 * Call `setPendingAliasReleases` BEFORE the pre-deploy smoke run; call it
 * again with an empty array once the deploy is live in prod.
 */
export function synthesizePendingAliasRules(
	pendingAliases: string[],
): FilterRule[] {
	const rules: FilterRule[] = [];
	for (const alias of pendingAliases) {
		for (const functionName of ALIAS_FUNCTION_NAMES) {
			rules.push({
				functionName,
				// Matches: ArgumentValidationError … Path: .status … Value: "<alias>"
				errorMessageRegex: new RegExp(
					`ArgumentValidationError.*Path: \\.status.*Value: "${alias}"`,
				),
				reason: `Pending alias release: ${alias} not yet deployed`,
				severity: "skip",
			});
		}
	}
	return rules;
}

/**
 * Convenience boolean: is this candidate error suppressed because `alias` is
 * in the pending-alias list?
 */
export function isPendingAliasError(
	candidate: { functionName: string; errorMessage: string },
	pendingAliases: string[],
): boolean {
	const rules = synthesizePendingAliasRules(pendingAliases);
	return !evaluateFilter(candidate, rules).shouldCreateIssue;
}

/**
 * Convenience boolean wrapper used by hot-path callers.
 */
export function shouldCreateIssue(
	candidate: { functionName: string; errorMessage: string },
	rules: ReadonlyArray<FilterRule> = DEFAULT_FILTER_RULES,
): boolean {
	return evaluateFilter(candidate, rules).shouldCreateIssue;
}

// ─────────────────────────────────────────────────────────────────────────────
// Serialization helpers (DB ↔ runtime)
// ─────────────────────────────────────────────────────────────────────────────

export function deserializeRule(raw: FilterRuleSerialized): FilterRule {
	return {
		functionName: raw.functionName,
		errorMessageRegex: new RegExp(raw.errorMessageRegex, raw.regexFlags ?? ""),
		reason: raw.reason,
		severity: raw.severity,
		priority: raw.priority,
		creationTime: raw.creationTime,
		ruleId: raw.ruleId,
	};
}

export function serializeRule(rule: FilterRule): FilterRuleSerialized {
	return {
		functionName: rule.functionName,
		errorMessageRegex: rule.errorMessageRegex.source,
		regexFlags: rule.errorMessageRegex.flags || undefined,
		reason: rule.reason,
		severity: rule.severity,
		priority: rule.priority,
		creationTime: rule.creationTime,
		ruleId: rule.ruleId,
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Convex layer — load + seed runtime rules
// ─────────────────────────────────────────────────────────────────────────────

const severityValidator = v.union(
	v.literal("skip"),
	v.literal("log-only"),
	v.literal("create-issue"),
);

/**
 * Internal: load active rules from `errorMonitorFilterRules`, plus any
 * synthesized rules for pending alias releases from `errorMonitorConfig`.
 * If the errorMonitorFilterRules table is empty (cold start), uses the
 * in-process DEFAULT_FILTER_RULES so noise filtering works on day-one.
 *
 * Synthesized pending-alias rules are appended AFTER DB rules — they have
 * no persistent ruleId so `incrementRuleMatch` is never called for them.
 */
export const loadActiveRules = internalQuery({
	args: {},
	returns: v.array(
		v.object({
			functionName: v.string(),
			errorMessageRegex: v.string(),
			regexFlags: v.optional(v.string()),
			reason: v.string(),
			severity: severityValidator,
			priority: v.optional(v.number()),
			creationTime: v.optional(v.number()),
			ruleId: v.optional(v.string()),
		}),
	),
	handler: async (ctx) => {
		const rows = await ctx.db
			.query("errorMonitorFilterRules")
			.withIndex("by_active", (q) => q.eq("active", true))
			.take(200);

		const dbRules: FilterRuleSerialized[] =
			rows.length === 0
				? DEFAULT_FILTER_RULES.map(serializeRule)
				: rows.map((r) => ({
						functionName: r.functionName,
						errorMessageRegex: r.errorMessageRegex,
						regexFlags: r.regexFlags,
						reason: r.reason,
						severity: r.severity,
						priority: r.priority,
						creationTime: r._creationTime,
						ruleId: r._id as string,
					}));

		// Load pending alias list from config table (key = "pendingAliasReleases").
		const configRow = await ctx.db
			.query("errorMonitorConfig")
			.withIndex("by_key", (q) => q.eq("key", "pendingAliasReleases"))
			.unique();
		const pendingAliases: string[] = configRow?.value ?? [];

		const synthesized = synthesizePendingAliasRules(pendingAliases).map(
			serializeRule,
		);

		return [...dbRules, ...synthesized];
	},
});

/**
 * Seed defaults if the table is empty. Idempotent — safe to call from a cron
 * or one-shot mutation. Returns the number of rows inserted.
 */
export const seedDefaultRules = internalMutation({
	args: {},
	returns: v.number(),
	handler: async (ctx) => {
		const existing = await ctx.db.query("errorMonitorFilterRules").take(1);
		if (existing.length > 0) return 0;
		let inserted = 0;
		for (const rule of DEFAULT_FILTER_RULES) {
			const s = serializeRule(rule);
			await ctx.db.insert("errorMonitorFilterRules", {
				functionName: s.functionName,
				errorMessageRegex: s.errorMessageRegex,
				regexFlags: s.regexFlags,
				reason: s.reason,
				severity: s.severity,
				active: true,
				createdAt: Date.now(),
			});
			inserted++;
		}
		return inserted;
	},
});

// Public admin surface — used by Sigma/Pi to add or disable a rule at runtime.

// Dedup key — the 4-tuple that defines "the same rule" for idempotency
// purposes. `reason` and `priority` are intentionally excluded: two calls
// that differ only in wording/priority for an otherwise-identical matcher
// are still the same functional rule and must not duplicate rows.
function sameRuleTuple(
	a: { functionName: string; errorMessageRegex: string; regexFlags?: string; severity: FilterSeverity },
	b: { functionName: string; errorMessageRegex: string; regexFlags?: string; severity: FilterSeverity },
): boolean {
	return (
		a.functionName === b.functionName &&
		a.errorMessageRegex === b.errorMessageRegex &&
		(a.regexFlags ?? "") === (b.regexFlags ?? "") &&
		a.severity === b.severity
	);
}

// v1.0.2 — converted to internalMutation. addFilterRule/disableFilterRule
// were PUBLIC mutations with no auth check: any client could insert a broad
// `functionName:"*"` skip rule and silence ALL GitHub-issue creation
// (DoS-adjacent suppression surface). Same precedent as
// `setPendingAliasReleases` below (Eta delta-review PR #530). Grep of
// mcp-server/src + convex confirmed no live public caller (MCP tool or
// dashboard) — only test code called `api.errorMonitorFilters.addFilterRule`.
// Runtime/admin usage via `npx convex run ... --prod` (deploy key) can still
// call internalMutation, so this does not break the orchestrator's use.
export const addFilterRule = internalMutation({
	args: {
		functionName: v.string(),
		errorMessageRegex: v.string(),
		regexFlags: v.optional(v.string()),
		reason: v.string(),
		severity: severityValidator,
		priority: v.optional(v.number()),
	},
	returns: v.id("errorMonitorFilterRules"),
	handler: async (ctx, args) => {
		// Validate the regex compiles before persisting — fail fast.
		try {
			new RegExp(args.errorMessageRegex, args.regexFlags ?? "");
		} catch (err) {
			throw new Error(`Invalid errorMessageRegex: ${(err as Error).message}`);
		}

		// Idempotency guard — an identical ACTIVE rule (same functionName,
		// errorMessageRegex, regexFlags, severity) is a no-op that returns the
		// existing row's _id instead of inserting a duplicate. Table is small
		// (admin config, not tenant data), so an in-memory scan over the active
		// index is acceptable and avoids a new compound index for a rare path.
		// Bounded via `.take(ACTIVE_FILTER_RULES_SCAN_CAP)` rather than
		// `.collect()` — the very bug this mutation fixes proves the table can
		// grow unexpectedly (11 dup rows found in prod). A duplicate created
		// beyond the first ACTIVE_FILTER_RULES_SCAN_CAP active rows would not be
		// caught here; that is an acceptable degradation for an admin table
		// (dedupeFilterRules below is the authoritative cleanup path and pages
		// through the full table).
		const activeRules = await ctx.db
			.query("errorMonitorFilterRules")
			.withIndex("by_active", (q) => q.eq("active", true))
			.take(ACTIVE_FILTER_RULES_SCAN_CAP);
		const existing = activeRules.find((r) => sameRuleTuple(r, args));
		if (existing) {
			return existing._id;
		}

		return await ctx.db.insert("errorMonitorFilterRules", {
			functionName: args.functionName,
			errorMessageRegex: args.errorMessageRegex,
			regexFlags: args.regexFlags,
			reason: args.reason,
			severity: args.severity,
			active: true,
			createdAt: Date.now(),
			priority: args.priority,
		});
	},
});

/**
 * Admin dedup helper — collapses groups of active rules sharing the same
 * (functionName, errorMessageRegex, regexFlags, severity) tuple down to one
 * (the oldest, by `createdAt` then `_creationTime` as tiebreak), disabling
 * the rest via the existing `active:false` soft-disable convention.
 *
 * Idempotent — running it twice disables nothing on the second pass, since
 * after the first pass each group has exactly one active member left.
 *
 * Intended for one-shot runtime use by an orchestrator (e.g. to collapse
 * accidental duplicates created by repeated `addFilterRule` calls prior to
 * this idempotency guard shipping). Never called from the hot path.
 */
// Safety cap for `dedupeFilterRules` — this is an admin table, not tenant
// data, so `.collect()` is normally acceptable, but the very bug this
// mutation fixes proves the table CAN grow unexpectedly (11 dup rows found
// in prod). Rather than an unbounded `.collect()`, page through in bounded
// batches and warn (not throw) if the cap is hit — dedupe is a cleanup tool,
// so partial progress on an oversized table is safer than aborting: a
// second invocation continues collapsing what's left (idempotent).
const DEDUPE_PAGE_SIZE = 500;
const DEDUPE_MAX_ROWS = 5000;

export const dedupeFilterRules = internalMutation({
	args: {},
	returns: v.number(),
	handler: async (ctx) => {
		type ActiveRule = {
			_id: import("./_generated/dataModel").Id<"errorMonitorFilterRules">;
			functionName: string;
			errorMessageRegex: string;
			regexFlags?: string;
			severity: FilterSeverity;
			createdAt: number;
			_creationTime: number;
		};
		const activeRules: ActiveRule[] = [];
		let cursor: string | null = null;
		for (;;) {
			const page = await ctx.db
				.query("errorMonitorFilterRules")
				.withIndex("by_active", (q) => q.eq("active", true))
				.paginate({ cursor, numItems: DEDUPE_PAGE_SIZE });
			activeRules.push(...page.page);
			if (activeRules.length >= DEDUPE_MAX_ROWS) {
				console.warn(
					`[dedupeFilterRules] hit DEDUPE_MAX_ROWS=${DEDUPE_MAX_ROWS} active rows — ` +
						"stopping early, table is larger than expected for an admin config " +
						"table. Re-run after this pass; dedupe is idempotent.",
				);
				break;
			}
			if (page.isDone) break;
			cursor = page.continueCursor;
		}

		const groups = new Map<string, typeof activeRules>();
		for (const rule of activeRules) {
			const key = [
				rule.functionName,
				rule.errorMessageRegex,
				rule.regexFlags ?? "",
				rule.severity,
			].join(" ");
			const group = groups.get(key);
			if (group) {
				group.push(rule);
			} else {
				groups.set(key, [rule]);
			}
		}

		let disabled = 0;
		for (const group of groups.values()) {
			if (group.length <= 1) continue;
			const sorted = [...group].sort((a, b) => {
				if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
				return a._creationTime - b._creationTime;
			});
			// Keep the oldest (index 0), disable the rest.
			for (const rule of sorted.slice(1)) {
				await ctx.db.patch(rule._id, { active: false });
				disabled++;
			}
		}
		return disabled;
	},
});

// v1.0.1 — observability counter bump. Called fire-and-forget from
// pollDeploymentLogs when a rule's severity is "skip" or "log-only" so
// operators can see which filter rules are actually firing in prod and
// which ones are dead weight.
export const incrementRuleMatch = internalMutation({
	args: { ruleId: v.id("errorMonitorFilterRules") },
	returns: v.null(),
	handler: async (ctx, args) => {
		const row = await ctx.db.get(args.ruleId);
		if (!row) return null;
		await ctx.db.patch(args.ruleId, {
			matchCount: (row.matchCount ?? 0) + 1,
			lastMatchedAt: Date.now(),
		});
		return null;
	},
});

// v1.0.2 — converted to internalMutation, same rationale as addFilterRule
// above (no live public caller; DoS-adjacent surface if left public).
export const disableFilterRule = internalMutation({
	args: { ruleId: v.id("errorMonitorFilterRules") },
	returns: v.null(),
	handler: async (ctx, args) => {
		const row = await ctx.db.get(args.ruleId);
		if (row) {
			await ctx.db.patch(args.ruleId, { active: false });
		}
		return null;
	},
});

export const listFilterRules = query({
	args: {
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: v.array(
		v.object({
			_id: v.id("errorMonitorFilterRules"),
			_creationTime: v.number(),
			functionName: v.string(),
			errorMessageRegex: v.string(),
			regexFlags: v.optional(v.string()),
			reason: v.string(),
			severity: severityValidator,
			active: v.boolean(),
			createdAt: v.number(),
			lastMatchedAt: v.optional(v.number()),
			matchCount: v.optional(v.number()),
			priority: v.optional(v.number()),
		}),
	),
	handler: async (ctx, args) => {
		// Fail-closed READ. Measured against LIVE production at commit bd8c60e9:
		// 15 rows served to a caller presenting NO CREDENTIAL AT ALL — no identity
		// was consulted. Every WRITE on this table is already an
		// `internalMutation` (addFilterRule/disableFilterRule/dedupeFilterRules
		// above), i.e. structurally unreachable from `api.*`; this READ was the
		// only public door and it had no lock. `errorMonitorFilterRules` carries
		// no orgId column — it configures the fleet's own noise filtering, which
		// also discloses which internal functions fail often enough to need
		// silencing. Master only, exactly as the writes are internal only.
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
		//   grep -rn "api\.errorMonitorFilters\." --include=*.tsx app components hooks lib → 0 hits.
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
			"errorMonitorFilters:listFilterRules",
		);
		// An ORDINARY member of an active organisation is resolved and is still not
		// the fleet master: there is nothing to serve it, and `[]` would be the
		// bytes of "no rules exist". `masterOnly` refuses it with RBAC_DENIED, so
		// this handler holds no membership gate of its own.
		requireResolvedCaller(scope, "errorMonitorFilters:listFilterRules", {
			alsoRefusePreOrg: true,
			masterOnly: true,
		});

		return await ctx.db
			.query("errorMonitorFilterRules")
			.order("desc")
			.take(200);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Pending-alias release config — dynamic filter management
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns the current list of status aliases that are pending deployment.
 * Returns an empty array when no aliases are pending (the normal state after
 * a successful prod deploy).
 *
 * Doctrine: add aliases BEFORE pre-deploy smoke; remove (set []) once deployed.
 */
export const getPendingAliasReleases = query({
	args: {
		verifiedActor: v.optional(verifiedActorValidator),
	},
	returns: v.array(v.string()),
	handler: async (ctx, args) => {
		// GATE — fleet master only, resolved BEFORE any row is read. `errorMonitorConfig`
		// carries no orgId/tenant column (fleet-internal), so there is no per-org
		// slice to scope a member to: serving any member would serve every
		// tenant's rows. Same helper and code as `issues:listByStatus`.
		// isolation-contract: no reactive subscriber. Enumerated by command
		// against vantage-peers-dashboard:
		//   grep -rn "api\.errorMonitorFilters\." --include=*.tsx --include=*.ts \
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
			"errorMonitorFilters:getPendingAliasReleases",
		);
		requireResolvedCaller(scope, "errorMonitorFilters:getPendingAliasReleases", {
			alsoRefusePreOrg: true,
			masterOnly: true,
		});
		const row = await ctx.db
			.query("errorMonitorConfig")
			.withIndex("by_key", (q) => q.eq("key", "pendingAliasReleases"))
			.unique();
		return row?.value ?? [];
	},
});

/**
 * Upsert the list of status aliases that are pending deployment.
 * Pass an empty array to clear (post-deploy state).
 *
 * v1.0.1 — converted to internalMutation per Eta delta-review PR #530 :
 * public mutation was a DoS surface against the auto-IRP pipeline. Lifecycle
 * operation only — invoke via internal action / script, never from MCP.
 */
export const setPendingAliasReleases = internalMutation({
	args: { aliases: v.array(v.string()) },
	returns: v.null(),
	handler: async (ctx, args) => {
		const existing = await ctx.db
			.query("errorMonitorConfig")
			.withIndex("by_key", (q) => q.eq("key", "pendingAliasReleases"))
			.unique();
		if (existing) {
			await ctx.db.patch(existing._id, {
				value: args.aliases,
				updatedAt: Date.now(),
			});
		} else {
			await ctx.db.insert("errorMonitorConfig", {
				key: "pendingAliasReleases",
				value: args.aliases,
				updatedAt: Date.now(),
			});
		}
		return null;
	},
});
