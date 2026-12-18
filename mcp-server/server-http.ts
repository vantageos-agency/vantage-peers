#!/usr/bin/env node
/**
 * VantagePeers MCP Server — HTTP Transport (Railway deploy)
 *
 * Wraps the same 82 tool definitions as the stdio server (server.ts) but
 * serves them over Streamable HTTP for Claude web clients.
 *
 * Architecture:
 *   - One Railway instance, many tenants / OAuth clients
 *   - Each /mcp request authenticated via bearer token → either:
 *       · master bearer (admin shortcut, scopeProfile=master)
 *       · OAuth access_token (scoped, persisted in oauth_access_tokens)
 *       · Clerk JWT (verified against JWKS, resolved via client_org_mapping)
 *   - Per-request ConvexHttpClient pointed at the resolved deployment, with
 *     the CALLER'S identity attached (see selectConvexClientForRequest in
 *     src/authenticatedConvexClient.ts) — the caller's own Clerk JWT on the
 *     Clerk-team path, the MCP server's service-account identity otherwise.
 *     Never a plain, identity-less client (P0 fix 2026-08-07: Convex's
 *     withOrgScope fail-closed on null identity, RBAC_DENIED for everyone).
 *   - Stateless mode: fresh McpServer + transport per request (no session state)
 *
 * OAuth state (clients, codes, access/refresh tokens, scope profiles) is
 * persisted in Convex (see convex/oauth.ts) — no more in-memory Maps.
 *
 * ENV VARS (see README.md "HTTP deploy" section):
 *   CONVEX_URL_INTERNAL   — internal VantagePeers Convex URL
 *   BEARER_SECRET_MASTER  — master admin token
 *   PUBLIC_BASE_URL       — public URL of this server (for OAuth discovery)
 *   PORT                  — HTTP port (default 3000)
 *   AUTHORIZE_STATE_SECRET, CLERK_DOMAIN, AUTHORIZE_SIGN_IN_URL,
 *   AUTHORIZE_CALLBACK_URL, CLERK_SECRET_KEY — person authorization
 *                           (/authorize); any missing => 503, never auto-approve
 *   CLERK_DOMAIN          — Clerk frontend API URL of THIS deployment; REQUIRED, no
 *                           default. Unset/blank => the Clerk-JWT layer answers 401
 *                           (CLERK_DOMAIN_NOT_CONFIGURED) and fetches no JWKS
 *   NODE_ENV              — set to "production" on Railway
 */

import { readFileSync } from "node:fs";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import {
	type AuthorizeOutcome,
	buildDiscoveryDocument,
	buildUserInfo,
	exchangeAuthorizationCode,
	oauthErrorFor,
	resumeAuthorize,
	startAuthorize,
	timingSafeEqual,
} from "@vantageos/cloud-identity";
import {
	resolveClerkSessionForFormPost,
	resolveClerkSessionFromRequest,
} from "@vantageos/cloud-identity/clerk-handshake";
import { ConvexHttpClient } from "convex/browser";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import {
	bearerAuthMiddleware,
	internalClient,
	isMasterScope,
	masterOnlyMiddleware,
	type OAuthContext,
	resolveActorCredentialMode,
	sha256Hex,
	unattributedClaimCounts,
	unattributedClaimSummary,
} from "./src/auth.js";
import { selectConvexClientForRequest } from "./src/authenticatedConvexClient.js";
import {
	type AuthorizeRuntime,
	buildAuthorizeRuntime,
	checkClientMetadataDocument,
	checkClientMetadataForAuthorize,
	clerkHandshakeConfig,
	clientIdInState,
	convexCodeStore,
	currentAuthorizeOverrides,
	getClerkUser,
	handshakeHealth,
	lookupOrgMappingByOrgId,
	pickerContentSecurityPolicy,
	readAuthorizeSettings,
	redirectUriInState,
	renderOrgPicker,
	sessionTokenFrom,
} from "./src/authorize.js";
import { bootCheckOrExit } from "./src/backendContract.js";
import {
	BRAND_ICON_ROUTES,
	mcpImplementation,
	mcpServerOptions,
} from "./src/brand.js";
import { buildCommit } from "./src/buildIdentity.js";
import { isClientMetadataUrl } from "./src/clientMetadataDocument.js";
import { createDoorClient, verifiedCallerOf } from "./src/doorCall.js";
import { registerEventsWire } from "./src/events/adapter.js";
import {
	isBrowserLandingRequest,
	landingPageResponse,
} from "./src/landingPage.js";
import { corsOriginFor, originGate } from "./src/originGate.js";
import { SERVER_CARD_PATHS, serverCardResponse } from "./src/serverCard.js";
import {
	readServedDiscovery,
	type ServedDiscovery,
} from "./src/serverDiscovery.js";
import { parsePositiveInt, setting, validateSettings } from "./src/settings.js";
import { registerTools } from "./src/tools.js";
import { registerUiResources } from "./src/ui-resources/register.js";

let pkg: { version: string };
try {
	// Source mode: server-http.ts → ./package.json = mcp-server/package.json
	pkg = JSON.parse(
		readFileSync(new URL("./package.json", import.meta.url), "utf-8"),
	) as { version: string };
} catch {
	// Dist mode: dist/server-http.js → ../package.json = mcp-server/package.json
	pkg = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
	) as { version: string };
}

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

// Root cause of a Self-host BLOCKER: previously hardcoded a fallback to the
// VantagePeers Cloud production URL, which meant Self-host deploys forgetting
// PUBLIC_BASE_URL silently advertised Sigma's URL in OAuth metadata and broke
// every Self-host customer's DCR chain with `invalid_client`. Fix: env-only
// fallback, no implicit cross-tenant default. `resolveIssuer` throws clear
// error if both Host header AND env are absent.
const PUBLIC_BASE_URL_FALLBACK: string | null =
	setting("PUBLIC_BASE_URL") ?? null;

const ACCESS_TOKEN_TTL_SECONDS = 3600; // 1 hour
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600; // 30 days

// Default profile for anonymous DCR (Claude.ai connector without pre-provisioning).
// Deny-by-default; Pi must manually elevate a client post-registration via the
// admin endpoints if they intend to grant real scopes.
const DEFAULT_PUBLIC_DCR_PROFILE = "client-generic";

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Compute the issuer/base URL dynamically from the incoming request's Host
 * header + protocol. Falls back to PUBLIC_BASE_URL env var when Host is absent
 * (e.g., in curl smoke tests without a Host header).
 *
 * RFC 8414 §2: the issuer MUST be the URL the client uses to reach the server,
 * so deriving it from the request is more correct than a hard-coded constant,
 * especially when deployed behind a Railway/Cloudflare proxy that rewrites Host.
 */
function resolveIssuer(req: Request): string {
	const host = req.headers.get("host");
	if (host) {
		// Use x-forwarded-proto when behind a reverse proxy; fall back to https.
		const proto =
			req.headers.get("x-forwarded-proto") ??
			(host.startsWith("localhost") || host.startsWith("127.")
				? "http"
				: "https");
		return `${proto}://${host}`;
	}
	if (PUBLIC_BASE_URL_FALLBACK) {
		return PUBLIC_BASE_URL_FALLBACK;
	}
	throw new Error(
		"Server misconfigured: cannot determine public base URL (no Host header and PUBLIC_BASE_URL env var unset). Self-host deploys MUST set PUBLIC_BASE_URL.",
	);
}

function randomOpaqueToken(): string {
	// 256-bit entropy via getRandomValues (32 bytes → 64 hex chars).
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	return Array.from(bytes)
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

type ScopeProfile = {
	profileId: string;
	description: string;
	fromAllowList: string[];
	namespaceReadPrefixes: string[];
	namespaceWritePrefixes: string[];
	clerkOrgSlug?: string;
};

/**
 * D6 helper — extract client_secret from either the Authorization: Basic header
 * (RFC 6749 §2.3.1 client_secret_basic) or the form body (client_secret_post).
 * Returns { clientId, clientSecret } when present, else nulls.
 *
 * Basic header format: "Basic base64(client_id:client_secret)".
 * Per RFC 6749 §2.3.1 the values are form-urlencoded before being colon-joined.
 */
export function parseBasicAuthSecret(
	authHeader: string | undefined,
	body: Record<string, string>,
): { clientId: string | null; clientSecret: string | null } {
	if (authHeader?.toLowerCase().startsWith("basic ")) {
		try {
			const decoded = atob(authHeader.slice(6).trim());
			const idx = decoded.indexOf(":");
			if (idx > 0) {
				const id = decodeURIComponent(decoded.slice(0, idx));
				const secret = decodeURIComponent(decoded.slice(idx + 1));
				return { clientId: id, clientSecret: secret };
			}
		} catch {
			// fall through to body
		}
	}
	const id = typeof body.client_id === "string" ? body.client_id : null;
	const secret =
		typeof body.client_secret === "string" ? body.client_secret : null;
	return { clientId: id, clientSecret: secret };
}

async function loadScopeProfile(
	profileId: string,
): Promise<ScopeProfile | null> {
	return (await internalClient().query(
		// biome-ignore lint/suspicious/noExplicitAny: Convex string API
		"oauth:getScopeProfile" as any,
		{ profileId },
	)) as ScopeProfile | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// D7 wildcard redirect_uri matcher
//
// RFC 6749 §3.1.2.3/§3.1.2.4 mandates that the authorization server validate
// the inbound `redirect_uri` against the URIs registered for the client and
// reject anything that does not match. The default match is byte-exact.
//
// Some MCP clients (notably ChatGPT's custom connector flow as of
// 2026-06-04) issue per-session callbacks under a stable path prefix with a
// dynamic trailing segment, e.g. `https://chatgpt.com/connector/oauth/<id>`
// where `<id>` rotates per connector instance. A pure exact-match policy
// blocks every such flow after the first registration.
//
// To allow these flows without re-opening the open-redirect attack surface
// that the exact-match rule was designed to close, a registered URI may
// embed exactly one `*` token. When present, the URI is treated as a glob:
//   - every other character is matched literally (regex-escaped),
//   - the `*` is expanded to `[a-zA-Z0-9_-]+` — at least one char, no slash,
//     no dot, no path separator, no host-bracketing punctuation,
//   - the result is anchored with `^` and `$`.
//
// Lookalike attacks are still rejected because:
//   - the host portion is literal, so `chatgpt.com.evil.io` does not match
//     `https://chatgpt.com/connector/oauth/*`,
//   - the path prefix is literal, so `/connector/oauth/../admin` does not
//     match (`.` and `/` are not in the dynamic char class),
//   - the dynamic segment requires at least one allowed character, so a
//     trailing-slash variant (`.../oauth/`) does not match either.
//
// URIs without a `*` keep the original exact-match semantics — this helper
// is a strict superset of the prior behavior.
//
// Loopback redirects (RFC 8252 section 7.3): a native client (VS Code, CLIs)
// listens on a port it picks per run, so the authorization server MUST allow
// any port for a registered `http` loopback URI. The match is still strict on
// everything else: scheme `http`, the SAME loopback literal (`127.0.0.1`,
// `localhost` or `[::1]`, RFC 8252 section 8.3), no userinfo, a valid port,
// and byte-equal path and query. A loopback URI is never matched against a
// non-loopback registration, nor the other way round.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function loopbackRedirectMatches(
	registeredUri: string,
	presentedUri: string,
): boolean {
	let registered: URL;
	let presented: URL;
	try {
		registered = new URL(registeredUri);
		presented = new URL(presentedUri);
	} catch {
		return false;
	}
	return (
		registered.protocol === "http:" &&
		presented.protocol === "http:" &&
		LOOPBACK_HOSTS.has(registered.hostname) &&
		registered.hostname === presented.hostname &&
		presented.username === "" &&
		presented.password === "" &&
		presented.hash === "" &&
		registered.pathname === presented.pathname &&
		registered.search === presented.search
	);
}

export function redirectUriMatches(
	registeredUri: string,
	presentedUri: string,
): boolean {
	if (!registeredUri.includes("*")) {
		return (
			registeredUri === presentedUri ||
			loopbackRedirectMatches(registeredUri, presentedUri)
		);
	}
	// Escape regex metacharacters EXCEPT `*`, then expand `*`.
	const escaped = registeredUri.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
	const pattern = `^${escaped.replace(/\*/g, "[a-zA-Z0-9_-]+")}$`;
	try {
		return new RegExp(pattern).test(presentedUri);
	} catch {
		return false;
	}
}

function redirectUriMatchesAny(
	registeredUris: string[],
	presentedUri: string,
): boolean {
	return registeredUris.some((u) => redirectUriMatches(u, presentedUri));
}

// ─────────────────────────────────────────────────────────────────────────────
// App
// ─────────────────────────────────────────────────────────────────────────────

export const app = new Hono();

// S-22 — Origin validation on the MCP transport route(s) only, registered
// BEFORE cors so a refused Origin (including a preflight) never reaches it.
// A request with no Origin (native clients) passes; OAuth and discovery
// routes are not gated.
app.use("*", originGate());

// CORS — Claude web sends requests from claude.ai origin. The MCP route
// echoes only an allowed origin; every other route keeps `*` (the OAuth
// endpoints and discovery documents are called cross-origin by design).
app.use(
	"*",
	cors({
		origin: (origin, c) => corsOriginFor(origin, c.req.path),
		allowMethods: ["GET", "POST", "DELETE", "OPTIONS"],
		allowHeaders: [
			"Content-Type",
			"Authorization",
			"mcp-session-id",
			"Last-Event-ID",
			"mcp-protocol-version",
		],
		exposeHeaders: ["mcp-session-id", "mcp-protocol-version"],
	}),
);

// ─────────────────────────────────────────────────────────────────────────────
// OAuth 2.0 discovery (unauthenticated)
// ─────────────────────────────────────────────────────────────────────────────

// RFC 9728 — OAuth 2.0 Protected Resource Metadata
//
// `resource` is the URL the client actually configures and calls — `<base>/mcp`
// — not the bare origin. MCP authorization (2025-06-18+) has the client compare
// the `resource` it discovers against the server URL it was given, and send it
// back as the RFC 8707 `resource` parameter. The document is served at BOTH the
// bare well-known URL and the RFC 9728 §3.1 path-inserted URL for `/mcp`
// (`/.well-known/oauth-protected-resource/mcp`), which is the one the 401 from
// /mcp points at (see bearerAuthMiddleware in src/auth.ts).
export const MCP_RESOURCE_PATH = "/mcp";

// `offline_access` is advertised because ChatGPT may lose access to a connector
// whose server does not (OpenAI help article 12584461). It is a request for a
// refresh token and grants no authority: /token strips it from the minted
// token's scopes, and whether a refresh token is issued never depends on it.
export const OFFLINE_ACCESS_SCOPE = "offline_access";
// SEP-2207: offline_access is advertised by the authorization server (RFC 8414)
// and the OIDC document only; the protected resource (RFC 9728) advertises the
// scopes the resource itself accepts.
const OAUTH_AS_SCOPES_SUPPORTED = ["mcp:full", OFFLINE_ACCESS_SCOPE];
const RESOURCE_SCOPES_SUPPORTED = ["mcp:full"];

function protectedResourceMetadata(req: Request) {
	const issuer = resolveIssuer(req);
	return {
		resource: `${issuer}${MCP_RESOURCE_PATH}`,
		authorization_servers: [issuer],
		scopes_supported: RESOURCE_SCOPES_SUPPORTED,
		bearer_methods_supported: ["header"],
	};
}

app.get("/.well-known/oauth-protected-resource", (c) =>
	c.json(protectedResourceMetadata(c.req.raw)),
);
app.get(`/.well-known/oauth-protected-resource${MCP_RESOURCE_PATH}`, (c) =>
	c.json(protectedResourceMetadata(c.req.raw)),
);

// OpenAI apps domain verification. OpenAI's app review fetches this path on the
// server origin and compares the body with the token it issued. The token is a
// per-deployment value read from OPENAI_APPS_CHALLENGE at request time (never
// hardcoded, never logged). Public, like the metadata above: no bearer
// middleware is mounted on /.well-known/*, it is only attached per route
// (`/mcp`). Unset, empty or whitespace-only is a plain 404 whose body is the
// framework's own, so it does not reveal that the variable exists.
app.get("/.well-known/openai-apps-challenge", (c) => {
	const token = (process.env.OPENAI_APPS_CHALLENGE ?? "").trim();
	if (token === "") return c.notFound();
	return new Response(token, {
		status: 200,
		headers: {
			"content-type": "text/plain; charset=utf-8",
			"cache-control": "no-store",
		},
	});
});

// RFC 8414 — OAuth 2.0 Authorization Server Metadata
app.get("/.well-known/oauth-authorization-server", (c) => {
	const issuer = resolveIssuer(c.req.raw);
	return c.json({
		issuer,
		authorization_endpoint: `${issuer}/authorize`,
		token_endpoint: `${issuer}/token`,
		registration_endpoint: `${issuer}/register`,
		response_types_supported: ["code"],
		grant_types_supported: ["authorization_code", "refresh_token"],
		code_challenge_methods_supported: ["S256"],
		// "none" = public client: DCR accepts token_endpoint_auth_method "none"
		// and /token then relies on PKCE alone (D6 branch below).
		token_endpoint_auth_methods_supported: [
			"none",
			"client_secret_basic",
			"client_secret_post",
		],
		scopes_supported: OAUTH_AS_SCOPES_SUPPORTED,
		// RFC 9207 — /authorize appends `iss` to every authorization response.
		authorization_response_iss_parameter_supported: true,
		// Client ID Metadata Documents (draft-ietf-oauth-client-id-metadata-document
		// §5): /authorize and /token resolve an unregistered, URL-shaped client_id
		// by fetching and validating its document (src/clientMetadataDocument.ts:
		// SSRF-safe, https only, no redirects, capped, time-boxed, cached). The
		// flag is true only while BOTH endpoints do so; the test
		// test/cimd-authorize-token.test.ts pins both.
		client_id_metadata_document_supported: true,
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// S2: In-memory rate limiter for POST /register — two tiers (DoS mitigation)
//
// A single per-IP bucket (formerly 5/min) throttles every client behind a shared
// egress IP as one — all Claude.ai or ChatGPT connector registrations leaving
// the same provider NAT competed for five slots a minute. Two tiers instead:
//   - per (IP, client fingerprint): REGISTER_RATE_LIMIT_PER_CLIENT / minute.
//     Fingerprint = sha256(client_name + sorted redirect_uris). Stops a single
//     client stuck in a registration loop.
//   - per IP: REGISTER_RATE_LIMIT_PER_IP / minute. The abuse ceiling — bounds
//     how many deny-by-default client rows one source can create.
// Both buckets are consumed on every attempt (valid or not) once the IP tier
// admits it. Buckets are swept when the map grows past REGISTER_BUCKET_SWEEP_AT.
// ─────────────────────────────────────────────────────────────────────────────

type RateBucket = { count: number; windowStart: number };
const registerRateBuckets = new Map<string, RateBucket>();
export const REGISTER_RATE_LIMIT_PER_CLIENT = 10;
export const REGISTER_RATE_LIMIT_PER_IP = 60;
const REGISTER_RATE_WINDOW_MS = 60_000;
const REGISTER_BUCKET_SWEEP_AT = 10_000;

function consumeRateBucket(key: string, limit: number, now: number): boolean {
	const bucket = registerRateBuckets.get(key);
	if (!bucket || now - bucket.windowStart >= REGISTER_RATE_WINDOW_MS) {
		registerRateBuckets.set(key, { count: 1, windowStart: now });
		return true;
	}
	if (bucket.count < limit) {
		bucket.count++;
		return true;
	}
	return false;
}

function sweepRateBuckets(now: number): void {
	if (registerRateBuckets.size < REGISTER_BUCKET_SWEEP_AT) return;
	for (const [key, bucket] of registerRateBuckets) {
		if (now - bucket.windowStart >= REGISTER_RATE_WINDOW_MS) {
			registerRateBuckets.delete(key);
		}
	}
}

async function registrationFingerprint(
	body: Record<string, unknown>,
): Promise<string> {
	const name = typeof body.client_name === "string" ? body.client_name : "";
	const uris = Array.isArray(body.redirect_uris)
		? (body.redirect_uris as unknown[]).map((u) => String(u)).sort()
		: [];
	return sha256Hex(JSON.stringify([name, uris]));
}

/** Returns null when admitted, or the tier that refused. */
async function checkRegisterRateLimit(
	ip: string,
	body: Record<string, unknown>,
): Promise<"ip" | "client" | null> {
	const now = Date.now();
	sweepRateBuckets(now);
	if (!consumeRateBucket(`ip:${ip}`, REGISTER_RATE_LIMIT_PER_IP, now)) {
		return "ip";
	}
	const fp = await registrationFingerprint(body);
	if (
		!consumeRateBucket(
			`client:${ip}:${fp}`,
			REGISTER_RATE_LIMIT_PER_CLIENT,
			now,
		)
	) {
		return "client";
	}
	return null;
}

/**
 * The client address a rate limiter may key on: the one the TRUSTED edge
 * observed, never a value the client wrote.
 *
 * 1. `x-real-ip` — the Railway edge sets it "for identifying client's remote
 *    IP" (docs.railway.com/networking/public-networking/specs-and-limits).
 * 2. else the RIGHTMOST `x-forwarded-for` entry — a proxy appends the address
 *    it observed; every entry to its left is client-supplied. The first entry
 *    is attacker-controlled and must never be the key (rotating it bypassed
 *    the per-IP ceiling).
 * 3. else `"unknown"` — one shared bucket, as before.
 *
 * What is trusted, stated (round 2 of the CIMD audit; no new header is trusted):
 * `x-real-ip` is the only header Railway documents for the client address
 * (https://docs.railway.com/networking/public-networking/specs-and-limits,
 * "Request Headers": "X-Real-IP for identifying client's remote IP"). That page
 * does not document `x-forwarded-for`; the rightmost-entry fallback predates the
 * CIMD work (the /register limiter) and is kept as it was. The CIMD limits key
 * the result through `sourceKeyOf` (IPv6 on its /64, IPv4 in full).
 */
export function clientIpForRateLimit(
	header: (name: string) => string | undefined,
): string {
	const realIp = header("x-real-ip")?.trim();
	if (realIp) return realIp;
	const entries = (header("x-forwarded-for") ?? "")
		.split(",")
		.map((e) => e.trim())
		.filter(Boolean);
	return entries.at(-1) ?? "unknown";
}

// ─────────────────────────────────────────────────────────────────────────────
// S-24: per-caller rate guard on MCP invocations. One limiter: the bucket
// helpers above (consumeRateBucket / sweepRateBuckets), keys prefixed `tool:`.
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_TOOL_RATE_LIMIT_PER_MIN = 600;

/** Ceiling per caller per 60 s: MCP_TOOL_RATE_LIMIT_PER_MIN, else 600. */
export function toolRateLimitPerMinute(): number {
	return (
		parsePositiveInt(setting("MCP_TOOL_RATE_LIMIT_PER_MIN")) ??
		DEFAULT_TOOL_RATE_LIMIT_PER_MIN
	);
}

/**
 * The bucket key of a caller: built ONLY from what bearer auth verified
 * (organisation, acting agent, client and subject ids), never from a request
 * header the caller wrote. The master bearer with no per-agent credential is
 * one shared identity for every station, so it is also keyed on the
 * edge-observed address (clientIpForRateLimit); with no verified caller at
 * all the address is the only key.
 */
export function toolRateKey(ctx: OAuthContext | undefined, ip: string): string {
	if (!ctx) return `tool:ip:${ip}`;
	const org = ctx.clerkOrgSlug ?? ctx.orgClerkId ?? ctx.actor?.orgSlug ?? "";
	const agent =
		ctx.actor?.agentId ?? ctx.actor?.agentName ?? ctx.seatAgent?.agentId ?? "";
	const base = `tool:${org}|${agent}|${ctx.clientId}|${ctx.userId}`;
	return ctx.viaMasterBearer && !ctx.actor ? `${base}|ip:${ip}` : base;
}

/** null when admitted, else the seconds until the caller's window reopens. */
export function consumeToolRate(
	key: string,
	now: number = Date.now(),
): number | null {
	sweepRateBuckets(now);
	if (consumeRateBucket(key, toolRateLimitPerMinute(), now)) return null;
	const windowStart = registerRateBuckets.get(key)?.windowStart ?? now;
	return Math.max(
		1,
		Math.ceil((windowStart + REGISTER_RATE_WINDOW_MS - now) / 1000),
	);
}

/** Test-only: clear every DCR rate-limit bucket. */
export function _resetRegisterRateLimitForTest(): void {
	registerRateBuckets.clear();
}

// ─────────────────────────────────────────────────────────────────────────────
// RFC 7591 — Dynamic Client Registration
// Anonymous registrations get DEFAULT_PUBLIC_DCR_PROFILE ("client-generic").
// Pi must elevate the client via admin endpoint before real scopes are granted.
// ─────────────────────────────────────────────────────────────────────────────

app.post("/register", async (c) => {
	const clientIp = clientIpForRateLimit((n) => c.req.header(n));
	let body: Record<string, unknown> = {};
	try {
		const parsed: unknown = await c.req.json();
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			body = parsed as Record<string, unknown>;
		}
	} catch {
		// allow empty body — Claude sometimes posts nothing
	}
	// S2: two-tier rate limit — per (IP, client fingerprint) and per IP.
	const refusedTier = await checkRegisterRateLimit(clientIp, body);
	if (refusedTier !== null) {
		c.header("Retry-After", "60");
		return c.json(
			{
				error: "too_many_requests",
				error_description:
					refusedTier === "ip"
						? `Rate limit exceeded. Max ${REGISTER_RATE_LIMIT_PER_IP} registrations per minute per IP.`
						: `Rate limit exceeded. Max ${REGISTER_RATE_LIMIT_PER_CLIENT} registrations per minute for the same client from one IP.`,
			},
			429,
		);
	}
	// RFC 7591 §2: redirect_uris is REQUIRED for authorization_code grant.
	// RFC 7591 §3.2.2: invalid_redirect_uri is the canonical error code for
	// bad, missing, or empty redirect_uris. Reject here so zombie clients
	// (e.g. prod 87abdf5c-616b-4767-8a96-5ca04db88d9f) can never be created.
	if (
		!Array.isArray(body.redirect_uris) ||
		(body.redirect_uris as unknown[]).length === 0
	) {
		return c.json(
			{
				error: "invalid_redirect_uri",
				error_description:
					"redirect_uris is required and must be a non-empty array of valid HTTPS URIs",
			},
			400,
		);
	}
	// Validate each URI: must be parseable and https: scheme (or http://localhost
	// for dev). Reject file://, javascript:, data:, fragments, etc.
	for (const uri of body.redirect_uris as unknown[]) {
		if (typeof uri !== "string") {
			return c.json(
				{
					error: "invalid_redirect_uri",
					error_description:
						"redirect_uris is required and must be a non-empty array of valid HTTPS URIs",
				},
				400,
			);
		}
		let parsed: URL;
		try {
			parsed = new URL(uri);
		} catch {
			return c.json(
				{
					error: "invalid_redirect_uri",
					error_description:
						"redirect_uris is required and must be a non-empty array of valid HTTPS URIs",
				},
				400,
			);
		}
		const isHttpsScheme = parsed.protocol === "https:";
		const isLocalhostHttp =
			parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname);
		if (!isHttpsScheme && !isLocalhostHttp) {
			return c.json(
				{
					error: "invalid_redirect_uri",
					error_description:
						"redirect_uris is required and must be a non-empty array of valid HTTPS URIs",
				},
				400,
			);
		}
		// Reject URIs with fragments (RFC 6749 §3.1.2)
		if (parsed.hash) {
			return c.json(
				{
					error: "invalid_redirect_uri",
					error_description:
						"redirect_uris is required and must be a non-empty array of valid HTTPS URIs",
				},
				400,
			);
		}
	}
	const redirectUris = body.redirect_uris as string[];
	const clientId = crypto.randomUUID();
	const clientSecret = randomOpaqueToken();
	const clientSecretHash = await sha256Hex(clientSecret);
	const clientName =
		typeof body.client_name === "string" ? body.client_name : "anonymous-dcr";

	// SECURITY: public DCR is ALWAYS bound to the deny-by-default profile. Do
	// NOT read body.scope_profile here — an attacker could register with
	// {"scope_profile": "master"} and chain through /authorize + /token to
	// obtain master-level access. Non-default profiles are provisioned only
	// via POST /admin/oauth/clients (master-token gated).
	const scopeProfile = DEFAULT_PUBLIC_DCR_PROFILE;

	// RFC 7591 §2: honour token_endpoint_auth_method if provided, else default
	// to client_secret_basic (confidential). Only "none" / "client_secret_basic"
	// / "client_secret_post" are accepted; anything else falls back to default.
	const requestedAuthMethod =
		typeof body.token_endpoint_auth_method === "string"
			? body.token_endpoint_auth_method
			: undefined;
	const tokenEndpointAuthMethod =
		requestedAuthMethod === "none" ||
		requestedAuthMethod === "client_secret_basic" ||
		requestedAuthMethod === "client_secret_post"
			? requestedAuthMethod
			: "client_secret_basic";

	try {
		await internalClient().mutation(
			// biome-ignore lint/suspicious/noExplicitAny: Convex string API
			"oauth:registerPublicClient" as any,
			{
				clientId,
				clientSecretHash,
				name: clientName,
				redirectUris,
				scopeProfile,
				tokenEndpointAuthMethod,
			},
		);
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		console.error("[oauth] /register failed:", message);
		return c.json(
			{ error: "server_error", error_description: "failed to persist client" },
			500,
		);
	}

	return c.json(
		{
			client_id: clientId,
			client_secret: clientSecret,
			client_id_issued_at: Math.floor(Date.now() / 1000),
			client_secret_expires_at: 0, // never expires
			redirect_uris: redirectUris,
			client_name: clientName,
			token_endpoint_auth_method: tokenEndpointAuthMethod,
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			// SC: standardized on mcp:full — consistent with well-known metadata
			scope: "mcp:full",
		},
		201,
	);
});

// ─────────────────────────────────────────────────────────────────────────────
// Person authorization — GET /authorize, GET /authorize/callback,
// POST /authorize/org. A code is issued ONLY to a signed-in Clerk person who
// picked one of their own organisations and approved the request on the picker
// page (consent is ON). There is no auto-approve path and no fallback: when the
// configuration is incomplete every route answers 503.
// ─────────────────────────────────────────────────────────────────────────────

const PERSON_TOKEN_SCOPE_PROFILE = "team-member";

function authorizeUnavailable(c: Context, missing: string[]): Response {
	// Names only, never values.
	console.error(
		`[oauth] /authorize refused: missing configuration ${missing.join(", ")}`,
	);
	c.header("Cache-Control", "no-store");
	return c.json(
		{
			error: "temporarily_unavailable",
			error_description: "authorization is not configured on this server",
		},
		503,
	);
}

function expanderFor(
	presented: string | null | undefined,
): (registered: string[]) => readonly string[] {
	return (registered) =>
		presented && redirectUriMatchesAny(registered, presented)
			? [...registered, presented]
			: registered;
}

async function respondToOutcome(
	c: Context,
	outcome: AuthorizeOutcome,
	state?: string,
	runtime?: AuthorizeRuntime,
): Promise<Response> {
	c.header("Cache-Control", "no-store");
	c.header("Referrer-Policy", "same-origin");
	switch (outcome.kind) {
		case "redirect-to-sign-in":
			return c.redirect(outcome.url, 302);
		case "redirect-to-client": {
			// RFC 9207 section 2: identify the issuer in the authorization
			// response (advertised as authorization_response_iss_parameter_supported).
			const back = new URL(outcome.url);
			back.searchParams.set("iss", resolveIssuer(c.req.raw));
			return c.redirect(back.toString(), 302);
		}
		case "org-picker":
			c.header("Content-Security-Policy", await pickerContentSecurityPolicy());
			return c.html(
				renderOrgPicker(
					outcome.model,
					runtime ? await runtime.agentChoices(outcome.model) : {},
					{
						redirectUri: redirectUriInState(outcome.model.state),
						unverifiedDocument:
							runtime?.isDocumentClient(outcome.model.client.clientId) ?? false,
					},
				),
			);
		case "refused": {
			// The agent the person chose was refused inside the transaction that
			// issues the code: no code exists and nothing was written. The person is
			// told which refusal, by its code, not a generic server error.
			const agentRefusal = runtime?.agentRefusal() ?? null;
			if (agentRefusal !== null) {
				console.error(
					`[oauth] ${c.req.path} refused: agent choice ${agentRefusal} client_id=${clientIdInState(state) ?? "unknown"}`,
				);
				return c.json(
					{ error: "access_denied", error_description: agentRefusal },
					403,
				);
			}
			// One line per refusal: the code, the route and (when the state names
			// one) the client. Never a token, a secret or a query value.
			console.error(
				`[oauth] ${c.req.path} refused: reason=${outcome.refusal.reason} client_id=${clientIdInState(state) ?? "unknown"}`,
			);
			const mapped = oauthErrorFor(outcome.refusal);
			return c.json(
				{ error: mapped.error, error_description: outcome.refusal.reason },
				mapped.status as 400 | 403 | 500 | 503,
			);
		}
	}
}

function clientMetadataRefusal(
	c: Context,
	verdict: { reason: string; retryable: boolean },
) {
	console.error(
		`[oauth] ${c.req.path} refused: client-metadata ${verdict.reason}`,
	);
	const error_description = `client-metadata: ${verdict.reason}`;
	// A failure that may pass (the host is slow or down, a limit was hit) is
	// temporarily_unavailable: a client keeps its refresh token and tries again.
	// Only a document that is wrong is invalid_client.
	if (verdict.retryable) {
		if (verdict.reason === "rate-limited") c.header("Retry-After", "60");
		return c.json(
			{ error: "temporarily_unavailable", error_description },
			verdict.reason === "rate-limited" ? 429 : 503,
		);
	}
	return c.json({ error: "invalid_client", error_description }, 400);
}

app.get("/authorize", async (c) => {
	const settings = readAuthorizeSettings(
		process.env,
		currentAuthorizeOverrides(),
	);
	if (!settings.ok) return authorizeUnavailable(c, settings.missing);
	const query = c.req.query();
	const source = clientIpForRateLimit((n) => c.req.header(n));
	// A URL client_id is a Client ID Metadata Document: refuse a bad one with
	// its own reason (the package can only say "unknown-client"). The document
	// is resolved ONCE here and handed to the runtime.
	let known: Awaited<ReturnType<typeof checkClientMetadataForAuthorize>> = {
		ok: true,
	};
	if (query.client_id) {
		known = await checkClientMetadataForAuthorize(
			query.client_id,
			query.redirect_uri,
			{ purpose: "authorize", source },
		);
		if (!known.ok) return clientMetadataRefusal(c, known);
	}
	const runtime = buildAuthorizeRuntime(
		settings.settings,
		expanderFor(query.redirect_uri),
		{},
		{ source, ...(known.client ? { known: known.client } : {}) },
	);
	const { cfg, deps } = runtime;
	// `resource` is optional (RFC 8707 §2) and Claude.ai's connector omits it.
	// A request naming no target is bound to the single one this server
	// publishes; a named resource is still checked by the package, unchanged.
	if (!query.resource && cfg.allowedResources.length === 1) {
		query.resource = cfg.allowedResources[0];
	}
	return respondToOutcome(
		c,
		await startAuthorize(query, sessionTokenFrom(c), cfg, deps),
		undefined,
		runtime,
	);
});

// The return from Clerk sign-in. The request is rebuilt only from the signed
// `authorize_state`; no other query parameter is read.
app.get("/authorize/callback", async (c) => {
	const settings = readAuthorizeSettings(
		process.env,
		currentAuthorizeOverrides(),
	);
	if (!settings.ok) return authorizeUnavailable(c, settings.missing);
	const state = c.req.query("authorize_state");
	const runtime = buildAuthorizeRuntime(
		settings.settings,
		expanderFor(redirectUriInState(state)),
		{},
		{ source: clientIpForRateLimit((n) => c.req.header(n)) },
	);
	const { cfg, deps } = runtime;
	let sessionToken = sessionTokenFrom(c);
	// On return from Clerk's hosted sign-in the session is not on this host yet
	// (on a development instance, or a production one on another registrable
	// domain, it lives on the Clerk domain). Clerk's own handshake brings it:
	// the SDK answers `handshake` (redirect + Set-Cookie) and comes back with
	// `__session`. An explicit Bearer token is the signed-in case already;
	// injected test collaborators skip the SDK. The handshake needs both the
	// secret key and the instance's publishable key. With only one of them set,
	// a request carrying a session token (cookie or Bearer) is served as before;
	// a request with none is refused server-misconfigured (below).
	const hasBearer = c.req
		.header("authorization")
		?.toLowerCase()
		.startsWith("bearer ");
	const secretKey = setting("CLERK_SECRET_KEY") ?? "";
	const publishableKey = setting("CLERK_PUBLISHABLE_KEY") ?? "";
	const injected = Object.keys(currentAuthorizeOverrides()).length > 0;
	const handshake = clerkHandshakeConfig(process.env);
	// Half of the handshake configuration is a deployment error, not a signed-out
	// visitor: a request that carries NO session token (no Bearer, no `__session`
	// cookie on this host) is refused with the package's server-misconfigured
	// reason and the variable is named in the log, instead of skipping the
	// handshake and answering session-required. A request that already carries a
	// session token proceeds to resumeAuthorize exactly as before.
	if (
		sessionToken === undefined &&
		!hasBearer &&
		!injected &&
		!handshake.configured &&
		(secretKey !== "" || publishableKey !== "")
	) {
		console.error(
			`[oauth] /authorize/callback handshake unconfigured: missing ${handshake.missing}`,
		);
		return respondToOutcome(
			c,
			{
				kind: "refused",
				refusal: { code: "AUTHORIZE_REFUSED", reason: "server-misconfigured" },
			},
			state,
		);
	}
	if (!hasBearer && !injected && handshake.configured) {
		const session = await resolveClerkSessionFromRequest(c.req.raw, {
			secretKey,
			publishableKey,
			authorizedParties: settings.settings.authorizedParties,
		});
		if (session.kind === "handshake") {
			// A raw Response bypasses the context's headers: no-store is set on it.
			const headers = new Headers(session.headers);
			headers.set("Cache-Control", "no-store");
			headers.set("Referrer-Policy", "no-referrer");
			return new Response(null, { status: session.status, headers });
		}
		sessionToken =
			session.kind === "signed-in" ? session.sessionToken : undefined;
		// The handshake return carries the cookies (`__session`,
		// `__client_uat`) the picker's form post needs on this host.
		if (session.kind === "signed-in") {
			for (const cookie of session.headers.getSetCookie()) {
				c.header("Set-Cookie", cookie, { append: true });
			}
		}
	}
	return respondToOutcome(
		c,
		await resumeAuthorize({ state: state ?? "", sessionToken }, cfg, deps),
		state,
		runtime,
	);
});

// The picker's form post. `consentToken` is the CSRF protection: a cross-site
// form cannot know it, and resumeAuthorize refuses `approved` without it.
app.post("/authorize/org", async (c) => {
	const settings = readAuthorizeSettings(
		process.env,
		currentAuthorizeOverrides(),
	);
	if (!settings.ok) return authorizeUnavailable(c, settings.missing);
	let form: Record<string, string | File>;
	try {
		form = await c.req.parseBody();
	} catch {
		return c.json(
			{ error: "invalid_request", error_description: "unreadable form" },
			400,
		);
	}
	const field = (name: string): string | undefined =>
		typeof form[name] === "string" ? (form[name] as string) : undefined;
	const state = field("state");
	// The agent step's fields (`agent_<orgId>`, `newAgent_<orgId>`): read only
	// for the organisation the code ends up bound to, and only as an agent ID or
	// a name for a new agent; whether they are allowed is judged in Convex.
	const posted: Record<string, string> = {};
	for (const [name, value] of Object.entries(form)) {
		if (
			typeof value === "string" &&
			(name.startsWith("agent_") || name.startsWith("newAgent_"))
		) {
			posted[name] = value;
		}
	}
	const runtime = buildAuthorizeRuntime(
		settings.settings,
		expanderFor(redirectUriInState(state)),
		posted,
		{ source: clientIpForRateLimit((n) => c.req.header(n)) },
	);
	const { cfg, deps } = runtime;
	// The person's session. Under the same guard as the callback (no Bearer, no
	// injected collaborators, both Clerk keys set) the identity package decides
	// it: a production instance names its cookie `__session_<suffix>` and the
	// session JWT is short-lived, so reading `__session` here would see no
	// token. The package refuses a post that is not same-origin and refreshes
	// an expired token (Set-Cookie on `session.headers`). Outside the guard the
	// Bearer / bare-cookie read is unchanged.
	let sessionToken = sessionTokenFrom(c);
	const hasBearer = c.req
		.header("authorization")
		?.toLowerCase()
		.startsWith("bearer ");
	const secretKey = setting("CLERK_SECRET_KEY") ?? "";
	const publishableKey = setting("CLERK_PUBLISHABLE_KEY") ?? "";
	const injected = Object.keys(currentAuthorizeOverrides()).length > 0;
	if (!hasBearer && !injected && secretKey !== "" && publishableKey !== "") {
		const session = await resolveClerkSessionForFormPost(c.req.raw, {
			secretKey,
			publishableKey,
			authorizedParties: settings.settings.authorizedParties,
			expectedOrigin: resolveIssuer(c.req.raw),
		});
		sessionToken =
			session.kind === "signed-in" ? session.sessionToken : undefined;
		if (session.kind === "signed-in") {
			for (const cookie of session.headers.getSetCookie()) {
				c.header("Set-Cookie", cookie, { append: true });
			}
		}
	}
	// A denial is the package's `denied` outcome: it verifies the signed state,
	// the client, the session and the consent token (cloud-identity >= 0.18),
	// then answers the redirect to the client with error=access_denied and the
	// client's state; respondToOutcome appends `iss` like to every
	// authorization response.
	if (field("approved") === "false") {
		return respondToOutcome(
			c,
			await resumeAuthorize(
				{
					state: state ?? "",
					sessionToken,
					denied: true,
					consentToken: field("consentToken"),
				},
				cfg,
				deps,
			),
			state,
		);
	}
	return respondToOutcome(
		c,
		await resumeAuthorize(
			{
				state: state ?? "",
				sessionToken,
				orgId: field("orgId"),
				approved: field("approved") === "true",
				consentToken: field("consentToken"),
			},
			cfg,
			deps,
		),
		state,
		runtime,
	);
});

// ─────────────────────────────────────────────────────────────────────────────
// OIDC discovery + UserInfo (Clerk is the identity provider)
// ─────────────────────────────────────────────────────────────────────────────

app.get("/.well-known/openid-configuration", (c) => {
	const settings = readAuthorizeSettings(
		process.env,
		currentAuthorizeOverrides(),
	);
	if (!settings.ok) return authorizeUnavailable(c, settings.missing);
	const issuer = resolveIssuer(c.req.raw);
	const result = buildDiscoveryDocument({
		issuer,
		authorizationEndpoint: `${issuer}/authorize`,
		tokenEndpoint: `${issuer}/token`,
		jwksUri: `${settings.settings.issuer}/.well-known/jwks.json`,
		userinfoEndpoint: `${issuer}/userinfo`,
		registrationEndpoint: `${issuer}/register`,
		scopesSupported: [...OAUTH_AS_SCOPES_SUPPORTED, "openid", "email"],
	});
	if (!result.ok) {
		const mapped = oauthErrorFor(result.refusal);
		return c.json(
			{ error: mapped.error, error_description: result.refusal.reason },
			mapped.status as 400 | 500,
		);
	}
	// Client-authentication methods this server implements at /token.
	return c.json({
		...result.document,
		token_endpoint_auth_methods_supported: [
			"client_secret_basic",
			"client_secret_post",
			"none",
		],
	});
});

app.get("/userinfo", async (c) => {
	const header = c.req.header("authorization") ?? "";
	const token = header.toLowerCase().startsWith("bearer ")
		? header.slice("bearer ".length).trim()
		: "";
	const invalidToken = () => {
		c.header("WWW-Authenticate", 'Bearer error="invalid_token"');
		return c.json({ error: "invalid_token" }, 401);
	};
	if (!token) return invalidToken();
	let row: { userId: string; scopes: string[] } | null;
	try {
		row = (await internalClient().query(
			// biome-ignore lint/suspicious/noExplicitAny: Convex string API
			"oauth:getAccessTokenByHash" as any,
			{ tokenHash: await sha256Hex(token) },
		)) as { userId: string; scopes: string[] } | null;
	} catch (err: unknown) {
		console.error("[oauth] /userinfo token lookup failed:", err);
		return c.json({ error: "temporarily_unavailable" }, 503);
	}
	if (!row) return invalidToken();
	if (!row.scopes.includes("openid")) {
		c.header("WWW-Authenticate", 'Bearer error="insufficient_scope"');
		return c.json({ error: "insufficient_scope" }, 403);
	}
	let user: Awaited<ReturnType<typeof getClerkUser>>;
	try {
		user = await getClerkUser(row.userId);
	} catch (err: unknown) {
		console.error("[oauth] /userinfo Clerk user lookup failed:", err);
		return c.json({ error: "temporarily_unavailable" }, 503);
	}
	const info = buildUserInfo(
		{ sub: row.userId, scope: row.scopes.join(" ") },
		user,
	);
	if (!info.ok) {
		const mapped = oauthErrorFor(info.refusal);
		return c.json(
			{ error: mapped.error, error_description: info.refusal.reason },
			mapped.status as 400 | 403 | 500,
		);
	}
	c.header("Cache-Control", "no-store");
	return c.json(info.userinfo);
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /token — authorization_code + refresh_token grants
// ─────────────────────────────────────────────────────────────────────────────

app.post("/token", async (c) => {
	const contentType = c.req.header("Content-Type") ?? "";
	let body: Record<string, string> = {};
	if (contentType.includes("application/x-www-form-urlencoded")) {
		const text = await c.req.text();
		body = Object.fromEntries(new URLSearchParams(text));
	} else {
		try {
			body = (await c.req.json()) as Record<string, string>;
		} catch {
			return c.json(
				{ error: "invalid_request", error_description: "unreadable body" },
				400,
			);
		}
	}

	const grantType = body.grant_type;

	// ── authorization_code grant ────────────────────────────────────────────
	// The code was issued to a verified Clerk person for one of their own
	// organisations (see /authorize). The access token is minted from the
	// claims bound to that code: {sub, org_id, org_slug, org_role, aud,
	// client_id}. The client's scopeProfile is never read here.
	if (grantType === "authorization_code") {
		const {
			code,
			code_verifier: codeVerifier,
			redirect_uri: redirectUri,
		} = body;
		if (!code || !codeVerifier || !redirectUri) {
			return c.json(
				{
					error: "invalid_request",
					error_description: "missing code, code_verifier or redirect_uri",
				},
				400,
			);
		}
		const basic = parseBasicAuthSecret(c.req.header("authorization"), body);
		const presentedClientId = body.client_id ?? basic.clientId;
		if (!presentedClientId) {
			return c.json(
				{ error: "invalid_request", error_description: "missing client_id" },
				400,
			);
		}

		// D6 — authenticate the client BEFORE the code is touched, so an
		// unauthenticated caller cannot burn someone else's code.
		let client = (await internalClient().query(
			// biome-ignore lint/suspicious/noExplicitAny: Convex string API
			"oauth:getClientByClientId" as any,
			{ clientId: presentedClientId },
		)) as {
			revokedAt?: number;
			clientSecretHash?: string;
			tokenEndpointAuthMethod?: string;
		} | null;
		// An unregistered URL client_id is a Client ID Metadata Document client:
		// a public client (the document is refused unless it says "none"), so
		// PKCE alone authenticates it. The document is re-checked here (cache,
		// else fetch) so a document that changed since /authorize is honoured.
		if (!client && isClientMetadataUrl(presentedClientId)) {
			const verdict = await checkClientMetadataDocument(
				presentedClientId,
				redirectUri,
				{
					purpose: "token",
					source: clientIpForRateLimit((n) => c.req.header(n)),
				},
			);
			if (!verdict.ok) return clientMetadataRefusal(c, verdict);
			client = { tokenEndpointAuthMethod: "none" };
		}
		if (!client || client.revokedAt !== undefined) {
			return c.json({ error: "invalid_client" }, 400);
		}
		const authMethod = client.tokenEndpointAuthMethod ?? "client_secret_basic";
		if (authMethod !== "none") {
			if (!basic.clientSecret) {
				c.header("WWW-Authenticate", 'Basic realm="oauth"');
				return c.json(
					{
						error: "invalid_client",
						error_description:
							"client authentication required for confidential client",
					},
					401,
				);
			}
			const presentedHash = await sha256Hex(basic.clientSecret);
			const _enc = new TextEncoder();
			if (
				!client.clientSecretHash ||
				!(await timingSafeEqual(
					_enc.encode(presentedHash),
					_enc.encode(client.clientSecretHash),
				))
			) {
				return c.json(
					{
						error: "invalid_client",
						error_description: "client_secret mismatch",
					},
					401,
				);
			}
		}

		const exchanged = await exchangeAuthorizationCode(
			{
				code,
				codeVerifier,
				redirectUri,
				clientId: presentedClientId,
				...(body.resource ? { resource: body.resource } : {}),
			},
			{ codeStore: convexCodeStore() },
		);
		const codeHash = await sha256Hex(code);
		if (!exchanged.ok) {
			if (exchanged.refusal.reason === "code-reused") {
				// A replayed code: what its first redemption issued is revoked.
				try {
					await internalClient().mutation(
						// biome-ignore lint/suspicious/noExplicitAny: Convex string API
						"oauth:revokeAccessTokensForCode" as any,
						{ codeHash },
					);
				} catch (err: unknown) {
					console.error("[oauth] revoke-on-code-reuse failed:", err);
				}
			}
			const mapped = oauthErrorFor(exchanged.refusal);
			return c.json(
				{ error: mapped.error, error_description: exchanged.refusal.reason },
				mapped.status as 400 | 403 | 500 | 503,
			);
		}
		const claims = exchanged.claims;

		// Authority comes from client_org_mapping, joined on the org the person
		// chose; a missing or inactive row refuses (never a populated default).
		let mapping: Awaited<ReturnType<typeof lookupOrgMappingByOrgId>>;
		try {
			// Keyed on the verified org id the code is bound to, never the Clerk slug.
			mapping = await lookupOrgMappingByOrgId(claims.org_id);
		} catch (err: unknown) {
			console.error("[oauth] client_org_mapping lookup failed at /token:", err);
			return c.json({ error: "temporarily_unavailable" }, 503);
		}
		if (!mapping?.isActive) {
			return c.json(
				{
					error: "access_denied",
					error_description: "organisation is not provisioned",
				},
				403,
			);
		}
		// The key namespaces are filed under is the ROW's own, the one the live
		// derivation (convex/lib/tokenRights.ts personTokenRights) reads back.
		const orgKey = mapping.clerkOrgSlug;

		const accessToken = randomOpaqueToken();
		// The person's refresh token is generated here and only its digest is sent.
		// Its authority is NOT a scope profile: the refresh grant
		// (oauth:rotateRefreshToken) re-resolves the member, the agent chosen
		// at consent and the organisation's grant live.
		const personRefreshToken = randomOpaqueToken();
		const personRefreshHash = await sha256Hex(personRefreshToken);
		const requestedScopes = claims.scope
			.split(/\s+/)
			.filter((s) => s && s !== OFFLINE_ACCESS_SCOPE);
		const personTokenArgs = {
			tokenHash: await sha256Hex(accessToken),
			clientId: claims.client_id,
			userId: claims.sub,
			scopes: [...new Set([...mapping.scopes, ...requestedScopes])],
			scopeProfile: PERSON_TOKEN_SCOPE_PROFILE,
			fromAllowList: mapping.allowedOrchestrators,
			// A person READS the organisation's shared agent memory
			// (project/<orgKey>) but
			// WRITES only team/<orgKey>: the agents' namespace is not a person's
			// to write unless separately ruled. orgKey is the verified org key.
			namespaceReadPrefixes: [`team/${orgKey}`, `project/${orgKey}`],
			namespaceWritePrefixes: [`team/${orgKey}`],
			expiresAt: Date.now() + ACCESS_TOKEN_TTL_SECONDS * 1000,
			clerkOrgSlug: orgKey,
			codeHash,
			// The verified role the code was bound to, and the person marker the
			// MCP write gate keys on (src/registerTool.ts).
			orgRole: claims.org_role,
			principal: "person",
		};
		// The access token and the person's refresh row are written in ONE Convex
		// transaction. If the refresh row cannot be written the connection still
		// works until the access token expires, and the person then connects again.
		let refreshIssued = false;
		try {
			await internalClient().mutation(
				// biome-ignore lint/suspicious/noExplicitAny: Convex string API
				"oauth:createAccessToken" as any,
				{
					...personTokenArgs,
					refreshTokenHash: personRefreshHash,
					personRefresh: {
						expiresAt: Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000,
						requestedScopes,
					},
				},
			);
			refreshIssued = true;
		} catch (err: unknown) {
			console.error(
				"[oauth] person refresh token not issued:",
				err instanceof Error ? err.name : "unknown error",
			);
			await internalClient().mutation(
				// biome-ignore lint/suspicious/noExplicitAny: Convex string API
				"oauth:createAccessToken" as any,
				personTokenArgs,
			);
		}
		c.header("Cache-Control", "no-store");
		return c.json({
			access_token: accessToken,
			token_type: "Bearer",
			expires_in: ACCESS_TOKEN_TTL_SECONDS,
			...(refreshIssued ? { refresh_token: personRefreshToken } : {}),
			scope: claims.scope,
		});
	}

	// ── refresh_token grant ─────────────────────────────────────────────────
	if (grantType === "refresh_token") {
		const refreshTokenRaw = body.refresh_token;
		if (!refreshTokenRaw) {
			return c.json({ error: "invalid_request" }, 400);
		}
		const refreshTokenHash = await sha256Hex(refreshTokenRaw);
		const record = (await internalClient().query(
			// biome-ignore lint/suspicious/noExplicitAny: Convex string API
			"oauth:getRefreshTokenForGrant" as any,
			{ presentedHash: refreshTokenHash },
		)) as {
			clientId: string;
			userId: string;
			scopeProfile: string;
			expiresAt: number;
			spent: boolean;
			principal?: "person";
		} | null;

		if (!record) {
			return c.json({ error: "invalid_grant" }, 400);
		}
		// RFC 6749 section 6: the refresh token is bound to the client it was
		// issued to; a request naming another client_id is not that client's.
		const refreshPresented =
			body.client_id ??
			parseBasicAuthSecret(c.req.header("authorization"), body).clientId;
		if (refreshPresented && refreshPresented !== record.clientId) {
			return c.json({ error: "invalid_grant" }, 400);
		}
		// A public Client ID Metadata Document client has no secret to identify it:
		// the client_id is the only thing that binds the request to the token, so a
		// refresh that names none is refused (the token is not spent).
		if (!refreshPresented && isClientMetadataUrl(record.clientId)) {
			return c.json(
				{
					error: "invalid_request",
					error_description: "client_id is required to refresh",
				},
				400,
			);
		}

		// D6 — confidential client authentication on refresh too (RFC 6749 §6).
		let refreshClient = (await internalClient().query(
			// biome-ignore lint/suspicious/noExplicitAny: Convex string API
			"oauth:getClientByClientId" as any,
			{ clientId: record.clientId },
		)) as {
			scopeProfile: string;
			revokedAt?: number;
			clientSecretHash?: string;
			tokenEndpointAuthMethod?: string;
		} | null;
		// A person's connection made through a Client ID Metadata Document
		// refreshes as the same public client, if its document still validates.
		if (
			!refreshClient &&
			record.principal === "person" &&
			isClientMetadataUrl(record.clientId)
		) {
			const verdict = await checkClientMetadataDocument(
				record.clientId,
				undefined,
				{
					purpose: "refresh",
					connection: refreshTokenHash,
					person: record.userId,
					source: clientIpForRateLimit((n) => c.req.header(n)),
				},
			);
			if (!verdict.ok) return clientMetadataRefusal(c, verdict);
			refreshClient = { scopeProfile: "", tokenEndpointAuthMethod: "none" };
		}
		if (!refreshClient || refreshClient.revokedAt !== undefined) {
			return c.json({ error: "invalid_client" }, 400);
		}
		const refreshAuthMethod =
			refreshClient.tokenEndpointAuthMethod ?? "client_secret_basic";
		if (refreshAuthMethod !== "none") {
			const { clientSecret } = parseBasicAuthSecret(
				c.req.header("authorization"),
				body,
			);
			if (!clientSecret) {
				c.header("WWW-Authenticate", 'Basic realm="oauth"');
				return c.json(
					{
						error: "invalid_client",
						error_description:
							"client authentication required for confidential client",
					},
					401,
				);
			}
			const presentedHash = await sha256Hex(clientSecret);
			const _enc = new TextEncoder();
			if (
				!refreshClient.clientSecretHash ||
				!(await timingSafeEqual(
					_enc.encode(presentedHash),
					_enc.encode(refreshClient.clientSecretHash),
				))
			) {
				return c.json(
					{
						error: "invalid_client",
						error_description: "client_secret mismatch",
					},
					401,
				);
			}
		}

		// A PERSON refresh token takes its own branch of the rotation door: its authority is re-resolved
		// live from the member, the agent chosen at consent and the organisation,
		// never from a scope profile.
		if (record.principal === "person") {
			const nowPerson = Date.now();
			const personRotated = (await internalClient().mutation(
				// biome-ignore lint/suspicious/noExplicitAny: Convex string API
				"oauth:rotateRefreshToken" as any,
				{
					presentedHash: refreshTokenHash,
					clientId: record.clientId,
					accessExpiresAt: nowPerson + ACCESS_TOKEN_TTL_SECONDS * 1000,
					refreshExpiresAt: nowPerson + REFRESH_TOKEN_TTL_SECONDS * 1000,
				},
			)) as
				| {
						status: "ok";
						issued: { refresh: string; access: string };
						scope: string;
				  }
				| { status: "reused" | "invalid" }
				| { status: "refused"; reason: string };
			if (personRotated.status === "refused") {
				return c.json(
					{
						error: "invalid_grant",
						error_description: `the connection is no longer authorised (${personRotated.reason})`,
					},
					400,
				);
			}
			if (personRotated.status !== "ok") {
				return c.json({ error: "invalid_grant" }, 400);
			}
			c.header("Cache-Control", "no-store");
			return c.json({
				access_token: personRotated.issued.access,
				token_type: "Bearer",
				expires_in: ACCESS_TOKEN_TTL_SECONDS,
				refresh_token: personRotated.issued.refresh,
				scope: personRotated.scope,
			});
		}

		const profile = await loadScopeProfile(record.scopeProfile);
		if (!profile) {
			return c.json({ error: "server_error" }, 500);
		}

		// ROTATION (module M3): ONE Convex mutation spends the presented refresh
		// token and mints its replacement pair, after the client has authenticated
		// (someone who merely knows a token cannot burn it). Each refresh mints a NEW
		// refresh token (SEAT_TOKEN_RENEWAL), so a
		// renewing client never dies at the first token's 30-day mark. A
		// presentation of an already-spent token is a REPLAY: the door revokes the
		// whole token family, so whoever redeemed it first loses the pair he was
		// given, and the caller gets invalid_grant like any other refusal.
		// The replacement pair is generated INSIDE the Convex mutation and returned
		// once; this server neither chooses nor sends the values.
		const now = Date.now();
		let rotated:
			| { status: "ok"; issued: { refresh: string; access: string } }
			| { status: "reused" | "invalid" };
		try {
			rotated = (await internalClient().mutation(
				// biome-ignore lint/suspicious/noExplicitAny: Convex string API
				"oauth:rotateRefreshToken" as any,
				{
					presentedHash: refreshTokenHash,
					clientId: record.clientId,
					scopeProfile: profile.profileId,
					// SC: standardized on mcp:full
					scopes: ["mcp:full"],
					fromAllowList: profile.fromAllowList,
					namespaceReadPrefixes: profile.namespaceReadPrefixes,
					namespaceWritePrefixes: profile.namespaceWritePrefixes,
					accessExpiresAt: now + ACCESS_TOKEN_TTL_SECONDS * 1000,
					refreshExpiresAt: now + REFRESH_TOKEN_TTL_SECONDS * 1000,
					...(profile.clerkOrgSlug !== undefined
						? { clerkOrgSlug: profile.clerkOrgSlug }
						: {}),
				},
			)) as
				| { status: "ok"; issued: { refresh: string; access: string } }
				| { status: "reused" | "invalid" };
		} catch (err: unknown) {
			// The door RAISES `RBAC_DENIED` when the person behind the token holds no
			// live membership of the organisation any more: a REFUSAL, answered as invalid_grant
			// like every other refused refresh, never as a 500.
			const data = (err as { data?: unknown } | null)?.data;
			if (
				typeof data === "string" &&
				data.startsWith("RBAC_DENIED") &&
				data.includes("rotateRefreshToken")
			) {
				return c.json(
					{
						error: "invalid_grant",
						error_description:
							"the member no longer belongs to the organisation",
					},
					400,
				);
			}
			throw err;
		}
		if (rotated.status !== "ok") {
			return c.json({ error: "invalid_grant" }, 400);
		}
		return c.json({
			access_token: rotated.issued.access,
			token_type: "Bearer",
			expires_in: ACCESS_TOKEN_TTL_SECONDS,
			refresh_token: rotated.issued.refresh,
			// SC: standardized on mcp:full
			scope: "mcp:full",
		});
	}

	return c.json({ error: "unsupported_grant_type" }, 400);
});

// ─────────────────────────────────────────────────────────────────────────────
// Health check — unauthenticated, used by Railway health probes
// ─────────────────────────────────────────────────────────────────────────────

// The VantagePeers icon (src/brand.ts), public like /health: clients fetch the
// origin's favicon and the serverInfo icons with no credential.
for (const [path, [contentType, bytes]] of Object.entries(BRAND_ICON_ROUTES)) {
	app.get(path, (c) =>
		c.body(bytes, 200, {
			"content-type": contentType,
			"cache-control": "public, max-age=86400",
		}),
	);
}

/**
 * The ONE McpServer factory: the /mcp route builds one per request for its
 * verified caller, and the Server Card reads its surface (initialize
 * capabilities, tools/list names) from one built with no caller
 * (serverDiscovery.ts), so the card and a connection are served by the same
 * registrations.
 */
function buildMcpServer(
	convex: ConvexHttpClient,
	oauthCtx: OAuthContext | undefined,
	iconOrigin: string | null,
): McpServer {
	const server = new McpServer(
		mcpImplementation(pkg.version, iconOrigin),
		mcpServerOptions(),
	);

	registerTools(server, convex, oauthCtx, {
		recordToolUsage: true,
		publicBaseUrl: iconOrigin,
	});

	// SEP-1865 ui:// resources for Generative UI primitives — see
	// src/ui-resources/register.ts.
	// Day-165-parity — thread the caller identity into the ui-resource
	// primitives the same way tools.ts does (mirrors the
	// master/callerIdentities computation at tools.ts:5712/5808/5934), so
	// briefingNotes:get/list resolve visibility inside Convex instead of
	// falling into the `callerIdentities === undefined` legacy-open branch.
	// (An undefined oauthCtx never reaches a read: the registration's gate
	// refuses it before any Convex query.)
	const master = oauthCtx === undefined || isMasterScope(oauthCtx);
	const callerIdentities = master ? undefined : oauthCtx.fromAllowList;
	// S-28: the same door call path as registerTools (src/doorCall.ts), built for this
	// request's verified caller, so a ui:// door call carries the caller's claim and
	// agent ID exactly where a tool call does, and nowhere else.
	registerUiResources(
		server,
		createDoorClient(convex, verifiedCallerOf(oauthCtx)),
		oauthCtx,
		{ master, callerIdentities },
		iconOrigin,
	);
	// MCP Events wire (SEP-3415): events/list|subscribe|unsubscribe|poll and both
	// capability forms, over the same door call path and this request's caller.
	registerEventsWire(
		server,
		createDoorClient(convex, verifiedCallerOf(oauthCtx)),
	);
	return server;
}

// The card's surface is the same for every caller and every request: read it
// once per process from a server built with NO caller and a Convex client on a
// never-resolving host (RFC 6761 `.invalid`). Listing calls no tool handler,
// so nothing is dialed; a failed read is not cached and the card answers 500.
let servedDiscoveryRead: Promise<ServedDiscovery> | null = null;
function servedDiscovery(): Promise<ServedDiscovery> {
	if (servedDiscoveryRead === null) {
		const offline = new ConvexHttpClient("https://server-card.invalid", {
			skipConvexDeploymentUrlCheck: true,
		});
		servedDiscoveryRead = readServedDiscovery(
			buildMcpServer(offline, undefined, null),
		).catch((err: unknown) => {
			servedDiscoveryRead = null;
			throw err;
		});
	}
	return servedDiscoveryRead;
}

// Public MCP Server Card (src/serverCard.ts): static metadata, read before any
// connection, grants nothing. Served on the origin this request used.
for (const path of SERVER_CARD_PATHS) {
	app.get(path, async (c) => {
		let origin: string;
		try {
			origin = resolveIssuer(c.req.raw);
		} catch (err: unknown) {
			return c.json({ error: (err as Error).message }, 500);
		}
		let discovery: ServedDiscovery;
		try {
			discovery = await servedDiscovery();
		} catch (err: unknown) {
			return c.json({ error: (err as Error).message }, 500);
		}
		return serverCardResponse(c.req.raw, pkg.version, origin, discovery);
	});
}

app.get("/health", (c) =>
	c.json({
		status: "ok",
		service: "vantage-peers-mcp-http",
		version: pkg.version,
		// /health once could not discriminate which commit was actually
		// serving traffic during the Railway silent-failure incident (10
		// deploys failed 2026-07-14..2026-07-21 while the old container kept
		// answering). RAILWAY_GIT_COMMIT_SHA is set by Railway's build system
		// at build time — never hand-typed. Fallback is an honest "unknown"
		// string, never a value shaped like a SHA (would be indistinguishable
		// from a real commit and defeat the whole point of this field).
		// buildCommit() is the one source; initialize's serverInfo.commitSha
		// reads the same function (mcp-doctor rule C25).
		commit: buildCommit(),
		// The runtime actually serving, read from the process itself rather than
		// inferred from the build declaration.
		// Railway serves this app with Bun, so `runtime` and `bun` are the
		// authoritative fields. `node` is kept for existing readers, but under
		// Bun it is Bun's EMULATED Node version, not a Node binary.
		runtime: process.versions.bun ? "bun" : "node",
		bun: process.versions.bun ?? null,
		node: process.version,
		transport: "streamable-http",
		oauth: "supported",
		scopes: ["mcp:full"],
		// Names only: whether /authorize/callback can run Clerk's handshake, or
		// which environment variable stops it.
		authorize: { handshake: handshakeHealth(process.env) },
		// Publishes the ACTIVE actor-credential mode plus its provenance. The
		// mode alone cannot tell "an operator chose permissive" from "nobody set
		// the variable" (prod ran the latter for weeks, unobserved). `source` is
		// a classification, never the raw value: this document is public.
		// Same resolver as enforcement (resolveActorCredentialMode), so the
		// published mode cannot disagree with the enforced one.
		actor_credential: (() => {
			const { mode, source } = resolveActorCredentialMode();
			return { mode, source };
		})(),
		// The cost of flipping to strict, as a number: calls served on a typed
		// agent name with no credential since `since`. /health is world-readable,
		// so ONLY the aggregate is published here (a count is never a secret).
		// clientId + claimed name are customer-shaped identifiers; the
		// breakdown lives behind the master-only GET /admin/actor-claims.
		unattributed_claims: unattributedClaimSummary(),
	}),
);

// ─────────────────────────────────────────────────────────────────────────────
// Admin endpoints — master token only
// Used by Pi to provision OAuth clients for external users (Nadia, VIP).
// ─────────────────────────────────────────────────────────────────────────────

// The text of a failure raised by a Convex function. Convex redacts a plain
// Error's message to "[Request ID: ..] Server Error" in production; only the
// payload of a ConvexError survives (`err.data`). The admin routes map on that
// coded payload and fall back to the message for a non-Convex failure.
function convexFailureText(err: unknown): string {
	const data = (err as { data?: unknown } | null)?.data;
	if (typeof data === "string") return data;
	if (data !== undefined && data !== null) return JSON.stringify(data);
	return err instanceof Error ? err.message : String(err);
}

/**
 * S-39: a 500 body carries a backend failure's text only when it is a stable
 * machine code (`SOME_CODE: ...`, the form our own Convex functions throw).
 * Anything else (a transport or exception message) stays in the server log.
 */
const GENERIC_BACKEND_DETAIL = "backend call failed; see the server log";
function safeFailureDetail(message: string): string {
	return /^[A-Z][A-Z0-9_]{2,}(?::|\b)/.test(message)
		? message
		: GENERIC_BACKEND_DETAIL;
}

const admin = new Hono();
admin.use("*", masterOnlyMiddleware());

// GET /admin/actor-claims — per-client breakdown of unattributed claims
// (the detail behind /health's aggregate). Master-only via the /admin mount.
admin.get("/actor-claims", (c) =>
	c.json({
		...unattributedClaimSummary(),
		breakdown: unattributedClaimCounts(),
	}),
);

// POST /admin/oauth/clients  — create client, returns raw secret ONCE
admin.post("/oauth/clients", async (c) => {
	let body: Record<string, unknown> = {};
	try {
		body = await c.req.json();
	} catch {
		return c.json({ error: "invalid_request" }, 400);
	}
	const name = typeof body.name === "string" ? body.name : null;
	const scopeProfile =
		typeof body.scope_profile === "string" ? body.scope_profile : null;
	const redirectUris = Array.isArray(body.redirect_uris)
		? (body.redirect_uris as string[])
		: [];
	const adminRequestedAuthMethod =
		typeof body.token_endpoint_auth_method === "string"
			? body.token_endpoint_auth_method
			: undefined;
	const adminTokenEndpointAuthMethod =
		adminRequestedAuthMethod === "none" ||
		adminRequestedAuthMethod === "client_secret_basic" ||
		adminRequestedAuthMethod === "client_secret_post"
			? adminRequestedAuthMethod
			: "client_secret_basic";
	if (!name || !scopeProfile) {
		return c.json(
			{
				error: "invalid_request",
				error_description: "name and scope_profile are required",
			},
			400,
		);
	}

	const profile = await loadScopeProfile(scopeProfile);
	if (!profile) {
		return c.json({ error: "invalid_scope_profile", scopeProfile }, 400);
	}

	const clientId = crypto.randomUUID();
	const clientSecret = randomOpaqueToken();
	const clientSecretHash = await sha256Hex(clientSecret);

	try {
		await internalClient().mutation(
			// biome-ignore lint/suspicious/noExplicitAny: Convex string API
			"oauth:createClient" as any,
			{
				clientId,
				clientSecretHash,
				name,
				redirectUris,
				scopeProfile,
				tokenEndpointAuthMethod: adminTokenEndpointAuthMethod,
			},
		);
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		console.error("[admin] createClient failed:", message);
		return c.json(
			{ error: "server_error", detail: safeFailureDetail(message) },
			500,
		);
	}

	return c.json(
		{
			client_id: clientId,
			client_secret: clientSecret, // RAW — returned once, never again
			name,
			scope_profile: scopeProfile,
			redirect_uris: redirectUris,
		},
		201,
	);
});

// POST /admin/oauth/document-clients/deny   { client_id, reason (>=20), operator }
// POST /admin/oauth/document-clients/allow  { client_id, reason (>=20), operator }
//
// The operator's revocation, and unlisting, of a Client ID Metadata Document
// client (a URL client_id has no oauth_clients row). Both wrap the SAME door,
// `oauth:deleteClient` (a new write door would raise the R-53 ratchet): for a
// URL client_id, deny lists it on the deny-list and revokes every live token it
// holds; allow (`lift`) unlists it, sweeps what appeared meanwhile, and keeps who
// did what and when in the row's history. /authorize, /token and refresh refuse a
// listed client before any fetch. The client_id must be in canonical form: the
// door answers `revokedClient: false` for any other string, and a listing that
// revoked nothing carries a warning, so a typo is visible.
// Auth: BEARER_SECRET_MASTER via masterOnlyMiddleware.
async function documentClientAdmin(c: Context, lift: boolean) {
	let body: Record<string, unknown> = {};
	try {
		body = await c.req.json();
	} catch {
		return c.json(
			{ error: "invalid_request", detail: "body must be valid JSON" },
			400,
		);
	}
	const clientId = typeof body.client_id === "string" ? body.client_id : "";
	const reason = typeof body.reason === "string" ? body.reason : "";
	const operator = typeof body.operator === "string" ? body.operator : "";
	// What the listing covers: the exact URL (default), every URL of its host, or
	// every URL of its registrable domain. `client_id` is any URL of that host.
	const scope = body.scope === undefined ? "url" : body.scope;
	if (scope !== "url" && scope !== "host" && scope !== "domain") {
		return c.json(
			{
				error: "invalid_request",
				detail: 'scope must be "url", "host" or "domain"',
			},
			400,
		);
	}
	const covers =
		scope === "host"
			? "exact host"
			: scope === "domain"
				? "registrable domain and all subdomains"
				: "exact URL";
	if (!clientId.startsWith("https://")) {
		return c.json(
			{
				error: "invalid_request",
				detail: "client_id must be the https URL of the document",
			},
			400,
		);
	}
	try {
		const result = (await internalClient().mutation(
			// biome-ignore lint/suspicious/noExplicitAny: Convex string API
			"oauth:deleteClient" as any,
			{
				clientId,
				reason,
				operator,
				scope,
				...(lift ? { lift: true } : {}),
			},
		)) as {
			revokedClient: boolean;
			revokedTokens: number;
			revokedRefresh: number;
			alreadyDenied?: boolean;
			unlisted?: boolean;
		};
		if (lift) {
			if (!result.unlisted) {
				return c.json(
					{
						error: "not_found",
						detail:
							"client_id is not a listed document client (check the exact URL)",
					},
					404,
				);
			}
			return c.json({ clientId, scope, covers, unlisted: true }, 200);
		}
		if (!result.revokedClient) {
			return c.json(
				{
					error: "invalid_request",
					detail:
						"client_id is not a document URL in canonical form (lower-case host, no default port, no dot segments, no fragment)",
				},
				400,
			);
		}
		return c.json(
			{
				clientId,
				scope,
				covers,
				alreadyDenied: result.alreadyDenied ?? false,
				accessTokensRevoked: result.revokedTokens,
				refreshTokensRevoked: result.revokedRefresh,
				...(scope !== "url"
					? {
							tokensRefused: `tokens of ${covers} are refused, not revoked: denied at every reader, nothing was deleted, and a lift restores them`,
						}
					: {}),
				...(scope === "url" &&
				result.revokedTokens === 0 &&
				result.revokedRefresh === 0
					? {
							warning:
								"listed, but no token of this exact client_id exists yet: if you expected one, the URL is mistyped",
						}
					: {}),
			},
			200,
		);
	} catch (err: unknown) {
		const message = convexFailureText(err);
		if (
			/(REASON_TOO_SHORT|OPERATOR_REQUIRED|REASON_TOO_LONG|OPERATOR_TOO_LONG|DOMAIN_UNRESOLVABLE)/.test(
				message,
			)
		) {
			return c.json({ error: "invalid_request", detail: message }, 400);
		}
		console.error("[admin] document-client change failed:", message);
		return c.json(
			{ error: "server_error", detail: safeFailureDetail(message) },
			500,
		);
	}
}

admin.post("/oauth/document-clients/deny", (c) =>
	documentClientAdmin(c, false),
);
admin.post("/oauth/document-clients/allow", (c) =>
	documentClientAdmin(c, true),
);

// POST /admin/organizations — one-shot org + orchestrator seats
admin.post("/organizations", async (c) => {
	let body: Record<string, unknown> = {};
	try {
		body = await c.req.json();
	} catch {
		return c.json({ error: "invalid_request" }, 400);
	}
	const clerkOrgSlug =
		typeof body.clerkOrgSlug === "string" ? body.clerkOrgSlug : null;
	const clerkOrgId =
		typeof body.clerkOrgId === "string" ? body.clerkOrgId : null;
	const displayName =
		typeof body.displayName === "string" ? body.displayName : null;
	const orchestratorsRaw = Array.isArray(body.orchestrators)
		? body.orchestrators
		: null;
	if (!clerkOrgSlug || !displayName || !orchestratorsRaw) {
		return c.json(
			{
				error: "invalid_request",
				error_description:
					"clerkOrgSlug, displayName, and orchestrators are required",
			},
			400,
		);
	}
	// An organisation is keyed by its permanent Clerk org ID: refused here, before
	// any Convex call, when absent or not shaped like one (the mutation re-checks).
	if (!clerkOrgId || !/^org_[A-Za-z0-9]+$/.test(clerkOrgId)) {
		return c.json(
			{
				error: "invalid_request",
				error_description:
					"clerkOrgId is required: the permanent Clerk org ID (org_ followed by alphanumerics)",
			},
			400,
		);
	}
	const orchestrators = orchestratorsRaw
		.map((row) => {
			if (row && typeof row === "object" && "name" in row) {
				const name = (row as { name: unknown }).name;
				return typeof name === "string" ? { name } : null;
			}
			return null;
		})
		.filter((row): row is { name: string } => row !== null);
	const scopes = Array.isArray(body.scopes)
		? (body.scopes as unknown[]).filter(
				(s): s is string => typeof s === "string",
			)
		: undefined;
	try {
		const result = await internalClient().mutation(
			// biome-ignore lint/suspicious/noExplicitAny: Convex string API
			"oauth:provisionOrganizationAsService" as any,
			// No secret argument: the backend authorises this call from the service-account
			// identity internalClient() carries, never from a secret in the argument.
			{
				clerkOrgSlug,
				clerkOrgId,
				displayName,
				orchestrators,
				scopes,
			},
		);
		return c.json(result, result.replay ? 200 : 201);
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		console.error("[admin] provisionOrganization failed:", message);
		const status = message.includes("Unauthorized") ? 401 : 400;
		return c.json({ error: "provision_failed", detail: message }, status);
	}
});

// GET /admin/oauth/clients  — list (no secrets)
admin.get("/oauth/clients", async (c) => {
	const rows = await internalClient().query(
		// biome-ignore lint/suspicious/noExplicitAny: Convex string API
		"oauth:listClients" as any,
		{},
	);
	return c.json({ clients: rows });
});

// DELETE /admin/oauth/clients/:clientId  — revoke client + all its tokens
admin.delete("/oauth/clients/:clientId", async (c) => {
	const clientId = c.req.param("clientId");
	try {
		const result = await internalClient().mutation(
			// biome-ignore lint/suspicious/noExplicitAny: Convex string API
			"oauth:deleteClient" as any,
			{ clientId },
		);
		return c.json(result);
	} catch (err: unknown) {
		const detail = convexFailureText(err);
		return c.json(
			{ error: "server_error", detail: safeFailureDetail(detail) },
			500,
		);
		return c.json({ error: "server_error", detail }, 500);
	}
});

// POST /admin/oauth/seed-profiles — idempotent; safe to re-run after deploy
admin.post("/oauth/seed-profiles", async (c) => {
	const created = await internalClient().mutation(
		// biome-ignore lint/suspicious/noExplicitAny: Convex string API
		"oauth:seedDefaultProfiles" as any,
		{},
	);
	return c.json({ created });
});

// ─────────────────────────────────────────────────────────────────────────────
// S2.2 D5 — PATCH /admin/scope-profiles/:id
//
// HTTP wrapper around Convex mutation `oauth:patchScopeProfileEmergency`
// (S1.2-mutation + S2.1 cascade + audit log).
//
// Auth: BEARER_SECRET_MASTER via masterOnlyMiddleware (already mounted on
// the `admin` Hono sub-app). The mutation itself does a second constant-time
// master-token check via `requireMasterAuth` at the Convex layer.
//
// Body schema:
//   {
//     rename?:                  string,
//     fromAllowList?:           string[],
//     namespaceReadPrefixes?:   string[],
//     namespaceWritePrefixes?:  string[],
//     cascadeRevokeTokens:      boolean,   // REQUIRED
//     reason:                   string,    // REQUIRED, Convex enforces ≥40
//   }
//
// Response (200):
//   { patchedProfileId, cascadeRevokedCount, clientsRetargeted, auditLogId }
//
// Error mapping (Convex throw → HTTP status):
//   "profile not found" → 404
//   "D4 violation"      → 400
//   "reason must be"    → 400  (reason length guard)
//   anything else       → 500
// ─────────────────────────────────────────────────────────────────────────────
admin.patch("/scope-profiles/:id", async (c) => {
	const profileId = c.req.param("id");
	if (!profileId) {
		return c.json({ error: "invalid_request", detail: "missing :id" }, 400);
	}

	let body: Record<string, unknown> = {};
	try {
		body = await c.req.json();
	} catch {
		return c.json(
			{ error: "invalid_request", detail: "body must be valid JSON" },
			400,
		);
	}

	// Required: cascadeRevokeTokens (boolean), reason (string)
	if (typeof body.cascadeRevokeTokens !== "boolean") {
		return c.json(
			{
				error: "invalid_request",
				detail: "cascadeRevokeTokens (boolean) is required",
			},
			400,
		);
	}
	if (typeof body.reason !== "string" || body.reason.length === 0) {
		return c.json(
			{ error: "invalid_request", detail: "reason (string) is required" },
			400,
		);
	}

	// Optional fields — typed coercion / validation
	const mutationArgs: Record<string, unknown> = {
		profileId,
		cascadeRevokeTokens: body.cascadeRevokeTokens,
		reason: body.reason,
	};
	if (body.rename !== undefined) {
		if (typeof body.rename !== "string") {
			return c.json(
				{ error: "invalid_request", detail: "rename must be a string" },
				400,
			);
		}
		mutationArgs.rename = body.rename;
	}
	for (const key of [
		"fromAllowList",
		"namespaceReadPrefixes",
		"namespaceWritePrefixes",
	] as const) {
		const v = body[key];
		if (v !== undefined) {
			if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
				return c.json(
					{ error: "invalid_request", detail: `${key} must be string[]` },
					400,
				);
			}
			mutationArgs[key] = v;
		}
	}

	try {
		const result = await internalClient().mutation(
			// biome-ignore lint/suspicious/noExplicitAny: Convex string API
			"oauth:patchScopeProfileEmergency" as any,
			mutationArgs,
		);
		return c.json(result as Record<string, unknown>, 200);
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		// Map known Convex throws to HTTP status
		if (/profile not found/i.test(message)) {
			return c.json({ error: "not_found", detail: message }, 404);
		}
		if (/D4 violation/i.test(message)) {
			return c.json({ error: "D4 violation", detail: message }, 400);
		}
		if (/reason must be at least/i.test(message)) {
			return c.json({ error: "invalid_request", detail: message }, 400);
		}
		console.error("[admin] patchScopeProfileEmergency failed:", message);
		return c.json(
			{ error: "server_error", detail: safeFailureDetail(message) },
			500,
		);
	}
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /admin/oauth/access-tokens — direct mint (bypass full OAuth flow)
//
// Wraps Convex mutation `oauth:createAccessToken` so operators with the
// master bearer can mint a scoped access token in a single call without
// running the DCR → /authorize → /token dance.
//
// Use case: provisioning isolated test workspaces for manual cross-tenant
// e2e verification, or onboarding a paying user when the dashboard does
// not yet exist (cloud-launch-v1 close-out window).
//
// Auth: BEARER_SECRET_MASTER via masterOnlyMiddleware (mounted on /admin).
//
// Body schema:
//   {
//     scopeProfile:              string,   // REQUIRED — must exist in oauth_scope_profiles
//     userId:                    string,   // REQUIRED — caller-supplied user identifier
//     clientId?:                 string,   // optional — defaults to "admin-mint:<random>"
//     scopes?:                   string[], // optional — defaults to ["mcp:full"]
//     fromAllowList?:            string[], // optional — defaults to profile.fromAllowList
//     namespaceReadPrefixes?:    string[], // optional — defaults to profile.namespaceReadPrefixes
//     namespaceWritePrefixes?:   string[], // optional — defaults to profile.namespaceWritePrefixes
//     expiresInSec?:             number,   // optional — defaults to 86400 (24h), max 30d
//   }
//
// Response (201):
//   {
//     access_token:            <raw token, 64 hex chars — returned ONCE, never again>,
//     token_type:              "Bearer",
//     expires_at:              <unix ms>,
//     expires_in:              <seconds>,
//     clientId:                <effective>,
//     userId:                  <effective>,
//     scopes:                  <effective array>,
//     scopeProfile:            <effective>,
//     fromAllowList:           <effective array>,
//     namespaceReadPrefixes:   <effective array>,
//     namespaceWritePrefixes:  <effective array>
//   }
// ─────────────────────────────────────────────────────────────────────────────
admin.post("/oauth/access-tokens", async (c) => {
	let body: Record<string, unknown> = {};
	try {
		body = await c.req.json();
	} catch {
		return c.json(
			{ error: "invalid_request", detail: "body must be valid JSON" },
			400,
		);
	}

	const scopeProfileArg =
		typeof body.scopeProfile === "string" ? body.scopeProfile : null;
	const userId = typeof body.userId === "string" ? body.userId : null;
	if (!scopeProfileArg || !userId) {
		return c.json(
			{
				error: "invalid_request",
				detail: "scopeProfile and userId are required",
			},
			400,
		);
	}

	const loadedProfile = await loadScopeProfile(scopeProfileArg);
	if (!loadedProfile) {
		return c.json(
			{ error: "invalid_scope_profile", scopeProfile: scopeProfileArg },
			400,
		);
	}
	const profile: ScopeProfile = loadedProfile;

	const clientId =
		typeof body.clientId === "string"
			? body.clientId
			: `admin-mint:${crypto.randomUUID()}`;
	const scopes = Array.isArray(body.scopes)
		? ((body.scopes as unknown[]).filter(
				(x) => typeof x === "string",
			) as string[])
		: ["mcp:full"];

	const arrayOrProfile = (
		key: "fromAllowList" | "namespaceReadPrefixes" | "namespaceWritePrefixes",
	): string[] => {
		const v = body[key];
		if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
			return v as string[];
		}
		return profile[key];
	};
	const fromAllowList = arrayOrProfile("fromAllowList");
	const namespaceReadPrefixes = arrayOrProfile("namespaceReadPrefixes");
	const namespaceWritePrefixes = arrayOrProfile("namespaceWritePrefixes");

	const expiresInSecRaw =
		typeof body.expiresInSec === "number" ? body.expiresInSec : 86400;
	const MAX_EXPIRES_IN_SEC = 30 * 86400;
	if (expiresInSecRaw <= 0 || expiresInSecRaw > MAX_EXPIRES_IN_SEC) {
		return c.json(
			{
				error: "invalid_request",
				detail: `expiresInSec must be in (0, ${MAX_EXPIRES_IN_SEC}]`,
			},
			400,
		);
	}
	const expiresAt = Date.now() + expiresInSecRaw * 1000;

	const accessToken = randomOpaqueToken();
	const tokenHash = await sha256Hex(accessToken);

	try {
		await internalClient().mutation(
			// biome-ignore lint/suspicious/noExplicitAny: Convex string API
			"oauth:createAccessToken" as any,
			{
				tokenHash,
				clientId,
				userId,
				scopes,
				scopeProfile: scopeProfileArg,
				fromAllowList,
				namespaceReadPrefixes,
				namespaceWritePrefixes,
				expiresAt,
				clerkOrgSlug: profile.clerkOrgSlug,
			},
		);
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		console.error("[admin] createAccessToken failed:", message);
		return c.json(
			{ error: "server_error", detail: safeFailureDetail(message) },
			500,
		);
	}

	return c.json(
		{
			access_token: accessToken,
			token_type: "Bearer",
			expires_at: expiresAt,
			expires_in: expiresInSecRaw,
			clientId,
			userId,
			scopes,
			scopeProfile: scopeProfileArg,
			fromAllowList,
			namespaceReadPrefixes,
			namespaceWritePrefixes,
		},
		201,
	);
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /admin/oauth/clients/:clientId/patch-scope
//
// Wraps Convex mutation `oauth:patchClientScopeAndRefreshTokens`. Re-targets
// the client to a new scope_profile and propagates the new
// `fromAllowList` + namespace prefixes into every live access token row
// for that clientId WITHOUT revoking refresh tokens — the bearer the
// operator already pasted into their MCP host keeps working, immediately
// gaining the new profile's allow list. Eliminates the customer
// re-paste step that profile rotation would otherwise force.
//
// Auth: BEARER_SECRET_MASTER via masterOnlyMiddleware.
//
// Body schema: { newScopeProfile: string, reason: string (≥20 chars) }
//
// Response (200): {
//   clientPatched, previousScopeProfile, newScopeProfile,
//   accessTokensRefreshed, auditLogId
// }
//
// Error mapping (Convex throw → HTTP status):
//   "client not found"      → 404
//   "client is revoked"     → 410 (Gone — re-mint required)
//   "scope_profile not found" → 400
//   "reason must be at least 20" → 400
//   anything else           → 500
// ─────────────────────────────────────────────────────────────────────────────
admin.post("/oauth/clients/:clientId/patch-scope", async (c) => {
	const clientId = c.req.param("clientId");
	if (!clientId) {
		return c.json(
			{ error: "invalid_request", detail: "missing :clientId" },
			400,
		);
	}

	let body: Record<string, unknown> = {};
	try {
		body = await c.req.json();
	} catch {
		return c.json(
			{ error: "invalid_request", detail: "body must be valid JSON" },
			400,
		);
	}

	const newScopeProfile =
		typeof body.newScopeProfile === "string" ? body.newScopeProfile : null;
	const reason = typeof body.reason === "string" ? body.reason : null;
	if (!newScopeProfile || !reason) {
		return c.json(
			{
				error: "invalid_request",
				detail: "newScopeProfile and reason are required",
			},
			400,
		);
	}

	try {
		const result = await internalClient().mutation(
			// biome-ignore lint/suspicious/noExplicitAny: Convex string API
			"oauth:patchClientScopeAndRefreshTokens" as any,
			{
				clientId,
				newScopeProfile,
				reason,
			},
		);
		return c.json(result as Record<string, unknown>, 200);
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		if (/client not found/i.test(message)) {
			return c.json({ error: "not_found", detail: message }, 404);
		}
		if (/client is revoked/i.test(message)) {
			return c.json({ error: "gone", detail: message }, 410);
		}
		if (/scope_profile not found/i.test(message)) {
			return c.json({ error: "invalid_scope_profile", detail: message }, 400);
		}
		if (/reason must be at least/i.test(message)) {
			return c.json({ error: "invalid_request", detail: message }, 400);
		}
		console.error("[admin] patchClientScopeAndRefreshTokens failed:", message);
		return c.json(
			{ error: "server_error", detail: safeFailureDetail(message) },
			500,
		);
	}
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /admin/oauth/clients/:clientId/revoke-access-tokens-only
//
// Wraps Convex mutation `oauth:revokeAccessTokensOnly`. Force-rotates every
// live access token for the client by setting `revokedAt`, while leaving
// refresh tokens untouched. The next API call from the connector hits 401
// → connector silently runs the OAuth refresh-flow → fresh access token
// minted from the current client scope_profile + catalog. Combined with
// `patchClientScopeAndRefreshTokens` (which retargeted
// refresh_tokens.scopeProfile in commit 40413bd) the next mint observes
// the new profile end-to-end with zero customer re-paste.
//
// Auth: BEARER_SECRET_MASTER via masterOnlyMiddleware.
//
// Body schema: { reason: string (≥20 chars) }
// Response (200): { clientId, accessTokensRevoked, refreshTokensPreserved }
// ─────────────────────────────────────────────────────────────────────────────
admin.post("/oauth/clients/:clientId/revoke-access-tokens-only", async (c) => {
	const clientId = c.req.param("clientId");
	if (!clientId) {
		return c.json(
			{ error: "invalid_request", detail: "missing :clientId" },
			400,
		);
	}

	let body: Record<string, unknown> = {};
	try {
		body = await c.req.json();
	} catch {
		return c.json(
			{ error: "invalid_request", detail: "body must be valid JSON" },
			400,
		);
	}
	const reason = typeof body.reason === "string" ? body.reason : null;
	if (!reason) {
		return c.json(
			{ error: "invalid_request", detail: "reason is required" },
			400,
		);
	}

	try {
		const result = await internalClient().mutation(
			// biome-ignore lint/suspicious/noExplicitAny: Convex string API
			"oauth:revokeAccessTokensOnly" as any,
			{ clientId, reason },
		);
		return c.json(result as Record<string, unknown>, 200);
	} catch (err: unknown) {
		const message = convexFailureText(err);
		if (/^CLIENT_NOT_FOUND|client not found/i.test(message)) {
			return c.json({ error: "not_found", detail: message }, 404);
		}
		if (/^REASON_TOO_SHORT|reason must be at least/i.test(message)) {
			return c.json({ error: "invalid_request", detail: message }, 400);
		}
		console.error("[admin] revokeAccessTokensOnly failed:", message);
		return c.json(
			{ error: "server_error", detail: safeFailureDetail(message) },
			500,
		);
	}
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /admin/oauth/access-tokens/:tokenId/revoke
//
// Wraps Convex mutation `oauth:revokeAccessTokensOnly` in its `tokenId` form: revokes ONE access token
// by its row _id (sets revokedAt). The way to revoke an admin-minted token
// (`admin-mint:*` clientId), which has no oauth_clients row for the client-level
// routes to find. Idempotent.
//
// Auth: BEARER_SECRET_MASTER via masterOnlyMiddleware (mounted on /admin).
//
// Body: { reason: string (>= 20 chars) }
// Response (200): { tokenId, clientId, alreadyRevoked }
// Errors: 400 invalid body / short reason / malformed id, 404 TOKEN_NOT_FOUND,
//         500 any other failure (coded detail).
// ─────────────────────────────────────────────────────────────────────────────
admin.post("/oauth/access-tokens/:tokenId/revoke", async (c) => {
	const tokenId = c.req.param("tokenId");
	if (!tokenId) {
		return c.json(
			{ error: "invalid_request", detail: "missing :tokenId" },
			400,
		);
	}

	let body: Record<string, unknown> = {};
	try {
		body = await c.req.json();
	} catch {
		return c.json(
			{ error: "invalid_request", detail: "body must be valid JSON" },
			400,
		);
	}
	const reason = typeof body.reason === "string" ? body.reason : null;
	if (!reason) {
		return c.json(
			{ error: "invalid_request", detail: "reason is required" },
			400,
		);
	}

	try {
		const result = await internalClient().mutation(
			// biome-ignore lint/suspicious/noExplicitAny: Convex string API
			"oauth:revokeAccessTokensOnly" as any,
			{ tokenId, reason },
		);
		return c.json(result as Record<string, unknown>, 200);
	} catch (err: unknown) {
		const message = convexFailureText(err);
		if (/^TOKEN_NOT_FOUND/.test(message)) {
			return c.json({ error: "not_found", detail: message }, 404);
		}
		if (
			/^REASON_TOO_SHORT/.test(message) ||
			/not a valid oauth_access_tokens ID|^INVALID_ID/.test(message)
		) {
			return c.json({ error: "invalid_request", detail: message }, 400);
		}
		console.error("[admin] revokeAccessTokensOnly (tokenId) failed:", message);
		return c.json(
			{ error: "server_error", detail: safeFailureDetail(message) },
			500,
		);
	}
});

app.route("/admin", admin);

// ─────────────────────────────────────────────────────────────────────────────
// MCP endpoint — authenticated, stateless per-request server
// ─────────────────────────────────────────────────────────────────────────────

// A browser opening /mcp gets the public setup page (src/landingPage.ts)
// instead of a bare 401. Only a request that cannot be an MCP request lands
// here: no Authorization, no text/event-stream in Accept, Accept text/html,
// `*/*` or absent. Everything else falls through to bearerAuthMiddleware unchanged. The
// page attaches no context and reaches no backend.
app.get("/mcp", async (c, next) => {
	if (isBrowserLandingRequest(c.req.raw)) {
		let origin: string | null = null;
		try {
			origin = resolveIssuer(c.req.raw);
		} catch {
			origin = null;
		}
		// No resolvable origin: the request goes on to the bearer gate as before.
		if (origin !== null) return landingPageResponse(origin);
	}
	await next();
});

app.all("/mcp", bearerAuthMiddleware(), async (c) => {
	const tenant = c.get("tenant");
	const oauthCtx = c.get("oauthContext");

	// S-24: per-caller rate guard. Answered as HTTP 429 + Retry-After, not a
	// JSON-RPC error: it applies before any MCP layer runs (so it needs no
	// request id), and every HTTP client and proxy already understands it.
	const retryAfter = consumeToolRate(
		toolRateKey(
			oauthCtx,
			clientIpForRateLimit((n) => c.req.header(n)),
		),
	);
	if (retryAfter !== null) {
		c.header("Retry-After", String(retryAfter));
		return c.json(
			{
				error: "RATE_LIMITED",
				code: "RATE_LIMITED",
				message: "Too many requests for this caller; retry later.",
				retry_after: retryAfter,
			},
			429,
		);
	}

	// Per-request Convex client bound to the resolved deployment, carrying
	// the IDENTITY matching how this caller authenticated — never a plain,
	// identity-less client. Fixes the P0 regression where every /mcp call
	// (fleet AND legitimate external clients) reached Convex with
	// ctx.auth.getUserIdentity() === null after #1156 removed the
	// allowNoIdentityMaster fail-open carve-out (which had been the actual
	// cross-tenant security hole). See selectConvexClientForRequest's doc
	// comment (authenticatedConvexClient.ts) for the full identity-selection
	// rationale per auth path.
	const convex = selectConvexClientForRequest(tenant.convexUrl, oauthCtx);

	// The icons serverInfo declares live on the origin this caller used.
	let iconOrigin: string | null = null;
	try {
		iconOrigin = resolveIssuer(c.req.raw);
	} catch {
		iconOrigin = null;
	}

	// Fresh McpServer per request — stateless, no session leakage. The factory
	// closes over THIS request's verified caller (oauthCtx) and its Convex
	// client, so an instance never serves anyone else.
	const buildServer = (): McpServer =>
		buildMcpServer(convex, oauthCtx, iconOrigin);

	// createMcpHandler (@modelcontextprotocol/server) serves BOTH protocol eras
	// from the one factory: a 2026-07-28 request (per-request `_meta` envelope,
	// `server/discover`) on the modern leg, and a 2025-era request (`initialize`,
	// then plain JSON-RPC) through its default `legacy: "stateless"` leg — the
	// same stateless streamable-HTTP serving this route did before. The handler
	// is per request because the factory is: it carries this caller only.
	return createMcpHandler(buildServer).fetch(c.req.raw);
});

// ─────────────────────────────────────────────────────────────────────────────
// Start
// ─────────────────────────────────────────────────────────────────────────────

const PORT = Number(setting("PORT"));
const HOSTNAME = "0.0.0.0";

// Bootstrap is gated so tests can `import { app }` without binding a socket.
// VP_TEST_MODE=1 short-circuits the listener (vitest sets this in setup).
if (setting("VP_TEST_MODE") !== "1") {
	// BOOT CHECK -- before a socket is bound. Refuse to serve against a Convex
	// backend that lacks a function this build calls (2026-10-12 incident: the
	// MCP deployed ahead of Convex prod). On refusal this exits non-zero without
	// listening, so Railway's healthcheck fails the new deployment and the
	// previous one keeps serving. See src/backendContract.ts.
	const settingsCheck = validateSettings();
	if (!settingsCheck.ok) {
		// S-37: one refusal naming every problem, never a value.
		console.error(settingsCheck.message);
		process.exit(1);
	}
	await bootCheckOrExit(internalClient(), { label: "http" });

	// Explicit Bun.serve() — does not rely on default-export auto-detection,
	// which can fail when started via `bun run <file>` (vs `bun <file>`).
	// @ts-expect-error — Bun global available at runtime on Railway
	const server = Bun.serve({
		port: PORT,
		hostname: HOSTNAME,
		fetch: app.fetch,
	});

	console.log(
		`[vantage-peers-mcp] HTTP transport listening on port ${server.port}`,
	);
	console.log(`[vantage-peers-mcp] Health: /health`);
	console.log(`[vantage-peers-mcp] MCP:    /mcp`);
}
