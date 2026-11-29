/**
 * list_peers forwards a master's verified actor to profiles:listProfiles
 * (VantagePeers Cloud + Self-host).
 *
 * This file pinned the previous ruling, under which the actor was WITHHELD so that a
 * master saw the whole fleet (doorCall.ts CLAIM_WITHHELD). The operator ruling on
 * agent visibility replaces it: a caller sees only its own organisation's agents, and
 * seeing every agent is a right the backend grants from data, never one the MCP holds.
 * The poles are kept and their expectation on the actor is inverted:
 *   - a master WITHOUT an actor: no actor is sent (nothing verified to send); the
 *     backend decides what it is served;
 *   - a master WITH an actor: the call carries that actor, and the tool serves exactly
 *     what the door returns (the door narrows to the actor's organisation; here the
 *     mock answers with the narrowed list);
 *   - a scoped (non-master) caller: its own organisation's directory, never this read.
 * The identities are bearer contexts as auth.ts builds them, never the local stdio
 * trust context.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import type { OAuthContext } from "../src/auth.js";
import { registerTools } from "../src/tools.js";

type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>;
type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

const ORG_A = "northwind-hr";
const ORG_A_ID = "org_NORTHWIND";

const profile = (orchestratorId: string, org: string, at: number) => ({
	_id: `profile-${orchestratorId}`,
	_creationTime: at,
	orchestratorId,
	instanceId: `${orchestratorId}-${org}`,
	name: orchestratorId,
	static: { role: "agent", workspace: "/w", capabilities: [] },
	dynamic: { lastSeen: at, sessionCount: 1, currentTask: "idle" },
});
// The fleet: an operator station and client stations of two organisations.
const FLEET = [
	profile("pi", "operator", 1780000009000),
	profile("clio", ORG_A, 1780000008000),
	profile("helios", ORG_A, 1780000007000),
	profile("zoe", "acme", 1780000006000),
];
const ORG_A_DIRECTORY = [
	{ name: "clio", agentId: "agent_clio" },
	{ name: "helios", agentId: "agent_helios" },
];

const base = {
	clientId: "c",
	userId: "u",
	scopes: ["mcp:full"],
	expiresAt: Date.now() + 3_600_000,
};
/** A master BEARER (not the stdio trust context), with no agent credential. */
const MASTER: OAuthContext = {
	...base,
	scopeProfile: "master",
	fromAllowList: ["*"],
	namespaceReadPrefixes: ["*"],
	namespaceWritePrefixes: ["*"],
	isMaster: true,
	viaMasterBearer: true,
};
/** The same master bearer presenting an agent credential (an actor of the operator organisation). */
const MASTER_WITH_ACTOR: OAuthContext = {
	...MASTER,
	actor: { agentId: "agent_pi", orgSlug: "operator", agentName: "pi" },
};
/** A scoped seat of organisation A: an agent credential bound to its org. */
const SCOPED_SEAT: OAuthContext = {
	...base,
	scopeProfile: "tenant",
	fromAllowList: ["clio"],
	namespaceReadPrefixes: [`team/${ORG_A}`],
	namespaceWritePrefixes: [`team/${ORG_A}`],
	isMaster: false,
	accessTokenHash: "hash-clio",
	clerkOrgSlug: ORG_A,
	orgClerkId: ORG_A_ID,
	actor: { agentId: "agent_clio", orgSlug: ORG_A, agentName: "clio" },
};

async function listPeers(ctx: OAuthContext) {
	const handlers = new Map<string, ToolHandler>();
	const reg = (...a: unknown[]) => {
		handlers.set(a[0] as string, a[a.length - 1] as ToolHandler);
		return {};
	};
	// The door's own rule, mocked: with a verifiedActor it serves the actor's
	// organisation only; without one, the whole table.
	const query = vi.fn(async (door: string, args: Record<string, unknown>) => {
		if (door === "profiles:listProfiles") {
			const actor = args.verifiedActor as { orgSlug: string } | undefined;
			return actor === undefined
				? FLEET
				: FLEET.filter((p) => p.instanceId.endsWith(`-${actor.orgSlug}`));
		}
		if (door === "orgRoster:getAgentDirectoryForAccessToken")
			return ORG_A_DIRECTORY;
		return [];
	});
	registerTools(
		{ tool: reg, registerTool: reg } as unknown as McpServer,
		{ query, mutation: vi.fn(), action: vi.fn() } as never,
		ctx,
	);
	const raw = (await handlers.get("list_peers")?.({})) as ToolResult;
	expect(raw.isError, raw.content[0]?.text).not.toBe(true);
	const parsed = JSON.parse(raw.content[0].text);
	const rows = (Array.isArray(parsed) ? parsed : parsed.items) as {
		id: string;
	}[];
	return {
		ids: rows.map((r) => r.id).sort(),
		calls: query.mock.calls as [string, Record<string, unknown>][],
	};
}

describe("list_peers: a master's verified actor is forwarded to profiles:listProfiles", () => {
	it("a master WITHOUT an actor sends no verifiedActor (nothing verified to send)", async () => {
		const { ids, calls } = await listPeers(MASTER);
		expect(ids).toEqual(["clio", "helios", "pi", "zoe"]);
		const list = calls.filter(([d]) => d === "profiles:listProfiles");
		expect(list).toHaveLength(1);
		expect(list[0][1]).not.toHaveProperty("verifiedActor");
		expect(list[0][1]).not.toHaveProperty("verifiedOrg");
	});

	it("a master WITH an actor sends it, and is served only what the door returns for that actor's organisation", async () => {
		const { ids, calls } = await listPeers(MASTER_WITH_ACTOR);
		const list = calls.filter(([d]) => d === "profiles:listProfiles");
		expect(list).toHaveLength(1);
		expect(list[0][1].verifiedActor).toEqual({
			agentId: "agent_pi",
			orgSlug: "operator",
		});
		expect(ids).toEqual(["pi"]);
	});

	it("a scoped (non-master) caller gets only its own org's list, never the fleet list, and no call carries a verifiedActor", async () => {
		const { ids, calls } = await listPeers(SCOPED_SEAT);
		expect(ids).toEqual(["clio", "helios"]);
		expect(calls.map(([d]) => d)).toEqual([
			"orgRoster:getAgentDirectoryForAccessToken",
		]);
		// Its own org's directory: the token hash, and the bearer's verified org, which
		// can only narrow the directory to that org (contract 40).
		expect(calls[0][1]).toEqual({
			tokenHash: "hash-clio",
			verifiedOrg: { orgSlug: ORG_A, orgId: ORG_A_ID },
		});
		for (const [, args] of calls)
			expect(args).not.toHaveProperty("verifiedActor");
	});
});
