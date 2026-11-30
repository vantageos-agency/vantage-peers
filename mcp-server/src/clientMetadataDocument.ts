/**
 * Client ID Metadata Documents (CIMD) — the client_id is an https URL and the
 * document at that URL is the client's registration.
 *
 * Spec: MCP authorization 2025-11-25 ("Client ID Metadata Documents") and
 * draft-ietf-oauth-client-id-metadata-document-00. Clauses implemented here:
 *
 *   draft §3   "Client identifier URLs MUST have an "https" scheme, MUST contain
 *              a path component, MUST NOT contain single-dot or double-dot path
 *              segments, MUST NOT contain a fragment component and MUST NOT
 *              contain a username or password."
 *   draft §4.1 "The client metadata document MUST contain a client_id property
 *              whose value MUST match the URL of the document using simple
 *              string comparison."
 *   draft §4.1 "the token_endpoint_auth_method property MUST NOT include
 *              client_secret_post, client_secret_basic, client_secret_jwt, or
 *              any other method based around a shared symmetric secret." and
 *              "the client_secret and client_secret_expires_at properties MUST
 *              NOT be used". Narrowed here to what the draft allows an AS to
 *              do: token_endpoint_auth_method MUST be "none" (public client).
 *   draft §4.3 "If fetching the metadata document fails, the authorization
 *              server SHOULD abort the authorization request."
 *   draft §4.4 "MUST NOT cache error responses ... MUST NOT cache documents
 *              which are invalid or malformed."
 *   draft §4.5 / RFC 9700: the redirect URI in a request is an exact match of a
 *              registered redirect URI.
 *   draft §6.5 "Authorization Servers SHOULD avoid fetching any URLs using
 *              private or loopback addresses".
 *   draft §6.6 "The recommended maximum response size for client metadata
 *              documents is 5 kilobytes."
 *   MCP        "MUST validate redirect URIs presented in an authorization
 *              request against those in the metadata document"; "MUST validate
 *              the document structure is valid JSON and contains required
 *              fields".
 *
 * AUTHORITY: the document is an anonymously registered object. It names a
 * client, its display name and the redirect URIs it may use; it grants
 * NOTHING. The rights of a token minted for a CIMD client come from the
 * authenticated person and the organisation mapping, exactly as for every
 * other client (.claude/rules/authority-attached-to-anonymous-object.md).
 *
 * SSRF: the URL comes from an unauthenticated caller and this server fetches
 * it. Controls, each pinned by test/cimd-resolver.test.ts: https only on the
 * default port; no userinfo, fragment, dot segments or IP-literal host; DNS is
 * resolved HERE, every returned address must be public, and the socket is
 * opened to that very address (the hostname is never resolved a second time,
 * so there is no rebinding window); the TLS certificate is checked against the
 * hostname; no redirect is followed; the body is capped; the whole exchange
 * has a time budget; the Content-Type must be JSON; the number of fetches in
 * flight is bounded.
 */

import net from "node:net";
import { getDomain } from "tldts";
import {
	ipv6Groups,
	isBlockedAddress,
	type PinnedRequest,
	type PinnedResponse,
	PinnedRefusal,
	pinnedExchange,
	pinnedHttpsRequest,
	pinnedResolveHost,
} from "./pinnedRequest.js";

// The address policy and the transport moved to ./pinnedRequest.ts, shared with
// the MCP Events webhook sender. Re-exported so this module's surface is unchanged.
export { isBlockedAddress };
export type { PinnedRequest, PinnedResponse };

/** This resolver's name for a refusal; the core's class, kept under its old name. */
const Refused = PinnedRefusal;

/** Largest document accepted (draft §6.6 recommends 5 kilobytes). */
export const CIMD_MAX_BYTES = 5 * 1024;
/** Time budget for DNS + connect + TLS + the whole body. */
export const CIMD_TIMEOUT_MS = 3000;
/** Cache lifetime when the server gives no cache header, and the ceiling for any header. */
export const CIMD_DEFAULT_TTL_MS = 5 * 60 * 1000;
export const CIMD_MAX_TTL_MS = 60 * 60 * 1000;
/**
 * How long past its TTL a cached document may still be served to a REFRESH when
 * a fresh fetch is refused by load or fails in a way that may pass: a client the
 * server already knows is never refused by someone else's flood. Bounded; a
 * document that is now WRONG is never served stale.
 */
export const CIMD_STALE_MS = 60 * 60 * 1000;
/** Bound on cached documents and on fetches running at once. */
export const CIMD_CACHE_MAX_ENTRIES = 256;
/**
 * The fetch slots, split between the three paths that resolve a document. A
 * pool is its own: a path never borrows from another, so a flood of one cannot
 * starve the others. `refresh` (a person's existing connection) is the one the
 * others can never take; `token` is a code exchange for a NEW connection.
 */
export const CIMD_POOL = { authorize: 8, token: 8, refresh: 2 } as const;
export const CIMD_MAX_IN_FLIGHT =
	CIMD_POOL.authorize + CIMD_POOL.token + CIMD_POOL.refresh;
/** Fetches one source may have in flight at once, per path. */
export const CIMD_PER_SOURCE_IN_FLIGHT = 2;
/**
 * Fetches in flight at once toward one registrable domain (approximated by the
 * last two labels of the host), whoever asks: many sources pointed at one
 * hanging domain cannot hold the pools.
 */
export const CIMD_PER_DOMAIN_IN_FLIGHT = 2;
/** Network fetches one source address may start per window (cache hits are free). */
export const CIMD_PER_SOURCE_LIMIT = 10;
export const CIMD_PER_SOURCE_WINDOW_MS = 60 * 1000;
const CIMD_SOURCE_BUCKETS_MAX = 4096;
/** A client_id longer than this is refused before any parsing. */
export const CIMD_MAX_CLIENT_ID_LENGTH = 512;
/**
 * After a fetch of a client_id URL timed out on /authorize or /token, that exact
 * URL answers `cooling-down` (503, no fetch) for this long, so a hanging document
 * cannot keep a slot of the pool busy by being asked again. The key is the URL,
 * never its domain: a third party who owns another host of the same registrable
 * domain cannot arm it against a victim. A refresh neither arms it nor is refused
 * by it. The pool guard across URLs of one domain stays CIMD_PER_DOMAIN_IN_FLIGHT.
 */
export const CIMD_TIMEOUT_COOLDOWN_MS = 30 * 1000;
const CIMD_COOLDOWNS_MAX = 1024;
/**
 * Fetches in flight at once from one source PREFIX (IPv4 /24, IPv6 /48) per
 * path, so rotating addresses inside a prefix cannot fill a pool. The `unknown`
 * source (no address header) is not bounded by it: it has the per-source bound.
 */
export const CIMD_PER_PREFIX_IN_FLIGHT = 3;
/**
 * A source PREFIX that timed out CIMD_SUSPECT_TIMEOUTS times within
 * CIMD_SUSPECT_MS on /authorize or /token is SUSPECT for the same time. All
 * suspect prefixes together may hold at most CIMD_SUSPECT_LANE slot of a pool.
 * One timeout marks nothing (a shared address with one slow document is not
 * squeezed) and `unknown` is never marked. The key is the source prefix, never a
 * domain or a URL: a stranger can only demote its own prefix, so it cannot cool a
 * victim down. A refresh is never held back.
 *
 * Attack cost with pools of 8 (a fetch is at most 5 KB and 3 s): a prefix holds
 * at most 3 slots, so filling 7 non-lane slots takes 3 prefixes at once, and
 * keeping them filled takes 3 FRESH prefixes per 3 s timeout (a prefix is
 * lane-limited for 60 s after its second timeout), about 60 distinct /24 (or
 * /48) a minute, against 1 address under the first design. Residual, stated: an
 * attacker holding that many prefixes (an IPv6 /32 has 65,536 /48) still wins,
 * and 3 fresh prefixes hanging at the very same instant block a fresh victim
 * for one timeout (3 s). Pools are per process.
 */
export const CIMD_SUSPECT_MS = 60 * 1000;
export const CIMD_SUSPECT_TIMEOUTS = 2;
export const CIMD_SUSPECT_LANE = 1;
const CIMD_SUSPECTS_MAX = 4096;
const MAX_REDIRECT_URIS = 20;
const MAX_NAME_LENGTH = 100;

export type ClientMetadata = {
	clientId: string;
	/** Display name, sanitised and suffixed with the client_id host (draft §6.4). */
	clientName: string;
	redirectUris: string[];
};

export type ResolveResult =
	| { ok: true; client: ClientMetadata }
	| { ok: false; reason: string; retryable: boolean };

export type FetchDeps = {
	resolveHost(hostname: string): Promise<{ address: string; family: number }[]>;
	get(req: PinnedRequest): Promise<PinnedResponse>;
	now(): number;
	timeoutMs: number;
	maxBytes: number;
	perSourceLimit: number;
};

export type ResolveOptions = {
	/** Who asked (the caller's address); the per-source fetch limit is keyed on it. */
	source?: string;
	/**
	 * A refresh only: the connection (refresh-token digest). One connection has at
	 * most one fetch in flight.
	 */
	connection?: string;
	/**
	 * A refresh only: the person (the userId of the refresh-token record). One
	 * person has at most one refresh fetch in flight, over all their connections.
	 */
	person?: string;
	/** Which pool the fetch draws from; `authorize` is the default. */
	purpose?: "authorize" | "token" | "refresh";
};

// ─────────────────────────────────────────────────────────────────────────────
// URL shape (draft §3)
// ─────────────────────────────────────────────────────────────────────────────

/** True when a client_id is URL-shaped, i.e. an http(s) URL rather than an opaque registered id. */
export function isClientMetadataUrl(clientId: string): boolean {
	return /^https?:\/\//i.test(clientId);
}

export function parseClientMetadataUrl(
	clientId: string,
): { ok: true; url: URL } | { ok: false; reason: string } {
	const refuse = (reason: string) => ({ ok: false as const, reason });
	if (clientId.length > CIMD_MAX_CLIENT_ID_LENGTH)
		return refuse("client-id-too-long");
	if (!/^https:\/\//.test(clientId)) return refuse("scheme-not-https");
	// The checks on the raw string come first: the URL parser would silently
	// rewrite a default port, a dot segment or an empty fragment away.
	if (clientId.includes("#")) return refuse("fragment-forbidden");
	const rest = clientId.slice("https://".length);
	const authority = rest.split(/[/?]/)[0];
	if (authority.includes("@")) return refuse("userinfo-forbidden");
	if (/:\d*$/.test(authority) && !authority.endsWith("]"))
		return refuse("port-forbidden");
	const rawPath = rest.slice(authority.length).split("?")[0];
	if (rawPath.split("/").some((s) => s === "." || s === ".."))
		return refuse("dot-segments-forbidden");
	let url: URL;
	try {
		url = new URL(clientId);
	} catch {
		return refuse("invalid-client-id-url");
	}
	if (url.href !== clientId) return refuse("client-id-not-canonical");
	if (url.pathname === "/" || url.pathname === "")
		return refuse("path-required");
	// "localhost." and "intranet." are the same names with a root dot.
	const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
	if (net.isIP(host)) return refuse("ip-literal-host-forbidden");
	if (
		!host.includes(".") ||
		host === "localhost" ||
		host.endsWith(".localhost")
	)
		return refuse("host-not-public");
	// A real hostname: every label is LDH (letters, digits, hyphens, none at an
	// end; punycode `xn--` labels are LDH), none is empty. One root dot is
	// allowed at the end. An empty label is how `x1..a.example` and
	// `x2..a.example` would be two keys for one site.
	const labels = url.hostname
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "")
		.split(".");
	if (!labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l)))
		return refuse("host-label-invalid");
	// The host must have a registrable domain: the per-domain bound keys on it.
	if (domainKeyOf(host) === null) return refuse("domain-unresolvable");
	return { ok: true, url };
}

// ─────────────────────────────────────────────────────────────────────────────
// Document validation (draft §4.1, MCP "Implementation Requirements")
// ─────────────────────────────────────────────────────────────────────────────

const FORBIDDEN_REDIRECT_SCHEMES = new Set([
	"javascript:",
	"data:",
	"file:",
	"vbscript:",
	"blob:",
	"about:",
]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function validRedirectUri(uri: unknown): uri is string {
	if (typeof uri !== "string" || uri.length === 0 || uri.length > 2048)
		return false;
	if (uri.includes("*") || uri.includes("#")) return false;
	let u: URL;
	try {
		u = new URL(uri);
	} catch {
		return false;
	}
	if (FORBIDDEN_REDIRECT_SCHEMES.has(u.protocol)) return false;
	if (u.username || u.password) return false;
	if (u.protocol === "http:") return LOOPBACK_HOSTS.has(u.hostname);
	return true;
}

function sanitiseName(raw: unknown): string {
	if (typeof raw !== "string") return "";
	// Compatibility forms are folded (NFKC) so a full-width or ligature
	// look-alike is shown as the plain text it imitates; no-break and
	// typographic spaces become one ASCII space. Then format characters
	// (\p{Cf}: bidi overrides U+202A-202E, isolates U+2066-2069, zero-width
	// U+200B-200F, BOM U+FEFF) and the line/paragraph separators U+2028-2029 are
	// REMOVED: they reorder or hide text on the consent screen. Control and
	// markup characters become spaces.
	const folded = raw
		.normalize("NFKC")
		.replace(/[\u00A0\u2000-\u200A]/g, " ")
		.replace(/[\p{Cf}\u2028\u2029]/gu, "");
	let out = "";
	for (const ch of folded) {
		const code = ch.codePointAt(0) ?? 0;
		out += code < 0x20 || code === 0x7f || "<>\"'`&".includes(ch) ? " " : ch;
	}
	return out.replace(/\s+/g, " ").trim().slice(0, MAX_NAME_LENGTH);
}

function validateDocument(
	clientId: string,
	hostname: string,
	json: unknown,
): ResolveResult {
	const refuse = (reason: string): ResolveResult => ({
		ok: false,
		reason,
		retryable: false,
	});
	if (typeof json !== "object" || json === null || Array.isArray(json))
		return refuse("invalid-document");
	const doc = json as Record<string, unknown>;
	if (doc.client_id !== clientId) return refuse("client-id-mismatch");
	if ("client_secret" in doc || "client_secret_expires_at" in doc)
		return refuse("client-secret-forbidden");
	if (doc.token_endpoint_auth_method !== "none")
		return refuse("token-endpoint-auth-method-must-be-none");
	const uris = doc.redirect_uris;
	if (!Array.isArray(uris) || uris.length === 0)
		return refuse("redirect-uris-missing");
	if (uris.length > MAX_REDIRECT_URIS) return refuse("redirect-uris-too-many");
	if (!uris.every(validRedirectUri)) return refuse("redirect-uri-invalid");
	const name = sanitiseName(doc.client_name);
	return {
		ok: true,
		client: {
			clientId,
			clientName: name ? `${name} (${hostname})` : hostname,
			redirectUris: [...(uris as string[])],
		},
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Transport — the only network code in this file
// ─────────────────────────────────────────────────────────────────────────────

const realDeps: FetchDeps = {
	resolveHost: pinnedResolveHost,
	get: pinnedHttpsRequest,
	now: () => Date.now(),
	timeoutMs: CIMD_TIMEOUT_MS,
	maxBytes: CIMD_MAX_BYTES,
	perSourceLimit: CIMD_PER_SOURCE_LIMIT,
};

let deps: FetchDeps = realDeps;
const cache = new Map<string, { client: ClientMetadata; expiresAt: number }>();
const sourceBuckets = new Map<string, { count: number; resetAt: number }>();

/** Test seam: replaces the network pieces (and empties the cache); `null` restores the real ones. */
export function _setClientMetadataDepsForTest(
	d: Partial<FetchDeps> | null,
): void {
	deps = d ? { ...realDeps, ...d } : realDeps;
	cache.clear();
	sourceBuckets.clear();
	inFlightByPool.authorize = 0;
	inFlightByPool.token = 0;
	inFlightByPool.refresh = 0;
	inFlightBySource.clear();
	inFlightByDomain.clear();
	inFlightByConnection.clear();
	inFlightByPerson.clear();
	sharedFetch.clear();
	cooldownUntil.clear();
	suspectUntil.clear();
	suspectHits.clear();
	inFlightByPrefix.clear();
	suspectInFlight.authorize = 0;
	suspectInFlight.token = 0;
}

/**
 * The key the per-source limits use. IPv4: the full address. IPv6: the /64
 * prefix, because one subscriber holds a whole /64 and can rotate the rest of
 * the address on every request. A mapped IPv4 (::ffff:a.b.c.d) is that IPv4.
 */
export function sourceKeyOf(address: string): string {
	const bare = address.split("%")[0].trim();
	if (net.isIPv4(bare)) return bare;
	if (net.isIPv6(bare)) {
		const g = ipv6Groups(bare);
		if (!g) return bare;
		if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff)
			return `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
		return `${g
			.slice(0, 4)
			.map((x) => x.toString(16))
			.join(":")}::/64`;
	}
	return bare;
}

/**
 * The key of the per-domain bound: the registrable domain (eTLD+1) from the
 * Public Suffix List, private suffixes included, so `evil.vercel.app` and
 * `victim.vercel.app` are different keys while `a.one.com` and `b.one.com` are
 * one. A trailing dot is stripped first (`a.one.com.` is `a.one.com`). A host
 * with no registrable domain (a public suffix, or one that does not parse) has
 * NO key: `null`, never the whole host, which a caller could forge by varying
 * the host. parseClientMetadataUrl refuses such a host, so a fetch never sees it.
 */
export function domainKeyOf(hostname: string): string | null {
	const host = hostname.toLowerCase().replace(/\.+$/, "");
	return getDomain(host, { allowPrivateDomains: true });
}

/** Counts one fetch against `key`; false when the source has used its window's allowance. */
function takeSourceAllowance(key: string): boolean {
	const now = deps.now();
	const bucket = sourceBuckets.get(key);
	if (!bucket || bucket.resetAt <= now) {
		if (sourceBuckets.size >= CIMD_SOURCE_BUCKETS_MAX) {
			for (const [k, v] of sourceBuckets)
				if (v.resetAt <= now) sourceBuckets.delete(k);
			if (sourceBuckets.size >= CIMD_SOURCE_BUCKETS_MAX) {
				const oldest = sourceBuckets.keys().next().value;
				if (oldest !== undefined) sourceBuckets.delete(oldest);
			}
		}
		sourceBuckets.set(key, {
			count: 1,
			resetAt: now + CIMD_PER_SOURCE_WINDOW_MS,
		});
		return deps.perSourceLimit >= 1;
	}
	if (bucket.count >= deps.perSourceLimit) return false;
	bucket.count++;
	return true;
}

function ttlFromHeaders(cacheControl: string | undefined): number {
	if (!cacheControl) return CIMD_DEFAULT_TTL_MS;
	const lower = cacheControl.toLowerCase();
	if (/\b(no-store|no-cache|private)\b/.test(lower)) return 0;
	const m = lower.match(/max-age\s*=\s*(\d+)/);
	if (!m) return CIMD_DEFAULT_TTL_MS;
	return Math.min(Number(m[1]) * 1000, CIMD_MAX_TTL_MS);
}

/**
 * The cache reflects the latest SUCCESSFUL fetch. With a TTL the entry is
 * replaced; with none (`no-store`, `max-age=0`) it is DELETED, so an older copy
 * (say one that still listed a redirect URI the document dropped) can never be
 * served stale after a newer fetch superseded it.
 */
function remember(url: string, client: ClientMetadata, ttlMs: number): void {
	cache.delete(url);
	if (ttlMs <= 0) return;
	if (cache.size >= CIMD_CACHE_MAX_ENTRIES) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(url, { client, expiresAt: deps.now() + ttlMs });
}

async function fetchDocument(
	url: URL,
	clientId: string,
): Promise<ResolveResult> {
	try {
		const out = await pinnedExchange(
			{
				hostname: url.hostname,
				port: 443,
				path: `${url.pathname}${url.search}`,
			},
			{
				method: "GET",
				headers: {
					Accept: "application/json",
					"User-Agent": "VantagePeers-CIMD/1",
				},
				inspect: (res) => {
					if (res.status >= 300 && res.status < 400)
						throw new Refused("redirect-refused");
					if (res.status !== 200)
						throw new Refused("bad-status", res.status >= 500);
					const type = (res.headers["content-type"] ?? "")
						.split(";")[0]
						.trim()
						.toLowerCase();
					if (
						type !== "application/json" &&
						!(type.startsWith("application/") && type.endsWith("+json"))
					)
						throw new Refused("bad-content-type");
				},
			},
			{
				resolveHost: deps.resolveHost,
				request: deps.get,
				timeoutMs: deps.timeoutMs,
				maxBytes: deps.maxBytes,
			},
		);
		let json: unknown;
		try {
			json = JSON.parse(Buffer.from(out.body).toString("utf8"));
		} catch {
			throw new Refused("invalid-json");
		}
		const verdict = validateDocument(clientId, url.hostname, json);
		if (verdict.ok)
			remember(
				clientId,
				verdict.client,
				ttlFromHeaders(out.headers["cache-control"]),
			);
		return verdict;
	} catch (err) {
		if (err instanceof Refused)
			return {
				ok: false,
				reason:
					err.reason === "response-too-large"
						? "document-too-large"
						: err.reason,
				retryable: err.retryable,
			};
		return { ok: false, reason: "fetch-failed", retryable: true };
	}
}

/**
 * Resolves a URL-shaped client_id to its validated metadata. Never throws.
 * A refusal carries a stable reason code; invalid or failed fetches are not
 * cached (draft §4.4).
 */
const inFlightByPool: Record<"authorize" | "token" | "refresh", number> = {
	authorize: 0,
	token: 0,
	refresh: 0,
};
const inFlightBySource = new Map<string, number>();
const inFlightByDomain = new Map<string, number>();
const inFlightByConnection = new Map<string, number>();
const inFlightByPerson = new Map<string, number>();
const sharedFetch = new Map<string, Promise<ResolveResult>>();
const cooldownUntil = new Map<string, number>();
const suspectUntil = new Map<string, number>();
const suspectInFlight: Record<"authorize" | "token", number> = {
	authorize: 0,
	token: 0,
};

const suspectHits = new Map<string, { count: number; resetAt: number }>();
const inFlightByPrefix = new Map<string, number>();

/** The IPv4 /24 or IPv6 /48 an address belongs to; anything else (`unknown`) is its own key. */
export function prefixKeyOf(address: string): string {
	const bare = address.split("%")[0].trim();
	if (net.isIPv4(bare)) return `${bare.split(".").slice(0, 3).join(".")}.0/24`;
	if (net.isIPv6(bare)) {
		const g = ipv6Groups(bare);
		if (!g) return bare;
		if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff)
			return `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.0/24`;
		return `${g
			.slice(0, 3)
			.map((x) => x.toString(16))
			.join(":")}::/48`;
	}
	return bare;
}

/** Counts one timeout against `prefix`; marks it suspect at the second within the window. */
function recordTimeout(prefix: string): void {
	if (prefix === "unknown") return;
	const now = deps.now();
	if (suspectHits.size >= CIMD_SUSPECTS_MAX) {
		for (const [k, v] of suspectHits)
			if (v.resetAt <= now) suspectHits.delete(k);
		if (suspectHits.size >= CIMD_SUSPECTS_MAX) {
			const oldest = suspectHits.keys().next().value;
			if (oldest !== undefined) suspectHits.delete(oldest);
		}
	}
	const hit = suspectHits.get(prefix);
	const count = hit && hit.resetAt > now ? hit.count + 1 : 1;
	suspectHits.set(prefix, {
		count,
		resetAt: hit && hit.resetAt > now ? hit.resetAt : now + CIMD_SUSPECT_MS,
	});
	if (count < CIMD_SUSPECT_TIMEOUTS) return;
	if (suspectUntil.size >= CIMD_SUSPECTS_MAX) {
		for (const [k, until] of suspectUntil)
			if (until <= now) suspectUntil.delete(k);
		if (suspectUntil.size >= CIMD_SUSPECTS_MAX) {
			const oldest = suspectUntil.keys().next().value;
			if (oldest !== undefined) suspectUntil.delete(oldest);
		}
	}
	suspectUntil.set(prefix, now + CIMD_SUSPECT_MS);
}

function isSuspect(prefix: string): boolean {
	const until = suspectUntil.get(prefix);
	if (until === undefined) return false;
	if (until <= deps.now()) {
		suspectUntil.delete(prefix);
		return false;
	}
	return true;
}

function startCooldown(clientId: string): void {
	const now = deps.now();
	if (cooldownUntil.size >= CIMD_COOLDOWNS_MAX) {
		for (const [k, until] of cooldownUntil)
			if (until <= now) cooldownUntil.delete(k);
		if (cooldownUntil.size >= CIMD_COOLDOWNS_MAX) {
			const oldest = cooldownUntil.keys().next().value;
			if (oldest !== undefined) cooldownUntil.delete(oldest);
		}
	}
	cooldownUntil.set(clientId, now + CIMD_TIMEOUT_COOLDOWN_MS);
}

function isCoolingDown(clientId: string): boolean {
	const until = cooldownUntil.get(clientId);
	if (until === undefined) return false;
	if (until <= deps.now()) {
		cooldownUntil.delete(clientId);
		return false;
	}
	return true;
}

function bump(map: Map<string, number>, key: string, by: 1 | -1): void {
	const next = (map.get(key) ?? 0) + by;
	if (next <= 0) map.delete(key);
	else map.set(key, next);
}

export async function resolveClientMetadata(
	clientId: string,
	options: ResolveOptions = {},
): Promise<ResolveResult> {
	const parsed = parseClientMetadataUrl(clientId);
	if (!parsed.ok) return { ok: false, reason: parsed.reason, retryable: false };
	let stale: ClientMetadata | undefined;
	const hit = cache.get(clientId);
	if (hit) {
		const now = deps.now();
		cache.delete(clientId);
		if (hit.expiresAt > now) {
			cache.set(clientId, hit); // a hit refreshes recency (true LRU)
			return { ok: true, client: hit.client };
		}
		if (hit.expiresAt + CIMD_STALE_MS > now) {
			stale = hit.client;
			cache.set(clientId, hit); // kept for a refresh, inside the stale window
		}
	}
	const result = await resolveUncached(clientId, parsed.url, options);
	if (!result.ok) {
		// A refresh of a known client is not refused by load or by a blip.
		if (stale && options.purpose === "refresh" && result.retryable)
			return { ok: true, client: stale };
		// A document that is now wrong is never served stale again.
		if (!result.retryable) cache.delete(clientId);
	}
	return result;
}

async function resolveUncached(
	clientId: string,
	url: URL,
	options: ResolveOptions,
): Promise<ResolveResult> {
	// A fetch of this very document is already running: wait for it. It costs
	// no slot and no allowance, and a crowd asking for one document is one fetch.
	const running = sharedFetch.get(clientId);
	if (running) return await running;

	const purpose = options.purpose ?? "authorize";
	const source = sourceKeyOf(options.source ?? "unknown");
	const prefix = prefixKeyOf(options.source ?? "unknown");
	const sourceKey = `${purpose}:${source}`;
	const connection =
		purpose === "refresh" && options.connection
			? options.connection
			: undefined;
	const person =
		purpose === "refresh" && options.person ? options.person : undefined;
	const domain = domainKeyOf(url.hostname);
	if (domain === null)
		return { ok: false, reason: "domain-unresolvable", retryable: false };
	const busy: ResolveResult = { ok: false, reason: "busy", retryable: true };
	// A URL whose fetch just timed out is not fetched again until its cooldown
	// passes: no slot, no allowance. A refresh is never held back.
	if (purpose !== "refresh" && isCoolingDown(clientId))
		return { ok: false, reason: "cooling-down", retryable: true };
	if (inFlightByPool[purpose] >= CIMD_POOL[purpose]) return busy;
	// A suspect source shares one lane per pool with every other suspect source.
	const byPrefix = purpose !== "refresh" && prefix !== "unknown";
	const prefixKey = `${purpose}:${prefix}`;
	if (
		byPrefix &&
		(inFlightByPrefix.get(prefixKey) ?? 0) >= CIMD_PER_PREFIX_IN_FLIGHT
	)
		return busy;
	const inLane = byPrefix && isSuspect(prefix);
	if (
		inLane &&
		suspectInFlight[purpose as "authorize" | "token"] >= CIMD_SUSPECT_LANE
	)
		return busy;
	if ((inFlightBySource.get(sourceKey) ?? 0) >= CIMD_PER_SOURCE_IN_FLIGHT)
		return busy;
	if (
		connection !== undefined &&
		(inFlightByConnection.get(connection) ?? 0) >= 1
	)
		return busy;
	if (person !== undefined && (inFlightByPerson.get(person) ?? 0) >= 1)
		return busy;
	// A refresh has no domain bucket: it keeps its own reserved pool, the
	// per-source limits and one fetch per connection.
	const boundByDomain = purpose !== "refresh";
	if (
		boundByDomain &&
		(inFlightByDomain.get(domain) ?? 0) >= CIMD_PER_DOMAIN_IN_FLIGHT
	)
		return busy;
	if (!takeSourceAllowance(sourceKey))
		return { ok: false, reason: "rate-limited", retryable: true };
	inFlightByPool[purpose]++;
	if (inLane) suspectInFlight[purpose as "authorize" | "token"]++;
	if (byPrefix) bump(inFlightByPrefix, prefixKey, 1);
	bump(inFlightBySource, sourceKey, 1);
	if (connection !== undefined) bump(inFlightByConnection, connection, 1);
	if (person !== undefined) bump(inFlightByPerson, person, 1);
	if (boundByDomain) bump(inFlightByDomain, domain, 1);
	const work = fetchDocument(url, clientId)
		.then((result) => {
			if (
				purpose !== "refresh" &&
				!result.ok &&
				result.reason === "fetch-timeout"
			) {
				startCooldown(clientId);
				recordTimeout(prefix);
			}
			return result;
		})
		.finally(() => {
			inFlightByPool[purpose]--;
			if (inLane) suspectInFlight[purpose as "authorize" | "token"]--;
			if (byPrefix) bump(inFlightByPrefix, prefixKey, -1);
			bump(inFlightBySource, sourceKey, -1);
			if (connection !== undefined) bump(inFlightByConnection, connection, -1);
			if (person !== undefined) bump(inFlightByPerson, person, -1);
			if (boundByDomain) bump(inFlightByDomain, domain, -1);
			sharedFetch.delete(clientId);
		});
	sharedFetch.set(clientId, work);
	return await work;
}
