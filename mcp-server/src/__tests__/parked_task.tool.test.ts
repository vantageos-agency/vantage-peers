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

function makeFakeConvexClient(
	t: ReturnType<typeof convexTest>,
): ConvexHttpClient {
	return {
		query: (name: string, args: unknown) =>
			t.query(resolveRef(name) as never, args as never),
		mutation: (name: string, args: unknown) =>
			t.mutation(resolveRef(name) as never, args as never),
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

describe("parked status at the MCP boundary", () => {
	let t: ReturnType<typeof convexTest>;
	let tools: Map<string, CapturedTool>;

	beforeAll(async () => {
		t = convexTest(schema as never, modules as never).withIdentity({
			subject: "test-service-account-user-id",
		});
		await seedFleetAgents(t, ["sigma"]);
		await seedBillableProjects(t);
		// The marker list is data: seed the defaults the way the operator does.
		await t.mutation(
			anyApi.taskBacklogMarkers.seedDefaults as never,
			{} as never,
		);
		tools = captureTools(makeFakeConvexClient(t));
	});

	const base = {
		project: "test-project",
		assignedTo: "sigma",
		createdBy: "sigma",
		priority: "medium",
	};

	it("create_task accepts status 'parked' and emits it", async () => {
		const res = JSON.parse(
			await callText(registered(tools, "create_task"), {
				...base,
				title: "Parked by the tool test",
				status: "parked",
			}),
		);
		expect(res.status).toBe("parked");
	});

	it("list_tasks accepts status ['parked']; ['open'] and next_task never return it", async () => {
		const todo = JSON.parse(
			await callText(registered(tools, "create_task"), {
				...base,
				title: "Ready by the tool test",
				status: "todo",
			}),
		);
		const parkedRows = JSON.parse(
			await callText(registered(tools, "list_tasks"), {
				assignedTo: "sigma",
				status: ["parked"],
			}),
		);
		const parkedList = Array.isArray(parkedRows)
			? parkedRows
			: parkedRows.items;
		expect(parkedList.map((r: { title: string }) => r.title)).toEqual([
			"Parked by the tool test",
		]);
		const openRows = JSON.parse(
			await callText(registered(tools, "list_tasks"), {
				assignedTo: "sigma",
				status: ["open"],
			}),
		);
		const openList = Array.isArray(openRows) ? openRows : openRows.items;
		expect(openList.map((r: { title: string }) => r.title)).toEqual([
			"Ready by the tool test",
		]);
		const next = JSON.parse(
			await callText(registered(tools, "next_task"), { assignedTo: "sigma" }),
		);
		expect(next.found).toBe(true);
		expect(next.task._id).toBe(todo.taskId);
	});

	it("a backlog line created as todo is refused with the parked code; update_task parks it", async () => {
		const refused = await callText(registered(tools, "create_task"), {
			...base,
			title: "[BACKLOG] adopt the kit",
			status: "todo",
		});
		expect(refused).toContain("TASK_BACKLOG_MARKER_REQUIRES_PARKED");
		const created = JSON.parse(
			await callText(registered(tools, "create_task"), {
				...base,
				title: "Plain work to park",
				status: "todo",
			}),
		);
		const upd = JSON.parse(
			await callText(registered(tools, "update_task"), {
				taskId: created.taskId,
				callerOrchestrator: "sigma",
				status: "parked",
			}),
		);
		expect(upd.updated).toBe(true);
		const back = await callText(registered(tools, "update_task"), {
			taskId: created.taskId,
			callerOrchestrator: "sigma",
			status: "todo",
		});
		expect(back).toContain("TASK_PARKED_USE_UNPARK");
	});

	it("unpark_task calls tasks:unpark and returns the task to todo", async () => {
		const created = JSON.parse(
			await callText(registered(tools, "create_task"), {
				...base,
				title: "Parked then unparked",
				status: "parked",
			}),
		);
		const res = JSON.parse(
			await callText(registered(tools, "unpark_task"), {
				taskId: created.taskId,
				callerOrchestrator: "sigma",
			}),
		);
		expect(res).toEqual({ taskId: created.taskId, status: "todo" });
		const row = JSON.parse(
			await callText(registered(tools, "get_task"), { taskId: created.taskId }),
		);
		expect(row.status).toBe("todo");
		expect(typeof row.unparkedAt).toBe("number");
		expect(row.unparkedBy).toBe("sigma");
	});
});
