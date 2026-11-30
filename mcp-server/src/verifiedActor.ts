import { isMasterScope, type OAuthContext, seatAgentOf } from "./auth.js";

// ─────────────────────────────────────────────────────────────────────────────
// verifiedActor - the agent's unique ID, forwarded to the Convex doors that take
// an actor (Pi ruling k174d95s5qqy8t2r5rdrz3pr3d8fqv82: the MCP forwards IDs
// only).
//
// The ID comes from exactly two places, both resolved by Convex and read here
// off the verified context, never from a tool argument:
//   - a presented agent credential: `ctx.actor.agentId`
//     (agentCredentials:resolveAgentCredential);
//   - a one-agent seat token: `ctx.seatAgent` (oauth:getAccessTokenByHash).
// Nothing is forwarded when no ID was resolved - which is also what makes the
// reader-first deploy safe: an older Convex returns neither, so the MCP sends
// nothing a door would reject as an unknown argument.
//
// The Convex side (convex/lib/auth.ts requireVerifiedActorMatch) believes the
// claim from the fleet service account only, loads the agents row BY ID,
// requires it active and in the stated org, and checks any asserted name
// resolves to that same row.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Every Convex door that declares `verifiedActor` AND is called by an MCP tool.
 * The sweep in test/agent-id-on-seat.test.ts proves each name here really
 * declares it; a door added to Convex with the argument and called from a tool
 * is added here on purpose.
 */
export const VERIFIED_ACTOR_DOORS: ReadonlySet<string> = new Set([
	"messages:sendMessage",
	"tasks:create",
	"tasks:update",
	"tasks:complete",
	"tasks:failTask",
	"tasks:start",
	"tasks:pause",
	"tasks:resume",
	"tasks:correctSegment",
	"tasks:checkout",
	"tasks:deleteTask",
	"tasks:blockTask",
	// The queue write door: the caller is judged by its verified agent ID.
	"tasks:reorderQueue",
	"tasks:bulkComplete",
	// The briefing-note doors (module M10c): the author of a note, and the editor
	// of one, are agents judged by ID. `deleteBriefingNote` has no MCP tool.
	"briefingNotes:create",
	"briefingNotes:update",
	// The mission doors (module M10e): the creator-only cancel compares the
	// caller's agent ID with `createdById`, and a created mission stores it.
	"missions:create",
	"missions:update",
	// The inbox doors (task k17c5q842gm1gbh0j2qjtc80g18fx5kb): an agent's inbox is
	// read, marked and its sent mail deleted BY ITS ID, never by the recipient or
	// acting-name argument that another org's same-named agent also carries.
	"messages:checkNewMessages",
	"messages:checkNewMessagesEnvelope",
	"tasks:listBlockedOnMe",
	"messages:getUnreadCount",
	"messages:markAsRead",
	"messages:deleteMessage",
	// Fleet-internal objects with agent parties (M11): a mandate is accepted,
	// updated and settled BY the party's ID, and a fix attempt is appended only by
	// an agent of the operator organisation.
	"mandates:accept",
	"mandates:update",
	"mandates:settle",
	"fixPatterns:addAttempt",
	// A fix pattern is erased by an operator-org admin (the erase:eraseRow rule for a row
	// with no author ID); the door judges the seat's verified agent ID and refuses an
	// agent, which is never an admin.
	"fixPatterns:erase",
	// The roster check of a read (M18): the pattern is returned only when its creator
	// IS the verified agent, judged by agents-row ID. A client org's agent bearing
	// the operator's label is another agent and is answered "not found".
	"fixPatterns:get",
	// Recurring schedules (M10h): the creator and the assignee are recorded BY ID
	// and the assignee is resolved in the acting agent's own organisation, which a
	// service-account call can only learn from the verified actor.
	"recurringTasks:create",
	"recurringTasks:update",
	"recurringTasks:pause",
	"recurringTasks:resume",
	"recurringTasks:remove",
	// The profile doors (module M10d): a profile belongs to an agent ID. The reader
	// is judged by the organisation of that agent, and the writer is the agent
	// itself, never a same-named agent of another organisation. The lister
	// (list_peers) is judged the same way: a master's list is narrowed by the door
	// to the profiles of its verified actor's own organisation (by stored agent ID),
	// and a fleet-wide view is a right the backend grants from data, never one the
	// MCP decides. A profile row with no stored agent ID belongs to no proven
	// organisation and is not served to an acting master.
	"profiles:listProfiles",
	"profiles:getProfile",
	"profiles:upsertProfile",
	"profiles:updateDynamic",
	// The improvisation digest (M21): the fleet service account reads every tenant,
	// so Convex serves it only with the acting agent's verified ID and refuses the
	// claimless call (RBAC_DENIED verified-actor-required).
	"improvisationDigest:scanWindow",
	// The memory doors the MCP calls (task k1701vj2gxbacdjqr1avpxx7en8hdw2q; listEpisodes declares it too and has no tool): a seat acting for its
	// org owns `orchestrator/<its own agent ID>`, the ID taken from this verified proof.
	"memories:storeMemory",
	"memories:listMemories",
	"episodes:storeEpisode",
	// The erase doors (task k170t9bg650dyw6hxjj627p9fx8hhpeq): a seat erases the rows its
	// verified agent ID authored, and a diary entry stores that ID as its author.
	"erase:eraseRow",
	"memories:redactMemoryContentAsAgent",
	"diary:write",
	// The debate-room doors: the participant is the agent the transport verified,
	// matched against the room's own participant list, never a name in an argument.
	"debate:postTurn",
	"debate:getRoom",
	// The search actions (task k17bcp6jshmj30fqjm3p3nf4qx8hyy94): a seat searching the
	// `orchestrator/<own agent ID>` it wrote is admitted by that same verified proof.
	"search:recall",
	"search:textSearch",
	"search:hybridSearch",
	// The MCP Events doors (task k1764xw6f0gt278k1ew4r1nqcn8fjach): a seat subscribes
	// as the agent it verified, by agents-row ID; without it Convex refuses
	// (principal-required) rather than serve the organisation as one principal.
	"mcpEvents:subscribe",
	"mcpEvents:unsubscribe",
	"mcpEvents:poll",
]);

/**
 * Doors that narrow a read to the verified agent's own rows, and that a
 * FLEET-MASTER bearer must not be narrowed at: the master lists every row of the
 * table (fixPatterns:listAll), so it reads every row. The wrapper forwards no
 * actor to these doors for a master bearer, exactly as `rosterClaimArgs` forwards
 * no roster. A non-master bearer is narrowed, and refused (RBAC_DENIED) outside
 * its own rows (task k17a388w6d0cxmyw8gfk5tryp18hvw2k).
 */
export const MASTER_UNNARROWED_DOORS: ReadonlySet<string> = new Set([
	"fixPatterns:get",
]);

/**
 * Doors that admit a `verifiedActor` ONLY from the operator organisation
 * (requireFleetAgentActor behind requireClaimedCaller) and take the organisation of
 * every other caller as `verifiedOrg` (doorScope). The actor is the claim of the
 * caller that has NO `verifiedOrg`: the fleet master, whose bearer resolves no
 * organisation, so the door would otherwise refuse it as a claimless service account
 * (RBAC_DENIED claimless-service-account). It is forwarded for a master scope only,
 * and only when no `verifiedOrg` rides the call, so a client-organisation seat (served
 * by verifiedOrg) is never sent an actor the door would refuse, and the two claims
 * never travel together. Every door here is pinned in test/next-task-claim.test.ts or
 * test/tool-usage-claim.test.ts.
 */
export const MASTER_ACTOR_CLAIM_DOORS: ReadonlySet<string> = new Set([
	"tasks:nextForAssignee",
	// Contract 30 (PR #1764): both tool-usage reads admit an operator-org verifiedActor.
	// Pinned in test/tool-usage-claim.test.ts.
	"toolUsage:getToolUsage",
	"toolUsage:usageByOwner",
]);

export type VerifiedActorArg = { agentId: string; orgSlug: string };

/**
 * The acting agent's ID and org for this request, or undefined.
 *
 * A Clerk-JWT session is excluded: its Convex client carries the caller's OWN
 * identity, not the service account, and the door believes `verifiedActor` from
 * the service account only. A master / stdio context holds no agent ID.
 */
export function verifiedActorOf(
	ctx: OAuthContext | undefined,
): VerifiedActorArg | undefined {
	if (!ctx || ctx.clerkJwt !== undefined) return undefined;
	if (ctx.actor?.agentId !== undefined) {
		return { agentId: ctx.actor.agentId, orgSlug: ctx.actor.orgSlug };
	}
	const seat = seatAgentOf(ctx);
	if (seat !== undefined && ctx.principal === undefined) {
		return { agentId: seat.agentId, orgSlug: seat.orgId };
	}
	return undefined;
}

type MutatingClient = {
	mutation: (name: never, args: never, ...rest: never[]) => unknown;
	query?: (name: never, args: never, ...rest: never[]) => unknown;
	action?: (name: never, args: never, ...rest: never[]) => unknown;
};

/**
 * The arguments `name` is sent with once the resolved agent's `verifiedActor` rule
 * is applied: `args` with the actor added, or `args` itself (the same object)
 * when the rule adds nothing. The ONE place that decides where the actor claim
 * rides: the wrapped client ({@link withVerifiedActor}) and the door call path
 * (doorCall.ts claimOrDenial) both apply it, so a claim built before the call
 * and a call the wrapper sees agree.
 *
 * Left alone: a door outside {@link VERIFIED_ACTOR_DOORS} (and a
 * {@link MASTER_ACTOR_CLAIM_DOORS} door outside its master-and-no-verifiedOrg
 * case), a master on a {@link MASTER_UNNARROWED_DOORS} door, a call that already
 * carries a proof (`verifiedActor`, `verifiedPerson`, `agentCredentialSecret`:
 * one proof per call), and `messages:sendMessage` without a sender, which is the
 * PERSON path of that door and refuses an agent proof as a contradiction.
 */
export function withActorClaim(
	name: string,
	args: unknown,
	actor: VerifiedActorArg | undefined,
	master: boolean,
): unknown {
	if (actor === undefined) return args;
	const masterActorClaim = MASTER_ACTOR_CLAIM_DOORS.has(name);
	if (
		(!VERIFIED_ACTOR_DOORS.has(name) && !masterActorClaim) ||
		(masterActorClaim &&
			(!master ||
				typeof args !== "object" ||
				args === null ||
				(args as Record<string, unknown>).verifiedOrg !== undefined)) ||
		(master && MASTER_UNNARROWED_DOORS.has(name)) ||
		typeof args !== "object" ||
		args === null
	) {
		return args;
	}
	const a = args as Record<string, unknown>;
	const carriesProof =
		a.verifiedActor !== undefined ||
		a.verifiedPerson !== undefined ||
		a.agentCredentialSecret !== undefined;
	const senderless =
		name === "messages:sendMessage" &&
		(a.from === undefined || a.from === null) &&
		(a.fromAgentId === undefined || a.fromAgentId === null);
	return carriesProof || senderless ? args : { ...a, verifiedActor: actor };
}

/**
 * Wraps a Convex client so every query or mutation to a {@link VERIFIED_ACTOR_DOORS} door
 * carries the resolved agent's `verifiedActor` ({@link withActorClaim}). Returns the
 * SAME client object when no agent ID was resolved, so a caller without one is
 * byte-for-byte unchanged.
 */
export function withVerifiedActor<T extends MutatingClient>(
	convex: T,
	ctx: OAuthContext | undefined,
): T {
	const actor = verifiedActorOf(ctx);
	if (actor === undefined) return convex;
	const master = isMasterScope(ctx);
	const forward = (name: string, args: unknown): unknown =>
		withActorClaim(name, args, actor, master);
	return new Proxy(convex, {
		get(target, prop) {
			const value = Reflect.get(target, prop, target) as unknown;
			if (prop === "mutation" || prop === "query" || prop === "action") {
				return (name: string, args: unknown, ...rest: unknown[]) => {
					const call = (target as Record<string, unknown>)[prop] as (
						...a: unknown[]
					) => unknown;
					return call.call(target, name, forward(name, args), ...rest);
				};
			}
			return typeof value === "function"
				? (value as (...a: unknown[]) => unknown).bind(target)
				: value;
		},
	});
}
