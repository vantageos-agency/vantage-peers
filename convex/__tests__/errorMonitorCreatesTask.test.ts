/// <reference types="vite/client" />
/**
 * errorMonitorCreatesTask -- a production error becomes a TASK, never a GitHub
 * issue (task k173pkvdab0cbnxv3fj1eapq298mp2xe). The repository is public: no
 * text of an error leaves for GitHub.
 *
 * Two paths reach the monitor and both are driven here: the in-backend poll
 * action (`poll`) and the host poller's ingest mutation (`ingest`).
 */
import { convexTest } from "convex-test";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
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

// convex-test loads modules lazily: the ones both paths run are loaded here, so
// the first test does not pay for it inside its own time limit.
beforeAll(async () => {
	await Promise.all(
		[
			"../errorMonitor.ts",
			"../errorMonitorActions.ts",
			"../errorMonitorIngest.ts",
			"../tasks.ts",
		].map((file) => modules[file]()),
	);
	await makeT().run(async (ctx) => ctx.db.query("tasks").collect());
}, 60_000);

const DEP = "prod-logs";
const REPO = "vantageos-agency/vantage-peers";
const OP = "vp-op";
const MARKER = "ghp_SECRETMARKER0123456789abcdefABCDEF";
const NOW = Date.UTC(2026, 11, 24, 10, 0, 0);
const HOUR = 3_600_000;
const PATHS = ["poll", "ingest"] as const;
type PathName = (typeof PATHS)[number];

const ENTRY = {
	kind: "Completion",
	identifier: "billing:charge",
	error: `Uncaught Error: token ${MARKER} rejected\n    at handler (../convex/billing.ts:88:13)`,
	logLines: [`log line ${MARKER}`],
	timestamp: 1,
};

let fetched: string[] = [];

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
	fetched = [];
	vi.stubEnv("TEST_DEPLOY_KEY", "SENTINEL-DEPLOY-KEY");
	vi.stubEnv("GITHUB_TOKEN", "ghp_TESTTOKENVALUE");
	vi.stubEnv("AUTO_IRP_PAUSED", "false");
	vi.stubEnv("DEPLOY_WINDOW_UNTIL_MS", "");
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

async function seed(t: T, githubRepo = REPO) {
	return await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: OP,
			clerkOrgId: testClerkOrgId(OP),
			allowedOrchestrators: ["sigma"],
			scopes: ["view-own-tasks"],
			displayName: OP,
			isActive: true,
			createdAt: 1,
			orgKind: "operator",
		});
		return await ctx.db.insert("monitoredDeployments", {
			name: DEP,
			deploymentUrl: "https://example.convex.cloud",
			deployKeyEnvVar: "TEST_DEPLOY_KEY",
			githubRepo,
			orchestrator: "sigma",
			active: true,
			createdAt: NOW,
		});
	});
}

/** One occurrence of ENTRY through one of the two paths. */
async function occur(
	t: T,
	path: PathName,
	deploymentId: Id<"monitoredDeployments">,
	entry: typeof ENTRY = ENTRY,
) {
	const dep = await t.run(async (ctx) => ctx.db.get(deploymentId));
	if (dep === null) throw new Error("no deployment");
	vi.stubGlobal(
		"fetch",
		vi.fn().mockImplementation(async (url: string) => {
			fetched.push(url);
			return {
				ok: true,
				status: 200,
				json: async () => ({ entries: [entry], newCursor: 9 }),
			};
		}),
	);
	if (path === "poll") {
		await t.action(internal.errorMonitorActions.pollDeploymentLogs, {
			deploymentName: dep.name,
			deploymentUrl: dep.deploymentUrl,
			deployKeyEnvVar: dep.deployKeyEnvVar,
			githubRepo: dep.githubRepo,
			orchestrator: dep.orchestrator,
		});
		await t.finishInProgressScheduledFunctions();
		return null;
	}
	return await t.mutation(internal.errorMonitorIngest.ingestPolled, {
		deploymentId,
		entries: [entry],
		cursor: 9,
	});
}

async function times(
	n: number,
	t: T,
	path: PathName,
	id: Id<"monitoredDeployments">,
) {
	for (let i = 0; i < n; i++) await occur(t, path, id);
	// Let any scheduled function start, then finish it.
	await new Promise((r) => setTimeout(r, 50));
	await t.finishInProgressScheduledFunctions();
}

const tasks = (t: T) => t.run(async (ctx) => ctx.db.query("tasks").collect());
const rows = (t: T) =>
	t.run(async (ctx) => ctx.db.query("errorLogs").collect());
const setStatus = (t: T, id: Id<"tasks">, status: Doc<"tasks">["status"]) =>
	t.run(async (ctx) =>
		ctx.db.patch(id, {
			status,
			updatedAt: Date.now(),
			...(status === "done" ? { completedAt: Date.now() } : {}),
		}),
	);

async function alreadyOpenCount(t: T) {
	const h = await t.query(internal.errorMonitor.listMonitorHealth, {});
	return h.drops?.find((d) => d.predicate === "task-already-open")?.count ?? 0;
}

describe.each(PATHS)("D1: threshold and dedup (%s path)", (path) => {
	test("1 task at the threshold, still 1 while open, a second at the third occurrence counted after it closes", async () => {
		const t = makeT();
		const id = await seed(t);
		await times(2, t, path, id);
		expect(await tasks(t)).toHaveLength(0);
		await times(1, t, path, id);
		expect(await tasks(t)).toHaveLength(1);
		await times(3, t, path, id);
		expect(await tasks(t)).toHaveLength(1);

		const [first] = await tasks(t);
		await setStatus(t, first._id, "done");
		vi.setSystemTime(NOW + 25 * HOUR);
		// Counted from the closing: two new occurrences are below the threshold.
		await times(2, t, path, id);
		expect(await tasks(t)).toHaveLength(1);
		// The third raises; 24h+ after the closing, it is titled RECURRING.
		await times(1, t, path, id);
		const all = await tasks(t);
		expect(all).toHaveLength(2);
		const second = all.find((x) => x._id !== first._id);
		expect(second?.title).toContain("[RECURRING 24h+");
		expect((await rows(t))[0].taskId).toBe(second?._id);
		// One task only: later occurrences find it open.
		await times(4, t, path, id);
		expect(await tasks(t)).toHaveLength(2);
	});

	test("a 24h+ re-raise while the task is still open creates nothing and is counted", async () => {
		const t = makeT();
		const id = await seed(t);
		await times(3, t, path, id);
		vi.setSystemTime(NOW + 25 * HOUR);
		await times(3, t, path, id);
		expect(await tasks(t)).toHaveLength(1);
		expect(await alreadyOpenCount(t)).toBe(1);
	});
});

describe.each(PATHS)("D1: an error that never stops (%s path)", (path) => {
	// 3 occurrences -> a task; the task is closed; NOW + n hours thereafter.
	const raisedThenClosed = async (status: Doc<"tasks">["status"] = "done") => {
		const t = makeT();
		const id = await seed(t);
		await times(3, t, path, id);
		const [first] = await tasks(t);
		await setStatus(t, first._id, status);
		return { t, id, first };
	};
	const hourly = async (
		t: T,
		id: Id<"monitoredDeployments">,
		from: number,
		to: number,
	) => {
		for (let h = from; h <= to; h++) {
			vi.setSystemTime(NOW + h * HOUR);
			await occur(t, path, id);
		}
	};

	test("hourly for 72h after closure: a second task at the third new occurrence, and only that one", async () => {
		const { t, id, first } = await raisedThenClosed();
		await hourly(t, id, 1, 2);
		expect(await tasks(t)).toHaveLength(1);
		await hourly(t, id, 3, 3);
		const all = await tasks(t);
		expect(all).toHaveLength(2);
		const second = all.find((x) => x._id !== first._id);
		expect(second?.title).not.toContain("[RECURRING");
		await hourly(t, id, 4, 72);
		expect(await tasks(t)).toHaveLength(2);
	});

	test.each([
		"cancelled",
		"failed",
	] as const)("%s, then 2 occurrences -> still 1; the third raises", async (status) => {
		const { t, id } = await raisedThenClosed(status);
		await hourly(t, id, 1, 2);
		expect(await tasks(t)).toHaveLength(1);
		await hourly(t, id, 3, 3);
		expect(await tasks(t)).toHaveLength(2);
	});

	test("occurrences during the open task do not count", async () => {
		const t = makeT();
		const id = await seed(t);
		await times(13, t, path, id);
		const [first] = await tasks(t);
		await setStatus(t, first._id, "done");
		await hourly(t, id, 1, 2);
		expect(await tasks(t)).toHaveLength(1);
		await hourly(t, id, 3, 3);
		expect(await tasks(t)).toHaveLength(2);
	});

	test("nor do those of a 24h re-raise counted while the task was open", async () => {
		const t = makeT();
		const id = await seed(t);
		await times(3, t, path, id);
		vi.setSystemTime(NOW + 25 * HOUR);
		await times(4, t, path, id);
		const [first] = await tasks(t);
		await setStatus(t, first._id, "done");
		await hourly(t, id, 26, 27);
		expect(await tasks(t)).toHaveLength(1);
		await hourly(t, id, 28, 28);
		expect(await tasks(t)).toHaveLength(2);
	});

	test("a task re-opened while counting: the count starts again at the next closure", async () => {
		const { t, id, first } = await raisedThenClosed();
		await hourly(t, id, 1, 2);
		await setStatus(t, first._id, "todo");
		await hourly(t, id, 3, 6);
		await setStatus(t, first._id, "done");
		await hourly(t, id, 7, 8);
		expect(await tasks(t)).toHaveLength(1);
		await hourly(t, id, 9, 9);
		expect(await tasks(t)).toHaveLength(2);
	});
});

describe("D1: the counting unit after closure", () => {
	test("one batch holding several occurrences of the group counts once, as for the first raise", async () => {
		const t = makeT();
		const id = await seed(t);
		await times(3, t, "ingest", id);
		const [first] = await tasks(t);
		await setStatus(t, first._id, "done");
		const batch = () =>
			t.mutation(internal.errorMonitorIngest.ingestPolled, {
				deploymentId: id,
				entries: [ENTRY, ENTRY, ENTRY, ENTRY, ENTRY],
			});
		expect((await batch()).tasksCreated).toBe(0);
		expect((await batch()).tasksCreated).toBe(0);
		expect((await batch()).tasksCreated).toBe(1);
	});

	test("threshold 1: the first occurrence after closure raises", async () => {
		const t = makeT();
		await seed(t);
		const upsert = () =>
			t.mutation(internal.errorMonitor.upsertError, {
				hash: "h",
				deployment: DEP,
				functionName: "rooms:join",
				errorMessage: "Uncaught Error: x",
				githubRepo: REPO,
				orchestrator: "sigma",
				recurrenceThreshold: 1,
			});
		await upsert();
		await upsert();
		const [first] = await tasks(t);
		await setStatus(t, first._id, "done");
		await upsert();
		expect(await tasks(t)).toHaveLength(2);
	});
});

describe("dedup by the status of the linked task", () => {
	const cross = async (status: Doc<"tasks">["status"] | "gone") => {
		const t = makeT();
		const id = await seed(t);
		await times(3, t, "ingest", id);
		const [first] = await tasks(t);
		if (status === "gone") {
			await t.run(async (ctx) => ctx.db.delete(first._id));
		} else {
			await setStatus(t, first._id, status);
		}
		if (
			status !== "gone" &&
			!["done", "cancelled", "failed"].includes(status)
		) {
			// Open task: re-open the gate, as a measured 24h re-raise does.
			await t.run(async (ctx) => {
				const [row] = await ctx.db.query("errorLogs").collect();
				await ctx.db.patch(row._id, { issueCreated: false });
			});
		} else {
			await times(2, t, "ingest", id);
		}
		const result = await occur(t, "ingest", id);
		return { result, count: (await tasks(t)).length };
	};

	test.each([
		"todo",
		"in_progress",
		"blocked",
		"review",
		"parked",
	] as const)("%s: no second task", async (status) => {
		const r = await cross(status);
		expect(r.count).toBe(1);
		expect(r.result).toEqual({
			tasksCreated: 0,
			tasksAlreadyOpen: 1,
			failed: 0,
		});
	});

	test.each([
		"done",
		"cancelled",
		"failed",
	] as const)("%s: a new task", async (status) => {
		const r = await cross(status);
		expect(r.count).toBe(2);
		expect(r.result?.tasksCreated).toBe(1);
	});

	test("the linked task is gone: a new task", async () => {
		const r = await cross("gone");
		expect(r.count).toBe(1);
		expect(r.result?.tasksCreated).toBe(1);
	});
});

describe("a distinct new error", () => {
	test("gets its own task while the first one is open", async () => {
		const t = makeT();
		const id = await seed(t);
		await times(3, t, "ingest", id);
		const other = {
			...ENTRY,
			identifier: "rooms:join",
			error: "Uncaught TypeError: nope",
		};
		for (let i = 0; i < 3; i++) await occur(t, "ingest", id, other);
		expect(await tasks(t)).toHaveLength(2);
	});
});

describe.each(PATHS)("D2: no error text leaves (%s path)", (path) => {
	test("no request to api.github.com; the marker is in neither title nor description", async () => {
		const t = makeT();
		const id = await seed(t);
		await times(3, t, path, id);
		const [task] = await tasks(t);
		expect(task).toBeDefined();
		expect(fetched.filter((u) => u.includes("api.github.com"))).toEqual([]);
		expect(task.title).not.toContain(MARKER);
		expect(task.description).not.toContain(MARKER);
		// The raw message stays in the private errorLogs row, named by the task.
		const [row] = await rows(t);
		expect(row.errorMessage).toContain(MARKER);
		expect(task.description).toContain(row._id);
		expect(task.description).toContain("errorMonitor:getError");
		expect(task.title).toContain("billing:charge");
	});
});

describe("D2: source guard", () => {
	const sources = import.meta.glob(
		["../errorMonitor*.ts", "../../scripts/error-monitor-host-poll.mjs"],
		{ query: "?raw", import: "default", eager: true },
	) as Record<string, string>;

	test("no file of the error path names api.github.com (the auto-resolver aside)", () => {
		const files = Object.keys(sources).filter(
			(f) => !f.endsWith(".test.ts") && !f.endsWith("AutoResolver.ts"),
		);
		expect(files.length).toBeGreaterThan(5);
		expect(files.some((f) => f.endsWith("host-poll.mjs"))).toBe(true);
		expect(files.filter((f) => sources[f].includes("api.github.com"))).toEqual(
			[],
		);
	});
});

describe("how the task is stamped", () => {
	test("assignee, priority, operator organisation, origin; project falls back to the repository name", async () => {
		const t = makeT();
		const id = await seed(t);
		await times(3, t, "ingest", id);
		const [task] = await tasks(t);
		expect(task).toMatchObject({
			assignedTo: "sigma",
			createdBy: "system",
			priority: "high",
			status: "todo",
			origin: "automation-webhook",
			clerkOrgId: testClerkOrgId(OP),
			project: "vantage-peers",
		});
		expect(task.orgId).toBeUndefined();
		const [row] = await rows(t);
		expect(row.taskId).toBe(task._id);
		expect(row.issueCreated).toBe(true);
	});

	test("project comes from the repository's mapping row, proven or not", async () => {
		const t = makeT();
		const id = await seed(t);
		await t.run(async (ctx) => {
			await ctx.db.insert("githubRepoMapping", {
				repo: REPO,
				orchestrator: "sigma",
				project: "mapped-project",
				active: true,
			});
		});
		await times(3, t, "ingest", id);
		expect((await tasks(t))[0].project).toBe("mapped-project");
	});

	test("a repository name with no owner: the project is the deployment name", async () => {
		const t = makeT();
		const id = await seed(t, "not-a-repo");
		await times(3, t, "ingest", id);
		expect((await tasks(t))[0].project).toBe(DEP);
	});
});

describe("atomicity: the task cannot be written", () => {
	test("the errorLogs row is not marked as raised, and nothing is left behind", async () => {
		const t = makeT();
		await seed(t);
		// A blank deployment name and a repository with no owner leave no project,
		// so the task writer refuses (TASK_PROJECT_REQUIRED).
		const args = {
			hash: "h",
			deployment: "  ",
			functionName: "rooms:join",
			errorMessage: "Uncaught Error: x",
			githubRepo: "not-a-repo",
			orchestrator: "sigma",
			recurrenceThreshold: 1,
		};
		await t.mutation(internal.errorMonitor.upsertError, args);
		await expect(
			t.mutation(internal.errorMonitor.upsertError, args),
		).rejects.toThrow("TASK_PROJECT_REQUIRED");
		const [row] = await rows(t);
		expect(row.count).toBe(1);
		expect(row.issueCreated).toBe(false);
		expect(row.taskId).toBeUndefined();
		expect(await tasks(t)).toHaveLength(0);
	});
});

describe.each(PATHS)("guards (%s path)", (path) => {
	const almost = async (t: T, id: Id<"monitoredDeployments">) => {
		await times(2, t, path, id);
	};

	test("deploy window: no task", async () => {
		const t = makeT();
		const id = await seed(t);
		await almost(t, id);
		vi.stubEnv("DEPLOY_WINDOW_UNTIL_MS", String(NOW + HOUR));
		await times(1, t, path, id);
		expect(await tasks(t)).toHaveLength(0);
	});

	test("kill switch: no task", async () => {
		const t = makeT();
		const id = await seed(t);
		await almost(t, id);
		vi.stubEnv("AUTO_IRP_PAUSED", "true");
		await times(1, t, path, id);
		expect(await tasks(t)).toHaveLength(0);
	});
});

describe("guards applied where the task is written (upsertError)", () => {
	const upsert = (t: T, errorMessage: string) =>
		t.mutation(internal.errorMonitor.upsertError, {
			hash: "h",
			deployment: DEP,
			functionName: "rooms:join",
			errorMessage,
			githubRepo: REPO,
			orchestrator: "sigma",
			recurrenceThreshold: 1,
		});

	test.each([
		["AUTO_IRP_PAUSED", "true", "KILL_SWITCH_ACTIVE"],
		["DEPLOY_WINDOW_UNTIL_MS", String(NOW + HOUR), "DEPLOY_WINDOW_SUPPRESSED"],
	])("%s: no task, recorded as %s", async (name, value, code) => {
		const t = makeT();
		await seed(t);
		vi.stubEnv(name, value);
		await upsert(t, "Uncaught Error: x");
		await upsert(t, "Uncaught Error: x");
		expect(await tasks(t)).toHaveLength(0);
		const h = await t.query(internal.errorMonitor.listMonitorHealth, {});
		expect(h.failures.map((f) => f.code)).toEqual([code]);
	});

	test("a transient retry-class error: no task, counted", async () => {
		const t = makeT();
		await seed(t);
		const transient = "Server Error\nRequest ID: abc123\nConvexError: boom";
		await upsert(t, transient);
		await upsert(t, transient);
		expect(await tasks(t)).toHaveLength(0);
		const h = await t.query(internal.errorMonitor.listMonitorHealth, {});
		expect(h.drops?.map((d) => d.predicate)).toEqual([
			"issue-transient-skipped",
		]);
	});
});
