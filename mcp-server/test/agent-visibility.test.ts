/**
 * Agent visibility (VantagePeers Cloud + Self-host): list_peers forwards the verified
 * actor to profiles:listProfiles, so the backend narrows a master's list to the
 * actor's own organisation.
 *
 * Ruling: a caller sees only its own organisation's agents; seeing every agent is a
 * right the BACKEND grants from data (convex/profiles.ts listProfiles narrows a master
 * that carries a verifiedActor to that agent's organisation, by stored agent ID). The
 * MCP holds no list of who may see the fleet: it forwards the actor it verified at the
 * boundary (oauthCtx.actor, bound by agentCredentials:resolveAgentCredential), never a
 * value from a tool argument, and lets the door decide.
 *
 * Every pole runs the real registered list_peers handler over a mocked Convex client,
 * with bearer contexts shaped as auth.ts builds them.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import type { OAuthContext } from "../src/auth.js";
import { CLAIM_WITHHELD } from "../src/doorCall.js";
import { registerTools } from "../src/tools.js";

type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>;
type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

const LIST = "profiles:listProfiles";

const base = {
	clientId: "c",
	userId: "u",
	scopes: ["mcp:full"],
	expiresAt: Date.now() + 3_600_000,
};
/** A master BEARER (not the stdio trust context) with no agent credential. */
const MASTER: OAuthContext = {
	...base,
	scopeProfile: "master",
	fromAllowList: ["*"],
	namespaceReadPrefixes: ["*"],
	namespaceWritePrefixes: ["*"],
	isMaster: true,
	viaMasterBearer: true,
};
/** Two master bearers, each presenting a different verified agent credential. */
const MASTER_ACTOR_A: OAuthContext = {
	...MASTER,
	actor: {
		agentId: "agent_station_a",
		orgSlug: "org-alpha",
		agentName: "station-a",
	},
};
const MASTER_ACTOR_B: OAuthContext = {
	...MASTER,
	actor: {
		agentId: "agent_station_b",
		orgSlug: "org-beta",
		agentName: "station-b",
	},
};
/** A scoped seat of one organisation, presenting its agent credential. */
const SEAT: OAuthContext = {
	...base,
	scopeProfile: "tenant",
	fromAllowList: ["clio"],
	namespaceReadPrefixes: ["team/northwind-hr"],
	namespaceWritePrefixes: ["team/northwind-hr"],
	isMaster: false,
	accessTokenHash: "hash-clio",
	clerkOrgSlug: "northwind-hr",
	orgClerkId: "org_NORTHWIND",
	actor: { agentId: "agent_clio", orgSlug: "northwind-hr", agentName: "clio" },
};
/** A Clerk session of the same organisation (its own JWT reaches Convex). */
const CLERK: OAuthContext = {
	...base,
	scopeProfile: "tenant",
	fromAllowList: ["clio"],
	namespaceReadPrefixes: ["team/northwind-hr"],
	namespaceWritePrefixes: ["team/northwind-hr"],
	isMaster: false,
	clerkJwt: "jwt-fixture",
	clerkOrgSlug: "northwind-hr",
};

async function listPeers(
	ctx: OAuthContext,
	toolArgs: Record<string, unknown> = {},
) {
	const handlers = new Map<string, ToolHandler>();
	const reg = (...a: unknown[]) => {
		handlers.set(a[0] as string, a[a.length - 1] as ToolHandler);
		return {};
	};
	const query = vi.fn(async (door: string) =>
		door.startsWith("orgRoster:")
			? [{ name: "clio", agentId: "agent_clio" }]
			: [],
	);
	registerTools(
		{ tool: reg, registerTool: reg } as unknown as McpServer,
		{ query, mutation: vi.fn(), action: vi.fn() } as never,
		ctx,
	);
	const raw = (await handlers.get("list_peers")?.(toolArgs)) as ToolResult;
	expect(raw.isError, raw.content[0]?.text).not.toBe(true);
	return query.mock.calls as [string, Record<string, unknown>][];
}

const listCalls = (calls: [string, Record<string, unknown>][]) =>
	calls.filter(([door]) => door === LIST);

describe("agent visibility: list_peers forwards the verified actor to profiles:listProfiles", () => {
	it("a master with a verified actor sends that actor, read from the verified credential", async () => {
		const calls = listCalls(await listPeers(MASTER_ACTOR_A));
		expect(calls).toHaveLength(1);
		expect(calls[0][1].verifiedActor).toEqual({
			agentId: "agent_station_a",
			orgSlug: "org-alpha",
		});
	});

	it("each master's own actor rides its own call (no constant actor)", async () => {
		const calls = listCalls(await listPeers(MASTER_ACTOR_B));
		expect(calls).toHaveLength(1);
		expect(calls[0][1].verifiedActor).toEqual({
			agentId: "agent_station_b",
			orgSlug: "org-beta",
		});
	});

	it("an actor typed as a tool argument is never what is sent", async () => {
		const forged = { agentId: "agent_forged", orgSlug: "org-forged" };
		const calls = listCalls(
			await listPeers(MASTER_ACTOR_A, { verifiedActor: forged, actor: forged }),
		);
		expect(calls).toHaveLength(1);
		expect(calls[0][1].verifiedActor).toEqual({
			agentId: "agent_station_a",
			orgSlug: "org-alpha",
		});
		// And a master with no verified actor is never handed the typed one.
		const bare = listCalls(
			await listPeers(MASTER, { verifiedActor: forged, actor: forged }),
		);
		expect(bare).toHaveLength(1);
		expect(bare[0][1]).not.toHaveProperty("verifiedActor");
	});

	it("a master without a verified actor sends no actor (the backend decides its scope)", async () => {
		const calls = listCalls(await listPeers(MASTER));
		expect(calls).toHaveLength(1);
		expect(calls[0][1]).not.toHaveProperty("verifiedActor");
		expect(calls[0][1]).not.toHaveProperty("verifiedOrg");
	});

	it("profiles:listProfiles is no longer a withheld claim", () => {
		expect(CLAIM_WITHHELD[LIST]).toBeUndefined();
	});

	it("a scoped seat and a Clerk session never reach profiles:listProfiles: each reads its own org directory", async () => {
		const seat = await listPeers(SEAT);
		expect(seat.map(([d]) => d)).toEqual([
			"orgRoster:getAgentDirectoryForAccessToken",
		]);
		expect(seat[0][1]).toEqual({
			tokenHash: "hash-clio",
			verifiedOrg: { orgSlug: "northwind-hr", orgId: "org_NORTHWIND" },
		});
		const clerk = await listPeers(CLERK);
		expect(clerk.map(([d]) => d)).toEqual(["orgRoster:getMyAgentDirectory"]);
		// A Clerk session's own JWT carries its organisation; no claim is added.
		expect(clerk[0][1]).toEqual({});
	});
});
