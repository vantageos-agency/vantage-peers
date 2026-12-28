/// <reference types="vite/client" />
/**
 * A SUBSCRIBED READ DOES NOT THROW AT THE SCAN CAP, AND A SHORT ANSWER SAYS SO
 * (task k17bqmh6a4b6nw0rzab50tf98x8fyepa).
 *
 * The four reads a dashboard page holds with `useQuery`, for a member whose
 * organisation holds more rows off its roster than the read may examine:
 * marked result; below the cap, the served shape unchanged; an organisation
 * with no rows, an unmarked absence; never a row of another organisation.
 */
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api } from "../_generated/api";
import { PAGE_SCAN_CAP } from "../lib/scanCap";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

const ORG = "cap-org";
const OTHER = "cap-other-org";
const OPERATOR = "cap-operator-org";
const WINDOW = 1000;
const OVER = PAGE_SCAN_CAP + 1;
const MARK = { truncated: true, code: "SCAN_CAP_EXCEEDED" };
const SLOW = 120_000;

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;

async function seedOrgs(t: T) {
	await t.run(async (ctx) => {
		for (const org of [ORG, OTHER, OPERATOR]) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: org,
				clerkOrgId: testClerkOrgId(org),
				allowedOrchestrators: ["sigma"],
				scopes: ["view-own-tasks", "view-stats-aggregated"],
				displayName: org,
				orgKind: org === OPERATOR ? "operator" : "client",
				isActive: true,
				createdAt: 1,
			});
		}
	});
}

const member = (t: T) =>
	t.withIdentity({
		subject: "cap-member",
		org_slug: ORG,
		org_id: testClerkOrgId(ORG),
		org_role: "org:member",
	} as Parameters<T["withIdentity"]>[0]);

type Table = "tasks" | "missions" | "messages" | "recurringTasks";

let clock = 1;

/** `name` is the assignee / pilot / channel orchestrator: "ghost" is off the roster. */
async function seed(
	t: T,
	table: Table,
	org: string,
	name: "sigma" | "ghost",
	count: number,
	status: "todo" | "in_progress" | "done" = "todo",
) {
	const tenant = { orgId: org, clerkOrgId: testClerkOrgId(org) };
	for (let from = 0; from < count; from += 500) {
		await t.run(async (ctx) => {
			for (let i = from; i < Math.min(from + 500, count); i++) {
				const at = clock++;
				const stamps = { createdBy: name, createdAt: at, updatedAt: at };
				if (table === "tasks") {
					await ctx.db.insert("tasks", {
						title: `${org}-${name}-task-${at}`,
						project: `${org}-project`,
						assignedTo: name,
						priority: "medium",
						status,
						...stamps,
						...tenant,
					});
				} else if (table === "missions") {
					await ctx.db.insert("missions", {
						name: `${org}-${name}-mission-${at}`,
						project: `${org}-project`,
						status: "execute",
						priority: "medium",
						pilot: name,
						agents: [],
						...stamps,
						...tenant,
					});
				} else if (table === "messages") {
					await ctx.db.insert("messages", {
						from: name,
						tenantId: org,
						tenantOrgId: testClerkOrgId(org),
						channel: name === "sigma" ? "broadcast" : "ghost",
						content: `${org}-${name}-message-${at}`,
						createdAt: at,
					});
				} else {
					await ctx.db.insert("recurringTasks", {
						title: `${org}-${name}-schedule-${at}`,
						assignedTo: name,
						priority: "medium",
						cronExpression: "0 9 * * *",
						nextRunAt: at,
						active: true,
						...stamps,
						...tenant,
					});
				}
			}
		});
	}
}

const LISTS = [
	{
		door: "messages:listByChannel",
		table: "messages" as const,
		read: (t: T) => member(t).query(api.messages.listByChannel, {}),
	},
	{
		door: "recurringTasks:list",
		table: "recurringTasks" as const,
		read: (t: T) => member(t).query(api.recurringTasks.list, {}),
	},
];

for (const { door, table, read } of LISTS) {
	describe(door, () => {
		test(
			"cap reached with rows found -> those rows, marked",
			async () => {
				const t = createT();
				await seedOrgs(t);
				await seed(t, table, ORG, "ghost", OVER);
				await seed(t, table, ORG, "sigma", 2);
				await seed(t, table, OTHER, "sigma", 2);
				const out = (await read(t)) as { items: unknown[] };
				expect(out).toMatchObject(MARK);
				expect(out).not.toHaveProperty("refused");
				expect(out.items).toHaveLength(2);
				expect(JSON.stringify(out)).not.toContain(OTHER);
			},
			SLOW,
		);

		test(
			"cap reached with nothing found -> refused and marked, never a bare []",
			async () => {
				const t = createT();
				await seedOrgs(t);
				await seed(t, table, ORG, "sigma", 2);
				await seed(t, table, ORG, "ghost", OVER);
				await seed(t, table, OTHER, "sigma", 2);
				expect(await read(t)).toEqual({ refused: true, items: [], ...MARK });
			},
			SLOW,
		);

		test("below the cap -> the bare array of the organisation's own rows", async () => {
			const t = createT();
			await seedOrgs(t);
			await seed(t, table, ORG, "ghost", 3);
			await seed(t, table, ORG, "sigma", 2);
			await seed(t, table, OTHER, "sigma", 2);
			const out = await read(t);
			expect(Array.isArray(out)).toBe(true);
			expect(out).toHaveLength(2);
			expect(JSON.stringify(out)).not.toContain(OTHER);
		});

		test("no rows -> a bare [], unmarked", async () => {
			const t = createT();
			await seedOrgs(t);
			await seed(t, table, OTHER, "sigma", 2);
			expect(await read(t)).toEqual([]);
		});
	});
}

describe("dashboard:getProjectSummary", () => {
	const read = (t: T) => member(t).query(api.dashboard.getProjectSummary, {});
	const operator = (t: T) =>
		t
			.withIdentity({
				subject: "cap-operator",
				org_slug: OPERATOR,
				org_id: testClerkOrgId(OPERATOR),
				org_role: "org:admin",
			} as Parameters<T["withIdentity"]>[0])
			.query(api.dashboard.getProjectSummary, {});

	const counts = (todo: number, done = 0) => ({
		todo,
		in_progress: 0,
		review: 0,
		blocked: 0,
		done,
	});
	const project = (todo: number, done = 0, missionCount = 0) => ({
		name: `${ORG}-project`,
		missionCount,
		tasksByStatus: counts(todo, done),
		activeOrchestrators: todo > 0 ? ["sigma"] : [],
	});
	/** A cut read: the counts of the rows read, marked, never `refused`. */
	const cut = (items: unknown[]) => ({ items, ...MARK });

	type Seeded = [Table, "sigma" | "ghost", number, ("todo" | "done")?];
	const cases: Array<[string, Seeded[], unknown]> = [
		[
			"tasks, all on roster, exactly the window -> unmarked",
			[["tasks", "sigma", WINDOW]],
			[project(WINDOW)],
		],
		[
			"tasks, all on roster, one past the window -> marked",
			[["tasks", "sigma", WINDOW + 1]],
			cut([project(WINDOW)]),
		],
		[
			"tasks, mixed, exactly the window -> unmarked",
			[
				["tasks", "ghost", 600],
				["tasks", "sigma", 400],
			],
			[project(400)],
		],
		[
			"tasks, mixed, one past the window -> marked",
			[
				["tasks", "ghost", 600],
				["tasks", "sigma", 401],
			],
			cut([project(400)]),
		],
		[
			"tasks, the window holds no row the caller sees -> no item, marked",
			[
				["tasks", "ghost", WINDOW],
				["tasks", "sigma", 5],
			],
			cut([]),
		],
		[
			"tasks, merged across statuses in creation order",
			[
				["tasks", "sigma", 600, "done"],
				["tasks", "sigma", 600, "todo"],
			],
			cut([project(400, 600)]),
		],
		[
			"missions, exactly the window -> unmarked",
			[["missions", "sigma", WINDOW]],
			[project(0, 0, WINDOW)],
		],
		[
			"missions, one past the window -> marked",
			[["missions", "sigma", WINDOW + 1]],
			cut([project(0, 0, WINDOW)]),
		],
		[
			"missions, mixed, one past the window -> marked",
			[
				["missions", "ghost", WINDOW],
				["missions", "sigma", 1],
			],
			cut([]),
		],
	];

	for (const [title, seeded, expected] of cases) {
		test(
			title,
			async () => {
				const t = createT();
				await seedOrgs(t);
				for (const [table, name, count, status] of seeded) {
					await seed(t, table, ORG, name, count, status);
				}
				expect(await read(t)).toEqual(expected);
			},
			SLOW,
		);
	}

	for (const table of ["tasks", "missions"] as const) {
		test(
			`fleet reader, ${table}: exactly the window unmarked, one more marked`,
			async () => {
				const t = createT();
				await seedOrgs(t);
				await seed(t, table, ORG, "sigma", WINDOW);
				expect(Array.isArray(await operator(t))).toBe(true);
				await seed(t, table, ORG, "sigma", 1);
				const out = await operator(t);
				expect(out).toMatchObject(MARK);
				expect(out).not.toHaveProperty("refused");
				expect(out).toHaveProperty("items.length", 1);
			},
			SLOW,
		);
	}

	test("below the cap -> the bare array, own rows only", async () => {
		const t = createT();
		await seedOrgs(t);
		await seed(t, "tasks", ORG, "ghost", 3);
		await seed(t, "tasks", ORG, "sigma", 2);
		await seed(t, "missions", ORG, "sigma", 1);
		await seed(t, "tasks", OTHER, "sigma", 2);
		await seed(t, "missions", OTHER, "sigma", 2);
		expect(await read(t)).toEqual([
			{
				name: `${ORG}-project`,
				missionCount: 1,
				tasksByStatus: {
					todo: 2,
					in_progress: 0,
					review: 0,
					blocked: 0,
					done: 0,
				},
				activeOrchestrators: ["sigma"],
			},
		]);
	});

	test("no rows -> a bare [], unmarked", async () => {
		const t = createT();
		await seedOrgs(t);
		await seed(t, "tasks", OTHER, "sigma", 2);
		expect(await read(t)).toEqual([]);
	});
});

describe("dashboard:getDashboardSummary", () => {
	const read = (t: T) => member(t).query(api.dashboard.getDashboardSummary, {});
	const KEYS = [
		"activeOrchestrators",
		"openMandates",
		"recentActivity",
		"tasksInProgress",
		"unreadMessages",
	];

	test(
		"in-progress cap reached -> marked, and no in-progress figure at all",
		async () => {
			const t = createT();
			await seedOrgs(t);
			await seed(t, "tasks", ORG, "sigma", 2, "in_progress");
			await seed(t, "tasks", ORG, "ghost", OVER, "in_progress");
			await seed(t, "tasks", OTHER, "sigma", 2, "in_progress");
			const out = await read(t);
			expect(out).toMatchObject(MARK);
			expect(out).not.toHaveProperty("tasksInProgress");
			expect(JSON.stringify(out)).not.toContain(OTHER);
		},
		SLOW,
	);

	test(
		"only the recent-activity cap reached -> marked, the in-progress figure stands",
		async () => {
			const t = createT();
			await seedOrgs(t);
			await seed(t, "tasks", ORG, "sigma", 2, "done");
			await seed(t, "tasks", ORG, "ghost", OVER, "done");
			const out = await read(t);
			expect(out).toMatchObject({ ...MARK, tasksInProgress: 0 });
		},
		SLOW,
	);

	test("below the cap -> exactly the five fields, own rows only", async () => {
		const t = createT();
		await seedOrgs(t);
		await seed(t, "tasks", ORG, "ghost", 3, "in_progress");
		await seed(t, "tasks", ORG, "sigma", 2, "in_progress");
		await seed(t, "tasks", OTHER, "sigma", 2, "in_progress");
		const out = await read(t);
		expect(Object.keys(out).sort()).toEqual(KEYS);
		expect(out.tasksInProgress).toBe(2);
		expect(JSON.stringify(out)).not.toContain(OTHER);
	});

	test("no rows -> zero in progress, unmarked", async () => {
		const t = createT();
		await seedOrgs(t);
		await seed(t, "tasks", OTHER, "sigma", 2, "in_progress");
		const out = await read(t);
		expect(Object.keys(out).sort()).toEqual(KEYS);
		expect(out.tasksInProgress).toBe(0);
		expect(out.recentActivity).toEqual([]);
	});
});
