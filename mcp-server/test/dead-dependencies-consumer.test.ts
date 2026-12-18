/**
 * Consumer side of the dead-dependencies contract (task k174cre4s9jrzyabadtm7t4nax8k7dhr).
 * VantagePeers Cloud. The backend adds an optional `deadDependencies` block to
 * checkNewMessagesEnvelope and an optional `dependentsAction` argument to
 * tasks:update and tasks:failTask. This pins what the MCP does with both:
 * - check_messages prints the block when it has entries, and prints nothing for
 *   it when the backend omits it (an older backend);
 * - update_task and fail_task forward dependentsAction when given, and send no
 *   such key when omitted (an older backend rejects an unknown argument).
 * The Convex client is a stub: this pins the RENDER and the ARGUMENTS sent.
 */

import { describe, expect, it } from "vitest";
import type { OAuthContext } from "../src/auth.js";
import { registerTools } from "../src/tools.js";

type ToolResult = { isError?: boolean; content: { text: string }[] };
type Tool = (args: Record<string, unknown>) => Promise<ToolResult>;

const TASK = "k174cre4s9jrzyabadtm7t4nax8k7dhr";
const DEAD = "k177ptn1qrn09ewed80xhy9qtn8fjcq0";

const master: OAuthContext = {
	clientId: "master",
	userId: "master",
	scopes: ["vantage:read", "vantage:write"],
	scopeProfile: "master",
	fromAllowList: ["*"],
	namespaceReadPrefixes: ["*"],
	namespaceWritePrefixes: ["*"],
	expiresAt: Date.now() + 3600_000,
	isMaster: true,
};

function harness(queryResult: unknown) {
	const tools = new Map<string, Tool>();
	const mutations: Array<{ name: string; args: Record<string, unknown> }> = [];
	const server = {
		tool() {},
		registerTool: (name: string, _config: unknown, handler: Tool) => {
			tools.set(name, handler);
		},
	} as never;
	const client = {
		query: async () => queryResult,
		mutation: async (name: string, args: Record<string, unknown>) => {
			mutations.push({ name, args });
			return null;
		},
	};
	// biome-ignore lint/suspicious/noExplicitAny: stub client
	registerTools(server, client as any, master);
	const call = async (tool: string, args: Record<string, unknown>) => {
		const handler = tools.get(tool);
		expect(handler).toBeDefined();
		return (await handler?.(args)) as ToolResult;
	};
	return { call, mutations };
}

const envelope = (extra: Record<string, unknown>) => ({
	messages: [],
	truncated: false,
	nextSince: null,
	...extra,
});

describe("check_messages reads the deadDependencies block", () => {
	it("prints the block, naming the task and its dead dependency", async () => {
		const { call } = harness(
			envelope({
				deadDependencies: {
					entries: [
						{
							taskId: TASK,
							title: "waits on a cancelled task",
							role: "assignee",
							deadDependencies: [{ taskId: DEAD, status: "cancelled" }],
						},
					],
					total: 1,
					truncated: false,
				},
			}),
		);
		const r = await call("check_messages", { recipient: "sigma" });
		expect(r.isError).toBeFalsy();
		const text = r.content.map((c) => c.text).join("\n");
		expect(text).toContain("deadDependencies");
		expect(text).toContain(TASK);
		expect(text).toContain(DEAD);
		expect(text).toContain("cancelled");
	});

	it("prints no block when the backend omits it (older backend)", async () => {
		const { call } = harness(envelope({}));
		const r = await call("check_messages", { recipient: "sigma" });
		expect(r.isError).toBeFalsy();
		const text = r.content.map((c) => c.text).join("\n");
		expect(text).not.toContain("deadDependencies");
	});
});

describe("update_task and fail_task forward dependentsAction", () => {
	it("update_task sends dependentsAction with the cancel", async () => {
		const { call, mutations } = harness(null);
		await call("update_task", {
			taskId: TASK,
			status: "cancelled",
			cancelReason: "superseded by another task",
			dependentsAction: "unlink",
		});
		const m = mutations.find((x) => x.name === "tasks:update");
		expect(m?.args.dependentsAction).toBe("unlink");
	});

	it("update_task sends no dependentsAction key when omitted", async () => {
		const { call, mutations } = harness(null);
		await call("update_task", { taskId: TASK, priority: "low" });
		const m = mutations.find((x) => x.name === "tasks:update");
		expect(m).toBeDefined();
		expect("dependentsAction" in (m?.args ?? {})).toBe(false);
	});

	it("fail_task sends dependentsAction when given, and no key when omitted", async () => {
		const a = harness(null);
		await a.call("fail_task", {
			taskId: TASK,
			failureNote: "attempted and did not succeed",
			dependentsAction: "cancel",
		});
		expect(
			a.mutations.find((x) => x.name === "tasks:failTask")?.args
				.dependentsAction,
		).toBe("cancel");

		const b = harness(null);
		await b.call("fail_task", {
			taskId: TASK,
			failureNote: "attempted and did not succeed",
		});
		const m = b.mutations.find((x) => x.name === "tasks:failTask");
		expect(m).toBeDefined();
		expect("dependentsAction" in (m?.args ?? {})).toBe(false);
	});
});
