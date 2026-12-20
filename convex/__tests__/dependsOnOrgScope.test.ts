/// <reference types="vite/client" />
// allow-missing-refs: new test file created by the specialist
/**
 * `dependsOn` is bound to the task's own organisation on EVERY door that
 * stores or reads it (task k174jdcxhzghg14rhbmz7wfrn18mbcjb).
 *
 * Before: `tasks:update` copied a `dependsOn` REPLACEMENT into the patch raw and
 * `tasks:create` inserted it raw; `tasks:start` then read each dependency with
 * `ctx.db.get` and returned its title and status inside DEPENDENCY_NOT_DONE. A
 * member of org A that stored an org-B task id read that row's title and status.
 *
 * Poles:
 *   (Q1) update replace: a foreign id is refused exactly like a deleted id
 *        (DEPENDENCY_NOT_FOUND, data byte-equal once the id is masked), nothing
 *        stored; and start never shows the foreign row
 *   (D2) create: same rule, under an agent credential the create door accepts
 *   (D3) start on a LEGACY row that already holds a cross-org dependsOn: the
 *        foreign row is reported as a missing one (not a blocker), never its
 *        title or status
 *   PASS: a same-org dependency is accepted by update and create, and a
 *        same-org unfinished one still blocks start with its title.
 *
 * Real material (read by mcp get_task on 2026-12-18, org rows of prod
 * client_org_mapping): org B is cgt-alsachimie.
 * // no-real-material: no cross-org dependsOn has been observed in prod; the
 * foreign pole is constructed from Minos's measured probe (k174jdcxhzghg14rhbmz7wfrn18mbcjb).
 */

import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { actingWith, insertTaskRow, mintAgentSecret } from "../../tests/lib/seedFleetAgents";
import { api } from "../_generated/api";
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

const ORG_A = "perello-consulting-1782214787064836324";
const ORG_A_ID = "org_3KYafIi9dUpaF1VDuzYiH8hdnNY";
const ORG_B = "cgt-alsachimie";
const ORG_B_ID = "org_3KYaeqzKNtVLDJQkuUnJQknXBvw";
const SECRET_TITLE = "ZQ-FOREIGN-ROW-7741";

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;

async function setup() {
	const t = createT();
	await t.run(async (ctx) => {
		for (const [slug, id] of [
			[ORG_A, ORG_A_ID],
			[ORG_B, ORG_B_ID],
		] as const) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: id,
				allowedOrchestrators: ["sigma", "pi"],
				scopes: ["view-own-tasks"],
				displayName: slug,
				isActive: true,
				createdAt: Date.now(),
			});
			for (const name of ["sigma", "pi"]) {
				await ctx.db.insert("agents", {
					orgSlug: slug,
					clerkOrgId: id,
					name,
					normalizedName: name,
					isActive: true,
					createdAt: 1,
				});
			}
		}
		await ctx.db.insert("memberWriterRoles", {
			roles: ["org:admin", "org:editor"],
			updatedAt: Date.now(),
		});
	});
	const secret = await mintAgentSecret(t as never, ORG_A, "sigma", ORG_A_ID);
	const member = t.withIdentity({
		subject: "user_memberA",
		organizationSlug: ORG_A,
		org_id: ORG_A_ID,
		org_role: "org:editor",
	} as Parameters<T["withIdentity"]>[0]);
	return { t, a: actingWith(member, secret) as typeof member };
}

async function seed(
	t: T,
	org: "A" | "B",
	over: Record<string, unknown> = {},
): Promise<Id<"tasks">> {
	return await t.run(async (ctx) =>
		insertTaskRow(ctx, {
			title: "seed",
			assignedTo: "sigma",
			createdBy: "sigma",
			priority: "medium",
			status: "todo",
			createdAt: Date.now(),
			updatedAt: Date.now(),
			orgId: org === "A" ? ORG_A : ORG_B,
			clerkOrgId: org === "A" ? ORG_A_ID : ORG_B_ID,
			...over,
		}),
	);
}

async function errorOf(p: Promise<unknown>): Promise<string> {
	const e = await p.then(
		() => null,
		(x: unknown) => x,
	);
	expect(e).toBeInstanceOf(ConvexError);
	return String((e as ConvexError<string>).data);
}

const mask = (s: string, id: string) => s.split(id).join("<ID>");
const depsOf = async (t: T, id: Id<"tasks">) =>
	(await t.run(async (ctx) => ctx.db.get(id)))?.dependsOn ?? [];

describe("tasks:update dependsOn REPLACE is bound to the task's organisation", () => {
	test("(Q1) a foreign id is refused as a deleted id is: DEPENDENCY_NOT_FOUND, byte-equal masked, nothing stored", async () => {
		const { t, a } = await setup();
		const task = await seed(t, "A");
		const foreign = await seed(t, "B", { title: SECRET_TITLE });
		const deleted = await seed(t, "A");
		await t.run(async (ctx) => ctx.db.delete(deleted));

		const foreignErr = await errorOf(
			a.mutation(api.tasks.update, { taskId: task, dependsOn: [foreign], callerOrchestrator: "sigma" }),
		);
		const deletedErr = await errorOf(
			a.mutation(api.tasks.update, { taskId: task, dependsOn: [deleted], callerOrchestrator: "sigma" }),
		);
		expect(foreignErr).toContain("DEPENDENCY_NOT_FOUND");
		expect(foreignErr).not.toContain(SECRET_TITLE);
		expect(mask(foreignErr, foreign)).toBe(mask(deletedErr, deleted));
		expect(await depsOf(t, task)).toEqual([]);
	});

	test("(Q1) start never returns the foreign row after the refused replace", async () => {
		const { t, a } = await setup();
		const task = await seed(t, "A");
		const foreign = await seed(t, "B", { title: SECRET_TITLE, status: "in_progress" });
		await a
			.mutation(api.tasks.update, { taskId: task, dependsOn: [foreign], callerOrchestrator: "sigma" })
			.catch(() => null);
		const started = await a
			.mutation(api.tasks.start, { taskId: task, callerOrchestrator: "sigma" })
			.then(
				() => "started",
				(e: unknown) => String((e as ConvexError<string>).data),
			);
		expect(started).not.toContain(SECRET_TITLE);
		expect(started).not.toContain("DEPENDENCY_NOT_DONE");
	});

	test("PASS: a same-org dependency is accepted and stored", async () => {
		const { t, a } = await setup();
		const task = await seed(t, "A");
		const dep = await seed(t, "A");
		await a.mutation(api.tasks.update, { taskId: task, dependsOn: [dep], callerOrchestrator: "sigma" });
		expect(await depsOf(t, task)).toEqual([dep]);
	});
});

describe("tasks:create dependsOn is bound to the new task's organisation", () => {
	const createArgs = (dependsOn: Id<"tasks">[]) => ({
		project: "test-project",
		title: "created",
		assignedTo: "sigma",
		priority: "medium" as const,
		status: "todo" as const,
		createdBy: "sigma",
		dependsOn,
	});

	test("(D2) a foreign id is refused as a deleted id is, byte-equal masked, no row written", async () => {
		const { t, a } = await setup();
		const foreign = await seed(t, "B", { title: SECRET_TITLE });
		const deleted = await seed(t, "A");
		await t.run(async (ctx) => ctx.db.delete(deleted));
		const before = await t.run(async (ctx) => (await ctx.db.query("tasks").collect()).length);

		const foreignErr = await errorOf(a.mutation(api.tasks.create, createArgs([foreign])));
		const deletedErr = await errorOf(a.mutation(api.tasks.create, createArgs([deleted])));
		expect(foreignErr).toContain("DEPENDENCY_NOT_FOUND");
		expect(foreignErr).not.toContain(SECRET_TITLE);
		expect(mask(foreignErr, foreign)).toBe(mask(deletedErr, deleted));
		expect(await t.run(async (ctx) => (await ctx.db.query("tasks").collect()).length)).toBe(before);
	});

	test("PASS: a same-org dependency is accepted and stored", async () => {
		const { t, a } = await setup();
		const dep = await seed(t, "A");
		const id = (await a.mutation(api.tasks.create, createArgs([dep]))) as Id<"tasks">;
		expect(await depsOf(t, id)).toEqual([dep]);
	});
});

describe("tasks:start never shows a foreign dependency", () => {
	test("(D3) a LEGACY cross-org dependsOn: no title, no status; read as a missing one", async () => {
		const { t, a } = await setup();
		const foreign = await seed(t, "B", { title: SECRET_TITLE, status: "in_progress" });
		const missing = await seed(t, "A");
		await t.run(async (ctx) => ctx.db.delete(missing));
		const withForeign = await seed(t, "A", { dependsOn: [foreign] });
		const withMissing = await seed(t, "A", { dependsOn: [missing] });

		const outcome = async (id: Id<"tasks">) =>
			await a.mutation(api.tasks.start, { taskId: id, callerOrchestrator: "sigma" }).then(
				() => "started",
				(e: unknown) => String((e as ConvexError<string>).data),
			);
		const foreignOutcome = await outcome(withForeign);
		expect(foreignOutcome).not.toContain(SECRET_TITLE);
		expect(foreignOutcome).not.toContain("in_progress");
		// A foreign row and a missing one produce the same outcome.
		await t.run(async (ctx) => ctx.db.patch(withForeign, { status: "todo" }));
		expect(await outcome(withMissing)).toBe(foreignOutcome);
	});

	test("(D3) mixed legacy list: only the same-org blocker is named", async () => {
		const { t, a } = await setup();
		const foreign = await seed(t, "B", { title: SECRET_TITLE, status: "todo" });
		const own = await seed(t, "A", { title: "own blocker", status: "todo" });
		const task = await seed(t, "A", { dependsOn: [foreign, own] });
		const err = await errorOf(a.mutation(api.tasks.start, { taskId: task, callerOrchestrator: "sigma" }));
		expect(err).toContain("DEPENDENCY_NOT_DONE");
		expect(err).toContain("own blocker");
		expect(err).toContain("1 dependency(ies)");
		expect(err).not.toContain(SECRET_TITLE);
		expect(err).not.toContain(foreign);
	});
});

describe("tasks:nextForAssignee never lets a foreign dependency's status decide readiness", () => {
	test("(D4) a LEGACY cross-org dependsOn that is done reads as a missing one: the task is skipped", async () => {
		const { t, a } = await setup();
		const foreignDone = await seed(t, "B", { title: SECRET_TITLE, status: "done" });
		await seed(t, "A", { dependsOn: [foreignDone] });
		const withForeign = await a.query(api.tasks.nextForAssignee, { assignedTo: "sigma" });
		// A done foreign row must not make the task ready: a missing dependency is not done.
		expect(withForeign.found).toBe(false);
	});

	test("PASS: a done same-org dependency makes the task ready", async () => {
		const { t, a } = await setup();
		const dep = await seed(t, "A", { status: "done" });
		await seed(t, "A", { dependsOn: [dep], title: "ready" });
		const r = await a.query(api.tasks.nextForAssignee, { assignedTo: "sigma" });
		expect(r.found).toBe(true);
	});
});
