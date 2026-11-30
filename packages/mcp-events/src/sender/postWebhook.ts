/**
 * The webhook POST (R50, R57, R58, R49): the pinned, SSRF-safe exchange of
 * `mcp-server/src/pinnedRequest.ts`, specialised to a delivery. It maps what
 * happened to ONE of the six failure categories (R54) and says whether a retry
 * may pass. It never returns or stores the peer's response body, except when
 * the caller asks for it (the verification echo), and then only as the text
 * the caller parses and discards.
 */

import net from "node:net";
import {
	type PinnedDeps,
	PinnedRefusal,
	pinnedExchange,
} from "../../../../mcp-server/src/pinnedRequest";

/** Largest delivery body, in bytes (R50). */
export const MAX_BODY_BYTES = 262144;

export type FailureCategory =
	| "connection_refused"
	| "timeout"
	| "tls_error"
	| "http_4xx"
	| "http_5xx"
	| "challenge_failed";

export type SendOutcome =
	| { ok: true; status: number; body: string }
	| {
			ok: false;
			retryable: boolean;
			category: FailureCategory;
			status?: number;
			gone?: boolean;
			tooLarge?: boolean;
	  };

export type PostInput = {
	url: string;
	body: string;
	headers: Record<string, string>;
	/** Read the (capped) response text: only the verification echo needs it. */
	readBody?: boolean;
};

type Target = { hostname: string; port: number; path: string };

/** https only; no userinfo, fragment or IP-literal host; no single-label or localhost names. */
export function parseCallbackUrl(raw: string): Target | null {
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		return null;
	}
	if (u.protocol !== "https:") return null;
	if (u.username !== "" || u.password !== "") return null;
	if (u.hash !== "") return null;
	const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (net.isIP(host) !== 0) return null;
	const bare = host.replace(/\.$/, "");
	if (bare === "localhost" || bare.endsWith(".localhost") || !bare.includes(".")) return null;
	return {
		hostname: u.hostname,
		port: u.port === "" ? 443 : Number(u.port),
		path: `${u.pathname}${u.search}`,
	};
}

function fromRefusal(err: PinnedRefusal): SendOutcome {
	switch (err.reason) {
		case "fetch-timeout":
			return { ok: false, retryable: true, category: "timeout" };
		case "dns-failure":
			return { ok: false, retryable: true, category: "connection_refused" };
		case "address-blocked":
			// the destination is not permitted: refused, never retried (R57)
			return { ok: false, retryable: false, category: "connection_refused" };
		case "response-too-large":
			return { ok: false, retryable: false, category: "http_4xx" };
		default:
			return err.kind === "tls"
				? { ok: false, retryable: true, category: "tls_error" }
				: { ok: false, retryable: true, category: "connection_refused" };
	}
}

export async function postWebhook(input: PostInput, deps: PinnedDeps): Promise<SendOutcome> {
	const bytes = new TextEncoder().encode(input.body);
	if (bytes.length > MAX_BODY_BYTES) {
		return { ok: false, retryable: false, category: "http_4xx", tooLarge: true };
	}
	const target = parseCallbackUrl(input.url);
	if (target === null) {
		return { ok: false, retryable: false, category: "connection_refused" };
	}
	try {
		const out = await pinnedExchange(
			target,
			{
				method: "POST",
				headers: input.headers,
				body: bytes,
				readBody: input.readBody === true,
			},
			deps,
		);
		const s = out.status;
		if (s >= 200 && s < 300) {
			return { ok: true, status: s, body: new TextDecoder().decode(out.body) };
		}
		// A redirect is never followed (R58) and is not retried.
		if (s >= 300 && s < 400) return { ok: false, retryable: false, category: "http_4xx", status: s };
		if (s === 410) {
			return { ok: false, retryable: false, category: "http_4xx", status: s, gone: true };
		}
		if (s === 408 || s === 429) return { ok: false, retryable: true, category: "http_4xx", status: s };
		if (s >= 400 && s < 500) return { ok: false, retryable: false, category: "http_4xx", status: s };
		if (s >= 500) return { ok: false, retryable: true, category: "http_5xx", status: s };
		return { ok: false, retryable: false, category: "http_4xx", status: s };
	} catch (err) {
		if (err instanceof PinnedRefusal) return fromRefusal(err);
		return { ok: false, retryable: true, category: "connection_refused" };
	}
}
