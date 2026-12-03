import type { OAuthContext, SeatOrgResolution } from "./auth.js";

// ─────────────────────────────────────────────────────────────────────────────
// doorScope — the ONE resolver of the scope arguments an MCP tool hands a Convex
// door (task k176y0q5jcz3m8m673bf61kva98h49js).
//
// Why one. Every tool used to compose its own scope from four helpers
// (personDoorArgs, seatOrgDoorArgs, verifiedOrgArgs, inboxOrgArgs). A write tool
// that forgot one forwarded LESS scope than its read sibling: create_task spread
// personDoorArgs only, list_tasks spread verifiedOrgArgs, so a person acting as
// its personal agent wrote a task its own reads could never return. Here the
// arguments are decided by the DOOR, from a table pinned to each door's Convex
// validator (test/door-scope-resolver.test.ts), and a tool cannot choose less.
//
// What is forwarded, and when. Every value comes from the verified oauthContext
// (the caller facts below), never from a tool argument.
//   - verifiedPerson: the door takes it and a PERSON acts in its own name (no
//     acting name, a person token, its bearer hash). Convex rebuilds the
//     person's scope from the token row (convex/lib/personPrincipal.ts).
//   - verifiedOrg: the door takes it and the bearer has a verified org (a
//     non-master, non-Clerk bearer). The door's rule decides how it sits beside
//     the other proofs:
//       "always"        - forwarded whatever else rides the call;
//       "unless-person" - not beside verifiedPerson (the person's own scope
//                         already carries its org);
//       "unless-proof"  - the inbox doors: not beside verifiedPerson, nor beside
//                         a verified agent ID (the reader is then that ID).
//   - seatOrgSlug (and seatOrgClerkId beside it): the door takes it, no person
//     acts in its own name, and the seat's org resolves (a refusal is returned as
//     `denied`, never a widening). The ID is the verified token row's live org
//     ID; Convex keys the seat by it when present.
// Every call reaches this resolver through the door call path (doorCall.ts
// claimFor), never directly from a tool.
// The agent ID (`verifiedActor`) is added by withVerifiedActor (verifiedActor.ts)
// for the doors in VERIFIED_ACTOR_DOORS; it is a fact here, never an output.
// ─────────────────────────────────────────────────────────────────────────────

export type OrgBesideProof = "always" | "unless-person" | "unless-proof";

export type DoorScopeRule = {
	readonly verifiedPerson?: true;
	readonly verifiedOrg?: OrgBesideProof;
	readonly seatOrgSlug?: true;
	readonly seatOrgClerkId?: true;
};

/**
 * Every Convex door an MCP tool hands caller scope to, with the scope arguments
 * that door's validator accepts. A door whose validator accepts `verifiedOrg`,
 * `verifiedPerson` or `seatOrgSlug` and is called by a tool MUST be here, with
 * exactly those arguments (pinned by test/door-scope-resolver.test.ts).
 */
export const DOOR_SCOPE: Readonly<Record<string, DoorScopeRule>> = {
	// memories / episodes
	"memories:getMemory": { verifiedOrg: "always" },
	"memories:storeMemory": { verifiedPerson: true },
	"episodes:storeEpisode": { verifiedPerson: true },
	"memories:redactMemoryContentAsPerson": { verifiedPerson: true },
	"erase:eraseRow": { verifiedPerson: true },
	"fixPatterns:erase": { verifiedPerson: true },
	// messages
	"messages:sendMessage": {
		verifiedPerson: true,
		seatOrgSlug: true,
		seatOrgClerkId: true,
	},
	"messages:checkNewMessagesEnvelope": { verifiedOrg: "unless-proof" },
	"messages:markAsRead": { verifiedPerson: true, verifiedOrg: "unless-proof" },
	"messages:deleteMessage": { verifiedOrg: "unless-proof" },
	"messages:listMessages": { verifiedOrg: "always" },
	"messages:searchMessagesByKeyword": { verifiedOrg: "always" },
	"messages:listBroadcastStatus": { verifiedOrg: "always" },
	"messages:getById": { verifiedOrg: "always" },
	// tasks
	"tasks:create": { verifiedPerson: true, verifiedOrg: "unless-person" },
	"tasks:list": { verifiedOrg: "always" },
	"tasks:getById": { verifiedOrg: "always" },
	"tasks:getBulkCompleteRun": { verifiedOrg: "always" },
	"missions:get": { verifiedOrg: "always" },
	"recurringTasks:getById": { verifiedOrg: "always" },
	"missionTemplates:getByName": { verifiedOrg: "always" },
	"memories:listMemories": { verifiedOrg: "always" },
	"profiles:getProfile": { verifiedOrg: "always" },
	"fixPatterns:get": { verifiedOrg: "always" },
	"tasks:searchTasksByKeyword": { verifiedOrg: "always" },
	"tasks:bulkComplete": { verifiedOrg: "always" },
	"tasks:update": { verifiedPerson: true, verifiedOrg: "always" },
	"tasks:complete": { verifiedPerson: true, verifiedOrg: "always" },
	"tasks:start": { verifiedPerson: true, verifiedOrg: "always" },
	"tasks:failTask": { verifiedOrg: "always" },
	"tasks:pause": { verifiedOrg: "always" },
	"tasks:resume": { verifiedOrg: "always" },
	"tasks:correctSegment": { verifiedOrg: "always" },
	"tasks:checkout": { verifiedOrg: "always" },
	"tasks:deleteTask": { verifiedOrg: "always" },
	"tasks:blockTask": { verifiedOrg: "always" },
	"tasks:nextForAssignee": { verifiedOrg: "always" },
	// recurring schedules: a person acting in its own name carries its bearer hash
	"recurringTasks:create": { verifiedPerson: true },
	// missions
	"missions:create": { verifiedPerson: true, verifiedOrg: "unless-person" },
	"missions:update": { verifiedPerson: true },
	// mandates / GitHub owner bindings: a seat reaches these as the fleet service
	// account (master + fleetWide), so the verified org narrows what they serve
	"mandates:validateSpending": { verifiedOrg: "always" },
	"githubOwnerBinding:listBindings": { verifiedOrg: "always" },
	"githubOwnerBinding:listUnprovenMappings": { verifiedOrg: "always" },
	// briefing notes
	"briefingNotes:create": {
		verifiedPerson: true,
		verifiedOrg: "unless-person",
	},
	"briefingNotes:update": { verifiedOrg: "always" },
	"briefingNotes:get": { verifiedOrg: "always" },
	"briefingNotes:list": { verifiedOrg: "always" },
	"briefingNotes:searchBriefingNotesByKeyword": { verifiedOrg: "always" },
	// diary (task k176723g3m5cczsq44ak9fbgm58hd0tx): a seat reaches these as the
	// service account, so the door runs under the verified org's member scope
	"diary:write": { verifiedOrg: "always" },
	"diary:get": { verifiedOrg: "always" },
	"diary:list": { verifiedOrg: "always" },
	// business units
	"businessUnits:create": { verifiedOrg: "always" },
	"businessUnits:update": { verifiedOrg: "always" },
	"businessUnits:get": { verifiedOrg: "always" },
	"businessUnits:list": { verifiedOrg: "always" },
	"businessUnits:remove": { verifiedOrg: "always" },
	// GitHub repo mappings
	"githubRepoMapping:list": { verifiedOrg: "always" },
	"githubRepoMapping:getRoute": { verifiedOrg: "always" },
	"githubRepoMapping:routedElsewhere": { verifiedOrg: "always" },
	"githubRepoMapping:add": { verifiedOrg: "always" },
	"githubRepoMapping:remove": { verifiedOrg: "always" },
	// knowledge base: a seat reaches these as the service account, so the org it
	// acts on is the verified one (tools/kbIngest.ts), never a namespace prefix
	"kb:storeDocumentChunked": { verifiedOrg: "always" },
	"kb:softDeleteDocument": { verifiedOrg: "always" },
	"kbMutations:generateUploadUrl": { verifiedOrg: "always" },
	"kbMutations:generateUploadUrlWithTicket": { verifiedOrg: "always" },
	"kbMutations:claimUpload": { verifiedOrg: "always" },
	// MCP Events (task k1764xw6f0gt278k1ew4r1nqcn8fjach): the wire adapter
	// (src/events/adapter.ts) reaches these with the caller's verified claim; the
	// principal and tenant are resolved in Convex from it, never from an argument.
	"mcpEvents:listEvents": { verifiedOrg: "always" },
	"mcpEvents:subscribe": { verifiedPerson: true, verifiedOrg: "unless-person" },
	"mcpEvents:unsubscribe": {
		verifiedPerson: true,
		verifiedOrg: "unless-person",
	},
	"mcpEvents:poll": { verifiedPerson: true, verifiedOrg: "unless-person" },
	// tool usage (task k17cbr6y6da096t5e1k869kgb18hd0ht): a person bearer reads as
	// itself; the org is the acting org the client wrapper attaches
	"toolUsage:record": { verifiedPerson: true, verifiedOrg: "always" },
	"toolUsage:getToolUsage": { verifiedPerson: true, verifiedOrg: "always" },
	"toolUsage:usageByOwner": { verifiedPerson: true, verifiedOrg: "always" },
	// S-28 expand (task k17bcj237901qqfghbzsnj13258k0adb): the 31 doors that took
	// no claim argument. Each takes `verifiedOrg` now (claimless stays served).
	"tasks:get": { verifiedOrg: "always" },
	"missions:list": { verifiedOrg: "always" },
	"okfBundleNode:importOkfBundle": { verifiedOrg: "always" },
	"okfBundleNode:validateOkfBundle": { verifiedOrg: "always" },
	// The agent directories (list_peers): the claim can only narrow, to the bearer's
	// own organisation (convex/orgRoster.ts).
	"orgRoster:getMyAgentDirectory": { verifiedOrg: "always" },
	"orgRoster:getAgentDirectoryForAccessToken": { verifiedOrg: "always" },
	"orgRoster:getMyOrgRoster": { verifiedOrg: "always" },
	"orgRoster:getForAccessToken": { verifiedOrg: "always" },
	"memories:softDeleteMemory": { verifiedOrg: "always" },
	"memories:redactMemoryContent": { verifiedOrg: "always" },
	"tasks:billingSummaryByProject": { verifiedOrg: "always" },
	"tasks:listByMission": { verifiedOrg: "always" },
	"missions:updateStatus": { verifiedOrg: "always" },
	"recurringTasks:list": { verifiedOrg: "always" },
	"recurringTasks:pause": { verifiedOrg: "always" },
	"recurringTasks:resume": { verifiedOrg: "always" },
	"recurringTasks:remove": { verifiedOrg: "always" },
	"recurringTasks:update": { verifiedOrg: "always" },
	"mandates:list": { verifiedOrg: "always" },
	"mandates:get": { verifiedOrg: "always" },
	"issues:listByOrchestrator": { verifiedOrg: "always" },
	"issues:listByProject": { verifiedOrg: "always" },
	"issues:listByStatus": { verifiedOrg: "always" },
	"issues:getByRepoNumber": { verifiedOrg: "always" },
	"issues:getStats": { verifiedOrg: "always" },
	"fixPatterns:listByProject": { verifiedOrg: "always" },
	"fixPatterns:listAll": { verifiedOrg: "always" },
	"missionTemplates:upsert": { verifiedOrg: "always" },
	"missionTemplates:instantiateTemplateIntoMission": { verifiedOrg: "always" },
	"missionTemplates:softDelete": { verifiedOrg: "always" },
	"errorMonitor:listErrors": { verifiedOrg: "always" },
	"errorMonitor:getError": { verifiedOrg: "always" },
	"githubRepoMapping:getByRepo": { verifiedOrg: "always" },
};

/**
 * The organisation THIS bearer was verified for, for a call that reaches Convex
 * as the fleet service account (so `ctx.auth` there carries no org). Read from the
 * verified oauthContext only: the agent credential's org (`actor`, bound to the
 * principal's own org before it is set) or the org snapshotted on the access-token
 * row. Never from an argument or a namespace prefix. The master and a Clerk-JWT
 * caller (whose own org Convex already sees) have none here.
 */
export function verifiedOrgSlugOf(
	oauthCtx: OAuthContext | undefined,
): string | undefined {
	if (!oauthCtx || oauthCtx.isMaster || oauthCtx.clerkJwt !== undefined) {
		return undefined;
	}
	return oauthCtx.actor?.orgSlug ?? oauthCtx.clerkOrgSlug;
}

/**
 * The permanent Clerk org ID of the organisation {@link verifiedOrgSlugOf} names,
 * when the verified token carries it (`orgClerkId`, read LIVE from the org's
 * ACTIVE mapping by `oauth:getAccessTokenByHash`). Convex keys the `verifiedOrg`
 * claim by this ID: a slug is a renamable label another organisation can take
 * over. It is the ID of the TOKEN's organisation; an agent credential presented
 * with a non-master bearer is already bound to that same organisation at the
 * boundary (auth.ts resolveActorFromRequest refuses ORG_MISMATCH otherwise), so
 * the ID names the verified org whichever of the two the slug was read from.
 * Used only beside a verified slug, which the master and a Clerk session never
 * have. Undefined when the Convex predates the field or the org has no ID yet;
 * the claim then goes slug-only, which Convex still accepts.
 */
export function verifiedOrgIdOf(
	oauthCtx: OAuthContext | undefined,
): string | undefined {
	const id = oauthCtx?.orgClerkId;
	return id === undefined || id === "" ? undefined : id;
}

/** What the verified oauthContext says about the caller. Never a tool argument. */
export type DoorScopeFacts = {
	/** The bearer hash of a PERSON token, when the caller is a person acting as itself. */
	readonly personAccessTokenHash?: string;
	/** The bearer's verified org (agent credential's, or the token row's); none for master / Clerk. */
	readonly verifiedOrgSlug?: string;
	/** The permanent ID of that org (see {@link verifiedOrgIdOf}); absent forwards the slug alone. */
	readonly verifiedOrgId?: string;
	/** True when the bearer resolved ONE agent ID (withVerifiedActor forwards it). */
	readonly hasVerifiedActor: boolean;
	/** The seat's org for a recipient-scoped door (resolveSeatOrg). */
	readonly seat: SeatOrgResolution;
};

export type DoorScopeArgs = {
	verifiedPerson?: { accessTokenHash: string };
	verifiedOrg?: { orgSlug: string; orgId?: string };
	seatOrgSlug?: string;
	seatOrgClerkId?: string;
};

export type DoorScopeResolution =
	| { readonly args: DoorScopeArgs }
	| { readonly denied: string };

/**
 * The scope arguments `door` is handed for a caller described by `facts`, acting
 * under `actingName` (undefined: no acting name, which for a person means "in
 * its own name"). A door absent from {@link DOOR_SCOPE} is a programming error
 * and throws, so a new call site cannot silently forward nothing.
 */
export function resolveDoorScope(
	door: string,
	actingName: string | undefined,
	facts: DoorScopeFacts,
): DoorScopeResolution {
	const rule = DOOR_SCOPE[door];
	if (rule === undefined) {
		throw new Error(
			`doorScope: "${door}" is not in DOOR_SCOPE — add it with the scope arguments its Convex validator accepts`,
		);
	}
	const personActsAsItself =
		actingName === undefined && facts.personAccessTokenHash !== undefined;
	const args: DoorScopeArgs = {};
	if (rule.verifiedPerson === true && personActsAsItself) {
		args.verifiedPerson = {
			accessTokenHash: facts.personAccessTokenHash as string,
		};
	}
	if (rule.verifiedOrg !== undefined && facts.verifiedOrgSlug !== undefined) {
		const besideProof =
			rule.verifiedOrg === "always" ||
			(rule.verifiedOrg === "unless-person" && !personActsAsItself) ||
			(rule.verifiedOrg === "unless-proof" &&
				!personActsAsItself &&
				!facts.hasVerifiedActor);
		if (besideProof) {
			args.verifiedOrg = {
				orgSlug: facts.verifiedOrgSlug,
				...(facts.verifiedOrgId !== undefined
					? { orgId: facts.verifiedOrgId }
					: {}),
			};
		}
	}
	if (rule.seatOrgSlug === true && !personActsAsItself) {
		if (facts.seat.kind === "refused") return { denied: facts.seat.error };
		if (facts.seat.kind === "org") {
			args.seatOrgSlug = facts.seat.orgSlug;
			if (facts.seat.orgClerkId !== undefined) {
				args.seatOrgClerkId = facts.seat.orgClerkId;
			}
		}
	}
	return { args };
}
