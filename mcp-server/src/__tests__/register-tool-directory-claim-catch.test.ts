/**
 * Class: a fail-open catch around a security claim. bindActingNames (registerTool.ts) builds the agent
 * directory's claim inside a try; when building it throws, the catch must leave the claim `undefined`, so
 * readDirectory (actorFromAgentId.ts) has no claim, never reads the directory, and the typed acting name is
 * refused closed ("could not be read"). A catch that yields any other value (e.g. `{}`) is still a claim as far
 * as readDirectory is concerned: the door is called with a bare token hash and no organisation, and the
 * refusal is no longer closed by construction.
 *
 * This pins the catch through the real registered send_message handler: the directory claim is made to throw
 * (and only that claim), a name that is not the caller's own is typed, and the directory door must never be
 * called while the call is refused as unreadable.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OAuthContext } from "../auth.js";

const directoryQuery = vi.fn();
vi.mock("../auth.js", async (orig) => ({
	...(await orig<typeof import("../auth.js")>()),
	internalClient: () => ({ query: directoryQuery }),
}));

const DIRECTORY_DOOR = "orgRoster:getAgentDirectoryForAccessToken";
// Partial mock: claimFor throws for the directory door only, every other door (and export) is the real one.
vi.mock("../doorCall.js", async (orig) => {
	const real = await orig<typeof import("../doorCall.js")>();
	return {
		...real,
		claimFor: (...a: Parameters<typeof real.claimFor>) => {
			if (a[1] === DIRECTORY_DOOR) throw new Error("claim not buildable");
			return real.claimFor(...a);
		},
	};
});

import { registerTools } from "../tools.js";

type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>;
type ToolResult = { content: Array<{ text: string }>; isError?: boolean };

/** A master bearer carrying a verified agent credential, shaped as auth.ts builds it. */
const MASTER_ACTOR_A: OAuthContext = {
	clientId: "c",
	userId: "u",
	scopes: ["mcp:full"],
	expiresAt: Date.now() + 3_600_000,
	scopeProfile: "master",
	fromAllowList: ["*"],
	namespaceReadPrefixes: ["*"],
	namespaceWritePrefixes: ["*"],
	isMaster: true,
	viaMasterBearer: true,
	accessTokenHash: "hash-actor",
	actor: {
		agentId: "agent_station_a",
		orgSlug: "org-alpha",
		agentName: "station-a",
	},
};

beforeEach(() => directoryQuery.mockReset());

describe("bindActingNames: a directory claim that cannot be built reads as no claim", () => {
	it("MUST_REFUSE: the catch yields undefined -> no directory read, refused as unreadable", async () => {
		const handlers = new Map<string, ToolHandler>();
		const reg = (...a: unknown[]) => {
			handlers.set(a[0] as string, a[a.length - 1] as ToolHandler);
			return {};
		};
		const clientQuery = vi.fn(async () => []);
		registerTools(
			{ tool: reg, registerTool: reg } as unknown as McpServer,
			{ query: clientQuery, mutation: vi.fn(), action: vi.fn() } as never,
			MASTER_ACTOR_A,
		);

		const out = (await handlers.get("send_message")?.({
			from: "someone-else",
			channel: "pi",
			content: "x",
		})) as ToolResult;

		expect(directoryQuery).not.toHaveBeenCalled();
		const doors = clientQuery.mock.calls.map((c) => String(c[0] as unknown));
		expect(doors.filter((d) => d.startsWith("orgRoster:"))).toEqual([]);
		expect(out.isError).toBe(true);
		expect(out.content[0]?.text).toContain("could not be read");
	});
});
