/**
 * Person authorization for the OAuth routes (GET /authorize, GET
 * /authorize/callback, POST /authorize/org, POST /token's authorization_code
 * grant, GET /userinfo, /.well-known/openid-configuration).
 *
 * The decisions live in @vantageos/cloud-identity (startAuthorize,
 * resumeAuthorize, exchangeAuthorizationCode, buildDiscoveryDocument,
 * buildUserInfo). This module owns only what the package takes as parameters:
 * the environment, the Convex-backed code store, the client lookup, the Clerk
 * Backend API calls and the picker page.
 *
 * FAIL-CLOSED: when any required environment value is missing the runtime is
 * `{ ok: false }` and the routes answer 503. There is no auto-approve path and
 * no fallback to a client's scope profile.
 */

import { createClerkClient } from "@clerk/backend";
import type {
	AuthorizationCodeStore,
	AuthorizeClient,
	AuthorizeConfig,
	AuthorizeDeps,
	ClerkJwks,
	ClerkOrgMembership,
	ClerkUserLike,
	ConsumeCodeResult,
	OrgPickerModel,
} from "@vantageos/cloud-identity";
import { ConvexError } from "convex/values";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { internalClient } from "./auth.js";
import {
	type ClientMetadata,
	isClientMetadataUrl,
	type ResolveOptions,
	resolveClientMetadata,
} from "./clientMetadataDocument.js";
import {
	documentRedirectUriMatches,
	type RedirectExpander,
} from "./redirectUri.js";
import { setting } from "./settings.js";
import {
	declaredClerkOrigins,
	readJsonBody,
	requireOk,
	UpstreamError,
	upstreamFetch,
} from "./upstreamFetch.js";

/** Environment names this module reads. Values are never logged. */
export const AUTHORIZE_ENV = {
	stateSecret: "AUTHORIZE_STATE_SECRET",
	clerkIssuer: "CLERK_DOMAIN",
	signInUrl: "AUTHORIZE_SIGN_IN_URL",
	callbackUrl: "AUTHORIZE_CALLBACK_URL",
	publicBaseUrl: "PUBLIC_BASE_URL",
	clerkSecretKey: "CLERK_SECRET_KEY",
	extraAuthorizedParties: "AUTHORIZE_AUTHORIZED_PARTIES",
} as const;

/** Scope granted when a client names none: MCP access plus the OIDC subject. */
export const DEFAULT_AUTHORIZE_SCOPE = "mcp:full openid";
const JWKS_CACHE_MS = 10 * 60 * 1000;
const MEMBERSHIP_PAGE_LIMIT = 100;

export type AuthorizeSettings = {
	stateSecret: string;
	issuer: string;
	signInUrl: string;
	callbackUrl: string;
	baseUrl: string;
	hasClerkSecretKey: boolean;
	authorizedParties: string[];
};

export type AuthorizeSettingsResult =
	| { ok: true; settings: AuthorizeSettings }
	| { ok: false; missing: string[] };

function originOf(url: string): string | null {
	try {
		return new URL(url).origin;
	} catch {
		return null;
	}
}

/**
 * Reads the authorize configuration from `env`. Anything absent (or a state
 * secret shorter than 32 characters, or a URL that does not parse) is reported
 * by NAME in `missing`; the caller refuses with 503.
 */
export function readAuthorizeSettings(
	env: NodeJS.ProcessEnv = process.env,
	overrides: AuthorizeTestOverrides = {},
): AuthorizeSettingsResult {
	const missing: string[] = [];
	const stateSecret = env[AUTHORIZE_ENV.stateSecret] ?? "";
	if (stateSecret.length < 32) missing.push(AUTHORIZE_ENV.stateSecret);
	const issuer = (env[AUTHORIZE_ENV.clerkIssuer] ?? "").replace(/\/+$/, "");
	if (!originOf(issuer)) missing.push(AUTHORIZE_ENV.clerkIssuer);
	const signInUrl = env[AUTHORIZE_ENV.signInUrl] ?? "";
	if (!originOf(signInUrl)) missing.push(AUTHORIZE_ENV.signInUrl);
	const callbackUrl = env[AUTHORIZE_ENV.callbackUrl] ?? "";
	if (!originOf(callbackUrl)) missing.push(AUTHORIZE_ENV.callbackUrl);
	const baseUrl = (env[AUTHORIZE_ENV.publicBaseUrl] ?? "").replace(/\/+$/, "");
	if (!originOf(baseUrl)) missing.push(AUTHORIZE_ENV.publicBaseUrl);
	const hasClerkSecretKey =
		(env[AUTHORIZE_ENV.clerkSecretKey] ?? "") !== "" ||
		(overrides.listMemberships !== undefined &&
			overrides.getUser !== undefined);
	if (!hasClerkSecretKey) missing.push(AUTHORIZE_ENV.clerkSecretKey);
	if (missing.length > 0) return { ok: false, missing };

	// A Clerk session token minted for ANOTHER application carries that
	// application's origin as `azp`; only our own origins are accepted.
	const parties = new Set<string>();
	for (const url of [signInUrl, callbackUrl, baseUrl]) {
		const origin = originOf(url);
		if (origin) parties.add(origin);
	}
	for (const extra of (env[AUTHORIZE_ENV.extraAuthorizedParties] ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean)) {
		parties.add(extra);
	}
	return {
		ok: true,
		settings: {
			stateSecret,
			issuer,
			signInUrl,
			callbackUrl,
			baseUrl,
			hasClerkSecretKey,
			authorizedParties: [...parties],
		},
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Test seam (same pattern as _setInternalClientForTest in auth.ts)
// ─────────────────────────────────────────────────────────────────────────────

export type AuthorizeTestOverrides = {
	jwks?: ClerkJwks;
	listMemberships?: (userId: string) => Promise<readonly ClerkOrgMembership[]>;
	getUser?: (userId: string) => Promise<ClerkUserLike>;
};

let testOverrides: AuthorizeTestOverrides = {};

/** Test-only: replaces the JWKS fetch and the Clerk Backend API calls. */
export function _setAuthorizeOverridesForTest(
	overrides: AuthorizeTestOverrides | null,
): void {
	testOverrides = overrides ?? {};
	cachedJwks = null;
}

export function currentAuthorizeOverrides(): AuthorizeTestOverrides {
	return testOverrides;
}

// ─────────────────────────────────────────────────────────────────────────────
// Collaborators
// ─────────────────────────────────────────────────────────────────────────────

let cachedJwks: { at: number; issuer: string; keys: ClerkJwks } | null = null;

export async function fetchClerkJwks(issuer: string): Promise<ClerkJwks> {
	if (testOverrides.jwks) return testOverrides.jwks;
	const now = Date.now();
	if (
		cachedJwks &&
		cachedJwks.issuer === issuer &&
		now - cachedJwks.at < JWKS_CACHE_MS
	) {
		return cachedJwks.keys;
	}
	const res = await upstreamFetch(
		"Clerk JWKS",
		`${issuer}/.well-known/jwks.json`,
		undefined,
		declaredClerkOrigins(issuer),
	);
	requireOk("Clerk JWKS", res);
	const keys = await readJsonBody<ClerkJwks>("Clerk JWKS", res);
	if (!keys || !Array.isArray((keys as { keys?: unknown }).keys)) {
		throw new UpstreamError("Clerk JWKS", "UPSTREAM_UNREADABLE");
	}
	cachedJwks = { at: now, issuer, keys };
	return keys;
}

/** What the person chose for the agent, as posted with Approve. */
export type AgentChoice =
	| { kind: "existing"; agentId: string }
	| { kind: "create"; name: string };

/** The form fields the consent screen posts (`agent_<orgId>`, `newAgent_<orgId>`). */
export type PostedAgentFields = Readonly<Record<string, string | undefined>>;

/** Refusal codes of the agent step that are answered to the person (never an infrastructure failure). */
const AGENT_REFUSAL_CODES = [
	"AGENT_CHOICE_REFUSED",
	"AGENT_NAME_TAKEN",
	"AGENT_NAME_INVALID",
	"AGENT_NAME_RESERVED",
	"AGENT_INACTIVE",
	"PERSONAL_AGENT_AMBIGUOUS",
	"AGENT_SCAN_CAP_EXCEEDED",
] as const;

/** The agent-refusal code a Convex error carries, or null for anything else. */
export function agentRefusalCodeOf(err: unknown): string | null {
	const text =
		err instanceof ConvexError && typeof err.data === "string"
			? err.data
			: err instanceof Error
				? err.message
				: "";
	return AGENT_REFUSAL_CODES.find((code) => text.includes(code)) ?? null;
}

/**
 * The choice posted for the organisation the code is bound to. Fields keyed to
 * any OTHER organisation are never read: a choice made while another
 * organisation was selected cannot carry over. `null` means no agent chosen
 * (approve as a person); `"conflict"` means both an existing agent and a new
 * name were posted, which is refused rather than guessed.
 */
export function agentChoiceFrom(
	posted: PostedAgentFields,
	orgId: string,
): AgentChoice | null | "conflict" {
	const agentId = (posted[`agent_${orgId}`] ?? "").trim();
	const name = (posted[`newAgent_${orgId}`] ?? "").trim();
	if (agentId !== "" && name !== "") return "conflict";
	if (agentId !== "") return { kind: "existing", agentId };
	if (name !== "") return { kind: "create", name };
	return null;
}

/**
 * The Convex-backed AuthorizationCodeStore: one atomic consume. With a chosen
 * agent, `put` passes it to `oauth:putPersonCode`: the choice is judged and bound
 * in the same transaction that inserts the code, so a refusal leaves no code and
 * no write. `onAgentRefusal` receives the refusal code when that is why `put`
 * failed; the error is rethrown so the package still issues no code.
 */
export function convexCodeStore(
	posted: PostedAgentFields = {},
	onAgentRefusal: (code: string) => void = () => {},
): AuthorizationCodeStore {
	return {
		async put(record) {
			const choice = agentChoiceFrom(posted, record.orgId);
			if (choice === "conflict") {
				onAgentRefusal("AGENT_CHOICE_REFUSED");
				throw new Error("AGENT_CHOICE_REFUSED: two agent choices were posted");
			}
			try {
				// "Connect as myself" is a decision the screen POSTS (the radio sends
				// `agent_<orgId>=""`). A post with no such field at all is not that
				// decision: a person who has an agent bound to them is never approved
				// as themselves by omission (a stale page, a forged post, a screen that
				// could not list). Judged live; an unreadable list does not refuse.
				if (choice === null && posted[`agent_${record.orgId}`] === undefined) {
					let bound = false;
					try {
						const view = (await internalClient().query(
							// biome-ignore lint/suspicious/noExplicitAny: Convex string API
							"oauth:listPersonalAgentChoices" as any,
							{
								clerkUserId: record.clerkUserId,
								orgId: record.orgId,
								orgSlug: record.orgSlug,
								orgRole: record.orgRole,
							},
						)) as { agents?: { mine: boolean }[] };
						bound = (view.agents ?? []).some((a) => a.mine);
					} catch (listErr: unknown) {
						// The screen itself degrades to "connect as yourself" when the list
						// cannot be read; only a list that WAS read and names a bound agent
						// refuses.
						console.error(
							"[oauth] agent list unavailable at Approve:",
							listErr instanceof Error ? listErr.message : listErr,
						);
					}
					if (bound) {
						throw new Error(
							"AGENT_CHOICE_REFUSED: this person has an agent bound to them; choose it or connect as yourself explicitly",
						);
					}
				}
				await internalClient().mutation(
					// biome-ignore lint/suspicious/noExplicitAny: Convex string API
					"oauth:putPersonCode" as any,
					choice === null ? { record } : { record, choice },
				);
			} catch (err: unknown) {
				const code = agentRefusalCodeOf(err);
				if (code !== null) onAgentRefusal(code);
				throw err;
			}
		},
		async consume(codeHash) {
			return (await internalClient().mutation(
				// biome-ignore lint/suspicious/noExplicitAny: Convex string API
				"oauth:consumePersonCode" as any,
				{ codeHash },
			)) as ConsumeCodeResult;
		},
	};
}

type RegisteredClientRow = {
	clientId: string;
	name?: string;
	redirectUris?: string[];
	revokedAt?: number;
} | null;

async function registeredClient(
	clientId: string,
): Promise<RegisteredClientRow> {
	return (await internalClient().query(
		// biome-ignore lint/suspicious/noExplicitAny: Convex string API
		"oauth:getClientByClientId" as any,
		{ clientId },
	)) as RegisteredClientRow;
}

/** What the routes tell the lookup about a Client ID Metadata Document client. */
export type DocumentContext = {
	/** The document already resolved earlier in THIS request: not fetched again. */
	known?: ClientMetadata;
	/** Who asked; the per-source fetch limit is keyed on it. */
	source?: string;
	/** Records the client_ids that were resolved from a document (for the consent screen). */
	record?: (clientId: string) => void;
};

async function lookupClient(
	clientId: string,
	expand: RedirectExpander,
	document: DocumentContext = {},
): Promise<AuthorizeClient | null> {
	const row = await registeredClient(clientId);
	if (row) {
		return {
			clientId: row.clientId,
			redirectUris: expand(row.redirectUris ?? [], "registered"),
			...(row.name !== undefined ? { clientName: row.name } : {}),
			revoked: row.revokedAt !== undefined,
		};
	}
	// Only an UNREGISTERED, URL-shaped client_id is a Client ID Metadata
	// Document. The document supplies a display name and redirect URIs (exact,
	// or loopback with any port; no wildcard expansion) and nothing else: no
	// scope profile, no allow
	// list, no namespace prefix. Rights come from the signed-in person.
	if (!isClientMetadataUrl(clientId)) return null;
	let client: ClientMetadata;
	if (document.known && document.known.clientId === clientId) {
		client = document.known;
	} else {
		try {
			if (await documentClientIsDenied(clientId)) return null;
		} catch {
			return null; // unreadable list: fail closed
		}
		const resolved = await resolveClientMetadata(clientId, {
			purpose: "authorize",
			...(document.source !== undefined ? { source: document.source } : {}),
		});
		if (!resolved.ok) {
			console.error(`[oauth] client metadata refused: ${resolved.reason}`);
			return null;
		}
		client = resolved.client;
	}
	document.record?.(clientId);
	return {
		clientId: client.clientId,
		redirectUris: expand(client.redirectUris, "document"),
		clientName: client.clientName,
		revoked: false,
	};
}

/**
 * True when the operator has listed this Client ID Metadata Document client.
 * Throws when the list cannot be read: callers fail closed.
 */
async function documentClientIsDenied(clientId: string): Promise<boolean> {
	const row = await internalClient().query(
		// biome-ignore lint/suspicious/noExplicitAny: Convex string API
		"oauth:getDocumentClientDenial" as any,
		{ clientId },
	);
	return row !== null && row !== undefined;
}

export type ClientMetadataVerdict =
	| { ok: true; client?: ClientMetadata }
	| { ok: false; reason: string; retryable: boolean };

/**
 * The refusal of a Client ID Metadata Document, with its specific reason, for
 * the routes that must say WHY (the package's lookup can only say
 * "unknown-client"). `registered` is true when the client_id has a stored row:
 * such a client is never fetched. A client_id that is not URL-shaped is not
 * this module's business and passes.
 */
export async function checkClientMetadataForAuthorize(
	clientId: string,
	redirectUri: string | undefined,
	options: ResolveOptions = {},
): Promise<ClientMetadataVerdict> {
	if (!isClientMetadataUrl(clientId)) return { ok: true };
	if (await registeredClient(clientId)) return { ok: true };
	return await checkClientMetadataDocument(clientId, redirectUri, options);
}

/** Resolves the document for an UNREGISTERED URL client_id and checks the redirect_uri against it. */
export async function checkClientMetadataDocument(
	clientId: string,
	redirectUri: string | undefined,
	options: ResolveOptions = {},
): Promise<ClientMetadataVerdict> {
	// The operator's deny-list is read BEFORE the document is fetched: a listed
	// client costs no network call and no document is trusted.
	try {
		if (await documentClientIsDenied(clientId))
			return { ok: false, reason: "client-denied", retryable: false };
	} catch (err) {
		console.error(
			"[oauth] document-client deny-list unreadable:",
			err instanceof Error ? err.message : err,
		);
		return { ok: false, reason: "denial-lookup-failed", retryable: true };
	}
	const resolved = await resolveClientMetadata(clientId, options);
	if (!resolved.ok) return resolved;
	const client: ClientMetadata = resolved.client;
	if (
		redirectUri !== undefined &&
		!client.redirectUris.some((u) => documentRedirectUriMatches(u, redirectUri))
	)
		return {
			ok: false,
			reason: "redirect-uri-not-registered",
			retryable: false,
		};
	return { ok: true, client };
}

/** A mapping row read by the organisation's permanent Clerk id: its own key and kind ride along. */
export type OrgMappingById = {
	clerkOrgId: string;
	/** The label the row is filed under, which namespaces and agents are keyed by. Not the Clerk slug. */
	clerkOrgSlug: string;
	orgKind?: "operator" | "client";
	allowedOrchestrators: string[];
	allowedAgentIds?: string[];
	fleetWide?: boolean;
	scopes: string[];
	isActive: boolean;
} | null;

/**
 * The mapping row of an organisation, by its VERIFIED permanent Clerk id
 * (`organization.id` from Clerk's membership list, `org_id` of a code). The id
 * is the only key: a Clerk slug is a label that can differ from the row's key
 * (the operator's own organisation) or be held by another organisation.
 */
export async function lookupOrgMappingByOrgId(
	clerkOrgId: string,
): Promise<OrgMappingById> {
	return (await internalClient().query(
		// biome-ignore lint/suspicious/noExplicitAny: Convex string API
		"clientOrgMapping:getByClerkOrgId" as any,
		{ clerkOrgId },
	)) as OrgMappingById;
}

async function listMembershipsFromClerk(
	userId: string,
): Promise<readonly ClerkOrgMembership[]> {
	if (testOverrides.listMemberships) {
		return await testOverrides.listMemberships(userId);
	}
	const clerk = createClerkClient({
		secretKey: setting("CLERK_SECRET_KEY"),
	});
	const page = await clerk.users.getOrganizationMembershipList({
		userId,
		limit: MEMBERSHIP_PAGE_LIMIT,
	});
	return page.data.map((m) => ({
		role: m.role,
		organization: {
			id: m.organization.id,
			slug: m.organization.slug ?? null,
			name: m.organization.name,
		},
	}));
}

/**
 * Memberships the picker may offer: only organisations that have an ACTIVE
 * `client_org_mapping` row, found by the verified Clerk org id (never a slug). An organisation with no mapping resolves to nothing
 * at the bearer boundary (RBAC_DENIED), so offering it would mint a token that
 * cannot be used. A lookup that throws propagates (the package turns it into a
 * 503 refusal, never a grant).
 */
async function listUsableMemberships(
	userId: string,
): Promise<readonly ClerkOrgMembership[]> {
	const all = await listMembershipsFromClerk(userId);
	const usable: { m: ClerkOrgMembership; operator: boolean }[] = [];
	for (const m of all) {
		const mapping = await lookupOrgMappingByOrgId(m.organization.id);
		if (mapping?.isActive) {
			usable.push({ m, operator: mapping.orgKind === "operator" });
		}
	}
	// The person's own operator organisation first; a client organisation is
	// listed only because the person is a member of it. Clerk's order otherwise.
	return [
		...usable.filter((u) => u.operator),
		...usable.filter((u) => !u.operator),
	].map((u) => u.m);
}

export async function getClerkUser(userId: string): Promise<ClerkUserLike> {
	if (testOverrides.getUser) return await testOverrides.getUser(userId);
	const clerk = createClerkClient({
		secretKey: setting("CLERK_SECRET_KEY"),
	});
	return (await clerk.users.getUser(userId)) as unknown as ClerkUserLike;
}

/** What the consent screen draws for one organisation (null: the list could not be read). */
export type AgentChoiceView = {
	agents: { agentId: string; name: string; mine: boolean }[];
	canCreate: boolean;
} | null;
export type AgentChoicesByOrg = Readonly<Record<string, AgentChoiceView>>;

export type AuthorizeRuntime = {
	cfg: AuthorizeConfig;
	deps: AuthorizeDeps;
	/** The agents each organisation of the picker offers this person (display only). */
	agentChoices(model: OrgPickerModel): Promise<AgentChoicesByOrg>;
	/** Set when the last code issue failed because the agent choice was refused. */
	agentRefusal(): string | null;
	/** True when this client_id was resolved from a Client ID Metadata Document in this request. */
	isDocumentClient(clientId: string): boolean;
};

/**
 * Builds the package configuration. Consent is left at its default (ON): the
 * org picker and the `consentToken` are what stands between a registered client
 * and a code issued in a signed-in person's name.
 */
export function buildAuthorizeRuntime(
	settings: AuthorizeSettings,
	expand: RedirectExpander,
	posted: PostedAgentFields = {},
	document: Pick<DocumentContext, "known" | "source"> = {},
): AuthorizeRuntime {
	const documentClients = new Set<string>();
	const cfg: AuthorizeConfig = {
		stateSecret: settings.stateSecret,
		signInUrl: settings.signInUrl,
		callbackUrl: settings.callbackUrl,
		// The protected-resource metadata publishes `resource: <base>/mcp`, the
		// URL a client configures and sends back (RFC 8707). Only that value.
		allowedResources: [`${settings.baseUrl}/mcp`],
		defaultScope: DEFAULT_AUTHORIZE_SCOPE,
		session: {
			issuer: settings.issuer,
			jwks: () => fetchClerkJwks(settings.issuer),
			authorizedParties: settings.authorizedParties,
		},
	};
	// The person the package verified, as it asks for their memberships: the only
	// place the picker's model learns who is looking at it (display only).
	let verifiedUserId: string | null = null;
	let agentRefusal: string | null = null;
	const deps: AuthorizeDeps = {
		lookupClient: (clientId) =>
			lookupClient(clientId, expand, {
				...document,
				record: (id) => documentClients.add(id),
			}),
		listMemberships: (userId) => {
			verifiedUserId = userId;
			return listUsableMemberships(userId);
		},
		codeStore: convexCodeStore(posted, (code) => {
			agentRefusal = code;
		}),
	};
	return {
		cfg,
		deps,
		agentChoices: async (model) => {
			const userId = verifiedUserId;
			const out: Record<string, AgentChoiceView> = {};
			for (const o of model.organizations) {
				out[o.id] = null;
				if (userId === null) continue;
				try {
					out[o.id] = (await internalClient().query(
						// biome-ignore lint/suspicious/noExplicitAny: Convex string API
						"oauth:listPersonalAgentChoices" as any,
						{
							clerkUserId: userId,
							orgId: o.id,
							orgSlug: o.slug,
							orgRole: o.role,
						},
					)) as AgentChoiceView;
				} catch (err: unknown) {
					// The screen degrades to "connect as yourself"; nothing is granted.
					console.error(
						`[oauth] agent choices unavailable for org ${o.id}:`,
						err instanceof Error ? err.message : err,
					);
				}
			}
			return out;
		},
		agentRefusal: () => agentRefusal,
		isDocumentClient: (clientId) => documentClients.has(clientId),
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP helpers
// ─────────────────────────────────────────────────────────────────────────────

/** The Clerk session token: an Authorization bearer first, else the `__session` cookie. */
export function sessionTokenFrom(c: Context): string | undefined {
	const header = c.req.header("authorization");
	if (header?.toLowerCase().startsWith("bearer ")) {
		const token = header.slice("bearer ".length).trim();
		if (token) return token;
	}
	return getCookie(c, "__session") || undefined;
}

/**
 * Reads `ru` (the redirect_uri) out of a signed state blob WITHOUT verifying
 * it. Used only to widen the client's registered list for a wildcard match;
 * resumeAuthorize verifies the HMAC before it believes any field, so a forged
 * blob is refused there.
 */
export function redirectUriInState(state: string | undefined): string | null {
	if (!state) return null;
	try {
		const payload = state.split(".")[0] ?? "";
		const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
		const parsed = JSON.parse(json) as { ru?: unknown };
		return typeof parsed.ru === "string" ? parsed.ru : null;
	} catch {
		return null;
	}
}

/** Where the flow would return the person to the client. */
export type ClientReturn = { redirectUri: string; state: string | null };

/**
 * Reads `ru` and `st` out of a signed state blob WITHOUT verifying it. Call it
 * ONLY after the package verified that state (it refuses "no-organization"
 * after the signature, the client and the redirect_uri all passed).
 */
export function clientReturnInState(
	state: string | undefined,
): ClientReturn | null {
	const redirectUri = redirectUriInState(state);
	if (!state || redirectUri === null) return null;
	try {
		const payload = state.split(".")[0] ?? "";
		const bytes = Uint8Array.from(
			atob(payload.replace(/-/g, "+").replace(/_/g, "/")),
			(ch) => ch.charCodeAt(0),
		);
		const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
			st?: unknown;
		};
		return {
			redirectUri,
			state: typeof parsed.st === "string" ? parsed.st : null,
		};
	} catch {
		return null;
	}
}

/**
 * Whether Clerk's handshake can run: it needs BOTH the instance secret key and
 * its publishable key. Names only, never values. The first missing name wins
 * (secret key first), so a /health reader and the callback log agree.
 * Configuration validation only: no identity decision is made here.
 */
export type HandshakeConfig =
	| { configured: true }
	| { configured: false; missing: string };

export function clerkHandshakeConfig(env: NodeJS.ProcessEnv): HandshakeConfig {
	for (const name of ["CLERK_SECRET_KEY", "CLERK_PUBLISHABLE_KEY"]) {
		if ((env[name] ?? "") === "") return { configured: false, missing: name };
	}
	return { configured: true };
}

/** The `/health` word for {@link clerkHandshakeConfig}. */
export function handshakeHealth(env: NodeJS.ProcessEnv): string {
	const cfg = clerkHandshakeConfig(env);
	return cfg.configured ? "configured" : `missing:${cfg.missing}`;
}

/**
 * Reads `cid` (the client_id) out of a signed state blob WITHOUT verifying
 * it. LOG HINT ONLY, never a decision: resumeAuthorize verifies the HMAC
 * before it believes any field. Restricted to a short identifier charset so a
 * forged state cannot inject into a log line.
 */
export function clientIdInState(state: string | undefined): string | null {
	if (!state) return null;
	try {
		const payload = state.split(".")[0] ?? "";
		const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
		const parsed = JSON.parse(json) as { cid?: unknown };
		return typeof parsed.cid === "string" &&
			/^[A-Za-z0-9._:-]{1,128}$/.test(parsed.cid)
			? parsed.cid
			: null;
	} catch {
		return null;
	}
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/**
 * The VantagePeers dashboard design tokens (vantage-peers-dashboard styles/presets/base.css at
 * 9ca86e8a): dark first, light under `prefers-color-scheme`. Copied as values because the page
 * loads no external asset (CSP below); a change to the dashboard preset is carried here by hand.
 * Geist is the dashboard font; with no external fonts allowed, the system stack stands in.
 */
const PICKER_STYLE = [
	":root{color-scheme:dark light;--background:oklch(0.08 0.005 265);--foreground:oklch(0.95 0.005 265);" +
		"--card:oklch(0.11 0.005 265);--card-hover:oklch(0.14 0.005 265);--primary:oklch(0.95 0.005 265);" +
		"--primary-foreground:oklch(0.08 0.005 265);--secondary:oklch(0.16 0.005 265);" +
		"--muted-foreground:oklch(0.55 0.005 265);--border:oklch(0.22 0.005 265);" +
		"--border-hover:oklch(0.30 0.005 265);--ring:oklch(0.55 0.005 265);--warning:oklch(0.75 0.18 85);" +
		"--radius:0.75rem}",
	"@media (prefers-color-scheme:light){:root{--background:oklch(0.98 0.003 265);" +
		"--foreground:oklch(0.10 0.005 265);--card:oklch(1 0 0);--card-hover:oklch(0.96 0.003 265);" +
		"--primary:oklch(0.10 0.005 265);--primary-foreground:oklch(0.98 0.003 265);" +
		"--secondary:oklch(0.94 0.003 265);--muted-foreground:oklch(0.45 0.005 265);" +
		"--border:oklch(0.88 0.003 265);--border-hover:oklch(0.78 0.003 265);--ring:oklch(0.45 0.005 265);" +
		"--warning:oklch(0.65 0.18 85)}}",
	"*{box-sizing:border-box}",
	"body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1.5rem;" +
		"background:var(--background);color:var(--foreground);" +
		"font:15px/1.55 ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif}",
	"main{width:100%;max-width:28rem;background:var(--card);border:1px solid var(--border);" +
		"border-radius:var(--radius);padding:2rem}",
	".brand{margin:0 0 1.25rem;font-size:.8rem;font-weight:600;letter-spacing:.06em;text-transform:uppercase;" +
		"color:var(--muted-foreground)}",
	"h1{margin:0 0 .5rem;font-size:1.25rem;font-weight:600;letter-spacing:-.01em}",
	"p{margin:0 0 1rem}.muted{color:var(--muted-foreground);font-size:.875rem}",
	"a{color:inherit;text-underline-offset:2px}",
	"code{font-family:ui-monospace,'SF Mono',monospace;font-size:.8125rem;background:var(--secondary);" +
		"padding:.1rem .35rem;border-radius:.375rem}",
	".alert{border:1px solid var(--warning);border-radius:.5rem;padding:.75rem;color:var(--warning);font-size:.875rem}",
	"fieldset{border:0;margin:0 0 1.5rem;padding:0}",
	"legend{font-size:.8rem;font-weight:600;color:var(--muted-foreground);margin-bottom:.5rem;padding:0}",
	".org{display:flex;align-items:center;gap:.75rem;padding:.75rem .875rem;margin-bottom:.5rem;" +
		"border:1px solid var(--border);border-radius:.5rem;cursor:pointer}",
	".org:hover{border-color:var(--border-hover);background:var(--card-hover)}",
	".org:has(input:checked){border-color:var(--primary)}",
	".org input{accent-color:var(--primary);margin:0}",
	".org-block{margin-bottom:.5rem}.org-block .org{margin-bottom:0}",
	".agents{display:none;margin:.5rem 0 .75rem 1rem}",
	".org-block:has(input[name=orgId]:checked) .agents{display:block}",
	".agent{display:flex;align-items:center;gap:.75rem;padding:.5rem .75rem;margin-top:.375rem;" +
		"border:1px solid var(--border);border-radius:.5rem;cursor:pointer}",
	".agent:has(input:checked){border-color:var(--primary)}",
	".agent input{accent-color:var(--primary);margin:0}",
	".agent-new{display:block;margin-top:.5rem}",
	".agent-new input{display:block;width:100%;margin-top:.25rem;font:inherit;padding:.5rem .75rem;" +
		"border-radius:.5rem;border:1px solid var(--border);background:transparent;color:var(--foreground)}",
	".name{flex:1;font-weight:500}",
	".role{font-size:.75rem;color:var(--muted-foreground);background:var(--secondary);" +
		"padding:.125rem .5rem;border-radius:999px}",
	".actions{display:flex;gap:.5rem}",
	"button{flex:1;font:inherit;font-weight:500;padding:.625rem 1rem;border-radius:.5rem;cursor:pointer;" +
		"border:1px solid var(--border);background:transparent;color:var(--foreground)}",
	"button.primary{background:var(--primary);color:var(--primary-foreground);border-color:var(--primary)}",
	"button:hover{opacity:.9}button:focus-visible,.org:focus-within{outline:2px solid var(--ring);outline-offset:2px}",
].join("");

/** CSP for the picker page: no scripts, no external assets, one hashed inline style. */
export async function pickerContentSecurityPolicy(): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(PICKER_STYLE),
	);
	const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
	return [
		"default-src 'none'",
		`style-src 'sha256-${hash}'`,
		"base-uri 'none'",
		"frame-ancestors 'none'",
	].join("; ");
}

/**
 * The agent step of one organisation: the agents the person may take (by ID,
 * the name is only the label shown), "connect as myself", and, for an admin, a
 * field to create one. Field names carry the organisation id, so a choice made
 * while another organisation was selected is never read. Shown only while its
 * organisation is the selected one (CSS `:has`, no script).
 */
function renderAgentChoices(
	orgId: string,
	view: AgentChoiceView | undefined,
): string {
	if (view === null || view === undefined) {
		return `<div class="agents"><p class="muted">The agent list is unavailable. You will connect as yourself.</p></div>`;
	}
	const field = escapeHtml(`agent_${orgId}`);
	const parts: string[] = [];
	if (view.agents.length > 0) {
		parts.push('<p class="muted">Agent to act as in this organisation</p>');
		// "Connect as myself" is always offered. It is the default only when no
		// agent is bound to the person; otherwise the first agent bound to them
		// (`mine`, computed from personalAgentOf === the verified person) is, so an
		// untouched Approve never drops them back to themselves. An unbound agent
		// offered to an admin is never a default.
		const defaultId = view.agents.find((a) => a.mine)?.agentId;
		parts.push(
			`<label class="agent"><input type="radio" name="${field}" value=""${defaultId === undefined ? " checked" : ""}><span class="name">Connect as myself</span></label>`,
		);
		for (const a of view.agents) {
			parts.push(
				`<label class="agent"><input type="radio" name="${field}" value="${escapeHtml(a.agentId)}"${a.agentId === defaultId ? " checked" : ""}><span class="name">${escapeHtml(a.name)}</span></label>`,
			);
		}
	}
	if (view.canCreate) {
		parts.push(
			`<label class="agent-new"><span class="muted">Or create an agent for yourself</span><input type="text" name="${escapeHtml(`newAgent_${orgId}`)}" maxlength="64" autocomplete="off" placeholder="Agent name"></label>`,
		);
	}
	if (view.agents.length === 0 && !view.canCreate) {
		parts.push(
			'<p class="muted">No agent is available to you in this organisation; ask your admin to make one available. You can still approve as yourself.</p>',
		);
	}
	return `<div class="agents">${parts.join("")}</div>`;
}

/**
 * Server-rendered org picker and consent page. It posts `state`, `orgId`,
 * `approved` and the hidden `consentToken` to POST /authorize/org. The
 * consentToken IS the CSRF protection of that POST; do not drop it.
 */
/** `scheme://host[:port]` of a redirect URI, for the consent screen; null when it does not parse. */
function redirectOrigin(uri: string | null | undefined): string | null {
	if (!uri) return null;
	try {
		const u = new URL(uri);
		return u.host ? `${u.protocol}//${u.host}` : u.protocol;
	} catch {
		return null;
	}
}

export function renderOrgPicker(
	model: OrgPickerModel,
	choices: AgentChoicesByOrg = {},
	context: { redirectUri?: string | null; unverifiedDocument?: boolean } = {},
): string {
	const clientName = model.client.clientName ?? model.client.clientId;
	const returnsTo = redirectOrigin(context.redirectUri);
	const notices = [
		context.unverifiedDocument
			? `<p class="notice"><strong>Unverified client.</strong> ${escapeHtml(model.client.clientId)} describes itself in a metadata document it publishes; VantagePeers has not vetted it, and the name above is its own claim.</p>`
			: "",
		returnsTo
			? `<p class="notice">After you decide, you are sent back to <strong>${escapeHtml(returnsTo)}</strong>.</p>`
			: "",
	].join("\n");
	const orgs = model.organizations
		.map((o) => {
			// Nothing is preselected: the person chooses the organisation a client may reach.
			return `<div class="org-block"><label class="org"><input type="radio" name="orgId" value="${escapeHtml(o.id)}" required><span class="name">${escapeHtml(o.name)}</span><span class="role">${escapeHtml(o.role.replace(/^org:/, ""))}</span></label>${renderAgentChoices(o.id, choices[o.id])}</div>`;
		})
		.join("\n");
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<meta name="color-scheme" content="dark light">
<title>Connect ${escapeHtml(clientName)} to VantagePeers</title>
<style>${PICKER_STYLE}</style>
</head>
<body>
<main>
<p class="brand">VantagePeers</p>
<h1>Connect ${escapeHtml(clientName)}</h1>
<p>${escapeHtml(clientName)} asks to act in VantagePeers on your behalf. Choose the organisation it may reach, then approve or deny.</p>
${notices}
<form method="post" action="/authorize/org">
<input type="hidden" name="state" value="${escapeHtml(model.state)}">
<input type="hidden" name="consentToken" value="${escapeHtml(model.consentToken ?? "")}">
<fieldset>
<legend>Organisation</legend>
${orgs}
</fieldset>
<p class="actions">
<button class="primary" type="submit" name="approved" value="true">Approve</button>
<button type="submit" name="approved" value="false" formnovalidate>Deny</button>
</p>
</form>
</main>
</body>
</html>
`;
}

/** The link that hands the client `error=access_denied` (RFC 6749 4.1.2.1, `iss` per RFC 9207). */
function accessDeniedLink(back: ClientReturn, issuer: string): string | null {
	try {
		const url = new URL(back.redirectUri);
		if (["javascript:", "data:", "vbscript:"].includes(url.protocol)) {
			return null;
		}
		url.searchParams.set("error", "access_denied");
		if (back.state !== null) url.searchParams.set("state", back.state);
		url.searchParams.set("iss", issuer);
		return url.toString();
	} catch {
		return null;
	}
}

/**
 * The configured dashboard link: https, or http on a loopback host. Anything
 * else (absent, unparsable, another scheme) counts as unset.
 */
function dashboardLink(raw: string | undefined): string | null {
	if (!raw) return null;
	try {
		const url = new URL(raw);
		const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
		return url.protocol === "https:" || (url.protocol === "http:" && loopback)
			? url.toString()
			: null;
	} catch {
		return null;
	}
}

/**
 * The page a browser gets when none of the signed-in person's memberships is a
 * provisioned, active organisation. Same
 * style, so the same CSP, as the consent page. It links to the configured
 * dashboard URL only; the sign-in page is Clerk's, not the dashboard.
 */
export function renderNoOrganisationPage(context: {
	dashboardUrl: string | undefined;
	issuer: string;
	clientReturn: ClientReturn | null;
}): string {
	const dashboard = dashboardLink(context.dashboardUrl);
	const denied = context.clientReturn
		? accessDeniedLink(context.clientReturn, context.issuer)
		: null;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<meta name="color-scheme" content="dark light">
<title>No organisation to connect with - VantagePeers</title>
<style>${PICKER_STYLE}</style>
</head>
<body>
<main>
<p class="brand">VantagePeers</p>
<h1>No organisation to connect with</h1>
<p>VantagePeers Cloud found no organisation this account can connect with.</p>
<p>Either ask your administrator for an invitation, or request your organisation from the VantagePeers dashboard.</p>
${dashboard ? `<p><a href="${escapeHtml(dashboard)}">Open the dashboard to request your organisation</a></p>` : ""}
${denied ? `<p class="muted"><a href="${escapeHtml(denied)}">Return to the application without connecting</a></p>` : ""}
</main>
</body>
</html>
`;
}
