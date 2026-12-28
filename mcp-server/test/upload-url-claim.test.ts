/**
 * generate_upload_url without sha256 (kbMutations:generateUploadUrl), per caller
 * class (task k17bqmh6a4b6nw0rzab50tf98x8fyepa; VantagePeers Cloud + Self-host).
 * The door refuses the fleet service account that carries no claim; no MCP call
 * reaches it that way: a fleet bearer is refused by the tool itself (no team
 * namespace), and an organisation seat sends verifiedOrg.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _setInternalClientForTest, type OAuthContext } from "../src/auth.js";
import { registerTools } from "../src/tools.js";

const OPS_AGENT = "agentdedale00000000000000000001";
const OPS_ORG = "vantage";
const ORG = "acme-hr";

const MASTER_AGENT: OAuthContext = {
	clientId: "client-x",
	userId: "user-x",
	scopes: ["vantage:read", "vantage:write"],
	scopeProfile: "master",
	fromAllowList: ["*"],
	namespaceReadPrefixes: ["*"],
	namespaceWritePrefixes: ["*"],
	expiresAt: Date.now() + 3_600_000,
	isMaster: true,
	accessTokenHash: "hash-x",
	actor: { orgSlug: OPS_ORG, agentName: "dedale", agentId: OPS_AGENT },
};
const CLIENT_SEAT: OAuthContext = {
	...MASTER_AGENT,
	scopeProfile: "p",
	isMaster: false,
	fromAllowList: ["clio"],
	namespaceReadPrefixes: [`team/${ORG}`],
	namespaceWritePrefixes: [`team/${ORG}`],
	actor: undefined,
	clerkOrgSlug: ORG,
	seatAgent: {
		agentId: "agentclio0000000000000000000001",
		orgId: ORG,
		agentName: "clio",
	},
};

type Handler = (args: Record<string, unknown>) => Promise<{
	isError?: boolean;
	content?: Array<{ text?: string }>;
}>;

function uploadUrl(ctx: OAuthContext) {
	const tools = new Map<string, Handler>();
	const reg = (...a: unknown[]) => {
		tools.set(a[0] as string, a[a.length - 1] as Handler);
		return {};
	};
	const server = { tool: reg, registerTool: reg } as unknown as McpServer;
	const mutation = vi.fn(
		async (_name: string, _args: Record<string, unknown>) =>
			"https://upload.example/url",
	);
	const client = { query: vi.fn(), mutation, action: vi.fn() };
	// biome-ignore lint/suspicious/noExplicitAny: test fake ConvexHttpClient
	registerTools(server, client as any, ctx);
	const handler = tools.get("generate_upload_url");
	if (!handler) throw new Error("generate_upload_url was not registered");
	return { run: () => handler({}), mutation };
}

beforeEach(() => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	// biome-ignore lint/suspicious/noExplicitAny: test fake ConvexHttpClient
	_setInternalClientForTest({ query: async () => null } as any);
});
afterEach(() => {
	vi.restoreAllMocks();
	_setInternalClientForTest(null);
});

describe("generate_upload_url without sha256: the claim per caller class", () => {
	it("a fleet bearer is refused by the tool and no door is called", async () => {
		const tools = uploadUrl(MASTER_AGENT);
		await expect(tools.run()).rejects.toThrow(/AUTH_NO_ORG_ID/);
		expect(tools.mutation).not.toHaveBeenCalled();
	});

	it("a client-organisation seat sends verifiedOrg and never an actor", async () => {
		const { run, mutation } = uploadUrl(CLIENT_SEAT);
		const result = await run();
		expect(result.isError, result.content?.[0]?.text).not.toBe(true);
		const [, args] = mutation.mock.calls[0];
		expect(args.verifiedOrg).toEqual({ orgSlug: ORG });
		expect(args).not.toHaveProperty("verifiedActor");
	});
});
