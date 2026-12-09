/// <reference types="vite/client" />
// A PR has at most ONE open review task, whichever door created it. The single
// authority is the server-side by_review_pr key (reviewPrRepoFullName,
// reviewPrNumber, status): the public tasks:create stamps it and refuses a second
// open task for the same PR; the webhook path (createOrUpdateReviewTask) reads the
// same key and never rewrites a brief a station wrote. No timer, no retry: the
// check and the insert share one serializable mutation.

import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { seedBillableProjects } from "../../tests/lib/seedBillableProjects";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { actingWith, seedFleetAgents, seedOrgAgents } from "../../tests/lib/seedFleetAgents";
import { api, internal } from "../_generated/api";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

type T = ReturnType<typeof convexTest>;

async function createT(): Promise<T> {
	const t = convexTest(schema, modules).withIdentity({
		subject: "test-service-account-user-id",
	}) as unknown as T;
	await seedBillableProjects(t);
	await seedFleetAgents(t, ["eta", "sigma"]);
	return t;
}

const BRIEF = "Human-written brief: review scope, risks, and what to run.";

const createReview = (t: T, title: string, description = BRIEF) =>
	t.mutation(api.tasks.create, {
		project: "test-project",
		title,
		description,
		assignedTo: "eta",
		priority: "high",
		status: "todo",
		createdBy: "sigma",
	});

const webhook = (t: T, repoFullName: string, prNumber: number) =>
	t.mutation(internal.tasks.createOrUpdateReviewTask, {
		repoFullName,
		prNumber,
		prTitle: "webhook title",
		description: "webhook boilerplate",
		assignedTo: "eta",
		project: "test-project",
		priority: "medium",
		createdBy: "system",
		tags: ["github", "pr-review"],
	});

const openReviewRows = (t: T) =>
	t.run(async (ctx) =>
		(await ctx.db.query("tasks").collect()).filter(
			(r) => r.isReviewTask === true && r.status !== "done" && r.status !== "cancelled",
		),
	);

async function refusal(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		expect(e).toBeInstanceOf(ConvexError);
		const data = (e as ConvexError<string>).data;
		return typeof data === "string" ? data : JSON.stringify(data);
	}
	throw new Error("expected a refusal, the call succeeded");
}

// The first mutation of each test lazily imports and transforms the whole convex/
// module glob (tasks.ts is among the largest). Alone that costs ~0.7 s; inside the
// 850-file full run, with every worker transforming at once, it can pass vitest's 5 s
// default, which fails the first tests of the file (T1, T2) while the logic is sound.
// The budget is the cold-import cost under load, the same declaration the other
// module-glob suites make (e.g. unownedModules.twoPoles.test.ts, 60_000).
describe("one open review task per PR (by_review_pr is the single authority)", { timeout: 60_000 }, () => {
	test("T1: create_task then the webhook -> one open task, the create_task brief intact", async () => {
		const t = await createT();
		const id = await createReview(t, "[REVIEW] PR #42 acme/app — x");
		const hookId = await webhook(t, "acme/app", 42);
		expect(hookId).toBe(id);
		const rows = await openReviewRows(t);
		expect(rows).toHaveLength(1);
		expect(rows[0].title).toBe("[REVIEW] PR #42 acme/app — x");
		expect(rows[0].description).toBe(BRIEF);
		expect(rows[0].priority).toBe("high");
	});

	test("T2: two create_task for one PR -> second refused REVIEW_TASK_EXISTS naming the first", async () => {
		const t = await createT();
		const first = await createReview(t, "[REVIEW] PR #42 acme/app — x");
		const text = await refusal(createReview(t, "[REVIEW] PR #42 acme/app — again"));
		expect(text).toContain("REVIEW_TASK_EXISTS");
		expect(text).toContain(first);
		expect(await openReviewRows(t)).toHaveLength(1);
	});

	test("T3: webhook first, then create_task -> refused, one open row", async () => {
		const t = await createT();
		const hookId = await webhook(t, "acme/app", 42);
		const text = await refusal(createReview(t, "[REVIEW] PR #42 acme/app — x"));
		expect(text).toContain("REVIEW_TASK_EXISTS");
		expect(text).toContain(String(hookId));
		expect(await openReviewRows(t)).toHaveLength(1);
	});

	test("T4: unwired repo, create_task alone -> one row stamped with the PR key", async () => {
		const t = await createT();
		await createReview(t, "[REVIEW] PR #7 acme/app — x");
		const rows = await openReviewRows(t);
		expect(rows).toHaveLength(1);
		expect(rows[0].reviewPrRepoFullName).toBe("acme/app");
		expect(rows[0].reviewPrNumber).toBe(7);
	});

	test("T5: a done review task never blocks a re-pin", async () => {
		const t = await createT();
		const first = await createReview(t, "[REVIEW] PR #42 acme/app — x");
		await t.run(async (ctx) => ctx.db.patch(first, { status: "done" }));
		const second = await createReview(t, "[REVIEW] PR #42 acme/app — re-pin");
		expect(second).not.toBe(first);
		expect(await openReviewRows(t)).toHaveLength(1);
	});

	test("T6: same PR number on another repo is accepted", async () => {
		const t = await createT();
		await createReview(t, "[REVIEW] PR #42 acme/app — x");
		await createReview(t, "[REVIEW] PR #42 acme/other — x");
		expect(await openReviewRows(t)).toHaveLength(2);
	});

	test("T7: non-review titles mentioning PR #42 are unaffected", async () => {
		const t = await createT();
		await createReview(t, "[REVIEW] PR #42 acme/app — x");
		await createReview(t, "Follow up on PR #42 acme/app");
		await createReview(t, "Follow up on PR #42 acme/app");
		const all = await t.run(async (ctx) => ctx.db.query("tasks").collect());
		expect(all).toHaveLength(3);
		expect(all.filter((r) => r.reviewPrNumber !== undefined)).toHaveLength(1);
	});

	// Origin: Eta comment 7553198385 / task k176j4s7b88b0qcsg6gew7cz258c929j (R-11: the
	// duplicate check read every organisation's rows and filtered afterwards; a mutation
	// dropping that filter stayed green). The tenant is an index-range predicate now.
	describe("tenant isolation of the duplicate check", () => {
		const ORCH = "sigma";
		const orgCaller = (t: T, slug: string, secrets: Map<string, string>) => {
			const member = t.withIdentity({
				subject: `user-${slug}`,
				organizationId: slug,
				org_id: testClerkOrgId(slug),
			} as Parameters<T["withIdentity"]>[0]);
			return actingWith(member, secrets.get(`${slug}/${ORCH}`) ?? "");
		};
		const createAs = (c: ReturnType<typeof orgCaller>, title: string) =>
			c.mutation(api.tasks.create, {
				project: "p",
				title,
				description: BRIEF,
				assignedTo: ORCH,
				priority: "high",
				status: "todo",
				createdBy: ORCH,
			} as never);
		async function twoOrgs() {
			const t = convexTest(schema, modules);
			await seedBillableProjects(t);
			await seedFleetAgents(t, ["eta", "sigma"]);
			await t.run(async (ctx) => {
				for (const slug of ["org-a", "org-b"]) {
					await ctx.db.insert("client_org_mapping", {
						clerkOrgSlug: slug,
						clerkOrgId: testClerkOrgId(slug),
						allowedOrchestrators: [ORCH],
						scopes: ["view-own-tasks"],
						displayName: slug,
						isActive: true,
						createdAt: Date.now(),
					});
				}
			});
			const secrets = await seedOrgAgents(t, [
				["org-a", ORCH],
				["org-b", ORCH],
			]);
			const master = t.withIdentity({ subject: "test-service-account-user-id" }) as unknown as T;
			return { t: t as unknown as T, master, a: orgCaller(t as unknown as T, "org-a", secrets), b: orgCaller(t as unknown as T, "org-b", secrets) };
		}

		test("T8: org-a's open review task for repo X PR #N does not refuse org-b's create, and no refusal names it", async () => {
			const { t, a, b } = await twoOrgs();
			const first = await createAs(a, "[REVIEW] PR #42 acme/app — org a");
			const second = await createAs(b, "[REVIEW] PR #42 acme/app — org b");
			expect(second).not.toBe(first);
			const rows = await openReviewRows(t);
			expect(rows).toHaveLength(2);
			expect(rows.map((r) => r.orgId).sort()).toEqual(["org-a", "org-b"]);
			// Inside one organisation the refusal still fires, and names only that org's task.
			const text = await refusal(createAs(b, "[REVIEW] PR #42 acme/app — org b again"));
			expect(text).toContain("REVIEW_TASK_EXISTS");
			expect(text).toContain(String(second));
			expect(text).not.toContain(String(first));
		});

		test("T9: a fleet-master row (no orgId) and an org row for one PR do not see each other", async () => {
			const { t, master: m, a } = await twoOrgs();
			const master = await createReview(m, "[REVIEW] PR #77 acme/app — master");
			const org = await createAs(a, "[REVIEW] PR #77 acme/app — org a");
			expect(org).not.toBe(master);
			const rows = await openReviewRows(t);
			expect(rows).toHaveLength(2);
			// The master's own duplicate is still refused, naming the master row only.
			const text = await refusal(createReview(m, "[REVIEW] PR #77 acme/app — master again"));
			expect(text).toContain(String(master));
			expect(text).not.toContain(String(org));
		});
	});
});
