import {
	isMasterScope,
	type OAuthContext,
	personActorOf,
	resolveSeatOrg,
} from "./auth.js";
import { actingOrgOfBearer } from "./authenticatedConvexClient.js";
import {
	DOOR_SCOPE,
	type DoorScopeArgs,
	type DoorScopeFacts,
	resolveDoorScope,
	verifiedOrgIdOf,
	verifiedOrgSlugOf,
} from "./doorScope.js";
import { type IdentityFacts, unresolvedOrgDenial } from "./identityDenial.js";
import {
	MASTER_ACTOR_CLAIM_DOORS,
	VERIFIED_ACTOR_DOORS,
	type VerifiedActorArg,
	verifiedActorOf,
	withActorClaim,
} from "./verifiedActor.js";

// ─────────────────────────────────────────────────────────────────────────────
// doorCall — the ONE call path from an MCP tool to a Convex door (S-28: every
// data path forwards the caller's verified claim, and refuses when it has none).
//
// A tool never holds the raw Convex client. registerTools (and the ui:// resource
// registration) wrap it ONCE, with the verified caller of the connection, into a
// DoorClient, and that is the only client the tool layer sees. A DoorClient call
// takes the door and an argument object that MUST carry the door's claim
// (ClaimedArgs): the claim is produced here, from the verified caller only, by
// claimFor / claimOrDenial (a door that takes a claim) or noClaim (a door that
// takes none), spread into the arguments by the tool. The type system refuses an
// argument object without one, and the call itself refuses, at run time, a claim
// built for another door or none at all.
//
// What a claim is. For a door in DOOR_SCOPE, the scope arguments its validator
// accepts (verifiedOrg / verifiedPerson / seatOrgSlug, doorScope.ts); for a door
// in VERIFIED_ACTOR_DOORS, the acting agent's verifiedActor (verifiedActor.ts
// withActorClaim, the same rule the wrapped client applies). The actor of a
// MASTER_ACTOR_CLAIM_DOORS door depends on whether the call already carries a
// verifiedOrg, so it is left to the wrapped client, which sees the whole call.
//
// When there is none. A caller whose claim resolves to nothing is refused with
// the existing typed refusal (identityDenial.ts unresolvedOrgDenial), unless its
// organisation already rides the transport: the fleet master (the service account
// IS its claim), a Clerk session (its own JWT reaches Convex), or a bearer whose
// org resolved to an ID (the client acts for it, `__actingOrg`). The refused
// population is exactly the one the transport gives no client
// (authenticatedConvexClient.ts refusingClient): it is now refused typed, before
// any call, instead of by the client. Never a claimless call for anyone else. A door that accepts no claim is called through noClaim and is
// served exactly as before, whoever calls it.
// ─────────────────────────────────────────────────────────────────────────────

/** The key a claim carries the door it was built for under; stripped before the wire. */
export const DOOR_CLAIM: unique symbol = Symbol.for(
	"vantage-peers.doorCall.claim",
);

/** An argument object that carries the claim of one door (the door it was built for). */
export type ClaimedArgs = {
	readonly [DOOR_CLAIM]: string;
	readonly [arg: string]: unknown;
};

/** What claimFor returns: the claim arguments, tagged with their door. */
export type DoorClaim = DoorScopeArgs & {
	verifiedActor?: VerifiedActorArg;
	readonly [DOOR_CLAIM]: string;
};

/** What noClaim returns: no argument, the tag of a door that takes no claim. */
export type NoClaim = { readonly [DOOR_CLAIM]: string };

/** The verified caller of a connection: read ONCE from the verified oauthContext. */
export type VerifiedCaller = {
	readonly oauthCtx: OAuthContext | undefined;
	readonly facts: DoorScopeFacts;
	readonly identity: IdentityFacts;
	readonly actor: VerifiedActorArg | undefined;
	readonly master: boolean;
	/**
	 * True when every call of this caller carries its organisation on the transport:
	 * a non-master bearer whose org resolved to a permanent ID reaches Convex as the
	 * service account acting for it (`__actingOrg`, authenticatedConvexClient.ts).
	 */
	readonly actsForOrg: boolean;
	/**
	 * The organisation of the master bearer's VERIFIED actor (the agent credential
	 * resolved at the boundary, auth.ts resolveActorFromRequest), or undefined for
	 * every other caller. Forwarded as `verifiedOrg` at the doors of
	 * {@link MASTER_ACTOR_ORG_DOORS} only; everywhere else the master stays
	 * fleet-wide.
	 */
	readonly masterActorOrg: MasterActorOrg | undefined;
};

/**
 * The doors that REFUSE a claimless master: their handler calls
 * `requireVerifiedOrgFromServiceAccount` (convex/lib/verifiedOrg.ts), the one
 * emitter of RBAC_DENIED `verified-org-required`. A master bearer carrying a
 * verified actor is handed its actor's organisation as `verifiedOrg` there, and
 * nowhere else (coordinator ruling, option a): at every other door a master's
 * scope is what that door decides from the claims it already takes (for instance
 * profiles:listProfiles, which narrows by the forwarded verifiedActor).
 * A master with no verified actor stays refused at these doors, unchanged.
 *
 * DERIVED, never typed: test/master-actor-org-doors.test.ts re-derives the
 * refusing set from convex/ by the TypeScript AST (every call of the helper,
 * attributed to the exported registration that encloses it) and fails when it
 * differs from this set plus the ruled exclusions
 * ({@link MASTER_ACTOR_ORG_EXCLUDED}), or
 * when a call site, an emitter or a use of the helper is of a form it cannot
 * attribute.
 */
export const MASTER_ACTOR_ORG_DOORS: ReadonlySet<string> = new Set([
	"githubRepoMapping:getRoute",
	"githubRepoMapping:routedElsewhere",
]);

/**
 * The doors that refuse a claimless master and are kept OUT of
 * {@link MASTER_ACTOR_ORG_DOORS} by a ruling, each with its reason. A master with a
 * verified actor stays refused there. The derivation test requires every refusing
 * door of the backend to sit in exactly one of the two, so a new refusing door
 * fails it until someone rules on it.
 */
export const MASTER_ACTOR_ORG_EXCLUDED: Readonly<Record<string, string>> = {
	"kbMutations:claimUpload":
		"Pi ruling: an upload is written into one organisation's store, and a fleet master is never the author of a client's upload. claim_upload refuses a master with AUTH_NO_ORG_ID before the door (tools/kbIngest.ts resolveOrgContext), and no verifiedOrg is forwarded for it",
};

/** The organisation of a master bearer's verified actor: its slug, and its ID when the credential resolution carries one. */
export type MasterActorOrg = {
	readonly orgSlug: string;
	readonly orgId?: string;
};

/**
 * The organisation of a master bearer's verified actor: read from the boundary-
 * resolved agent credential (`oauthCtx.actor`, bound by Convex's
 * `agentCredentials:resolveAgentCredential`), never from a tool argument. The ID
 * is the actor's own (`actor.orgId`, returned by that same resolution), never the
 * master context's `orgClerkId` nor any other source. An actor without an agent ID
 * is not a verified actor here (the same rule as verifiedActorOf). Undefined for a
 * non-master and for a Clerk session.
 */
function masterActorOrgOf(
	oauthCtx: OAuthContext | undefined,
	master: boolean,
): MasterActorOrg | undefined {
	if (!master || oauthCtx === undefined || oauthCtx.clerkJwt !== undefined) {
		return undefined;
	}
	const actor = oauthCtx.actor;
	if (actor?.agentId === undefined || actor.agentId === "") return undefined;
	if (actor.orgSlug === "") return undefined;
	return actor.orgId !== undefined && actor.orgId !== ""
		? { orgSlug: actor.orgSlug, orgId: actor.orgId }
		: { orgSlug: actor.orgSlug };
}

/**
 * The verified caller of `oauthCtx`. Every value is read from the verified
 * context (never a tool argument), once per registration: nothing mutates the
 * context after authentication.
 */
export function verifiedCallerOf(
	oauthCtx: OAuthContext | undefined,
): VerifiedCaller {
	const actor = verifiedActorOf(oauthCtx);
	const verifiedOrgSlug = verifiedOrgSlugOf(oauthCtx);
	const verifiedOrgId = verifiedOrgIdOf(oauthCtx);
	const master = isMasterScope(oauthCtx);
	return {
		oauthCtx,
		facts: {
			...(personActorOf(oauthCtx) !== undefined &&
			oauthCtx?.accessTokenHash !== undefined
				? { personAccessTokenHash: oauthCtx.accessTokenHash }
				: {}),
			...(verifiedOrgSlug !== undefined ? { verifiedOrgSlug } : {}),
			...(verifiedOrgId !== undefined ? { verifiedOrgId } : {}),
			hasVerifiedActor: actor !== undefined,
			seat: resolveSeatOrg(oauthCtx),
		},
		identity: {
			isMaster: oauthCtx?.isMaster === true,
			hasClerkJwt: oauthCtx?.clerkJwt !== undefined,
			verifiedOrg: verifiedOrgSlug,
			hasVerifiedActor: actor !== undefined,
		},
		actor,
		master,
		masterActorOrg: masterActorOrgOf(oauthCtx, master),
		actsForOrg:
			oauthCtx !== undefined &&
			!isMasterScope(oauthCtx) &&
			oauthCtx.clerkJwt === undefined &&
			actingOrgOfBearer(oauthCtx) !== undefined,
	};
}

/** True when `door` takes a claim the MCP forwards (DOOR_SCOPE or an actor door). */
export function takesClaim(door: string): boolean {
	return (
		DOOR_SCOPE[door] !== undefined ||
		VERIFIED_ACTOR_DOORS.has(door) ||
		MASTER_ACTOR_CLAIM_DOORS.has(door)
	);
}

/** A door's claim for a caller, or the refusal of that caller. */
export type DoorClaimResolution =
	| { readonly claim: DoorClaim }
	| { readonly denied: string };

/** {@link DoorClaimResolution} for a door named at run time: its claim, or the no-claim tag. */
export type AnyDoorClaimResolution =
	| { readonly claim: DoorClaim | NoClaim }
	| { readonly denied: string };

/** The typed refusal of a caller that resolves no claim; rendered as the tool's error. */
export class DoorClaimRefusal extends Error {
	readonly door: string;
	constructor(message: string, door: string) {
		super(message);
		this.name = "DoorClaimRefusal";
		this.door = door;
	}
}

/** A programming error: a door called without its claim, or with another door's. */
export class DoorCallError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "DoorCallError";
	}
}

/**
 * The claim `caller` carries to `door`, acting under `actingName` (undefined: no
 * acting name, which for a person means "in its own name"), or the refusal:
 *   - `denied` from the door scope (a seat whose org does not resolve), or
 *   - the typed unresolved-org refusal, when the claim resolves to nothing and the
 *     caller is not the master nor a Clerk session.
 * A door that takes no claim is a programming error here (call noClaim).
 */
export function claimOrDenial(
	caller: VerifiedCaller,
	door: string,
	actingName?: string,
): DoorClaimResolution {
	if (!takesClaim(door)) {
		throw new DoorCallError(
			`doorCall: "${door}" takes no claim the MCP forwards (not in DOOR_SCOPE nor an actor door) — call it through noClaim`,
		);
	}
	const scope =
		DOOR_SCOPE[door] !== undefined
			? resolveDoorScope(door, actingName, doorFactsOf(caller, door))
			: { args: {} as DoorScopeArgs };
	if ("denied" in scope) return { denied: scope.denied };
	// The acting agent's ID, by the same rule the wrapped client applies (one proof
	// per call: none beside a verifiedPerson). A MASTER_ACTOR_CLAIM_DOORS door is
	// left to the wrapped client: its actor rides only a call with no verifiedOrg,
	// which only the whole call shows.
	const withActor = (
		MASTER_ACTOR_CLAIM_DOORS.has(door)
			? scope.args
			: withActorClaim(door, scope.args, caller.actor, caller.master)
	) as DoorScopeArgs & { verifiedActor?: VerifiedActorArg };
	const claim: Record<string, unknown> = { ...withActor };
	const carries =
		claim.verifiedOrg !== undefined ||
		claim.verifiedPerson !== undefined ||
		claim.verifiedActor !== undefined ||
		claim.seatOrgSlug !== undefined;
	if (!carries && !caller.actsForOrg) {
		const denial = unresolvedOrgDenial(caller.identity, door);
		if (denial !== null) return { denied: denial };
	}
	return { claim: { ...claim, [DOOR_CLAIM]: door } as DoorClaim };
}

/**
 * The caller facts a door's scope is resolved from. The caller's own, except at a
 * door of {@link MASTER_ACTOR_ORG_DOORS} for a master bearer with a verified actor:
 * there the verified organisation is the actor's. With the actor's org ID when the
 * credential resolution carried one (the door then resolves the claim by that ID
 * alone, convex/lib/verifiedOrg.ts resolveVerifiedOrgMapping); slug only otherwise
 * (accepted by the door as the expand phase). The ID is the actor's or none: an ID
 * the master context might carry is never paired with the actor's slug.
 */
function doorFactsOf(caller: VerifiedCaller, door: string): DoorScopeFacts {
	const org = caller.masterActorOrg;
	if (org === undefined || !MASTER_ACTOR_ORG_DOORS.has(door)) {
		return caller.facts;
	}
	const { verifiedOrgId: _contextId, ...facts } = caller.facts;
	return {
		...facts,
		verifiedOrgSlug: org.orgSlug,
		...(org.orgId !== undefined ? { verifiedOrgId: org.orgId } : {}),
	};
}

/** {@link claimOrDenial}, the refusal thrown as a {@link DoorClaimRefusal}. */
export function claimFor(
	caller: VerifiedCaller,
	door: string,
	actingName?: string,
): DoorClaim {
	const resolved = claimOrDenial(caller, door, actingName);
	if ("denied" in resolved) throw new DoorClaimRefusal(resolved.denied, door);
	return resolved.claim;
}

/**
 * The tag of a call to a door that takes no claim (its validator declares no
 * verified* argument; pinned by test/door-call-path.test.ts). Served as before,
 * whoever calls it. A door that takes a claim is a programming error here.
 */
export function noClaim(door: string): NoClaim {
	if (takesClaim(door)) {
		throw new DoorCallError(
			`doorCall: "${door}" takes a claim — call it through claimFor, never noClaim`,
		);
	}
	return { [DOOR_CLAIM]: door };
}

/**
 * The doors whose claim the MCP withholds ON PURPOSE, each with its reason. A door
 * here accepts a claim (pinned by test/door-call-path.test.ts) and is called
 * through {@link claimWithheld}, never noClaim: the divergence is declared at the
 * call, and mcp-doctor S-28 still reports the site, which is what it is.
 *
 * Empty: no claim is withheld. `profiles:listProfiles` left this table by operator
 * ruling (agent visibility): a caller sees only its own organisation's agents, so
 * list_peers forwards the verified actor and the door narrows the list; a
 * fleet-wide view is a right the backend grants from data
 * (test/agent-visibility.test.ts). A future entry is a ruling, written here with
 * its reason.
 */
export const CLAIM_WITHHELD: Readonly<Record<string, string>> = {};

/**
 * The tag of a call whose claim is withheld on purpose ({@link CLAIM_WITHHELD}). The
 * door takes a claim, so a caller with no organisation on the transport is refused
 * exactly as {@link claimOrDenial} refuses it.
 */
export function claimWithheld(caller: VerifiedCaller, door: string): NoClaim {
	if (CLAIM_WITHHELD[door] === undefined) {
		throw new DoorCallError(
			`doorCall: "${door}" is not a declared withheld claim (CLAIM_WITHHELD) — call it through claimFor or noClaim`,
		);
	}
	if (!caller.actsForOrg) {
		const denial = unresolvedOrgDenial(caller.identity, door);
		if (denial !== null) throw new DoorClaimRefusal(denial, door);
	}
	return { [DOOR_CLAIM]: door };
}

/**
 * For a door named at run time (an injected fetcher, a ui:// primitive): its
 * claim when it takes one, else the no-claim tag. Decided by the door, never by
 * the caller of the fetcher.
 */
export function claimOrDenialOfAnyDoor(
	caller: VerifiedCaller,
	door: string,
): AnyDoorClaimResolution {
	return takesClaim(door)
		? claimOrDenial(caller, door, undefined)
		: { claim: noClaim(door) };
}

/** {@link claimOrDenialOfAnyDoor}, the refusal thrown as a {@link DoorClaimRefusal}. */
export function claimForAnyDoor(
	caller: VerifiedCaller,
	door: string,
): DoorClaim | NoClaim {
	const resolved = claimOrDenialOfAnyDoor(caller, door);
	if ("denied" in resolved) throw new DoorClaimRefusal(resolved.denied, door);
	return resolved.claim;
}

/** The raw client methods the call path drives (a ConvexHttpClient satisfies it). */
export type BackendClient = {
	query: (name: never, args: never) => unknown;
	mutation: (name: never, args: never, ...rest: never[]) => unknown;
	action: (name: never, args: never) => unknown;
};

type DoorKind = "query" | "mutation" | "action";

/** The only client the tool layer holds. */
export type DoorClient = {
	// biome-ignore lint/suspicious/noExplicitAny: a Convex door's result is read by its tool
	readonly query: (door: string, args: ClaimedArgs) => Promise<any>;
	// biome-ignore lint/suspicious/noExplicitAny: a Convex door's result is read by its tool
	readonly mutation: (door: string, args: ClaimedArgs) => Promise<any>;
	// biome-ignore lint/suspicious/noExplicitAny: a Convex door's result is read by its tool
	readonly action: (door: string, args: ClaimedArgs) => Promise<any>;
	/** The verified caller whose claims this client's calls carry. */
	readonly caller: VerifiedCaller;
};

/**
 * The argument object sent on the wire for `door`: `args` without its tag, as the
 * tool built it (the claim spread into it). Throws when the tag is absent or was
 * built for another door: a call without its door's claim never reaches the wire.
 */
export function wireArgs(
	door: string,
	args: ClaimedArgs,
): Record<string, unknown> {
	const tag = (args as Partial<ClaimedArgs> | null | undefined)?.[DOOR_CLAIM];
	if (tag === undefined) {
		throw new DoorCallError(
			`doorCall: "${door}" was called without its claim — build the arguments with claimFor or noClaim`,
		);
	}
	if (tag !== door) {
		throw new DoorCallError(
			`doorCall: "${door}" was called with the claim built for "${tag}"`,
		);
	}
	const { [DOOR_CLAIM]: _tag, ...rest } = args as ClaimedArgs &
		Record<string, unknown>;
	return rest;
}

/**
 * Wraps the per-request raw client ONCE for `caller`. Every call is checked by
 * {@link wireArgs}, then the actor rule is applied to the WHOLE call
 * (withActorClaim, the rule withVerifiedActor applies, with the caller's actor
 * read once): it adds the agent ID only where the claim could not decide it
 * without the call's other arguments (a MASTER_ACTOR_CLAIM_DOORS door, a sender
 * on messages:sendMessage), and nothing to a call whose claim already carries a
 * proof, so the claim and the call never disagree.
 */
export function createDoorClient(
	raw: BackendClient,
	caller: VerifiedCaller,
): DoorClient {
	// A Proxy over the raw client that exposes the three door methods, each through
	// the claim check, and the caller; nothing else of the raw client is reachable.
	return new Proxy(raw, {
		get(target, prop) {
			if (prop === "caller") return caller;
			if (prop !== "query" && prop !== "mutation" && prop !== "action") {
				return undefined;
			}
			const kind: DoorKind = prop;
			return async (door: string, args: ClaimedArgs): Promise<unknown> => {
				const wire = withActorClaim(
					door,
					wireArgs(door, args),
					caller.actor,
					caller.master,
				);
				const method = (target as unknown as Record<DoorKind, unknown>)[
					kind
				] as (name: string, a: unknown) => Promise<unknown>;
				return Reflect.apply(method, target, [door, wire]);
			};
		},
	}) as unknown as DoorClient;
}
