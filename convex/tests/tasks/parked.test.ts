/// <reference types="vite/client" />
//
// A task that must not be worked now is "parked", never "todo" (task k1791ds4cf4v457znxvkdzbxs58krvm2).
// VantagePeers Cloud (multi-tenant) and Self-host share this backend.
//
//   D1  "parked" is a task status: next_task never returns one, the "open"/"active"
//       shorthands and status ["todo"] exclude it, the unblock sweep never moves it.
//   D2  create/update REFUSE status "todo" when the title or description carries a
//       backlog marker (TASK_BACKLOG_MARKER_REQUIRES_PARKED); the marker list is DATA
//       (taskClosureConfig key "backlogMarkers"), read at write time.
//   D4  migrations/parkBacklogTodos: dryRun lists, a real run parks, a plain todo is untouched.
//   D5  update_task status todo on a parked task is refused; tasks:unpark returns it to
//       todo and records unparkedAt / unparkedBy.
//
// The four titles below are REAL tasks read from VantagePeers on 2026-12-09 (omega
// k17cgftkmckrh05wkxw8sxqgh98c1w9w, chi k17akf9pc0ncfytpvxgsc2fe1987qhqf, pi
// k1751kkh9v7ek4mxzm5gg3gq2h8g2h6y, sigma k1791sn8wqtpw4g3n7gthva6w98krdea).

import { describe, expect, test } from "vitest";
import { convexTest } from "../../../tests/fixtures/convexTestWithServiceAccount";
import { seedBillableProjects } from "../../../tests/lib/seedBillableProjects";
import { testClerkOrgId } from "../../../tests/fixtures/testClerkOrgId";
import { findAgentId, seedStampedAgents } from "../../../tests/lib/agentIdOf";
import { insertTaskRow, seedFleetAgents } from "../../../tests/lib/seedFleetAgents";
import { api, internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import { DEFAULT_BACKLOG_MARKERS } from "../../lib/backlogMarkers";
import schema from "../../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

const OMEGA_TITLE =
	"[BACKLOG product-first] vantage-registry mcp-server → adopt @vantageos/mcp-protocol-kit (D3/D4/D5/D7 absent)";
const OMEGA_DESCRIPTION =
	"[BUILD] Upgrade the vantage-registry MCP server to the MCP 2026-07-28 protocol surface by adopting @vantageos/mcp-protocol-kit. TRACED BACKLOG, product-first: do NOT execute now — this line exists so the finding is not lost; it runs when a product deliverable actually requires the upgrade (per product-first-dispatch rule 5).";
const CHI_TITLE =
	"[Chi backlog post-V1.0] Dedicated UI sprint — no-giant-component overlays (count to be re-derived at sprint start)";
const PI_TITLE =
	"improvement: ElPi-Corp hook suite leaks tmp* fixtures into /tmp (4597 files, 101M) — clean in-suite, then reap the backlog";
const SIGMA_TITLE =
	"Error monitor: count every silent drop (inactive-skip, default/alias skips, log-only, working refusal, transient, comment-not-file, webhook routing)";

// Real VantagePeers task titles (Eta REVISE on PR #1896). Tails trimmed where the original
// was long; the bracketed tag is verbatim. The French tails sit in double quotes because the
// English-only work-order guard (WORK_ORDER_NOT_ENGLISH) postdates those tasks.
const MUST_PASS: ReadonlyArray<{ id: string; title: string }> = [
	{
		id: "k175gpzc9pxe6xbx9pe02hpkv185hs6g",
		title: "[backlog hygiene] Audit + cleanup Sigma-era T8-T18 stale dependsOn chains",
	},
	{
		id: "k1798vgerg787xfz9tkq3x3a8s8bpn2t",
		title: '[REVIEW-BACKLOG] Reconcile "Solder tes 2 tâches en statut review"',
	},
	{ id: "k170wq9rx4resgxzmpy8wkfxb58bqbaa", title: '[REVIEW-BACKLOG] Reconcile "Solder tes 5 tâches"' },
	{ id: "k17dt85q7km7vzkf38kfe7gsn98bqjx5", title: '[REVIEW-BACKLOG] Reconcile "Solder ta tâche VR-COUNT"' },
	{ id: "k17djhjdr5bcdxb25y6ws05frx8c0515", title: "[META] Gamma backlog report" },
	// A bracketed gate tag whose body merely names the parked status it excludes.
	{
		id: "eta-gate-exclude-parked",
		title: "[ETA-GATE] Review gate: backlog sweep must exclude-parked tasks",
	},
	{
		id: "k1751kkh9v7ek4mxzm5gg3gq2h8g2h6y",
		title:
			"improvement: ElPi-Corp hook suite leaks tmp* fixtures into /tmp (4597 files, 101M) — clean in-suite, then reap the backlog",
	},
];
const MUST_BLOCK: ReadonlyArray<{ id: string; title: string }> = [
	{ id: "k17dv3rpx121649zjbezg0p2518brnhy", title: "[BACKLOG — stats] Gamma weekly stats — NON PRIORITAIRE" },
	{ id: "k175jb1f0myfvmh3e6sva4ntx58apnq6", title: "[BACKLOG] vantage-starter — scaffold the starter" },
	{ id: "k17cgftkmckrh05wkxw8sxqgh98c1w9w", title: OMEGA_TITLE },
	{ id: "k17akf9pc0ncfytpvxgsc2fe1987qhqf", title: CHI_TITLE },
	{ id: "deferred-tag", title: "[DEFERRED post-V1.0 GA] Rework the onboarding flow copy" },
	{
		id: "parked-until",
		title: "[META] Own mcp-doctor PR #62 — parked until security mission closes",
	},
];

type T = ReturnType<typeof convexTest>;

async function fixture(opts: { seed?: boolean } = {}): Promise<T> {
	const t = convexTest(schema, modules).withIdentity({
		subject: "test-service-account-user-id",
	}) as unknown as T;
	await seedFleetAgents(t, ["eta", "sigma"]);
	await seedBillableProjects(t);
	if (opts.seed !== false) {
		await t.mutation(internal.taskBacklogMarkers.seedDefaults, {});
	}
	return t;
}

async function createTask(
	t: T,
	o: {
		title: string;
		description?: string;
		status?: "todo" | "parked" | "in_progress";
		assignedTo?: string;
		createdBy?: string;
	},
): Promise<Id<"tasks">> {
	return await t.mutation(api.tasks.create, {
		project: "test-project",
		title: o.title,
		...(o.description !== undefined ? { description: o.description } : {}),
		assignedTo: o.assignedTo ?? "sigma",
		priority: "medium",
		status: o.status ?? "todo",
		createdBy: o.createdBy ?? "sigma",
	});
}

async function refusalOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		const data = (e as { data?: unknown }).data;
		return typeof data === "string" ? data : String(e);
	}
	throw new Error("expected a refusal, got a success");
}

// The fleet service account reads a queue inside a transport-verified organisation:
// the operator organisation the fleet agents were seeded into.
async function operatorClaim(t: T) {
	const op = await t.run(async (ctx) =>
		(await ctx.db.query("client_org_mapping").collect()).find(
			(m) => m.isActive && m.orgKind === "operator",
		),
	);
	if (op === undefined) throw new Error("no operator organisation seeded");
	// A queue read needs the view-own-tasks scope on the organisation's mapping.
	await t.run(async (ctx) => {
		await ctx.db.patch(op._id, {
			scopes: [...new Set([...op.scopes, "view-own-tasks"])],
			allowedOrchestrators: ["sigma", "eta"],
		});
		// A queue read inside an organisation sees that organisation's stamped rows:
		// stamp the fleet-created rows with the operator organisation.
		for (const row of await ctx.db.query("tasks").collect()) {
			if (row.orgId === undefined) {
				await ctx.db.patch(row._id, { orgId: op.clerkOrgSlug, clerkOrgId: op.clerkOrgId });
			}
		}
	});
	return { verifiedOrg: { orgSlug: op.clerkOrgSlug, orgId: op.clerkOrgId as string } };
}
// An agent acting through the service account: the transport verified its ID. The
// organisation is the one stamped on the agent's own row, never an argument; the call
// carries no acting name (tasks:unpark takes none). Stamps the fleet-created rows first.
async function asAgent(t: T, label: string) {
	const { verifiedOrg } = await operatorClaim(t);
	const agentId = await findAgentId(t, verifiedOrg.orgSlug, label);
	if (agentId === null) throw new Error(`no agent ${label} seeded`);
	return { verifiedActor: { agentId, orgSlug: verifiedOrg.orgSlug } };
}
const nextOf = async (t: T) =>
	t.query(api.tasks.nextForAssignee, { assignedTo: "sigma", ...(await operatorClaim(t)) });

const rowOf = (t: T, id: Id<"tasks">) => t.run((ctx) => ctx.db.get(id));

describe("D1 — parked is a status no work queue reads as work", () => {
	test("next_task with one parked and one todo returns the todo", async () => {
		const t = await fixture();
		const parked = await createTask(t, { title: "Parked item", status: "parked" });
		const todo = await createTask(t, { title: "Ready item" });
		const next = await nextOf(t);
		expect(next.found).toBe(true);
		expect(next.task?._id).toBe(todo);
		expect(next.task?._id).not.toBe(parked);
	});

	test("next_task with only a parked task returns found:false", async () => {
		const t = await fixture();
		await createTask(t, { title: "Parked item", status: "parked" });
		const next = await nextOf(t);
		expect(next.found).toBe(false);
	});

	test('"open", "active" and ["todo"] exclude a parked task; "parked" and "all" include it', async () => {
		const t = await fixture();
		const parked = await createTask(t, { title: "Parked item", status: "parked" });
		const todo = await createTask(t, { title: "Ready item" });
		const ids = async (status: string | string[]) =>
			(await t.query(api.tasks.list, { assignedTo: "sigma", status, fields: "lite" })).map(
				(r: { _id: string }) => r._id,
			);
		expect(await ids("open")).toEqual([todo]);
		expect(await ids("active")).toEqual([todo]);
		expect(await ids(["todo"])).toEqual([todo]);
		expect(await ids("parked")).toEqual([parked]);
		expect(new Set(await ids("all"))).toEqual(new Set([parked, todo]));
	});

	test("the unblock sweep never moves a parked task", async () => {
		const t = await fixture();
		const blocker = await createTask(t, { title: "Blocker work" });
		const waiter = await createTask(t, { title: "Waiter work" });
		await t.run(async (ctx) => {
			await ctx.db.patch(waiter, { status: "parked", blockedOnTaskId: blocker });
		});
		await t.mutation(api.tasks.complete, {
			taskId: blocker,
			callerOrchestrator: "sigma",
			completionNote: "Finished the blocker work, PR #9001 merged",
		});
		expect((await rowOf(t, waiter))?.status).toBe("parked");
	});

	test("a parked task is not in progress for the WIP cap", async () => {
		const t = await fixture();
		await createTask(t, { title: "Parked item", status: "parked" });
		const todo = await createTask(t, { title: "Ready item" });
		await t.mutation(api.tasks.start, { taskId: todo, callerOrchestrator: "sigma" });
		expect((await rowOf(t, todo))?.status).toBe("in_progress");
	});
});

describe("D2 — a backlog marker cannot be stored as todo", () => {
	const REFUSED = "TASK_BACKLOG_MARKER_REQUIRES_PARKED";

	test("pole block (omega): marker + todo refused on create, naming the marker and parked", async () => {
		const t = await fixture();
		const msg = await refusalOf(
			createTask(t, { title: OMEGA_TITLE, description: OMEGA_DESCRIPTION }),
		);
		expect(msg).toContain(REFUSED);
		expect(msg).toContain("[BACKLOG product-first]");
		expect(msg).toMatch(/use status \\*"parked/);
	});

	test("pole block (omega): marker + parked accepted on create", async () => {
		const t = await fixture();
		const id = await createTask(t, {
			title: OMEGA_TITLE,
			description: OMEGA_DESCRIPTION,
			status: "parked",
		});
		expect((await rowOf(t, id))?.status).toBe("parked");
	});

	test("pole block (chi): a bracketed lower-case backlog tag + todo is refused, parked accepted", async () => {
		const t = await fixture();
		expect(await refusalOf(createTask(t, { title: CHI_TITLE }))).toContain(REFUSED);
		const id = await createTask(t, { title: CHI_TITLE, status: "parked" });
		expect((await rowOf(t, id))?.status).toBe("parked");
	});

	test("a marker only in the description (do NOT execute now) refuses a todo", async () => {
		const t = await fixture();
		const msg = await refusalOf(
			createTask(t, {
				title: "Adopt the protocol kit",
				description: "TRACED line, do NOT execute now.",
			}),
		);
		expect(msg).toContain(REFUSED);
	});

	test("pole pass (pi): the WORD backlog in passing is accepted as todo", async () => {
		const t = await fixture();
		const id = await createTask(t, { title: PI_TITLE });
		expect((await rowOf(t, id))?.status).toBe("todo");
	});

	describe.each(MUST_PASS)("real pole pass $id", ({ title }) => {
		test("create_task: todo accepted", async () => {
			const t = await fixture();
			const row = await createTask(t, { title });
			expect((await rowOf(t, row))?.status).toBe("todo");
		});
		test("update_task: retitled todo accepted", async () => {
			const t = await fixture();
			const row = await createTask(t, { title: "Some plain work" });
			await t.mutation(api.tasks.update, { taskId: row, callerOrchestrator: "sigma", title });
			expect((await rowOf(t, row))?.title).toBe(title);
			expect((await rowOf(t, row))?.status).toBe("todo");
		});
	});

	describe.each(MUST_BLOCK)("real pole block $id", ({ title }) => {
		test("create_task: todo refused, parked accepted", async () => {
			const t = await fixture();
			expect(await refusalOf(createTask(t, { title }))).toContain(REFUSED);
			const row = await createTask(t, { title, status: "parked" });
			expect((await rowOf(t, row))?.status).toBe("parked");
		});
		test("update_task: retitled todo refused, parked accepted", async () => {
			const t = await fixture();
			const row = await createTask(t, { title: "Some plain work" });
			expect(
				await refusalOf(
					t.mutation(api.tasks.update, { taskId: row, callerOrchestrator: "sigma", title }),
				),
			).toContain(REFUSED);
			await t.mutation(api.tasks.update, {
				taskId: row,
				callerOrchestrator: "sigma",
				title,
				status: "parked",
			});
			expect((await rowOf(t, row))?.status).toBe("parked");
		});
	});

	test("pole pass (sigma): a plain title is accepted as todo", async () => {
		const t = await fixture();
		const id = await createTask(t, { title: SIGMA_TITLE });
		expect((await rowOf(t, id))?.status).toBe("todo");
	});

	test("update_task: marker title + status todo refused; marker + parked accepted; plain titles stay todo", async () => {
		const t = await fixture();
		const a = await createTask(t, { title: "Some plain work" });
		const refusedTitle = await refusalOf(
			t.mutation(api.tasks.update, {
				taskId: a,
				callerOrchestrator: "sigma",
				title: OMEGA_TITLE,
				status: "todo",
			}),
		);
		expect(refusedTitle).toContain(REFUSED);
		expect((await rowOf(t, a))?.title).toBe("Some plain work");

		// a new title alone (task stays todo) is judged too
		expect(
			await refusalOf(
				t.mutation(api.tasks.update, { taskId: a, callerOrchestrator: "sigma", title: CHI_TITLE }),
			),
		).toContain(REFUSED);

		await t.mutation(api.tasks.update, {
			taskId: a,
			callerOrchestrator: "sigma",
			title: OMEGA_TITLE,
			description: OMEGA_DESCRIPTION,
			status: "parked",
		});
		expect((await rowOf(t, a))?.status).toBe("parked");

		const b = await createTask(t, { title: "Another plain work" });
		await t.mutation(api.tasks.update, { taskId: b, callerOrchestrator: "sigma", title: PI_TITLE });
		await t.mutation(api.tasks.update, { taskId: b, callerOrchestrator: "sigma", title: SIGMA_TITLE });
		expect((await rowOf(t, b))?.status).toBe("todo");
	});

	test("parking is allowed from any open status to the callers who may update the task", async () => {
		const t = await fixture();
		const a = await createTask(t, { title: "Plain work" });
		await t.mutation(api.tasks.update, { taskId: a, callerOrchestrator: "sigma", status: "parked" });
		expect((await rowOf(t, a))?.status).toBe("parked");
	});

	test("the markers are read from the table: changing the stored list changes the verdict", async () => {
		const t = await fixture();
		// default list: a "[WIP-LATER]" tag is not a marker
		const first = await createTask(t, { title: "[WIP-LATER] polish the docs" });
		expect((await rowOf(t, first))?.status).toBe("todo");

		await t.mutation(internal.taskBacklogMarkers.setMarkers, {
			patterns: ["\\[\\s*wip-later\\s*\\]"],
		});
		expect(await refusalOf(createTask(t, { title: "[WIP-LATER] polish the docs again" }))).toContain(
			"TASK_BACKLOG_MARKER_REQUIRES_PARKED",
		);
		// the old default no longer applies: the table is the only source
		const old = await createTask(t, { title: OMEGA_TITLE });
		expect((await rowOf(t, old))?.status).toBe("todo");
	});

	test("setMarkers refuses a pattern that is not a valid regular expression", async () => {
		const t = await fixture();
		const msg = await refusalOf(
			t.mutation(internal.taskBacklogMarkers.setMarkers, { patterns: ["[unclosed"] }),
		);
		expect(msg).toContain("INVALID_BACKLOG_MARKER");
	});

	test("seedDefaults is idempotent and does not overwrite an edited list", async () => {
		const t = await fixture();
		await t.mutation(internal.taskBacklogMarkers.setMarkers, { patterns: ["\\bfoo-marker\\b"] });
		const again = await t.mutation(internal.taskBacklogMarkers.seedDefaults, {});
		expect(again.seeded).toBe(false);
		expect(again.patterns).toEqual(["\\bfoo-marker\\b"]);
	});
});

describe("D5 — a parked task returns to todo only through an explicit unpark", () => {
	test("update_task status todo on a parked task is refused, pointing to unpark_task", async () => {
		const t = await fixture();
		const id = await createTask(t, { title: "Parked plain item", status: "parked" });
		const msg = await refusalOf(
			t.mutation(api.tasks.update, { taskId: id, callerOrchestrator: "sigma", status: "todo" }),
		);
		expect(msg).toContain("TASK_PARKED_USE_UNPARK");
		expect(msg).toContain("unpark");
		expect((await rowOf(t, id))?.status).toBe("parked");
	});

	test("unpark by the creator returns it to todo and records unparkedAt, unparkedBy and unparkedById; the marker check does not apply", async () => {
		const t = await fixture();
		const id = await createTask(t, {
			title: OMEGA_TITLE,
			description: OMEGA_DESCRIPTION,
			status: "parked",
			assignedTo: "sigma",
			createdBy: "eta",
		});
		const actor = await asAgent(t, "eta");
		await t.mutation(api.tasks.unpark, { taskId: id, ...actor });
		const row = await rowOf(t, id);
		expect(row?.status).toBe("todo");
		expect(typeof row?.unparkedAt).toBe("number");
		expect(row?.unparkedBy).toBe("eta");
		expect(row?.unparkedById).toBe(actor.verifiedActor.agentId);
		const next = await t.query(api.tasks.nextForAssignee, {
			assignedTo: "sigma",
			...(await operatorClaim(t)),
		});
		expect(next.task?._id).toBe(id);
	});

	test("unpark is refused to the assignee: a parked task is not released by the one who would work it", async () => {
		const t = await fixture();
		const id = await createTask(t, {
			title: "Parked plain item",
			status: "parked",
			assignedTo: "sigma",
			createdBy: "eta",
		});
		const msg = await refusalOf(
			t.mutation(api.tasks.unpark, { taskId: id, ...(await asAgent(t, "sigma")) }),
		);
		expect(msg).toContain("RBAC_DENIED");
		expect(msg).toContain("unpark-not-creator");
		const row = await rowOf(t, id);
		expect(row?.status).toBe("parked");
		expect(row?.unparkedAt).toBeUndefined();
	});

	test("unpark of a task that is not parked is refused", async () => {
		const t = await fixture();
		const id = await createTask(t, { title: "Plain ready item" });
		const msg = await refusalOf(
			t.mutation(api.tasks.unpark, { taskId: id, ...(await asAgent(t, "sigma")) }),
		);
		expect(msg).toContain("TASK_NOT_PARKED");
	});

	test("unpark is refused to an unrelated agent of the same organisation", async () => {
		const t = await fixture();
		const id = await createTask(t, { title: "Parked plain item", status: "parked" });
		const msg = await refusalOf(
			t.mutation(api.tasks.unpark, { taskId: id, ...(await asAgent(t, "eta")) }),
		);
		expect(msg).toContain("RBAC_DENIED");
		expect(msg).toContain("unpark-not-creator");
		const row = await rowOf(t, id);
		expect(row?.status).toBe("parked");
		expect(row?.unparkedAt).toBeUndefined();
	});

	test("unpark is refused for another organisation's task, even by that task's own label", async () => {
		const t = await fixture();
		await t.run(async (ctx) => {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: "org-b",
				clerkOrgId: testClerkOrgId("org-b"),
				allowedOrchestrators: ["sigma"],
				scopes: ["view-own-tasks"],
				displayName: "org-b",
				isActive: true,
				createdAt: Date.now(),
			});
		});
		await seedStampedAgents(t, [["org-b", "sigma"]]);
		const foreign = await t.run((ctx) =>
			insertTaskRow(ctx, {
				title: "Parked in org-b",
				assignedTo: "sigma",
				createdBy: "sigma",
				priority: "medium",
				status: "parked",
				orgId: "org-b",
				clerkOrgId: testClerkOrgId("org-b"),
				createdAt: Date.now(),
				updatedAt: Date.now(),
			}),
		);
		// The operator organisation's "sigma" is another agent than org-b's "sigma".
		const msg = await refusalOf(
			t.mutation(api.tasks.unpark, { taskId: foreign, ...(await asAgent(t, "sigma")) }),
		);
		expect(msg).toContain("RBAC_DENIED");
		const row = await rowOf(t, foreign);
		expect(row?.status).toBe("parked");
		expect(row?.unparkedAt).toBeUndefined();
	});

	test("unpark is refused for a parked task stamped with no tenant at all", async () => {
		const t = await fixture();
		const id = await createTask(t, { title: "Parked unstamped item", status: "parked" });
		// The row as a legacy write left it: neither orgId nor clerkOrgId.
		await t.run(async (ctx) => {
			await ctx.db.patch(id, { orgId: undefined, clerkOrgId: undefined });
		});
		const agent = await t.run(async (ctx) =>
			(await ctx.db.query("agents").collect()).find((a) => a.name === "sigma"),
		);
		if (agent === undefined) throw new Error("no agent sigma seeded");
		const msg = await refusalOf(
			t.mutation(api.tasks.unpark, {
				taskId: id,
				verifiedActor: { agentId: agent._id, orgSlug: agent.orgSlug },
			}),
		);
		expect(msg).toContain("RBAC_DENIED");
		const row = await rowOf(t, id);
		expect(row?.status).toBe("parked");
		expect(row?.unparkedAt).toBeUndefined();
	});

	test("R-54: a claimless service-account call to unpark is refused, never served as master", async () => {
		const t = await fixture();
		const id = await createTask(t, { title: "Parked plain item", status: "parked" });
		const msg = await refusalOf(t.mutation(api.tasks.unpark, { taskId: id }));
		// The session branch resolves no organisation for the service account: refused there.
		expect(msg).toContain("RBAC_DENIED");
		expect((await rowOf(t, id))?.status).toBe("parked");
		expect((await rowOf(t, id))?.unparkedAt).toBeUndefined();
	});
});

// The person branch of tasks:unpark: verifiedActor absent -> the verified session ->
// the package's org-admin check, and the target task read under the person's own org.
// Built like the reorderQueue person poles (convex/__tests__/tasks.queueRank.test.ts).
describe("D5 — unpark as a signed-in person", () => {
	const createT = () => convexTest(schema, modules);
	type PersonT = ReturnType<typeof createT>;
	async function personWorld() {
		const t = createT();
		for (const slug of ["org-a", "org-b"]) {
			await t.run(async (ctx) => {
				await ctx.db.insert("client_org_mapping", {
					clerkOrgSlug: slug,
					clerkOrgId: testClerkOrgId(slug),
					allowedOrchestrators: ["maker"],
					scopes: ["view-own-tasks"],
					displayName: slug,
					isActive: true,
					createdAt: Date.now(),
				});
			});
		}
		await t.run(async (ctx) => {
			await ctx.db.insert("memberWriterRoles", {
				roles: ["org:admin", "org:editor"],
				updatedAt: Date.now(),
			});
		});
		await seedStampedAgents(t, [
			["org-a", "maker"],
			["org-b", "maker"],
		]);
		const parkedIn = async (slug: string) =>
			await t.run((ctx) =>
				insertTaskRow(ctx, {
					title: `Parked in ${slug}`,
					assignedTo: "maker",
					createdBy: "maker",
					priority: "medium",
					status: "parked",
					orgId: slug,
					clerkOrgId: testClerkOrgId(slug),
					createdAt: Date.now(),
					updatedAt: Date.now(),
				}),
			);
		return { t, taskA: await parkedIn("org-a"), taskB: await parkedIn("org-b") };
	}
	const personOf = (t: PersonT, role: string, slug: string) =>
		t.withIdentity({
			subject: `p-${role}-${slug}`,
			organizationId: slug,
			org_id: testClerkOrgId(slug),
			org_role: role,
		} as never);

	test("REFUSED: a person of the task's org who is not an org admin", async () => {
		const { t, taskA } = await personWorld();
		const msg = await refusalOf(
			personOf(t, "org:editor", "org-a").mutation(api.tasks.unpark, { taskId: taskA }),
		);
		expect(msg).toContain("RBAC_DENIED");
		const row = await t.run((ctx) => ctx.db.get(taskA));
		expect(row?.status).toBe("parked");
		expect(row?.unparkedAt).toBeUndefined();
	});

	test("REFUSED (cross-tenant): an org admin of org A unparking org B's parked task, the refusal naming the task from the tenant read", async () => {
		const { t, taskB } = await personWorld();
		const msg = await refusalOf(
			personOf(t, "org:admin", "org-a").mutation(api.tasks.unpark, { taskId: taskB }),
		);
		expect(msg).toContain("RBAC_DENIED");
		// loadTaskOfPrincipalOrg's own refusal (the package's target check), not the later guard.
		expect(msg).toContain(`task ${taskB} belongs to another organisation or to none`);
		const row = await t.run((ctx) => ctx.db.get(taskB));
		expect(row?.status).toBe("parked");
		expect(row?.unparkedAt).toBeUndefined();
	});

	test("ALLOWED: an org admin of the task's own org unparks it and is recorded", async () => {
		const { t, taskA, taskB } = await personWorld();
		await personOf(t, "org:admin", "org-a").mutation(api.tasks.unpark, { taskId: taskA });
		const row = await t.run((ctx) => ctx.db.get(taskA));
		expect(row?.status).toBe("todo");
		expect(typeof row?.unparkedAt).toBe("number");
		expect(row?.unparkedById).toBeDefined();
		// The other organisation's parked task is untouched.
		expect((await t.run((ctx) => ctx.db.get(taskB)))?.status).toBe("parked");
	});
});

describe("D4 — migration parkBacklogTodos", () => {
	test("dry-run lists the marked todos and changes nothing; the real run parks them; plain todos are untouched", async () => {
		const t = await fixture({ seed: true });
		// Marked rows as they exist in production: stored as todo before the guard.
		const marked = await createTask(t, { title: "scratch", status: "todo" });
		await t.run(async (ctx) => {
			await ctx.db.patch(marked, { title: OMEGA_TITLE, description: OMEGA_DESCRIPTION });
		});
		const chi = await createTask(t, { title: "scratch two" });
		await t.run(async (ctx) => {
			await ctx.db.patch(chi, { title: CHI_TITLE });
		});
		const plainPi = await createTask(t, { title: PI_TITLE });
		const plainSigma = await createTask(t, { title: SIGMA_TITLE });

		const dry = await t.mutation(internal.migrations.parkBacklogTodos.run, {});
		expect(dry.dryRun).toBe(true);
		expect(dry.before.map((r: { id: string }) => r.id).sort()).toEqual([marked, chi].sort());
		expect(dry.after).toEqual([]);
		// each moved task names the field, the pattern and the text that matched
		const dryOmega = dry.before.find((r: { id: string }) => r.id === marked);
		expect(dryOmega?.field).toBe("title");
		expect(dryOmega?.marker).toBe("[BACKLOG product-first]");
		expect(dryOmega?.pattern).toBe(DEFAULT_BACKLOG_MARKERS[0]);
		expect(dry.before.find((r: { id: string }) => r.id === chi)?.marker).toBe(
			"[Chi backlog post-V1.0]",
		);
		expect((await rowOf(t, marked))?.status).toBe("todo");

		const real = await t.mutation(internal.migrations.parkBacklogTodos.run, { dryRun: false });
		expect(real.dryRun).toBe(false);
		expect(real.after.map((r: { id: string }) => r.id).sort()).toEqual([marked, chi].sort());
		expect(real.after.find((r: { id: string }) => r.id === marked)?.title).toBe(OMEGA_TITLE);
		expect((await rowOf(t, marked))?.status).toBe("parked");
		expect((await rowOf(t, chi))?.status).toBe("parked");
		expect((await rowOf(t, plainPi))?.status).toBe("todo");
		expect((await rowOf(t, plainSigma))?.status).toBe("todo");
	});
});
