/**
 * Bounded outbound HTTP (rules S-13 timeouts, S-38 destination, S-39 typed
 * failure). Every request this server makes to an upstream goes through here:
 *
 *   - its URL origin is checked against the DECLARED upstream origins BEFORE
 *     any request is sent;
 *   - it carries `AbortSignal.timeout(ms)`, a declared time budget;
 *   - it never follows a redirect (`redirect: "error"`): a 30x from an allowed
 *     origin would carry the request, and any credential, elsewhere;
 *   - every failure becomes an {@link UpstreamError} with a stable code from a
 *     closed set. Its text holds the upstream's NAME, the code and, for a
 *     refusal, the status number. It never holds a response body, a header,
 *     a query string or the upstream's own exception message.
 */

import { canonicalOrigin, setting } from "./settings.js";

/** Declared time budget of one upstream request. */
export const UPSTREAM_TIMEOUT_MS = 10_000;

export const UPSTREAM_ERROR_CODES = [
	"UPSTREAM_ORIGIN_NOT_ALLOWED",
	"UPSTREAM_UNREACHABLE",
	"UPSTREAM_TIMEOUT",
	"UPSTREAM_REFUSED",
	"UPSTREAM_UNREADABLE",
] as const;

export type UpstreamErrorCode = (typeof UPSTREAM_ERROR_CODES)[number];

export class UpstreamError extends Error {
	readonly code: UpstreamErrorCode;
	readonly status: number | undefined;
	constructor(upstream: string, code: UpstreamErrorCode, status?: number) {
		super(
			`${upstream}: ${code}${status === undefined ? "" : ` (HTTP ${status})`}`,
		);
		this.name = "UpstreamError";
		this.code = code;
		this.status = status;
	}
}

/**
 * The origins the Clerk upstream may be reached at: the declared CLERK_DOMAIN
 * when set, otherwise the origin of the issuer the caller was given.
 */
export function declaredClerkOrigins(issuer: string): string[] {
	const declared = canonicalOrigin(setting("CLERK_DOMAIN") ?? "");
	const given = canonicalOrigin(issuer);
	const chosen = declared ?? given;
	return chosen ? [chosen] : [];
}

/** The request options every upstream call carries. */
export function boundedInit(
	init: RequestInit | undefined,
	timeoutMs: number = UPSTREAM_TIMEOUT_MS,
): RequestInit {
	return {
		...init,
		signal: AbortSignal.timeout(timeoutMs),
		redirect: "error",
	};
}

export async function upstreamFetch(
	upstream: string,
	url: string,
	init: RequestInit | undefined,
	declaredOrigins: readonly string[],
	opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<Response> {
	const origin = canonicalOrigin(url);
	if (origin === null || !declaredOrigins.includes(origin)) {
		throw new UpstreamError(upstream, "UPSTREAM_ORIGIN_NOT_ALLOWED");
	}
	const doFetch = opts.fetchImpl ?? globalThis.fetch;
	try {
		return await doFetch(url, boundedInit(init, opts.timeoutMs));
	} catch (err) {
		const name = (err as { name?: string } | null)?.name;
		if (name === "TimeoutError" || name === "AbortError") {
			throw new UpstreamError(upstream, "UPSTREAM_TIMEOUT");
		}
		throw new UpstreamError(upstream, "UPSTREAM_UNREACHABLE");
	}
}

/** Refuses a non-2xx answer; the body is never read into the error. */
export function requireOk(upstream: string, res: Response): void {
	if (!res.ok)
		throw new UpstreamError(upstream, "UPSTREAM_REFUSED", res.status);
}

/** Parses a JSON body; an unreadable body is an error, never an empty success. */
export async function readJsonBody<T>(
	upstream: string,
	res: Response,
): Promise<T> {
	try {
		return (await res.json()) as T;
	} catch {
		throw new UpstreamError(upstream, "UPSTREAM_UNREADABLE");
	}
}
