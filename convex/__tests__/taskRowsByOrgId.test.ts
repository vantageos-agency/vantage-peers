/// <reference types="vite/client" />
/**
 * Task rows are selected and compared by the organisation's permanent ID
 * (`clerkOrgId`), never by its slug (task k175459xq4mc4byvew1a559feh8myahq).
 *
 * World: organisation A was "acme" and is now "acme-renamed"; its rows keep the
 * stamp written before the rename. Another organisation S has since taken the
 * slug "acme". One row carries the slug "acme" and no organisation ID.
 *
 * Per door: A gets its rows; S, whose slug equals the old one, gets none of
 * them; a row with no ID is never a client's and stays the operator's / fleet's.
 */

import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { isTaskOfOrg } from "../lib/webhookOrg";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync"),
	),
);
const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];

const OPS_ID = testClerkOrgId("ops-org");
const A_ID = testClerkOrgId("acme");
const S_ID = testClerkOrgId("squatter");
const DAY = 24 * 60 * 60 * 1000;

const member = (t: T, orgId: string, slug: string) =>
	t.withIdentity({
		subject: `${slug}-member`,
		org_slug: slug,
		org_id: orgId,
		org_role: "org:editor",
	} as Identity);
const asA = (t: T) => member(t, A_ID, "acme-renamed");
const asS = (t: T) => member(t, S_ID, "acme");
// A person acting on a task with no orchestrator name (the dashboard path).
const admin = (t: T, orgId: string, slug: string) =>
	t.withIdentity({
		subject: `${slug}-admin`,
		org_slug: slug,
		org_id: orgId,
		org_role: "org:admin",
	} as Identity);
// The MCP's agent path: the service account with the verified agent.
const asServiceAccount = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" });

async function world(t: T) {
	return await t.run(async (ctx) => {
		await ctx.db.insert("taskClosureConfig", {
			key: "billableProjects",
			value: [],
			updatedAt: 1,
		});
		await ctx.db.insert("memberWriterRoles", {
			roles: ["org:admin", "org:editor"],
			updatedAt: 1,
		});
		for (const [slug, id, kind] of [
			["ops-org", OPS_ID, "operator"],
			["acme-renamed", A_ID, "client"],
			["acme", S_ID, "client"],
		] as const) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: id,
				displayName: slug,
				orgKind: kind,
				allowedOrchestrators: ["sigma", "eta"],
				scopes: [
					"view-own-tasks",
					"view-own-missions",
					"view-stats-aggregated",
					"view-orchestrator-summary",
				],
				isActive: true,
				createdAt: 1,
			});
		}
		const agent = async (orgSlug: string, clerkOrgId: string, name: string) =>
			await ctx.db.insert("agents", {
				orgSlug,
				clerkOrgId,
				name,
				normalizedName: name,
				isActive: true,
				createdAt: 1,
			});
		// A's agent rows keep the pre-rename slug stamp.
		const aSigma = await agent("acme", A_ID, "sigma");
		const aEta = await agent("acme", A_ID, "eta");
		const sSigma = await agent("acme", S_ID, "sigma");
		await agent("acme", S_ID, "eta");
		const opsSigma = await agent("ops-org", OPS_ID, "sigma");
		const missionId = await ctx.db.insert("missions", {
			name: "m",
			description: "d",
			project: "p",
			status: "execute",
			priority: "medium",
			pilot: "sigma",
			agents: [],
			createdBy: "sigma",
			createdAt: 1,
			updatedAt: 1,
		} as never);
		const task = async (
			title: string,
			org: { orgId?: string; clerkOrgId?: string },
			assignedToId: string | undefined,
			status: "todo" | "done" = "todo",
		) =>
			await ctx.db.insert("tasks", {
				title: `probe ${title}`,
				assignedTo: "sigma",
				...(assignedToId !== undefined ? { assignedToId } : {}),
				assignedToInstance: "i1",
				project: "p",
				missionId,
				priority: "medium",
				status,
				createdBy: "sigma",
				...(assignedToId !== undefined ? { createdById: assignedToId } : {}),
				dueDate: 1,
				...(status === "done"
					? { completionNote: "merged PR #12 at commit 700055c2", completedAt: Date.now() }
					: {}),
				createdAt: Date.now(),
				updatedAt: Date.now(),
				...org,
			});
		const old = { orgId: "acme", clerkOrgId: A_ID };
		const aTodo = await task("a-todo", old, aSigma);
		await task("a-done", old, aSigma, "done");
		await task("s-todo", { orgId: "acme", clerkOrgId: S_ID }, sSigma);
		await task("s-done", { orgId: "acme", clerkOrgId: S_ID }, sSigma, "done");
		const noId = await task("noid", { orgId: "acme" }, undefined);
		return { missionId, aTodo, aSigma, aEta, sSigma, opsSigma, noId };
	});
}

const names = (rows: unknown) =>
	(rows as Array<{ title: string }>)
		.map((r) => r.title.replace("probe ", ""))
		.sort();

const BOTH_A = ["a-done", "a-todo"];
const BOTH_S = ["s-done", "s-todo"];

type Door = (
	m: ReturnType<typeof asA>,
	w: Awaited<ReturnType<typeof world>>,
) => Promise<unknown>;

const DOORS: Array<[string, Door, string[], string[]]> = [
	["list {}", (m) => m.query(api.tasks.list, {}), BOTH_A, BOTH_S],
	["list status", (m) => m.query(api.tasks.list, { status: "todo" }), ["a-todo"], ["s-todo"]],
	["list project", (m) => m.query(api.tasks.list, { project: "p" }), BOTH_A, BOTH_S],
	["list instance", (m) => m.query(api.tasks.list, { assignedToInstance: "i1" }), BOTH_A, BOTH_S],
	["list instance+project", (m) => m.query(api.tasks.list, { assignedToInstance: "i1", project: "p" }), BOTH_A, BOTH_S],
	["list createdBy", (m) => m.query(api.tasks.list, { createdBy: "sigma" }), BOTH_A, BOTH_S],
	["list updatedSince", (m) => m.query(api.tasks.list, { updatedSince: 0 }), BOTH_A, BOTH_S],
	["list assignedTo", (m) => m.query(api.tasks.list, { assignedTo: "sigma" }), BOTH_A, BOTH_S],
	["listPaginated {}", async (m) => (await m.query(api.tasks.listPaginated, { paginationOpts: { numItems: 50, cursor: null } })).page, BOTH_A, BOTH_S],
	["listPaginated status", async (m) => (await m.query(api.tasks.listPaginated, { status: "todo", paginationOpts: { numItems: 50, cursor: null } })).page, ["a-todo"], ["s-todo"]],
	["listByMission", (m, w) => m.query(api.tasks.listByMission, { missionId: w.missionId }), BOTH_A, BOTH_S],
	["listOverdue", (m) => m.query(api.tasks.listOverdue, {}), ["a-todo"], ["s-todo"]],
	["searchTasksByKeyword", (m) => m.query(api.tasks.searchTasksByKeyword, { query: "probe" }), BOTH_A, BOTH_S],
];

describe("task reads follow the organisation ID", () => {
	test.each(DOORS)("%s: renamed org keeps its rows, the slug's new holder gets none", async (_name, door, mine, theirs) => {
		const t = createT();
		const w = await world(t);
		expect(names(await door(asA(t), w))).toEqual(mine);
		expect(names(await door(asS(t), w))).toEqual(theirs);
	});

	test("orchestratorStats counts the organisation's rows by ID", async () => {
		const t = createT();
		await world(t);
		const total = async (m: ReturnType<typeof asA>) =>
			(await m.query(api.stats.orchestratorStats, { window: "7d" })).reduce(
				(n, r) => n + r.queueSize,
				0,
			);
		expect(await total(asA(t))).toBe(1);
		expect(await total(asS(t))).toBe(1);
	});

	test("improvisation digest reads the organisation's done tasks by ID", async () => {
		const t = createT();
		await world(t);
		const flagged = async (m: ReturnType<typeof asA>) =>
			(await m.query(api.improvisationDigest.scanWindow, { windowDays: 7 }))
				.countsByCategory.complete_task;
		expect(await flagged(asA(t))).toBe(1);
		expect(await flagged(asS(t))).toBe(1);
	});
});

describe("task comparisons follow the organisation ID", () => {
	test("a renamed org reassigns to ITS OWN agent, not the slug holder's", async () => {
		const t = createT();
		const w = await world(t);
		await admin(t, A_ID, "acme-renamed").mutation(api.tasks.update, {
			taskId: w.aTodo,
			assignedTo: "eta",
		});
		const row = await t.run((ctx) => ctx.db.get(w.aTodo));
		expect(row?.assignedToId).toBe(w.aEta);
	});

	test("operator org: a dependency with no ID is the fleet's, whatever slug sits beside it", async () => {
		const t = createT();
		const w = await world(t);
		const own = await t.run((ctx) =>
			ctx.db.insert("tasks", {
				title: "ops",
				assignedTo: "sigma",
				assignedToId: w.opsSigma,
				createdById: w.opsSigma,
				createdBy: "sigma",
				priority: "medium",
				status: "todo",
				project: "p",
				orgId: "ops-org",
				clerkOrgId: OPS_ID,
				createdAt: 1,
				updatedAt: 1,
			}),
		);
		await admin(t, OPS_ID, "ops-org").mutation(api.tasks.update, {
			taskId: own,
			addDependsOn: [w.noId],
		});
		expect((await t.run((ctx) => ctx.db.get(own)))?.dependsOn).toEqual([w.noId]);
	});

	test("a client never depends on a row with no ID, even under its own slug", async () => {
		const t = createT();
		const w = await world(t);
		const sTask = await t.run(async (ctx) =>
			(await ctx.db.query("tasks").collect()).find((r) => r.title === "probe s-todo"),
		);
		await expect(
			admin(t, S_ID, "acme").mutation(api.tasks.update, {
				taskId: sTask?._id as Id<"tasks">,
				addDependsOn: [w.noId],
			}),
		).rejects.toThrow(/DEPENDENCY_NOT_FOUND/);
	});

	test("a publish verdict on a row with no ID is the fleet's to give", async () => {
		const t = createT();
		const w = await world(t);
		const verdict = await t.query(internal.publishApproval.verdictForPublish, {
			taskId: w.noId,
			expectedSha: "a".repeat(40),
		});
		expect(verdict).not.toEqual({ valid: false, reason: "task-not-found" });
		const client = await t.query(internal.publishApproval.verdictForPublish, {
			taskId: w.aTodo,
			expectedSha: "a".repeat(40),
		});
		expect(client).toEqual({ valid: false, reason: "task-not-found" });
	});

	test("webhook: a row with no ID is the operator's work and no client's", () => {
		const row = { orgId: "acme" };
		expect(isTaskOfOrg(row, { clerkOrgId: OPS_ID, isOperator: true })).toBe(true);
		expect(isTaskOfOrg(row, { clerkOrgId: S_ID, orgSlug: "acme", isOperator: false })).toBe(false);
	});

	test("a repo mapping with a client slug and no ID never feeds the fleet's fix patterns", async () => {
		const t = createT();
		const w = await world(t);
		const own = await t.run(async (ctx) => {
			await ctx.db.insert("githubRepoMapping", {
				repo: "o/noid-client",
				project: "p",
				orchestrator: "sigma",
				active: true,
				orgId: "acme",
			});
			return await ctx.db.insert("tasks", {
				title: "[#7] T7 — Fix",
				assignedTo: "sigma",
				assignedToId: w.opsSigma,
				createdById: w.opsSigma,
				createdBy: "sigma",
				priority: "medium",
				status: "in_progress",
				project: "p",
				orgId: "ops-org",
				clerkOrgId: OPS_ID,
				createdAt: Date.now() - DAY,
				updatedAt: Date.now(),
			});
		});
		await asServiceAccount(t).mutation(api.tasks.complete, {
			taskId: own,
			callerOrchestrator: "sigma",
			verifiedActor: { agentId: w.opsSigma, orgSlug: "ops-org" },
			completionNote: "Root cause: a slug. Fix: the ID. Files: convex/tasks.ts commit 700055c2",
		});
		expect(await t.run((ctx) => ctx.db.query("fixPatterns").collect())).toEqual([]);
	});
});

describe("recurring tasks: the open instance is looked up by organisation ID", () => {
	async function schedule(t: T) {
		return await t.run((ctx) =>
			ctx.db.insert("recurringTasks", {
				project: "p",
				title: "Daily",
				assignedTo: "sigma",
				priority: "medium",
				cronExpression: "0 9 * * *",
				nextRunAt: Date.now() - 1000,
				active: true,
				createdBy: "sigma",
				orgId: "acme",
				clerkOrgId: A_ID,
				createdAt: 1,
				updatedAt: 1,
			}),
		);
	}
	const open = (t: T, orgId: string | undefined, clerkOrgId: string | undefined) =>
		t.run((ctx) =>
			ctx.db.insert("tasks", {
				title: "Daily",
				assignedTo: "sigma",
				priority: "medium",
				status: "todo",
				project: "p",
				createdBy: "sigma",
				...(orgId !== undefined ? { orgId } : {}),
				...(clerkOrgId !== undefined ? { clerkOrgId } : {}),
				createdAt: 1,
				updatedAt: 1,
			}),
		);

	test("an instance stamped after the rename is seen as open", async () => {
		const t = createT();
		await world(t);
		await schedule(t);
		await open(t, "acme-renamed", A_ID);
		const run = await t.mutation(internal.recurringTasks.processDueTasks, {});
		expect(run.created).toBe(0);
	});

	test("the slug holder's instance and a row with no ID do not block", async () => {
		const t = createT();
		await world(t);
		await schedule(t);
		await open(t, "acme", S_ID);
		await open(t, "acme", undefined);
		const run = await t.mutation(internal.recurringTasks.processDueTasks, {});
		expect(run.created).toBe(1);
	});
});

describe("OKF bundles: a namespace names one organisation ID", () => {
	const FLEET_NS = "project/elpi-corp";
	const fleet = {
		isMaster: true,
		fleetWide: true,
		masterSource: "service-account" as const,
	};
	const memberA = { isMaster: false, fleetWide: false, orgClerkId: A_ID };
	const page = { numItems: 100, cursor: null };
	type Reader = typeof fleet | typeof memberA;

	// Every page of one export, by title.
	async function exported(t: T, namespace: string, reader: Reader) {
		const rows: unknown[] = [];
		let cursor: string | null = null;
		for (let i = 0; i < 10; i++) {
			const r: { page: unknown[]; isDone: boolean; continueCursor: string } =
				await t.query(internal.okfBundle._fetchTasksForBundle, {
					namespace,
					reader,
					paginationOpts: { numItems: 100, cursor },
				});
			rows.push(...r.page);
			if (r.isDone) break;
			cursor = r.continueCursor;
		}
		return names(rows);
	}

	test("a row with no ID is in the fleet namespace and in no tenant namespace", async () => {
		const t = createT();
		await world(t);
		expect(await exported(t, FLEET_NS, fleet)).toContain("noid");
		expect(await exported(t, "team/acme", fleet)).toEqual(BOTH_S);
	});

	test("the dedup search answers the same way", async () => {
		const t = createT();
		const w = await world(t);
		const find = async (namespace: string) => {
			let cursor: string | null = null;
			for (let i = 0; i < 10; i++) {
				const r: { id: string | null; isDone: boolean; continueCursor: string } =
					await t.query(internal.okfBundle._findTaskByTitleAndDescription, {
						namespace,
						reader: fleet,
						title: "probe noid",
						description: "",
						paginationOpts: { ...page, cursor },
					});
				if (r.id !== null || r.isDone) return r.id;
				cursor = r.continueCursor;
			}
			return null;
		};
		expect(await find(FLEET_NS)).toBe(w.noId);
		expect(await find("team/acme")).toBeNull();
	});

	test("a member's ID comes from its verified scope, the fleet's from the label", async () => {
		const t = createT();
		await world(t);
		expect(await exported(t, "team/acme", memberA)).toEqual(BOTH_A);
		expect(await exported(t, "team/acme", fleet)).toEqual(BOTH_S);
	});

	test("an import is stamped with that same ID", async () => {
		const t = createT();
		await world(t);
		const stamped = async (reader: Reader, hash: string) => {
			const id = await t.mutation(internal.okfBundle._insertImportedTask, {
				namespace: "team/acme",
				title: `probe ${hash}`,
				project: "p",
				assignedTo: "sigma",
				priority: "medium",
				status: "todo",
				createdBy: "sigma",
				contentHash: hash,
				reader,
				now: 1,
			});
			return (await t.run((ctx) => ctx.db.get(id)))?.clerkOrgId;
		};
		expect(await stamped(memberA, "h-member")).toBe(A_ID);
		expect(await stamped(fleet, "h-fleet")).toBe(S_ID);
		const memory = await t.mutation(internal.okfBundle._insertImportedMemory, {
			namespace: "team/acme",
			type: "reference",
			content: "c",
			createdBy: "sigma",
			contentHash: "h-memory",
			reader: memberA,
			now: 1,
		});
		expect((await t.run((ctx) => ctx.db.get(memory)))?.clerkOrgId).toBe(A_ID);
	});
});

describe("OKF bundles: briefing notes follow the same partitions as tasks", () => {
	const FLEET_NS = "project/elpi-corp";
	const fleet = {
		isMaster: true,
		fleetWide: true,
		masterSource: "service-account" as const,
	};

	// A's note keeps the pre-rename slug; S holds that slug now; one has no ID.
	const notes = (t: T) =>
		t.run(async (ctx) => {
			for (const [title, clerkOrgId] of [
				["a-note", A_ID],
				["s-note", S_ID],
				["noid-note", undefined],
			] as const) {
				await ctx.db.insert("briefingNotes", {
					title,
					topic: "t",
					participants: [],
					content: title,
					contentHash: `h-${title}`,
					createdBy: "sigma",
					createdAt: 1,
					orgId: "acme",
					...(clerkOrgId === undefined ? {} : { clerkOrgId }),
				});
			}
		});

	async function exported(t: T, namespace: string) {
		const rows: unknown[] = [];
		let cursor: string | null = null;
		for (let i = 0; i < 10; i++) {
			const r: { page: unknown[]; isDone: boolean; continueCursor: string } =
				await t.query(internal.okfBundle._fetchBriefingNotesForBundle, {
					namespace,
					reader: fleet,
					paginationOpts: { numItems: 100, cursor },
				});
			rows.push(...r.page);
			if (r.isDone) break;
			cursor = r.continueCursor;
		}
		return names(rows);
	}

	async function found(t: T, namespace: string, title: string) {
		let cursor: string | null = null;
		for (let i = 0; i < 10; i++) {
			const r: { id: string | null; isDone: boolean; continueCursor: string } =
				await t.query(internal.okfBundle._findBriefingByTitleAndContent, {
					namespace,
					reader: fleet,
					title,
					content: title,
					paginationOpts: { numItems: 100, cursor },
				});
			if (r.id !== null || r.isDone) return r.id;
			cursor = r.continueCursor;
		}
		return null;
	}

	const imported = (t: T, namespace: string, title: string) =>
		t.mutation(internal.okfBundle._insertImportedBriefing, {
			namespace,
			reader: fleet,
			title,
			topic: "t",
			participants: [],
			content: title,
			createdBy: "sigma",
			contentHash: `h-${title}`,
			now: 1,
		});

	test("another organisation's note under a reused slug is absent and is no duplicate", async () => {
		const t = createT();
		await world(t);
		await notes(t);
		expect(await exported(t, "team/acme")).toEqual(["s-note"]);
		expect(await found(t, "team/acme", "a-note")).toBeNull();
		const id = await imported(t, "team/acme", "a-note");
		expect((await t.run((ctx) => ctx.db.get(id)))?.clerkOrgId).toBe(S_ID);
		expect(await imported(t, "team/acme", "a-note")).toBe(id);
	});

	test("a note with no ID is in the fleet namespace only", async () => {
		const t = createT();
		await world(t);
		await notes(t);
		expect(await exported(t, FLEET_NS)).toContain("noid-note");
		expect(await exported(t, "team/acme")).not.toContain("noid-note");
		const noId = await found(t, FLEET_NS, "noid-note");
		expect(noId).not.toBeNull();
		expect(await found(t, "team/acme", "noid-note")).toBeNull();
		expect(await imported(t, FLEET_NS, "noid-note")).toBe(noId);
	});

	test("with no operator organisation, a replayed note import writes no second row", async () => {
		const t = createT();
		const first = await imported(t, "team/nobody", "solo");
		expect(await imported(t, "team/nobody", "solo")).toBe(first);
	});
});
