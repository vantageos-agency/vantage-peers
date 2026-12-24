/// <reference types="vite/client" />
// taskMissionSameTenant.test.ts — task k175x770r9f6h01xt0wg0hdd798hf8m4.
//
// A task may reference only a mission of its OWN tenant (the R-52 rule:
// sameTenantStamp over server-stamped rows). tasks:create and tasks:update
// share one predicate (lib/missionTenant.ts); a foreign missionId is refused
// MISSION_FOREIGN_TENANT and nothing is written. The auto-complete
// all-done count reads only the mission's own tenant's tasks.
//
// Poles: REFUSED (foreign / fleet mission for an org member), PRESENT (own
// mission; master keeps today's behaviour), ALL-DONE (a foreign task row does
// not hold the mission open). Fictitious identifiers only.

import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { seedRosterAgent } from "../../tests/fixtures/rosterAgent";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import {
	actingWith,
	insertTaskRow,
	mintAgentSecret,
	seedFleetAgents,
} from "../../tests/lib/seedFleetAgents";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";
import { MISSION_OPEN_SCAN_CAP } from "../tasks";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync"),
	),
);

const makeT = () => convexTest(schema, modules);
type T = ReturnType<typeof makeT>;

// The modules this file calls are loaded lazily by convex-test: loaded here, so
// the first test does not pay for it inside its own time limit.
beforeAll(async () => {
	await Promise.all(
		["../tasks.ts", "../schema.ts"].map((file) => modules[file]()),
	);
}, 60_000);

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

const SEAT = "seat-x";
const asOrg = (t: T, slug: string) =>
	t.withIdentity({
		subject: `user-${slug}`,
		organizationId: slug,
		org_id: testClerkOrgId(slug),
		org_role: "org:editor",
	} as Parameters<T["withIdentity"]>[0]);
const asMaster = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" } as Parameters<
		T["withIdentity"]
	>[0]);

const seatSecrets = new Map<string, string>();

async function seedOrgs(t: T) {
	await t.run(async (ctx) => {
		await ctx.db.insert("memberWriterRoles", {
			roles: ["org:admin"],
			updatedAt: 0,
		});
		await ctx.db.insert("taskClosureConfig", {
			key: "billableProjects",
			value: [],
			updatedAt: 0,
		});
		for (const slug of ["org-a", "org-b"]) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [SEAT],
				scopes: ["view-own-tasks", "view-own-missions"],
				displayName: slug,
				isActive: true,
				createdAt: Date.now(),
			});
			await seedRosterAgent(ctx, slug, SEAT);
		}
	});
	for (const slug of ["org-a", "org-b"]) {
		seatSecrets.set(slug, await mintAgentSecret(t, slug, SEAT));
	}
}

// The seat of `org` with its agent credential, the way a live seat reaches Convex.
const asSeat = (t: T, org: string) =>
	actingWith(asOrg(t, org), seatSecrets.get(org) as string);

const missionRow = (orgId: string | undefined) => ({
	name: "m",
	project: "p",
	status: "execute" as const,
	priority: "medium" as const,
	pilot: SEAT,
	agents: [SEAT],
	createdBy: SEAT,
	createdAt: 1,
	updatedAt: 1,
	...(orgId !== undefined ? { orgId, clerkOrgId: testClerkOrgId(orgId) } : {}),
});

const NOTE =
	"Completed the work in commit abcdef1234567 with regression test, 3/3 pass";
const REFUSAL = /MISSION_FOREIGN_TENANT/;

const createIn = (t: T, org: string, missionId: Id<"missions"> | undefined) =>
	asSeat(t, org).mutation(api.tasks.create, {
		title: "t",
		project: "p",
		assignedTo: SEAT,
		priority: "high",
		status: "todo",
		createdBy: SEAT,
		...(missionId !== undefined ? { missionId } : {}),
	});

const ownTask = (t: T, org: string) =>
	t.run((ctx) =>
		insertTaskRow(ctx, {
			title: `${org} task`,
			assignedTo: SEAT,
			createdBy: SEAT,
			priority: "low",
			status: "todo",
			orgId: org,
			clerkOrgId: testClerkOrgId(org),
			createdAt: 1,
			updatedAt: 1,
		}),
	);

describe("tasks:create — foreign missionId", () => {
	test("REFUSED: org-a creating a task on org-b's mission, nothing written", async () => {
		const t = makeT();
		await seedOrgs(t);
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow("org-b")),
		);
		await expect(createIn(t, "org-a", missionId)).rejects.toThrow(REFUSAL);
		expect(await t.run((ctx) => ctx.db.query("tasks").collect())).toEqual([]);
	});

	test("REFUSED: org-a creating a task on a fleet (unstamped) mission", async () => {
		const t = makeT();
		await seedOrgs(t);
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow(undefined)),
		);
		await expect(createIn(t, "org-a", missionId)).rejects.toThrow(REFUSAL);
	});

	test("PRESENT: org-a creating a task on its own mission, or on none", async () => {
		const t = makeT();
		await seedOrgs(t);
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow("org-a")),
		);
		const id = await createIn(t, "org-a", missionId);
		expect((await t.run((ctx) => ctx.db.get(id)))?.missionId).toBe(missionId);
		await createIn(t, "org-a", undefined);
	});

	test("PRESENT: master (fleet service account) keeps today's behaviour, any mission is accepted", async () => {
		const t = makeT();
		await seedOrgs(t);
		await seedFleetAgents(t, ["sigma"]);
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow("org-b")),
		);
		const id = await asMaster(t).mutation(api.tasks.create, {
			title: "master task",
			project: "p",
			assignedTo: "sigma",
			priority: "high",
			status: "todo",
			createdBy: "sigma",
			missionId,
		});
		expect((await t.run((ctx) => ctx.db.get(id)))?.missionId).toBe(missionId);
	});
});

describe("tasks:update — foreign missionId", () => {
	const updateIn = (
		t: T,
		org: string,
		taskId: Id<"tasks">,
		missionId: Id<"missions">,
	) =>
		asSeat(t, org).mutation(api.tasks.update, {
			taskId,
			callerOrchestrator: SEAT,
			missionId,
		});

	test("REFUSED: org-a attaching its task to org-b's mission, row byte-identical", async () => {
		const t = makeT();
		await seedOrgs(t);
		const taskId = await ownTask(t, "org-a");
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow("org-b")),
		);
		const before = await t.run((ctx) => ctx.db.get(taskId));
		await expect(updateIn(t, "org-a", taskId, missionId)).rejects.toThrow(
			REFUSAL,
		);
		expect(await t.run((ctx) => ctx.db.get(taskId))).toEqual(before);
	});

	test("PRESENT: org-a attaching its task to its own mission", async () => {
		const t = makeT();
		await seedOrgs(t);
		const taskId = await ownTask(t, "org-a");
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow("org-a")),
		);
		await updateIn(t, "org-a", taskId, missionId);
		expect((await t.run((ctx) => ctx.db.get(taskId)))?.missionId).toBe(
			missionId,
		);
	});

	test("LEGACY LINK: update without a missionId leaves an existing foreign link untouched; explicit foreign missionId still refused", async () => {
		const t = makeT();
		await seedOrgs(t);
		const foreignMission = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow("org-b")),
		);
		// A row stored before the tenant check existed: org-a task -> org-b mission.
		const taskId = await t.run((ctx) =>
			insertTaskRow(ctx, {
				title: "legacy",
				assignedTo: SEAT,
				createdBy: SEAT,
				priority: "low",
				status: "todo",
				orgId: "org-a",
				clerkOrgId: testClerkOrgId("org-a"),
				missionId: foreignMission,
				createdAt: 1,
				updatedAt: 1,
			}),
		);
		// Pole 1: a non-mission edit by its own org member is served.
		await asSeat(t, "org-a").mutation(api.tasks.update, {
			taskId,
			callerOrchestrator: SEAT,
			title: "legacy renamed",
		});
		const after = await t.run((ctx) => ctx.db.get(taskId));
		expect(after?.title).toBe("legacy renamed");
		expect(after?.missionId).toBe(foreignMission);
		// Pole 2: passing that same foreign missionId explicitly is refused.
		await expect(updateIn(t, "org-a", taskId, foreignMission)).rejects.toThrow(
			REFUSAL,
		);
		expect((await t.run((ctx) => ctx.db.get(taskId)))?.title).toBe(
			"legacy renamed",
		);
	});

	test("PRESENT: master keeps today's behaviour on update", async () => {
		const t = makeT();
		await seedOrgs(t);
		const taskId = await ownTask(t, "org-a");
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow("org-b")),
		);
		await asMaster(t).mutation(api.tasks.update, {
			taskId,
			callerOrchestrator: "system",
			missionId,
		});
		expect((await t.run((ctx) => ctx.db.get(taskId)))?.missionId).toBe(
			missionId,
		);
	});
});

describe("tasks:complete all-done count — same-tenant tasks only", () => {
	async function complete(t: T, taskId: Id<"tasks">) {
		await asSeat(t, "org-a").mutation(api.tasks.complete, {
			taskId,
			callerOrchestrator: SEAT,
			completionNote: NOTE,
		});
	}
	const foreignOpenTasks = (t: T, missionId: Id<"missions">, n: number) =>
		t.run(async (ctx) => {
			for (let i = 0; i < n; i++) {
				await insertTaskRow(ctx, {
					title: `legacy foreign ${i}`,
					assignedTo: SEAT,
					createdBy: SEAT,
					priority: "low",
					status: "todo",
					orgId: "org-b",
					clerkOrgId: testClerkOrgId("org-b"),
					missionId,
					createdAt: 1,
					updatedAt: 1,
				});
			}
		});

	test("a foreign open task (already stored) does not hold org-a's mission open", async () => {
		const t = makeT();
		await seedOrgs(t);
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow("org-a")),
		);
		const mine = await createIn(t, "org-a", missionId);
		await foreignOpenTasks(t, missionId, 3);
		await complete(t, mine);
		expect((await t.run((ctx) => ctx.db.get(missionId)))?.status).toBe(
			"complete",
		);
	});

	test("fail closed: a mission with more rows than the scan cap is left open, never completed", async () => {
		const t = makeT();
		await seedOrgs(t);
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow("org-a")),
		);
		const mine = await createIn(t, "org-a", missionId);
		// Every extra row is another tenant's, so none of them blocks by tenant:
		// only the cap can keep the mission open.
		await foreignOpenTasks(t, missionId, MISSION_OPEN_SCAN_CAP + 1);
		await complete(t, mine);
		expect((await t.run((ctx) => ctx.db.get(missionId)))?.status).toBe(
			"execute",
		);
	});

	test("just under the cap, the same foreign rows do not hold the mission open", async () => {
		const t = makeT();
		await seedOrgs(t);
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow("org-a")),
		);
		const mine = await createIn(t, "org-a", missionId);
		await foreignOpenTasks(t, missionId, MISSION_OPEN_SCAN_CAP - 2);
		await complete(t, mine);
		expect((await t.run((ctx) => ctx.db.get(missionId)))?.status).toBe(
			"complete",
		);
	});

	test("a same-tenant open task still holds the mission open", async () => {
		const t = makeT();
		await seedOrgs(t);
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow("org-a")),
		);
		const mine = await createIn(t, "org-a", missionId);
		await createIn(t, "org-a", missionId);
		await foreignOpenTasks(t, missionId, 3);
		await complete(t, mine);
		expect((await t.run((ctx) => ctx.db.get(missionId)))?.status).toBe(
			"execute",
		);
	});
});

describe("a missing or already complete mission", () => {
	test("PRESENT: a missionId whose mission no longer exists is accepted", async () => {
		const t = makeT();
		await seedOrgs(t);
		const missionId = await t.run(async (ctx) => {
			const id = await ctx.db.insert("missions", missionRow("org-a"));
			await ctx.db.delete(id);
			return id;
		});
		const id = await createIn(t, "org-a", missionId);
		expect((await t.run((ctx) => ctx.db.get(id)))?.missionId).toBe(missionId);
	});

	test("an already complete mission is not written again when its last task completes", async () => {
		const t = makeT();
		await seedOrgs(t);
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", {
				...missionRow("org-a"),
				status: "complete",
			}),
		);
		const taskId = await createIn(t, "org-a", missionId);
		const before = await t.run((ctx) => ctx.db.get(missionId));
		await asSeat(t, "org-a").mutation(api.tasks.complete, {
			taskId,
			callerOrchestrator: SEAT,
			completionNote: NOTE,
		});
		expect((await t.run((ctx) => ctx.db.get(taskId)))?.status).toBe("done");
		expect(await t.run((ctx) => ctx.db.get(missionId))).toEqual(before);
	});
});

describe("tasks:create under a signed-in member (no agent credential)", () => {
	const createAsPerson = (t: T, org: string, missionId: Id<"missions">) =>
		t
			.withIdentity({
				subject: `admin-${org}`,
				organizationId: org,
				org_id: testClerkOrgId(org),
				org_role: "org:admin",
			} as Parameters<T["withIdentity"]>[0])
			.mutation(api.tasks.create, {
				title: "from the dashboard",
				assignedTo: SEAT,
				priority: "high",
				status: "todo",
				project: "p",
				missionId,
			});

	test("PRESENT: own mission is served", async () => {
		const t = makeT();
		await seedOrgs(t);
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow("org-a")),
		);
		const id = await createAsPerson(t, "org-a", missionId);
		expect((await t.run((ctx) => ctx.db.get(id)))?.missionId).toBe(missionId);
	});

	test("REFUSED: foreign mission, and the refusal carries nothing of it", async () => {
		const t = makeT();
		await seedOrgs(t);
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", {
				...missionRow("org-b"),
				name: "SECRET-NAME",
				project: "SECRET-PROJECT",
			}),
		);
		const error = await createAsPerson(t, "org-a", missionId).then(
			() => null,
			(e: unknown) => String((e as { data?: unknown }).data ?? e),
		);
		expect(error).toMatch(REFUSAL);
		expect(error).toContain("tasks:create");
		expect(error).not.toMatch(/SECRET|org-b/);
	});
});

// A mission stored with no organisation ID is the fleet's: only a task of the
// operator organisation may name it. The slug beside it decides nothing.
describe("a mission with no organisation ID", () => {
	async function seedWithOperator(t: T) {
		await seedOrgs(t);
		await t.run(async (ctx) => {
			const rows = await ctx.db.query("client_org_mapping").collect();
			const row = rows.find((r) => r.clerkOrgSlug === "org-a");
			if (row) await ctx.db.patch(row._id, { orgKind: "operator" });
		});
	}
	const shapes = [
		["no org column at all", {}],
		["the operator's slug only", { orgId: "org-a" }],
	] as const;

	for (const [name, columns] of shapes) {
		test(`PRESENT: the operator org links it and completes it (${name})`, async () => {
			const t = makeT();
			await seedWithOperator(t);
			const missionId = await t.run((ctx) =>
				ctx.db.insert("missions", { ...missionRow(undefined), ...columns }),
			);
			const created = await createIn(t, "org-a", missionId);
			const other = await ownTask(t, "org-a");
			await asSeat(t, "org-a").mutation(api.tasks.update, {
				taskId: other,
				callerOrchestrator: SEAT,
				missionId,
			});
			for (const taskId of [created, other]) {
				expect((await t.run((ctx) => ctx.db.get(missionId)))?.status).toBe(
					"execute",
				);
				await asSeat(t, "org-a").mutation(api.tasks.complete, {
					taskId,
					callerOrchestrator: SEAT,
					completionNote: NOTE,
				});
			}
			expect((await t.run((ctx) => ctx.db.get(missionId)))?.status).toBe(
				"complete",
			);
		});

		test(`REFUSED: a client org never links it (${name})`, async () => {
			const t = makeT();
			await seedWithOperator(t);
			const missionId = await t.run((ctx) =>
				ctx.db.insert("missions", { ...missionRow(undefined), ...columns }),
			);
			await expect(createIn(t, "org-b", missionId)).rejects.toThrow(REFUSAL);
		});
	}
});

// A seat of the OPERATOR organisation reaches Convex on the service account with
// its `verifiedActor` and `verifiedOrg`. Its write stays unstamped (the fleet's),
// but it is not the fleet master acting for no organisation.
describe("tasks:create under an operator-organisation seat", () => {
	const OPERATOR = "org-a";
	async function seed(t: T) {
		await seedOrgs(t);
		await t.run(async (ctx) => {
			const rows = await ctx.db.query("client_org_mapping").collect();
			const row = rows.find((r) => r.clerkOrgSlug === OPERATOR);
			if (row) await ctx.db.patch(row._id, { orgKind: "operator" });
		});
	}

	test("REFUSED: naming a client's mission, no task row written", async () => {
		const t = makeT();
		await seed(t);
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow("org-b")),
		);
		await expect(createIn(t, OPERATOR, missionId)).rejects.toThrow(REFUSAL);
		expect(await t.run((ctx) => ctx.db.query("tasks").collect())).toEqual([]);
	});

	test("PRESENT: naming its own organisation's mission", async () => {
		const t = makeT();
		await seed(t);
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow(OPERATOR)),
		);
		const id = await createIn(t, OPERATOR, missionId);
		expect((await t.run((ctx) => ctx.db.get(id)))?.missionId).toBe(missionId);
	});

	test("PRESENT: the fleet master with no verifiedOrg still links a client's mission", async () => {
		const t = makeT();
		await seed(t);
		await seedFleetAgents(t, ["sigma"]);
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow("org-b")),
		);
		const id = await asMaster(t).mutation(api.tasks.create, {
			title: "master task",
			project: "p",
			assignedTo: "sigma",
			priority: "high",
			status: "todo",
			createdBy: "sigma",
			missionId,
		});
		expect((await t.run((ctx) => ctx.db.get(id)))?.missionId).toBe(missionId);
	});
});

// The webhook door accepts a missionId too: the same rule, with no caller to
// exempt.
describe("tasks:createForWebhook", () => {
	const hook = (t: T, missionId: Id<"missions">) =>
		t.mutation(internal.tasks.createForWebhook, {
			title: "from a webhook",
			assignedTo: "sigma",
			priority: "high",
			status: "todo",
			createdBy: "system",
			project: "p",
			missionId,
		});

	test("REFUSED: a fleet task naming a client's mission, nothing written", async () => {
		const t = makeT();
		await seedOrgs(t);
		await seedFleetAgents(t, ["sigma"]);
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow("org-b")),
		);
		await expect(hook(t, missionId)).rejects.toThrow(
			/MISSION_FOREIGN_TENANT[\s\S]*tasks:createForWebhook/,
		);
		expect(await t.run((ctx) => ctx.db.query("tasks").collect())).toEqual([]);
	});

	test("PRESENT: a fleet task naming a mission with no organisation", async () => {
		const t = makeT();
		await seedOrgs(t);
		await seedFleetAgents(t, ["sigma"]);
		const missionId = await t.run((ctx) =>
			ctx.db.insert("missions", missionRow(undefined)),
		);
		const id = await hook(t, missionId);
		expect((await t.run((ctx) => ctx.db.get(id)))?.missionId).toBe(missionId);
	});
});
