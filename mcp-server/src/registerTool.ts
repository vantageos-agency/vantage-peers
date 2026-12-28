/**
 * defineTool — type-enforced tool registration wrapper.
 *
 * Problem this closes (S2, mission vp-multitenant-zero-hole-v1): the raw
 * `server.tool(...)` API lets an author register an MCP tool WITHOUT declaring
 * who may call it. Scope enforcement then lives inside each handler body and
 * depends on the author remembering to add a `guardRead`/`guardWrite`/
 * `guardMasterOnly`/`scopeFilterList` call or an acting-name check. A forgotten
 * guard is a silent cross-tenant hole.
 *
 * The fix is structural, not by convention: `defineTool` makes the caller
 * authorization a REQUIRED positional argument (`scope`, 3rd position).
 * Omitting it fails `tsc` (see the type-cases in
 * __tests__/registerTool-scope-enforcement.test.ts). There is no permissive
 * default — the "open to everyone" case EXISTS but must be spelled
 * `{ kind: "public", reason: ... }` explicitly and is therefore grep-able /
 * enumerable.
 *
 * This wrapper APPLIES the shared identity layer, it never re-authors it
 * (.claude/rules/one-identity-layer.md). The actual master/namespace/from
 * decisions come from ./auth.ts, which itself delegates to
 * `@vantageos/cloud-identity` (isMasterScope 0.3.0+). `defineTool` only decides
 * WHEN to call those predicates, from the declared `scope`. The positional
 * signature mirrors `server.tool(name, description, schema, annotations?, cb)`
 * with `scope` promoted ahead of `name`, so a migration is a one-line change.
 *
 * The `from` kind is the ONLY place the acting name of a `from`-scoped tool is
 * judged; a handler does not re-check it (an earlier
 * slice removed the in-handler copies, which re-decided an answered question).
 * Two gates, both before the handler, intersect and never widen:
 *   1. the actor binding — {@link bindActingNames} runs `decideActingClaim` (via `actingClaimRefusal`) on
 *      every declared acting name (`callerOrchestrator`, the `fromArg`);
 *   2. the roster (`fromAllowList`) — {@link enforceScope}, decided by
 *      `@vantageos/cloud-identity` `passesScopeFilter`.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import {
	passesScopeFilter,
	resolvePersonActingName,
} from "@vantageos/cloud-identity";
import { z } from "zod";
import {
	AGENT_DIRECTORY_DOOR,
	type DirectoryClaim,
	decideActingNameForResolvedAgent,
	type ResolvedAgent,
} from "./actorFromAgentId.js";
import {
	actingClaimRefusal,
	checkNamespaceRead,
	checkNamespaceWrite,
	internalClient,
	isMasterScope,
	isUnattributedClaim,
	NO_CONTEXT_REFUSAL,
	type OAuthContext,
	personActorOf,
	recordUnattributedClaim,
	seatAgentOf,
	toPackageOAuthCtx,
} from "./auth.js";
import { composeServedDescription } from "./descriptionsFr.js";
import { claimFor, verifiedCallerOf } from "./doorCall.js";
import { isClerkMember } from "./memberAuthor.js";
import { verifiedActorOf } from "./verifiedActor.js";

// ─────────────────────────────────────────────────────────────────────────────
// Scope declaration — a discriminated union. Every registration MUST pick one.
// There is deliberately NO default member: the type is only satisfiable by
// naming a `kind`. Each `kind` is a distinct grep target so the whole fleet of
// tools is enumerable by authorization posture:
//   grep -oE 'kind: "[a-z]+"' src/tools.ts | sort | uniq -c
// ─────────────────────────────────────────────────────────────────────────────

export type ToolScope =
	/**
	 * Callable by any authenticated identity. NOT a default — must be spelled
	 * out, so a reviewer can enumerate every public tool. `reason` forces the
	 * author to justify the exposure in the source (grep-able audit trail).
	 */
	| { readonly kind: "public"; readonly reason: string }
	/** Only master-scope sessions. Applied here via isMasterScope. */
	| { readonly kind: "master" }
	/**
	 * Read of a single namespace named by `namespaceArg`. The wrapper extracts
	 * that arg and runs checkNamespaceRead BEFORE the handler executes.
	 */
	| { readonly kind: "read"; readonly namespaceArg: string }
	/** Write of a single namespace named by `namespaceArg` (checkNamespaceWrite). */
	| { readonly kind: "write"; readonly namespaceArg: string }
	/** Ownership-gated on a `from`/creator identity named by `fromArg`. */
	| { readonly kind: "from"; readonly fromArg: string }
	/**
	 * The result set is filtered inside the handler with `scopeFilterList` /
	 * `scopeFilterGet` (owner/tenant discrimination the wrapper cannot do because
	 * it needs the post-query rows). The wrapper cannot auto-apply, so `reason`
	 * documents the in-handler enforcement and keeps it enumerable + deliberate.
	 * This is an escape hatch, never a bypass: it still forces a declaration.
	 */
	| { readonly kind: "filtered"; readonly reason: string };

/** All scope kinds — used by tests to prove enumerability / no default leaked. */
export const TOOL_SCOPE_KINDS = [
	"public",
	"master",
	"read",
	"write",
	"from",
	"filtered",
] as const;

export type ToolAuthContext = {
	readonly oauthCtx?: OAuthContext;
	/**
	 * Records that `toolName` was called by this request's caller (tool usage).
	 * Called by the wrapper AFTER the
	 * handler resolved or threw, never after a scope refusal; fire-and-forget:
	 * a throw or a rejection is swallowed and never fails the tool.
	 */
	readonly recordUsage?: (toolName: string) => Promise<unknown> | undefined;
	/**
	 * The namespace a `read` tool with an OPTIONAL namespace is served from when
	 * the caller names none: the session's own space, i.e. whoami's
	 * default_write_namespace. registerTools computes it once per request from
	 * the same live write space the write tools default from
	 * (defaultWriteNamespace(writeSpace)); undefined for master (an omitted
	 * namespace stays every namespace), for no context, and for a session with no
	 * natural default (the omission is then refused by checkNamespaceRead).
	 */
	readonly defaultReadNamespace?: string;
};

type McpTextResult = {
	content: { type: "text"; text: string }[];
	isError?: boolean;
	[k: string]: unknown;
};

function mcpError(message: string): McpTextResult {
	return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * The refusal text for an acting name the caller's roster does not list. Text
 * only: the decision is `passesScopeFilter`'s, made at the call site. It
 * surfaces the allowed values so an LLM caller can self-correct instead of
 * guessing identifiers (observed: Claude.ai guessed "Greek letter" when the
 * allowlist held a single person's name).
 */
export function fromNotOnRosterRefusal(
	ctx: OAuthContext,
	from: string,
): string {
	const allowed =
		ctx.fromAllowList.length === 0
			? "(none — this client has no allowed 'from' identities)"
			: ctx.fromAllowList.join(", ");
	return `Forbidden: from='${from}' is not in this client's allowlist (scope_profile=${ctx.scopeProfile}). Allowed: ${allowed}.`;
}

// Tool handler as accepted by the MCP SDK — (args, extra) => result.
// biome-ignore lint/suspicious/noExplicitAny: SDK arg/return shapes are wider than we constrain here; enforcement is by scope, not by this type.
type ToolHandler = (args: any, extra: any) => McpTextResult | Promise<any>;

// Loosely-typed annotations pass-through (matches SDK ToolAnnotations).
type ToolAnnotations = Record<string, unknown>;

/**
 * Applies the declared `scope` to `args` using the shared auth predicates.
 * Returns an mcpError result to short-circuit, or null to proceed.
 */
function enforceScope(
	scope: ToolScope,
	ctx: ToolAuthContext,
	args: Record<string, unknown>,
): McpTextResult | null {
	switch (scope.kind) {
		case "public":
			return null;
		case "filtered":
			// Enforced inside the handler (scopeFilterList/scopeFilterGet). The
			// declaration is mandatory; the runtime check lives with the rows.
			return null;
		case "master": {
			// Absence REFUSES — a missing oauthCtx is never master. Production
			// always carries a context (HTTP via bearerAuthMiddleware, stdio via
			// LOCAL_STDIO_TRUST_CTX), so this fires only for a misconfigured
			// caller, and it fails closed.
			if (!ctx.oauthCtx)
				return mcpError(
					"Forbidden: this tool requires master scope, but the request " +
						"carried no authorization context (absence is never master).",
				);
			if (isMasterScope(ctx.oauthCtx)) return null;
			return mcpError(
				`Forbidden: this tool requires master scope (current: ${ctx.oauthCtx.scopeProfile}).`,
			);
		}
		case "read": {
			const ns = args[scope.namespaceArg];
			const err = checkNamespaceRead(
				ctx.oauthCtx,
				ns === undefined ? undefined : String(ns),
			);
			return err ? mcpError(err) : null;
		}
		case "write": {
			const ns = args[scope.namespaceArg];
			const err = checkNamespaceWrite(ctx.oauthCtx, String(ns));
			return err ? mcpError(err) : null;
		}
		case "from": {
			const from = args[scope.fromArg];
			// No claim made by a master caller: nothing to verify, nothing to
			// refuse. (A claim is handled by bindActingNames + decideActingClaim;
			// feeding String(undefined) to the binder would invent one.)
			if ((from === undefined || from === null) && isMasterScope(ctx.oauthCtx))
				return null;
			if (!ctx.oauthCtx) return mcpError(NO_CONTEXT_REFUSAL);
			// The actor gate already ran: bindActingNames applied decideActingClaim
			// to this same argument (or derived it from the resolved actor) before
			// this call. What is left is the roster, which narrows the actor and
			// never substitutes for it. An omitted name for a non-master caller
			// reaches here as "undefined", which no roster lists: refused.
			const name = String(from);
			if (
				passesScopeFilter(
					toPackageOAuthCtx(ctx.oauthCtx, { actingName: true }),
					{
						createdBy: name,
					},
				)
			)
				return null;
			return mcpError(fromNotOnRosterRefusal(ctx.oauthCtx, name));
		}
	}
}

/**
 * A `read` tool whose namespace is OPTIONAL, called with none, is served from
 * `ownSpace` (ToolAuthContext.defaultReadNamespace): the namespace argument is
 * filled BEFORE the scope check and the handler, so the read check runs on it and
 * the handler forwards it to Convex. `ownSpace` undefined (master, no context, no
 * natural default) leaves the omission as it was: every namespace for master, the
 * list-across refusal for anyone else. A read tool whose schema REQUIRES the
 * namespace (list_memories, export_okf_bundle) never reaches here with
 * `ownSpace` set: its namespace names what is listed or exported, never implied.
 */
function withReadDefault(
	namespaceArg: string,
	ownSpace: string | undefined,
	args: Record<string, unknown>,
): Record<string, unknown> {
	if (ownSpace === undefined) return args;
	const ns = args[namespaceArg];
	if (ns !== undefined && ns !== null && ns !== "") return args;
	return { ...args, [namespaceArg]: ownSpace };
}

/**
 * Writer-role gate for a PERSON token, applied once in defineTool to every tool
 * that is not declared read-only. A person (signed in through /authorize) holds
 * a verified org role; a viewer may read and may not write. The decision is
 * Convex's existing pair `loadMemberWriterRoles` + `assertMemberMayWrite`
 * (convex/memberWriterRoles.ts), reached through the service-account query
 * `memberWriterRoles:assertPersonMayWrite`. Fail closed: a lookup that fails,
 * an absent role and a missing list all refuse. A seat token (no `principal`)
 * and an EXEMPT tool never reach it. A tool is exempt by DECLARATION, in its own
 * annotations, never by name here and never by role:
 *   - `readOnlyHint: true`  (checked against the handler by
 *     test/tool-annotations-agree-with-handlers.test.ts);
 *   - `ownStateOnly: true`  (Pi ruling): the tool writes only the caller's OWN
 *     state, and an authority of its own bounds whose state that is (mark_as_read:
 *     the receipt-owner check, `messages:markAsRead`). It is not a role
 *     exception; the declaration is a promise that the tool's own door decides
 *     ownership.
 */
async function enforcePersonWriterRole(
	oauthCtx: OAuthContext | undefined,
	toolName: string,
	exempt: boolean,
): Promise<McpTextResult | null> {
	if (exempt || oauthCtx?.principal !== "person") return null;
	if (!oauthCtx.clerkOrgSlug || oauthCtx.accessTokenHash === undefined) {
		return mcpError(
			`Forbidden: ${toolName} refused — person token carries no organisation.`,
		);
	}
	try {
		// The door is handed the hash of the bearer the person presented and
		// nothing else: it re-reads the organisation and the role from that token
		// row. Neither travels as an argument, so neither can be asserted.
		await internalClient().query(
			// biome-ignore lint/suspicious/noExplicitAny: Convex string API
			"memberWriterRoles:assertPersonMayWrite" as any,
			{
				verifiedPerson: { accessTokenHash: oauthCtx.accessTokenHash },
				door: `mcp:${toolName}`,
			},
		);
		return null;
	} catch (err: unknown) {
		// A ConvexError carries its payload in `.data`; the message is opaque.
		const data = (err as { data?: unknown }).data;
		const message = `${err instanceof Error ? err.message : String(err)} ${
			typeof data === "string" ? data : JSON.stringify(data ?? "")
		}`;
		const denied = message.includes("role-not-writer");
		return mcpError(
			denied
				? `Forbidden: ${toolName} is a write and the organisation role "${oauthCtx.orgRole ?? "none"}" is not a writer role (RBAC_DENIED role-not-writer).`
				: `Forbidden: ${toolName} refused — the writer-role check could not be completed (fail closed).`,
		);
	}
}

/**
 * The acting-name arguments a tool declares: every parameter through which a
 * caller TYPES who is acting. `callerOrchestrator` is one by name; the `from`
 * kind's `fromArg` (createdBy / from / orchestratorId ...) is the same thing
 * under another spelling. Derived from the tool's own declaration, so a tool
 * added tomorrow that declares either is bound without anyone remembering to.
 */
export function actingNameKeys(
	scope: ToolScope,
	schema: z.ZodRawShape,
): string[] {
	const keys = new Set<string>();
	if ("callerOrchestrator" in schema) keys.add("callerOrchestrator");
	if (scope.kind === "from") keys.add(scope.fromArg);
	return [...keys];
}

/**
 * bindActingNames — an acting-name argument is a CLAIM the resolved actor
 * verifies, never an authority (decideActingClaim). Runs BEFORE the tool's
 * scope check and BEFORE the handler, once, for every tool.
 *
 *   - claimed, and the caller resolved an agent BY ID (credential, seat stamp,
 *     a person's personal agent) → the actor IS that ID: the name is refused
 *     only when it designates a DIFFERENT agent (AGENT_IDENTITY_MISMATCH, every
 *     mode), else rebound to the agent's stored label (actorFromAgentId.ts).
 *     Spelling never decides.
 *   - claimed, no credential presented        → per the cutover switch
 *     (actorCredentialMode): permissive serves it AND records it unattributed;
 *     strict refuses it (AGENT_CREDENTIAL_REQUIRED).
 *   - omitted and an actor is resolved        → DERIVED: the handler (and the
 *     Convex mutation it forwards to) receives the actor's own name.
 *   - omitted and no actor                    → left omitted. No claim was
 *     made; nothing is granted and nothing is defaulted in.
 *
 * The argument therefore can only restate what the credential already grants:
 * it may narrow, it can never widen.
 */
async function bindActingNames(
	oauthCtx: OAuthContext | undefined,
	keys: readonly string[],
	args: Record<string, unknown>,
): Promise<
	| { denied: McpTextResult }
	| {
			args: Record<string, unknown>;
			unattributed: [key: string, name: string][];
	  }
> {
	const unattributed: [string, string][] = [];
	let bound = args;
	for (const key of keys) {
		const claimed = args[key];
		if (claimed === undefined || claimed === null) {
			if (oauthCtx?.actor) {
				bound = { ...bound, [key]: oauthCtx.actor.agentName };
			} else if (oauthCtx && !isMasterScope(oauthCtx)) {
				// A seat that resolved to an agent BY ID acts as that agent.
				const seat = seatAgentOf(oauthCtx);
				if (seat !== undefined) bound = { ...bound, [key]: seat.agentName };
			}
			continue;
		}
		// A caller that resolved an agent BY ID acts as that ID: a typed name never
		// decides by its spelling (actorFromAgentId.ts). It is refused only when it
		// designates a DIFFERENT agent; otherwise the argument is rebound to the
		// agent's stored label and the write is attributed to the caller's ID.
		// (A credential-bound actor wins, then a seat stamp: the order of
		// actingClaimDecision. An actor without an ID resolves no agent.)
		const actor = oauthCtx?.actor;
		const resolved: ResolvedAgent | undefined = actor
			? actor.agentId && actor.agentName
				? { agentId: actor.agentId, agentName: actor.agentName }
				: undefined
			: oauthCtx
				? seatAgentOf(oauthCtx)
				: undefined;
		if (oauthCtx && resolved !== undefined) {
			// The directory door's claim, read here where the identity is already resolved: the caller's
			// organisation (claimFor) and the acting agent. No organisation -> no claim -> the directory
			// reads as unreadable and the decision refuses closed (actorFromAgentId.ts).
			let directoryClaim: DirectoryClaim | undefined;
			try {
				const verified = verifiedActorOf(oauthCtx);
				directoryClaim = {
					...claimFor(verifiedCallerOf(oauthCtx), AGENT_DIRECTORY_DOOR),
					...(verified !== undefined ? { verifiedActor: verified } : {}),
				};
			} catch {
				directoryClaim = undefined;
			}
			const byId = await decideActingNameForResolvedAgent(
				oauthCtx,
				resolved,
				String(claimed),
				directoryClaim,
			);
			if (!byId.ok) return { denied: mcpError(byId.error) };
			bound = { ...bound, [key]: byId.label };
			continue;
		}
		const err = actingClaimRefusal(oauthCtx, String(claimed));
		if (err) return { denied: mcpError(err) };
		// A typed name with no credential behind it (permissive mode only — strict
		// refused above). Collected here, RECORDED by the caller only once the
		// scope check has also passed, so the count is calls actually served on a
		// typed name: exactly what strict mode would start refusing.
		if (isUnattributedClaim(oauthCtx, String(claimed))) {
			unattributed.push([key, String(claimed)]);
		}
	}
	return { args: bound, unattributed };
}

/**
 * The one step that gives an agent-less person an agent: the consent page is
 * shown again only on a new authorization, never on a refresh.
 */
export const PERSON_NO_AGENT_STEP =
	"To act through an agent, reconnect this client to VantagePeers and choose (or, as an organisation admin, create) an agent on the consent page.";

/**
 * The sentence a tool's description carries when a person connected without an
 * agent cannot call it: derived in defineTool from the tool's own declaration (it
 * names acting-name arguments, is not read-only or own-state, and declares no
 * `personDoor`), so the description says exactly what bindPersonActingNames does.
 * Pinned against the server's behaviour by test/client-seat-matrix.test.ts.
 */
export const NO_PERSON_DOOR_NOTE =
	" A person connected without an agent is refused here (PERSON_NO_HUMAN_DOOR): reconnect and choose an agent on the consent page.";

/** Appended by defineTool to the namespace parameter of every `read` tool. */
export const READ_NAMESPACE_NOTE =
	" A session with no own space (whoami's default_write_namespace is null) must name it: a call without it is refused, and the refusal names the namespaces this session may read.";

/**
 * bindPersonActingNames — a PERSON (OAuth person token, #1444) acts in its OWN
 * name, "user:<subject>" read from the token row (personActorOf), never from an
 * argument. Runs only for a person with
 * no agent credential, on a tool that declares acting-name arguments and is not
 * exempt (read-only / own-state). Returns:
 *   - `null`: not this caller, or an acting name names an AGENT: the agent rules
 *     decide unchanged (bindActingNames -> AGENT_CREDENTIAL_REQUIRED without a
 *     credential);
 *   - `{ denied }`: an acting name names ANOTHER user (PERSON_ACTS_AS_ITSELF),
 *     or every name is omitted and the tool has no human door
 *     (PERSON_NO_HUMAN_DOOR, by declaration: `personDoor: true`);
 *   - `{ args }`: the person acts as itself. Its own "user:<subject>", if typed,
 *     is removed: the handler forwards no name, and the token-hash proof
 *     (`verifiedPerson`) instead, from which the Convex door re-reads the person.
 */
function bindPersonActingNames(
	oauthCtx: OAuthContext | undefined,
	toolName: string,
	keys: readonly string[],
	personDoor: boolean,
	args: Record<string, unknown>,
): { denied: McpTextResult } | { args: Record<string, unknown> } | null {
	const self = personActorOf(oauthCtx);
	if (self === undefined || keys.length === 0) return null;
	let bound = args;
	for (const key of keys) {
		const claimed = args[key];
		if (claimed === undefined || claimed === null) continue;
		// The own-name rule is @vantageos/cloud-identity's. No agent credential
		// is passed: personActorOf is undefined for a person that presented one.
		const decision = resolvePersonActingName({
			principal: { actor: self },
			claimedName: String(claimed),
			door: toolName,
		});
		if (decision.ok) {
			bound = { ...bound, [key]: undefined };
			continue;
		}
		// An AGENT name: the agent rules decide (bindActingNames: the cutover
		// mode, the seat exemption, AGENT_CREDENTIAL_REQUIRED) - they are this
		// server's own and stay here.
		if (decision.refusal.code !== "PERSON_ACTS_AS_ITSELF") return null;
		return {
			denied: mcpError(
				`PERSON_ACTS_AS_ITSELF: ${toolName} names "${String(claimed)}" in ${key}, but this token acts for ${self} — a person acts only in its own name. Omit ${key} to act as yourself.`,
			),
		};
	}
	if (!personDoor) {
		return {
			denied: mcpError(
				`PERSON_NO_HUMAN_DOOR: ${toolName} has no door through which a person acts in its own name — it needs an agent name and that agent's credential (${keys.join(", ")}). ${PERSON_NO_AGENT_STEP}`,
			),
		};
	}
	return { args: bound };
}

/**
 * Wraps a tool's raw zod shape in a STRICT object schema.
 *
 * Root cause fixed here (restored
 * after the Day-159 revert of #1189/#1191): the MCP SDK parses
 * `request.params.arguments` against the tool's declared input schema in its
 * default (non-strict) mode BEFORE our handler ever runs
 * (@modelcontextprotocol/server McpServer `validateToolInput` ->
 * `validateStandardSchema`). Zod's default object mode silently STRIPS any key not
 * declared in the shape — an unrecognized parameter from a stale/frozen
 * client tool-list (or a typo) vanishes with zero signal, and the call still
 * returns success. `.strict()` makes zod reject the parse instead, and the
 * SDK surfaces that as a loud `ProtocolError(InvalidParams, ...)` — before our
 * handler, before Convex — naming every unrecognized key by name (zod's
 * `unrecognized_keys` issue lists them verbatim).
 *
 * This does NOT affect legitimate optional params: a declared-but-omitted
 * field (e.g. `endOfDayIndex` missing from a stale client) still parses fine
 * under `.strict()` — strict mode only rejects keys ABSENT from the shape,
 * never keys present-but-undefined.
 */
export function buildStrictInputSchema(
	shape: z.ZodRawShape,
): z.ZodObject<z.ZodRawShape> {
	return z.object(shape).strict();
}

/**
 * Keys a tool no longer declares but still ACCEPTS, and drops before strict
 * validation (Pi ruling 2026-11-10).
 * `fields` had no effect on these seven list tools (every row comes back
 * whole); it is removed from their published input schema, and a caller that
 * still sends it must not receive a new refusal for a parameter that did
 * nothing. Only the keys named here, only on the tools named here: every other
 * unknown key on these tools is still refused, and no other tool is loosened.
 */
export const IGNORED_UNDECLARED_KEYS: Readonly<
	Record<string, readonly string[]>
> = {
	list_recurring_tasks: ["fields"],
	list_peers: ["fields"],
	list_fix_patterns: ["fields"],
	list_messages: ["fields"],
	list_memories: ["fields"],
	list_episodes: ["fields"],
	list_diaries: ["fields"],
};

/**
 * The input schema a tool is registered with: buildStrictInputSchema, preceded
 * for a tool of IGNORED_UNDECLARED_KEYS by a step that drops those keys. The
 * published JSON Schema is the strict object's (the drop step has no JSON
 * form), so the dropped keys are not advertised.
 */
export function buildInputSchema(
	name: string,
	shape: z.ZodRawShape,
): z.ZodType {
	const strict = buildStrictInputSchema(shape);
	const ignored = (IGNORED_UNDECLARED_KEYS[name] ?? []).filter(
		(k) => !(k in shape),
	);
	if (ignored.length === 0) return strict;
	return z.preprocess((value) => {
		if (value === null || typeof value !== "object" || Array.isArray(value))
			return value;
		const kept: Record<string, unknown> = { ...value };
		for (const k of ignored) delete kept[k];
		return kept;
	}, strict);
}

/**
 * Register a tool through the mandatory-scope wrapper.
 *
 * Positional drop-in for `server.tool(name, description, schema, annotations?,
 * handler)` with `scope` promoted to the 3rd argument (right after `ctx`).
 * `scope` is required by the type — omitting it is a compile error.
 *
 * REGISTRATION PATH (Day-159 incident fix, see buildStrictInputSchema doc
 * above): the deprecated `server.tool(name, description, schema, ...)`
 * legacy overload distinguishes "a raw params shape was passed" from "an
 * already-built Zod schema instance was passed" via
 * `isZodRawShapeCompat(firstArg)` — and a `.strict()` ZodObject FAILS that
 * check (it IS a schema instance, not a raw shape record), so the SDK
 * mis-parses it as `ToolAnnotations` and throws
 * `Tool <name> expected a Zod schema or ToolAnnotations, but received an
 * unrecognized object` at registration time — the server cannot boot. The
 * config-object `server.registerTool(name, config, cb)` API accepts
 * `config.inputSchema` as a full schema instance. Since the move to
 * @modelcontextprotocol/server 2.x the positional `.tool()` overload no longer
 * exists at all and `registerTool` takes a Standard Schema object (a zod >= 4.2
 * object qualifies). Handing the strict schema to `registerTool` therefore
 * boots AND gets the strict validation applied by the SDK's own
 * `validateToolInput` before our handler runs.
 */
export function defineTool(
	server: McpServer,
	ctx: ToolAuthContext,
	scope: ToolScope,
	name: string,
	description: string,
	schema: z.ZodRawShape,
	...rest:
		| [handler: ToolHandler]
		| [annotations: ToolAnnotations, handler: ToolHandler]
): void {
	const handler = rest[rest.length - 1] as ToolHandler;
	const declaredAnnotations =
		rest.length === 2 ? (rest[0] as ToolAnnotations) : undefined;
	// `outputSchema` rides in the annotations object at the call site (so every
	// tool keeps the one `defineTool(...)` registration shape) and is lifted here
	// into the SDK config. The SDK then REQUIRES the handler to return
	// `structuredContent` matching it. It is never forwarded as an annotation.
	// `ownStateOnly` is likewise a server-side declaration (read by the
	// person-token gate), never advertised to a client as a hint.
	// `personDoor` too: the tool's Convex door admits a person acting in its own
	// name (bindPersonActingNames), a server-side declaration, never a hint.
	// `memberAuthorDoor` likewise: the tool's Convex door records a Clerk-JWT
	// member as "user:<verified subject>" itself, so the acting name that member
	// typed is dropped before the handler (memberAuthor.ts).
	const {
		outputSchema,
		ownStateOnly,
		personDoor,
		memberAuthorDoor,
		...annotations
	} = (declaredAnnotations ?? {}) as {
		outputSchema?: z.ZodRawShape | z.ZodObject<z.ZodRawShape>;
		ownStateOnly?: boolean;
		personDoor?: boolean;
		memberAuthorDoor?: boolean;
	} & ToolAnnotations;

	// Every tool declares the shape of its structuredContent: a registration
	// without an outputSchema fails here, at registration, naming the tool, so a
	// tool can no longer be served without one (mcp-doctor S-51).
	if (outputSchema === undefined) {
		throw new Error(
			`defineTool: the tool "${name}" declares no outputSchema. Every tool declares one and answers structuredContent; add \`outputSchema\` to its annotations object (src/outputSchemas.ts).`,
		);
	}

	const actingKeys = actingNameKeys(scope, schema);
	// A `read` tool whose namespace the schema lets a caller omit. Only such a
	// tool says it can be omitted (READ_NAMESPACE_NOTE) and only such a tool is
	// served from the session's own space when it is (withReadDefault).
	const readNamespaceArg =
		scope.kind === "read" &&
		schema[scope.namespaceArg] !== undefined &&
		(schema[scope.namespaceArg] as z.ZodType).safeParse(undefined).success
			? scope.namespaceArg
			: undefined;
	// The same exemption guardedHandler applies: no person acting-name gate.
	const exemptByDeclaration =
		annotations.readOnlyHint === true || ownStateOnly === true;
	// An acting name is a claim, never the way a caller is identified: a caller
	// that resolved an agent ID acts as that ID and may leave the name out. So it
	// is optional in the advertised schema; the keys that WERE required stay
	// required for every caller that resolved none (checked in guardedHandler).
	const requiredActingKeys = actingKeys.filter(
		(key) => !(schema[key] as z.ZodType).isOptional(),
	);
	const advertisedSchema: z.ZodRawShape = {
		...schema,
		...Object.fromEntries(
			requiredActingKeys.map((key) => [
				key,
				(schema[key] as z.ZodType).optional(),
			]),
		),
		// A `read` tool's namespace is optional in the schema: the fleet master may
		// omit it, a session with an own space reads that space (withReadDefault),
		// and a session with none is refused without one (checkNamespaceRead): the
		// parameter says so, derived from the declaration. A namespace the schema
		// already requires carries no such note: the schema says it.
		...(readNamespaceArg !== undefined
			? {
					[readNamespaceArg]: (schema[readNamespaceArg] as z.ZodType).describe(
						`${(schema[readNamespaceArg] as z.ZodType).description ?? ""}${READ_NAMESPACE_NOTE}`,
					),
				}
			: {}),
	};

	// Runs the handler, then records the call. The recording is fire-and-forget and
	// can never change the outcome: a synchronous throw and a rejected promise are
	// both swallowed. It is reached only once a handler is invoked, so a refusal
	// returned before it (scope, role, acting name) records nothing.
	const run: ToolHandler = async (a, extra) => {
		try {
			return await handler(a, extra);
		} finally {
			try {
				const recorded = ctx.recordUsage?.(name);
				if (recorded !== undefined && typeof recorded.then === "function") {
					recorded.then(undefined, () => undefined);
				}
			} catch {
				// a recording failure never fails the tool
			}
		}
	};

	const guardedHandler: ToolHandler = async (rawArgs, extra) => {
		// A read that names no namespace reads the session's own space (see
		// withReadDefault); every later step sees the substituted value.
		const args =
			readNamespaceArg === undefined
				? rawArgs
				: withReadDefault(
						readNamespaceArg,
						ctx.defaultReadNamespace,
						(rawArgs ?? {}) as Record<string, unknown>,
					);
		// First, before any argument is read: a person whose role may not write
		// is refused on every non-read-only tool.
		const exempt = annotations.readOnlyHint === true || ownStateOnly === true;
		// A Clerk-JWT member writing a record that Convex authors as the member: the
		// typed acting name is not a claim anyone can honour, so it is dropped and the
		// verified subject is what Convex records. Every other caller is unchanged.
		// A member presenting a per-agent credential keeps the agent rules below (a
		// name that is not the credential's is still AGENT_IDENTITY_MISMATCH); the
		// handler then forwards no author for it either.
		if (
			memberAuthorDoor === true &&
			!exempt &&
			isClerkMember(ctx.oauthCtx) &&
			ctx.oauthCtx?.actor === undefined
		) {
			const dropped = { ...((args ?? {}) as Record<string, unknown>) };
			for (const key of actingKeys) dropped[key] = undefined;
			return run(dropped, extra);
		}
		const roleDenied = await enforcePersonWriterRole(
			ctx.oauthCtx,
			name,
			exempt,
		);
		if (roleDenied) return roleDenied;
		// A person acting in its own name: no acting name reaches the handler, so
		// the `from` kind's name check has nothing to check; every other declared
		// scope still applies.
		const person = exempt
			? null
			: bindPersonActingNames(
					ctx.oauthCtx,
					name,
					actingKeys,
					personDoor === true,
					(args ?? {}) as Record<string, unknown>,
				);
		if (person && "denied" in person) return person.denied;
		if (person) {
			if (scope.kind !== "from") {
				const denied = enforceScope(scope, ctx, person.args);
				if (denied) return denied;
			}
			return run(person.args, extra);
		}
		const bound = await bindActingNames(
			ctx.oauthCtx,
			actingKeys,
			(args ?? {}) as Record<string, unknown>,
		);
		if ("denied" in bound) return bound.denied;
		// The acting name is optional in the advertised schema (below), so a
		// caller that resolved no agent ID and left a formerly required one out is
		// refused here, as the schema once did.
		for (const key of requiredActingKeys) {
			if (bound.args[key] === undefined || bound.args[key] === null) {
				return mcpError(
					`ACTING_NAME_REQUIRED: ${name} needs \`${key}\`: this credential resolves no agent ID, so the acting name cannot be derived. Pass \`${key}\`.`,
				);
			}
		}
		const denied = enforceScope(scope, ctx, bound.args);
		if (denied) return denied;
		if (ctx.oauthCtx) {
			for (const [key, claimed] of bound.unattributed) {
				recordUnattributedClaim(ctx.oauthCtx, name, key, claimed);
			}
		}
		return run(bound.args, extra);
	};

	// STRICT wrap: reject any arg key not in `schema` instead of silently
	// stripping it (see buildStrictInputSchema doc comment above).
	const strictSchema = buildInputSchema(name, advertisedSchema);

	// Registered via the config-object API (not the deprecated positional
	// `server.tool(...)` overload) — that overload's raw-shape/annotations
	// disambiguation cannot accept an already-built strict ZodObject without
	// throwing at boot. See defineTool doc comment above.
	// biome-ignore lint/suspicious/noExplicitAny: SDK overload set is wider than our spec type.
	const registerTool = server.registerTool.bind(server) as any;
	// A tool a person without an agent cannot call says so (NO_PERSON_DOOR_NOTE).
	const noPersonDoor =
		actingKeys.length > 0 && !exemptByDeclaration && personDoor !== true;
	const english = noPersonDoor
		? `${description}${NO_PERSON_DOOR_NOTE}`
		: description;
	// mcp-standard C-19: the served description is "<English> / <French>"
	// (descriptionsFr.ts composes).
	const advertisedDescription = composeServedDescription(name, english);
	registerTool(
		name,
		{
			description: advertisedDescription,
			inputSchema: strictSchema,
			annotations: declaredAnnotations === undefined ? undefined : annotations,
			// @modelcontextprotocol/server 2.x takes a Standard Schema object for
			// outputSchema (raw shapes are not auto-wrapped there): wrap one here.
			outputSchema:
				outputSchema instanceof z.ZodType
					? outputSchema
					: z.object(outputSchema),
		},
		guardedHandler,
	);
}
