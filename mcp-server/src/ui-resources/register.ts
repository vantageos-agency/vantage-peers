/**
 * Registration of the SEP-1865 `ui://vp/v1/{primitive}` resource template on a
 * per-request McpServer. VantagePeers Cloud (HTTP /mcp entry, server-http.ts).
 *
 * Extracted from server-http.ts so the resources/read callback can be driven
 * through the real SDK in a test (in-memory transport) with a mock Convex
 * client and an arbitrary verified caller (task k17d6s1fsfy9fg7p339gq3rqnx8hc4qh).
 */

import {
	type McpServer,
	ProtocolError,
	ProtocolErrorCode,
	ResourceTemplate,
} from "@modelcontextprotocol/server";
import { isMasterScope, type OAuthContext } from "../auth.js";
import { actingOrgOfBearer } from "../authenticatedConvexClient.js";
import {
	type BackendClient,
	type ClaimedArgs,
	claimOrDenial,
	type DoorClaim,
	type DoorClient,
	type NoClaim,
	noClaim,
	takesClaim,
	type VerifiedCaller,
} from "../doorCall.js";
import { verifiedOrgSlugOf } from "../doorScope.js";
import {
	listUiResources,
	readUiResource,
	type UiResourceCallerIdentity,
} from "./index.js";

/** The raw client the registration wraps into the door call path (doorCall.ts). */
export type UiResourceConvexClient = Pick<BackendClient, "query">;

/**
 * Fail-closed admission for resources/read of ui://vp/v1/* (task
 * k17d6s1fsfy9fg7p339gq3rqnx8hc4qh). The primitives apply no tenant gate of
 * their own, so the read is admitted only when Convex itself scopes it:
 *
 *   (a) a Clerk-JWT caller (`clerkJwt` set, auth.ts case 2.5): its OWN verified
 *       token reaches Convex (selectConvexClientForRequest), which resolves
 *       its own org — never cross-tenant;
 *   (b) a master caller (`isMasterScope`): fleet-wide by right.
 *
 * Every other caller (a non-master OAuth bearer) would be served through the
 * fleet SERVICE-ACCOUNT client, which Convex resolves as master/fleet-wide, so
 * it is refused. An undefined context is refused too: absence is never master.
 * The proper per-tenant scoping of these primitives is a follow-up; this gate
 * only closes the leak.
 */
export function isUiResourceReadAdmitted(
	oauthCtx: OAuthContext | undefined,
): boolean {
	if (oauthCtx === undefined) return false;
	if (oauthCtx.clerkJwt) return true;
	if (isMasterScope(oauthCtx)) return true;
	// (c) a non-master bearer whose organisation RESOLVED (task
	//     k179y0wpsd6fv7055f4p2w6b358hdrxe): its client is the service account
	//     acting for that org (selectConvexClientForRequest, `__actingOrg` on
	//     every call), which Convex answers as an ordinary member of it, so the
	//     primitives' reads are tenant-scoped in Convex. Same predicate as the
	//     client selection; no resolved org is still a refusal.
	return actingOrgOfBearer(oauthCtx) !== undefined;
}

/**
 * The refusal, as an MCP error (never an empty resource:
 * refusal-is-distinguishable-from-absence.md). Carries the RBAC_DENIED code
 * and the door in both the message and the structured `data`.
 */
export function uiResourceReadRefusal(
	uri: string,
	reason = "ui-resource-not-tenant-scoped",
): ProtocolError {
	// allow-local-identity: cloud-identity exports no producer that judges an MCP caller context (master or Clerk-JWT only); security fail-closed gate, producer tracked in task k1705dcbg3eysk3ymwv8xg2wxd8hd528
	const primitive = new URL(uri).pathname.replace(/^\/v1\//, "");
	const door = `resources/read ui://vp/v1/${primitive}`;
	return new ProtocolError(
		ProtocolErrorCode.InvalidRequest,
		`RBAC_DENIED: ${door} is served only to a Clerk-JWT caller, a master caller, or a bearer whose organisation resolved. This is a refusal, NOT an empty resource.`,
		{ code: "RBAC_DENIED", door, reason },
	);
}

/** A caller whose scope Convex itself resolves: the fleet master (fleet-wide by right) or a Clerk session. */
function isConvexScopedCaller(oauthCtx: OAuthContext): boolean {
	return isMasterScope(oauthCtx) || oauthCtx.clerkJwt !== undefined;
}

/**
 * The verified-org half of S-28 for resources/read: a caller that is neither the
 * master nor a Clerk session must carry a verified organisation SLUG, because the
 * door claim (`verifiedOrg`) is built from it. A bearer admitted by
 * {@link isUiResourceReadAdmitted} through its org ID alone, with no slug, would
 * reach the door claimless: it is refused here, typed, before any Convex query.
 * Returns null when the read may proceed.
 */
export function uiResourceOrgDenial(
	uri: string,
	oauthCtx: OAuthContext,
): ProtocolError | null {
	if (isConvexScopedCaller(oauthCtx)) return null;
	if (verifiedOrgSlugOf(oauthCtx) !== undefined) return null;
	return uiResourceReadRefusal(uri, "verified-org-unresolved");
}

/**
 * The claim a primitive's door call carries, resolved by the door call path
 * (doorCall.ts claimOrDenialOfAnyDoor) from the verified oauthContext only, never
 * from the resource URI: `verifiedOrg` for every door in DOOR_SCOPE that takes it,
 * the agent ID for an actor door, nothing for a door that takes no claim. The
 * master and a Clerk session carry no organisation (Convex resolves their scope
 * itself). Null when the resolution is refused: the caller refuses it with the
 * typed ui:// refusal, so a door that takes the claim is never called claimless.
 */
export function uiResourceDoorClaim(
	caller: VerifiedCaller,
	door: string,
): DoorClaim | NoClaim | null {
	if (!takesClaim(door)) return noClaim(door);
	const resolved = claimOrDenial(caller, door);
	return "denied" in resolved ? null : resolved.claim;
}

/**
 * The arguments a primitive's door call sends: the primitive's own arguments, then the
 * verified claim, set LAST so an argument the primitive passes (from the resource URI or
 * otherwise) can never replace it. Null when the caller's door scope is denied.
 */
export function uiResourceDoorArgs(
	caller: VerifiedCaller,
	door: string,
	args: Record<string, unknown>,
): (Record<string, unknown> & ClaimedArgs) | null {
	const claim = uiResourceDoorClaim(caller, door);
	if (claim === null) return null;
	return { ...args, ...claim };
}

export function registerUiResources(
	server: McpServer,
	// The door call path (doorCall.ts) built by the caller (server-http.ts) for this
	// request's verified caller, the same path registerTools builds, so a door call
	// carries the caller's claim and agent ID exactly where a tool call does.
	convex: Pick<DoorClient, "query" | "caller">,
	oauthCtx: OAuthContext | undefined,
	identity: UiResourceCallerIdentity,
	// The origin this request was served on (resolveIssuer), for the views'
	// `_meta.ui.domain`. Null when unknown: no domain is declared.
	publicBaseUrl: string | null = null,
): void {
	// Registered with a ResourceTemplate so that resources/list (via
	// listCallback) and resources/read both work.
	// URI pattern: ui://vp/v1/{primitive}  — query params read from the URL object.
	const uiResourceTemplate = new ResourceTemplate("ui://vp/v1/{primitive}", {
		list: async () => ({ resources: listUiResources(publicBaseUrl) }),
	});
	server.registerResource(
		"vp-ui",
		uiResourceTemplate,
		{
			description:
				"SEP-1865 VantagePeers Generative UI primitives (HTML inline, Shadow DOM scoped)",
		},
		async (uri) => {
			// Gate BEFORE any Convex query: a refused caller reaches no backend.
			if (!isUiResourceReadAdmitted(oauthCtx)) {
				throw uiResourceReadRefusal(uri.toString());
			}
			// Admitted implies a context. A bearer with no verified org slug is
			// refused typed here, before any door call (S-28).
			if (oauthCtx === undefined) throw uiResourceReadRefusal(uri.toString());
			const orgDenial = uiResourceOrgDenial(uri.toString(), oauthCtx);
			if (orgDenial !== null) throw orgDenial;
			const fetchConvex = async (
				functionName: string,
				args: Record<string, unknown>,
			) => {
				// The claim (doorCall.ts) is set after the URI-derived arguments, so a
				// URI argument can never replace it; a refused resolution is the typed
				// ui:// refusal, and no door is called.
				const doorArgs = uiResourceDoorArgs(convex.caller, functionName, args);
				if (doorArgs === null) {
					throw uiResourceReadRefusal(uri.toString(), "door-scope-denied");
				}
				return convex.query(functionName, doorArgs);
			};
			// `identity` (master + callerIdentities) is computed by the caller
			// (server-http.ts) from the verified oauthCtx, as before the extraction.
			return await readUiResource(
				uri.toString(),
				fetchConvex,
				identity,
				publicBaseUrl,
			);
		},
	);
}
