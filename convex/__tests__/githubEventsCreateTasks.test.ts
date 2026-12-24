/// <reference types="vite/client" />
// GitHub events create tasks again (task k175ddj525bpd0zyw1h9bsz6j98mmnzp).
// The fleet-only bind door (GitHub-proven, dry run by default), the routing rule
// that follows from it, and what each webhook event creates.

import { getZodOutputSchema } from "../../tests/lib/ownerBindingSchema";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	signGithubBody,
	TEST_WEBHOOK_SECRET,
} from "../../tests/lib/githubWebhookSignature";
import { seedOrgAgents } from "../../tests/lib/seedFleetAgents";
import {
	expectWebhookProcessed,
	expectWebhookShortCircuit,
} from "../../tests/lib/webhookResponse";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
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

const OP = "vp-op";
const ACME = "acme";
const GLOBEX = "globex";
const OWN_REPO = "vantageos-agency/vantage-peers";
const CLIENT_REPO = "elpiarthera/cgt-alsachimie-workspace";

const makeT = () => convexTest(schema, modules);
type T = ReturnType<typeof makeT>;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	vi.stubEnv("GITHUB_WEBHOOK_SECRET", TEST_WEBHOOK_SECRET);
	vi.stubEnv("GITHUB_TOKEN", "");
	vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

async function seed(t: T) {
	await t.run(async (ctx) => {
		for (const slug of [OP, ACME, GLOBEX]) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: ["sigma"],
				scopes: ["view-own-tasks", "manage-repo-mappings"],
				displayName: slug,
				isActive: true,
				createdAt: 1,
				...(slug === OP ? { orgKind: "operator" as const } : {}),
			});
		}
		await ctx.db.insert("profiles", {
			orchestratorId: "sigma",
			name: "sigma",
			static: { role: "sigma", workspace: "test", capabilities: [] },
			dynamic: { lastSeen: Date.now(), sessionCount: 1 },
		});
	});
	await seedOrgAgents(t, [
		[OP, "sigma"],
		[ACME, "sigma"],
		[GLOBEX, "sigma"],
	]);
}

const mapRepo = (t: T, repo: string, org: string | undefined) =>
	t.run(async (ctx) =>
		ctx.db.insert("githubRepoMapping", {
			repo,
			orchestrator: "sigma",
			project: "proj",
			active: true,
			...(org === undefined
				? {}
				: { orgId: org, clerkOrgId: testClerkOrgId(org) }),
		}),
	);

const bindRow = (t: T, owner: string, org: string) =>
	t.run(async (ctx) =>
		ctx.db.insert("githubOwnerBindings", {
			owner,
			orgId: org,
			clerkOrgId: testClerkOrgId(org),
			proof: "github-token-admin",
			accountType: "Organization",
			githubUserLogin: "bot",
			boundAt: 1,
			active: true,
		}),
	);

const post = async (
	t: T,
	event: string,
	payload: Record<string, unknown>,
	delivery: string = crypto.randomUUID(),
) => {
	const body = JSON.stringify(payload);
	return await t.fetch("/github/webhook", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-github-event": event,
			"x-github-delivery": delivery,
			"x-hub-signature-256": signGithubBody(body),
		},
		body,
	});
};

const issue = (repo: string, number = 7, title = "Broken thing") => ({
	number,
	title,
	body: "b",
	state: "open",
	html_url: `https://github.com/${repo}/issues/${number}`,
	labels: [],
	created_at: "2026-01-01T00:00:00Z",
	updated_at: "2026-01-01T00:00:00Z",
	user: { login: "reporter", type: "User" },
});
const opened = (repo: string, number = 7, title?: string) => ({
	action: "opened",
	repository: { full_name: repo },
	issue: issue(repo, number, title),
});
const assigned = (repo: string, number = 7) => ({
	action: "assigned",
	repository: { full_name: repo },
	assignee: { login: "elpiarthera" },
	issue: issue(repo, number),
});
const comment = (repo: string, body: string, state = "open") => ({
	action: "created",
	repository: { full_name: repo },
	issue: { ...issue(repo), state },
	comment: {
		html_url: `https://github.com/${repo}/issues/7#issuecomment-1`,
		body,
		user: { login: "outsider", type: "User" },
	},
});
const pr = (repo: string, action: string, merged = false) => ({
	action,
	repository: { full_name: repo },
	pull_request: {
		number: 12,
		title: "feat: x",
		body: "b",
		merged,
		merge_commit_sha: merged ? "abc1234" : null,
		html_url: `https://github.com/${repo}/pull/12`,
		user: { login: "someone" },
		head: { ref: "feat/x", sha: "deadbeef" },
	},
});

const tasks = (t: T) => t.run(async (ctx) => ctx.db.query("tasks").collect());
const messages = (t: T) =>
	t.run(async (ctx) => ctx.db.query("messages").collect());
const missions = (t: T) =>
	t.run(async (ctx) => ctx.db.query("missions").collect());

const member = (t: T, slug: string) =>
	t.withIdentity({
		subject: `member-${slug}`,
		organizationSlug: slug,
		org_id: testClerkOrgId(slug),
		orgRole: "org:member",
	} as Parameters<T["withIdentity"]>[0]);

async function visibleTo(t: T, slug: string, taskId: string) {
	const row = await member(t, slug).query(api.tasks.get, {
		taskId: taskId as never,
	});
	return row !== null;
}

// ── GitHub answers ───────────────────────────────────────────────────────────

type Answer = { status: number; body: string };
const json = (status: number, value: unknown): Answer => ({
	status,
	body: JSON.stringify(value),
});

function stubGithub(routes: Record<string, Answer>) {
	vi.stubEnv("GITHUB_TOKEN", "test-token");
	const calls: string[] = [];
	vi.stubGlobal("fetch", async (input: string | URL) => {
		const path = new URL(String(input)).pathname;
		calls.push(path);
		const a = routes[path] ?? json(404, { message: "Not Found" });
		return new Response(a.body, { status: a.status });
	});
	return calls;
}
const ME = json(200, { login: "elpiarthera", type: "User" });
const MEMBERSHIP = "/user/memberships/orgs/vantageos-agency";
const adminOfOrg = {
	"/user": ME,
	[MEMBERSHIP]: json(200, {
		state: "active",
		role: "admin",
		organization: { login: "VantageOS-Agency" },
	}),
};

const bind = (t: T, owner: string, apply?: boolean) =>
	t.action(internal.githubOwnerBinding.bindOperatorOwner, {
		owner,
		...(apply === undefined ? {} : { apply }),
	});
const bindings = (t: T) =>
	t.run(async (ctx) => ctx.db.query("githubOwnerBindings").collect());

describe("bind door", () => {
	test("dry run is the default and writes nothing", async () => {
		const t = makeT();
		await seed(t);
		stubGithub(adminOfOrg);
		const out = await bind(t, "vantageos-agency");
		expect(out.status).toBe("would-bind");
		expect(await bindings(t)).toHaveLength(0);
	});

	test("apply binds an Organization the token administers to the derived operator org, with no installation id", async () => {
		const t = makeT();
		await seed(t);
		stubGithub(adminOfOrg);
		const out = await bind(t, "VantageOS-Agency", true);
		expect(out.status).toBe("bound");
		const rows = await bindings(t);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			owner: "vantageos-agency",
			orgId: OP,
			clerkOrgId: testClerkOrgId(OP),
			accountType: "Organization",
			githubUserLogin: "elpiarthera",
			proof: "github-token-admin",
			active: true,
		});
		expect(rows[0].installationId).toBeUndefined();
	});

	test("apply binds the token's own User account", async () => {
		const t = makeT();
		await seed(t);
		const calls = stubGithub({ "/user": ME });
		expect((await bind(t, "elpiarthera", true)).status).toBe("bound");
		expect((await bindings(t))[0].accountType).toBe("User");
		expect(calls).toEqual(["/user"]);
	});

	test("idempotent: a second apply writes no second row", async () => {
		const t = makeT();
		await seed(t);
		stubGithub(adminOfOrg);
		await bind(t, "vantageos-agency", true);
		expect((await bind(t, "vantageos-agency", true)).status).toBe(
			"already-bound",
		);
		expect(await bindings(t)).toHaveLength(1);
	});

	test("refuses an owner actively bound to another organisation", async () => {
		const t = makeT();
		await seed(t);
		await bindRow(t, "vantageos-agency", ACME);
		stubGithub(adminOfOrg);
		await expect(bind(t, "vantageos-agency", true)).rejects.toThrow(
			"owner-bound-to-another-org",
		);
		expect((await bindings(t)).map((b) => b.orgId)).toEqual([ACME]);
	});

	const refusals: Array<[string, Record<string, Answer>, string]> = [
		[
			"not admin",
			{
				"/user": ME,
				[MEMBERSHIP]: json(200, {
					state: "active",
					role: "member",
					organization: { login: "vantageos-agency" },
				}),
			},
			"not-admin",
		],
		[
			"pending membership",
			{
				"/user": ME,
				[MEMBERSHIP]: json(200, {
					state: "pending",
					role: "admin",
					organization: { login: "vantageos-agency" },
				}),
			},
			"not-admin",
		],
		[
			"membership of another organisation",
			{
				"/user": ME,
				[MEMBERSHIP]: json(200, {
					state: "active",
					role: "admin",
					organization: { login: "someone-else" },
				}),
			},
			"github-answer-unreadable",
		],
		["401", { "/user": json(401, {}) }, "github-http-401"],
		["500", { "/user": ME, [MEMBERSHIP]: json(500, {}) }, "github-http-500"],
		[
			"bad JSON",
			{ "/user": { status: 200, body: "<html>" } },
			"github-answer-unreadable",
		],
		[
			"no login in the answer",
			{ "/user": json(200, { type: "User" }) },
			"github-answer-unreadable",
		],
	];
	test("refused when the token's own account is not a User (a bot): nothing written", async () => {
		const t = makeT();
		await seed(t);
		stubGithub({ "/user": json(200, { login: "elpiarthera", type: "Bot" }) });
		await expect(bind(t, "elpiarthera", true)).rejects.toThrow(
			"GET /user is not a User",
		);
		expect(await bindings(t)).toHaveLength(0);
	});
	test.each(refusals)("refused (%s): nothing written", async (_n, routes, reason) => {
		const t = makeT();
		await seed(t);
		stubGithub(routes);
		await expect(bind(t, "vantageos-agency", true)).rejects.toThrow(reason);
		expect(await bindings(t)).toHaveLength(0);
	});

	test("refused with no token, without calling GitHub", async () => {
		const t = makeT();
		await seed(t);
		const calls = stubGithub(adminOfOrg);
		vi.stubEnv("GITHUB_TOKEN", "");
		await expect(bind(t, "vantageos-agency", true)).rejects.toThrow(
			"github-token-missing",
		);
		expect(calls).toEqual([]);
		expect(await bindings(t)).toHaveLength(0);
	});

	test("refused when there is no operator organisation", async () => {
		const t = makeT();
		stubGithub(adminOfOrg);
		await expect(bind(t, "vantageos-agency", true)).rejects.toThrow(
			"operator-org-not-one",
		);
		expect(await bindings(t)).toHaveLength(0);
	});

	test("an owner that is not a GitHub login is refused before any call", async () => {
		const t = makeT();
		await seed(t);
		const calls = stubGithub(adminOfOrg);
		await expect(bind(t, "a/../b", true)).rejects.toThrow("invalid-owner");
		expect(calls).toEqual([]);
	});

	test("the dry run names the rows of other organisations that would receive this owner's events", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, CLIENT_REPO, ACME);
		await mapRepo(t, "elpiarthera/own", OP);
		stubGithub({ "/user": ME });
		const out = await bind(t, "elpiarthera");
		expect(out.otherOrgMappings).toEqual([{ repo: CLIENT_REPO, orgId: ACME }]);
	});

	test("unbind: dry run by default, apply deactivates, another org's binding is refused", async () => {
		const t = makeT();
		await seed(t);
		await bindRow(t, "vantageos-agency", OP);
		await bindRow(t, "acme-gh", ACME);
		const unbind = (owner: string, apply?: boolean) =>
			t.mutation(internal.githubOwnerBinding.unbindOperatorOwner, {
				owner,
				...(apply === undefined ? {} : { apply }),
			});
		expect((await unbind("vantageos-agency")).status).toBe("would-unbind");
		expect((await bindings(t))[0].active).toBe(true);
		expect((await unbind("vantageos-agency", true)).status).toBe("unbound");
		expect((await bindings(t))[0].active).toBe(false);
		expect((await unbind("vantageos-agency", true)).status).toBe("not-bound");
		await expect(unbind("acme-gh", true)).rejects.toThrow(
			"owner-bound-to-another-org",
		);
	});

	test("read back: the binding and how each mapping of the owner routes", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, CLIENT_REPO, ACME);
		await bindRow(t, "elpiarthera", OP);
		const out = await t.query(
			internal.githubOwnerBinding.describeOwnerBinding,
			{ owner: "elpiarthera" },
		);
		expect(out.binding).toMatchObject({ orgId: OP, active: true });
		expect(out.mappings).toEqual([
			{ repo: CLIENT_REPO, orgId: ACME, routed: true, reason: null },
		]);
	});

	test("listBindings stays valid for the RUNNING MCP schema, and the new MCP asks for the token-proven rows", async () => {
		const t = makeT();
		await seed(t);
		await bindRow(t, "vantageos-agency", OP);
		const master = member(t, OP);
		const old = await master.query(api.githubOwnerBinding.listBindings, {});
		const running = getZodOutputSchema("running");
		expect(
			running.safeParse({ bindings: old.items, nextCursor: old.nextCursor })
				.success,
		).toBe(true);
		expect(old.items).toEqual([]);
		const fresh = await master.query(api.githubOwnerBinding.listBindings, {
			includeProven: true,
		});
		expect(fresh.items).toHaveLength(1);
		const current = getZodOutputSchema("current");
		expect(
			current.safeParse({ bindings: fresh.items, nextCursor: null }).success,
		).toBe(true);
		expect(
			running.safeParse({ bindings: fresh.items, nextCursor: null }).success,
		).toBe(false);
	});
});

describe("issue opened", () => {
	test("own owner bound: exactly one task, visible to the operator org only, no mission", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, OWN_REPO, OP);
		await bindRow(t, "vantageos-agency", OP);
		await expectWebhookProcessed(await post(t, "issues", opened(OWN_REPO)));
		const rows = await tasks(t);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			orgId: OP,
			clerkOrgId: testClerkOrgId(OP),
			assignedTo: "sigma",
			project: "proj",
		});
		expect(rows[0].assignedToId).toBeDefined();
		expect(rows[0].title).toContain("Broken thing");
		for (const part of [`${OWN_REPO}/issues/7`, "@reporter", OWN_REPO]) {
			expect(rows[0].description).toContain(part);
		}
		expect(await visibleTo(t, OP, rows[0]._id)).toBe(true);
		expect(await visibleTo(t, ACME, rows[0]._id)).toBe(false);
		expect(await missions(t)).toHaveLength(0);
	});

	test("client mapping under our owner: one task in the client's org, invisible to another client; notice in the client's tenant", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, CLIENT_REPO, ACME);
		await bindRow(t, "elpiarthera", OP);
		await expectWebhookProcessed(await post(t, "issues", opened(CLIENT_REPO)));
		const rows = await tasks(t);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			orgId: ACME,
			clerkOrgId: testClerkOrgId(ACME),
		});
		const acmeSigma = await t.run(async (ctx) =>
			ctx.db
				.query("agents")
				.withIndex("by_org_normalized_name", (q) =>
					q.eq("orgSlug", ACME).eq("normalizedName", "sigma"),
				)
				.unique(),
		);
		expect(rows[0].assignedToId).toBe(acmeSigma?._id);
		expect(await visibleTo(t, ACME, rows[0]._id)).toBe(true);
		expect(await visibleTo(t, GLOBEX, rows[0]._id)).toBe(false);
		const sent = await messages(t);
		expect(sent.map((m) => m.tenantId)).toEqual([ACME]);
	});

	test("the organisation slug taken over by another org: not routed to the new holder", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, CLIENT_REPO, ACME);
		await bindRow(t, "elpiarthera", OP);
		await t.run(async (ctx) => {
			const row = await ctx.db
				.query("client_org_mapping")
				.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", ACME))
				.unique();
			if (row) await ctx.db.patch(row._id, { clerkOrgId: "org_NewHolder" });
		});
		await expectWebhookShortCircuit(
			await post(t, "issues", opened(CLIENT_REPO)),
			"unproven repo mapping",
		);
		expect(await tasks(t)).toHaveLength(0);
		expect(await messages(t)).toHaveLength(0);
	});

	test("owner not bound: dropped and counted", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, OWN_REPO, OP);
		await expectWebhookShortCircuit(
			await post(t, "issues", opened(OWN_REPO)),
			"unproven repo mapping",
		);
		expect(await tasks(t)).toHaveLength(0);
		const drops = await t.run(async (ctx) =>
			JSON.stringify(await ctx.db.query("errorMonitorConfig").collect()),
		);
		expect(drops).toContain("webhook-unproven-repo-mapping");
	});

	test("owner bound to client A, mapping of client B: dropped", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, "acme-gh/r", GLOBEX);
		await bindRow(t, "acme-gh", ACME);
		await expectWebhookShortCircuit(
			await post(t, "issues", opened("acme-gh/r")),
			"unproven repo mapping",
		);
		expect(await tasks(t)).toHaveLength(0);
	});

	test("owner bound to client A, mapping of the operator org: dropped", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, "acme-gh/r", OP);
		await bindRow(t, "acme-gh", ACME);
		await expectWebhookShortCircuit(
			await post(t, "issues", opened("acme-gh/r")),
			"unproven repo mapping",
		);
	});

	test("listUnprovenMappings agrees with the routing rule", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, CLIENT_REPO, ACME);
		await mapRepo(t, "acme-gh/r", GLOBEX);
		await mapRepo(t, "nobody/r", ACME);
		await bindRow(t, "elpiarthera", OP);
		await bindRow(t, "acme-gh", ACME);
		const out = await member(t, GLOBEX).run(async (ctx) => {
			const { collectUnprovenMappings } = await import(
				"../githubOwnerBinding"
			);
			return await collectUnprovenMappings(ctx as never, 50, null);
		});
		expect(out.items.map((i) => [i.repo, i.reason]).sort()).toEqual([
			["acme-gh/r", "owner-bound-to-another-org"],
			["nobody/r", "owner-not-bound"],
		]);
	});

	test("same delivery twice: one task, one notice", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, OWN_REPO, OP);
		await bindRow(t, "vantageos-agency", OP);
		await expectWebhookProcessed(await post(t, "issues", opened(OWN_REPO), "d1"));
		await expectWebhookProcessed(await post(t, "issues", opened(OWN_REPO), "d1"));
		expect(await tasks(t)).toHaveLength(1);
		expect(await messages(t)).toHaveLength(1);
	});

	test("an open task already covers the issue: nothing new on opened or assigned", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, OWN_REPO, OP);
		await bindRow(t, "vantageos-agency", OP);
		await post(t, "issues", opened(OWN_REPO));
		await expectWebhookProcessed(await post(t, "issues", assigned(OWN_REPO)));
		await expectWebhookShortCircuit(
			await post(t, "issues", opened(OWN_REPO)),
			"issue already covered",
		);
		expect(await tasks(t)).toHaveLength(1);
		expect(await messages(t)).toHaveLength(1);
	});

	test("a fleet task that names no organisation covers an operator repository's issue", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, OWN_REPO, OP);
		await bindRow(t, "vantageos-agency", OP);
		await t.run(async (ctx) =>
			ctx.db.insert("tasks", {
				title: "fix it",
				description: `https://github.com/${OWN_REPO}/issues/7`,
				project: "proj",
				assignedTo: "eta",
				status: "in_progress",
				priority: "high",
				createdBy: "sigma",
				createdAt: 1,
				updatedAt: 1,
			}),
		);
		await expectWebhookShortCircuit(
			await post(t, "issues", opened(OWN_REPO)),
			"issue already covered",
		);
		expect(await tasks(t)).toHaveLength(1);
	});

	test("another org's task, or another issue's number, does not cover", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, OWN_REPO, OP);
		await mapRepo(t, CLIENT_REPO, ACME);
		await bindRow(t, "vantageos-agency", OP);
		await bindRow(t, "elpiarthera", OP);
		await post(t, "issues", opened(OWN_REPO, 70));
		await post(t, "issues", opened(CLIENT_REPO, 7));
		await post(t, "issues", opened(OWN_REPO, 7));
		expect(await tasks(t)).toHaveLength(3);
	});

	const openTask = (t: T, row: { title: string; description?: string; project?: string }) =>
		t.run(async (ctx) =>
			ctx.db.insert("tasks", {
				project: "proj",
				...row,
				orgId: OP,
				clerkOrgId: testClerkOrgId(OP),
				assignedTo: "eta",
				status: "todo",
				priority: "high",
				createdBy: "sigma",
				createdAt: 1,
				updatedAt: 1,
			}),
		);
	const boundOwnRepo = async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, OWN_REPO, OP);
		await bindRow(t, "vantageos-agency", OP);
		return t;
	};

	test.each([
		[
			"a review of another repository's PR #7",
			{ title: "[REVIEW] PR #7 vantageos-agency/logo-book" },
		],
		["a #7 that is not an issue", { title: "Fix demand #7 of the brief" }],
		[
			"a repository whose name extends this one, in another project",
			{ title: `Fix ${OWN_REPO}-worker #7`, project: "other" },
		],
		[
			"another repository's issue #7 by URL, in the same project",
			{
				title: "fix #7",
				description: "https://github.com/vantageos-agency/logo-book/issues/7",
			},
		],
	])("does not cover: %s", async (_name, row) => {
		const t = await boundOwnRepo();
		await openTask(t, row);
		await expectWebhookProcessed(await post(t, "issues", opened(OWN_REPO)));
		expect(await tasks(t)).toHaveLength(2);
		expect(await messages(t)).toHaveLength(1);
	});

	test("does not cover: the webhook's own task for another repository's issue #7 in the same project", async () => {
		const t = await boundOwnRepo();
		await mapRepo(t, "vantageos-agency/logo-book", OP);
		await post(t, "issues", opened("vantageos-agency/logo-book"));
		await expectWebhookProcessed(await post(t, "issues", opened(OWN_REPO)));
		expect(await tasks(t)).toHaveLength(2);
		expect(await messages(t)).toHaveLength(2);
	});

	test.each([
		["the exact repository name with #7", { title: `Fix ${OWN_REPO} #7` }],
		[
			"the name ending a sentence",
			{ title: "Fix #7", description: `Reported in ${OWN_REPO}.` },
		],
		[
			"the issue's URL",
			{ title: "fix", description: `https://github.com/${OWN_REPO}/issues/7` },
		],
	])("covers, whatever the project: %s", async (_name, row) => {
		const t = await boundOwnRepo();
		await openTask(t, { ...row, project: "other" });
		await expectWebhookShortCircuit(
			await post(t, "issues", opened(OWN_REPO)),
			"issue already covered",
		);
		expect(await tasks(t)).toHaveLength(1);
		expect(await messages(t)).toHaveLength(0);
	});

	test("a done task does not cover", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, OWN_REPO, OP);
		await bindRow(t, "vantageos-agency", OP);
		await post(t, "issues", opened(OWN_REPO));
		await t.run(async (ctx) => {
			for (const r of await ctx.db.query("tasks").collect()) {
				await ctx.db.patch(r._id, { status: "done" });
			}
		});
		await post(t, "issues", assigned(OWN_REPO));
		expect(await tasks(t)).toHaveLength(2);
	});

	test("kill switch: an [Auto] issue creates one task like any other issue, and nothing is fetched", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, OWN_REPO, OP);
		await bindRow(t, "vantageos-agency", OP);
		vi.stubEnv("AUTO_IRP_PAUSED", "true");
		const calls = stubGithub({});
		await expectWebhookProcessed(
			await post(t, "issues", opened(OWN_REPO, 7, "[Auto] boom")),
		);
		const rows = await tasks(t);
		expect(rows.map((r) => r.title)).toEqual(["[GitHub #7] [Auto] boom"]);
		expect(calls).toEqual([]);
	});

	test("no GitHub acknowledgment comment is posted", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, OWN_REPO, OP);
		await bindRow(t, "vantageos-agency", OP);
		const calls = stubGithub({});
		await post(t, "issues", opened(OWN_REPO));
		expect(calls).toEqual([]);
	});
});

describe("issue comment", () => {
	const setup = async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, OWN_REPO, OP);
		await bindRow(t, "vantageos-agency", OP);
		return t;
	};
	test("a mention creates the mention task and not the bridge task, and the message stays", async () => {
		const t = await setup();
		await post(t, "issue_comment", comment(OWN_REPO, "hi @elpiarthera"));
		const rows = await tasks(t);
		expect(rows.map((r) => r.title)).toEqual([
			"[GitHub #7] Mentioned: Broken thing",
		]);
		expect(rows[0].orgId).toBe(OP);
		expect(await messages(t)).toHaveLength(1);
	});
	test("no mention: one bridge task", async () => {
		const t = await setup();
		await post(t, "issue_comment", comment(OWN_REPO, "hi"));
		const rows = await tasks(t);
		expect(rows).toHaveLength(1);
		expect(rows[0].title.startsWith("[Bridge #7]")).toBe(true);
	});
	test("closed issue without mention: no task", async () => {
		const t = await setup();
		await post(t, "issue_comment", comment(OWN_REPO, "hi", "closed"));
		expect(await tasks(t)).toHaveLength(0);
	});
});

describe("pull requests", () => {
	const setup = async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, OWN_REPO, OP);
		await bindRow(t, "vantageos-agency", OP);
		return t;
	};

	test.each(["opened", "synchronize"])(
		"%s: no task, no message, nothing scheduled",
		async (action) => {
			const t = await setup();
			await expectWebhookProcessed(
				await post(t, "pull_request", pr(OWN_REPO, action)),
			);
			expect(await tasks(t)).toHaveLength(0);
			expect(await messages(t)).toHaveLength(0);
			const jobs = await t.run(async (ctx) =>
				ctx.db.system.query("_scheduled_functions").collect(),
			);
			expect(jobs).toHaveLength(0);
		},
	);

	test.each([true, false])(
		"closed (merged=%s) closes the station's review task and keeps the verdict it wrote",
		async (merged) => {
			const t = await setup();
			await t.run(async (ctx) =>
				ctx.db.insert("tasks", {
					title: `[Review] ${OWN_REPO} PR #12: feat: x`,
					assignedTo: "eta",
					priority: "high",
					status: "review",
					createdBy: "sigma",
					project: "proj",
					completionNote: "VERDICT: REJECTED at deadbeef, see PR comment",
					reviewPrRepoFullName: OWN_REPO,
					reviewPrNumber: 12,
					createdAt: 1,
					updatedAt: 1,
				}),
			);
			await expectWebhookProcessed(
				await post(t, "pull_request", pr(OWN_REPO, "closed", merged)),
			);
			const [row] = await tasks(t);
			expect(row.status).toBe("done");
			expect(row.completionNote).toContain("VERDICT: REJECTED at deadbeef");
			expect(row.completionNote).toContain(
				merged ? "[PR-MERGED]" : "[PR-CLOSED-NO-MERGE]",
			);
		},
	);
});

describe("pull requests, per-organisation setting", () => {
	const ACME_REPO = "elpiarthera/acme-site";
	const GLOBEX_REPO = "elpiarthera/globex-site";

	const setup = async () => {
		const t = makeT();
		await seed(t);
		await bindRow(t, "elpiarthera", OP);
		await seedOrgAgents(t, [
			[ACME, "rev"],
			[GLOBEX, "rev"],
		]);
		for (const [repo, org] of [
			[ACME_REPO, ACME],
			[GLOBEX_REPO, GLOBEX],
		]) {
			const id = await mapRepo(t, repo, org);
			await t.run(async (ctx) => ctx.db.patch(id, { reviewer: "rev" }));
		}
		return t;
	};
	const switchOn = (t: T, slug: string) =>
		t.mutation(internal.clientOrgMapping.setGithubReviewTasks, {
			clerkOrgSlug: slug,
			enabled: true,
		});

	test("on for A: one task in A, and nothing for B", async () => {
		const t = await setup();
		await switchOn(t, ACME);
		await expectWebhookProcessed(
			await post(t, "pull_request", pr(ACME_REPO, "opened")),
		);
		await expectWebhookProcessed(
			await post(t, "pull_request", pr(ACME_REPO, "synchronize")),
		);
		await expectWebhookProcessed(
			await post(t, "pull_request", pr(GLOBEX_REPO, "opened")),
		);
		const rows = await tasks(t);
		expect(rows.map((r) => r.clerkOrgId)).toEqual([testClerkOrgId(ACME)]);
	});

	test("closed: only the mapping's organisation's review task is closed", async () => {
		const t = await setup();
		for (const org of [ACME, GLOBEX]) {
			await t.run(async (ctx) =>
				ctx.db.insert("tasks", {
					title: `[Review] ${ACME_REPO} PR #12: feat: x`,
					assignedTo: "rev",
					priority: "high",
					status: "todo",
					createdBy: "sigma",
					project: "proj",
					orgId: org,
					clerkOrgId: testClerkOrgId(org),
					reviewPrRepoFullName: ACME_REPO,
					reviewPrNumber: 12,
					createdAt: 1,
					updatedAt: 1,
				}),
			);
		}
		await expectWebhookProcessed(
			await post(t, "pull_request", pr(ACME_REPO, "closed", true)),
		);
		const rows = await tasks(t);
		expect(rows.map((r) => [r.orgId, r.status])).toEqual([
			[ACME, "done"],
			[GLOBEX, "todo"],
		]);
	});

	test("closed on a client's repository: a review task that names no organisation is left alone", async () => {
		const t = await setup();
		await t.run(async (ctx) =>
			ctx.db.insert("tasks", {
				title: `[Review] ${ACME_REPO} PR #12: feat: x`,
				assignedTo: "eta",
				priority: "high",
				status: "todo",
				createdBy: "sigma",
				project: "proj",
				reviewPrRepoFullName: ACME_REPO,
				reviewPrNumber: 12,
				createdAt: 1,
				updatedAt: 1,
			}),
		);
		await expectWebhookProcessed(
			await post(t, "pull_request", pr(ACME_REPO, "closed", true)),
		);
		const [row] = await tasks(t);
		expect(row.status).toBe("todo");
		expect(row.completionNote).toBeUndefined();
	});
});

describe("a deactivated organisation", () => {
	test("its repository is no longer routed", async () => {
		const t = makeT();
		await seed(t);
		await mapRepo(t, CLIENT_REPO, ACME);
		await bindRow(t, "elpiarthera", OP);
		await t.run(async (ctx) => {
			const row = await ctx.db
				.query("client_org_mapping")
				.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", ACME))
				.unique();
			if (row) await ctx.db.patch(row._id, { isActive: false });
		});
		await expectWebhookShortCircuit(
			await post(t, "issues", opened(CLIENT_REPO)),
			"unproven repo mapping",
		);
		expect(await tasks(t)).toHaveLength(0);
	});
});

describe("add is unchanged for clients", () => {
	test("a client cannot add a mapping under our owner", async () => {
		const t = makeT();
		await seed(t);
		await bindRow(t, "vantageos-agency", OP);
		await expect(
			member(t, ACME).mutation(api.githubRepoMapping.add, {
				repo: "vantageos-agency/new",
				orchestrator: "sigma",
				project: "p",
			}),
		).rejects.toThrow("github-owner-not-bound");
	});

	test("an org that took over the operator's slug cannot add under our owner", async () => {
		const t = makeT();
		await seed(t);
		await bindRow(t, "vantageos-agency", OP);
		await t.run(async (ctx) => {
			const row = await ctx.db
				.query("client_org_mapping")
				.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", OP))
				.unique();
			if (row) {
				await ctx.db.patch(row._id, {
					clerkOrgId: "org_Taker",
					orgKind: "client",
				});
			}
		});
		await expect(
			t
				.withIdentity({
					subject: "taker",
					organizationSlug: OP,
					org_id: "org_Taker",
					orgRole: "org:member",
				} as Parameters<T["withIdentity"]>[0])
				.mutation(api.githubRepoMapping.add, {
					repo: "vantageos-agency/new",
					orchestrator: "sigma",
					project: "p",
				}),
		).rejects.toThrow("github-owner-not-bound");
	});
});
