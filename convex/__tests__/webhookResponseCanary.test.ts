/// <reference types="vite/client" />
// The canary's own poles. REAL MATERIAL: the three strings the route really
// answers (convex/http.ts), pinned against the source, then driven through the
// real route with `t.fetch`.
//   pass  : convex/http.ts  `return new Response("OK", { status: 200 })`
//   block : convex/http.ts  `return new Response("OK - unmapped repo", ...)`
//   named : convex/http.ts  `return new Response("OK - duplicate delivery", ...)`
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TEST_WEBHOOK_SECRET, signGithubBody } from "../../tests/lib/githubWebhookSignature";
import { enableGithubReviewTasks } from "../../tests/lib/githubReviewTasks";
import schema from "../schema";
import { expectWebhookProcessed, expectWebhookShortCircuit } from "../../tests/lib/webhookResponse";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("search") && !path.includes("backfill"),
	),
);

const REPO = "vantageos-agency/canary-repo";

const makeT = () => convexTest(schema, modules);
type T = ReturnType<typeof makeT>;

const seedMapping = async (t: T) => {
	await t.run(async (ctx) => {
		await ctx.db.insert("githubRepoMapping", {
			repo: REPO,
			orchestrator: "sigma",
			project: "vantage-peers",
			active: true,
		});
		await ctx.db.insert("taskClosureConfig", { key: "reviewerDefault", value: ["eta"], updatedAt: Date.now() });
		for (const id of ["eta", "sigma"]) {
			await ctx.db.insert("profiles", {
				orchestratorId: id,
				name: id,
				static: { role: id, workspace: "test", capabilities: [] },
				dynamic: { lastSeen: Date.now(), sessionCount: 1 },
			});
		}
	});
	await enableGithubReviewTasks(t);
};

const post = (t: T, delivery: string = crypto.randomUUID()) => {
	const body = JSON.stringify({
		action: "opened",
		pull_request: {
			number: 5,
			title: "canary",
			html_url: `https://github.com/${REPO}/pull/5`,
			user: { login: "someone" },
			head: { ref: "feat/x" },
		},
		repository: { full_name: REPO },
	});
	return t.fetch("/github/webhook", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-github-event": "pull_request",
			"x-github-delivery": delivery,
			"x-hub-signature-256": signGithubBody(body),
		},
		body,
	});
};

const res = (body: string, status = 200) => new Response(body, { status });

const failure = async (p: Promise<void>): Promise<string> => {
	try {
		await p;
	} catch (e) {
		return (e as Error).message;
	}
	return "";
};

beforeEach(() => {
	vi.useFakeTimers();
	process.env.GITHUB_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
});
afterEach(() => {
	vi.useRealTimers();
	delete process.env.GITHUB_WEBHOOK_SECRET;
});

describe("the strings the helper judges are the strings the route answers", () => {
	const http = readFileSync(resolve(__dirname, "../http.ts"), "utf8");
	test("convex/http.ts still carries the processed body and the two named short-circuits", () => {
		expect(http).toContain('new Response("OK", { status: 200 })');
		expect(http).toContain('"OK - unmapped repo"');
		expect(http.match(/"OK - duplicate delivery"/g)).toHaveLength(1);
	});
});

describe("expectWebhookProcessed", () => {
	test("pass: a body of exactly OK", async () => {
		await expectWebhookProcessed(res("OK"));
	});
	test("block: names the cause verbatim on an early return", async () => {
		expect(await failure(expectWebhookProcessed(res("OK - unmapped repo")))).toBe(
			'webhook short-circuited ("OK - unmapped repo") — the suite measures nothing',
		);
	});
	test("a non-200 is a separate failure, said so", async () => {
		const m = await failure(expectWebhookProcessed(res("Invalid signature", 401)));
		expect(m).toContain("HTTP 401");
		expect(m).not.toContain("short-circuited");
	});
	test("an unrecognised 200 body is refused, never passed", async () => {
		expect(await failure(expectWebhookProcessed(res("fine")))).toContain("unrecognised body");
	});
	test("reads a clone: the caller can still read the body", async () => {
		const r = res("OK");
		await expectWebhookProcessed(r);
		expect(await r.text()).toBe("OK");
	});
});

describe("expectWebhookShortCircuit", () => {
	test("pass: the named early exit", async () => {
		await expectWebhookShortCircuit(res("OK - duplicate delivery"), "duplicate delivery");
	});
	test("pass: a reason prefix matches a body with a tail", async () => {
		await expectWebhookShortCircuit(res("OK - installation deleted, 2 binding(s) deactivated"), "installation deleted");
	});
	test("block: a processed delivery is not the named short-circuit", async () => {
		expect(await failure(expectWebhookShortCircuit(res("OK"), "duplicate delivery"))).toContain("expected the short-circuit");
	});
	test("block: a different early exit is not the named one", async () => {
		expect(await failure(expectWebhookShortCircuit(res("OK - unmapped repo"), "duplicate delivery"))).toContain(
			'("OK - unmapped repo")',
		);
	});
	test("block: a non-200 is not a short-circuit", async () => {
		expect(await failure(expectWebhookShortCircuit(res("OK - duplicate delivery", 500), "duplicate delivery"))).toContain("HTTP 500");
	});
});

describe("through the real route", () => {
	test("pass pole: a mapped repo's pull_request.opened runs to the end", async () => {
		const t = makeT();
		await seedMapping(t);
		await expectWebhookProcessed(await post(t));
	});
	test("block pole: no githubRepoMapping row -> OK - unmapped repo, and the helper fails on it", async () => {
		const t = makeT();
		const r = await post(t);
		expect(await r.clone().text()).toBe("OK - unmapped repo");
		expect(await failure(expectWebhookProcessed(r))).toContain('webhook short-circuited ("OK - unmapped repo")');
	});
	test("named pole: a redelivery answers OK - duplicate delivery, asserted by name", async () => {
		const t = makeT();
		await seedMapping(t);
		await expectWebhookProcessed(await post(t, "same-delivery"));
		await expectWebhookShortCircuit(await post(t, "same-delivery"), "duplicate delivery");
	});
});
