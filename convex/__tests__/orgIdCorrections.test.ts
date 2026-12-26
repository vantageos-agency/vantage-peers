/// <reference types="vite/client" />
/**
 * Three corrections to where a row's organisation ID comes from (task
 * k1768vhaqbsf7kvtb4z8xhx6818hg19t): a client retarget reads the ID the profile
 * stores, an empty stored ID is no ID, and a fleet memory write into an
 * organisation's team namespace never takes the operator's ID.
 */

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { withActorClaim } from "../../tests/lib/withFleetClaim";
import { api, internal } from "../_generated/api";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill") &&
			!path.includes("Backfill"),
	),
);

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
const asService = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" });

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

const A = { clerkOrgSlug: "org-a", clerkOrgId: testClerkOrgId("org-a") };
const B = { clerkOrgSlug: "org-b", clerkOrgId: testClerkOrgId("org-b") };
const NONE = { clerkOrgSlug: undefined, clerkOrgId: undefined };

async function seedOrg(t: T, org: typeof A): Promise<void> {
	await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			...org,
			allowedOrchestrators: ["clio"],
			scopes: ["view-own-tasks"],
			displayName: org.clerkOrgSlug,
			isActive: true,
			createdAt: Date.now(),
		});
	});
}

async function seedProfile(
	t: T,
	profileId: string,
	org: { clerkOrgSlug?: string; clerkOrgId?: string } = {},
): Promise<void> {
	await t.run(async (ctx) => {
		await ctx.db.insert("oauth_scope_profiles", {
			profileId,
			description: profileId,
			fromAllowList: ["clio"],
			namespaceReadPrefixes: ["orchestrator/clio"],
			namespaceWritePrefixes: ["orchestrator/clio"],
			createdAt: Date.now(),
			updatedAt: Date.now(),
			...org,
		});
	});
}

const grant = {
	fromAllowList: ["clio"],
	namespaceReadPrefixes: ["orchestrator/clio"],
	namespaceWritePrefixes: ["orchestrator/clio"],
};

const mint = (t: T, profileId: string, raw: string, extra: object = {}) =>
	asService(t).mutation(api.oauth.createAccessToken, {
		tokenHash: sha(raw),
		clientId: "client-1",
		userId: "seat",
		scopes: ["mcp:full"],
		scopeProfile: profileId,
		...grant,
		expiresAt: Date.now() + 3_600_000,
		...extra,
	});

const newRefresh = (
	t: T,
	profileId: string,
	raw: string,
	clientId = "client-1",
) =>
	asService(t).mutation(api.oauth.createRefreshToken, {
		tokenHash: sha(raw),
		clientId,
		userId: "seat",
		scopeProfile: profileId,
		expiresAt: Date.now() + 86_400_000,
	});

const rotate = (t: T, profileId: string, raw: string, extra: object = {}) =>
	asService(t).mutation(api.oauth.rotateRefreshToken, {
		presentedHash: sha(raw),
		clientId: "client-1",
		scopeProfile: profileId,
		scopes: ["mcp:full"],
		...grant,
		accessExpiresAt: Date.now() + 3_600_000,
		refreshExpiresAt: Date.now() + 86_400_000,
		...extra,
	});

const lookup = (t: T, raw: string) =>
	asService(t).query(api.oauth.getAccessTokenByHash, { tokenHash: sha(raw) });

const rows = (t: T) =>
	t.run(async (ctx) => ({
		access: await ctx.db.query("oauth_access_tokens").collect(),
		refresh: await ctx.db.query("oauth_refresh_tokens").collect(),
	}));

async function rowsOf(t: T, raw: string) {
	const all = await rows(t);
	return {
		access: all.access.find((r) => r.tokenHash === sha(raw)),
		refresh: all.refresh.find((r) => r.tokenHash === sha(raw)),
	};
}

const orgOf = (
	r: { clerkOrgSlug?: string; clerkOrgId?: string } | undefined,
) => ({
	clerkOrgSlug: r?.clerkOrgSlug,
	clerkOrgId: r?.clerkOrgId,
});

const retarget = (t: T, newScopeProfile: string) =>
	asService(t).mutation(api.oauth.patchClientScopeAndRefreshTokens, {
		clientId: "client-1",
		newScopeProfile,
		reason: "operator audit trail reason, well over twenty characters",
	});

async function seedClient(t: T, scopeProfile: string): Promise<void> {
	await t.run(async (ctx) => {
		await ctx.db.insert("oauth_clients", {
			clientId: "client-1",
			clientSecretHash: "h",
			redirectUris: [],
			name: "client-1",
			scopeProfile,
			createdAt: Date.now(),
		});
	});
}

/** A's ID on the profile, under a name B now holds. */
const TAKEN = { clerkOrgId: A.clerkOrgId, clerkOrgSlug: B.clerkOrgSlug };

async function takenNameWorld(t: T): Promise<void> {
	await seedOrg(t, A);
	await seedOrg(t, B);
	await seedProfile(t, "p-a", A);
	await seedProfile(t, "p-next", TAKEN);
	await seedClient(t, "p-a");
}

describe("a client retarget takes the ID the profile stores", () => {
	test("a name another organisation holds: both rows carry A, served and renewed", async () => {
		const t = createT();
		await takenNameWorld(t);
		await newRefresh(t, "p-a", "r1");
		await mint(t, "p-a", "a1", {
			refreshTokenHash: sha("r1"),
			clerkOrgSlug: A.clerkOrgSlug,
		});

		await retarget(t, "p-next");

		expect(orgOf((await rowsOf(t, "a1")).access)).toEqual(A);
		expect(orgOf((await rowsOf(t, "r1")).refresh)).toEqual(A);
		expect(await lookup(t, "a1")).toMatchObject({
			orgClerkId: A.clerkOrgId,
		});
		// The transport renews with the profile's stored label.
		const res = await rotate(t, "p-next", "r1", {
			clerkOrgSlug: TAKEN.clerkOrgSlug,
		});
		expect(res.status).toBe("ok");
		if (res.status !== "ok") return;
		expect(orgOf((await rowsOf(t, res.issued.access)).access)).toEqual(A);
		expect(await lookup(t, res.issued.access)).not.toBeNull();
	});

	test("past one batch, the scheduled continuation carries the same pair", async () => {
		const t = createT();
		await takenNameWorld(t);
		const N = 600;
		await t.run(async (ctx) => {
			for (let i = 0; i < N; i++) {
				const row = {
					clientId: "client-1",
					userId: "seat",
					scopeProfile: "p-a",
					expiresAt: Date.now() + 86_400_000,
					createdAt: Date.now(),
					...A,
				};
				await ctx.db.insert("oauth_refresh_tokens", {
					...row,
					tokenHash: `r-${i}`,
				});
				await ctx.db.insert("oauth_access_tokens", {
					...row,
					...grant,
					scopes: ["mcp:full"],
					tokenHash: `a-${i}`,
				});
			}
		});

		await retarget(t, "p-next");
		await t.finishAllScheduledFunctions(vi.runAllTimers);

		const all = await rows(t);
		for (const table of [all.access, all.refresh]) {
			expect(table.filter((r) => r.scopeProfile === "p-next")).toHaveLength(N);
			expect(
				table.filter(
					(r) =>
						r.clerkOrgId === A.clerkOrgId && r.clerkOrgSlug === A.clerkOrgSlug,
				),
			).toHaveLength(N);
		}
	});

	test.each([
		["no stored ID", {}],
		["an empty stored ID", { clerkOrgId: "" }],
	])("a name with %s is refused at the door and left by the walk", async (_n, id) => {
		const t = createT();
		await seedOrg(t, A);
		await seedOrg(t, B);
		await seedProfile(t, "p-a", A);
		// The mapping knows the name's ID; the profile does not store it.
		await seedProfile(t, "p-next", { clerkOrgSlug: B.clerkOrgSlug, ...id });
		await seedClient(t, "p-a");
		await newRefresh(t, "p-a", "r1");
		await mint(t, "p-a", "a1", { clerkOrgSlug: A.clerkOrgSlug });
		const before = await rows(t);

		await expect(retarget(t, "p-next")).rejects.toThrow(
			/ORG_MAPPING_NOT_FOUND/,
		);
		await t.mutation(internal.oauth.continueClientTokenWalk, {
			op: "retarget_scope",
			clientId: "client-1",
			now: Date.now(),
			newScopeProfile: "p-next",
			accessCursor: null,
			accessDone: false,
			refreshCursor: null,
			refreshDone: false,
		});

		expect(await rows(t)).toEqual(before);
	});

	test("an empty stored ID and no name clears both columns, writes no empty ID", async () => {
		const t = createT();
		await seedOrg(t, A);
		await seedProfile(t, "p-a", A);
		await seedProfile(t, "p-next", { clerkOrgId: "" });
		await seedClient(t, "p-a");
		await newRefresh(t, "p-a", "r1");
		await mint(t, "p-a", "a1", { clerkOrgSlug: A.clerkOrgSlug });

		await retarget(t, "p-next");

		expect(orgOf((await rowsOf(t, "a1")).access)).toEqual(NONE);
		expect(orgOf((await rowsOf(t, "r1")).refresh)).toEqual(NONE);
	});
});

describe("an empty stored ID is no ID", () => {
	test("mint with no label: neither column", async () => {
		const t = createT();
		await seedProfile(t, "p-empty", { clerkOrgId: "" });
		await mint(t, "p-empty", "a1");

		expect(orgOf((await rowsOf(t, "a1")).access)).toEqual(NONE);
	});

	test("refresh door: neither column", async () => {
		const t = createT();
		await seedProfile(t, "p-empty", { clerkOrgId: "" });
		await newRefresh(t, "p-empty", "r1");

		expect(orgOf((await rowsOf(t, "r1")).refresh)).toEqual(NONE);
	});

	test("with a name, both doors refuse and nothing is written", async () => {
		const t = createT();
		await seedProfile(t, "p-empty", { clerkOrgSlug: "org-x", clerkOrgId: "" });

		await expect(mint(t, "p-empty", "a1")).rejects.toThrow(
			/MINT_ORG_ID_REQUIRED/,
		);
		await expect(newRefresh(t, "p-empty", "r1")).rejects.toThrow(
			/MINT_ORG_ID_REQUIRED/,
		);
		expect(await rows(t)).toEqual({ access: [], refresh: [] });
	});
});

describe("a fleet memory write into a team namespace", () => {
	const UNIDENTIFIED: Record<string, { clerkOrgId?: string }> = {
		"org-noid": {},
		"org-emptyid": { clerkOrgId: "" },
	};

	const OPERATOR = testClerkOrgId("operator-org");

	/** The operator, organisation A, and at most one organisation with no usable ID. */
	async function memoryWorld(t: T, slug?: string): Promise<void> {
		await seedOrg(t, A);
		await t.run(async (ctx) => {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: "operator-org",
				clerkOrgId: OPERATOR,
				allowedOrchestrators: ["sigma"],
				scopes: ["view-own-tasks"],
				displayName: "operator",
				orgKind: "operator",
				isActive: true,
				createdAt: Date.now(),
			});
		});
		if (slug === undefined) return;
		await t.run(async (ctx) => {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				...UNIDENTIFIED[slug],
				allowedOrchestrators: ["sigma"],
				scopes: ["view-own-tasks"],
				displayName: slug,
				isActive: true,
				createdAt: Date.now(),
			});
		});
	}

	const doors = {
		storeMemory: (t: T, namespace: string) =>
			asService(t).mutation(api.memories.storeMemory, {
				namespace,
				type: "project",
				content: "x",
				createdBy: "sigma",
			}),
		storeMemoryScoped: (t: T, namespace: string) =>
			withActorClaim(asService(t)).mutation(
				api.memoriesScoped.storeMemoryScoped,
				{
					namespace,
					type: "project",
					content: "x",
					createdBy: "sigma",
				},
			),
		storeEpisode: (t: T, namespace: string) =>
			asService(t).mutation(api.episodes.storeEpisode, {
				namespace,
				createdBy: "sigma",
				context: "c",
				goal: "g",
				action: "a",
				outcome: "o",
				insight: "i",
				severity: "minor",
			}),
	};

	const stamps = (t: T) =>
		t.run(async (ctx) =>
			(await ctx.db.query("memories").collect()).map(
				(m) => m.clerkOrgId ?? "unstamped",
			),
		);

	for (const [door, write] of Object.entries(doors)) {
		test.each([
			"team/org-noid",
			"team/org-emptyid",
		])(`${door} into %s is refused, never stamped with the operator's ID`, async (namespace) => {
			const t = createT();
			await memoryWorld(t, namespace.slice("team/".length));
			// The agent claim is judged first on storeMemoryScoped: a mapping whose
			// ID is "" leaves no operator organisation to judge the agent against.
			await expect(write(t, namespace)).rejects.toThrow(
				door === "storeMemoryScoped" && namespace === "team/org-emptyid"
					? /^RBAC_DENIED.*"reason":"target-unstamped","door":"memoriesScoped:storeMemoryScoped"/
					: /ORG_MAPPING_NOT_FOUND/,
			);
			expect(await stamps(t)).toEqual([]);
		});
	}

	test.each([
		["team/org-a", undefined, A.clerkOrgId],
		["project/fleet", undefined, OPERATOR],
		// Beside an organisation with no ID the operator is still resolved: it is
		// the stamp the refused team writes would have taken.
		["project/fleet", "org-noid", OPERATOR],
	])("%s (beside %s) keeps its stamp", async (namespace, beside, expected) => {
		const t = createT();
		await memoryWorld(t, beside);
		await doors.storeMemory(t, namespace);

		expect(await stamps(t)).toEqual([expected]);
	});
});
