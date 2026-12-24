/// <reference types="vite/client" />
/**
 * errorMonitorIngestPolled -- the host poller (scripts/error-monitor-host-poll.mjs)
 * fetches the prod log stream; Convex keeps the bookkeeping and writes the task. `errorMonitorIngest:ingestPolled` must process the entries
 * EXACTLY like the in-Convex poll action does.
 *
 * Poles:
 *   - parity: same entries -> same errorLogs rows, same cursor, same health
 *     records, and the same task;
 *   - shape only: no task title/description carries message text;
 *   - the in-Convex path (pollDeploymentLogs) is unchanged by the refactor;
 *   - a refusal-to-ingest (kill switch) is recorded loudly, cursor untouched.
 */
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);
const makeT = () => convexTest(schema, modules);
type T = ReturnType<typeof makeT>;

const DEP = "prod-logs";
const REPO = "vantageos-agency/vantage-peers";
const LOG_VALUE = "marie.curie@laboratoire-curie.fr";
const KEY_SENTINEL = "SENTINEL-DEPLOY-KEY-3c1d";
const NOW = Date.UTC(2026, 10, 29, 10, 0, 0);

const ENTRIES = [
	{
		kind: "Completion",
		identifier: "billing:charge",
		error: `Uncaught Error: Cannot charge ${LOG_VALUE} for invoice 4412\n    at handler (../convex/billing.ts:88:13)`,
		logLines: ["line one", `line two ${LOG_VALUE}`],
		timestamp: 1,
	},
	{
		kind: "Completion",
		identifier: "billing:refund",
		error: `Uncaught Error: Cannot charge ${LOG_VALUE} for invoice 4412\n    at handler (../convex/billing.ts:88:13)`,
		logLines: ["only one"],
		timestamp: 2,
	},
	{ kind: "Start", identifier: "billing:charge", error: null, timestamp: 3 },
	{
		kind: "Completion",
		identifier: "billing:charge",
		error: null,
		success: true,
		timestamp: 4,
	},
];
const NEXT_CURSOR = 1234;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
	process.env.TEST_DEPLOY_KEY = KEY_SENTINEL;
	process.env.GITHUB_TOKEN = "ghp_TESTTOKENVALUE";
	delete process.env.AUTO_IRP_PAUSED;
	delete process.env.DEPLOY_WINDOW_UNTIL_MS;
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	delete process.env.TEST_DEPLOY_KEY;
	delete process.env.GITHUB_TOKEN;
	delete process.env.AUTO_IRP_PAUSED;
	delete process.env.DEPLOY_WINDOW_UNTIL_MS;
});

async function seedDeployment(
	t: T,
	active: boolean,
	githubRepo = REPO,
): Promise<Id<"monitoredDeployments">> {
	return await t.run(async (ctx) => {
		return await ctx.db.insert("monitoredDeployments", {
			name: DEP,
			deploymentUrl: "https://example.convex.cloud",
			deployKeyEnvVar: "TEST_DEPLOY_KEY",
			githubRepo,
			orchestrator: "sigma",
			active,
			createdAt: NOW,
		});
	});
}

// The hash of the group both paths compute (module `billing` + message).
async function groupHash(): Promise<string> {
	const { computeGroupKey } = await import("../errorMonitorGroupKey");
	const { simpleHash } = await import("../errorMonitorPollPlan");
	return simpleHash(computeGroupKey("billing", ENTRIES[0].error as string));
}

// A row one occurrence short of the recurrence threshold: the next occurrence
// crosses it, so the poll must hand over / file an issue.
async function seedAlmostThreshold(t: T) {
	const hash = await groupHash();
	await t.run(async (ctx) => {
		await ctx.db.insert("errorLogs", {
			hash,
			deployment: DEP,
			functionName: "billing:charge, billing:refund",
			errorMessage: "seed",
			firstSeen: NOW - 3_600_000,
			lastSeen: NOW - 1_800_000,
			count: 2,
			githubRepo: REPO,
			issueCreated: false,
		});
	});
}

const normalizedState = async (t: T) =>
	await t.run(async (ctx) => {
		const rows = await ctx.db.query("errorLogs").collect();
		const dep = await ctx.db.query("monitoredDeployments").collect();
		const cfg = await ctx.db.query("errorMonitorConfig").collect();
		return {
			rows: rows.map((r) => ({
				hash: r.hash,
				deployment: r.deployment,
				functionName: r.functionName,
				errorMessage: r.errorMessage,
				stackTrace: r.stackTrace,
				count: r.count,
				firstSeen: r.firstSeen,
				lastSeen: r.lastSeen,
			})),
			cursors: dep.map((d) => d.lastCursor ?? null),
			config: cfg.map((c) => ({ key: c.key, value: c.value })).sort((a, b) =>
				a.key.localeCompare(b.key),
			),
		};
	});

const taskShapes = async (t: T) =>
	await t.run(async (ctx) =>
		(await ctx.db.query("tasks").collect()).map((task) => ({
			title: task.title,
			// The errorLogs row ID differs between the two worlds.
			description: task.description?.replace(/\*\*Error log ID:\*\* \S+/, ""),
			assignedTo: task.assignedTo,
			priority: task.priority,
			project: task.project,
			tags: task.tags,
		})),
	);

describe("ingestPolled -- parity with the in-Convex poll action", () => {
	test("same rows, same cursor, same health records, same task", async () => {
		// World A: the action path.
		vi.stubGlobal(
			"fetch",
			vi.fn().mockImplementation(async (url: string) => {
				if (url.includes("stream_function_logs")) {
					return {
						ok: true,
						status: 200,
						json: async () => ({ entries: ENTRIES, newCursor: NEXT_CURSOR }),
					};
				}
				return { ok: false, status: 404, json: async () => ({}) };
			}),
		);
		const a = makeT();
		await seedDeployment(a, true);
		await seedAlmostThreshold(a);
		await a.action(internal.errorMonitorActions.pollDeploymentLogs, {
			deploymentName: DEP,
			deploymentUrl: "https://example.convex.cloud",
			deployKeyEnvVar: "TEST_DEPLOY_KEY",
			githubRepo: REPO,
			orchestrator: "sigma",
		});
		const stateA = await normalizedState(a);
		const tasksA = await taskShapes(a);
		expect(tasksA).toHaveLength(1);

		// World B: the host path -- no fetch at all inside Convex.
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("no network")));
		const b = makeT();
		const id = await seedDeployment(b, false);
		await seedAlmostThreshold(b);
		const result = await b.mutation(internal.errorMonitorIngest.ingestPolled, {
			deploymentId: id,
			entries: ENTRIES,
			cursor: NEXT_CURSOR,
		});
		const stateB = await normalizedState(b);

		expect(stateB.rows).toEqual(stateA.rows);
		expect(stateB.cursors).toEqual(stateA.cursors);
		expect(stateB.config.map((c) => c.key)).toEqual(
			stateA.config.map((c) => c.key),
		);
		expect(fetch).not.toHaveBeenCalled();
		expect(result).toEqual({
			tasksCreated: 1,
			tasksAlreadyOpen: 0,
			failed: 0,
		});
		expect(await taskShapes(b)).toEqual(tasksA);
	});

	test("below the threshold: rows and cursor advance, no task", async () => {
		const t = makeT();
		const id = await seedDeployment(t, false);
		const r = await t.mutation(internal.errorMonitorIngest.ingestPolled, {
			deploymentId: id,
			entries: ENTRIES,
			cursor: NEXT_CURSOR,
		});
		expect(r.tasksCreated).toBe(0);
		expect(await taskShapes(t)).toEqual([]);
		const s = await normalizedState(t);
		expect(s.rows).toHaveLength(1);
		expect(s.rows[0].count).toBe(1);
		expect(s.cursors).toEqual([NEXT_CURSOR]);
		expect(s.config.map((c) => c.key)).toEqual([`monitorPollOk:${DEP}`]);
	});

	test("no cursor: entries are processed, the cursor and the recovery marker wait", async () => {
		const t = makeT();
		const id = await seedDeployment(t, false);
		await t.mutation(internal.errorMonitorIngest.ingestPolled, {
			deploymentId: id,
			entries: ENTRIES,
		});
		const s = await normalizedState(t);
		expect(s.rows).toHaveLength(1);
		expect(s.cursors).toEqual([null]);
		expect(s.config).toEqual([]);
	});
});

describe("ingestPolled -- shape only", () => {
	test("no task and no answer carries message text", async () => {
		const t = makeT();
		const id = await seedDeployment(t, false);
		await seedAlmostThreshold(t);
		const r = await t.mutation(internal.errorMonitorIngest.ingestPolled, {
			deploymentId: id,
			entries: ENTRIES,
			cursor: NEXT_CURSOR,
		});
		const shapes = await taskShapes(t);
		expect(shapes).toHaveLength(1);
		const everything = JSON.stringify([r, shapes]);
		expect(everything).not.toContain(LOG_VALUE);
		expect(everything).not.toContain("invoice 4412");
		expect(everything).not.toContain("line two");
		expect(shapes[0].title).toContain("billing:charge");
	});

	test("a transient retry-class error never becomes a task", async () => {
		const t = makeT();
		const id = await seedDeployment(t, false);
		const entry = {
			kind: "Completion",
			identifier: "rooms:join",
			error: "Server Error\nRequest ID: abc123\nConvexError: boom",
			logLines: [],
		};
		const { computeGroupKey } = await import("../errorMonitorGroupKey");
		const { simpleHash } = await import("../errorMonitorPollPlan");
		await t.run(async (ctx) => {
			await ctx.db.insert("errorLogs", {
				hash: simpleHash(computeGroupKey("rooms", entry.error)),
				deployment: DEP,
				functionName: "rooms:join",
				errorMessage: entry.error,
				firstSeen: NOW - 10,
				lastSeen: NOW - 5,
				count: 9,
				githubRepo: REPO,
				issueCreated: false,
			});
		});
		const r = await t.mutation(internal.errorMonitorIngest.ingestPolled, {
			deploymentId: id,
			entries: [entry],
			cursor: 5,
		});
		expect(r.tasksCreated).toBe(0);
		expect(await taskShapes(t)).toEqual([]);
	});
});

describe("ingestPolled -- loud refusals", () => {
	test("kill switch: recorded, cursor and rows untouched, no task", async () => {
		process.env.AUTO_IRP_PAUSED = "true";
		const t = makeT();
		const id = await seedDeployment(t, false);
		const r = await t.mutation(internal.errorMonitorIngest.ingestPolled, {
			deploymentId: id,
			entries: ENTRIES,
			cursor: NEXT_CURSOR,
		});
		expect(r.tasksCreated).toBe(0);
		expect(r.failed).toBe(1);
		const s = await normalizedState(t);
		expect(s.rows).toEqual([]);
		expect(s.cursors).toEqual([null]);
		expect(s.config.map((c) => c.key)).toEqual([
			`monitorFailure:${DEP}:KILL_SWITCH_ACTIVE`,
		]);
	});

	test("deploy window: the error is recorded as suppressed, no row, cursor advances", async () => {
		process.env.DEPLOY_WINDOW_UNTIL_MS = String(NOW + 3_600_000);
		const t = makeT();
		const id = await seedDeployment(t, false);
		const r = await t.mutation(internal.errorMonitorIngest.ingestPolled, {
			deploymentId: id,
			entries: ENTRIES,
			cursor: NEXT_CURSOR,
		});
		expect(r.failed).toBe(1);
		const s = await normalizedState(t);
		expect(s.rows).toEqual([]);
		expect(s.cursors).toEqual([NEXT_CURSOR]);
		expect(s.config.map((c) => c.key)).toEqual([
			`monitorFailure:${DEP}:DEPLOY_WINDOW_SUPPRESSED`,
		]);
	});

	test("a repo name that is not owner/name does not stop the task", async () => {
		const t = makeT();
		const id = await seedDeployment(t, false, "not-a-repo");
		await seedAlmostThreshold(t);
		const r = await t.mutation(internal.errorMonitorIngest.ingestPolled, {
			deploymentId: id,
			entries: ENTRIES,
			cursor: NEXT_CURSOR,
		});
		expect(r).toEqual({ tasksCreated: 1, tasksAlreadyOpen: 0, failed: 0 });
	});
});

describe("ingestPolled -- a row linked to an old issue is not re-raised blind", () => {
	test("within the window: no task", async () => {
		const t = makeT();
		const id = await seedDeployment(t, false);
		const hash = await groupHash();
		await t.run(async (ctx) => {
			await ctx.db.insert("errorLogs", {
				hash,
				deployment: DEP,
				functionName: "billing:charge",
				errorMessage: "seed",
				firstSeen: NOW - 100,
				lastSeen: NOW - 50,
				count: 2,
				githubRepo: REPO,
				issueCreated: true,
				issueNumber: 41,
			});
		});
		const r = await t.mutation(internal.errorMonitorIngest.ingestPolled, {
			deploymentId: id,
			entries: ENTRIES,
			cursor: NEXT_CURSOR,
		});
		expect(r.tasksCreated).toBe(0);
		expect(await taskShapes(t)).toEqual([]);
	});
});

describe("ingestPolled -- keyed by the row id", () => {
	test("an id that names no row: refused as failed, nothing written", async () => {
		const t = makeT();
		const id = await seedDeployment(t, false);
		await t.run(async (ctx) => {
			await ctx.db.delete(id);
		});
		const r = await t.mutation(internal.errorMonitorIngest.ingestPolled, {
			deploymentId: id,
			entries: ENTRIES,
			cursor: NEXT_CURSOR,
		});
		expect(r).toEqual({
			tasksCreated: 0,
			tasksAlreadyOpen: 0,
			failed: 1,
		});
		expect((await normalizedState(t)).rows).toEqual([]);
	});
});

describe("getDeploymentForHostPoll", () => {
	test("returns the row's name, url, repo, orchestrator and cursor -- never the key variable", async () => {
		const t = makeT();
		const id = await seedDeployment(t, false);
		await t.mutation(internal.errorMonitor.updateCursor, {
			deploymentName: DEP,
			cursor: 42,
		});
		const row = await t.query(internal.errorMonitor.getDeploymentForHostPoll, {
			id,
		});
		expect(row).toEqual({
			name: DEP,
			deploymentUrl: "https://example.convex.cloud",
			githubRepo: REPO,
			orchestrator: "sigma",
			lastCursor: 42,
		});
		await t.run(async (ctx) => {
			await ctx.db.delete(id);
		});
		expect(
			await t.query(internal.errorMonitor.getDeploymentForHostPoll, { id }),
		).toBeNull();
	});
});

describe("the in-Convex poll path is unchanged for active rows", () => {
	test("pollAllDeployments still polls an active row and skips an inactive one", async () => {
		const stream = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({ entries: ENTRIES, newCursor: NEXT_CURSOR }),
		});
		vi.stubGlobal("fetch", stream);
		const t = makeT();
		await seedDeployment(t, true);
		await t.run(async (ctx) => {
			await ctx.db.insert("monitoredDeployments", {
				name: "host-polled",
				deploymentUrl: "https://other.convex.cloud",
				deployKeyEnvVar: "TEST_DEPLOY_KEY",
				githubRepo: REPO,
				orchestrator: "sigma",
				active: false,
				createdAt: NOW,
			});
		});
		await t.action(internal.errorMonitorActions.pollAllDeployments, {});
		expect(stream).toHaveBeenCalledTimes(1);
		expect(String(stream.mock.calls[0][0])).toContain("example.convex.cloud");
		const s = await normalizedState(t);
		expect(s.cursors).toContain(NEXT_CURSOR);
	});
});
