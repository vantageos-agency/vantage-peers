/**
 * Day 92 C0.6 — pause_recurring_task + resume_recurring_task + delete_recurring_task master-only gate.
 *
 * Revised by task k170ahhzv5dsczsgsh20mr4fah8hfbk4: the MCP no longer gates the
 * three tools on master scope. The Convex door (authorizeScheduleActor) decides
 * on the forwarded agent ID; a non-master bearer with NO agent ID is the human
 * path there and is refused by the door (role-not-writer), and the MCP relays
 * that refusal unchanged. The agent poles live in recurring-task-agent-door.test.ts.
 *
 * Mission: k57a36y8w5t085bqr23dsmvb2d882506
 * Eta C0 endorsement DM: jn7fhtjdw2yakwwm1p1v6scb9x882ccv
 * Pi auth token: k17f493gw0cpbr3nxkvcc09ngn884n22
 */

import { describe, expect, it } from "vitest";
import type { OAuthContext } from "../src/auth.js";
import { registerTools } from "../src/tools.js";

// ─────────────────────────────────────────────────────────────────────────────
// Mock infrastructure
// ─────────────────────────────────────────────────────────────────────────────

type CapturedTool = {
	name: string;
	handler: (args: Record<string, unknown>) => Promise<unknown>;
};

function captureTools(oauthCtx?: OAuthContext): Map<string, CapturedTool> {
	const tools = new Map<string, CapturedTool>();
	const mockServer = {
		tool: (
			name: string,
			_description: string,
			_schema: Record<string, unknown>,
			_annotations: Record<string, unknown>,
			handler: (args: Record<string, unknown>) => Promise<unknown>,
		) => {
			tools.set(name, { name, handler });
		},
		registerTool: (
			name: string,
			_config: { description?: string },
			handler: (args: Record<string, unknown>) => Promise<unknown>,
		) => {
			tools.set(name, { name, handler });
		},
	} as Parameters<typeof registerTools>[0];

	// Answers like convex/recurringTasks.ts authorizeScheduleActor: a non-master
	// caller with no forwarded agent ID is the HUMAN path, and a bearer with no
	// writer role is refused there (role-not-writer). The master is served.
	const nonMaster = oauthCtx !== undefined && oauthCtx.isMaster !== true;
	const mockConvex = {
		query: async () => null,
		mutation: async (_name: string, args: Record<string, unknown>) => {
			if (nonMaster && args.verifiedActor === undefined) {
				throw Object.assign(new Error("[Request ID: x] Server Error"), {
					data: 'RBAC_DENIED: member role is not a writer role — {"reason":"role-not-writer"}',
				});
			}
			return { taskId: "mock-id", paused: true, resumed: true, removed: true };
		},
		action: async () => null,
	} as Parameters<typeof registerTools>[1];

	registerTools(mockServer, mockConvex, oauthCtx);
	return tools;
}

function buildScopedCtx(overrides: Partial<OAuthContext> = {}): OAuthContext {
	return {
		clientId: "alpha-client",
		userId: "alpha-user",
		scopes: ["vantage:read", "vantage:write"],
		scopeProfile: "alpha-test-trio",
		fromAllowList: ["Alpha", "alpha"],
		namespaceReadPrefixes: ["orchestrator/Alpha"],
		namespaceWritePrefixes: ["orchestrator/Alpha"],
		expiresAt: Date.now() + 3600_000,
		isMaster: false,
		// A working non-master bearer's organisation resolves to an ID: one without gets
		// no client at all (authenticatedConvexClient.ts refusingClient), and the door call
		// path (doorCall.ts) refuses it typed.
		orgClerkId: "org_alpha",
		...overrides,
	};
}

function buildMasterCtx(): OAuthContext {
	return {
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
}

type ToolResult = {
	content?: Array<{ text?: string }>;
	isError?: boolean;
};

async function callTool(
	toolName: string,
	args: Record<string, unknown>,
	oauthCtx?: OAuthContext,
): Promise<ToolResult> {
	const tools = captureTools(oauthCtx);
	const tool = tools.get(toolName);
	if (!tool) throw new Error(`Tool '${toolName}' not registered`);
	return (await tool.handler(args)) as ToolResult;
}

function getText(result: ToolResult): string {
	return result.content?.[0]?.text ?? "";
}

const recurringArgs = { taskId: "mock-recurring-task-id" };

// ─────────────────────────────────────────────────────────────────────────────
// C0.6 — pause_recurring_task
// ─────────────────────────────────────────────────────────────────────────────

describe("C0.6 — pause_recurring_task door-decided gate", () => {
	it("non-master bearer with no agent ID → the door's refusal, relayed (no MCP master gate)", async () => {
		const result = await callTool(
			"pause_recurring_task",
			recurringArgs,
			buildScopedCtx(),
		);
		expect(result.isError).toBe(true);
		expect(getText(result)).toContain("role-not-writer");
		expect(getText(result)).not.toMatch(/requires master scope/);
	});

	it("happy path: master bearer → passes through", async () => {
		const result = await callTool(
			"pause_recurring_task",
			recurringArgs,
			buildMasterCtx(),
		);
		expect(result.isError).toBeFalsy();
		expect(getText(result)).not.toMatch(/Forbidden/i);
	});

	it("no oauthCtx → REFUSED (absence is never master)", async () => {
		const result = await callTool(
			"pause_recurring_task",
			recurringArgs,
			undefined,
		);
		expect(result.isError).toBe(true);
		expect(getText(result)).toMatch(/master/i);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// C0.6 — resume_recurring_task
// ─────────────────────────────────────────────────────────────────────────────

describe("C0.6 — resume_recurring_task door-decided gate", () => {
	it("non-master bearer with no agent ID → the door's refusal, relayed (no MCP master gate)", async () => {
		const result = await callTool(
			"resume_recurring_task",
			recurringArgs,
			buildScopedCtx(),
		);
		expect(result.isError).toBe(true);
		expect(getText(result)).toContain("role-not-writer");
		expect(getText(result)).not.toMatch(/requires master scope/);
	});

	it("happy path: master bearer → passes through", async () => {
		const result = await callTool(
			"resume_recurring_task",
			recurringArgs,
			buildMasterCtx(),
		);
		expect(result.isError).toBeFalsy();
		expect(getText(result)).not.toMatch(/Forbidden/i);
	});

	it("no oauthCtx → REFUSED (absence is never master)", async () => {
		const result = await callTool(
			"resume_recurring_task",
			recurringArgs,
			undefined,
		);
		expect(result.isError).toBe(true);
		expect(getText(result)).toMatch(/master/i);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// C0.6 — delete_recurring_task
// ─────────────────────────────────────────────────────────────────────────────

describe("C0.6 — delete_recurring_task door-decided gate", () => {
	it("non-master bearer with no agent ID → the door's refusal, relayed (no MCP master gate)", async () => {
		const result = await callTool(
			"delete_recurring_task",
			recurringArgs,
			buildScopedCtx(),
		);
		expect(result.isError).toBe(true);
		expect(getText(result)).toContain("role-not-writer");
		expect(getText(result)).not.toMatch(/requires master scope/);
	});

	it("happy path: master bearer → passes through", async () => {
		const result = await callTool(
			"delete_recurring_task",
			recurringArgs,
			buildMasterCtx(),
		);
		expect(result.isError).toBeFalsy();
		expect(getText(result)).not.toMatch(/Forbidden/i);
	});

	it("no oauthCtx → REFUSED (absence is never master)", async () => {
		const result = await callTool(
			"delete_recurring_task",
			recurringArgs,
			undefined,
		);
		expect(result.isError).toBe(true);
		expect(getText(result)).toMatch(/master/i);
	});
});
