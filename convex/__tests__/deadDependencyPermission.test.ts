/// <reference types="vite/client" />
//
// deadDependencyPermission.test.ts — task k173q0199m2ebwqxt3342ce5jh8mbsnh
// (answer to the REVISE on PR #1923, rule a-permission-fails-in-two-directions).
//
// `settleDependents` (convex/lib/dependents.ts) acts on OTHER tasks, and each one
// is gated by `canCancel(dep)` (dependents.ts:126) / `canUnlink(dep)`
// (dependents.ts:108). deadDependency.test.ts runs only under the fleet service
// account (the bypass identity), where those gates are never the deciding
// control: replacing both with `if (false && ...)` left the suite green.
//
// Every test here runs under a SCOPED identity of org-b, never the service
// account / master / "system":
//   * AGENT  = a member session of org-b presenting the per-agent credential of
//              bob / bea / cy (the credential decides who the caller IS; the
//              session is not master);
//   * EDITOR = a human member of org-b, role org:editor, no callerOrchestrator;
//   * ADMIN  = a human member of org-b, role org:admin, no callerOrchestrator.
// Both directions are pinned: foreign dependent -> refused, nothing changes;
// dependent the caller may touch -> served.
//
// DELETION PROBE: `if (false && !args.canCancel(dep))` or
// `if (false && !args.canUnlink(dep))` in convex/lib/dependents.ts turns the
// matching DENY tests red.

import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { actingWith, insertTaskRow, seedOrgAgents } from "../../tests/lib/seedFleetAgents";
import { api } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

const ORG = "org-b";
const makeT = () => convexTest(schema, modules);
type T = ReturnType<typeof makeT>;
type Identity = Parameters<T["withIdentity"]>[0];

const memberIdentity = (subject: string, role: string) =>
	({ subject, organizationId: ORG, org_id: testClerkOrgId(ORG), org_role: role }) as Identity;

async function fixture() {
	const t = makeT();
	await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: ORG,
			clerkOrgId: testClerkOrgId(ORG),
			allowedOrchestrators: ["bob", "bea", "cy"],
			scopes: ["view-own-tasks", "view-own-missions"],
			displayName: ORG,
			isActive: true,
			createdAt: Date.now(),
		});
		// The human path: org:editor and org:admin are writers, so a refusal of the
		// editor below is the dependents gate, never the writer-role gate.
		await ctx.db.insert("memberWriterRoles", {
			roles: ["org:admin", "org:editor"],
			updatedAt: Date.now(),
		});
	});
	const secrets = await seedOrgAgents(t, [
		[ORG, "bob"],
		[ORG, "bea"],
		[ORG, "cy"],
	]);
	await t.run(async (ctx) => {
		const agents = await ctx.db
			.query("agents")
			.withIndex("by_org", (q) => q.eq("orgSlug", ORG))
			.collect();
		const mapping = await ctx.db
			.query("client_org_mapping")
			.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", ORG))
			.first();
		if (mapping !== null) {
			await ctx.db.patch(mapping._id, { allowedAgentIds: agents.map((a) => a._id) });
		}
	});
	// AGENT: scoped member session; the credential of the named agent is attached.
	const agent = actingWith(
		t.withIdentity(memberIdentity("member-of-org-b", "org:editor")),
		(name) => secrets.get(`${ORG}/${name}`),
	);
	const editor = t.withIdentity(memberIdentity("user_editor", "org:editor"));
	const admin = t.withIdentity(memberIdentity("user_admin", "org:admin"));
	return { t, agent, editor, admin };
}

type Status = "todo" | "in_progress";
async function seed(
	t: T,
	o: { title: string; createdBy: string; assignedTo: string; status?: Status; dependsOn?: string[] },
): Promise<string> {
	const now = Date.now();
	return (await t.run((ctx) =>
		insertTaskRow(ctx, {
			title: o.title,
			createdBy: o.createdBy,
			assignedTo: o.assignedTo,
			priority: "medium",
			status: o.status ?? "todo",
			project: "vantage-peers",
			createdAt: now,
			updatedAt: now,
			orgId: ORG,
			clerkOrgId: testClerkOrgId(ORG),
			...(o.dependsOn !== undefined ? { dependsOn: o.dependsOn } : {}),
			...(o.status === "in_progress" ? { startedAt: now, workSegments: [{ start: now }] } : {}),
		}),
	)) as string;
}

const rows = (t: T, ids: string[]): Promise<Array<Doc<"tasks"> | null>> =>
	t.run((ctx) => Promise.all(ids.map((id) => ctx.db.get(id as Id<"tasks">))));

async function refusalOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		expect(e).toBeInstanceOf(ConvexError);
		const err = e as ConvexError<string>;
		return `${String(err.message)} ${JSON.stringify(err.data)}`;
	}
	throw new Error("expected a refusal, got a success");
}

type Caller = { mutation: (fn: never, args: never) => Promise<unknown> };
const update = (c: Caller, taskId: string, caller: string, extra: Record<string, unknown>) =>
	c.mutation(
		api.tasks.update as never,
		{
			taskId,
			callerOrchestrator: caller,
			status: "cancelled",
			cancelReason: "superseded by a new plan",
			...extra,
		} as never,
	);
const failTask = (c: Caller, taskId: string, caller: string | undefined, extra: Record<string, unknown>) =>
	c.mutation(
		api.tasks.failTask as never,
		{
			taskId,
			...(caller !== undefined ? { callerOrchestrator: caller } : {}),
			failureNote: "the upstream API was withdrawn",
			...extra,
		} as never,
	);

// Parent of the update tests: created by bob, so AGENT bob may cancel the parent
// itself (tasks.ts:2933-2940) — the dependents gate is the only thing in the way.
async function updateWorld(depOpts: { createdBy: string; assignedTo: string }) {
	const w = await fixture();
	const parent = await seed(w.t, { title: "parent", createdBy: "bob", assignedTo: "bob" });
	const dep = await seed(w.t, { title: "foreign dependent", ...depOpts, dependsOn: [parent] });
	return { ...w, parent, dep };
}

// Parent of the failTask tests: created by bea, ASSIGNED to bob and in progress,
// so AGENT bob may fail it as assignee; its right over a dependent is its own.
async function failWorld(depOpts: { createdBy: string; assignedTo: string }) {
	const w = await fixture();
	const parent = await seed(w.t, { title: "parent", createdBy: "bea", assignedTo: "bob", status: "in_progress" });
	const dep = await seed(w.t, { title: "foreign dependent", ...depOpts, dependsOn: [parent] });
	return { ...w, parent, dep };
}

describe("tasks:update cancel — dependents gate (tasks.ts:2948-2970 -> dependents.ts:126, :108)", () => {
	test("AGENT bob (creator of the parent, not of the dependent) + dependentsAction=cancel -> RBAC_DENIED naming the dependent; nothing changes [canCancel dependents.ts:126]", async () => {
		const { t, agent, parent, dep } = await updateWorld({ createdBy: "bea", assignedTo: "cy" });
		const before = await rows(t, [parent, dep]);
		const text = await refusalOf(update(agent, parent, "bob", { dependentsAction: "cancel" }));
		expect(text).toContain("RBAC_DENIED");
		expect(text).toContain(dep);
		expect(text).toContain("nothing was changed");
		expect(await rows(t, [parent, dep])).toEqual(before);
		expect(before[0]?.status).toBe("todo");
		expect(before[1]?.dependsOn).toEqual([parent]);
	});

	test("AGENT bob + dependentsAction=cancel on a dependent bob CREATED -> served (allow pole) [canCancel dependents.ts:126]", async () => {
		const { t, agent, parent, dep } = await updateWorld({ createdBy: "bob", assignedTo: "cy" });
		await update(agent, parent, "bob", { dependentsAction: "cancel" });
		const [p, d] = await rows(t, [parent, dep]);
		expect(p?.status).toBe("cancelled");
		expect(d?.status).toBe("cancelled");
	});

	test("AGENT bob + dependentsAction=unlink, dependent neither created by nor assigned to bob -> RBAC_DENIED naming it; nothing changes, including a sibling bob may edit [canUnlink dependents.ts:108]", async () => {
		const { t, agent, parent, dep } = await updateWorld({ createdBy: "bea", assignedTo: "cy" });
		const own = await seed(t, { title: "own dependent", createdBy: "bea", assignedTo: "bob", dependsOn: [parent] });
		const before = await rows(t, [parent, dep, own]);
		const text = await refusalOf(update(agent, parent, "bob", { dependentsAction: "unlink" }));
		expect(text).toContain("RBAC_DENIED");
		expect(text).toContain(dep);
		expect(text).toContain("nothing was changed");
		// All or nothing: the dependent bob IS assignee of keeps its dependency too.
		expect(await rows(t, [parent, dep, own])).toEqual(before);
		expect(before[1]?.dependsOn).toEqual([parent]);
		expect(before[2]?.dependsOn).toEqual([parent]);
	});

	test("AGENT bob + dependentsAction=unlink, bob is the ASSIGNEE of the dependent (created by bea) -> served: the parent id leaves its dependsOn [canUnlink dependents.ts:108, assignee branch tasks.ts:2966-2969]", async () => {
		const { t, agent, parent, dep } = await updateWorld({ createdBy: "bea", assignedTo: "bob" });
		await update(agent, parent, "bob", { dependentsAction: "unlink" });
		const [p, d] = await rows(t, [parent, dep]);
		expect(p?.status).toBe("cancelled");
		expect(d?.dependsOn).toEqual([]);
		expect(d?.status).toBe("todo");
	});

	test("AGENT bob + dependentsAction=cancel on a dependent bob only is ASSIGNEE of -> served: the assignee may cancel it directly, so it may retire it here [canCancel]", async () => {
		const { t, agent, parent, dep } = await updateWorld({ createdBy: "bea", assignedTo: "bob" });
		await update(agent, parent, "bob", { dependentsAction: "cancel" });
		const [p, d] = await rows(t, [parent, dep]);
		expect(p?.status).toBe("cancelled");
		expect(d?.status).toBe("cancelled");
		expect(d?.cancelledBy).toBe("bob");
		expect(d?.cancelledById).toBe(d?.assignedToId);
	});

	test("AGENT bob as ASSIGNEE of the parent: one dependent it holds and one foreign -> both actions RBAC_DENIED naming the foreign one, nothing written", async () => {
		const { t, agent } = await fixture();
		const parent = await seed(t, { title: "parent", createdBy: "bea", assignedTo: "bob" });
		const held = await seed(t, { title: "held", createdBy: "bea", assignedTo: "bob", dependsOn: [parent] });
		const foreign = await seed(t, { title: "foreign", createdBy: "bea", assignedTo: "cy", dependsOn: [parent] });
		const before = await rows(t, [parent, held, foreign]);
		for (const dependentsAction of ["cancel", "unlink"]) {
			const text = await refusalOf(update(agent, parent, "bob", { dependentsAction }));
			expect(text).toContain("RBAC_DENIED");
			expect(text).toContain(foreign);
			expect(await rows(t, [parent, held, foreign])).toEqual(before);
		}
	});

	test("AGENT bob + dependentsAction=cancel on a dependent assigned to bob by NAME only (assignedToId unset) -> RBAC_DENIED; nothing changes", async () => {
		const { t, agent, parent, dep } = await updateWorld({ createdBy: "bea", assignedTo: "bob" });
		await t.run((ctx) => ctx.db.patch(dep as Id<"tasks">, { assignedToId: undefined }));
		const before = await rows(t, [parent, dep]);
		const text = await refusalOf(update(agent, parent, "bob", { dependentsAction: "cancel" }));
		expect(text).toContain("RBAC_DENIED");
		expect(await rows(t, [parent, dep])).toEqual(before);
	});
});

describe("tasks:failTask — dependents gate (tasks.ts:4455-4480 -> dependents.ts:126, :108)", () => {
	test("AGENT bob (assignee of the parent, not creator of the dependent) + dependentsAction=cancel -> RBAC_DENIED naming the dependent; nothing changes [canCancel dependents.ts:126]", async () => {
		const { t, agent, parent, dep } = await failWorld({ createdBy: "bea", assignedTo: "cy" });
		const before = await rows(t, [parent, dep]);
		const text = await refusalOf(failTask(agent, parent, "bob", { dependentsAction: "cancel" }));
		expect(text).toContain("RBAC_DENIED");
		expect(text).toContain(dep);
		expect(text).toContain("nothing was changed");
		expect(await rows(t, [parent, dep])).toEqual(before);
		expect(before[0]?.status).toBe("in_progress");
	});

	test("AGENT bob + dependentsAction=unlink, dependent neither created by nor assigned to bob -> RBAC_DENIED; nothing changes [canUnlink dependents.ts:108]", async () => {
		const { t, agent, parent, dep } = await failWorld({ createdBy: "bea", assignedTo: "cy" });
		const before = await rows(t, [parent, dep]);
		const text = await refusalOf(failTask(agent, parent, "bob", { dependentsAction: "unlink" }));
		expect(text).toContain("RBAC_DENIED");
		expect(text).toContain(dep);
		expect(await rows(t, [parent, dep])).toEqual(before);
		expect(before[1]?.dependsOn).toEqual([parent]);
	});

	test("AGENT bob + dependentsAction=unlink, bob is the ASSIGNEE of the dependent -> served (allow pole) [canUnlink dependents.ts:108, assignee branch tasks.ts:4477-4479]", async () => {
		const { t, agent, parent, dep } = await failWorld({ createdBy: "bea", assignedTo: "bob" });
		await failTask(agent, parent, "bob", { dependentsAction: "unlink" });
		const [p, d] = await rows(t, [parent, dep]);
		expect(p?.status).toBe("failed");
		expect(d?.dependsOn).toEqual([]);
	});

	test("AGENT bob + dependentsAction=cancel, bob is the ASSIGNEE of the dependent -> served (same rule as update_task) [canCancel]", async () => {
		const { t, agent, parent, dep } = await failWorld({ createdBy: "bea", assignedTo: "bob" });
		await failTask(agent, parent, "bob", { dependentsAction: "cancel" });
		const [p, d] = await rows(t, [parent, dep]);
		expect(p?.status).toBe("failed");
		expect(d?.status).toBe("cancelled");
	});

	test("EDITOR (human member org:editor, no callerOrchestrator) + cancel -> RBAC_DENIED naming the dependent; nothing changes [failerIsAdmin false, tasks.ts:4457-4465]", async () => {
		const { t, editor, parent, dep } = await failWorld({ createdBy: "bea", assignedTo: "bob" });
		const before = await rows(t, [parent, dep]);
		const text = await refusalOf(failTask(editor, parent, undefined, { dependentsAction: "cancel" }));
		expect(text).toContain("RBAC_DENIED");
		expect(text).toContain(dep);
		expect(await rows(t, [parent, dep])).toEqual(before);
	});

	test("EDITOR (human member org:editor) + unlink -> RBAC_DENIED naming the dependent; nothing changes [canUnlink dependents.ts:108]", async () => {
		const { t, editor, parent, dep } = await failWorld({ createdBy: "bea", assignedTo: "bob" });
		const before = await rows(t, [parent, dep]);
		const text = await refusalOf(failTask(editor, parent, undefined, { dependentsAction: "unlink" }));
		expect(text).toContain("RBAC_DENIED");
		expect(text).toContain(dep);
		expect(await rows(t, [parent, dep])).toEqual(before);
	});

	test("ADMIN (human member org:admin) + cancel -> served (allow pole): parent failed, dependent cancelled [failerIsAdmin true, tasks.ts:4457-4465]", async () => {
		const { t, admin, parent, dep } = await failWorld({ createdBy: "bea", assignedTo: "bob" });
		await failTask(admin, parent, undefined, { dependentsAction: "cancel" });
		const [p, d] = await rows(t, [parent, dep]);
		expect(p?.status).toBe("failed");
		expect(d?.status).toBe("cancelled");
	});
});
