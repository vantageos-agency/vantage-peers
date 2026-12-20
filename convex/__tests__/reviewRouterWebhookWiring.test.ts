/// <reference types="vite/client" />
// The webhook still creates the review task exactly as before, and schedules ONE
// shadow routing job beside it (convex/http.ts pull_request opened/synchronize).
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	signGithubBody,
	TEST_WEBHOOK_SECRET,
} from "../../tests/lib/githubWebhookSignature";
import schema from "../schema";
import { expectWebhookProcessed } from "../../tests/lib/webhookResponse";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

const REPO = "vantageos-agency/vantage-peers";

const createT = async () => {
	const t = convexTest(schema, modules);
	await t.run(async (ctx) => {
		await ctx.db.insert("githubRepoMapping", {
			repo: REPO,
			orchestrator: "sigma",
			project: "vantage-peers",
			active: true,
		});
		await ctx.db.insert("taskClosureConfig", {
			key: "reviewerDefault",
			value: ["eta"],
			updatedAt: Date.now(),
		});
		for (const name of ["eta", "sigma"]) {
			await ctx.db.insert("profiles", {
				orchestratorId: name,
				name,
				static: { role: name, workspace: "test", capabilities: [] },
				dynamic: { lastSeen: Date.now(), sessionCount: 1 },
			});
		}
	});
	return t;
};

beforeEach(() => {
	vi.useFakeTimers();
	process.env.GITHUB_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
});
afterEach(() => {
	vi.useRealTimers();
	delete process.env.GITHUB_WEBHOOK_SECRET;
});

const post = (
	t: Awaited<ReturnType<typeof createT>>,
	action: string,
	number: number,
) => {
	const body = JSON.stringify({
		action,
		pull_request: {
			number,
			title: "feat: a change",
			body: "why it changes",
			html_url: `https://github.com/${REPO}/pull/${number}`,
			user: { login: "someone" },
			head: { ref: "feat/x", sha: "deadbeefcafe" },
		},
		repository: { full_name: REPO },
	});
	return t.fetch("/github/webhook", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-github-event": "pull_request",
			"x-github-delivery": crypto.randomUUID(),
			"x-hub-signature-256": signGithubBody(body),
		},
		body,
	});
};

const shadowJobs = (t: Awaited<ReturnType<typeof createT>>) =>
	t.run(async (ctx) => {
		const jobs = await ctx.db.system.query("_scheduled_functions").collect();
		return jobs.filter((j) => j.name.includes("reviewRouter:shadowRoute"));
	});

const reviewTasks = (t: Awaited<ReturnType<typeof createT>>) =>
	t.run(async (ctx) =>
		(await ctx.db.query("tasks").collect()).filter((task) =>
			task.title.startsWith("[Review] "),
		),
	);

describe("webhook -> shadow router wiring", () => {
	test("opened: the review task is created as before AND exactly one shadowRoute job is scheduled", async () => {
		const t = await createT();
		const res = await post(t, "opened", 77);
		expect(res.status).toBe(200);
		await expectWebhookProcessed(res);

		const tasks = await reviewTasks(t);
		expect(tasks).toHaveLength(1);
		expect(tasks[0].title).toBe(`[Review] ${REPO} PR #77: feat: a change`);
		expect(tasks[0].assignedTo).toBe("eta");

		const jobs = await shadowJobs(t);
		expect(jobs).toHaveLength(1);
		expect(jobs[0].args[0]).toMatchObject({
			repoFullName: REPO,
			prNumber: 77,
			title: "feat: a change",
			body: "why it changes",
			headSha: "deadbeefcafe",
		});
	});

	test("synchronize schedules a job per push; the review task stays one", async () => {
		const t = await createT();
		await expectWebhookProcessed(await post(t, "opened", 78));
		await expectWebhookProcessed(await post(t, "synchronize", 78));
		expect(await reviewTasks(t)).toHaveLength(1);
		expect(await shadowJobs(t)).toHaveLength(2);
	});

	test("a PR with no body schedules with an empty body, not a crash", async () => {
		const t = await createT();
		const body = JSON.stringify({
			action: "opened",
			pull_request: {
				number: 79,
				title: "t",
				body: null,
				html_url: `https://github.com/${REPO}/pull/79`,
				user: { login: "someone" },
				head: { ref: "feat/y", sha: "0123456" },
			},
			repository: { full_name: REPO },
		});
		const res = await t.fetch("/github/webhook", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-github-event": "pull_request",
				"x-github-delivery": crypto.randomUUID(),
				"x-hub-signature-256": signGithubBody(body),
			},
			body,
		});
		expect(res.status).toBe(200);
		await expectWebhookProcessed(res);
		const jobs = await shadowJobs(t);
		expect(jobs).toHaveLength(1);
		expect(jobs[0].args[0]).toMatchObject({ body: "" });
	});
});
