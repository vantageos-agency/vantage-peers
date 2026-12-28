/// <reference types="vite/client" />
/**
 * A READ IS NARROWED BEFORE ITS BOUND (task k17bqmh6a4b6nw0rzab50tf98x8fyepa).
 *
 * Each door took or paginated a window and only then dropped rows (another
 * organisation's, off-roster, not the caller's filter, newer than
 * `createdBefore`): the page came back short or empty while rows the caller may
 * see were never reached. Per door, more rows that must be dropped than the
 * window holds are seeded, and the caller's own rows are expected in a full page.
 *
 * Doors with an organisation boundary are read by an ordinary member. The doors
 * only the fleet may read (errorLogs, fixPatterns, issues, mandates, profiles)
 * have no member pole and are read by the operator admin.
 *
 * Fictitious identifiers only.
 */
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { seedAgents } from "../../tests/lib/agentIdOf";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api } from "../_generated/api";
import type { TableNames } from "../_generated/dataModel";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync"),
	),
);

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];

const OPERATOR = "fleet-operator";
const MINE = "org-mine";
const OTHER = "org-other";
// Larger than every window the doors used to read before narrowing.
const BEYOND = 2005;

const identity = (slug: string, role: string) =>
	({
		subject: `${slug}-${role}`,
		org_slug: slug,
		org_id: testClerkOrgId(slug),
		org_role: role,
	}) as Identity;
const member = (t: T) => t.withIdentity(identity(MINE, "org:member"));
const operator = (t: T) => t.withIdentity(identity(OPERATOR, "org:admin"));

async function world() {
	const t = createT();
	const base = {
		scopes: ["view-own-tasks", "view-own-missions", "view-stats-aggregated"],
		isActive: true,
		createdAt: 1,
	};
	await t.run(async (ctx) => {
		for (const [slug, orgKind] of [
			[OPERATOR, "operator"],
			[MINE, "client"],
			[OTHER, "client"],
		] as const) {
			await ctx.db.insert("client_org_mapping", {
				...base,
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				displayName: slug,
				orgKind,
				allowedOrchestrators: slug === OPERATOR ? ["*"] : ["ada"],
			});
		}
	});
	await seedAgents(t, [[MINE, "ada"]]);
	const adaId = await t.run(async (ctx) => {
		const ada = await ctx.db.query("agents").first();
		const mapping = await ctx.db
			.query("client_org_mapping")
			.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", MINE))
			.unique();
		if (!ada || !mapping) throw new Error("seed");
		await ctx.db.patch(mapping._id, { allowedAgentIds: [ada._id] });
		return ada._id;
	});
	return { t, adaId };
}

async function seed(
	t: T,
	table: TableNames,
	count: number,
	row: (i: number) => Record<string, unknown>,
) {
	for (let from = 0; from < count; from += 500) {
		await t.run(async (ctx) => {
			for (let i = from; i < Math.min(from + 500, count); i++) {
				await ctx.db.insert(table, row(i) as never);
			}
		});
	}
}

const stamp = (slug: string) => ({ orgId: slug, clerkOrgId: testClerkOrgId(slug) });

/**
 * The cursor anchor between the two oldest rows (to be kept) and the rest: the
 * `_creationTime` of the third row ever written, which the read excludes.
 */
async function anchorAtThird(t: T, table: TableNames): Promise<number> {
	return await t.run(async (ctx) => {
		const [, , third] = await ctx.db.query(table).take(3);
		if (!third) throw new Error("seed");
		return third._creationTime;
	});
}

const task = (slug: string, over: Record<string, unknown>) => ({
	assignedTo: "ada",
	priority: "medium",
	status: "todo",
	createdBy: "ada",
	createdAt: 1,
	updatedAt: 1,
	...stamp(slug),
	...over,
});

const note = (slug: string, title: string, over: Record<string, unknown> = {}) => ({
	title,
	topic: "t",
	participants: [],
	content: `needle ${title}`,
	createdBy: "system",
	createdAt: 1,
	...stamp(slug),
	...over,
});

const recurring = (slug: string, title: string, assignedTo = "ada") => ({
	title,
	assignedTo,
	priority: "medium",
	cronExpression: "0 9 * * *",
	nextRunAt: 1,
	active: true,
	createdBy: "ada",
	createdAt: 1,
	updatedAt: 1,
	...stamp(slug),
});

const message = (slug: string, content: string, over: Record<string, unknown> = {}) => ({
	from: "ada",
	channel: "ada",
	content,
	createdAt: Date.now(),
	tenantOrgId: testClerkOrgId(slug),
	...over,
});

const memory = (slug: string, content: string, createdBy = "ada") => ({
	namespace: `team/${MINE}`,
	type: "project",
	content,
	createdBy,
	relations: [],
	isLatest: true,
	createdAt: 1,
	updatedAt: 1,
	clerkOrgId: testClerkOrgId(slug),
});

describe("briefingNotes", () => {
	test("list updatedSince: the member's recent notes, however many older ones it holds", async () => {
		const { t } = await world();
		await seed(t, "briefingNotes", 3, (i) =>
			note(MINE, `recent-${i}`, { createdAt: 10_000 }),
		);
		await seed(t, "briefingNotes", BEYOND, (i) => note(MINE, `old-${i}`));
		await seed(t, "briefingNotes", 2, (i) =>
			note(OTHER, `other-${i}`, { createdAt: 10_000 }),
		);
		const rows = (await member(t).query(api.briefingNotes.list, {
			updatedSince: 5_000,
			limit: 10,
		})) as Array<{ title: string }>;
		expect(rows.map((r) => r.title).sort()).toEqual(["recent-0", "recent-1", "recent-2"]);
	});

	test("search with callerIdentities: participated notes fill the page", async () => {
		const { t } = await world();
		await seed(t, "briefingNotes", 25, (i) => note(MINE, `before-${i}`));
		await t.run(async (ctx) => {
			for (let i = 0; i < 3; i++) {
				const noteId = await ctx.db.insert("briefingNotes", note(MINE, `mine-${i}`) as never);
				await ctx.db.insert("briefingNoteParticipants", {
					noteId,
					participant: "ada",
				} as never);
			}
		});
		await seed(t, "briefingNotes", 25, (i) => note(MINE, `after-${i}`));
		await seed(t, "briefingNotes", 25, (i) => note(OTHER, `other-${i}`));
		const rows = (await member(t).query(api.briefingNotes.searchBriefingNotesByKeyword, {
			query: "needle",
			callerIdentities: ["ada"],
			limit: 3,
		})) as Array<{ title: string }>;
		expect(rows.map((r) => r.title).sort()).toEqual(["mine-0", "mine-1", "mine-2"]);
	});
});

describe("businessUnits.list", () => {
	test("the newest units of the owner come first, whatever their status", async () => {
		const { t, adaId } = await world();
		const unit = (slug: string, name: string, status: string) => ({
			name,
			description: "d",
			purpose: "p",
			orchestratorId: "ada",
			status,
			businessModel: "m",
			targetCustomers: "c",
			services: [],
			pricing: "p",
			revenueProjections: { y1: 0, y2: 0, y3: 0 },
			coreTeam: { agents: [], skills: [], hooks: [], plugins: [] },
			coreProcesses: [],
			dependencies: [],
			kpis: [],
			managementFee: 10,
			createdAt: 1,
			updatedAt: 1,
			ownerId: adaId,
			...stamp(slug),
		});
		await seed(t, "businessUnits", 5, (i) => unit(MINE, `old-${i}`, "revenue"));
		await seed(t, "businessUnits", 2, (i) => unit(MINE, `new-${i}`, "building"));
		await seed(t, "businessUnits", 3, (i) => unit(OTHER, `other-${i}`, "building"));
		const first = await member(t).query(api.businessUnits.list, { limit: 2 });
		expect(first.items.map((r) => r.name)).toEqual(["new-1", "new-0"]);
		const second = await member(t).query(api.businessUnits.list, {
			limit: 2,
			cursor: first.nextCursor ?? undefined,
		});
		expect(second.items.map((r) => r.name)).toEqual(["old-4", "old-3"]);
	});
});

describe("dashboard", () => {
	test("summary counts and lists the roster's tasks past off-roster volume", async () => {
		const { t } = await world();
		await seed(t, "tasks", 3, (i) => task(MINE, { title: `old-mine-${i}`, updatedAt: 5 }));
		await seed(t, "tasks", 505, (i) =>
			task(MINE, { title: `off-${i}`, assignedTo: "bob", status: "in_progress" }),
		);
		await seed(t, "tasks", 3, (i) =>
			task(MINE, { title: `run-${i}`, status: "in_progress", updatedAt: 6 }),
		);
		await seed(t, "tasks", 105, (i) => task(MINE, { title: `new-off-${i}`, assignedTo: "bob" }));
		await seed(t, "tasks", 3, (i) => task(OTHER, { title: `other-${i}`, status: "in_progress" }));
		const summary = await member(t).query(api.dashboard.getDashboardSummary, {});
		expect(summary.tasksInProgress).toBe(3);
		expect(summary.recentActivity.map((e) => e.excerpt).sort()).toEqual(
			["old-mine-0", "old-mine-1", "old-mine-2", "run-0", "run-1", "run-2"],
		);
	});

	// 1000 tasks of the organisation are read, in creation order: a roster row
	// past that window is not reached, and the answer says it is not complete.
	test("project summary past its read window says so and serves no count", async () => {
		const { t } = await world();
		await seed(t, "tasks", 1005, (i) => task(MINE, { title: `off-${i}`, assignedTo: "bob" }));
		await seed(t, "tasks", 1, () => task(MINE, { title: "mine", project: "alpha" }));
		await seed(t, "tasks", 1, () => task(OTHER, { title: "other", project: "beta" }));
		expect(await member(t).query(api.dashboard.getProjectSummary, {})).toEqual({
			refused: true,
			items: [],
			truncated: true,
			code: "SCAN_CAP_EXCEEDED",
		});
	});
});

describe("createdBefore is a bound of the read (fleet-only doors)", () => {
	test("errorMonitor.listErrors", async () => {
		const { t } = await world();
		const log = (hash: string) => ({
			hash,
			deployment: "d",
			functionName: "f",
			errorMessage: "e",
			firstSeen: 1,
			lastSeen: 1,
			count: 1,
		});
		await seed(t, "errorLogs", 2, (i) => log(`old-${i}`));
		await seed(t, "errorLogs", BEYOND, (i) => log(`new-${i}`));
		const createdBefore = await anchorAtThird(t, "errorLogs");
		for (const args of [{}, { deployment: "d" }]) {
			const rows = await operator(t).query(api.errorMonitor.listErrors, {
				...args,
				createdBefore,
				limit: 5,
			});
			expect(rows.map((r) => r.hash)).toEqual(["old-1", "old-0"]);
		}
	});

	test("fixPatterns.listByProject and listAll", async () => {
		const { t } = await world();
		const pattern = (symptom: string) => ({
			symptom,
			rootCause: "r",
			tags: [],
			stack: [],
			sourceProject: "p",
			createdBy: "ada",
			severity: "minor",
			createdAt: 1,
			updatedAt: 1,
		});
		await seed(t, "fixPatterns", 2, (i) => pattern(`old-${i}`));
		await seed(t, "fixPatterns", BEYOND, (i) => pattern(`new-${i}`));
		const createdBefore = await anchorAtThird(t, "fixPatterns");
		const byProject = await operator(t).query(api.fixPatterns.listByProject, {
			sourceProject: "p",
			createdBefore,
		});
		expect(byProject.map((r) => r.symptom)).toEqual(["old-1", "old-0"]);
		const all = await operator(t).query(api.fixPatterns.listAll, { createdBefore });
		expect(all.map((r) => r.symptom)).toEqual(["old-1", "old-0"]);
	});

	test("issues.listByProject, listByOrchestrator and listByStatus", async () => {
		const { t } = await world();
		const issue = (title: string, issueNumber: number) => ({
			repo: "o/r",
			issueNumber,
			title,
			body: "",
			htmlUrl: "u",
			labels: [],
			status: "open",
			priority: "low",
			assignedOrchestrator: "ada",
			project: "p",
			githubCreatedAt: 1,
			githubUpdatedAt: 1,
		});
		await seed(t, "issues", 2, (i) => issue(`old-${i}`, i));
		await seed(t, "issues", BEYOND, (i) => issue(`new-${i}`, i + 10));
		const createdBefore = await anchorAtThird(t, "issues");
		const titles = (rows: unknown[]) => (rows as Array<{ title: string }>).map((r) => r.title);
		const q = operator(t);
		for (const rows of [
			await q.query(api.issues.listByProject, { project: "p", createdBefore }),
			await q.query(api.issues.listByProject, { project: "p", status: "open", createdBefore }),
			await q.query(api.issues.listByOrchestrator, { assignedOrchestrator: "ada", createdBefore }),
			await q.query(api.issues.listByOrchestrator, {
				assignedOrchestrator: "ada",
				status: "open",
				createdBefore,
			}),
			await q.query(api.issues.listByStatus, { status: "open", createdBefore }),
		]) {
			expect(titles(rows)).toEqual(["old-1", "old-0"]);
		}
	});

	test("mandates.list", async () => {
		const { t } = await world();
		const mandate = (service: string) => ({
			requestedBy: "ada",
			fulfilledBy: "bob",
			service,
			budget: 1,
			status: "requested",
			createdAt: Date.now(),
			updatedAt: 1,
		});
		await seed(t, "mandates", 2, (i) => mandate(`old-${i}`));
		await seed(t, "mandates", BEYOND, (i) => mandate(`new-${i}`));
		const createdBefore = await anchorAtThird(t, "mandates");
		for (const args of [
			{},
			{ status: "requested" as const },
			{ requestedBy: "ada" },
			{ requestedBy: "ada", status: "requested" as const },
			{ fulfilledBy: "bob" },
		]) {
			const rows = (await operator(t).query(api.mandates.list, {
				...args,
				createdBefore,
			})) as Array<{ service: string }>;
			expect(rows.map((r) => r.service).sort()).toEqual(["old-0", "old-1"]);
		}
	});

	test("profiles.listProfiles", async () => {
		const { t } = await world();
		const profile = (name: string) => ({
			orchestratorId: "ada",
			name,
			static: { role: "r", workspace: "w", capabilities: [] },
			dynamic: { lastSeen: 1, sessionCount: 1 },
		});
		await seed(t, "profiles", 2, (i) => profile(`old-${i}`));
		await seed(t, "profiles", BEYOND, (i) => profile(`new-${i}`));
		const createdBefore = await anchorAtThird(t, "profiles");
		for (const args of [{}, { orchestratorId: "ada" }]) {
			const rows = (await operator(t).query(api.profiles.listProfiles, {
				...args,
				createdBefore,
			})) as Array<{ name: string }>;
			expect(rows.map((r) => r.name)).toEqual(["old-1", "old-0"]);
		}
	});
});

describe("memories.listMemories", () => {
	test("createdBy and the org stamp narrow before the take and before the page", async () => {
		const { t } = await world();
		await seed(t, "memories", 3, (i) => memory(MINE, `mine-${i}`));
		await seed(t, "memories", 10, (i) => memory(MINE, `by-bob-${i}`, "bob"));
		await seed(t, "memories", 10, (i) => memory(OTHER, `other-${i}`));
		const base = { namespace: `team/${MINE}`, createdBy: "ada" };
		for (const args of [
			{ ...base, limit: 3 },
			{ ...base, type: "project" as const, limit: 3 },
			{ ...base, paginationOpts: { numItems: 3, cursor: null } },
		]) {
			const page = await member(t).query(api.memories.listMemories, args);
			expect(page.value.map((r) => r.content)).toEqual(["mine-2", "mine-1", "mine-0"]);
		}
		const empty = await member(t).query(api.memories.listMemories, {
			namespace: `team/${MINE}`,
			createdBy: "eta",
		});
		expect(empty.value).toEqual([]);
	});
});

describe("messages", () => {
	test("listMessages createdBefore: the member's older messages", async () => {
		const { t } = await world();
		await seed(t, "messages", 2, (i) => message(MINE, `old-${i}`));
		await seed(t, "messages", BEYOND, (i) => message(MINE, `new-${i}`));
		const createdBefore = await anchorAtThird(t, "messages");
		await seed(t, "messages", 2, (i) => message(OTHER, `other-${i}`));
		for (const args of [{}, { from: "ada" }]) {
			const rows = await member(t).query(api.messages.listMessages, {
				...args,
				createdBefore,
				limit: 5,
			});
			expect(rows.map((r) => r.content)).toEqual(["old-1", "old-0"]);
		}
	});

	test("listByChannel: the roster's channels fill the page", async () => {
		const { t } = await world();
		await seed(t, "messages", 3, (i) => message(MINE, `mine-${i}`));
		await seed(t, "messages", 10, (i) => message(MINE, `off-${i}`, { channel: "bob" }));
		await seed(t, "messages", 3, (i) => message(OTHER, `other-${i}`));
		const rows = (await member(t).query(api.messages.listByChannel, { limit: 3 })) as Array<{
			content: string;
		}>;
		expect(rows.map((r) => r.content)).toEqual(["mine-2", "mine-1", "mine-0"]);
	});

	test("listByChannelPaginated: `from` narrows before the page", async () => {
		const { t } = await world();
		await seed(t, "messages", 3, (i) => message(MINE, `mine-${i}`));
		await seed(t, "messages", 10, (i) => message(MINE, `bob-${i}`, { from: "bob" }));
		for (const channel of [undefined, "ada"]) {
			const page = await member(t).query(api.messages.listByChannelPaginated, {
				from: "ada",
				channel,
				paginationOpts: { numItems: 3, cursor: null },
			});
			expect(page.page.map((r) => r.content)).toEqual(["mine-2", "mine-1", "mine-0"]);
		}
	});

	test("searchMessagesByKeyword: the member's matches only", async () => {
		const { t } = await world();
		await seed(t, "messages", 30, (i) => message(OTHER, `needle other-${i}`));
		await seed(t, "messages", 3, (i) => message(MINE, `needle mine-${i}`));
		const rows = (await member(t).query(api.messages.searchMessagesByKeyword, {
			query: "needle",
			limit: 3,
		})) as Array<{ content: string }>;
		expect(rows.map((r) => r.content.split(" ")[1]).sort()).toEqual([
			"mine-0",
			"mine-1",
			"mine-2",
		]);
	});
});

describe("recurringTasks.list", () => {
	test("the roster's schedules fill the page on every filter shape", async () => {
		const { t } = await world();
		await seed(t, "recurringTasks", 3, (i) => recurring(MINE, `mine-${i}`));
		await seed(t, "recurringTasks", 10, (i) => recurring(MINE, `off-${i}`, "bob"));
		await seed(t, "recurringTasks", 3, (i) => recurring(OTHER, `other-${i}`));
		for (const args of [{ limit: 3 }, { limit: 3, active: true }]) {
			const rows = (await member(t).query(api.recurringTasks.list, args)) as Array<{
				title: string;
			}>;
			expect(rows.map((r) => r.title)).toEqual(["mine-2", "mine-1", "mine-0"]);
		}
	});

	test("createdBefore is a bound of the read", async () => {
		const { t } = await world();
		await seed(t, "recurringTasks", 2, (i) => recurring(MINE, `old-${i}`));
		await seed(t, "recurringTasks", BEYOND, (i) => recurring(MINE, `new-${i}`));
		const createdBefore = await anchorAtThird(t, "recurringTasks");
		for (const args of [{}, { active: true }]) {
			const rows = (await member(t).query(api.recurringTasks.list, {
				...args,
				createdBefore,
				limit: 5,
			})) as Array<{ title: string }>;
			expect(rows.map((r) => r.title)).toEqual(["old-1", "old-0"]);
		}
	});

	test("an empty result stays an empty success", async () => {
		const { t } = await world();
		await seed(t, "recurringTasks", 3, (i) => recurring(OTHER, `other-${i}`));
		expect(await member(t).query(api.recurringTasks.list, {})).toEqual([]);
	});

	test("a page that cannot be filled within the scan cap is marked, never a bare []", async () => {
		const { t } = await world();
		await seed(t, "recurringTasks", 4005, (i) => recurring(MINE, `off-${i}`, "bob"));
		expect(await member(t).query(api.recurringTasks.list, { limit: 3 })).toEqual({
			refused: true,
			items: [],
			truncated: true,
			code: "SCAN_CAP_EXCEEDED",
		});
	});
});
