/**
 * What a client organisation's agent carries to the write doors that judge the
 * agent's organisation (task k17bqmh6a4b6nw0rzab50tf98x8fyepa; VantagePeers
 * Cloud + Self-host). A client bearer (seat token, or bearer plus agent
 * credential) always acts inside its own organisation: verifiedOrg at the diary
 * and briefing-note doors, the acting org on the client at the memory doors.
 */
import { describe, expect, it } from "vitest";
import type { OAuthContext } from "../src/auth.js";
import { actingOrgOfBearer } from "../src/authenticatedConvexClient.js";
import { claimFor, verifiedCallerOf } from "../src/doorCall.js";

const ORG = "acme-hr";
const ORG_ID = "org_ACME1";
const AGENT = "agentclio0000000000000000000001";

const base: OAuthContext = {
	clientId: "client-x",
	userId: "user-x",
	scopes: ["vantage:read", "vantage:write"],
	scopeProfile: "p",
	fromAllowList: ["clio"],
	namespaceReadPrefixes: [`team/${ORG}`],
	namespaceWritePrefixes: [`team/${ORG}`],
	expiresAt: Date.now() + 3_600_000,
	isMaster: false,
	accessTokenHash: "hash-x",
	clerkOrgSlug: ORG,
	orgClerkId: ORG_ID,
};
const CALLERS: Array<[string, OAuthContext]> = [
	[
		"seat token",
		{
			...base,
			seatAgent: { agentId: AGENT, orgId: ORG_ID, agentName: "clio" },
		},
	],
	[
		"bearer with an agent credential",
		{ ...base, actor: { orgSlug: ORG, agentName: "clio", agentId: AGENT } },
	],
];
const ORG_DOORS = [
	"diary:write",
	"briefingNotes:create",
	"briefingNotes:update",
];

describe.each(CALLERS)("a client agent on a %s", (_kind, ctx) => {
	it.each(ORG_DOORS)("carries its own verifiedOrg to %s", (door) => {
		const claim = claimFor(verifiedCallerOf(ctx), door, "clio") as {
			verifiedOrg?: { orgSlug: string };
			verifiedActor?: { agentId: string };
		};
		expect(claim.verifiedOrg?.orgSlug).toBe(ORG);
		expect(claim.verifiedActor?.agentId).toBe(AGENT);
	});

	it("acts for its own organisation at the memory doors", () => {
		expect(actingOrgOfBearer(ctx)).toBe(ORG_ID);
	});
});
