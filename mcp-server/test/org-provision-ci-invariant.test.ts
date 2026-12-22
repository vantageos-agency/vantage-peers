/**
 * T-CHECK — CI invariant for org-binding. Lives in the same PR as T4.
 * Job: vitest-convex (vitest run convex/ + mcp-server/test/).
 * Goes red if the token-hash org-binding branch is deleted from checkDelegationAllowed.
 *
 * Eta REVISE (ETA-M25 / ETA-M26): quote character must not defeat the NEG;
 * a missing end-anchor must throw REFUSING TO JUDGE (never String#slice(start, -1));
 * a runtime probe on the token-hash path must refuse roster ["*"] + foreign assignedTo.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkDelegationAllowed, type OAuthContext } from "../src/auth.js";

const CHECK_DELEGATION_START_ANCHOR =
	"export async function checkDelegationAllowed";
const CHECK_DELEGATION_END_ANCHOR = "export function checkNamespacePrefix";

/** Unguarded wildcard allow — either quote. Must NOT match the clerkJwt-prefixed line. */
const UNGUARDED_WILDCARD_ALLOW =
	/^\s*if\s*\(\s*roster\.includes\(\s*(["'])\*\1\s*\)\s*\)\s*return\s+null\s*;/m;

/**
 * Fleet-wide allow is Clerk-JWT only and rests on the EXPLICIT `fleetWide` flag
 * carried on the verified context (module M1), never on a "*" entry of a roster.
 */
const CLERK_JWT_WILDCARD_ALLOW =
	/ctx\.clerkJwt\s*&&\s*ctx\.orgFleetWide\s*===\s*true/;

/** Unguarded fleet-flag allow: must NOT match the clerkJwt-prefixed line. */
const UNGUARDED_FLEET_ALLOW =
	/^\s*if\s*\(\s*ctx\.orgFleetWide\b[^&\n]*\)\s*return\s+null\s*;/m;

/**
 * Cut the checkDelegationAllowed body. indexOf === -1 must not reach
 * String#slice: a negative end is length+end, i.e. rest-of-file (ETA-M26).
 */
function sliceCheckDelegationAllowedBody(
	source: string,
	endAnchor: string = CHECK_DELEGATION_END_ANCHOR,
): string {
	const start = source.indexOf(CHECK_DELEGATION_START_ANCHOR);
	if (start === -1) {
		throw new Error(
			`REFUSING TO JUDGE: start-anchor ${JSON.stringify(CHECK_DELEGATION_START_ANCHOR)} not found in mcp-server/src/auth.ts`,
		);
	}
	const end = source.indexOf(endAnchor, start);
	if (end === -1) {
		throw new Error(
			`REFUSING TO JUDGE: end-anchor ${JSON.stringify(endAnchor)} not found after checkDelegationAllowed — refusing to slice the rest of the file (ETA-M26)`,
		);
	}
	return source.slice(start, end);
}

function readAuthSource(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	return readFileSync(join(here, "../src/auth.ts"), "utf8");
}

describe("CI invariant — provisioned client org-binding", () => {
	it("checkDelegationAllowed has a token-hash path distinct from clerkJwt * short-circuit", () => {
		const fn = sliceCheckDelegationAllowedBody(readAuthSource());
		expect(fn).toMatch(/accessTokenHash/);
		expect(fn).toMatch(/clerkOrgSlug/);
		expect(fn).toMatch(CLERK_JWT_WILDCARD_ALLOW);
		expect(fn).not.toMatch(UNGUARDED_WILDCARD_ALLOW);
		expect(fn).not.toMatch(UNGUARDED_FLEET_ALLOW);
		// a "*" entry in a roster is an ordinary string: no code reads it as a grant.
		expect(fn).not.toMatch(/roster\.includes\(\s*(["'])\*\1\s*\)/);
	});

	it("missing checkNamespacePrefix end-anchor throws REFUSING TO JUDGE (ETA-M26)", () => {
		const stub =
			"export async function checkDelegationAllowed() { return null; }\n" +
			"export function someOtherFunction() { return true; }\n";
		expect(() => sliceCheckDelegationAllowedBody(stub)).toThrow(
			/REFUSING TO JUDGE/,
		);
	});

	it("runtime: token-hash ctx + roster ['*'] + foreign assignedTo refuses (ETA-M25)", async () => {
		const ctx: OAuthContext = {
			clientId: "client-orch-a",
			userId: "orch-a",
			scopes: ["vantage:read", "vantage:write"],
			scopeProfile: "orch-a-plan-org-alpha",
			fromAllowList: ["orch-a"],
			namespaceReadPrefixes: ["orchestrator/orch-a"],
			namespaceWritePrefixes: ["orchestrator/orch-a"],
			expiresAt: Date.now() + 3600_000,
			isMaster: false,
			accessTokenHash: "hash-of-orch-a-token",
			clerkOrgSlug: "plan-org-alpha",
		};
		const result = await checkDelegationAllowed(
			ctx,
			"someone-in-another-org",
			async () => ["*"],
		);
		expect(result).toEqual(expect.any(String));
		expect(result).toMatch(/Forbidden/i);
		expect(result).not.toBeNull();
	});

	it("provisionOrganization mutation exists and writes clerkOrgSlug", () => {
		const here = dirname(fileURLToPath(import.meta.url));
		const oauth = readFileSync(join(here, "../../convex/oauth.ts"), "utf8");
		expect(oauth).toMatch(/export const provisionOrganization = mutation/);
		// Both doors write through one helper; it holds the whole body.
		const start = oauth.indexOf("async function writeOrganization(");
		expect(start).toBeGreaterThan(-1);
		const next = oauth.indexOf("\nexport const", start + 10);
		const fn = oauth.slice(start, next === -1 ? undefined : next);
		expect(fn).toMatch(/clerkOrgSlug: slug/);
		expect(fn).toMatch(/fromAllowList: \[name\]/);
	});

	it("admin POST /organizations is registered", () => {
		const here = dirname(fileURLToPath(import.meta.url));
		const http = readFileSync(join(here, "../server-http.ts"), "utf8");
		expect(http).toMatch(/admin\.post\("\/organizations"/);
		expect(http).toMatch(/oauth:provisionOrganizationAsService/);
	});

	it("admin POST /organizations requires clerkOrgId and forwards it to the mutation", () => {
		const here = dirname(fileURLToPath(import.meta.url));
		const http = readFileSync(join(here, "../server-http.ts"), "utf8");
		const start = http.indexOf('admin.post("/organizations"');
		const end = http.indexOf("\nadmin.", start + 10);
		const handler = http.slice(start, end === -1 ? undefined : end);
		// Read from the body, refused (400) before any Convex call when absent or
		// not shaped like a Clerk org ID, and passed through to the mutation.
		expect(handler).toMatch(/body\.clerkOrgId/);
		expect(handler).toMatch(/\^org_\[A-Za-z0-9\]\+\$/);
		expect(handler.indexOf("clerkOrgId is required")).toBeGreaterThan(-1);
		expect(handler.indexOf("clerkOrgId is required")).toBeLessThan(
			handler.indexOf("oauth:provisionOrganization"),
		);
		expect(handler).toMatch(/clerkOrgSlug,\s*clerkOrgId,\s*displayName/);
	});
});
