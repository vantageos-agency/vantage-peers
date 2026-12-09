/**
 * mcp-server/src/__tests__/parked_task.tool.test.ts
 *
 * Task k1791ds4cf4v457znxvkdzbxs58krvm2 — the "parked" task status at the MCP
 * boundary. Exercises the real tool handlers (registerTools -> captured handler
 * -> real convex-test mutation): create_task / update_task / list_tasks /
 * next_task accept and emit "parked", and unpark_task calls tasks:unpark.
 */

import type { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";
import { convexTest } from "../../../tests/fixtures/convexTestWithServiceAccount";
import { beforeAll, describe, expect, it } from "vitest";
import schema from "../../../convex/schema.js";
import { LOCAL_STDIO_TRUST_CTX } from "../auth.js";
import { registerTools } from "../tools.js";
import { seedFleetAgents } from "../../../tests/lib/seedFleetAgents.js";
import { seedBillableProjects } from "../../../tests/lib/seedBillableProjects.js";

function registered<T>(map: Map<string, T>, name: string): T {
	const found = map.get(name);
	if (found === undefined) throw new Error(`not registered: ${name}`);
	return found;
}

const modules = Object.fromEntries(
	Object.entries(
		import.meta.glob<Record<string, unknown>>("../../../convex/**/*.ts"),
	).filter(([path]) => !path.includes("ragSync") && !path.includes("backfill")),
);

function resolveRef(dotted: string) {
	const [mod, fn] = dotted.split(":");
	return (anyApi as Record<string, Record<string, unknown>>)[mod][fn];
}

// `verifiedActor` is what the wrapped client adds to a VERIFIED_ACTOR_DOORS door from the
// connection's resolved agent (the tool names no one); this fake stands in for it.
function makeFakeConvexClient(
	t: ReturnType<typeof convexTest>,
	actorClaim?: () => { agentId: string; orgSlug: string },
): ConvexHttpClient {
	return {
		query: (name: string, args: unknown) =>
			t.query(resolveRef(name) as never, args as never),
		mutation: (name: string, args: unknown) =>
			t.mutation(
				resolveRef(name) as never,
				(name === "tasks:unpark" && actorClaim !== undefined
					? { ...(args as object), verifiedActor: actorClaim() }
					: args) as never,
			),
		action: (name: string, args: unknown) =>
			t.action(resolveRef(name) as never, args as never),
	} as unknown as ConvexHttpClient;
}

type CapturedTool = {
	name: string;
	handler: (args: unknown) => Promise<unknown>;
};

function captureTools(convex: ConvexHttpClient): Map<string, CapturedTool> {
	const captured = new Map<string, CapturedTool>();
	const fakeServer = {
		tool: (...allArgs: unknown[]) => {
			const name = allArgs[0] as string;
			const handler = allArgs[allArgs.length - 1] as (
				args: unknown,
			) => Promise<unknown>;
			captured.set(name, { name, handler });
		},
		registerTool: (...allArgs: unknown[]) => {
			const name = allArgs[0] as string;
			const handler = allArgs[allArgs.length - 1] as (
				args: unknown,
			) => Promise<unknown>;
			captured.set(name, { name, handler });
		},
	};
	registerTools(fakeServer as never, convex, LOCAL_STDIO_TRUST_CTX);
	return captured;
}

async function callText(tool: CapturedTool, args: unknown): Promise<string> {
	const res = (await tool.handler(args)) as { content?: { text?: string }[] };
	return String(res?.content?.[0]?.text ?? JSON.stringify(res));
}

// A tool's JSON answer, read field by field; a refusal text fails with itself.
async function callJson(
	tool: CapturedTool,
	args: unknown,
): Promise<Record<string, unknown> & { items?: unknown[] }> {
	const text = await callText(tool, args);
	try {
		return JSON.parse(text);
	} catch {
		throw new Error(`${tool.name} did not return JSON: ${text}`);
	}
}

const titlesOf = (rows: unknown): string[] => {
	const list = Array.isArray(rows)
		? rows
		: ((rows as { items?: unknown[] }).items ?? []);
	return (list as { title: string }[]).map((r) => r.title);
};

describe("parked status at the MCP boundary", () => {
	let t: ReturnType<typeof convexTest>;
	let tools: Map<string, CapturedTool>;
	let sigmaClaim: { agentId: string; orgSlug: string };

	beforeAll(async () => {
		t = convexTest(schema as never, modules as never).withIdentity({
			subject: "test-service-account-user-id",
		});
		const agents = await seedFleetAgents(t, ["sigma"]);
		const sigma = await t.run(async (ctx) => await ctx.db.get(agents.sigma));
		sigmaClaim = {
			agentId: agents.sigma as string,
			orgSlug: sigma?.orgSlug ?? "",
		};
		await seedBillableProjects(t);
		// The marker list is data: seed the defaults the way the operator does.
		await t.mutation(
			anyApi.taskBacklogMarkers.seedDefaults as never,
			{} as never,
		);
		tools = captureTools(makeFakeConvexClient(t, () => sigmaClaim));
	});

	const base = {
		project: "test-project",
		assignedTo: "sigma",
		createdBy: "sigma",
		priority: "medium",
	};
	const tool = (name: string) => registered(tools, name);

	it("create_task accepts status 'parked' and emits it", async () => {
		const res = await callJson(tool("create_task"), {
			...base,
			title: "Parked by the tool test",
			status: "parked",
		});
		expect(res.status).toBe("parked");
	});

	it("list_tasks accepts ['parked']; 'open' never returns it (next_task is pinned in convex/tests/tasks/parked.test.ts)", async () => {
		await callJson(tool("create_task"), {
			...base,
			title: "Ready by the tool test",
			status: "todo",
		});
		const parked = await callJson(tool("list_tasks"), {
			assignedTo: "sigma",
			status: ["parked"],
		});
		expect(titlesOf(parked)).toEqual(["Parked by the tool test"]);
		const open = await callJson(tool("list_tasks"), {
			assignedTo: "sigma",
			status: "open",
		});
		expect(titlesOf(open)).toEqual(["Ready by the tool test"]);
	});

	it("a backlog line created as todo is refused with the parked code; update_task parks it", async () => {
		const refused = await callText(tool("create_task"), {
			...base,
			title: "[BACKLOG] adopt the kit",
			status: "todo",
		});
		expect(refused).toContain("TASK_BACKLOG_MARKER_REQUIRES_PARKED");
		const created = await callJson(tool("create_task"), {
			...base,
			title: "Plain work to park",
			status: "todo",
		});
		const upd = await callJson(tool("update_task"), {
			taskId: created.taskId,
			callerOrchestrator: "sigma",
			status: "parked",
		});
		expect(upd.updated).toBe(true);
		const back = await callText(tool("update_task"), {
			taskId: created.taskId,
			callerOrchestrator: "sigma",
			status: "todo",
		});
		expect(back).toContain("TASK_PARKED_USE_UNPARK");
	});

	it("unpark_task calls tasks:unpark and returns the task to todo", async () => {
		const created = await callJson(tool("create_task"), {
			...base,
			title: "Parked then unparked",
			status: "parked",
		});
		// A seat's task is stamped with its organisation; the door judges the target by it.
		await t.run(async (ctx) => {
			const agent = await ctx.db.get(sigmaClaim.agentId as never);
			await ctx.db.patch(
				created.taskId as never,
				{
					orgId: sigmaClaim.orgSlug,
					clerkOrgId: (agent as { clerkOrgId?: string } | null)?.clerkOrgId,
				} as never,
			);
		});
		const res = await callJson(tool("unpark_task"), {
			taskId: created.taskId,
		});
		expect(res).toEqual({ taskId: created.taskId, status: "todo" });
		const row = await callJson(tool("get_task"), { taskId: created.taskId });
		expect(row.status).toBe("todo");
		expect(typeof row.unparkedAt).toBe("number");
		expect(row.unparkedBy).toBe("sigma");
		expect(row.unparkedById).toBe(sigmaClaim.agentId);
	});
});
