/// <reference types="vite/client" />
/**
 * Write-scope poles (W1 derives / W2 foreign / W3 refuse / W4 master) for the
 * tasks and bulk_complete_runs tables (task k178wah61pt890dwj10xsesxj98dh9fb).
 * W1/W2/W3 callers are ordinary members of org-a, never the service account,
 * except where a door only admits a seat (the service account carrying the
 * org-a agent the transport verified, built by `actingWith`).
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { seedBillableProjects } from "../../tests/lib/seedBillableProjects";
import {
	actingWith,
	insertTaskRow,
	mintAgentSecret,
} from "../../tests/lib/seedFleetAgents";
import {
	A,
	admin,
	B,
	type Caller,
	master,
	member,
	noKeyCallers,
	outcome,
	world as seedWorld,
	type T,
} from "../../tests/lib/writeScopeWorld";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

// Fake timers keep the RAG jobs the doors schedule from running.
beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

// Closing a task with a project reads the billable-projects config.
const world = async () => {
	const seeded = await seedWorld(modules);
	await seedBillableProjects(seeded.t);
	return seeded;
};

const rows = (t: T, table: "tasks" | "bulk_complete_runs") =>
	t.run(
		async (ctx) =>
			(await ctx.db.query(table).collect()) as Record<string, unknown>[],
	);

/** A write refused for `reason` that leaves both tables as they were. */
async function refused(t: T, write: () => Promise<unknown>, reason: RegExp) {
	const snapshot = async () => [
		await rows(t, "tasks"),
		await rows(t, "bulk_complete_runs"),
	];
	const before = await snapshot();
	const got = await outcome(write);
	console.log(`REFUSAL ${expect.getState().currentTestName} :: ${got}`);
	expect(got).toMatch(reason);
	expect(await snapshot()).toEqual(before);
}

type Org = "org-a" | "org-b";
const seatOf = (org: Org) => (org === "org-a" ? "seat-a" : "seat-b");
const NOTE =
	"closed with proof: 12 tests green, commit 0f1bc0240d37e88678424f2d99241055f6d0cd56";

const seedTask = (t: T, org: Org, extra: Record<string, unknown> = {}) =>
	t.run((ctx) =>
		insertTaskRow(ctx, {
			title: `${org} task`,
			assignedTo: seatOf(org),
			createdBy: seatOf(org),
			priority: "medium",
			status: "todo",
			project: "p",
			isReviewTask: false,
			orgId: org,
			clerkOrgId: testClerkOrgId(org),
			createdAt: 1,
			updatedAt: 1,
			...extra,
		}),
	);

const open = () => ({
	status: "in_progress",
	startedAt: Date.now() - 3_600_000,
	workSegments: [{ start: Date.now() - 3_600_000 }],
});

type Door = {
	name: string;
	/** The state in which the call would succeed on the caller's own row. */
	state?: () => Record<string, unknown>;
	/** "seat": the door requires a named orchestrator, proven by the transport. */
	as: "admin" | "seat";
	call: (who: Caller, id: Id<"tasks">) => Promise<unknown>;
};

const NAMED = { callerOrchestrator: "seat-a" };

const DOORS: Door[] = [
	{
		name: "update",
		as: "admin",
		call: (who, taskId) =>
			who.mutation(api.tasks.update, { taskId, title: "changed" }),
	},
	{
		name: "start",
		as: "admin",
		call: (who, taskId) => who.mutation(api.tasks.start, { taskId }),
	},
	{
		name: "complete",
		as: "admin",
		state: open,
		call: (who, taskId) =>
			who.mutation(api.tasks.complete, { taskId, completionNote: NOTE }),
	},
	{
		name: "failTask",
		as: "admin",
		state: open,
		call: (who, taskId) =>
			who.mutation(api.tasks.failTask, { taskId, failureNote: NOTE }),
	},
	{
		name: "pause",
		as: "admin",
		state: open,
		call: (who, taskId) => who.mutation(api.tasks.pause, { taskId }),
	},
	{
		name: "resume",
		as: "seat",
		state: () => ({
			status: "todo",
			pausedAt: 5,
			workSegments: [{ start: 1, end: 5 }],
		}),
		call: (who, taskId) => who.mutation(api.tasks.resume, { taskId, ...NAMED }),
	},
	{
		name: "blockTask",
		as: "admin",
		state: open,
		call: (who, taskId) =>
			who.mutation(api.tasks.blockTask, {
				taskId,
				reason: "# blocked-on-nobody: waiting",
			}),
	},
	{
		name: "unpark",
		as: "admin",
		state: () => ({ status: "parked" }),
		call: (who, taskId) => who.mutation(api.tasks.unpark, { taskId }),
	},
	{
		name: "deleteTask",
		as: "admin",
		call: (who, taskId) => who.mutation(api.tasks.deleteTask, { taskId }),
	},
	{
		name: "eraseRow",
		as: "admin",
		call: (who, rowId) =>
			who.mutation(api.erase.eraseRow, { table: "tasks", rowId }),
	},
	{
		name: "checkout",
		as: "seat",
		call: (who, taskId) =>
			who.mutation(api.tasks.checkout, { taskId, ...NAMED }),
	},
	{
		name: "correctSegment",
		as: "seat",
		state: () => ({
			status: "done",
			workSegments: [{ start: 1000, end: 9_000_000 }],
		}),
		call: (who, taskId) =>
			who.mutation(api.tasks.correctSegment, {
				taskId,
				segmentIndex: 0,
				start: 1000,
				end: 2000,
				reason: "the recorded end was wrong",
				...NAMED,
			}),
	},
	{
		name: "attachReviewArtifact",
		as: "seat",
		call: (who, taskId) =>
			who.mutation(api.tasks.attachReviewArtifact, {
				taskId,
				artifactRef: "https://example.test/pr/1",
				...NAMED,
			}),
	},
];

const seatCaller = async (t: T) =>
	actingWith(
		member(t),
		await mintAgentSecret(t, "org-a", "seat-a"),
	) as unknown as Caller;

const createTask = (who: Caller, extra: Record<string, unknown> = {}) =>
	who.mutation(api.tasks.create, {
		title: "new task",
		assignedTo: "seat-a",
		priority: "medium",
		status: "todo",
		project: "p",
		...extra,
	});

const seedMissionAndTemplate = (t: T, org: Org) =>
	t.run(async (ctx) => {
		await ctx.db.insert("missionTemplates", {
			name: "tpl",
			steps: [{ title: "step", description: "do it" }],
			isDefault: false,
			createdBy: "sigma",
			createdAt: 1,
			updatedAt: 1,
		});
		return await ctx.db.insert("missions", {
			name: "m",
			project: "p",
			status: "plan",
			priority: "medium",
			agents: [],
			pilot: seatOf(org),
			createdBy: seatOf(org),
			progress: 0,
			orgId: org,
			clerkOrgId: testClerkOrgId(org),
			createdAt: 1,
			updatedAt: 1,
		});
	});
const instantiate = (who: Caller, missionId: Id<"missions">) =>
	who.mutation(api.missionTemplates.instantiateTemplateIntoMission, {
		templateName: "tpl",
		missionId,
	});

function expectOrgA(row: Record<string, unknown>) {
	expect(row.orgId).toBe("org-a");
	expect(row.clerkOrgId).toBe(A);
}

const reorder = (
	who: Caller,
	assignedToAgentId: Id<"agents">,
	taskIds: Id<"tasks">[],
) => who.mutation(api.tasks.reorderQueue, { assignedToAgentId, taskIds });
const bulkDelete = (who: Caller, filter: Record<string, unknown>) =>
	who.mutation(api.tasks.bulkDelete, {
		filter: filter as never,
		dryRun: false,
	});
const bulkComplete = (who: Caller, extra: Record<string, unknown> = {}) =>
	who.mutation(api.tasks.bulkComplete, {
		filter: { status: "todo" },
		dryRun: false,
		...NAMED,
		...extra,
	});

describe("tasks write scope", () => {
	test("tasks W1 derives: the stored orgId and clerkOrgId come from the member's scope", async () => {
		const { t } = await world();
		await createTask(member(t));
		const [row] = await rows(t, "tasks");
		expectOrgA(row);
		expect(row.createdBy).toBe("user:user-a");

		const second = await world();
		await instantiate(
			member(second.t),
			await seedMissionAndTemplate(second.t, "org-a"),
		);
		const made = await rows(second.t, "tasks");
		expect(made).toHaveLength(1);
		expectOrgA(made[0]);
	});

	test("tasks W2 foreign: org-b's seat, mission and tasks are refused and unchanged", async () => {
		const { t, agents } = await world();
		await refused(
			t,
			() => createTask(member(t), { assignedTo: "seat-b" }),
			/RBAC_DENIED/,
		);
		await refused(
			t,
			() => createTask(member(t), { createdBy: "seat-b" }),
			/CALLER_IDENTITY_MISMATCH/,
		);
		await refused(
			t,
			() =>
				createTask(member(t), { verifiedOrg: { orgSlug: "org-b", orgId: B } }),
			/verified-org-not-trusted/,
		);
		const mission = await seedMissionAndTemplate(t, "org-b");
		await refused(
			t,
			() => instantiate(member(t), mission),
			/mission-not-in-caller-org/,
		);
		for (const door of DOORS) {
			const fresh = await world();
			const who =
				door.as === "seat" ? await seatCaller(fresh.t) : admin(fresh.t);
			const foreign = await seedTask(fresh.t, "org-b", door.state?.());
			await refused(
				fresh.t,
				() => door.call(who, foreign),
				/another organisation|tenant boundary|outside the verified organisation/,
			);
			// Control: the same call on org-a's own row goes through.
			const own = await seedTask(fresh.t, "org-a", door.state?.());
			const before = await fresh.t.run((ctx) => ctx.db.get(own));
			expect(await outcome(() => door.call(who, own)), door.name).toBe(
				"SUCCESS",
			);
			expect(
				await fresh.t.run((ctx) => ctx.db.get(own)),
				door.name,
			).not.toEqual(before);
		}
		const foreign = await seedTask(t, "org-b");
		const own = await seedTask(t, "org-a");
		await refused(
			t,
			() => reorder(admin(t), agents["org-b/seat-b"], [foreign]),
			/RBAC_DENIED|QUEUE_/,
		);
		await refused(
			t,
			() => reorder(admin(t), agents["org-a/seat-a"], [foreign]),
			/RBAC_DENIED|QUEUE_/,
		);
		await refused(
			t,
			() => bulkDelete(admin(t), { assignedToAgentId: agents["org-b/seat-b"] }),
			/RBAC_DENIED|BULK_|AGENT/,
		);
		const untouched = await t.run((ctx) => ctx.db.get(foreign));
		await reorder(admin(t), agents["org-a/seat-a"], [own]);
		// A filter naming no tenant reaches the caller's own tasks only.
		await bulkComplete(await seatCaller(t));
		expect((await t.run((ctx) => ctx.db.get(own)))?.status).toBe("done");
		expect(await t.run((ctx) => ctx.db.get(foreign))).toEqual(untouched);
		await bulkDelete(admin(t), { status: "done" });
		expect(await t.run((ctx) => ctx.db.get(own))).toBeNull();
		expect(await t.run((ctx) => ctx.db.get(foreign))).toEqual(untouched);
		await bulkDelete(admin(t), { status: "todo" });
		expect(await t.run((ctx) => ctx.db.get(foreign))).toEqual(untouched);
	});

	test("tasks W3 refuse: a signed-in caller with no organisation and an anonymous caller write nothing", async () => {
		const { t, agents } = await world();
		const mission = await seedMissionAndTemplate(t, "org-a");
		for (const [who, reason] of noKeyCallers(t)) {
			await refused(t, () => createTask(who), reason);
			await refused(t, () => createTask(who, { createdBy: "seat-a" }), reason);
			await refused(t, () => instantiate(who, mission), reason);
			for (const door of DOORS) {
				const own = await seedTask(t, "org-a", door.state?.());
				await refused(t, () => door.call(who, own), reason);
			}
			const own = await seedTask(t, "org-a");
			await refused(
				t,
				() => reorder(who, agents["org-a/seat-a"], [own]),
				reason,
			);
			await refused(t, () => bulkDelete(who, { status: "todo" }), reason);
			await refused(t, () => bulkComplete(who), reason);
		}
	});

	test("tasks W4 master: the service account creates a fleet task, starts it and deletes it", async () => {
		const { t } = await world();
		const id = (await createTask(master(t), {
			assignedTo: "sigma",
			createdBy: "sigma",
		})) as Id<"tasks">;
		const [row] = await rows(t, "tasks");
		expect(row.orgId).toBeUndefined();
		expect(row.clerkOrgId).toBe(testClerkOrgId("operator-fixture-org"));
		await master(t).mutation(api.tasks.start, {
			taskId: id,
			callerOrchestrator: "system",
		});
		expect((await rows(t, "tasks"))[0].status).toBe("in_progress");
		await master(t).mutation(api.tasks.deleteTask, {
			taskId: id,
			callerOrchestrator: "system",
		});
		expect(await rows(t, "tasks")).toEqual([]);
	});
});

describe("bulk_complete_runs write scope", () => {
	test("bulk_complete_runs W1 derives: the run row stores the caller's orgId and clerkOrgId", async () => {
		const { t } = await world();
		await seedTask(t, "org-a");
		await bulkComplete(await seatCaller(t));
		const [run] = await rows(t, "bulk_complete_runs");
		expectOrgA(run);
		expect(run.closed).toBe(1);
	});

	test("bulk_complete_runs W2 foreign: an org-b claim or seat writes no run and closes nothing", async () => {
		const { t } = await world();
		await seedTask(t, "org-b");
		const claim = { verifiedOrg: { orgSlug: "org-b", orgId: B } };
		await refused(
			t,
			() => bulkComplete(member(t), claim),
			/verified-org-not-trusted/,
		);
		await refused(
			t,
			() => bulkComplete(member(t), { callerOrchestrator: "seat-b" }),
			/CALLER_IDENTITY_MISMATCH/,
		);
		// org-a's seat runs the unfiltered sweep: the run is org-a's and org-b's task stays.
		await bulkComplete(await seatCaller(t));
		const [run] = await rows(t, "bulk_complete_runs");
		expectOrgA(run);
		expect(run.closed).toBe(0);
		expect((await rows(t, "tasks"))[0].status).toBe("todo");
	});

	test("bulk_complete_runs W3 refuse: a signed-in caller with no organisation and an anonymous caller write no run", async () => {
		const { t } = await world();
		await seedTask(t, "org-a");
		for (const [who, reason] of noKeyCallers(t)) {
			await refused(t, () => bulkComplete(who), reason);
			await refused(
				t,
				() => bulkComplete(who, { callerOrchestrator: undefined }),
				reason,
			);
		}
	});

	test("bulk_complete_runs W4 master: the service account run is stored unstamped by any client org", async () => {
		const { t } = await world();
		await seedTask(t, "org-a");
		await bulkComplete(master(t), { callerOrchestrator: "system" });
		const [run] = await rows(t, "bulk_complete_runs");
		expect(run.orgId).toBeUndefined();
		expect(run.closed).toBe(1);
		expect((await rows(t, "tasks"))[0].status).toBe("done");
	});
});
