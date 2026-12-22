/**
 * The one redirect_uri comparison, for both kinds of client: registered
 * (stored) clients and Client ID Metadata Document clients.
 */

/** Where a client's redirect URI list comes from. */
export type RedirectSource = "registered" | "document";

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
export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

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

/** Registered (stored) clients: exact, loopback, or the one-`*` glob. */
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

/**
 * Client ID Metadata Document clients: exact, or the loopback rule. The `*`
 * glob is never applied: a document is published by a stranger, so a `*` in it
 * is a literal character.
 */
export function documentRedirectUriMatches(
	listedUri: string,
	presentedUri: string,
): boolean {
	return (
		listedUri === presentedUri ||
		loopbackRedirectMatches(listedUri, presentedUri)
	);
}

/**
 * Maps a client's redirect URIs to the list the identity package compares by
 * exact equality: when the PRESENTED uri matches by the rule of `source`, that
 * literal is added to the list; the package then still demands exact equality
 * with it.
 */
export type RedirectExpander = (
	registered: string[],
	source: RedirectSource,
) => readonly string[];

export function redirectExpanderFor(
	presented: string | null | undefined,
): RedirectExpander {
	return (registered, source) => {
		const matches =
			source === "document" ? documentRedirectUriMatches : redirectUriMatches;
		return presented && registered.some((u) => matches(u, presented))
			? [...registered, presented]
			: registered;
	};
}
