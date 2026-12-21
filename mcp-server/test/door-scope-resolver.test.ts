/**
 * ONE scope resolver for every door call (task k176y0q5jcz3m8m673bf61kva98h49js).
 *
 * Three pins:
 *   1. DOOR_SCOPE matches each door's Convex validator: a door that accepts
 *      verifiedPerson / verifiedOrg / seatOrgSlug is declared with exactly those.
 *   2. Every tools.ts call to such a door goes through the resolver, naming that
 *      door; no tool composes scope by hand any more.
 *   3. A pure refactor elsewhere: for every call site x caller kind x acting
 *      name, the resolver yields the SAME args the four retired helpers did
 *      (reproduced verbatim below as LEGACY), except the declared defect rows
 *      (a write door that forwarded less org scope than its read sibling) and the
 *      declared unreachable rows.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as briefingNotes from "../../convex/briefingNotes";
import * as businessUnits from "../../convex/businessUnits";
import * as diary from "../../convex/diary";
import * as episodes from "../../convex/episodes";
import * as erase from "../../convex/erase";
import * as errorMonitor from "../../convex/errorMonitor";
import * as fixPatterns from "../../convex/fixPatterns";
import * as githubOwnerBinding from "../../convex/githubOwnerBinding";
import * as githubRepoMapping from "../../convex/githubRepoMapping";
import * as issues from "../../convex/issues";
import * as kb from "../../convex/kb";
import * as kbMutations from "../../convex/kbMutations";
import * as mandates from "../../convex/mandates";
import * as mcpEvents from "../../convex/mcpEvents";
import * as memories from "../../convex/memories";
import * as messages from "../../convex/messages";
import * as missions from "../../convex/missions";
import * as missionTemplates from "../../convex/missionTemplates";
import * as okfBundleNode from "../../convex/okfBundleNode";
import * as orgRoster from "../../convex/orgRoster";
import * as profiles from "../../convex/profiles";
import * as recurringTasks from "../../convex/recurringTasks";
import * as tasks from "../../convex/tasks";
import * as toolUsage from "../../convex/toolUsage";
import {
	type OAuthContext,
	personActorOf,
	resolveSeatOrg,
} from "../src/auth.js";
import {
	DOOR_SCOPE,
	type DoorScopeArgs,
	type DoorScopeFacts,
	resolveDoorScope,
} from "../src/doorScope.js";
import { VERIFIED_ACTOR_DOORS, verifiedActorOf } from "../src/verifiedActor.js";
import {
	claimsItsDoorPerDoor,
	doorClaimDoors,
	enclosingUnit,
	parseToolsSource,
	resolverDoorsIn,
} from "./tools-source-ast.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOLS_SRC = readFileSync(resolve(HERE, "../src/tools.ts"), "utf8");
// tools.ts read as a syntax tree (tools-source-ast.ts): pins 2 and 3 measure
// code, never its layout.
const TOOLS_AST = parseToolsSource(TOOLS_SRC);

// Named functions of tools.ts that call a door OUTSIDE every defineTool
// handler, each with its reason. A door call outside a handler and outside
// these helpers fails pin 2, naming the call.
const DOOR_HELPERS = new Set([
	// list_peers' directory doors, claimed through claimFor(convex.caller, ...)
	// in a module-level helper outside the registerTools closure.
	"listPeersFromOrgRoster",
	// The delegation guard's roster doors, called from the guardDelegation
	// closure in registerTools that every assigning tool shares.
	"guardDelegation",
]);

const MODULES: Record<string, Record<string, unknown>> = {
	briefingNotes,
	businessUnits,
	diary,
	episodes,
	erase,
	errorMonitor,
	fixPatterns,
	githubOwnerBinding,
	githubRepoMapping,
	issues,
	kb,
	kbMutations,
	mandates,
	mcpEvents,
	memories,
	messages,
	missions,
	missionTemplates,
	okfBundleNode,
	orgRoster,
	profiles,
	recurringTasks,
	tasks,
	toolUsage,
};
const SCOPE_ARGS = [
	"verifiedPerson",
	"verifiedOrg",
	"seatOrgSlug",
	"seatOrgClerkId",
] as const;

function acceptedScopeArgs(door: string): string[] {
	const [mod, fn] = door.split(":");
	const reg = MODULES[mod]?.[fn] as { exportArgs?: () => string } | undefined;
	if (reg?.exportArgs === undefined)
		throw new Error(`no registered door ${door}`);
	const args = JSON.parse(reg.exportArgs()) as {
		type: string;
		value: Record<string, unknown>;
	};
	return SCOPE_ARGS.filter((a) => a in args.value);
}

describe("pin 1 — DOOR_SCOPE is the door's own validator", () => {
	for (const [door, rule] of Object.entries(DOOR_SCOPE)) {
		it(door, () => {
			const declared = SCOPE_ARGS.filter((a) => rule[a] !== undefined);
			expect(declared).toEqual(acceptedScopeArgs(door));
		});
	}
});

describe("pin 2b — the KB tools (tools/kbIngest.ts) call their doors through the resolver", () => {
	const KB_SRC = readFileSync(
		resolve(HERE, "../src/tools/kbIngest.ts"),
		"utf8",
	);
	// The KB tool file read as a syntax tree (tools-source-ast.ts), like tools.ts.
	const KB_AST = parseToolsSource(KB_SRC, "tools/kbIngest.ts");
	// Its convex.mutation / convex.action calls (the KB tools call no query door).
	const calls = KB_AST.doorCalls.filter((c) => {
		const callee = c.call.expression as { name?: { text?: string } };
		return ["mutation", "action"].includes(callee.name?.text ?? "");
	});
	it("finds the five KB door calls, each naming its door", () => {
		expect(calls.length).toBe(5);
		// A door that is not a string literal cannot be checked below: it fails here.
		expect(
			calls.filter((c) => c.door === null).map((c) => `@${c.line}`),
		).toEqual([]);
	});
	it("each names its door in a claimFor call (doorCall.ts) within the same call", () => {
		const missing: string[] = [];
		for (const c of calls) {
			const door = c.door as string;
			// The resolver is searched inside the door call's own node (its arguments).
			if (
				DOOR_SCOPE[door] === undefined ||
				!resolverDoorsIn(c.call).includes(door)
			)
				missing.push(`${door}@${c.line}`);
		}
		expect(missing).toEqual([]);
	});
});

describe("pin 2 — every scope-taking door call goes through the resolver", () => {
	// Every convex.mutation|query|action call of tools.ts whose door is a string
	// literal. A call whose door is NOT a literal is accepted only when its own
	// arguments claim that same identifier per door through
	// claimForAnyDoor(caller, <identifier>) (the send_message state checks,
	// OTHER_FILE_SITES below); any other non-literal door call fails here.
	const calls = TOOLS_AST.doorCalls.filter((c) => c.door !== null);

	it("every door call names its door, or claims it per door through claimForAnyDoor", () => {
		const unreadable: string[] = [];
		for (const c of TOOLS_AST.doorCalls) {
			if (c.door !== null) continue;
			if (!claimsItsDoorPerDoor(c.call))
				unreadable.push(
					`${c.call.arguments[0]?.getText(TOOLS_AST.sf) ?? "<no door>"}@${c.line}`,
				);
		}
		expect(unreadable).toEqual([]);
	});

	it("no tool composes scope by hand", () => {
		for (const retired of [
			"personDoorArgs(",
			"seatOrgDoorArgs(",
			"verifiedOrgArgs(",
			"inboxOrgArgs(",
			"verifiedOrg: { orgSlug",
			"verifiedPerson: { accessTokenHash",
			"seatOrgSlug:",
			"seatOrgClerkId:",
		]) {
			expect(TOOLS_SRC.includes(retired), retired).toBe(false);
		}
	});

	it("a call to a door in DOOR_SCOPE names that door in a resolver call within its handler", () => {
		const missing: string[] = [];
		for (const c of calls) {
			const door = c.door as string;
			if (DOOR_SCOPE[door] === undefined) continue;
			// The unit is the defineTool handler enclosing the call, or a declared
			// helper (DOOR_HELPERS); a call in neither throws, naming it.
			const unit = enclosingUnit(
				TOOLS_AST,
				c.call,
				DOOR_HELPERS,
				`door call ${door}@${c.line}`,
			);
			// The resolver call: doorClaim / doorClaimOrDenial in the registerTools closure,
			// or claimFor(convex.caller, ...) in a helper outside it (listPeersFromOrgRoster).
			if (!resolverDoorsIn(unit.node).includes(door)) {
				missing.push(`${door}@${c.line} (${unit.kind} ${unit.name})`);
			}
		}
		expect(missing).toEqual([]);
	});

	it("a door called by a tool whose validator accepts a scope argument is in DOOR_SCOPE", () => {
		const undeclared = new Set<string>();
		for (const c of calls) {
			const door = c.door as string;
			const mod = door.split(":")[0];
			// A verified-actor door is claimed by doorClaim (the agent ID), not by a
			// DOOR_SCOPE entry: its validator may still list a scope argument.
			if (
				DOOR_SCOPE[door] !== undefined ||
				VERIFIED_ACTOR_DOORS.has(door) ||
				MODULES[mod] === undefined
			)
				continue;
			if (acceptedScopeArgs(door).length > 0) undeclared.add(door);
		}
		expect([...undeclared]).toEqual([]);
	});
});

// ── LEGACY: the four retired helpers of tools.ts at origin/main 010edc9a,
// verbatim in behaviour (only the closure over oauthCtx became a parameter).
type Ctx = OAuthContext | undefined;
const legacyVerifiedOrgOf = (ctx: Ctx): string | undefined => {
	if (!ctx || ctx.isMaster || ctx.clerkJwt !== undefined) return undefined;
	return ctx.actor?.orgSlug ?? ctx.clerkOrgSlug;
};
const legacyPerson = (ctx: Ctx, acting: string | undefined): DoorScopeArgs =>
	acting === undefined &&
	personActorOf(ctx) !== undefined &&
	ctx?.accessTokenHash !== undefined
		? { verifiedPerson: { accessTokenHash: ctx.accessTokenHash } }
		: {};
const legacyOrg = (ctx: Ctx): DoorScopeArgs => {
	const orgSlug = legacyVerifiedOrgOf(ctx);
	return orgSlug !== undefined ? { verifiedOrg: { orgSlug } } : {};
};
const legacyInbox = (ctx: Ctx, acting: string | undefined): DoorScopeArgs =>
	verifiedActorOf(ctx) !== undefined ||
	Object.keys(legacyPerson(ctx, acting)).length > 0
		? {}
		: legacyOrg(ctx);
const legacySeat = (
	ctx: Ctx,
	acting: string | undefined,
): { args: DoorScopeArgs } | { denied: string } => {
	if (Object.keys(legacyPerson(ctx, acting)).length > 0) return { args: {} };
	const seat = resolveSeatOrg(ctx);
	if (seat.kind === "refused") return { denied: seat.error };
	return seat.kind === "org"
		? { args: { seatOrgSlug: seat.orgSlug } }
		: { args: {} };
};

type Legacy = (
	ctx: Ctx,
	acting: string | undefined,
) => { args: DoorScopeArgs } | { denied: string };
const org: Legacy = (ctx) => ({ args: legacyOrg(ctx) });
const personOnly: Legacy = (ctx, a) => ({ args: legacyPerson(ctx, a) });
const personAndOrg: Legacy = (ctx, a) => ({
	args: { ...legacyPerson(ctx, a), ...legacyOrg(ctx) },
});
// A person door whose org rides only when no person proof does ("unless-person").
const personElseOrg: Legacy = (ctx, a) => {
	const person = legacyPerson(ctx, a);
	return { args: Object.keys(person).length > 0 ? person : legacyOrg(ctx) };
};

/** [tool, door, legacy composition, tool is a person door (personDoor: true)] */
// The resolver calls not written as doorClaim("<door>") in tools.ts: a ui:// primitive
// (ui-resources), the two OKF tool files (tools/importOkfBundle.ts,
// tools/validateOkfBundle.ts), and the two send_message state checks, whose door is
// claimed per door by the injected fetcher (claimForAnyDoor). They take the same
// legacy-equivalence check; they are not counted against tools.ts below.
const OTHER_FILE_SITES: [string, string, Legacy, boolean][] = [
	// list_peers' directory doors, claimed in listPeersFromOrgRoster (tools.ts, outside
	// the registerTools closure) through claimFor(convex.caller, ...).
	["list_peers", "orgRoster:getMyAgentDirectory", org, false],
	["list_peers", "orgRoster:getAgentDirectoryForAccessToken", org, false],
	["send_message", "tasks:get", org, false],
	["send_message", "tasks:get", org, false],
	["mission-timeline", "missions:list", org, false],
	["import_okf_bundle", "okfBundleNode:importOkfBundle", org, false],
	["validate_okf_bundle", "okfBundleNode:validateOkfBundle", org, false],
];

const SITES: [string, string, Legacy, boolean][] = [
	["get_episode", "memories:getMemory", org, false],
	["get_memory", "memories:getMemory", org, false],
	[
		"send_message",
		"messages:sendMessage",
		(ctx, a) => {
			const seat = legacySeat(ctx, a);
			return "denied" in seat
				? seat
				: { args: { ...legacyPerson(ctx, a), ...seat.args } };
		},
		true,
	],
	[
		"check_messages",
		"messages:checkNewMessagesEnvelope",
		(ctx, a) => ({ args: legacyInbox(ctx, a) }),
		false,
	],
	[
		"mark_as_read",
		"messages:markAsRead",
		(ctx, a) => ({ args: { ...legacyPerson(ctx, a), ...legacyInbox(ctx, a) } }),
		false,
	],
	[
		"delete_message",
		"messages:deleteMessage",
		(ctx, a) => ({ args: legacyInbox(ctx, a) }),
		false,
	],
	["list_messages", "messages:listMessages", org, false],
	[
		"search_messages_by_keyword",
		"messages:searchMessagesByKeyword",
		org,
		false,
	],
	["list_broadcast_status", "messages:listBroadcastStatus", org, false],
	["get_message", "messages:getById", org, false],
	["create_task", "tasks:create", personOnly, true],
	["list_tasks", "tasks:list", org, false],
	// S-35 expand (task k17d4vqbcwfz297b3p9g639av18k1pj1): the by-id reads send the
	// bearer's verified org; one row per call site in tools.ts.
	["get_bulk_complete_run", "tasks:getBulkCompleteRun", org, false],
	["block_task", "tasks:getById", org, false],
	["add_task_dependency", "tasks:getById", org, false],
	["get_task", "tasks:getById", org, false],
	["get_mission", "missions:get", org, false],
	["get_mission_template", "missionTemplates:getByName", org, false],
	// S-28 (task k17esvscdrzgmx6ef40n3nyj4s8k009s): the three reads that served the
	// service account as master send the bearer's verified org.
	["list_memories", "memories:listMemories", org, false],
	["list_episodes", "memories:listMemories", org, false],
	["get_profile", "profiles:getProfile", org, false],
	["get_fix_pattern", "fixPatterns:get", org, false],
	["create_task_in_mission", "missions:get", org, false],
	["update_recurring_task", "recurringTasks:getById", org, false],
	["get_recurring_task", "recurringTasks:getById", org, false],
	["search_tasks_by_keyword", "tasks:searchTasksByKeyword", org, false],
	["bulk_complete_tasks", "tasks:bulkComplete", org, false],
	["bulk_delete_tasks", "tasks:bulkDelete", org, false],
	["update_task", "tasks:update", personAndOrg, true],
	["complete_task", "tasks:complete", personAndOrg, true],
	["start_task", "tasks:start", personAndOrg, true],
	["fail_task", "tasks:failTask", org, false],
	["pause_task", "tasks:pause", org, false],
	["resume_task", "tasks:resume", org, false],
	["correct_task_segment", "tasks:correctSegment", org, false],
	["checkout_task", "tasks:checkout", org, false],
	["delete_task", "tasks:deleteTask", org, false],
	["block_task", "tasks:blockTask", org, false],
	["block_task", "tasks:update", org, false],
	["next_task", "tasks:nextForAssignee", org, false],
	["add_task_dependency", "tasks:update", org, false],
	["create_mission", "missions:create", personOnly, true],
	["update_mission", "missions:update", personOnly, true],
	["erase_memory", "memories:redactMemoryContentAsPerson", personOnly, true],
	["erase_row", "erase:eraseRow", personOnly, true],
	["create_recurring_task", "recurringTasks:create", personOnly, true],
	["erase_fix_pattern", "fixPatterns:erase", personOnly, true],
	["get_tool_usage", "toolUsage:getToolUsage", personAndOrg, true],
	["get_owner_tool_usage", "toolUsage:usageByOwner", personAndOrg, true],
	// Person doors since task k177e8dyrnykk3c56yf2b0pgfs8hhz06: a person with no
	// agent writes a memory, an episode and a briefing note in its own name.
	["store_memory", "memories:storeMemory", personOnly, true],
	["store_episode", "episodes:storeEpisode", personOnly, true],
	["create_briefing_note", "briefingNotes:create", personElseOrg, true],
	["update_briefing_note", "briefingNotes:update", org, false],
	// S-28 expand (task k17bcj237901qqfghbzsnj13258k0adb): the 31 doors that took
	// no claim argument send the bearer's verified org; one row per call site.
	["list_missions", "missions:list", org, false],
	["delegation_guard", "orgRoster:getMyOrgRoster", org, false],
	["delegation_guard", "orgRoster:getForAccessToken", org, false],
	["soft_delete_memory", "memories:softDeleteMemory", org, false],
	["erase_memory", "memories:redactMemoryContent", org, false],
	["billing_summary_by_project", "tasks:billingSummaryByProject", org, false],
	["list_tasks_by_mission", "tasks:listByMission", org, false],
	["update_mission_status", "missions:updateStatus", org, false],
	["list_recurring_tasks", "recurringTasks:list", org, false],
	["pause_recurring_task", "recurringTasks:pause", org, false],
	["resume_recurring_task", "recurringTasks:resume", org, false],
	["delete_recurring_task", "recurringTasks:remove", org, false],
	["update_recurring_task", "recurringTasks:update", org, false],
	["list_mandates", "mandates:list", org, false],
	["get_mandate", "mandates:get", org, false],
	["list_issues", "issues:listByOrchestrator", org, false],
	// Two calls: the project filter alone, and project beside a status.
	["list_issues", "issues:listByProject", org, false],
	["list_issues", "issues:listByProject", org, false],
	["list_issues", "issues:listByStatus", org, false],
	["get_issue", "issues:getByRepoNumber", org, false],
	["issue_stats", "issues:getStats", org, false],
	["list_fix_patterns", "fixPatterns:listByProject", org, false],
	["list_fix_patterns", "fixPatterns:listAll", org, false],
	["update_mission_template", "missionTemplates:upsert", org, false],
	[
		"instantiate_template_into_mission",
		"missionTemplates:instantiateTemplateIntoMission",
		org,
		false,
	],
	["soft_delete_mission_template", "missionTemplates:softDelete", org, false],
	["list_errors", "errorMonitor:listErrors", org, false],
	["get_error", "errorMonitor:getError", org, false],
	["get_repo_mapping", "githubRepoMapping:getByRepo", org, false],
	["get_briefing_note", "briefingNotes:get", org, false],
	["list_briefing_notes", "briefingNotes:list", org, false],
	// task k176723g3m5cczsq44ak9fbgm58hd0tx: the diary doors take verifiedOrg
	["write_diary", "diary:write", org, false],
	["get_diary", "diary:get", org, false],
	["list_diaries", "diary:list", org, false],
	[
		"search_briefing_notes_by_keyword",
		"briefingNotes:searchBriefingNotesByKeyword",
		org,
		false,
	],
	["create_bu", "businessUnits:create", org, false],
	["update_bu", "businessUnits:update", org, false],
	["get_bu", "businessUnits:get", org, false],
	["list_bus", "businessUnits:list", org, false],
	["delete_bu", "businessUnits:remove", org, false],
	["list_repo_mappings", "githubRepoMapping:list", org, false],
	["get_repo_route", "githubRepoMapping:getRoute", org, false],
	["check_repo_routing", "githubRepoMapping:getRoute", org, false],
	["check_repo_routing", "githubRepoMapping:routedElsewhere", org, false],
	["check_repo_routing", "githubRepoMapping:list", org, false],
	["validate_mandate_spending", "mandates:validateSpending", org, false],
	["get_github_owner_bindings", "githubOwnerBinding:listBindings", org, false],
	[
		"get_github_owner_bindings",
		"githubOwnerBinding:listUnprovenMappings",
		org,
		false,
	],
	// Composed NO scope at 010edc9a: a seat's mapping was written as a fleet row.
	["add_repo_mapping", "githubRepoMapping:add", () => ({ args: {} }), false],
	[
		"remove_repo_mapping",
		"githubRepoMapping:remove",
		() => ({ args: {} }),
		false,
	],
];

const base: OAuthContext = {
	clientId: "c",
	userId: "u",
	scopes: ["mcp:full"],
	scopeProfile: "team-member",
	fromAllowList: ["agent-a"],
	namespaceReadPrefixes: [],
	namespaceWritePrefixes: [],
	expiresAt: Date.now() + 60_000,
	isMaster: false,
};
const AGENT = { agentId: "agent_a", orgId: "org-a", agentName: "agent-a" };

const CALLERS: Record<string, Ctx> = {
	"no context": undefined,
	master: {
		...base,
		isMaster: true,
		scopeProfile: "master",
		fromAllowList: ["*"],
	},
	"clerk session": { ...base, clerkJwt: "jwt", clerkOrgSlug: "org-a" },
	"one-agent seat": {
		...base,
		clerkOrgSlug: "org-a",
		accessTokenHash: "h",
		seatAgent: AGENT,
	},
	"org token, several agents": {
		...base,
		clerkOrgSlug: "org-a",
		accessTokenHash: "h",
	},
	"org token, no org": { ...base, accessTokenHash: "h" },
	"agent credential": {
		...base,
		clerkOrgSlug: "org-a",
		accessTokenHash: "h",
		actor: { orgSlug: "org-a", agentName: "agent-a", agentId: "agent_a" },
	},
	"person, own name": {
		...base,
		clerkOrgSlug: "org-a",
		accessTokenHash: "h",
		userId: "user_p",
		principal: "person",
	},
	// The operator org's own agent: the MCP still forwards the bearer's verified
	// org for it (verifiedOrgOf has no operator exception), so Convex must treat
	// that claim as the fleet's own write (serviceAccountWriteOrg). Pinned here
	// because the org-a kinds above cannot show it.
	"operator-org agent credential": {
		...base,
		clerkOrgSlug: "org-op",
		accessTokenHash: "h",
		actor: { orgSlug: "org-op", agentName: "agent-op", agentId: "agent_op" },
	},
	"person, personal agent": {
		...base,
		clerkOrgSlug: "org-a",
		accessTokenHash: "h",
		userId: "user_p",
		principal: "person",
		actor: { orgSlug: "org-a", agentName: "telemaque", agentId: "agent_t" },
	},
};

const facts = (ctx: Ctx): DoorScopeFacts => {
	const verifiedOrgSlug = legacyVerifiedOrgOf(ctx);
	return {
		...(personActorOf(ctx) !== undefined && ctx?.accessTokenHash !== undefined
			? { personAccessTokenHash: ctx.accessTokenHash }
			: {}),
		...(verifiedOrgSlug !== undefined ? { verifiedOrgSlug } : {}),
		hasVerifiedActor: verifiedActorOf(ctx) !== undefined,
		seat: resolveSeatOrg(ctx),
	};
};

// THE DEFECT ROWS: these write doors gained verifiedOrg for every bearer that
// has a verified org and no person proof (their read siblings already carried it).
const DEFECT_DOORS = new Set([
	"tasks:create",
	"missions:create",
	"githubRepoMapping:add",
	"githubRepoMapping:remove",
]);
const DEFECT_CALLERS = new Set([
	"one-agent seat",
	"org token, several agents",
	"agent credential",
	"operator-org agent credential",
	"person, personal agent",
]);
// The org each defect caller is verified for (a literal, not derived from the
// code under test).
const ORG_OF: Record<string, string> = {
	"operator-org agent credential": "org-op",
};

describe("pin 3 — identical args for every caller kind not in the defect", () => {
	for (const [tool, door, legacy, personDoor] of [
		...SITES,
		...OTHER_FILE_SITES,
	]) {
		for (const [caller, ctx] of Object.entries(CALLERS)) {
			for (const acting of [undefined, "agent-a"]) {
				const label = `${tool} -> ${door} | ${caller} | acting=${acting ?? "none"}`;
				const before = legacy(ctx, acting);
				const after = resolveDoorScope(door, acting, facts(ctx));
				const personOwnName = Object.keys(legacyPerson(ctx, acting)).length > 0;
				if (!personDoor && personOwnName && door === "tasks:update") {
					// UNREACHABLE: a person reaches a non-person-door tool only with an
					// acting name (defineTool refuses an omitted one, registerTool.ts
					// "from" scope), so this row's acting=none never calls the door.
					it(`unreachable: ${label}`, () => {
						expect(personDoor).toBe(false);
					});
					continue;
				}
				// A person NAMING an actor (an agent, or restating itself) at a create
				// door is the same defect: no verifiedPerson rides that call, so the
				// bearer's org must.
				// At the repo-mapping doors (which take no verifiedPerson) a person in its
				// own name was a fleet writer too.
				const personNaming =
					caller === "person, own name" &&
					(acting !== undefined || door.startsWith("githubRepoMapping:"));
				if (
					DEFECT_DOORS.has(door) &&
					(DEFECT_CALLERS.has(caller) || personNaming)
				) {
					it(`defect row, now carries the bearer's org: ${label}`, () => {
						expect(after).toEqual({
							args: {
								...("args" in before ? before.args : {}),
								verifiedOrg: { orgSlug: ORG_OF[caller] ?? "org-a" },
							},
						});
					});
					continue;
				}
				it(label, () => {
					expect(after).toEqual(before);
				});
			}
		}
	}

	it("an operator-org agent credential sends verifiedOrg (the operator org) to both create doors", () => {
		const ctx = CALLERS["operator-org agent credential"];
		for (const door of ["tasks:create", "missions:create"]) {
			expect(resolveDoorScope(door, "agent-op", facts(ctx))).toEqual({
				args: { verifiedOrg: { orgSlug: "org-op" } },
			});
		}
	});

	it("SITES covers every resolver call in tools.ts", () => {
		// Every doorClaim / doorClaimOrDenial call of tools.ts, read as a call (never
		// a line), whose first argument is a "module:function" string literal.
		const inSource = doorClaimDoors(TOOLS_AST)
			.filter((door) => /^[A-Za-z]+:[A-Za-z]+$/.test(door))
			// doorClaim also carries the actor claim of a door outside DOOR_SCOPE; the
			// resolver of this pin is DOOR_SCOPE's.
			.filter((door) => DOOR_SCOPE[door] !== undefined);
		expect(inSource.length).toBe(SITES.length);
		expect([...new Set(inSource)].sort()).toEqual(
			[...new Set(SITES.map((s) => s[1]))].sort(),
		);
	});

	it("a door missing from DOOR_SCOPE throws instead of forwarding nothing", () => {
		expect(() =>
			resolveDoorScope("tasks:nope", undefined, facts(undefined)),
		).toThrow(/not in DOOR_SCOPE/);
	});
});
