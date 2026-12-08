/// <reference types="vite/client" />
//
// tasks:start enforces the assignee's explicit queue order (task k178zmwzqvcd7famznxc37shns8kq8wm).
// VantagePeers Cloud (multi-tenant) and Self-host share this backend.
//
//   D1  a task that is not first in the assignee's ranked queue is refused with
//       QUEUE_ORDER_VIOLATION naming the task to take instead.
//   D2  an assignee with no ranked task is unchanged (accepted).
//   D3  a task blocked on unfinished dependencies is skipped when computing the
//       expected task and never forces a refusal.
//   D4  a queue coordinator (a row of queue_coordinators for the task's
//       organisation) may start out of order with an explicit reason of at least
//       10 characters; the reason is stored on the task.
//   D5  the gate carries no agent or client name; cross-org rows never interact.

import { describe, expect, test } from "vitest";
import { convexTest } from "../../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../../tests/fixtures/testClerkOrgId";
import { findAgentId } from "../../../tests/lib/agentIdOf";
import { insertTaskRow, seedOrgAgents } from "../../../tests/lib/seedFleetAgents";
import { api } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import schema from "../../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];

async function mapping(t: T, slug: string, allowed: string[]) {
	await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: slug,
			clerkOrgId: testClerkOrgId(slug),
			allowedOrchestrators: allowed,
			scopes: ["view-own-tasks", "view-own-missions"],
			displayName: slug,
			isActive: true,
			createdAt: Date.now(),
		});
	});
}

async function fixture() {
	const t = createT();
	await mapping(t, "org-b", ["bob", "bea", "cal"]);
	await mapping(t, "org-c", ["bob"]);
	await t.run(async (ctx) => {
		await ctx.db.insert("memberWriterRoles", {
			roles: ["org:admin", "org:editor"],
			updatedAt: Date.now(),
		});
	});
	await seedOrgAgents(t, [
		["org-b", "bob"],
		["org-b", "bea"],
		["org-b", "cal"],
		["org-c", "bob"],
	]);
	await t.run(async (ctx) => {
		for (const slug of ["org-b", "org-c"]) {
			const agents = await ctx.db
				.query("agents")
				.withIndex("by_org", (q) => q.eq("orgSlug", slug))
				.collect();
			const row = await ctx.db
				.query("client_org_mapping")
				.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", slug))
				.first();
			if (row !== null) {
				await ctx.db.patch(row._id, { allowedAgentIds: agents.map((a) => a._id) });
			}
		}
	});
	return t;
}

const service = (t: T) => t.withIdentity({ subject: "test-service-account-user-id" } as Identity);
// A signed-in person of an organisation, with the org role the session carries.
const person = (t: T, role: string, slug = "org-b") =>
	t.withIdentity({
		subject: `p-${role}-${slug}`,
		organizationId: slug,
		org_id: testClerkOrgId(slug),
		org_role: role,
	} as Identity);

async function asAgent(t: T, slug: string, name: string) {
	const agentId = (await findAgentId(t, slug, name)) as Id<"agents">;
	return {
		callerOrchestrator: name,
		verifiedActor: { agentId, orgSlug: slug },
		verifiedOrg: { orgSlug: slug, orgId: testClerkOrgId(slug) },
	};
}

async function seedTask(
	t: T,
	o: {
		title: string;
		assignedTo?: string;
		createdBy?: string;
		org?: string;
		queueRank?: number;
		dependsOn?: Id<"tasks">[];
	},
): Promise<Id<"tasks">> {
	const org = o.org ?? "org-b";
	return await t.run((ctx) =>
		insertTaskRow(ctx, {
			title: o.title,
			assignedTo: o.assignedTo ?? "bob",
			createdBy: o.createdBy ?? "bea",
			priority: "medium",
			status: "todo",
			createdAt: Date.now(),
			updatedAt: Date.now(),
			orgId: org,
			clerkOrgId: testClerkOrgId(org),
			...(o.queueRank !== undefined ? { queueRank: o.queueRank } : {}),
			...(o.dependsOn !== undefined ? { dependsOn: o.dependsOn } : {}),
		}),
	);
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

async function rowOf(t: T, id: Id<"tasks">) {
	return await t.run((ctx) => ctx.db.get(id));
}

async function listCoordinator(t: T, slug: string, name: string) {
	const agentId = (await findAgentId(t, slug, name)) as Id<"agents">;
	await t.run(async (ctx) => {
		await ctx.db.insert("queue_coordinators", {
			clerkOrgId: testClerkOrgId(slug),
			agentId,
			createdAt: Date.now(),
		});
	});
}

const REASON = "urgent fix requested by the operator";

describe("D1 — a task that is not first in the ranked queue is refused", () => {
	test("rank 2 refused naming rank 1; nothing is written; rank 1 accepted", async () => {
		const t = await fixture();
		const first = await seedTask(t, { title: "first", queueRank: 1 });
		const second = await seedTask(t, { title: "second", queueRank: 2 });
		const bob = await asAgent(t, "org-b", "bob");

		const msg = await refusalOf(service(t).mutation(api.tasks.start, { taskId: second, ...bob }));
		expect(msg).toContain("QUEUE_ORDER_VIOLATION");
		expect(msg).toContain(first);
		expect((await rowOf(t, second))?.status).toBe("todo");

		await service(t).mutation(api.tasks.start, { taskId: first, ...bob });
		expect((await rowOf(t, first))?.status).toBe("in_progress");
	});

	test("an unranked task is refused while a ranked one is ready", async () => {
		const t = await fixture();
		const ranked = await seedTask(t, { title: "ranked", queueRank: 1 });
		const plain = await seedTask(t, { title: "plain" });
		const msg = await refusalOf(
			service(t).mutation(api.tasks.start, { taskId: plain, ...(await asAgent(t, "org-b", "bob")) }),
		);
		expect(msg).toContain("QUEUE_ORDER_VIOLATION");
		expect(msg).toContain(ranked);
	});
});

describe("D2 — no ranked task: behaviour unchanged", () => {
	test("any todo task of an unranked queue starts", async () => {
		const t = await fixture();
		await seedTask(t, { title: "a" });
		const b = await seedTask(t, { title: "b" });
		await service(t).mutation(api.tasks.start, { taskId: b, ...(await asAgent(t, "org-b", "bob")) });
		expect((await rowOf(t, b))?.status).toBe("in_progress");
	});
});

describe("D3 — a dependency-blocked task is skipped", () => {
	test("rank 1 blocked on an unfinished task: rank 2 starts, never forced to wait for rank 1", async () => {
		const t = await fixture();
		const prereq = await seedTask(t, { title: "prereq", assignedTo: "cal", createdBy: "cal" });
		await seedTask(t, { title: "blocked", queueRank: 1, dependsOn: [prereq] });
		const second = await seedTask(t, { title: "second", queueRank: 2 });
		await service(t).mutation(api.tasks.start, { taskId: second, ...(await asAgent(t, "org-b", "bob")) });
		expect((await rowOf(t, second))?.status).toBe("in_progress");
	});

	test("the blocked task itself keeps its DEPENDENCY_NOT_DONE refusal, not a queue refusal", async () => {
		const t = await fixture();
		const prereq = await seedTask(t, { title: "prereq", assignedTo: "cal", createdBy: "cal" });
		const blocked = await seedTask(t, { title: "blocked", queueRank: 1, dependsOn: [prereq] });
		const msg = await refusalOf(
			service(t).mutation(api.tasks.start, { taskId: blocked, ...(await asAgent(t, "org-b", "bob")) }),
		);
		expect(msg).toContain("DEPENDENCY_NOT_DONE");
		expect(msg).not.toContain("QUEUE_ORDER_VIOLATION");
	});
});

describe("D4 — the queue coordinator may start out of order with a reason", () => {
	test("a listed coordinator with a reason starts rank 2; the reason is stored on the task", async () => {
		const t = await fixture();
		await seedTask(t, { title: "first", queueRank: 1, createdBy: "cal" });
		const second = await seedTask(t, { title: "second", queueRank: 2, createdBy: "cal" });
		await listCoordinator(t, "org-b", "cal");
		await service(t).mutation(api.tasks.start, {
			taskId: second,
			outOfOrderReason: REASON,
			...(await asAgent(t, "org-b", "cal")),
		});
		const row = await rowOf(t, second);
		expect(row?.status).toBe("in_progress");
		expect((row as { outOfOrderReason?: string } | null)?.outOfOrderReason).toBe(REASON);
	});

	test("a listed coordinator WITHOUT a reason is refused with the violation", async () => {
		const t = await fixture();
		const first = await seedTask(t, { title: "first", queueRank: 1, createdBy: "cal" });
		const second = await seedTask(t, { title: "second", queueRank: 2, createdBy: "cal" });
		await listCoordinator(t, "org-b", "cal");
		const msg = await refusalOf(
			service(t).mutation(api.tasks.start, { taskId: second, ...(await asAgent(t, "org-b", "cal")) }),
		);
		expect(msg).toContain("QUEUE_ORDER_VIOLATION");
		expect(msg).toContain(first);
	});

	test("a reason shorter than 10 characters is refused even for a coordinator", async () => {
		const t = await fixture();
		await seedTask(t, { title: "first", queueRank: 1, createdBy: "cal" });
		const second = await seedTask(t, { title: "second", queueRank: 2, createdBy: "cal" });
		await listCoordinator(t, "org-b", "cal");
		const msg = await refusalOf(
			service(t).mutation(api.tasks.start, {
				taskId: second,
				outOfOrderReason: "too short",
				...(await asAgent(t, "org-b", "cal")),
			}),
		);
		expect(msg).toContain("QUEUE_ORDER_REASON_TOO_SHORT");
		expect((await rowOf(t, second))?.status).toBe("todo");
	});

	test("a non-coordinator passing a reason is refused RBAC_DENIED and nothing is written", async () => {
		const t = await fixture();
		await seedTask(t, { title: "first", queueRank: 1 });
		const second = await seedTask(t, { title: "second", queueRank: 2 });
		const msg = await refusalOf(
			service(t).mutation(api.tasks.start, {
				taskId: second,
				outOfOrderReason: REASON,
				...(await asAgent(t, "org-b", "bob")),
			}),
		);
		expect(msg).toContain("RBAC_DENIED");
		const row = await rowOf(t, second);
		expect(row?.status).toBe("todo");
		expect((row as { outOfOrderReason?: string } | null)?.outOfOrderReason).toBeUndefined();
	});

	test("a reason on an IN-ORDER start is not stored", async () => {
		const t = await fixture();
		const first = await seedTask(t, { title: "first", queueRank: 1, createdBy: "cal" });
		await listCoordinator(t, "org-b", "cal");
		await service(t).mutation(api.tasks.start, {
			taskId: first,
			outOfOrderReason: REASON,
			...(await asAgent(t, "org-b", "cal")),
		});
		expect(((await rowOf(t, first)) as { outOfOrderReason?: string } | null)?.outOfOrderReason).toBeUndefined();
	});
});

describe("D4 — the person door: only an org admin may start out of order", () => {
	test("an org:admin person with a reason starts rank 2; the reason is stored", async () => {
		const t = await fixture();
		await seedTask(t, { title: "first", queueRank: 1 });
		const second = await seedTask(t, { title: "second", queueRank: 2 });
		await person(t, "org:admin").mutation(api.tasks.start, {
			taskId: second,
			outOfOrderReason: REASON,
		});
		const row = await rowOf(t, second);
		expect(row?.status).toBe("in_progress");
		expect((row as { outOfOrderReason?: string } | null)?.outOfOrderReason).toBe(REASON);
	});

	test("a non-admin member person with a reason is refused RBAC_DENIED and nothing is written", async () => {
		const t = await fixture();
		await seedTask(t, { title: "first", queueRank: 1 });
		const second = await seedTask(t, { title: "second", queueRank: 2 });
		const msg = await refusalOf(
			person(t, "org:editor").mutation(api.tasks.start, {
				taskId: second,
				outOfOrderReason: REASON,
			}),
		);
		expect(msg).toContain("RBAC_DENIED");
		const row = await rowOf(t, second);
		expect(row?.status).toBe("todo");
		expect((row as { outOfOrderReason?: string } | null)?.outOfOrderReason).toBeUndefined();
	});

	test("a non-admin member person without a reason gets the violation", async () => {
		const t = await fixture();
		const first = await seedTask(t, { title: "first", queueRank: 1 });
		const second = await seedTask(t, { title: "second", queueRank: 2 });
		const msg = await refusalOf(person(t, "org:editor").mutation(api.tasks.start, { taskId: second }));
		expect(msg).toContain("QUEUE_ORDER_VIOLATION");
		expect(msg).toContain(first);
	});
});

describe("D2 — a queue above the scan cap", () => {
	async function bigQueue(t: T, firstRank: number | undefined) {
		const ids: Id<"tasks">[] = [];
		await t.run(async (ctx) => {
			for (let i = 0; i < 2001; i++) {
				ids.push(
					await insertTaskRow(ctx, {
						title: `bulk-${i}`,
						assignedTo: "bob",
						createdBy: "bea",
						priority: "low",
						status: "todo",
						createdAt: Date.now(),
						updatedAt: Date.now(),
						orgId: "org-b",
						clerkOrgId: testClerkOrgId("org-b"),
						...(i === 0 && firstRank !== undefined ? { queueRank: firstRank } : {}),
					}),
				);
			}
		});
		return ids;
	}

	test("more than 2000 unranked todo tasks: a start is accepted (unchanged behaviour)", async () => {
		const t = await fixture();
		const ids = await bigQueue(t, undefined);
		await service(t).mutation(api.tasks.start, { taskId: ids[5], ...(await asAgent(t, "org-b", "bob")) });
		expect((await rowOf(t, ids[5]))?.status).toBe("in_progress");
	});

	test("more than 2000 todo tasks with a ranked one in view: refused QUEUE_TOO_LARGE, never a silent pass", async () => {
		const t = await fixture();
		const ids = await bigQueue(t, 1);
		const msg = await refusalOf(
			service(t).mutation(api.tasks.start, { taskId: ids[5], ...(await asAgent(t, "org-b", "bob")) }),
		);
		expect(msg).toContain("QUEUE_TOO_LARGE");
		expect((await rowOf(t, ids[5]))?.status).toBe("todo");
	});
});

describe("cross-org — another organisation's coordinator row and queue never interact", () => {
	test("a coordinator row of org-c does not admit org-b's agent", async () => {
		const t = await fixture();
		await seedTask(t, { title: "first", queueRank: 1, createdBy: "cal" });
		const second = await seedTask(t, { title: "second", queueRank: 2, createdBy: "cal" });
		await listCoordinator(t, "org-c", "bob");
		const msg = await refusalOf(
			service(t).mutation(api.tasks.start, {
				taskId: second,
				outOfOrderReason: REASON,
				...(await asAgent(t, "org-b", "cal")),
			}),
		);
		expect(msg).toContain("RBAC_DENIED");
	});

	test("a ranked queue in org-c does not constrain a same-named assignee in org-b", async () => {
		const t = await fixture();
		await seedTask(t, { title: "c-first", queueRank: 1, org: "org-c" });
		const b = await seedTask(t, { title: "b-plain" });
		await service(t).mutation(api.tasks.start, { taskId: b, ...(await asAgent(t, "org-b", "bob")) });
		expect((await rowOf(t, b))?.status).toBe("in_progress");
	});
});
