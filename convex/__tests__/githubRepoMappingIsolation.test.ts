/// <reference types="vite/client" />
// githubRepoMappingIsolation.test.ts — what an organisation's member and an
// organisation's seat (the fleet service account carrying that org's verified
// claim) can read and write at the repo-mapping and owner-binding doors, and
// what the fleet master still sees.
//
//   member of org-a            own rows only
//   seat of org-a (claim)      own rows only (the claim narrows the master scope)
//   fleet master (no claim)    every row, as before
//
// Plus the list paging contract: a page that ends exactly at the end of the rows
// says so (`nextCursor: null`) and no row is read twice or skipped.

import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api } from "../_generated/api";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

type T = ReturnType<typeof convexTest>;
const makeT = () => convexTest(schema, modules);

const A = "org-a";
const B = "org-b";
const claim = (slug: string) => ({
	orgSlug: slug,
	orgId: testClerkOrgId(slug),
});
const asMember = (t: T, slug: string) =>
	t.withIdentity({
		subject: `member-of-${slug}`,
		org_id: testClerkOrgId(slug),
		organizationSlug: slug,
		org_role: "org:admin",
	} as Parameters<T["withIdentity"]>[0]);
const asService = (t: T) => t.withIdentity({ subject: "test-service-account-user-id" });

async function seed(t: T): Promise<void> {
	await t.run(async (ctx) => {
		for (const slug of [A, B]) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: ["eta"],
				scopes: ["view-own-tasks", "manage-repo-mappings"],
				displayName: slug,
				isActive: true,
				createdAt: 1,
			});
			await ctx.db.insert("githubOwnerBindings", {
				owner: slug,
				orgId: slug,
				clerkOrgId: testClerkOrgId(slug),
				installationId: slug === A ? 11 : 22,
				accountType: "Organization",
				githubUserLogin: `gh-${slug}`,
				boundBy: `admin-${slug}`,
				boundAt: 1,
				active: true,
			});
			await ctx.db.insert("githubRepoMapping", {
				repo: `${slug}/app`,
				orchestrator: "eta",
				project: "p",
				active: true,
				orgId: slug,
				clerkOrgId: testClerkOrgId(slug),
			});
		}
	});
}

async function refusal(read: () => Promise<unknown>): Promise<string> {
	try {
		await read();
	} catch (e) {
		expect(e).toBeInstanceOf(ConvexError);
		return String((e as ConvexError<string>).data);
	}
	throw new Error("expected a refusal, got a success");
}

describe("githubRepoMapping:list — each caller reads only what it owns", () => {
	test("member and seat of org-a read org-a's row; the master reads both", async () => {
		const t = makeT();
		await seed(t);
		const repos = (r: { items: { repo: string }[] }) => r.items.map((i) => i.repo).sort();
		expect(repos(await asMember(t, A).query(api.githubRepoMapping.list, {}))).toEqual([
			"org-a/app",
		]);
		expect(
			repos(await asService(t).query(api.githubRepoMapping.list, { verifiedOrg: claim(A) })),
		).toEqual(["org-a/app"]);
		expect(repos(await asService(t).query(api.githubRepoMapping.list, {}))).toEqual([
			"org-a/app",
			"org-b/app",
		]);
	});
});

describe("githubRepoMapping:getByRepo — a foreign row is refused, not served", () => {
	test("member and seat of org-a read their row and are refused org-b's", async () => {
		const t = makeT();
		await seed(t);
		const m = asMember(t, A);
		const s = asService(t);
		expect((await m.query(api.githubRepoMapping.getByRepo, { repo: "org-a/app" }))?.repo).toBe(
			"org-a/app",
		);
		expect(
			await refusal(() => m.query(api.githubRepoMapping.getByRepo, { repo: "org-b/app" })),
		).toContain("RBAC_DENIED");
		expect(
			await refusal(() =>
				s.query(api.githubRepoMapping.getByRepo, { repo: "org-b/app", verifiedOrg: claim(A) }),
			),
		).toContain("RBAC_DENIED");
		expect(
			(await s.query(api.githubRepoMapping.getByRepo, { repo: "org-b/app" }))?.repo,
		).toBe("org-b/app");
	});
});

describe("githubRepoMapping:add / remove — a seat writes and deletes only its own org's rows", () => {
	test("a seat of org-a cannot overwrite or delete org-b's mapping", async () => {
		const t = makeT();
		await seed(t);
		const s = asService(t);
		await expect(
			s.mutation(api.githubRepoMapping.add, {
				repo: "org-b/app",
				orchestrator: "eta",
				project: "hijack",
				verifiedOrg: claim(A),
			}),
		).rejects.toThrow(/RBAC_DENIED/);
		await expect(
			s.mutation(api.githubRepoMapping.remove, { repo: "org-b/app", verifiedOrg: claim(A) }),
		).rejects.toThrow(/RBAC_DENIED/);
		const row = await t.run((ctx) =>
			ctx.db
				.query("githubRepoMapping")
				.withIndex("by_repo", (q) => q.eq("repo", "org-b/app"))
				.unique(),
		);
		expect(row?.project).toBe("p");
	});

	test("a member of org-a cannot overwrite or delete org-b's mapping", async () => {
		const t = makeT();
		await seed(t);
		const m = asMember(t, A);
		await expect(
			m.mutation(api.githubRepoMapping.add, {
				repo: "org-b/app",
				orchestrator: "eta",
				project: "hijack",
			}),
		).rejects.toThrow(/RBAC_DENIED/);
		await expect(m.mutation(api.githubRepoMapping.remove, { repo: "org-b/app" })).rejects.toThrow(
			/RBAC_DENIED/,
		);
	});

	test("the master still removes any row", async () => {
		const t = makeT();
		await seed(t);
		expect(await asService(t).mutation(api.githubRepoMapping.remove, { repo: "org-b/app" })).toEqual(
			{ deleted: true },
		);
	});
});

describe("githubOwnerBinding:listBindings — each caller reads only its org's bindings", () => {
	test("member and seat of org-a read org-a's binding; the master reads both", async () => {
		const t = makeT();
		await seed(t);
		const owners = (r: { items: { owner: string }[] }) => r.items.map((i) => i.owner).sort();
		expect(owners(await asMember(t, A).query(api.githubOwnerBinding.listBindings, {}))).toEqual([
			"org-a",
		]);
		expect(
			owners(
				await asService(t).query(api.githubOwnerBinding.listBindings, { verifiedOrg: claim(A) }),
			),
		).toEqual(["org-a"]);
		expect(
			owners(await asService(t).query(api.githubOwnerBinding.listBindings, {})),
		).toEqual(["org-a", "org-b"]);
	});

	test("listUnprovenMappings is the master's: a member is refused", async () => {
		const t = makeT();
		await seed(t);
		expect(
			await refusal(() => asMember(t, A).query(api.githubOwnerBinding.listUnprovenMappings, {})),
		).toContain("RBAC_DENIED");
	});
});

describe("githubRepoMapping:list — paging reads each row once and says when it is done", () => {
	test("a final page that holds exactly `limit` rows carries no cursor", async () => {
		const t = makeT();
		await t.run(async (ctx) => {
			for (let i = 0; i < 10; i++) {
				await ctx.db.insert("githubRepoMapping", {
					repo: `fleet/r-${i}`,
					orchestrator: "eta",
					project: "p",
					active: true,
				});
			}
		});
		const s = asService(t);
		const first = await s.query(api.githubRepoMapping.list, { limit: 5 });
		expect(first.items).toHaveLength(5);
		expect(first.nextCursor).not.toBeNull();
		const second = await s.query(api.githubRepoMapping.list, {
			limit: 5,
			cursor: first.nextCursor ?? undefined,
		});
		expect(second.items).toHaveLength(5);
		expect(second.nextCursor).toBeNull();
		const seen = [...first.items, ...second.items].map((i) => i.repo);
		expect(new Set(seen).size).toBe(10);
	});

	test("an org member pages its own rows through the org index, none twice", async () => {
		const t = makeT();
		await seed(t);
		await t.run(async (ctx) => {
			for (let i = 0; i < 7; i++) {
				await ctx.db.insert("githubRepoMapping", {
					repo: `org-a/r-${i}`,
					orchestrator: "eta",
					project: "p",
					active: true,
					orgId: A,
					clerkOrgId: testClerkOrgId(A),
				});
			}
			await ctx.db.insert("githubRepoMapping", {
				repo: "org-b/extra",
				orchestrator: "eta",
				project: "p",
				active: true,
				orgId: B,
				clerkOrgId: testClerkOrgId(B),
			});
		});
		const m = asMember(t, A);
		const seen: string[] = [];
		let cursor: string | undefined;
		for (let pages = 0; pages < 10; pages++) {
			const page = await m.query(api.githubRepoMapping.list, { limit: 3, cursor });
			seen.push(...page.items.map((i) => i.repo));
			if (page.nextCursor === null) break;
			cursor = page.nextCursor;
		}
		expect(seen).toHaveLength(8);
		expect(new Set(seen).size).toBe(8);
		expect(seen.every((r) => r.startsWith("org-a/"))).toBe(true);
	});
});
