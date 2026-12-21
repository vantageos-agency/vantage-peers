/**
 * OAuth discovery served through @vantageos/mcp-auth-kit — VantagePeers Cloud
 * MCP server (task k17a6ctx3zdyevx018e9x7bz8h8c4fyy).
 *
 * Two contracts:
 *
 *   1. LIVE BYTES. The four unauthenticated discovery responses reproduce the
 *      production baseline byte for byte (body string, status, content-type,
 *      CORS headers), probed 2026-12-21T19:37:03Z with `curl -s -i` against
 *      https://mcp.vantagepeers.com. Each is asserted under TWO different Host
 *      values: the PRM `resource`, the `authorization_servers` entry, the AS
 *      endpoints and the 401 `resource_metadata` URL are derived per request
 *      from the Host the client used (Day-107 fix, PR #875), never from static
 *      configuration. A static base URL fails the second host.
 *
 *   2. VIA THE KIT. The RFC 9728 Protected Resource Metadata document is built
 *      by the kit's `buildProtectedResourceMetadata`, called per request with
 *      the host-derived base URL. The kit module is wrapped in a spy (the real
 *      implementation still runs), and the test asserts the spy was called with
 *      the host-derived config for each host. Before the migration
 *      server-http.ts never imports the kit, so the spy records zero calls and
 *      this pole fails; after it, one call per PRM request.
 *
 * Not routed through the kit, by measurement of the kit 0.2.0 API:
 *   - RFC 8414 AS metadata: the kit has no builder for an authorization
 *     server's own metadata (`as-discovery` only derives a Clerk issuer's
 *     OIDC/JWKS URLs). VantagePeers IS the AS here.
 *   - The 401 challenge: `unauthorizedChallenge` requires a non-empty `realm`
 *     and always emits `Bearer realm="…", resource_metadata="…"`; production
 *     emits `Bearer resource_metadata="…"` with no realm.
 * Their live bytes are still pinned by contract 1.
 *
 * Harness: Hono app.request(), no network, no Convex process (the no-header
 * 401 returns before any Convex lookup).
 */

import { describe, expect, it, vi } from "vitest";

const kitPrm = vi.hoisted(() => ({ calls: [] as unknown[] }));

vi.mock(
	"@vantageos/mcp-auth-kit/protected-resource-metadata",
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import("@vantageos/mcp-auth-kit/protected-resource-metadata")
			>();
		return {
			...actual,
			buildProtectedResourceMetadata: (
				config: Parameters<typeof actual.buildProtectedResourceMetadata>[0],
			) => {
				kitPrm.calls.push(config);
				return actual.buildProtectedResourceMetadata(config);
			},
		};
	},
);

const { app } = await import("../server-http.js");

const HOSTS = ["mcp.vantagepeers.com", "selfhost.example.org"] as const;

function prmBody(base: string): string {
	return `{"resource":"${base}/mcp","authorization_servers":["${base}"],"scopes_supported":["mcp:full"],"bearer_methods_supported":["header"]}`;
}

function asBody(base: string): string {
	return `{"issuer":"${base}","authorization_endpoint":"${base}/authorize","token_endpoint":"${base}/token","registration_endpoint":"${base}/register","response_types_supported":["code"],"grant_types_supported":["authorization_code","refresh_token"],"code_challenge_methods_supported":["S256"],"token_endpoint_auth_methods_supported":["none","client_secret_basic","client_secret_post"],"scopes_supported":["mcp:full","offline_access"],"authorization_response_iss_parameter_supported":true,"client_id_metadata_document_supported":true}`;
}

function headersFor(host: string): Record<string, string> {
	return {
		host,
		"x-forwarded-proto": "https",
		origin: "https://claude.ai",
	};
}

function expectCors(res: Response): void {
	expect(res.headers.get("access-control-allow-origin")).toBe("*");
	expect(res.headers.get("access-control-expose-headers")).toBe(
		"mcp-session-id,mcp-protocol-version",
	);
}

describe("OAuth discovery reproduces the live bytes under two hosts", () => {
	for (const host of HOSTS) {
		const base = `https://${host}`;

		for (const path of [
			"/.well-known/oauth-protected-resource",
			"/.well-known/oauth-protected-resource/mcp",
		]) {
			it(`GET ${path} (Host ${host})`, async () => {
				const res = await app.request(path, { headers: headersFor(host) });
				expect(res.status).toBe(200);
				expect(res.headers.get("content-type")).toMatch(/^application\/json/);
				expectCors(res);
				expect(await res.text()).toBe(prmBody(base));
			});
		}

		it(`GET /.well-known/oauth-authorization-server (Host ${host})`, async () => {
			const res = await app.request("/.well-known/oauth-authorization-server", {
				headers: headersFor(host),
			});
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toMatch(/^application\/json/);
			expectCors(res);
			expect(await res.text()).toBe(asBody(base));
		});

		it(`POST /mcp without Authorization -> 401 challenge (Host ${host})`, async () => {
			const res = await app.request("/mcp", {
				method: "POST",
				headers: { ...headersFor(host), "content-type": "application/json" },
				body: "{}",
			});
			expect(res.status).toBe(401);
			expect(res.headers.get("www-authenticate")).toBe(
				`Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
			);
			expectCors(res);
			expect(await res.text()).toBe(
				'{"error":"Missing Authorization header. Expected: Bearer <token>"}',
			);
		});
	}
});

describe("the PRM document is built by @vantageos/mcp-auth-kit, per request", () => {
	for (const host of HOSTS) {
		for (const path of [
			"/.well-known/oauth-protected-resource",
			"/.well-known/oauth-protected-resource/mcp",
		]) {
			it(`GET ${path} (Host ${host}) calls buildProtectedResourceMetadata with the host-derived base`, async () => {
				kitPrm.calls.length = 0;
				const res = await app.request(path, { headers: headersFor(host) });
				expect(res.status).toBe(200);
				expect(kitPrm.calls).toEqual([
					{
						resource: `https://${host}/mcp`,
						authorizationServers: [`https://${host}`],
						scopesSupported: ["mcp:full"],
						bearerMethodsSupported: ["header"],
					},
				]);
			});
		}
	}
});
