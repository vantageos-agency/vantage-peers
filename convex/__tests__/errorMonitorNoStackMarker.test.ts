/// <reference types="vite/client" />
/**
 * A failure entry with no log lines must not be stored with an EMPTY stack
 * (task k179m528pj49ndnbk2bkrj2v318dcqxp). The platform's generic envelope
 * ("Your request couldn't be completed. Try again later.") carries no log
 * lines; the stored row then said nothing, and nothing said that nothing had
 * been captured. The stored stack now says so, with the non-secret execution
 * context, from ONE helper shared by both writers. The log stream sends its
 * times in SECONDS and a log line as a string or a structured record.
 */
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import { planFailureGroups, storedStackTrace } from "../errorMonitorPollPlan";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

const CTX = {
	requestId: "req-abc",
	executionId: "exec-123",
	timestamp: Date.UTC(2026, 11, 10, 8, 30, 0) / 1000,
	executionTime: 0.042,
	caller: "scheduler",
};

describe("storedStackTrace -- the shared helper", () => {
	test("empty logLines + metadata -> the marker with the context", () => {
		const s = (storedStackTrace as (l: string[], c?: unknown) => string)([], CTX);
		expect(s.startsWith("no stack captured (the log entry had no log lines)")).toBe(true);
		expect(s).toContain("requestId=req-abc");
		expect(s).toContain("executionId=exec-123");
		expect(s).toContain("at=2026-12-10T08:30:00.000Z");
		expect(s).toContain("executionTimeMs=42");
		expect(s).toContain("caller=scheduler");
	});

	test("only the fields present are named", () => {
		const s = (storedStackTrace as (l: string[], c?: unknown) => string)([], {
			requestId: "r1",
		});
		expect(s).toContain("requestId=r1");
		expect(s).not.toContain("executionId=");
		expect(s).not.toContain("caller=");
	});

	test("empty logLines and no metadata still says no stack was captured", () => {
		expect(storedStackTrace([]).startsWith("no stack captured")).toBe(true);
	});

	test("non-empty logLines -> unchanged behaviour (joined, cut at 2000), no marker", () => {
		const s = storedStackTrace as (l: string[] | string, c?: unknown) => string;
		expect(s(["a", "b"], CTX)).toBe("a\nb");
		expect(s(["x".repeat(3000)])).toHaveLength(2000);
		expect(s("raw string")).toBe("raw string");
	});
});

describe("planFailureGroups -- the two shapes of a log line", () => {
	const plan = (logLines: unknown[]) =>
		planFailureGroups(
			[{ kind: "Completion", identifier: "a:b", error: "Uncaught Error: x", logLines }],
			[],
		)[0];

	test("a structured line is read as text, a string line is unchanged", () => {
		expect(
			plan([{ level: "ERROR", messages: ["boom", "at line 3"] }, "plain"]).logLines,
		).toEqual(["[ERROR] boom at line 3", "plain"]);
	});

	test("a line of no known shape is dropped, so the row says nothing was captured", () => {
		const p = plan([{ other: 1 }, null, 7]);
		expect(p.logLines).toEqual([]);
		expect(storedStackTrace(p.logLines, p.context)).toMatch(/^no stack captured/);
	});
});

describe("ingestPolled -- an entry with no log lines", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.UTC(2026, 11, 10, 9, 0, 0));
		delete process.env.AUTO_IRP_PAUSED;
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	test("the stored row's stackTrace starts with 'no stack captured'", async () => {
		const t = convexTest(schema, modules);
		const id = await t.run(async (ctx) =>
			ctx.db.insert("monitoredDeployments", {
				name: "prod-logs",
				deploymentUrl: "https://example.convex.cloud",
				deployKeyEnvVar: "TEST_DEPLOY_KEY",
				githubRepo: "vantageos-agency/vantage-peers",
				orchestrator: "sigma",
				active: false,
				createdAt: Date.now(),
			}),
		);
		await t.mutation(internal.errorMonitorIngest.ingestPolled, {
			deploymentId: id,
			entries: [
				{
					kind: "Completion",
					identifier: "recurringTasks:processDueTasks",
					error: "Your request couldn't be completed. Try again later.",
					logLines: [],
					timestamp: CTX.timestamp,
					requestId: CTX.requestId,
					executionId: CTX.executionId,
					executionTime: CTX.executionTime,
					caller: CTX.caller,
				},
			],
		});
		const rows = await t.run(async (ctx) => ctx.db.query("errorLogs").collect());
		expect(rows).toHaveLength(1);
		expect(rows[0].stackTrace?.startsWith("no stack captured")).toBe(true);
		expect(rows[0].stackTrace).toContain("requestId=req-abc");
		expect(rows[0].stackTrace).toContain("at=2026-12-10T08:30:00.000Z");
	});
});

describe("upsertError -- a row already stored", () => {
	test("an empty trace takes the next non-empty one, which is then kept", async () => {
		const t = convexTest(schema, modules);
		const upsert = (stackTrace: string) =>
			t.mutation(internal.errorMonitor.upsertError, {
				hash: "h-empty",
				deployment: "prod-logs",
				functionName: "a:b",
				errorMessage: "boom",
				stackTrace,
				githubRepo: "vantageos-agency/vantage-peers",
				orchestrator: "sigma",
			});
		await upsert("");
		await upsert(storedStackTrace([], { requestId: "r2" }));
		await upsert("a later trace");
		const rows = await t.run(async (ctx) =>
			ctx.db.query("errorLogs").collect(),
		);
		expect(rows).toHaveLength(1);
		expect(rows[0].stackTrace).toContain("requestId=r2");
	});
});
