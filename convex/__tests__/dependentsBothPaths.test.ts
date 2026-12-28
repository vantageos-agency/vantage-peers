/// <reference types="vite/client" />
// One table of cases, run against BOTH dependents lookups: the fallback (no edge
// completion marker) and the edge table (marker set). Same input, same result and
// same refusal. Also the organisation rule of a dead dependency and of a master's
// named tenant. Task k17bqmh6a4b6nw0rzab50tf98x8fyepa.

import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { actingWith, seedOrgAgents } from "../../tests/lib/seedFleetAgents";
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

const OPERATOR_SLUG = "fleet-operator";
const CLIENT_SLUG = "acme";
const OPERATOR = testClerkOrgId(OPERATOR_SLUG);
const CLIENT = testClerkOrgId(CLIENT_SLUG);
const OTHER = testClerkOrgId("other-acme");

type Stamp = { orgId?: string; clerkOrgId?: string };

// unlink schedules the edge reconcile: each run drains it before it returns.
beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

async function seedWorld() {
	const t = convexTest(schema, modules);
	await t.run(async (ctx) => {
		for (const [slug, clerkOrgId, name, orgKind] of [
			[OPERATOR_SLUG, OPERATOR, "opal", "operator"],
			[CLIENT_SLUG, CLIENT, "noe", undefined],
		] as const) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId,
				allowedOrchestrators: [name],
				scopes: ["view-own-tasks", "view-own-missions"],
				displayName: slug,
				isActive: true,
				createdAt: 1,
				...(orgKind !== undefined ? { orgKind } : {}),
			});
		}
	});
	const secrets = await seedOrgAgents(t, [
		[CLIENT_SLUG, "noe"],
		[OPERATOR_SLUG, "opal"],
	]);
	const agents = await t.run(async (ctx) =>
		Object.fromEntries(
			(await ctx.db.query("agents").collect()).map((a) => [a.name, a._id]),
		),
	);
	return { t, secrets, agents };
}
type World = Awaited<ReturnType<typeof seedWorld>>;

const put = (w: World, title: string, extra: Record<string, unknown> = {}) =>
	w.t.run((ctx) =>
		ctx.db.insert("tasks", {
			title,
			assignedTo: "nobody",
			createdBy: "nobody",
			priority: "medium",
			status: "todo",
			createdAt: 1,
			updatedAt: 1,
			...extra,
		} as never),
	) as Promise<Id<"tasks">>;

const CLIENT_PARENT: Stamp = { orgId: CLIENT_SLUG, clerkOrgId: CLIENT };
const FLEET_PARENT: Stamp = {};
const SLUG_ONLY_PARENT: Stamp = { orgId: OPERATOR_SLUG };
const OPERATOR_PARENT: Stamp = { orgId: OPERATOR_SLUG, clerkOrgId: OPERATOR };

type Case = {
	name: string;
	parent: Stamp;
	child: Stamp;
	/** Does the parent's close see this dependent? */
	listed: boolean;
	/** Is the dependent the client agent's own row? */
	own?: boolean;
};

const CASES: Case[] = [
	{
		name: "client parent, same ID under an old slug",
		parent: CLIENT_PARENT,
		child: { orgId: "acme-before", clerkOrgId: CLIENT },
		listed: true,
		own: true,
	},
	{
		name: "client parent, same slug under another ID",
		parent: CLIENT_PARENT,
		child: { orgId: CLIENT_SLUG, clerkOrgId: OTHER },
		listed: false,
	},
	{
		name: "client parent, no-ID dependent",
		parent: CLIENT_PARENT,
		child: {},
		listed: true,
	},
	{
		name: "client parent, slug-only dependent",
		parent: CLIENT_PARENT,
		child: { orgId: CLIENT_SLUG },
		listed: true,
	},
	{
		name: "client parent, operator dependent",
		parent: CLIENT_PARENT,
		child: { orgId: OPERATOR_SLUG, clerkOrgId: OPERATOR },
		listed: false,
	},
	{
		name: "no-ID parent, no-ID dependent",
		parent: FLEET_PARENT,
		child: {},
		listed: true,
	},
	{
		name: "no-ID parent, operator dependent",
		parent: FLEET_PARENT,
		child: { orgId: OPERATOR_SLUG, clerkOrgId: OPERATOR },
		listed: true,
	},
	{
		name: "no-ID parent, client dependent",
		parent: FLEET_PARENT,
		child: CLIENT_PARENT,
		listed: false,
	},
	{
		name: "slug-only parent, operator dependent",
		parent: SLUG_ONLY_PARENT,
		child: { orgId: OPERATOR_SLUG, clerkOrgId: OPERATOR },
		listed: true,
	},
	{
		name: "slug-only parent, client dependent",
		parent: SLUG_ONLY_PARENT,
		child: CLIENT_PARENT,
		listed: false,
	},
	{
		name: "operator parent, no-ID dependent",
		parent: OPERATOR_PARENT,
		child: {},
		listed: true,
	},
];

type Action = "cancel" | "unlink" | undefined;
const ACTIONS: Action[] = [undefined, "cancel", "unlink"];
type Caller = "fleet" | "client";

async function run(
	c: Case,
	caller: Caller,
	action: Action,
	path: "fallback" | "edges",
) {
	const w = await seedWorld();
	const parent = await put(w, "parent", {
		...c.parent,
		createdById: w.agents.noe,
	});
	const child = await put(w, "child wording", {
		...c.child,
		dependsOn: [parent],
		...(c.own ? { createdById: w.agents.noe } : {}),
	});
	await w.t.run((ctx) =>
		ctx.db.insert("task_dependency_edges", {
			parentId: parent,
			childId: child,
		}),
	);
	if (path === "edges") {
		await w.t.mutation(internal.migrations.dependencyEdges.markComplete, {});
	}
	const who =
		caller === "fleet"
			? w.t.withIdentity({ subject: "test-service-account-user-id" })
			: actingWith(
					w.t.withIdentity({
						subject: "member-of-acme",
						organizationId: CLIENT_SLUG,
						org_id: CLIENT,
						org_role: "org:editor",
					} as never),
					(name) => w.secrets.get(`${CLIENT_SLUG}/${name}`),
				);
	let refusal = "";
	try {
		await who.mutation(api.tasks.update, {
			taskId: parent,
			callerOrchestrator: caller === "fleet" ? "system" : "noe",
			status: "cancelled",
			cancelReason: "superseded by a new plan",
			...(action !== undefined ? { dependentsAction: action } : {}),
		} as never);
	} catch (error) {
		expect(error).toBeInstanceOf(ConvexError);
		refusal = String((error as ConvexError<string>).data)
			.replaceAll(parent, "PARENT")
			.replaceAll(child, "CHILD");
	}
	await w.t.finishAllScheduledFunctions(vi.runAllTimers);
	const after = await w.t.run(async (ctx) => ({
		parent: await ctx.db.get(parent),
		child: await ctx.db.get(child),
	}));
	return {
		refusal,
		parentStatus: after.parent?.status,
		childStatus: after.child?.status,
		childStillDepends: after.child?.dependsOn?.includes(parent),
	};
}

const rows = CASES.flatMap((c) =>
	(c.parent === CLIENT_PARENT
		? (["fleet", "client"] as const)
		: (["fleet"] as const)
	).flatMap((caller) =>
		ACTIONS.map(
			(action) =>
				[
					`${c.name} / ${caller} / ${action ?? "no action"}`,
					c,
					caller,
					action,
				] as const,
		),
	),
);

describe("fallback and edge lookups answer the same", () => {
	test.each(rows)("%s", async (_name, c, caller, action) => {
		const fallback = await run(c, caller, action, "fallback");
		const edges = await run(c, caller, action, "edges");
		expect(edges).toEqual(fallback);

		const untouched = {
			parentStatus: "todo",
			childStatus: "todo",
			childStillDepends: true,
		};
		if (!c.listed) {
			expect(fallback).toEqual({
				...untouched,
				refusal: "",
				parentStatus: "cancelled",
			});
		} else if (action === undefined) {
			expect(fallback).toMatchObject(untouched);
			expect(fallback.refusal).toContain("DEPENDENTS_REQUIRE_DECISION");
		} else if (caller === "client" && !c.own) {
			expect(fallback).toMatchObject(untouched);
			expect(fallback.refusal).toContain("RBAC_DENIED");
			expect(fallback.refusal).not.toContain("child wording");
		} else {
			expect(fallback).toEqual({
				refusal: "",
				parentStatus: "cancelled",
				childStatus: action === "cancel" ? "cancelled" : "todo",
				childStillDepends: action === "cancel",
			});
		}
	});
});

describe("a dead dependency is judged by organisation ID", () => {
	const deadOf = async (task: Stamp, dep: Stamp) => {
		const w = await seedWorld();
		const depId = await put(w, "dep", { ...dep, status: "cancelled" });
		const taskId = await put(w, "waits", { ...task, dependsOn: [depId] });
		const page = await w.t.query(
			internal.migrations.deadDependencies.inventory,
			{
				status: "todo",
				numItems: 50,
			},
		);
		return page.entries.find((e) => e.taskId === taskId)?.deadDependencies[0]
			?.status;
	};

	test.each<[string, Stamp, Stamp, "cancelled" | "missing"]>([
		[
			"same ID under two slugs",
			CLIENT_PARENT,
			{ orgId: "acme-before", clerkOrgId: CLIENT },
			"cancelled",
		],
		[
			"same slug under two IDs",
			CLIENT_PARENT,
			{ orgId: CLIENT_SLUG, clerkOrgId: OTHER },
			"missing",
		],
		[
			"no-ID task, slug-only dependency",
			FLEET_PARENT,
			{ orgId: "somewhere" },
			"cancelled",
		],
		[
			"operator task, slug-only dependency",
			OPERATOR_PARENT,
			{ orgId: "somewhere" },
			"cancelled",
		],
		["client task, no-ID dependency", CLIENT_PARENT, {}, "missing"],
	])("%s", async (_name, task, dep, expected) => {
		expect(await deadOf(task, dep)).toBe(expected);
	});
});

describe("a master that names a tenant reads that organisation's tasks by ID", () => {
	test("renamed slug, same ID: read; same slug, other ID: not read", async () => {
		const w = await seedWorld();
		const holder = { assignedToId: w.agents.opal };
		const dead = async (stamp: Stamp) => {
			const depId = await put(w, "dep", { ...stamp, status: "cancelled" });
			return await put(w, "waits", { ...stamp, ...holder, dependsOn: [depId] });
		};
		const renamed = await dead({ orgId: "acme-before", clerkOrgId: CLIENT });
		await dead({ orgId: CLIENT_SLUG, clerkOrgId: OTHER });
		const admin = w.t.withIdentity({
			subject: "operator-admin-user",
			organizationId: OPERATOR_SLUG,
			organizationSlug: OPERATOR_SLUG,
			org_id: OPERATOR,
			org_role: "org:admin",
		} as never);
		const r = await admin.query(api.messages.checkNewMessagesEnvelope, {
			recipient: "opal",
			tenantId: CLIENT_SLUG,
		});
		expect(r.deadDependencies?.entries.map((e) => e.taskId)).toEqual([renamed]);
	});
});
