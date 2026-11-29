/**
 * list_peers' two agent-directory doors receive the caller's verified organisation
 * through the door call path (src/doorCall.ts; VantagePeers Cloud + Self-host, contract
 * 40). On both doors the claim can only narrow (convex/orgRoster.ts): the access-token
 * door refuses a claim naming another organisation than the token's
 * (RBAC_DENIED token-outside-verified-org), and the MCP relays that refusal, never a
 * name-only roster.
 *
 * Caller classes: a member token, a seat (agent credential), a Clerk session (its own
 * JWT: never a verifiedOrg), the master (no directory door), a bearer with no
 * organisation (refused typed, no door called). Bearer contexts as auth.ts builds them.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import type { OAuthContext } from "../src/auth.js";
import { registerTools } from "../src/tools.js";

type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>;
type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

const ORG = "northwind-hr";
const ORG_ID = "org_NORTHWIND";
const VERIFIED = { orgSlug: ORG, orgId: ORG_ID };
const DIRECTORY = [
	{ name: "clio", agentId: "agent_clio" },
	{ name: "helios", agentId: "agent_helios" },
];

const base = {
	clientId: "c",
	userId: "u",
	scopes: ["mcp:full"],
	expiresAt: Date.now() + 3_600_000,
};
const MEMBER: OAuthContext = {
	...base,
	scopeProfile: "tenant",
	fromAllowList: ["clio"],
	namespaceReadPrefixes: [`team/${ORG}`],
	namespaceWritePrefixes: [`team/${ORG}`],
	isMaster: false,
	accessTokenHash: "hash-member",
	clerkOrgSlug: ORG,
	orgClerkId: ORG_ID,
};
const SEAT: OAuthContext = {
	...MEMBER,
	accessTokenHash: "hash-seat",
	actor: { agentId: "agent_clio", orgSlug: ORG, agentName: "clio" },
};
const CLERK: OAuthContext = {
	...base,
	scopeProfile: "team-member",
	fromAllowList: ["clio"],
	namespaceReadPrefixes: [`team/${ORG}`],
	namespaceWritePrefixes: [`team/${ORG}`],
	isMaster: false,
	clerkJwt: "eyJ.clerk.session",
	clerkOrgSlug: ORG,
};
const MASTER: OAuthContext = {
	...base,
	scopeProfile: "master",
	fromAllowList: ["*"],
	namespaceReadPrefixes: ["*"],
	namespaceWritePrefixes: ["*"],
	isMaster: true,
	viaMasterBearer: true,
};
const NO_ORG: OAuthContext = {
	...base,
	scopeProfile: "tenant",
	fromAllowList: ["clio"],
	namespaceReadPrefixes: [],
	namespaceWritePrefixes: [],
	isMaster: false,
	accessTokenHash: "hash-no-org",
};

async function listPeers(
	ctx: OAuthContext,
	door: (name: string, args: Record<string, unknown>) => unknown = (name) =>
		name.startsWith("orgRoster:") ? DIRECTORY : [],
) {
	const handlers = new Map<string, ToolHandler>();
	const reg = (...a: unknown[]) => {
		handlers.set(a[0] as string, a[a.length - 1] as ToolHandler);
		return {};
	};
	const query = vi.fn(async (name: string, args: Record<string, unknown>) =>
		door(name, args),
	);
	registerTools(
		{ tool: reg, registerTool: reg } as unknown as McpServer,
		{ query, mutation: vi.fn(), action: vi.fn() } as never,
		ctx,
	);
	const raw = (await handlers.get("list_peers")?.({})) as ToolResult;
	return {
		raw,
		text: raw.content[0]?.text ?? "",
		calls: query.mock.calls as [string, Record<string, unknown>][],
	};
}

const directoryCalls = (calls: [string, Record<string, unknown>][]) =>
	calls.filter(([d]) => d.startsWith("orgRoster:"));

describe("orgRoster:getAgentDirectoryForAccessToken (token bearers)", () => {
	it("a member token: its own token hash and its verified org, no actor", async () => {
		const { raw, calls } = await listPeers(MEMBER);
		expect(raw.isError).not.toBe(true);
		expect(directoryCalls(calls)).toEqual([
			[
				"orgRoster:getAgentDirectoryForAccessToken",
				{ tokenHash: "hash-member", verifiedOrg: VERIFIED },
			],
		]);
	});

	it("a seat (agent credential): its verified org, and no verifiedActor (not an actor door)", async () => {
		const { raw, calls } = await listPeers(SEAT);
		expect(raw.isError).not.toBe(true);
		expect(directoryCalls(calls)).toEqual([
			[
				"orgRoster:getAgentDirectoryForAccessToken",
				{ tokenHash: "hash-seat", verifiedOrg: VERIFIED },
			],
		]);
	});

	it("the narrowing refusal (token-outside-verified-org) is relayed as a refusal, never a roster", async () => {
		const { raw, text, calls } = await listPeers(MEMBER, (name) => {
			if (name === "orgRoster:getAgentDirectoryForAccessToken")
				throw new Error(
					`RBAC_DENIED: orgRoster:getAgentDirectoryForAccessToken — the token's organisation is not the verified organisation — ${JSON.stringify({ door: "orgRoster:getAgentDirectoryForAccessToken", reason: "token-outside-verified-org" })}`,
				);
			return [];
		});
		expect(raw.isError).toBe(true);
		expect(text).toContain("RBAC_DENIED");
		expect(text).toContain("token-outside-verified-org");
		expect(text).not.toContain("helios");
		expect(calls.map(([d]) => d)).not.toContain("profiles:listProfiles");
	});
});

describe("orgRoster:getMyAgentDirectory (a Clerk session)", () => {
	it("a Clerk session reads its own directory with no verifiedOrg (Convex takes its org from the JWT)", async () => {
		const { raw, calls } = await listPeers(CLERK);
		expect(raw.isError).not.toBe(true);
		expect(directoryCalls(calls)).toEqual([
			["orgRoster:getMyAgentDirectory", {}],
		]);
	});
});

describe("callers that reach neither directory door", () => {
	it("the master reads the fleet list, no directory door", async () => {
		const { raw, calls } = await listPeers(MASTER);
		expect(raw.isError).not.toBe(true);
		expect(directoryCalls(calls)).toEqual([]);
	});

	it("a bearer with no organisation is refused typed, and no door is called", async () => {
		const { raw, text, calls } = await listPeers(NO_ORG);
		expect(raw.isError).toBe(true);
		expect(text).toContain("verified-org-unresolved");
		expect(calls).toEqual([]);
	});
});
