/// <reference types="vite/client" />
//
// dependentsEdgeIndex.test.ts — task k171kw957rhj6yda2b72bvwrp58mh4na.
//
// DEFECT: convex/lib/dependents.ts found the dependents of a closing task by reading
// every live row of its organisation, and refused (DEPENDENTS_SCAN_TOO_LARGE) once one
// status held more than 3000. An organisation with 3001 todo tasks could neither cancel
// nor fail ANY task. A task stamped with clerkOrgId but no orgId was never seen by the
// scan keyed on the parent's orgId.
//
// FIX UNDER TEST: the dependents are read from `task_dependency_edges` (by_parent), one
// edge per (parent, child) of a dependsOn array, kept equal to dependsOn by every writer.
//
// POLES
//   (D1) cancel / fail work in an organisation with 3001 todo tasks
//   (D2) dependents are still surfaced and settled: REQUIRE_DECISION, unlink, cancel
//   (D4) a dependent without orgId (clerkOrgId only) is surfaced
//   (W)  every writer of dependsOn keeps the edges equal to it
//   (M)  the migration: dry-run counts, idempotence, reversibility, fallback until it ran

import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import {
	insertTaskRow,
	seedFleetAgents,
} from "../../tests/lib/seedFleetAgents";
import { api, internal } from "../_generated/api";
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

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});
type T = ReturnType<typeof makeT>;
const svc = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" });

const BIG = 3001;
const SLOW = 120_000;

type Status =
	| "todo"
	| "in_progress"
	| "blocked"
	| "review"
	| "done"
	| "cancelled"
	| "failed";

async function seedTask(
	t: T,
	opts: {
		title: string;
		status: Status;
		assignedTo?: string;
		orgId?: string;
		clerkOrgId?: string;
		dependsOn?: string[];
	},
): Promise<Id<"tasks">> {
	const now = Date.now();
	return await t.run((ctx) =>
		insertTaskRow(ctx, {
			title: opts.title,
			assignedTo: opts.assignedTo ?? "sigma",
			createdBy: "pi",
			priority: "medium",
			status: opts.status,
			project: "vantage-peers",
			createdAt: now,
			updatedAt: now,
			...(opts.dependsOn !== undefined ? { dependsOn: opts.dependsOn } : {}),
			...(opts.orgId !== undefined ? { orgId: opts.orgId } : {}),
			...(opts.clerkOrgId !== undefined ? { clerkOrgId: opts.clerkOrgId } : {}),
		}),
	);
}

/** `n` todo tasks of the operator organisation, no dependsOn: the weight that used to block the scan. */
async function seedFillers(t: T, n: number): Promise<void> {
	await t.run(async (ctx) => {
		const now = Date.now();
		for (let i = 0; i < n; i++) {
			await insertTaskRow(ctx, {
				title: `filler ${i}`,
				assignedTo: "sigma",
				createdBy: "pi",
				priority: "low",
				status: "todo",
				project: "vantage-peers",
				createdAt: now,
				updatedAt: now,
			});
		}
	});
}

/**
 * Declares the edge backfill complete. The pre-fix tree has no such module (the api object
 * answers for any path, the call itself raises "Could not find module"); the helper then does
 * nothing, so the RED run fails on the defect itself and not on a missing door.
 */
async function markEdgesBackfilled(t: T): Promise<void> {
	try {
		await t.mutation(
			(
				internal as unknown as {
					migrations: { dependencyEdges: { markComplete: never } };
				}
			).migrations.dependencyEdges.markComplete,
			{} as never,
		);
	} catch (e) {
		if (!String((e as Error).message).includes("Could not find module"))
			throw e;
	}
}

/** Inserts an edge directly (a legacy-shaped row the migration or a writer would have made); a tree without the table skips it. */
async function seedEdge(
	t: T,
	parentId: string,
	childId: string,
): Promise<void> {
	await t
		.run(async (ctx) => {
			await (
				ctx.db as unknown as {
					insert: (table: string, doc: unknown) => Promise<unknown>;
				}
			).insert("task_dependency_edges", { parentId, childId });
		})
		.catch(() => undefined);
}

async function edgePairs(t: T): Promise<string[]> {
	// stale edges are removed by dependencyEdges:reconcile, scheduled by the writing door
	await t.finishAllScheduledFunctions(vi.runAllTimers);
	return await t.run(async (ctx) => {
		const rows = await (
			ctx.db as unknown as {
				query: (table: string) => {
					collect: () => Promise<Array<{ parentId: string; childId: string }>>;
				};
			}
		)
			.query("task_dependency_edges")
			.collect();
		return rows.map((r) => `${r.parentId}>${r.childId}`).sort();
	});
}

/** The pairs dependsOn implies, across every task. */
async function dependsOnPairs(t: T): Promise<string[]> {
	return await t.run(async (ctx) => {
		const out = new Set<string>();
		for (const row of await ctx.db.query("tasks").collect()) {
			for (const parent of row.dependsOn ?? []) out.add(`${parent}>${row._id}`);
		}
		return [...out].sort();
	});
}

async function expectEdgesEqualDependsOn(t: T): Promise<void> {
	expect(await edgePairs(t)).toEqual(await dependsOnPairs(t));
}

const dependsOnOf = (t: T, id: string) =>
	t.run(
		async (ctx) =>
			((await ctx.db.get(id as never)) as { dependsOn?: string[] }).dependsOn,
	);
const statusOf = (t: T, id: string) =>
	t.run(
		async (ctx) =>
			((await ctx.db.get(id as never)) as { status: string }).status,
	);

const refusalText = (err: unknown): string => {
	expect(err).toBeInstanceOf(ConvexError);
	const e = err as ConvexError<string>;
	return `${String(e.message)} ${JSON.stringify(e.data)}`;
};

const cancel = (t: T, id: string, extra: Record<string, unknown> = {}) =>
	svc(t)
		.mutation(api.tasks.update, {
			taskId: id,
			callerOrchestrator: "pi",
			status: "cancelled",
			cancelReason: "superseded by a new plan",
			...extra,
		} as never)
		.then(() => null)
		.catch((e: unknown) => e);

const fail = (t: T, id: string, extra: Record<string, unknown> = {}) =>
	svc(t)
		.mutation(api.tasks.failTask, {
			taskId: id,
			callerOrchestrator: "sigma",
			failureNote: "the upstream API was withdrawn",
			...extra,
		} as never)
		.then(() => null)
		.catch((e: unknown) => e);

const create = (
	t: T,
	title: string,
	dependsOn?: Id<"tasks">[],
	createdBy = "sigma",
) =>
	svc(t).mutation(api.tasks.create, {
		project: "test-project",
		title,
		assignedTo: "sigma",
		priority: "medium",
		status: "todo",
		createdBy,
		...(dependsOn === undefined ? {} : { dependsOn }),
	} as never) as Promise<Id<"tasks">>;

describe("D1/D2: an organisation with 3001 todo tasks can still cancel and fail", () => {
	test(
		"(a) cancel: no decision -> DEPENDENTS_REQUIRE_DECISION; unlink -> done, the edge and the dependsOn entry gone",
		async () => {
			const t = makeT();
			await seedFleetAgents(t, ["sigma", "pi", "eta"]);
			await seedFillers(t, BIG);
			const parent = await seedTask(t, { title: "parent", status: "todo" });
			const child = await create(t, "child", [parent], "pi");
			await markEdgesBackfilled(t);

			const refused = refusalText(await cancel(t, parent));
			expect(refused).toContain("DEPENDENTS_REQUIRE_DECISION");
			expect(refused).toContain(child);
			expect(await statusOf(t, parent)).toBe("todo");

			expect(
				await cancel(t, parent, { dependentsAction: "unlink" }),
			).toBeNull();
			expect(await statusOf(t, parent)).toBe("cancelled");
			expect(await dependsOnOf(t, child)).toEqual([]);
			expect(await edgePairs(t)).toEqual([]);
		},
		SLOW,
	);

	test(
		"(b) cancel with dependentsAction 'cancel' retires the dependents, grandchildren included, in the big organisation",
		async () => {
			const t = makeT();
			await seedFleetAgents(t, ["sigma", "pi", "eta"]);
			await seedFillers(t, BIG);
			const parent = await seedTask(t, { title: "parent", status: "todo" });
			const child = await create(t, "child", [parent], "pi");
			const grand = await create(t, "grandchild", [child], "pi");
			await markEdgesBackfilled(t);

			expect(
				await cancel(t, parent, { dependentsAction: "cancel" }),
			).toBeNull();
			expect(await statusOf(t, child)).toBe("cancelled");
			expect(await statusOf(t, grand)).toBe("cancelled");
		},
		SLOW,
	);

	test(
		"(c) fail_task: REQUIRE_DECISION, then unlink, in the big organisation",
		async () => {
			const t = makeT();
			await seedFleetAgents(t, ["sigma", "pi", "eta"]);
			await seedFillers(t, BIG);
			const parent = await seedTask(t, {
				title: "parent",
				status: "in_progress",
				assignedTo: "sigma",
			});
			const child = await create(t, "child", [parent]);
			await markEdgesBackfilled(t);

			const refused = refusalText(await fail(t, parent));
			expect(refused).toContain("DEPENDENTS_REQUIRE_DECISION");
			expect(refused).toContain(child);
			expect(await statusOf(t, parent)).toBe("in_progress");

			expect(await fail(t, parent, { dependentsAction: "unlink" })).toBeNull();
			expect(await statusOf(t, parent)).toBe("failed");
			expect(await dependsOnOf(t, child)).toEqual([]);
			expect(await edgePairs(t)).toEqual([]);
		},
		SLOW,
	);

	test("(d) a closed dependent is not a live dependent; another organisation's dependent is neither named nor touched", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const parent = await seedTask(t, { title: "parent", status: "todo" });
		const closed = await seedTask(t, {
			title: "closed",
			status: "done",
			dependsOn: [parent],
		});
		const foreign = await seedTask(t, {
			title: "foreign",
			status: "todo",
			orgId: "other-org",
			clerkOrgId: testClerkOrgId("other-org"),
			dependsOn: [parent],
		});
		await seedEdge(t, parent, closed);
		await seedEdge(t, parent, foreign);
		await markEdgesBackfilled(t);

		expect(await cancel(t, parent)).toBeNull();
		expect(await statusOf(t, parent)).toBe("cancelled");
		expect(await statusOf(t, foreign)).toBe("todo");
		expect(await dependsOnOf(t, foreign)).toEqual([parent]);
		expect(await dependsOnOf(t, closed)).toEqual([parent]);
	});

	test("(e) a decision-less fail names the dependent the lookup found through its edge", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const parent = await seedTask(t, {
			title: "parent",
			status: "in_progress",
			assignedTo: "sigma",
		});
		const child = await create(t, "child", [parent]);
		await markEdgesBackfilled(t);
		expect(refusalText(await fail(t, parent))).toContain(child);
	});
});

describe("D4: a dependent without orgId is surfaced", () => {
	test("(f) a dependent stamped with clerkOrgId only is named by its parent's cancel", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		// The parent carries slug AND id of the operator organisation (where the seeded agents live);
		// the child carries the id only, the shape measured on prod (k17ec84vz0vs6zmegw3vszqmj98mhf1p).
		const clerkOrgId = testClerkOrgId("fleet-operator");
		const parent = await seedTask(t, {
			title: "parent",
			status: "todo",
			orgId: "fleet-operator",
			clerkOrgId,
		});
		const child = await seedTask(t, {
			title: "no orgId",
			status: "todo",
			clerkOrgId,
			dependsOn: [parent],
		});
		await seedEdge(t, parent, child);
		await markEdgesBackfilled(t);

		const refused = refusalText(await cancel(t, parent));
		expect(refused).toContain("DEPENDENTS_REQUIRE_DECISION");
		expect(refused).toContain(child);
		expect(await statusOf(t, parent)).toBe("todo");
	});
});

describe("W: every writer of dependsOn keeps the edges equal to it", () => {
	test("(g) create with dependsOn, update replace, update addDependsOn", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const a = await create(t, "a");
		const b = await create(t, "b");
		const c = await create(t, "c");
		const child = await create(t, "child", [a]);
		expect(await edgePairs(t)).toEqual([`${a}>${child}`]);

		await svc(t).mutation(api.tasks.update, {
			taskId: child,
			callerOrchestrator: "sigma",
			dependsOn: [b],
		} as never);
		expect(await edgePairs(t)).toEqual([`${b}>${child}`]);

		await svc(t).mutation(api.tasks.update, {
			taskId: child,
			callerOrchestrator: "sigma",
			addDependsOn: [c, b],
		} as never);
		expect(await edgePairs(t)).toEqual(
			[`${b}>${child}`, `${c}>${child}`].sort(),
		);
		await expectEdgesEqualDependsOn(t);

		await svc(t).mutation(api.tasks.update, {
			taskId: child,
			callerOrchestrator: "sigma",
			dependsOn: [],
		} as never);
		expect(await edgePairs(t)).toEqual([]);
	});

	test("(h) a repeated id in dependsOn makes one edge", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const a = await create(t, "a");
		const child = await create(t, "child", [a, a]);
		expect(await edgePairs(t)).toEqual([`${a}>${child}`]);
	});

	test("(i) the unlink of settleDependents removes the edge together with the dependsOn entry", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const keep = await create(t, "keep");
		const parent = await create(t, "parent");
		const child = await create(t, "child", [parent, keep]);
		expect(
			await cancel(t, parent, {
				dependentsAction: "unlink",
				callerOrchestrator: "sigma",
			}),
		).toBeNull();
		expect(await dependsOnOf(t, child)).toEqual([keep]);
		expect(await edgePairs(t)).toEqual([`${keep}>${child}`]);
	});

	test("(j) deleting a task removes the edges of its own dependsOn", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const parent = await create(t, "parent");
		const child = await create(t, "child", [parent]);
		await svc(t).mutation(api.tasks.deleteTask, {
			taskId: child,
			callerOrchestrator: "sigma",
		} as never);
		expect(await edgePairs(t)).toEqual([]);
	});

	test("(k) erasing a task removes its own edges and unlinks its dependents' edges", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const root = await create(t, "root");
		const middle = await create(t, "middle", [root]);
		const leaf = await create(t, "leaf", [middle]);
		await t.mutation(internal.erase.eraseRowFleet, {
			table: "tasks",
			rowId: middle,
		} as never);
		expect(await dependsOnOf(t, leaf)).toEqual([]);
		await expectEdgesEqualDependsOn(t);
		expect(await edgePairs(t)).toEqual([]);
	});

	test("(l) instantiating a mission template writes the edges of the resolved dependsOn", async () => {
		const t = makeT();
		const missionId = await svc(t).mutation(api.missions.create, {
			name: "Edge mission",
			project: "test-project",
			status: "execute",
			priority: "high",
			pilot: "pi",
			agents: [],
			createdBy: "pi",
		} as never);
		await svc(t).mutation(api.missionTemplates.upsert, {
			name: "edge-template",
			steps: [
				{ title: "S0", description: "first" },
				{ title: "S1", description: "second" },
				{ title: "S2", description: "third", dependsOn: [0, 1] },
			],
			createdBy: "pi",
		} as never);
		const { taskIds } = (await svc(t).mutation(
			api.missionTemplates.instantiateTemplateIntoMission,
			{
				templateName: "edge-template",
				missionId,
			} as never,
		)) as { taskIds: string[] };
		expect(await edgePairs(t)).toEqual(
			[`${taskIds[0]}>${taskIds[2]}`, `${taskIds[1]}>${taskIds[2]}`].sort(),
		);
		await expectEdgesEqualDependsOn(t);
	});
});

type InventoryPage = {
	scanned: number;
	tasksWithDependsOn: number;
	expectedEdges: number;
	presentEdges: number;
	missingEdges: number;
	staleEdges: number;
	missing: Array<{ childId: string; parentId: string }>;
	isDone: boolean;
	continueCursor: string;
};
type BackfillPage = {
	scanned: number;
	inserted: number;
	isDone: boolean;
	continueCursor: string;
};

const migration = (name: string) =>
	(
		internal as unknown as {
			migrations: { dependencyEdges: Record<string, never> };
		}
	).migrations.dependencyEdges[name];

async function inventoryTotals(t: T) {
	const total = {
		scanned: 0,
		tasksWithDependsOn: 0,
		expectedEdges: 0,
		presentEdges: 0,
		missingEdges: 0,
		staleEdges: 0,
	};
	const missing: Array<{ childId: string; parentId: string }> = [];
	let cursor: string | null = null;
	for (let guard = 0; guard < 50; guard++) {
		const page = (await t.query(migration("inventory"), {
			cursor,
			numItems: 2,
		} as never)) as InventoryPage;
		total.scanned += page.scanned;
		total.tasksWithDependsOn += page.tasksWithDependsOn;
		total.expectedEdges += page.expectedEdges;
		total.presentEdges += page.presentEdges;
		total.missingEdges += page.missingEdges;
		total.staleEdges += page.staleEdges;
		missing.push(...page.missing);
		if (page.isDone) return { ...total, missing };
		cursor = page.continueCursor;
	}
	throw new Error("inventory did not finish");
}

async function backfillAll(t: T): Promise<number> {
	let inserted = 0;
	let cursor: string | null = null;
	for (let guard = 0; guard < 50; guard++) {
		const page = (await t.mutation(migration("backfill"), {
			cursor,
			numItems: 2,
		} as never)) as BackfillPage;
		inserted += page.inserted;
		if (page.isDone) return inserted;
		cursor = page.continueCursor;
	}
	throw new Error("backfill did not finish");
}

describe("M: the edge backfill", () => {
	async function seedLegacy(t: T) {
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const p1 = await seedTask(t, { title: "p1", status: "todo" });
		const p2 = await seedTask(t, { title: "p2", status: "todo" });
		const c1 = await seedTask(t, {
			title: "c1",
			status: "todo",
			dependsOn: [p1, p2],
		});
		const c2 = await seedTask(t, {
			title: "c2",
			status: "blocked",
			dependsOn: [p1],
		});
		await seedTask(t, { title: "plain", status: "todo" });
		return { p1, p2, c1, c2 };
	}

	test("(m) the dry-run counts and lists the missing edges and writes nothing", async () => {
		const t = makeT();
		const { p1, p2, c1, c2 } = await seedLegacy(t);
		const inv = await inventoryTotals(t);
		expect(inv.tasksWithDependsOn).toBe(2);
		expect(inv.expectedEdges).toBe(3);
		expect(inv.presentEdges).toBe(0);
		expect(inv.missingEdges).toBe(3);
		expect(inv.staleEdges).toBe(0);
		expect(inv.missing.map((m) => `${m.parentId}>${m.childId}`).sort()).toEqual(
			[`${p1}>${c1}`, `${p2}>${c1}`, `${p1}>${c2}`].sort(),
		);
		expect(await edgePairs(t)).toEqual([]);
	});

	test("(n) the backfill builds the edges, a second run inserts none, the inventory then reports 0 missing", async () => {
		const t = makeT();
		await seedLegacy(t);
		expect(await backfillAll(t)).toBe(3);
		await expectEdgesEqualDependsOn(t);
		expect(await backfillAll(t)).toBe(0);
		const inv = await inventoryTotals(t);
		expect(inv.missingEdges).toBe(0);
		expect(inv.presentEdges).toBe(3);
		await expectEdgesEqualDependsOn(t);
	});

	test("(o) until the marker is set the read path scans (finds a dependent that has no edge); once the backfill ran and was marked it reads the edges", async () => {
		const t = makeT();
		const { p1, c1 } = await seedLegacy(t);
		// No edge, no marker: the old scan still surfaces the dependent.
		const before = refusalText(await cancel(t, p1));
		expect(before).toContain("DEPENDENTS_REQUIRE_DECISION");
		expect(before).toContain(c1);

		await backfillAll(t);
		await t.mutation(migration("markComplete"), {} as never);
		const after = refusalText(await cancel(t, p1));
		expect(after).toContain(c1);
	});

	test("(p) rollback clears the edges and the marker, and the read path falls back to the scan", async () => {
		const t = makeT();
		const { p1, c1 } = await seedLegacy(t);
		await backfillAll(t);
		await t.mutation(migration("markComplete"), {} as never);
		let guard = 0;
		for (; guard < 50; guard++) {
			const r = (await t.mutation(migration("rollback"), {
				numItems: 2,
			} as never)) as { deleted: number; isDone: boolean };
			if (r.isDone) break;
		}
		expect(await edgePairs(t)).toEqual([]);
		expect(refusalText(await cancel(t, p1))).toContain(c1);
	});

	test("(q) a stale edge (no dependsOn entry behind it) is reported by the inventory and never surfaces a dependent", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const parent = await seedTask(t, { title: "parent", status: "todo" });
		const notDependent = await seedTask(t, {
			title: "not a dependent",
			status: "todo",
		});
		await seedEdge(t, parent, notDependent);
		await markEdgesBackfilled(t);
		const inv = await inventoryTotals(t);
		expect(inv.staleEdges).toBe(1);
		expect(await cancel(t, parent)).toBeNull();
		expect(await statusOf(t, parent)).toBe("cancelled");
	});

	test(
		"(r) before the marker an organisation over the scan budget is still refused, loudly (the documented deploy-order window)",
		async () => {
			const t = makeT();
			await seedFleetAgents(t, ["sigma", "pi", "eta"]);
			await seedFillers(t, BIG);
			const parent = await seedTask(t, { title: "parent", status: "todo" });
			await seedTask(t, {
				title: "child",
				status: "todo",
				dependsOn: [parent],
			});
			expect(refusalText(await cancel(t, parent))).toContain(
				"DEPENDENTS_SCAN_TOO_LARGE",
			);
		},
		SLOW,
	);
});
