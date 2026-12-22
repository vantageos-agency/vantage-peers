/// <reference types="vite/client" />
/**
 * errorMonitorDropCounters -- every silent drop on the error-monitor path is
 * counted by predicate, durably, per deployment, and read back through
 * `errorMonitor:listMonitorHealth` (`drops`).
 *
 * "The fix is the counter, not a widening": each pole asserts BOTH that the
 * predicate's counter rose AND that the drop still happened exactly as before
 * (nothing filed, nothing written that was not before).
 *
 * Sites (task k1791sn8wqtpw4g3n7gthva6w98krdea):
 *   1 inactive deployment skipped / zero deployments polled
 *   2 filter skip: default rule, pending alias, stored rule
 *   3 log-only filter
 *   4 working refusal (#1297)
 *   5 transient retry-class drop
 *   6 comment on an open issue instead of filing
 *   7 webhook routing refusals + "mission exists"
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import {
	TEST_WEBHOOK_SECRET,
	signGithubBody,
} from "../../tests/lib/githubWebhookSignature";
import { expectWebhookShortCircuit } from "../../tests/lib/webhookResponse";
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
const NOW = Date.UTC(2026, 11, 18, 10, 0, 0);

type Drop = { deployment: string; predicate: string; count: number; at: number };

async function drops(t: T): Promise<Drop[]> {
	const h = (await t.query(internal.errorMonitor.listMonitorHealth, {})) as {
		drops?: Drop[];
	};
	return h.drops ?? [];
}

async function countOf(
	t: T,
	deployment: string,
	predicate: string,
): Promise<number> {
	const row = (await drops(t)).find(
		(d) => d.deployment === deployment && d.predicate === predicate,
	);
	return row?.count ?? 0;
}

const errorLogCount = (t: T) =>
	t.run(async (ctx) => (await ctx.db.query("errorLogs").collect()).length);

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
	process.env.TEST_DEPLOY_KEY = KEY_SENTINEL;
	process.env.GITHUB_TOKEN = "ghp_TESTTOKENVALUE";
	process.env.GITHUB_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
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
	delete process.env.GITHUB_WEBHOOK_SECRET;
});

async function seedDeployment(
	t: T,
	active: boolean,
	name = DEP,
): Promise<Id<"monitoredDeployments">> {
	return await t.run(async (ctx) =>
		ctx.db.insert("monitoredDeployments", {
			name,
			deploymentUrl: `https://${name}.convex.cloud`,
			deployKeyEnvVar: "TEST_DEPLOY_KEY",
			githubRepo: REPO,
			orchestrator: "sigma",
			active,
			createdAt: NOW,
		}),
	);
}

type Entry = {
	kind: string;
	identifier: string;
	error: string;
	logLines: string[];
	timestamp: number;
};
const failure = (identifier: string, error: string): Entry => ({
	kind: "Completion",
	identifier,
	error,
	logLines: [`line ${LOG_VALUE}`],
	timestamp: 1,
});

// The two ways entries reach the monitor: the in-backend poll action (fetches
// the log stream) and the host path's ingest mutation. Both must count.
type PathName = "poll" | "ingest";
async function runEntries(t: T, path: PathName, entries: Entry[]) {
	if (path === "poll") {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue({
				ok: true,
				status: 200,
				json: async () => ({ entries, newCursor: 99 }),
			}),
		);
		await t.action(internal.errorMonitorActions.pollDeploymentLogs, {
			deploymentName: DEP,
			deploymentUrl: "https://example.convex.cloud",
			deployKeyEnvVar: "TEST_DEPLOY_KEY",
			githubRepo: REPO,
			orchestrator: "sigma",
		});
		return { candidates: [] as unknown[] };
	}
	const id = await seedDeployment(t, false);
	return await t.mutation(internal.errorMonitorIngest.ingestPolled, {
		deploymentId: id,
		entries,
		cursor: 99,
	});
}

const RBAC_DENY = failure(
	"tasks:complete",
	"Uncaught Error: Unauthorized: abc is not creator or assignee",
);
const TYPED_BUSINESS_ERROR = failure(
	"billing:charge",
	'Uncaught ConvexError: {"code":"TASK_BLOCKED"}',
);
const PUBLIC_VALIDATION_REFUSAL = failure(
	"tasks:get",
	'ArgumentValidationError: Value does not match validator.\nPath: .taskId  Value: "kzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"  Validator: v.id("tasks")',
);
const PENDING_ALIAS_ERROR = failure(
	"tasks:list",
	'ArgumentValidationError: Value does not match validator. Path: .status Value: "newalias" Validator: v.union(...)',
);

for (const path of ["poll", "ingest"] as const) {
	describe(`drop counters, ${path} path`, () => {
		test("site 2: a default-rule skip is counted, and nothing is filed", async () => {
			const t = makeT();
			const r = await runEntries(t, path, [RBAC_DENY]);
			expect(await countOf(t, DEP, "filter-skip-default-rule")).toBeGreaterThan(0);
			expect(await errorLogCount(t)).toBe(0);
			expect(r.candidates).toHaveLength(0);
		});

		test("site 2: a pending-alias skip is counted, and nothing is filed", async () => {
			const t = makeT();
			await t.run(async (ctx) => {
				await ctx.db.insert("errorMonitorConfig", {
					key: "pendingAliasReleases",
					value: ["newalias"],
					updatedAt: NOW,
				});
			});
			const r = await runEntries(t, path, [PENDING_ALIAS_ERROR]);
			expect(await countOf(t, DEP, "filter-skip-pending-alias")).toBeGreaterThan(0);
			expect(await countOf(t, DEP, "filter-skip-default-rule")).toBe(0);
			expect(await errorLogCount(t)).toBe(0);
			expect(r.candidates).toHaveLength(0);
		});

		test("site 2: a stored-rule skip is counted, and nothing is filed", async () => {
			const t = makeT();
			await t.mutation(internal.errorMonitorFilters.addFilterRule, {
				functionName: "tasks:complete",
				errorMessageRegex: "Unauthorized: \\w+ is not creator",
				reason: "stored rule used by the drop-counter test",
				severity: "skip",
			});
			const r = await runEntries(t, path, [RBAC_DENY]);
			expect(await countOf(t, DEP, "filter-skip-stored-rule")).toBeGreaterThan(0);
			expect(await errorLogCount(t)).toBe(0);
			expect(r.candidates).toHaveLength(0);
		});

		test("site 3: a log-only filter is counted, and no row is written", async () => {
			const t = makeT();
			const r = await runEntries(t, path, [TYPED_BUSINESS_ERROR]);
			expect(await countOf(t, DEP, "filter-log-only")).toBeGreaterThan(0);
			expect(await errorLogCount(t)).toBe(0);
			expect(r.candidates).toHaveLength(0);
		});

		test("site 4: a working refusal is counted, and nothing is filed", async () => {
			const t = makeT();
			const r = await runEntries(t, path, [PUBLIC_VALIDATION_REFUSAL]);
			expect(await countOf(t, DEP, "working-refusal")).toBeGreaterThan(0);
			expect(await errorLogCount(t)).toBe(0);
			expect(r.candidates).toHaveLength(0);
		});
	});
}

describe("site 5: the transient retry-class drop", () => {
	const TRANSIENT = "Server Error\nRequest ID: abc123\nUncaught Error: boom";

	test("createGitHubIssue skips a transient error: counted, no GitHub call", async () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);
		const t = makeT();
		const errorId = await t.run(async (ctx) =>
			ctx.db.insert("errorLogs", {
				hash: "transient-hash",
				deployment: DEP,
				functionName: "billing:charge",
				errorMessage: TRANSIENT,
				firstSeen: NOW,
				lastSeen: NOW,
				count: 5,
				githubRepo: REPO,
				issueCreated: false,
			}),
		);
		await t.action(internal.errorMonitorActions.createGitHubIssue, {
			errorId,
			githubRepo: REPO,
			functionName: "billing:charge",
			errorMessage: TRANSIENT,
			stackTrace: "at x",
			deployment: DEP,
			orchestrator: "sigma",
		});
		expect(await countOf(t, DEP, "issue-transient-skipped")).toBe(1);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	test("ingestPolled hands over no candidate for a transient error: counted", async () => {
		const t = makeT();
		const { computeGroupKey } = await import("../errorMonitorGroupKey");
		const { simpleHash } = await import("../errorMonitorPollPlan");
		// A stored rule set that lacks the transient default (the defaults load
		// only when the table is empty), so the entry reaches the issue guard.
		await t.mutation(internal.errorMonitorFilters.addFilterRule, {
			functionName: "zzz:never",
			errorMessageRegex: "never-matches-anything-xyz",
			reason: "keeps the stored rule set non-empty",
			severity: "skip",
		});
		const entry = failure("billing:charge", TRANSIENT);
		await t.run(async (ctx) => {
			await ctx.db.insert("errorLogs", {
				hash: simpleHash(computeGroupKey("billing", entry.error)),
				deployment: DEP,
				functionName: "billing:charge",
				errorMessage: "seed",
				firstSeen: NOW - 3_600_000,
				lastSeen: NOW - 1_800_000,
				count: 2,
				githubRepo: REPO,
				issueCreated: false,
			});
		});
		const r = await runEntries(t, "ingest", [entry]);
		expect(await countOf(t, DEP, "issue-transient-skipped")).toBeGreaterThan(0);
		expect(r.candidates).toHaveLength(0);
	});
});

describe("site 6: comment on the open issue instead of filing", () => {
	test("a repeat occurrence with an OPEN linked issue is counted; nothing is created", async () => {
		const calls: Array<{ url: string; method: string }> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
				const method = init?.method ?? "GET";
				calls.push({ url, method });
				if (method === "GET") {
					return { ok: true, status: 200, json: async () => ({ state: "open" }) };
				}
				return { ok: true, status: 201, json: async () => ({ id: 1 }) };
			}),
		);
		const t = makeT();
		const errorId = await t.run(async (ctx) =>
			ctx.db.insert("errorLogs", {
				hash: "dedup-hash",
				deployment: DEP,
				functionName: "recurringTasks:processDueTasks",
				errorMessage: "boom",
				firstSeen: NOW,
				lastSeen: NOW,
				count: 18,
				issueNumber: 1237,
				githubRepo: REPO,
				issueCreated: true,
			}),
		);
		await t.action(internal.errorMonitorActions.createGitHubIssue, {
			errorId,
			githubRepo: REPO,
			functionName: "recurringTasks:processDueTasks",
			errorMessage: "boom",
			stackTrace: "at x",
			deployment: DEP,
			orchestrator: "sigma",
		});
		expect(await countOf(t, DEP, "issue-comment-instead-of-file")).toBe(1);
		expect(
			calls.filter((c) => c.method === "POST" && c.url.endsWith("/issues")),
		).toHaveLength(0);
		expect(
			calls.filter((c) => c.url.endsWith("/issues/1237/comments")),
		).toHaveLength(1);
	});
});

describe("site 1: deployments the poll does not poll", () => {
	test("an inactive deployment is counted as skipped, the active one is still polled", async () => {
		const stream = vi.fn().mockResolvedValue({
			ok: true,
			status: 200,
			json: async () => ({ entries: [], newCursor: 5 }),
		});
		vi.stubGlobal("fetch", stream);
		const t = makeT();
		await seedDeployment(t, true);
		await seedDeployment(t, false, "host-polled");
		await t.action(internal.errorMonitorActions.pollAllDeployments, {});
		expect(stream).toHaveBeenCalledTimes(1);
		expect(await countOf(t, "host-polled", "deployment-inactive-skipped")).toBe(1);
		expect(await countOf(t, DEP, "deployment-inactive-skipped")).toBe(0);
		expect(await countOf(t, "_fleet", "poll-zero-deployments")).toBe(0);
	});

	test("a poll that finds no active deployment records zero-polled, and polls nothing", async () => {
		const stream = vi.fn();
		vi.stubGlobal("fetch", stream);
		const t = makeT();
		await seedDeployment(t, false, "host-polled");
		await t.action(internal.errorMonitorActions.pollAllDeployments, {});
		await t.action(internal.errorMonitorActions.pollAllDeployments, {});
		expect(stream).not.toHaveBeenCalled();
		expect(await countOf(t, "_fleet", "poll-zero-deployments")).toBe(2);
		expect(await countOf(t, "host-polled", "deployment-inactive-skipped")).toBe(2);
	});
});

describe("site 7: webhook routing refusals", () => {
	const MAPPED = "acme/mapped-repo";
	const makeWebhookT = async () => {
		const t = makeT();
		await t.run(async (ctx) => {
			await ctx.db.insert("githubRepoMapping", {
				repo: MAPPED,
				orchestrator: "sigma",
				project: "drop-project",
				active: true,
			});
			await ctx.db.insert("githubRepoMapping", {
				repo: "acme/out-of-scope-repo",
				outOfScope: { reason: "not a fleet repository at all" },
				project: "none",
				active: true,
			});
		});
		return t;
	};
	const post = (t: T, payload: unknown, event = "issues") => {
		const body = JSON.stringify(payload);
		return t.fetch("/github/webhook", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-github-event": event,
				"x-hub-signature-256": signGithubBody(body),
				"x-github-delivery": `d-${Math.random()}`,
			},
			body,
		});
	};
	const counts = async (t: T) =>
		t.run(async (ctx) => ({
			tasks: (await ctx.db.query("tasks").collect()).length,
			missions: (await ctx.db.query("missions").collect()).length,
		}));

	test("no repository in the payload: still OK, counted", async () => {
		const t = await makeWebhookT();
		const res = await post(t, { action: "opened" });
		expect(res.status).toBe(200);
		await expectWebhookShortCircuit(res, "no repo");
		expect(await res.text()).toBe("OK - no repo");
		expect(await countOf(t, "_webhook", "webhook-no-repo")).toBe(1);
		expect(await counts(t)).toEqual({ tasks: 0, missions: 0 });
	});

	test("unmapped repository: still OK, counted", async () => {
		const t = await makeWebhookT();
		const res = await post(t, {
			action: "opened",
			repository: { full_name: "acme/unknown" },
		});
		await expectWebhookShortCircuit(res, "unmapped repo");
		expect(await res.text()).toBe("OK - unmapped repo");
		expect(await countOf(t, "_webhook", "webhook-unmapped-repo")).toBe(1);
		expect(await counts(t)).toEqual({ tasks: 0, missions: 0 });
	});

	test("out-of-scope repository: still OK, counted", async () => {
		const t = await makeWebhookT();
		const res = await post(t, {
			action: "opened",
			repository: { full_name: "acme/out-of-scope-repo" },
		});
		await expectWebhookShortCircuit(res, "repo out of scope");
		expect(await res.text()).toBe("OK - repo out of scope");
		expect(await countOf(t, "_webhook", "webhook-repo-out-of-scope")).toBe(1);
		expect(await counts(t)).toEqual({ tasks: 0, missions: 0 });
	});

	test("an issue whose mission already exists: still OK, counted, no second mission", async () => {
		const t = await makeWebhookT();
		await t.run(async (ctx) => {
			await ctx.db.insert("missionTemplates", {
				name: "issue-resolution-v3",
				steps: [{ title: "T0", description: "d" }],
				isDefault: false,
				createdBy: "sigma",
				createdAt: NOW,
				updatedAt: NOW,
			});
			await ctx.db.insert("missions", {
				name: "Fix #5 — already tracked",
				project: "drop-project",
				status: "execute",
				priority: "high",
				pilot: "sigma",
				agents: ["sigma"],
				createdBy: "sigma",
				createdAt: NOW,
				updatedAt: NOW,
			});
		});
		const res = await post(t, {
			action: "opened",
			repository: { full_name: MAPPED },
			issue: {
				number: 5,
				title: "already tracked",
				body: "b",
				html_url: `https://github.com/${MAPPED}/issues/5`,
				labels: [],
				created_at: "2026-12-01T00:00:00Z",
				updated_at: "2026-12-01T00:00:00Z",
				user: { login: "someone" },
			},
		});
		await expectWebhookShortCircuit(res, "mission exists");
		expect(await res.text()).toBe("OK - mission exists");
		expect(await countOf(t, "_webhook", "webhook-mission-exists")).toBe(1);
		expect(await counts(t)).toEqual({ tasks: 0, missions: 1 });
	});
});

describe("listMonitorHealth returns the counters", () => {
	test("drops carry deployment, predicate, a running count and a time; failures keep their shape", async () => {
		const t = makeT();
		await runEntries(t, "poll", [RBAC_DENY]);
		await runEntries(t, "poll", [RBAC_DENY]);
		const h = (await t.query(internal.errorMonitor.listMonitorHealth, {})) as {
			failures: unknown[];
			pollOk: unknown[];
			drops?: Drop[];
		};
		expect(Array.isArray(h.failures)).toBe(true);
		expect(Array.isArray(h.pollOk)).toBe(true);
		const row = h.drops?.find((d) => d.predicate === "filter-skip-default-rule");
		expect(row).toBeDefined();
		expect(row?.deployment).toBe(DEP);
		expect(row?.count).toBe(2);
		expect(row?.at).toBe(NOW);
		// A drop is not a failure, and the record never carries a log value.
		expect(JSON.stringify(h.failures)).not.toContain("filter-skip");
		expect(JSON.stringify(h)).not.toContain(LOG_VALUE);
	});
});
