/**
 * update_task carries completionNote (task k17eq21ab8da31mhkv7n0a4dm98959b9).
 *
 * `tasks:update` (convex/tasks.ts) has accepted `completionNote` since the
 * completion-note feature, and its done-closure gate reads
 * `patch.completionNote ?? task.completionNote`. The MCP tool schema did not
 * list it, so a strict schema refused the evidence note on review/done.
 *
 *   SCHEMA    the update_task input schema accepts completionNote (optional)
 *   FORWARD   update_task status=done + completionNote sends it to tasks:update
 *   ABSENT    no completionNote given -> no completionNote key sent
 */
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import type { OAuthContext } from "../src/auth.js";
import { registerTools } from "../src/tools.js";

type Result = {
	isError?: boolean;
	content: Array<{ type: string; text: string }>;
};
type Handler = (args: Record<string, unknown>) => Promise<Result>;
type Call = { kind: string; name: string; args: Record<string, unknown> };

function seat(): OAuthContext {
	return {
		clientId: "client-clio",
		userId: "user-clio",
		scopes: ["vantage:read", "vantage:write"],
		scopeProfile: "clio-acme-hr",
		fromAllowList: ["clio", "helios"],
		namespaceReadPrefixes: ["team/acme-hr"],
		namespaceWritePrefixes: ["team/acme-hr"],
		expiresAt: Date.now() + 3_600_000,
		isMaster: false,
		accessTokenHash: "hash-clio",
		clerkOrgSlug: "acme-hr",
		seatAgent: {
			agentId: "jh72scrneffpeqwy51rg8hny1x8fv2c4",
			orgId: "acme-hr",
			agentName: "clio",
		},
	};
}

function harness() {
	const handlers = new Map<string, Handler>();
	const shapes = new Map<string, z.ZodTypeAny>();
	const reg = (...a: unknown[]) => {
		handlers.set(a[0] as string, a[a.length - 1] as Handler);
		const config = a[1] as { inputSchema?: z.ZodTypeAny } | undefined;
		if (config?.inputSchema) shapes.set(a[0] as string, config.inputSchema);
		return {};
	};
	const calls: Call[] = [];
	const convex = {
		query: async (name: string, args: Record<string, unknown>) => {
			calls.push({ kind: "query", name, args });
			if (name.startsWith("orgRoster:")) return ["clio", "helios"];
			return [];
		},
		mutation: async (name: string, args: Record<string, unknown>) => {
			calls.push({ kind: "mutation", name, args });
			return "doc-id";
		},
		action: async () => null,
	} as unknown as Parameters<typeof registerTools>[1];
	registerTools(
		{ registerTool: reg, tool: reg } as unknown as Parameters<
			typeof registerTools
		>[0],
		convex,
		seat(),
	);
	const call = (tool: string, args: Record<string, unknown>) => {
		const h = handlers.get(tool);
		if (!h) throw new Error(`${tool} not registered`);
		return h(args);
	};
	const to = (name: string) =>
		calls.filter((c) => c.kind === "mutation" && c.name === name);
	return { call, to, shapes };
}

const TASK_ID = "k17aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NOTE =
	"Shipped in PR #1999, commit 50d0f5ab; 18/18 targeted tests green.";

describe("SCHEMA — update_task lists completionNote", () => {
	it("accepts a completionNote string and still accepts its absence", () => {
		const schema = harness().shapes.get("update_task");
		expect(schema).toBeDefined();
		expect(
			schema?.safeParse({
				taskId: TASK_ID,
				status: "done",
				completionNote: NOTE,
			}).success,
		).toBe(true);
		expect(schema?.safeParse({ taskId: TASK_ID, status: "done" }).success).toBe(
			true,
		);
		expect(
			schema?.safeParse({ taskId: TASK_ID, completionNote: 42 }).success,
		).toBe(false);
	});
});

describe("FORWARD / ABSENT — tasks:update receives the note", () => {
	it("status done + completionNote forwards completionNote verbatim", async () => {
		const h = harness();
		const res = await h.call("update_task", {
			taskId: TASK_ID,
			callerOrchestrator: "clio",
			status: "done",
			completionNote: NOTE,
		});
		expect(res.isError).toBeFalsy();
		const sent = h.to("tasks:update")[0]?.args;
		expect(sent?.status).toBe("done");
		expect(sent?.completionNote).toBe(NOTE);
	});

	it("without completionNote, no completionNote key is sent", async () => {
		const h = harness();
		await h.call("update_task", {
			taskId: TASK_ID,
			callerOrchestrator: "clio",
			priority: "high",
		});
		expect(h.to("tasks:update")[0]?.args).not.toHaveProperty("completionNote");
	});
});
