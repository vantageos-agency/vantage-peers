/**
 * Origin validation on the Streamable HTTP transport (rule S-22, MCP
 * 2025-06-18 `basic/transports` §Security Warning: validate `Origin` on every
 * incoming connection to defeat DNS rebinding).
 *
 * Decision, applied to the MCP route only (never /authorize, /token,
 * /register, the consent POST or the discovery documents):
 *   - no Origin header   -> admitted. Native clients (Claude Code, Codex,
 *     Cursor, server-side connectors) send none; they are not a browser, so
 *     DNS rebinding is not their threat.
 *   - Origin present     -> admitted only on an EXACT, case-normalised
 *     scheme+host+port match against the allowlist; anything else (including
 *     the literal `null`, an empty value, a lookalike host, a value with a
 *     path) is refused 403 `ORIGIN_NOT_ALLOWED`. The received value is never
 *     echoed.
 *
 * The server's own origin comes from PUBLIC_BASE_URL, never from the Host
 * header: under DNS rebinding the attacker chooses Host, so an origin derived
 * from it would admit the attacker.
 */

import type { MiddlewareHandler } from "hono";
import { canonicalOrigin, listSetting, setting } from "./settings.js";

export const ORIGIN_NOT_ALLOWED = "ORIGIN_NOT_ALLOWED";

/** Browser origins of the first-party connector clients. */
export const BUILTIN_ALLOWED_ORIGINS: readonly string[] = [
	"https://claude.ai",
	"https://chatgpt.com",
];

const MCP_PATH = "/mcp";

/** True for the path(s) that serve the MCP transport. */
export function isMcpTransportPath(path: string): boolean {
	return path === MCP_PATH || path.startsWith(`${MCP_PATH}/`);
}

/** The allowlist at this moment: built-ins, own public origin, declared extras. */
export function allowedOrigins(
	env: Readonly<Record<string, string | undefined>> = process.env,
): Set<string> {
	const out = new Set<string>(BUILTIN_ALLOWED_ORIGINS);
	const own = canonicalOrigin(setting("PUBLIC_BASE_URL", env) ?? "");
	if (own) out.add(own);
	for (const entry of listSetting("MCP_ALLOWED_ORIGINS", env)) {
		const o = canonicalOrigin(entry);
		if (o && o === entry.toLowerCase()) out.add(o);
	}
	return out;
}

/**
 * The canonical form of a PRESENT Origin value when it is admitted, or null.
 * Exact match on that form: `https://claude.ai.evil.io`,
 * `https://evil.io/claude.ai`, `https://claude.ai/x`, `null` and the empty
 * string are all refused.
 */
function admittedOrigin(
	origin: string,
	origins: ReadonlySet<string>,
): string | null {
	const lowered = origin.trim().toLowerCase();
	if (lowered === "" || lowered === "null") return null;
	const canonical = canonicalOrigin(lowered);
	// The raw value must BE an origin: a path, query or userinfo is not one.
	if (canonical === null || canonical !== lowered) return null;
	return origins.has(canonical) ? canonical : null;
}

/** Whether a PRESENT Origin value is admitted (see {@link admittedOrigin}). */
export function isOriginAllowed(
	origin: string,
	allowed: ReadonlySet<string> = allowedOrigins(),
): boolean {
	return admittedOrigin(origin, allowed) !== null;
}

/** Hono middleware: 403 on a present, unlisted Origin. Absent Origin passes. */
export function originGate(): MiddlewareHandler {
	return async (c, next) => {
		if (!isMcpTransportPath(c.req.path)) return next();
		if (!c.req.raw.headers.has("origin")) return next();
		const origin = c.req.raw.headers.get("origin") ?? "";
		if (isOriginAllowed(origin)) return next();
		return c.json(
			{
				error: ORIGIN_NOT_ALLOWED,
				code: ORIGIN_NOT_ALLOWED,
				message: "The Origin of this request is not allowed on the MCP route.",
			},
			403,
		);
	};
}

/**
 * The CORS `Access-Control-Allow-Origin` answer. The MCP route echoes the
 * canonical form of an allowed origin (the form the gate compared, the one a
 * browser accepts) and answers nothing else; every other route keeps `*`
 * (OAuth endpoints and discovery are called cross-origin by design).
 */
export function corsOriginFor(origin: string, path: string): string {
	if (!isMcpTransportPath(path)) return "*";
	return admittedOrigin(origin, allowedOrigins()) ?? "";
}
