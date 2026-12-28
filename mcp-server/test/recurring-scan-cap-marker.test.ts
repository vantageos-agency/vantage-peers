/**
 * list_recurring_tasks carries the backend's SCAN_CAP_EXCEEDED marker into the
 * text the caller reads (task k17bqmh6a4b6nw0rzab50tf98x8fyepa).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { ConvexHttpClient } from "convex/browser";
import { describe, expect, it, vi } from "vitest";
import type { OAuthContext } from "../src/auth.js";
import { registerTools } from "../src/tools.js";

type ToolResult = {
	content: Array<{ text: string }>;
	structuredContent?: Record<string, unknown>;
	isError?: boolean;
};

const MEMBER: OAuthContext = {
	clientId: "client-fixture-alpha",
	userId: "user-fixture-alpha",
	scopes: ["mcp:full"],
	scopeProfile: "tenant",
	fromAllowList: ["alpha"],
	namespaceReadPrefixes: ["team/org-fixture-alpha"],
	namespaceWritePrefixes: ["team/org-fixture-alpha"],
	expiresAt: Date.now() + 3600_000,
	isMaster: false,
	clerkOrgSlug: "org-fixture-alpha",
};

const ROW = {
	_id: "recurring-fixture-001",
	_creationTime: 1780000002000,
	title: "Fixture schedule",
	assignedTo: "alpha",
	createdBy: "alpha",
	priority: "medium",
	cronExpression: "0 9 * * *",
	active: true,
	nextRunAt: 1780000003000,
	createdAt: 1780000002000,
	updatedAt: 1780000002000,
};

const MARK = { truncated: true, code: "SCAN_CAP_EXCEEDED" };

async function call(convexReturns: unknown): Promise<ToolResult> {
	const handlers = new Map<
		string,
		(args: Record<string, unknown>) => Promise<unknown>
	>();
	const register = (...args: unknown[]): unknown => {
		handlers.set(
			args[0] as string,
			args[args.length - 1] as (a: Record<string, unknown>) => Promise<unknown>,
		);
		return {};
	};
	const convex = {
		query: vi.fn().mockResolvedValue(convexReturns),
		mutation: vi.fn().mockResolvedValue(null),
		action: vi.fn().mockResolvedValue(null),
	} as unknown as ConvexHttpClient;
	registerTools(
		{ tool: register, registerTool: register } as unknown as McpServer,
		convex,
		MEMBER,
	);
	const handler = handlers.get("list_recurring_tasks");
	if (!handler) throw new Error("list_recurring_tasks is not registered");
	return (await handler({})) as ToolResult;
}

const textOf = (r: ToolResult) => r.content.map((c) => c.text).join("\n");

describe("list_recurring_tasks at the scan cap", () => {
	it("rows found: the rows, the marker in the text, a cursor to read on", async () => {
		const r = await call({ items: [ROW], ...MARK });
		expect(r.isError).not.toBe(true);
		expect(textOf(r)).toContain("recurring-fixture-001");
		expect(textOf(r)).toContain("SCAN_CAP_EXCEEDED");
		expect(textOf(r)).toContain("INCOMPLETE");
		expect(r.structuredContent).toMatchObject({ truncated: true });
		expect(typeof r.structuredContent?.nextCursor).toBe("string");
	});

	it("nothing found: an error naming the cap, not RBAC and not an empty list", async () => {
		const r = await call({ refused: true, items: [], ...MARK });
		expect(r.isError).toBe(true);
		expect(textOf(r)).toContain("SCAN_CAP_EXCEEDED");
		expect(textOf(r)).toContain("NOT an empty result");
		expect(textOf(r)).not.toContain("RBAC_DENIED");
	});

	it("an ordinary array is unmarked", async () => {
		const r = await call([ROW]);
		expect(r.isError).not.toBe(true);
		expect(textOf(r)).not.toContain("SCAN_CAP_EXCEEDED");
		expect(r.structuredContent).toMatchObject({ truncated: false });
	});
});
