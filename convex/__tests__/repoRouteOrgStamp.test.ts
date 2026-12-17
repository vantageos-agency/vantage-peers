/// <reference types="vite/client" />
// allow-missing-refs: new file
//
// VantagePeers Cloud, task k1749kj2h8vh5z1zq0rkbkn1jh8m3yxn.
//
// DEFECT. A fleet station (bearer resolves master, actor in the operator org)
// wrote a mapping with add_repo_mapping and read it back with get_repo_route:
// {"state":"absent"}. `add` stored the row UNSTAMPED (a master write resolves no
// tenant) while `getRoute` runs the reader as an ordinary member of the operator
// org (verifiedOrg forwarded for a master bearer with a verified actor), and
// `requireRowOwnedBy` does not own an unstamped row to a member.
//
// Poles:
//   WRITE      master add (no claim, as the MCP sends it) stamps the operator org's
//              permanent ID on CREATE and on UPDATE of an unstamped row; the same
//              identity + claim shape reads it back as routed with owner + reviewer
//   NO WIDEN   a row stamped for ANOTHER org is never restamped by a master update,
//              and stays absent for a member of a second org (both directions)
//   MIGRATION  repoMappingOrgStamp lists unstamped rows, writes nothing on a dry run,
//              stamps the operator org on apply, is idempotent, refuses with no operator

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api, internal } from "../_generated/api";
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

const OP = "rros-op";
const A = "rros-a";
const B = "rros-b";
const OP_ID = testClerkOrgId(OP);
const A_ID = testClerkOrgId(A);
const B_ID = testClerkOrgId(B);
const claim = (slug: string, id: string) => ({ orgSlug: slug, orgId: id });

const asService = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" } as Identity);

type Route = {
	state: string;
	owner?: string;
	reviewer?: string;
};

async function world(): Promise<T> {
	const t = createT();
	await t.run(async (ctx) => {
		for (const [slug, id, kind] of [
			[OP, OP_ID, "operator"],
			[A, A_ID, "client"],
			[B, B_ID, "client"],
		] as const) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: id,
				allowedOrchestrators: ["hebe", "dike"],
				scopes: ["view-own-tasks", "view-own-missions"],
				displayName: slug,
				isActive: true,
				orgKind: kind,
				createdAt: 1,
			});
		}
	});
	return t;
}

const rowOf = (t: T, repo: string) =>
	t.run(async (ctx) =>
		ctx.db
			.query("githubRepoMapping")
			.withIndex("by_repo", (q) => q.eq("repo", repo))
			.unique(),
	);

const routeOf = (t: T, repo: string, org: { orgSlug: string; orgId: string }) =>
	asService(t).query(api.githubRepoMapping.getRoute, {
		repo,
		verifiedOrg: org,
	}) as Promise<Route>;

const addAsMaster = (t: T, repo: string) =>
	asService(t).mutation(api.githubRepoMapping.add, {
		repo,
		orchestrator: "hebe",
		reviewer: "dike",
		project: "vantage-keys",
	});

describe("D1/D4 a mapping written by the master seat is read back by its own route", () => {
	test("CREATE: add (no claim) then getRoute (operator claim) is routed with owner + reviewer", async () => {
		const t = await world();
		await addAsMaster(t, "elpiarthera/vantage-keys");
		const row = await rowOf(t, "elpiarthera/vantage-keys");
		expect(row?.clerkOrgId).toBe(OP_ID);
		const r = await routeOf(t, "elpiarthera/vantage-keys", claim(OP, OP_ID));
		expect(r).toMatchObject({ state: "routed", owner: "hebe", reviewer: "dike" });
	});

	test("UPDATE: add on an UNSTAMPED row stamps it, and it routes", async () => {
		const t = await world();
		await t.run(async (ctx) => {
			await ctx.db.insert("githubRepoMapping", {
				repo: "elpiarthera/old-fleet",
				orchestrator: "hebe",
				project: "old",
				active: true,
			});
		});
		await addAsMaster(t, "elpiarthera/old-fleet");
		const row = await rowOf(t, "elpiarthera/old-fleet");
		expect(row?.clerkOrgId).toBe(OP_ID);
		expect(row?.reviewer).toBe("dike");
		const r = await routeOf(t, "elpiarthera/old-fleet", claim(OP, OP_ID));
		expect(r).toMatchObject({ state: "routed", owner: "hebe", reviewer: "dike" });
	});

	test("the fleet's stamp carries no slug: the row still routes webhooks (mappingIsProven reads orgId only)", async () => {
		const t = await world();
		await addAsMaster(t, "elpiarthera/vantage-keys");
		const row = await rowOf(t, "elpiarthera/vantage-keys");
		expect(row?.orgId).toBeUndefined();
	});
});

describe("D3 no widening: a stamp never crosses organisations", () => {
	test("a row stamped for A is absent for a member of B, routed for A", async () => {
		const t = await world();
		await t.run(async (ctx) => {
			await ctx.db.insert("githubRepoMapping", {
				repo: "rros-a/repo",
				orchestrator: "hebe",
				reviewer: "dike",
				project: "a",
				active: true,
				orgId: A,
				clerkOrgId: A_ID,
			});
		});
		expect((await routeOf(t, "rros-a/repo", claim(B, B_ID))).state).toBe("absent");
		expect((await routeOf(t, "rros-a/repo", claim(OP, OP_ID))).state).toBe("absent");
		expect(await routeOf(t, "rros-a/repo", claim(A, A_ID))).toMatchObject({
			state: "routed",
			owner: "hebe",
		});
	});

	test("a master-written operator row is absent for A and for B", async () => {
		const t = await world();
		await addAsMaster(t, "elpiarthera/vantage-keys");
		expect((await routeOf(t, "elpiarthera/vantage-keys", claim(A, A_ID))).state).toBe("absent");
		expect((await routeOf(t, "elpiarthera/vantage-keys", claim(B, B_ID))).state).toBe("absent");
	});

	test("a master update of a row stamped for A keeps A's stamp", async () => {
		const t = await world();
		await t.run(async (ctx) => {
			await ctx.db.insert("githubRepoMapping", {
				repo: "rros-a/repo",
				orchestrator: "hebe",
				project: "a",
				active: true,
				orgId: A,
				clerkOrgId: A_ID,
			});
		});
		await addAsMaster(t, "rros-a/repo");
		const row = await rowOf(t, "rros-a/repo");
		expect(row?.clerkOrgId).toBe(A_ID);
		expect(row?.orgId).toBe(A);
	});
});

describe("D2 migration repoMappingOrgStamp", () => {
	const seedRows = async (t: T) => {
		await t.run(async (ctx) => {
			await ctx.db.insert("githubRepoMapping", {
				repo: "elpiarthera/u1",
				orchestrator: "hebe",
				reviewer: "dike",
				project: "u1",
				active: true,
			});
			await ctx.db.insert("githubRepoMapping", {
				repo: "elpiarthera/u2",
				outOfScope: { reason: "not a station repo at all" },
				project: "u2",
				active: false,
			});
			await ctx.db.insert("githubRepoMapping", {
				repo: "rros-a/s",
				orchestrator: "hebe",
				project: "a",
				active: true,
				orgId: A,
				clerkOrgId: A_ID,
			});
			await ctx.db.insert("githubRepoMapping", {
				repo: "elpiarthera/s2",
				orchestrator: "hebe",
				project: "s2",
				active: true,
				clerkOrgId: OP_ID,
			});
		});
	};

	test("default is a dry run: lists the unstamped rows, writes nothing", async () => {
		const t = await world();
		await seedRows(t);
		const out = await t.mutation(internal.migrations.repoMappingOrgStamp.run, {});
		expect(out.dryRun).toBe(true);
		expect(out.clerkOrgId).toBe(OP_ID);
		expect(out.listed.map((r) => r.repo).sort()).toEqual(["elpiarthera/u1", "elpiarthera/u2"]);
		expect(out.listed.find((r) => r.repo === "elpiarthera/u1")).toMatchObject({
			orchestrator: "hebe",
			reviewer: "dike",
			active: true,
		});
		expect(out.changed).toEqual([]);
		expect((await rowOf(t, "elpiarthera/u1"))?.clerkOrgId).toBeUndefined();
	});

	test("dryRun=false stamps the operator org on those rows only, and a rerun is a no-op", async () => {
		const t = await world();
		await seedRows(t);
		const out = await t.mutation(internal.migrations.repoMappingOrgStamp.run, { dryRun: false });
		expect(out.changed.map((r) => r.repo).sort()).toEqual(["elpiarthera/u1", "elpiarthera/u2"]);
		expect((await rowOf(t, "elpiarthera/u1"))?.clerkOrgId).toBe(OP_ID);
		expect((await rowOf(t, "elpiarthera/u2"))?.clerkOrgId).toBe(OP_ID);
		expect((await rowOf(t, "rros-a/s"))?.clerkOrgId).toBe(A_ID);
		const again = await t.mutation(internal.migrations.repoMappingOrgStamp.run, { dryRun: false });
		expect(again.listed).toEqual([]);
		expect(again.changed).toEqual([]);
		const r = await routeOf(t, "elpiarthera/u1", claim(OP, OP_ID));
		expect(r).toMatchObject({ state: "routed", owner: "hebe", reviewer: "dike" });
	});

	test("refuses, writing nothing, when no single operator org exists", async () => {
		const t = createT();
		await seedRows(t);
		await expect(
			t.mutation(internal.migrations.repoMappingOrgStamp.run, { dryRun: false }),
		).rejects.toThrow(/operator/i);
		expect((await rowOf(t, "elpiarthera/u1"))?.clerkOrgId).toBeUndefined();
	});
});
