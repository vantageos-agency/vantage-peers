/// <reference types="vite/client" />
//
// deadDependency.test.ts — task k174cre4s9jrzyabadtm7t4nax8k7dhr.
//
// DEFECT (measured on prod 2026-11-30): a todo task whose dependsOn names a
// CANCELLED (or FAILED) task never becomes startable (tasks:nextForAssignee
// treats a non-done dependency as unmet) and nothing reports it. Three tasks of
// a chain froze for two months.
//
// Three doors, one pole set each:
//   D1  check_messages (checkNewMessagesEnvelope.deadDependencies) names the
//       stuck task to its assignee AND to its creator.
//   D2  cancelling (or failing) a task other tasks depend on is refused with
//       DEPENDENTS_REQUIRE_DECISION unless `dependentsAction` says what happens
//       to the dependents ("cancel" | "unlink").
//   D3  migrations/deadDependencies:inventory lists every live task with a dead
//       dependency, fleet-wide, one index-bounded page per call.

import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { findAgentId } from "../../tests/lib/agentIdOf";
import { insertTaskRow, seedFleetAgents } from "../../tests/lib/seedFleetAgents";
import { api, internal } from "../_generated/api";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

const makeT = () => convexTest(schema, modules);
type T = ReturnType<typeof makeT>;
const svc = (t: T) => t.withIdentity({ subject: "test-service-account-user-id" });

type Status = "todo" | "in_progress" | "blocked" | "review" | "done" | "cancelled" | "failed";

async function seedTask(
	t: T,
	opts: {
		title: string;
		status: Status;
		assignedTo?: string;
		createdBy?: string;
		dependsOn?: string[];
		orgId?: string;
	},
): Promise<string> {
	const now = Date.now();
	return (await t.run((ctx) =>
		insertTaskRow(ctx, {
			title: opts.title,
			assignedTo: opts.assignedTo ?? "sigma",
			createdBy: opts.createdBy ?? "pi",
			priority: "medium",
			status: opts.status,
			project: "vantage-peers",
			createdAt: now,
			updatedAt: now,
			...(opts.dependsOn !== undefined ? { dependsOn: opts.dependsOn } : {}),
			...(opts.orgId !== undefined
				? { orgId: opts.orgId, clerkOrgId: testClerkOrgId(opts.orgId) }
				: {}),
		}),
	)) as string;
}

const dependsOnOf = (t: T, id: string) =>
	t.run(async (ctx) => ((await ctx.db.get(id as never)) as { dependsOn?: string[] }).dependsOn);
const statusOf = (t: T, id: string) =>
	t.run(async (ctx) => ((await ctx.db.get(id as never)) as { status: string }).status);

const envelope = (t: T, recipient: string) =>
	svc(t).query(api.messages.checkNewMessagesEnvelope, { recipient } as never);

const cancel = (t: T, id: string, caller: string, extra: Record<string, unknown> = {}) =>
	svc(t)
		.mutation(api.tasks.update, {
			taskId: id,
			callerOrchestrator: caller,
			status: "cancelled",
			cancelReason: "superseded by a new plan",
			...extra,
		} as never)
		.then(() => null)
		.catch((e: unknown) => e);

const refusalText = (err: unknown): string => {
	expect(err).toBeInstanceOf(ConvexError);
	const e = err as ConvexError<string>;
	return `${String(e.message)} ${JSON.stringify(e.data)}`;
};

describe("D1: check_messages surfaces a dead dependency", () => {
	test("(a) the assignee and the creator each see a cancelled / failed / missing dependency", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const cancelled = await seedTask(t, { title: "dep cancelled", status: "cancelled", assignedTo: "eta" });
		const failed = await seedTask(t, { title: "dep failed", status: "failed", assignedTo: "eta" });
		const gone = await seedTask(t, { title: "dep deleted", status: "todo", assignedTo: "eta" });
		await t.run((ctx) => ctx.db.delete(gone as never));

		const c1 = await seedTask(t, { title: "waits on cancelled", status: "todo", dependsOn: [cancelled] });
		const c2 = await seedTask(t, { title: "waits on failed", status: "blocked", dependsOn: [failed] });
		const c3 = await seedTask(t, { title: "waits on missing", status: "todo", dependsOn: [gone] });

		const asAssignee = (await envelope(t, "sigma")) as never as {
			deadDependencies?: {
				entries: Array<{
					taskId: string;
					title: string;
					role: string;
					deadDependencies: Array<{ taskId: string; status: string }>;
				}>;
				total: number;
				truncated: boolean;
			};
		};
		const block = asAssignee.deadDependencies;
		expect(block).toBeDefined();
		expect(block?.total).toBe(3);
		expect(block?.truncated).toBe(false);
		const byTask = new Map(block?.entries.map((e) => [e.taskId, e]));
		expect(byTask.get(c1)?.role).toBe("assignee");
		expect(byTask.get(c1)?.deadDependencies).toEqual([{ taskId: cancelled, status: "cancelled" }]);
		expect(byTask.get(c2)?.deadDependencies).toEqual([{ taskId: failed, status: "failed" }]);
		expect(byTask.get(c3)?.deadDependencies).toEqual([{ taskId: gone, status: "missing" }]);
		expect(byTask.get(c1)?.title).toBe("waits on cancelled");

		// The creator (pi) is not the assignee: the same three tasks, role "creator".
		const asCreator = (await envelope(t, "pi")) as never as typeof asAssignee;
		expect(asCreator.deadDependencies?.total).toBe(3);
		expect(new Set(asCreator.deadDependencies?.entries.map((e) => e.role))).toEqual(new Set(["creator"]));
	});

	test("(b) a live dependency is NOT listed (absence pole)", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const done = await seedTask(t, { title: "dep done", status: "done", assignedTo: "eta" });
		const live = await seedTask(t, { title: "dep in progress", status: "in_progress", assignedTo: "eta" });
		await seedTask(t, { title: "waits on live", status: "todo", dependsOn: [done, live] });
		await seedTask(t, { title: "no deps", status: "todo" });

		const result = (await envelope(t, "sigma")) as never as {
			deadDependencies?: { entries: unknown[]; total: number; truncated: boolean };
		};
		// Present and empty: an absence is a served empty block, not a missing one.
		expect(result.deadDependencies).toEqual({ entries: [], total: 0, truncated: false });
	});

	test("(c) another organisation's task never appears", async () => {
		const t = makeT();
		for (const slug of ["acme", "project/beta"]) {
			await t.run(async (ctx) => {
				await ctx.db.insert("client_org_mapping", {
					clerkOrgSlug: slug,
					clerkOrgId: testClerkOrgId(slug),
					allowedOrchestrators: ["noe"],
					scopes: ["view-own-tasks", "view-own-missions"],
					displayName: slug,
					isActive: true,
					createdAt: Date.now(),
				});
			});
		}
		await t.run(async (ctx) => {
			await ctx.db.insert("profiles", {
				orchestratorId: "noe",
				name: "noe",
				static: { role: "noe", workspace: "test", capabilities: [] },
				dynamic: { lastSeen: Date.now(), sessionCount: 1 },
			});
		});
		// A task is held by an agents-row ID: "noe" is an agent of each org.
		await t.run(async (ctx) => {
			for (const slug of ["acme", "project/beta"]) {
				await ctx.db.insert("agents", {
					orgSlug: slug,
					clerkOrgId: testClerkOrgId(slug),
					name: "noe",
					normalizedName: "noe",
					isActive: true,
					createdAt: 1,
				});
			}
		});
		const acmeDead = await seedTask(t, { title: "acme dep", status: "cancelled", assignedTo: "noe", createdBy: "noe", orgId: "acme" });
		const betaDead = await seedTask(t, { title: "beta dep", status: "cancelled", assignedTo: "noe", createdBy: "noe", orgId: "project/beta" });
		const acmeWaiter = await seedTask(t, { title: "acme waiter", status: "todo", assignedTo: "noe", createdBy: "noe", orgId: "acme", dependsOn: [acmeDead] });
		const betaWaiter = await seedTask(t, { title: "beta waiter", status: "todo", assignedTo: "noe", createdBy: "noe", orgId: "project/beta", dependsOn: [betaDead] });

		const reader = t.withIdentity({
			subject: "user-acme-noe",
			organizationId: "acme",
			org_id: testClerkOrgId("acme"),
		} as Parameters<typeof t.withIdentity>[0]);
		const result = (await reader.query(api.messages.checkNewMessagesEnvelope, {
			recipient: "noe",
		})) as never as { deadDependencies?: { entries: Array<{ taskId: string }> } };
		const ids = result.deadDependencies?.entries.map((e) => e.taskId) ?? [];
		expect(ids).toContain(acmeWaiter);
		expect(ids).not.toContain(betaWaiter);
	});
});

describe("D2: cancelling a task others depend on requires a decision", () => {
	test("(d) no dependentsAction -> DEPENDENTS_REQUIRE_DECISION naming the dependents; nothing changes", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const parent = await seedTask(t, { title: "parent", status: "todo" });
		const child = await seedTask(t, { title: "child", status: "todo", dependsOn: [parent] });
		const grand = await seedTask(t, { title: "blocked child", status: "blocked", dependsOn: [parent] });

		const err = await cancel(t, parent, "pi");
		const text = refusalText(err);
		expect(text).toContain("DEPENDENTS_REQUIRE_DECISION");
		expect(text).toContain(child);
		expect(text).toContain(grand);
		expect(text).toContain("complete_task");
		expect(await statusOf(t, parent)).toBe("todo");
		expect(await dependsOnOf(t, child)).toEqual([parent]);
	});

	test("(e) dependentsAction 'unlink' removes the id from each dependent, next_task hands them out", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const other = await seedTask(t, { title: "other dep, done", status: "done" });
		const parent = await seedTask(t, { title: "parent", status: "todo" });
		const child = await seedTask(t, { title: "child", status: "todo", dependsOn: [parent, other] });

		// Before: the dead dependency freezes the child.
		expect(await cancel(t, parent, "pi", { dependentsAction: "unlink" })).toBeNull();
		expect(await statusOf(t, parent)).toBe("cancelled");
		expect(await dependsOnOf(t, child)).toEqual([other]);
		expect(await statusOf(t, child)).toBe("todo");

		const sigmaId = (await findAgentId(t, "fleet-operator", "sigma")) as never;
		const next = await svc(t).query(api.tasks.nextForAssignee, {
			assignedToAgentId: sigmaId,
			verifiedActor: { agentId: sigmaId, orgSlug: "fleet-operator" },
		} as never);
		expect((next as { found: boolean; task?: { _id: string } }).task?._id).toBe(child);
	});

	test("(f) dependentsAction 'cancel' cancels the dependents, recursively, with a derived reason", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const parent = await seedTask(t, { title: "parent", status: "todo" });
		const child = await seedTask(t, { title: "child", status: "todo", dependsOn: [parent] });
		const grandchild = await seedTask(t, { title: "grandchild", status: "todo", dependsOn: [child] });
		const unrelated = await seedTask(t, { title: "unrelated", status: "todo" });

		expect(await cancel(t, parent, "pi", { dependentsAction: "cancel" })).toBeNull();
		expect(await statusOf(t, child)).toBe("cancelled");
		expect(await statusOf(t, grandchild)).toBe("cancelled");
		expect(await statusOf(t, unrelated)).toBe("todo");
		const reason = await t.run(async (ctx) => ((await ctx.db.get(child as never)) as { cancelReason?: string }).cancelReason);
		expect(reason).toContain(parent);
		expect(reason).toContain("superseded by a new plan");
	});

	test("(g) a task without dependents cancels as before", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const lone = await seedTask(t, { title: "lone", status: "todo" });
		// A dependent that is already closed is not a live dependent.
		const closed = await seedTask(t, { title: "closed dependent", status: "done", dependsOn: [lone] });
		expect(await cancel(t, lone, "pi")).toBeNull();
		expect(await statusOf(t, lone)).toBe("cancelled");
		expect(await dependsOnOf(t, closed)).toEqual([lone]);
	});

	test("(i) a dependent of ANOTHER organisation is neither named nor touched", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const parent = await seedTask(t, { title: "parent", status: "todo" });
		const foreign = await seedTask(t, { title: "foreign dependent", status: "todo", orgId: "other-org", dependsOn: [parent] });
		expect(await cancel(t, parent, "pi")).toBeNull();
		expect(await statusOf(t, parent)).toBe("cancelled");
		expect(await statusOf(t, foreign)).toBe("todo");
		expect(await dependsOnOf(t, foreign)).toEqual([parent]);
	});

	test("(j) fail_task follows the same rule", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const parent = await seedTask(t, { title: "parent", status: "in_progress", assignedTo: "sigma" });
		const child = await seedTask(t, { title: "child", status: "todo", dependsOn: [parent] });
		const failIt = (extra: Record<string, unknown>) =>
			svc(t)
				.mutation(api.tasks.failTask, {
					taskId: parent,
					callerOrchestrator: "sigma",
					failureNote: "the upstream API was withdrawn",
					...extra,
				} as never)
				.then(() => null)
				.catch((e: unknown) => e);
		const refused = refusalText(await failIt({}));
		expect(refused).toContain("DEPENDENTS_REQUIRE_DECISION");
		expect(refused).toContain(child);
		expect(await statusOf(t, parent)).toBe("in_progress");
		// The failer (assignee sigma) may unlink; the creator's cancel right is not borrowed.
		expect(await failIt({ dependentsAction: "unlink" })).toBeNull();
		expect(await statusOf(t, parent)).toBe("failed");
		expect(await dependsOnOf(t, child)).toEqual([]);
	});
});

describe("D3: the fleet-wide inventory", () => {
	test("(h) lists and counts every live task with a dead dependency", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const cancelled = await seedTask(t, { title: "dep cancelled", status: "cancelled" });
		const failed = await seedTask(t, { title: "dep failed", status: "failed" });
		const live = await seedTask(t, { title: "dep live", status: "in_progress" });
		const a = await seedTask(t, { title: "frozen A", status: "todo", dependsOn: [cancelled] });
		const b = await seedTask(t, { title: "frozen B", status: "blocked", dependsOn: [failed, live] });
		await seedTask(t, { title: "fine", status: "todo", dependsOn: [live] });

		const pages: Array<{ entries: Array<{ taskId: string; deadDependencies: Array<{ taskId: string; status: string }> }>; deadCount: number; isDone: boolean }> = [];
		for (const status of ["todo", "blocked"] as const) {
			let cursor: string | null = null;
			for (let guard = 0; guard < 20; guard++) {
				const page = (await t.query(internal.migrations.deadDependencies.inventory, {
					status,
					cursor,
					numItems: 2,
				} as never)) as never as (typeof pages)[number] & { continueCursor: string };
				pages.push(page);
				if (page.isDone) break;
				cursor = page.continueCursor;
			}
		}
		const entries = pages.flatMap((p) => p.entries);
		expect(entries.map((e) => e.taskId).sort()).toEqual([a, b].sort());
		expect(pages.reduce((n, p) => n + p.deadCount, 0)).toBe(2);
		expect(entries.find((e) => e.taskId === b)?.deadDependencies).toEqual([{ taskId: failed, status: "failed" }]);
	});
});

// A dependency that belongs to ANOTHER organisation reads as MISSING, never its own
// status: a foreign row neither leaks its status nor decides the result (Minos, #1926).
// The tenant judgement is firstReadyInQueue's: sameTenantStamp over orgRefOfRow.
describe("D4: a foreign-organisation dependency reads as missing", () => {
	type Block = {
		deadDependencies?: {
			entries: Array<{ taskId: string; deadDependencies: Array<{ taskId: string; status: string }> }>;
			total: number;
		};
	};
	const deadOf = async (t: T, recipient: string, taskId: string) =>
		(((await envelope(t, recipient)) as never as Block).deadDependencies?.entries ?? []).find(
			(e) => e.taskId === taskId,
		)?.deadDependencies;

	test("(a) a CANCELLED task of another org is listed as missing, never cancelled", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const foreign = await seedTask(t, { title: "foreign cancelled", status: "cancelled", orgId: "other-org" });
		const mine = await seedTask(t, { title: "waits on foreign", status: "todo", dependsOn: [foreign] });
		expect(await deadOf(t, "sigma", mine)).toEqual([{ taskId: foreign, status: "missing" }]);
	});

	test("(b) a FAILED task of another org is listed as missing", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const foreign = await seedTask(t, { title: "foreign failed", status: "failed", orgId: "other-org" });
		const mine = await seedTask(t, { title: "waits on foreign", status: "blocked", dependsOn: [foreign] });
		expect(await deadOf(t, "sigma", mine)).toEqual([{ taskId: foreign, status: "missing" }]);
	});

	test("(c) an ALIVE task (todo, done) of another org is missing too: it can never be satisfied", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const todo = await seedTask(t, { title: "foreign todo", status: "todo", orgId: "other-org" });
		const done = await seedTask(t, { title: "foreign done", status: "done", orgId: "other-org" });
		const mine = await seedTask(t, { title: "waits on foreign", status: "todo", dependsOn: [todo, done] });
		expect(await deadOf(t, "sigma", mine)).toEqual([
			{ taskId: todo, status: "missing" },
			{ taskId: done, status: "missing" },
		]);
	});

	test("(d) control: a same-org cancelled dependency stays cancelled, a same-org alive one is not listed", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const cancelled = await seedTask(t, { title: "same-org cancelled", status: "cancelled" });
		const alive = await seedTask(t, { title: "same-org alive", status: "in_progress" });
		const mine = await seedTask(t, { title: "waits", status: "todo", dependsOn: [cancelled, alive] });
		expect(await deadOf(t, "sigma", mine)).toEqual([{ taskId: cancelled, status: "cancelled" }]);
	});

	test("(e) the fleet-wide inventory gives the same answer as the envelope", async () => {
		const t = makeT();
		await seedFleetAgents(t, ["sigma", "pi", "eta"]);
		const foreign = await seedTask(t, { title: "foreign cancelled", status: "cancelled", orgId: "other-org" });
		const mine = await seedTask(t, { title: "waits on foreign", status: "todo", dependsOn: [foreign] });
		const page = (await t.query(internal.migrations.deadDependencies.inventory, {
			status: "todo",
			numItems: 50,
		} as never)) as never as {
			entries: Array<{ taskId: string; deadDependencies: Array<{ taskId: string; status: string }> }>;
		};
		expect(page.entries.find((e) => e.taskId === mine)?.deadDependencies).toEqual([
			{ taskId: foreign, status: "missing" },
		]);
	});
});
