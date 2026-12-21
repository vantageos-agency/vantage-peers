// ─────────────────────────────────────────────────────────────────────────────
// bulk_delete_tasks.tool.test.ts (task k17cbmyp997394s7e7tsjpqh0d8cgfya)
//
// The MCP mirror of tasks:bulkDelete (RULE #24): registration, the zod args
// schema (status takes EVERY task state, dryRun defaults true), and the tool
// end to end against the real Convex mutation — a preview writes nothing, a
// live run deletes, a bearer whose organisation cannot be resolved is refused
// before Convex is reached.
// ─────────────────────────────────────────────────────────────────────────────

import type { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";
import { beforeEach, describe, expect, it } from "vitest";
import schema from "../../../convex/schema.js";
import { convexTest } from "../../../tests/fixtures/convexTestWithServiceAccount";
import {
	insertTaskRow,
	seedFleetAgents,
} from "../../../tests/lib/seedFleetAgents.js";
import type { OAuthContext } from "../auth.js";
import {
	BULK_DELETE_TASKS_TOOL_DESCRIPTION,
	BULK_DELETE_TASKS_TOOL_NAME,
	bulkDeleteTasksArgsSchema,
	registerTools,
} from "../tools.js";

const modules = Object.fromEntries(
	Object.entries(
		import.meta.glob<Record<string, unknown>>("../../../convex/**/*.ts"),
	).filter(([path]) => !path.includes("ragSync") && !path.includes("backfill")),
);

type T = ReturnType<typeof convexTest>;
type Handler = (args: Record<string, unknown>) => Promise<{
	isError?: boolean;
	content: Array<{ text: string }>;
	structuredContent?: Record<string, unknown>;
}>;

const ref = (dotted: string) => {
	const [mod, fn] = dotted.split(":");
	return (anyApi as Record<string, Record<string, unknown>>)[mod][fn] as never;
};

const FUTURE = Date.now() + 3_600_000;
const NO_ORG: OAuthContext = {
	clientId: "client-x",
	userId: "user-x",
	scopes: ["mcp:full"],
	scopeProfile: "tenant",
	fromAllowList: ["eta"],
	namespaceReadPrefixes: ["team/none"],
	namespaceWritePrefixes: ["team/none"],
	accessTokenHash: "legacy-seat-hash",
	expiresAt: FUTURE,
	isMaster: false,
};
const MASTER: OAuthContext = {
	clientId: "master",
	userId: "master",
	scopes: ["mcp:full"],
	scopeProfile: "master",
	fromAllowList: ["*"],
	namespaceReadPrefixes: ["*"],
	namespaceWritePrefixes: ["*"],
	expiresAt: FUTURE,
	isMaster: true,
};

let t: T;
let service: T;

function harness(ctx: OAuthContext) {
	let reached = 0;
	const client = {
		query: (n: string, a: unknown) => service.query(ref(n), a as never),
		mutation: (n: string, a: unknown) => {
			reached++;
			return service.mutation(ref(n), a as never);
		},
		action: (n: string, a: unknown) => service.action(ref(n), a as never),
	} as unknown as ConvexHttpClient;
	const handlers = new Map<string, Handler>();
	const reg = (...a: unknown[]) => {
		handlers.set(a[0] as string, a[a.length - 1] as Handler);
		return {};
	};
	registerTools({ tool: reg, registerTool: reg } as never, client, ctx);
	return { handlers, reached: () => reached };
}

beforeEach(async () => {
	t = convexTest(schema, modules);
	service = t.withIdentity({
		subject: "test-service-account-user-id",
	} as never);
	await seedFleetAgents(t, ["eta"]);
	await t.run(async (ctx) => {
		const now = Date.now();
		for (let i = 0; i < 3; i++) {
			await insertTaskRow(ctx, {
				title: `purge me ${i}`,
				assignedTo: "eta",
				createdBy: "eta",
				priority: "low",
				status: "done",
				createdAt: now,
				updatedAt: now,
			});
		}
	});
});

const rowCount = () =>
	t.run(async (ctx) => (await ctx.db.query("tasks").collect()).length);

describe("bulk_delete_tasks — registration and args schema", () => {
	it("is named bulk_delete_tasks and its description says it is permanent and creator-only", () => {
		expect(BULK_DELETE_TASKS_TOOL_NAME).toBe("bulk_delete_tasks");
		expect(BULK_DELETE_TASKS_TOOL_DESCRIPTION).toMatch(/cannot be restored/);
		expect(BULK_DELETE_TASKS_TOOL_DESCRIPTION).toMatch(/creator/);
		expect(
			Buffer.byteLength(BULK_DELETE_TASKS_TOOL_DESCRIPTION, "utf8"),
		).toBeLessThanOrEqual(2048);
	});

	it("is registered by registerTools", () => {
		expect(harness(MASTER).handlers.has("bulk_delete_tasks")).toBe(true);
	});

	it("filter is required, dryRun defaults to true, status takes every task state", () => {
		expect(bulkDeleteTasksArgsSchema.parse({ filter: {} }).dryRun).toBe(true);
		expect(
			bulkDeleteTasksArgsSchema.parse({
				filter: { status: "todo" },
				dryRun: false,
			}).dryRun,
		).toBe(false);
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
		expect(() => bulkDeleteTasksArgsSchema.parse({})).toThrow();
		expect(() =>
			bulkDeleteTasksArgsSchema.parse({ filter: { status: "archived" } }),
		).toThrow();
		expect(() =>
			bulkDeleteTasksArgsSchema.parse({ filter: {}, dryRun: "yes" }),
		).toThrow();
	});
});

describe("bulk_delete_tasks — through tasks:bulkDelete", () => {
	it("a preview reports the count and deletes nothing; a live run deletes and returns structuredContent", async () => {
		const { handlers, reached } = harness(MASTER);
		const handler = handlers.get("bulk_delete_tasks");
		const preview = await handler?.({
			filter: { status: "done" },
			dryRun: true,
			callerOrchestrator: "system",
		});
		expect(preview?.isError, preview?.content[0]?.text).not.toBe(true);
		expect(preview?.structuredContent?.count).toBe(3);
		expect(await rowCount()).toBe(3);

		const live = await handler?.({
			filter: { status: "done" },
			dryRun: false,
			callerOrchestrator: "system",
		});
		expect(live?.isError, live?.content[0]?.text).not.toBe(true);
		expect(live?.structuredContent?.count).toBe(3);
		expect(reached()).toBe(2);
		expect(await rowCount()).toBe(0);
	});

	it("a bearer whose organisation cannot be resolved is refused before Convex is reached", async () => {
		const denied = harness(NO_ORG);
		const res = await denied.handlers.get("bulk_delete_tasks")?.({
			filter: { status: "done" },
			dryRun: false,
			callerOrchestrator: "eta",
		});
		expect(res?.isError, res?.content[0]?.text).toBe(true);
		expect(res?.content[0]?.text).toMatch(/RBAC_DENIED/);
		expect(denied.reached()).toBe(0);
		expect(await rowCount()).toBe(3);
	});

	it("an empty filter is refused by the backend (BULK_FILTER_TOO_BROAD), nothing deleted", async () => {
		const { handlers } = harness(MASTER);
		const res = await handlers.get("bulk_delete_tasks")?.({
			filter: {},
			dryRun: false,
			callerOrchestrator: "system",
		});
		expect(res?.isError).toBe(true);
		expect(res?.content[0]?.text).toMatch(/BULK_FILTER_TOO_BROAD/);
		expect(await rowCount()).toBe(3);
	});
});
