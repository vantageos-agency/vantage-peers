// ─────────────────────────────────────────────────────────────────────────────
// bulk_delete_tasks.tool.test.ts (task k17cbmyp997394s7e7tsjpqh0d8cgfya)
//
// The MCP mirror of tasks:bulkDelete (RULE #24): registration, the zod args
// schema (status takes EVERY task state, dryRun defaults true, no acting name),
// and the call it makes: the exact args plus the seat's verified actor, a
// backend refusal relayed verbatim, an unresolved bearer refused before Convex.
// The caller gate itself (creator by agent ID, own organisation, claimless
// refused) is the Convex door's, pinned in convex/__tests__/bulkDeleteTasks.test.ts.
// ─────────────────────────────────────────────────────────────────────────────

import type { McpServer } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	_resetUnattributedClaimsForTest,
	_setInternalClientForTest,
	ACTOR_CREDENTIAL_MODE_ENV,
	type OAuthContext,
} from "../auth.js";
import { MCP_CALLED_FUNCTIONS } from "../backendContract.js";
import {
	BULK_DELETE_TASKS_TOOL_DESCRIPTION,
	BULK_DELETE_TASKS_TOOL_NAME,
	bulkDeleteTasksArgsSchema,
	registerTools,
} from "../tools.js";

const CLIO_ID = "agentclio0000000000000000000001";
const ORG = "acme-hr";

const base: OAuthContext = {
	clientId: "client-x",
	userId: "user-x",
	scopes: ["vantage:read", "vantage:write"],
	scopeProfile: "p",
	fromAllowList: ["clio"],
	namespaceReadPrefixes: ["orchestrator/clio"],
	namespaceWritePrefixes: ["orchestrator/clio"],
	expiresAt: Date.now() + 3_600_000,
	isMaster: false,
	accessTokenHash: "hash-x",
};
const SEAT: OAuthContext = {
	...base,
	clerkOrgSlug: ORG,
	seatAgent: { agentId: CLIO_ID, orgId: ORG, agentName: "clio" },
};
const UNRESOLVED: OAuthContext = { ...base, seatAgent: null };

type Handler = (args: Record<string, unknown>) => Promise<{
	isError?: boolean;
	content?: Array<{ text?: string }>;
}>;
type Call = { name: string; args: Record<string, unknown> };

async function run(
	ctx: OAuthContext,
	args: Record<string, unknown>,
	opts: { throws?: Error; result?: unknown } = {},
) {
	const tools = new Map<string, Handler>();
	const reg = (...a: unknown[]) => {
		tools.set(a[0] as string, a[a.length - 1] as Handler);
		return {};
	};
	const server = { tool: reg, registerTool: reg } as unknown as McpServer;
	const calls: Call[] = [];
	const make = () =>
		vi.fn(async (name: string, a: Record<string, unknown>) => {
			calls.push({ name, args: a });
			if (opts.throws) throw opts.throws;
			return opts.result ?? null;
		});
	registerTools(
		server,
		{ query: make(), mutation: make(), action: make() } as never,
		ctx,
	);
	const handler = tools.get(BULK_DELETE_TASKS_TOOL_NAME);
	if (!handler) throw new Error("bulk_delete_tasks was not registered");
	const r = await handler(args);
	return {
		calls,
		refused: r.isError === true,
		text: r.content?.[0]?.text ?? "",
	};
}

let savedMode: string | undefined;
beforeEach(() => {
	savedMode = process.env[ACTOR_CREDENTIAL_MODE_ENV];
	process.env[ACTOR_CREDENTIAL_MODE_ENV] = "permissive";
	_resetUnattributedClaimsForTest();
	vi.spyOn(console, "error").mockImplementation(() => {});
	_setInternalClientForTest({ query: async () => null } as never);
});
afterEach(() => {
	if (savedMode === undefined) delete process.env[ACTOR_CREDENTIAL_MODE_ENV];
	else process.env[ACTOR_CREDENTIAL_MODE_ENV] = savedMode;
	vi.restoreAllMocks();
	_resetUnattributedClaimsForTest();
	_setInternalClientForTest(null);
});

describe("bulk_delete_tasks — registration and args schema", () => {
	it("is named bulk_delete_tasks; the description says it is permanent and creator-only; the backend manifest lists its door", () => {
		expect(BULK_DELETE_TASKS_TOOL_NAME).toBe("bulk_delete_tasks");
		expect(BULK_DELETE_TASKS_TOOL_DESCRIPTION).toMatch(/cannot be restored/);
		expect(BULK_DELETE_TASKS_TOOL_DESCRIPTION).toMatch(/you created/);
		expect(
			Buffer.byteLength(BULK_DELETE_TASKS_TOOL_DESCRIPTION, "utf8"),
		).toBeLessThanOrEqual(2048);
		expect(MCP_CALLED_FUNCTIONS).toContain("tasks:bulkDelete");
	});

	it("filter is required, dryRun defaults to true, status takes every task state, and no acting name is an argument", () => {
		expect(bulkDeleteTasksArgsSchema.parse({ filter: {} }).dryRun).toBe(true);
		for (const status of [
			"todo",
			"in_progress",
			"review",
			"blocked",
			"done",
			"cancelled",
			"failed",
			"parked",
		]) {
			expect(
				bulkDeleteTasksArgsSchema.parse({ filter: { status } }).filter.status,
			).toBe(status);
		}
		expect(Object.keys(bulkDeleteTasksArgsSchema.shape)).not.toContain(
			"callerOrchestrator",
		);
		expect(() => bulkDeleteTasksArgsSchema.parse({})).toThrow();
		expect(() =>
			bulkDeleteTasksArgsSchema.parse({ filter: { status: "archived" } }),
		).toThrow();
		expect(() =>
			bulkDeleteTasksArgsSchema.parse({ filter: {}, dryRun: "yes" }),
		).toThrow();
	});
});

describe("bulk_delete_tasks — the call it makes", () => {
	it("calls tasks:bulkDelete with the filter, the dry-run default and the seat's verified actor", async () => {
		const result = { count: 3, sampleIds: [], bulkRunId: "bulkdel-1-ab" };
		const r = await run(
			SEAT,
			{ filter: { status: "done", assignedToAgentId: CLIO_ID }, dryRun: true },
			{ result },
		);
		expect(r.refused, r.text).toBe(false);
		expect(r.calls).toHaveLength(1);
		expect(r.calls[0].name).toBe("tasks:bulkDelete");
		expect(r.calls[0].args).toEqual({
			filter: { status: "done", assignedToAgentId: CLIO_ID },
			dryRun: true,
			verifiedActor: { agentId: CLIO_ID, orgSlug: ORG },
		});
		expect(JSON.parse(r.text)).toEqual(result);
	});

	it("a live run forwards dryRun=false", async () => {
		const r = await run(
			SEAT,
			{ filter: { status: "done" }, dryRun: false },
			{ result: { count: 0, sampleIds: [], bulkRunId: "bulkdel-1-ab" } },
		);
		expect(r.calls[0].args.dryRun).toBe(false);
	});

	it("relays a backend refusal verbatim", async () => {
		const msg = "RBAC_DENIED: bulk-delete-not-creator";
		const r = await run(
			SEAT,
			{ filter: { status: "done" }, dryRun: false },
			{ throws: new Error(msg) },
		);
		expect(r.refused).toBe(true);
		expect(r.text).toContain(msg);
	});

	it("a bearer whose organisation cannot be resolved is refused before Convex is reached", async () => {
		const r = await run(UNRESOLVED, {
			filter: { status: "done" },
			dryRun: false,
		});
		expect(r.refused).toBe(true);
		expect(r.text).toMatch(/RBAC_DENIED/);
		expect(r.calls).toHaveLength(0);
	});
});
