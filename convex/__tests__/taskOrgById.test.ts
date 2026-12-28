/// <reference types="vite/client" />
// A task belongs to an organisation by its permanent ID (`clerkOrgId`), never by
// its slug (`orgId`). Task k17bqmh6a4b6nw0rzab50tf98x8fyepa. Ruling: the operator
// organisation and the fleet read a task that has no organisation ID; a client
// organisation never does.

import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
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

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;

// Each organisation is keyed here by what it IS; its slug can differ per seed.
const OPERATOR = testClerkOrgId("fleet-operator");
const CLIENT = testClerkOrgId("acme");
const OTHER = testClerkOrgId("other-acme");
const NEW_SLUG = "acme-renamed";
const OLD_SLUG = "acme";

const svc = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" });

type Agent = { id: Id<"agents">; slug: string };

async function seedWorld() {
	const t = createT();
	const agents = await t.run(async (ctx) => {
		const org = async (
			slug: string,
			clerkOrgId: string,
			name: string,
			kind?: "operator",
		): Promise<Agent> => {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId,
				allowedOrchestrators: [name],
				scopes: ["view-own-tasks", "view-own-missions"],
				displayName: slug,
				isActive: true,
				createdAt: 1,
				...(kind !== undefined ? { orgKind: kind } : {}),
			});
			const id = await ctx.db.insert("agents", {
				orgSlug: slug,
				clerkOrgId,
				name,
				normalizedName: name,
				isActive: true,
				createdAt: 1,
			});
			return { id, slug };
		};
		return {
			operator: await org("fleet-operator", OPERATOR, "opal", "operator"),
			// The client's slug was renamed: its rows still carry OLD_SLUG.
			client: await org(NEW_SLUG, CLIENT, "noe"),
		};
	});
	return { t, ...agents };
}

type TaskSeed = {
	title: string;
	holder?: Agent;
	creator?: Agent;
	status?: "todo" | "blocked" | "cancelled";
	orgId?: string;
	clerkOrgId?: string;
	dependsOn?: Id<"tasks">[];
	blockedOn?: Id<"tasks">;
};

const put = (t: T, s: TaskSeed): Promise<Id<"tasks">> =>
	t.run((ctx) =>
		ctx.db.insert("tasks", {
			title: s.title,
			assignedTo: "holder",
			...(s.holder !== undefined ? { assignedToId: s.holder.id } : {}),
			createdBy: "creator",
			...(s.creator !== undefined ? { createdById: s.creator.id } : {}),
			priority: "medium" as const,
			status: s.status ?? "todo",
			createdAt: 1,
			updatedAt: 1,
			...(s.orgId !== undefined ? { orgId: s.orgId } : {}),
			...(s.clerkOrgId !== undefined ? { clerkOrgId: s.clerkOrgId } : {}),
			...(s.dependsOn !== undefined ? { dependsOn: s.dependsOn } : {}),
			...(s.blockedOn !== undefined ? { blockedOnTaskId: s.blockedOn } : {}),
		}),
	);

/** A todo task that can never start: it shows in `deadDependencies` when visible. */
async function putFrozen(t: T, s: TaskSeed): Promise<Id<"tasks">> {
	const dead = await put(t, {
		title: `${s.title} (dep)`,
		status: "cancelled",
		orgId: s.orgId,
		clerkOrgId: s.clerkOrgId,
	});
	return await put(t, { ...s, dependsOn: [dead] });
}

const frozenSeenBy = async (t: T, who: Agent, clerkSlug = who.slug) => {
	const r = await svc(t).query(api.messages.checkNewMessagesEnvelope, {
		verifiedActor: { agentId: who.id, orgSlug: clerkSlug },
	});
	return (r.deadDependencies?.entries ?? []).map((e) => e.taskId).sort();
};

const waitersSeenBy = async (t: T, who: Agent) => {
	const r = await svc(t).query(api.tasks.listBlockedOnMe, {
		verifiedActor: { agentId: who.id, orgSlug: who.slug },
	});
	return r.entries.map((e) => e.blockedTaskId).sort();
};

describe("who reads a task: the permanent organisation ID decides", () => {
	test("a client does not read a task with no organisation ID, held or waiting", async () => {
		const w = await seedWorld();
		await putFrozen(w.t, {
			title: "unstamped, client slug",
			holder: w.client,
			orgId: NEW_SLUG,
		});
		const target = await put(w.t, {
			title: "mine",
			holder: w.client,
			orgId: NEW_SLUG,
			clerkOrgId: CLIENT,
		});
		await put(w.t, {
			title: "unstamped waiter",
			status: "blocked",
			orgId: NEW_SLUG,
			blockedOn: target,
		});
		expect(await frozenSeenBy(w.t, w.client)).toEqual([]);
		expect(await waitersSeenBy(w.t, w.client)).toEqual([]);
	});

	test("the operator reads a task with no organisation ID, whatever slug it carries", async () => {
		const w = await seedWorld();
		const bare = await putFrozen(w.t, { title: "bare", holder: w.operator });
		const slugOnly = await putFrozen(w.t, {
			title: "slug only",
			holder: w.operator,
			orgId: "a-former-operator-slug",
		});
		const created = await putFrozen(w.t, {
			title: "created, held by nobody",
			creator: w.operator,
		});
		expect(await frozenSeenBy(w.t, w.operator)).toEqual(
			[bare, slugOnly, created].sort(),
		);
	});

	test("the fleet service account reads a task with no organisation ID", async () => {
		const w = await seedWorld();
		const slugOnly = await putFrozen(w.t, {
			title: "slug only",
			holder: w.operator,
			orgId: OLD_SLUG,
		});
		const r = await svc(w.t).query(api.messages.checkNewMessagesEnvelope, {
			recipient: "opal",
		});
		expect(r.deadDependencies?.entries.map((e) => e.taskId)).toEqual([
			slugOnly,
		]);
	});

	test("a renamed slug, same ID: still read (held, created, waiting)", async () => {
		const w = await seedWorld();
		const held = await putFrozen(w.t, {
			title: "held",
			holder: w.client,
			orgId: OLD_SLUG,
			clerkOrgId: CLIENT,
		});
		const created = await putFrozen(w.t, {
			title: "created",
			creator: w.client,
			orgId: OLD_SLUG,
			clerkOrgId: CLIENT,
		});
		const waiter = await put(w.t, {
			title: "waiter",
			status: "blocked",
			orgId: OLD_SLUG,
			clerkOrgId: CLIENT,
			blockedOn: held,
		});
		expect(await frozenSeenBy(w.t, w.client)).toEqual([held, created].sort());
		expect(await waitersSeenBy(w.t, w.client)).toEqual([waiter]);
	});

	test("the same slug under another ID: not read", async () => {
		const w = await seedWorld();
		await putFrozen(w.t, {
			title: "held, other org",
			holder: w.client,
			orgId: NEW_SLUG,
			clerkOrgId: OTHER,
		});
		await putFrozen(w.t, {
			title: "created, other org",
			creator: w.client,
			orgId: NEW_SLUG,
			clerkOrgId: OTHER,
		});
		const target = await put(w.t, {
			title: "mine",
			holder: w.client,
			orgId: NEW_SLUG,
			clerkOrgId: CLIENT,
		});
		await put(w.t, {
			title: "waiter, other org",
			status: "blocked",
			orgId: NEW_SLUG,
			clerkOrgId: OTHER,
			blockedOn: target,
		});
		expect(await frozenSeenBy(w.t, w.client)).toEqual([]);
		expect(await waitersSeenBy(w.t, w.client)).toEqual([]);
	});
});

// The fallback lookup: no dependency-edge completion marker is set in this world.
const cancel = async (
	t: T,
	taskId: Id<"tasks">,
	extra: Record<string, unknown> = {},
): Promise<string> => {
	try {
		await svc(t).mutation(api.tasks.update, {
			taskId,
			callerOrchestrator: "system",
			status: "cancelled",
			cancelReason: "superseded by a new plan",
			...extra,
		} as never);
		return "";
	} catch (error) {
		expect(error).toBeInstanceOf(ConvexError);
		return String((error as ConvexError<string>).data);
	}
};
const row = (t: T, id: Id<"tasks">) => t.run((ctx) => ctx.db.get(id));

describe("dependents before the edge backfill: selected by permanent ID", () => {
	test("a renamed slug, same ID: the dependent is still named", async () => {
		const w = await seedWorld();
		const parent = await put(w.t, {
			title: "parent",
			orgId: OLD_SLUG,
			clerkOrgId: CLIENT,
		});
		const child = await put(w.t, {
			title: "child under the new slug",
			orgId: NEW_SLUG,
			clerkOrgId: CLIENT,
			dependsOn: [parent],
		});
		const refused = await cancel(w.t, parent);
		expect(refused).toContain("DEPENDENTS_REQUIRE_DECISION");
		expect(refused).toContain(child);
	});

	test("the same slug under another ID: not a dependent, row untouched", async () => {
		const w = await seedWorld();
		const parent = await put(w.t, {
			title: "parent",
			orgId: NEW_SLUG,
			clerkOrgId: CLIENT,
		});
		const foreign = await put(w.t, {
			title: "another organisation's secret",
			orgId: NEW_SLUG,
			clerkOrgId: OTHER,
			dependsOn: [parent],
		});
		const before = await row(w.t, foreign);
		expect(await cancel(w.t, parent, { dependentsAction: "cancel" })).toBe("");
		expect(await row(w.t, foreign)).toEqual(before);
	});

	test("a parent with no organisation ID is the operator's", async () => {
		const w = await seedWorld();
		const parent = await put(w.t, { title: "parent" });
		const child = await put(w.t, {
			title: "operator-stamped child",
			orgId: "fleet-operator",
			clerkOrgId: OPERATOR,
			dependsOn: [parent],
		});
		const refused = await cancel(w.t, parent);
		expect(refused).toContain("DEPENDENTS_REQUIRE_DECISION");
		expect(refused).toContain(child);
	});

	test("a dependent with no ID of a client's task blocks the close and its title is withheld", async () => {
		const w = await seedWorld();
		const parent = await put(w.t, {
			title: "parent",
			orgId: NEW_SLUG,
			clerkOrgId: CLIENT,
		});
		const loose = await put(w.t, {
			title: "unstamped fleet wording",
			dependsOn: [parent],
		});
		const refused = await cancel(w.t, parent);
		expect(refused).toContain("DEPENDENTS_REQUIRE_DECISION");
		expect(refused).toContain(loose);
		expect(refused).not.toContain("unstamped fleet wording");
	});
});
