/**
 * The agent-directory read behind a typed acting name (actorFromAgentId.ts readDirectory) is called with the
 * claim its caller resolved (claimFor + the acting agent as `verifiedActor`): orgRoster:getAgentDirectoryForAccessToken
 * narrows an MCP-bound master to its verified actor's organisation and refuses a master that carries none, so a
 * read without it would turn every typed name into AGENT_IDENTITY_MISMATCH once the backend half is live. With no
 * claim there is no read at all (fail closed). The claim is resolved by registerTool.ts (bindActingNames), so the
 * module decides no identity itself (backend-doctor R-53).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OAuthContext } from "../auth.js";

const query = vi.fn();
vi.mock("../auth.js", async (orig) => ({
	...(await orig<typeof import("../auth.js")>()),
	internalClient: () => ({ query }),
}));

import {
	AGENT_DIRECTORY_DOOR,
	decideActingNameForResolvedAgent,
} from "../actorFromAgentId.js";

const resolved = { agentId: "agent-self", agentName: "self" };
const ctx = { accessTokenHash: "hash-1" } as OAuthContext;
const claim = {
	verifiedOrg: "org-a",
	verifiedActor: { agentId: "agent-self", orgSlug: "org-a" },
};

beforeEach(() => query.mockReset());

describe("readDirectory is called with the claim its caller resolved", () => {
	it("MUST_PASS: the token hash and the claim reach the directory door", async () => {
		query.mockResolvedValue([{ name: "peer", agentId: "agent-peer" }]);
		const out = await decideActingNameForResolvedAgent(
			ctx,
			resolved,
			"someone",
			claim,
		);
		expect(query).toHaveBeenCalledTimes(1);
		expect(query.mock.calls[0][0]).toBe(AGENT_DIRECTORY_DOOR);
		expect(query.mock.calls[0][1]).toEqual({ tokenHash: "hash-1", ...claim });
		// the directory was read: whatever the decision on the name, it is not the unreadable-directory refusal
		if (!out.ok) expect(out.error).not.toContain("could not be read");
	});

	it("MUST_REFUSE: no claim -> the door is never called and the refusal stays closed", async () => {
		const out = await decideActingNameForResolvedAgent(
			ctx,
			resolved,
			"someone",
			undefined,
		);
		expect(query).not.toHaveBeenCalled();
		expect(out.ok).toBe(false);
		if (!out.ok) expect(out.error).toContain("could not be read");
	});

	it("MUST_REFUSE: a directory the door does not serve reads as no directory", async () => {
		query.mockResolvedValue(null);
		const out = await decideActingNameForResolvedAgent(
			ctx,
			resolved,
			"someone",
			claim,
		);
		expect(out.ok).toBe(false);
		if (!out.ok) expect(out.error).toContain("could not be read");
	});
});
