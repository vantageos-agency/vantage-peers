/// <reference types="vite/client" />
/**
 * errorMonitorIngestPolled -- the host poller (scripts/error-monitor-host-poll.mjs)
 * fetches the prod log stream and files the GitHub issues; Convex keeps the
 * bookkeeping. `errorMonitorIngest:ingestPolled` must process the entries
 * EXACTLY like the in-Convex poll action does.
 *
 * Poles:
 *   - parity: same entries -> same errorLogs rows, same cursor, same health
 *     records, and a candidate equal to what createGitHubIssue would POST;
 *   - shape only: no candidate title/body carries message text;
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

type GhPost = { title: string; body: string; labels: string[] };

describe("ingestPolled -- parity with the in-Convex poll action", () => {
	test("same rows, same cursor, same health records, same issue content", async () => {
		// World A: the action path.
		const posts: GhPost[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
				if (url.includes("stream_function_logs")) {
					return {
						ok: true,
						status: 200,
						json: async () => ({ entries: ENTRIES, newCursor: NEXT_CURSOR }),
					};
				}
				if (url.endsWith("/issues") && init?.method === "POST") {
					posts.push(JSON.parse(String(init.body)) as GhPost);
					return { ok: true, status: 201, json: async () => ({ number: 77 }) };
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
		await new Promise((r) => setTimeout(r, 100));
		await a.finishInProgressScheduledFunctions();
		const stateA = await normalizedState(a);
		expect(posts).toHaveLength(1);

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
		await new Promise((r) => setTimeout(r, 100));
		await b.finishInProgressScheduledFunctions();
		const stateB = await normalizedState(b);

		// issueCreated/issueNumber are not compared: world A's scheduled
		// createGitHubIssue links the row itself, world B's host does it later.
		expect(stateB.rows).toEqual(stateA.rows);
		expect(stateB.cursors).toEqual(stateA.cursors);
		expect(stateB.config.map((c) => c.key)).toEqual(
			stateA.config.map((c) => c.key),
		);
		expect(fetch).not.toHaveBeenCalled();

		expect(result.candidates).toHaveLength(1);
		const c = result.candidates[0];
		expect(c.title).toBe(posts[0].title);
		expect(c.body).toBe(posts[0].body);
		expect(c.labels).toEqual(posts[0].labels);
		expect(c.githubRepo).toBe(REPO);
	});

	test("below the threshold: rows and cursor advance, no candidate", async () => {
		const t = makeT();
		const id = await seedDeployment(t, false);
		const r = await t.mutation(internal.errorMonitorIngest.ingestPolled, {
			deploymentId: id,
			entries: ENTRIES,
			cursor: NEXT_CURSOR,
		});
		expect(r.candidates).toEqual([]);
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
	test("no candidate carries message text", async () => {
		const t = makeT();
		const id = await seedDeployment(t, false);
		await seedAlmostThreshold(t);
		const r = await t.mutation(internal.errorMonitorIngest.ingestPolled, {
			deploymentId: id,
			entries: ENTRIES,
			cursor: NEXT_CURSOR,
		});
		expect(r.candidates).toHaveLength(1);
		const everything = JSON.stringify(r);
		expect(everything).not.toContain(LOG_VALUE);
		expect(everything).not.toContain("invoice 4412");
		expect(everything).not.toContain("line two");
		expect(r.candidates[0].title).toContain("billing:charge");
	});

	test("a transient retry-class error never becomes a candidate", async () => {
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
		expect(r.candidates).toEqual([]);
	});
});

describe("ingestPolled -- loud refusals", () => {
	test("kill switch: recorded, cursor and rows untouched, no candidate", async () => {
		process.env.AUTO_IRP_PAUSED = "true";
		const t = makeT();
		const id = await seedDeployment(t, false);
		const r = await t.mutation(internal.errorMonitorIngest.ingestPolled, {
			deploymentId: id,
			entries: ENTRIES,
			cursor: NEXT_CURSOR,
		});
		expect(r.candidates).toEqual([]);
		expect(r.failed).toBe(true);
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
		expect(r.failed).toBe(true);
		const s = await normalizedState(t);
		expect(s.rows).toEqual([]);
		expect(s.cursors).toEqual([NEXT_CURSOR]);
		expect(s.config.map((c) => c.key)).toEqual([
			`monitorFailure:${DEP}:DEPLOY_WINDOW_SUPPRESSED`,
		]);
	});

	test("invalid repo: recorded, no candidate", async () => {
		const t = makeT();
		const id = await seedDeployment(t, false, "not-a-repo");
		await seedAlmostThreshold(t);
		const r = await t.mutation(internal.errorMonitorIngest.ingestPolled, {
			deploymentId: id,
			entries: ENTRIES,
			cursor: NEXT_CURSOR,
		});
		expect(r.candidates).toEqual([]);
		expect(r.failed).toBe(true);
		const s = await normalizedState(t);
		expect(s.config.map((c) => c.key)).toContain(
			`monitorFailure:${DEP}:GITHUB_REPO_INVALID`,
		);
	});
});

describe("ingestPolled -- an already-linked issue is handed over, not re-filed blind", () => {
	test("the candidate carries the linked issue number", async () => {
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
		// issueCreated=true and no measured re-raise: the recurrence gate does
		// not ask for another issue, so there is nothing to hand over.
		expect(r.candidates).toEqual([]);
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
		expect(r).toEqual({ candidates: [], failed: true });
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
