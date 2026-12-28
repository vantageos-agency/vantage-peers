/// <reference types="vite/client" />
// repoMappingDoorCaller — githubRepoMapping:getByRepo / list / add / remove resolve
// their caller through @vantageos/cloud-identity (`resolveDoorCaller`) and put its
// refusal on the wire unchanged; review routing compares author and reviewer by
// agent ID (task k17bqmh6a4b6nw0rzab50tf98x8fyepa, lot B).

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { seedRosterAgents } from "../../tests/lib/seedRosterAgents";
import { api } from "../_generated/api";
import { resolveReviewer } from "../lib/reviewRouting";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];

const A = "rmdc-a";
const B = "rmdc-b";
const claimA = { orgSlug: A, orgId: testClerkOrgId(A) };
const claimB = { orgSlug: B, orgId: testClerkOrgId(B) };

const asService = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" } as Identity);
const memberOf = (t: T, slug: string) =>
	t.withIdentity({
		subject: `member-of-${slug}`,
		org_slug: slug,
		org_id: testClerkOrgId(slug),
		org_role: "org:admin",
	} as Identity);
const noOrg = (t: T) => t.withIdentity({ subject: "fresh-user" } as Identity);

async function codeOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		const data = (e as { data?: unknown }).data;
		return `${(e as Error).message} ${typeof data === "string" ? data : JSON.stringify(data ?? "")}`;
	}
	return "NO-REFUSAL";
}

async function world() {
	const t = createT();
	await t.run(async (ctx) => {
		for (const [slug, roster, orgKind] of [
			["rmdc-op", "opa", "operator"],
			[A, "alice", "client"],
			[B, "bob", "client"],
		] as const) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [roster],
				scopes: ["view-own-tasks", "manage-repo-mappings"],
				displayName: slug,
				isActive: true,
				orgKind,
				createdAt: 1,
			});
		}
	});
	await seedRosterAgents(t);
	await t.run(async (ctx) => {
		for (const [slug, orchestrator] of [
			[A, "alice"],
			[B, "bob"],
		] as const) {
			await ctx.db.insert("githubRepoMapping", {
				repo: `${slug}/repo`,
				orchestrator,
				project: `${slug}-project`,
				active: true,
				orgId: slug,
				clerkOrgId: testClerkOrgId(slug),
			});
		}
	});
	return t;
}

const repos = (t: T) =>
	t.run(async (ctx) =>
		(await ctx.db.query("githubRepoMapping").collect()).map((r) => r.repo).sort(),
	);

const doors = [
	{
		door: "githubRepoMapping:getByRepo",
		call: (c: ReturnType<T["withIdentity"]> | T, extra: object) =>
			c.query(api.githubRepoMapping.getByRepo, { repo: `${A}/repo`, ...extra }),
	},
	{
		door: "githubRepoMapping:list",
		call: (c: ReturnType<T["withIdentity"]> | T, extra: object) =>
			c.query(api.githubRepoMapping.list, { ...extra }),
	},
	{
		door: "githubRepoMapping:add",
		call: (c: ReturnType<T["withIdentity"]> | T, extra: object) =>
			c.mutation(api.githubRepoMapping.add, {
				repo: `${A}/repo`,
				orchestrator: "alice",
				project: "p",
				...extra,
			}),
	},
	{
		door: "githubRepoMapping:remove",
		call: (c: ReturnType<T["withIdentity"]> | T, extra: object) =>
			c.mutation(api.githubRepoMapping.remove, { repo: `${A}/repo`, ...extra }),
	},
];

describe.each(doors)("$door relays the package's refusal", ({ door, call }) => {
	const refusedWith = async (p: Promise<unknown>, reason: string) => {
		const out = await codeOf(p);
		expect(out).toContain("RBAC_DENIED");
		expect(out).toContain(`(${reason}, ${door})`);
	};
	test("anonymous", async () => {
		const t = await world();
		await refusedWith(call(t, {}), "no-verified-subject");
	});
	test("signed in, no organisation", async () => {
		const t = await world();
		await refusedWith(call(noOrg(t), {}), "no-organisation");
	});
	test("a member presenting a transport claim", async () => {
		const t = await world();
		await refusedWith(call(memberOf(t, A), { verifiedOrg: claimA }), "claim-not-trusted");
	});
	test("a slug-only claim names no organisation", async () => {
		const t = await world();
		const out = await codeOf(call(asService(t), { verifiedOrg: { orgSlug: A } }));
		expect(out).toContain("RBAC_DENIED");
		expect(out).toContain(door);
		expect(await repos(t)).toEqual([`${A}/repo`, `${B}/repo`]);
	});
});

describe("the rightful caller is served, the other organisation is not", () => {
	test("getByRepo: own served (session and verified org), other refused", async () => {
		const t = await world();
		const args = { repo: `${A}/repo` };
		expect((await memberOf(t, A).query(api.githubRepoMapping.getByRepo, args))?.repo).toBe(args.repo);
		expect(
			(await asService(t).query(api.githubRepoMapping.getByRepo, { ...args, verifiedOrg: claimA }))?.repo,
		).toBe(args.repo);
		expect(await codeOf(memberOf(t, B).query(api.githubRepoMapping.getByRepo, args))).toContain("repo-not-owned");
	});
	test("list: each organisation reads its own rows", async () => {
		const t = await world();
		const own = await asService(t).query(api.githubRepoMapping.list, { verifiedOrg: claimB });
		expect(own.items.map((r) => r.repo)).toEqual([`${B}/repo`]);
		const session = await memberOf(t, A).query(api.githubRepoMapping.list, {});
		expect(session.items.map((r) => r.repo)).toEqual([`${A}/repo`]);
	});
	test("remove: other organisation refused, own removed", async () => {
		const t = await world();
		const args = { repo: `${A}/repo` };
		expect(await codeOf(memberOf(t, B).mutation(api.githubRepoMapping.remove, args))).toContain("repo-not-owned");
		await memberOf(t, A).mutation(api.githubRepoMapping.remove, args);
		expect(await repos(t)).toEqual([`${B}/repo`]);
	});
	test("add: other organisation refused on an existing row", async () => {
		const t = await world();
		expect(
			await codeOf(
				asService(t).mutation(api.githubRepoMapping.add, {
					repo: `${A}/repo`,
					orchestrator: "bob",
					project: "p",
					verifiedOrg: claimB,
				}),
			),
		).toContain("RBAC_DENIED");
	});
});

describe("review routing compares the author and the reviewer by agent ID", () => {
	const route = async (reviewerIsOwner: boolean, withIds: boolean) => {
		const t = createT();
		return await t.run(async (ctx) => {
			const agent = (name: string) =>
				ctx.db.insert("agents", {
					orgSlug: "rmdc-op",
					clerkOrgId: testClerkOrgId("rmdc-op"),
					name,
					normalizedName: name,
					isActive: true,
					createdAt: 1,
				});
			const owner = await agent("sigma");
			const other = await agent("eta");
			await ctx.db.insert("githubRepoMapping", {
				repo: "rmdc/app",
				orchestrator: "sigma",
				reviewer: "eta",
				project: "p",
				active: true,
				...(withIds
					? {
							orchestratorAgentId: owner,
							reviewerAgentId: reviewerIsOwner ? owner : other,
						}
					: {}),
			});
			return await resolveReviewer(ctx, "rmdc/app");
		});
	};
	test("the author under another label is never its own reviewer", async () => {
		expect((await route(true, true)).unresolved).toBe(true);
	});
	test("another agent reviews", async () => {
		expect((await route(false, true)).assignee).toBe("eta");
	});
	test("a row without IDs is unchanged", async () => {
		expect((await route(false, false)).assignee).toBe("eta");
	});
});
