/// <reference types="vite/client" />
/**
 * Every newly written token row whose organisation is known carries its
 * permanent ID, with its label (task k1768vhaqbsf7kvtb4z8xhx6818hg19t).
 * No existing row is edited: a token issued before the change is inserted as-is.
 */
import { createHash } from "node:crypto";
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

/** A token pair as written before the change: no organisation column. */
async function seedOldPair(t: T, profileId: string): Promise<void> {
	await t.run(async (ctx) => {
		await ctx.db.insert("oauth_refresh_tokens", {
			tokenHash: sha("r1"),
			clientId: "client-1",
			userId: "seat",
			scopeProfile: profileId,
			expiresAt: Date.now() + 86_400_000,
			createdAt: Date.now(),
		});
		await ctx.db.insert("oauth_access_tokens", {
			tokenHash: sha("a1"),
			clientId: "client-1",
			userId: "seat",
			scopes: ["mcp:full"],
			scopeProfile: profileId,
			...grant,
			expiresAt: Date.now() + 3_600_000,
			refreshTokenHash: sha("r1"),
			familyId: sha("r1"),
			createdAt: Date.now(),
		});
	});
}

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

const rightsOf = (c: Awaited<ReturnType<typeof lookup>>) => ({
	scopes: c?.scopes,
	fromAllowList: c?.fromAllowList,
	namespaceReadPrefixes: c?.namespaceReadPrefixes,
	namespaceWritePrefixes: c?.namespaceWritePrefixes,
});

describe("a seat profile with an organisation ID, no label passed", () => {
	test("the access row and the refresh row carry the ID and a label", async () => {
		const t = createT();
		await seedOrg(t, A);
		// The label stored on the profile is stale: the access row takes the label
		// read by ID; the refresh row, whose label nothing reads, the stored one.
		await seedProfile(t, "p-a", { ...A, clerkOrgSlug: "former-label" });
		await newRefresh(t, "p-a", "r1");
		await mint(t, "p-a", "a1", { refreshTokenHash: sha("r1") });

		expect(orgOf((await rowsOf(t, "a1")).access)).toEqual(A);
		expect(orgOf((await rowsOf(t, "r1")).refresh)).toEqual({
			...A,
			clerkOrgSlug: "former-label",
		});
	});

	test("a person token takes no organisation from a profile", async () => {
		const t = createT();
		await seedOrg(t, A);
		await seedProfile(t, "p-a", A);
		await mint(t, "p-a", "a1", { principal: "person" });

		expect(orgOf((await rowsOf(t, "a1")).access)).toEqual(NONE);
	});

	test("retrofitSeatRefreshToken stamps the refresh row", async () => {
		const t = createT();
		await seedOrg(t, A);
		await seedProfile(t, "p-a", A);
		await t.run(async (ctx) => {
			await ctx.db.insert("oauth_clients", {
				clientId: "client-1",
				clientSecretHash: "h",
				redirectUris: [],
				name: "client-1",
				scopeProfile: "p-a",
				createdAt: Date.now(),
			});
		});
		await mint(t, "p-a", "a1", { clerkOrgSlug: A.clerkOrgSlug });
		const res = await t.mutation(internal.oauth.retrofitSeatRefreshToken, {
			clientId: "client-1",
		});

		expect(orgOf((await rowsOf(t, res.refreshToken)).refresh)).toEqual(A);
	});

	test("provisionOrganization stamps each seat's refresh row", async () => {
		const t = createT();
		const res = await asService(t).mutation(
			api.oauth.provisionOrganizationAsService,
			{ ...A, displayName: "Org A", orchestrators: [{ name: "seat-one" }] },
		);
		const raw = res.orchestrators[0].refreshToken as string;

		expect(orgOf((await rowsOf(t, raw)).refresh)).toEqual(A);
	});
});

describe("rotation", () => {
	test("a family carrying the ID rotates into two stamped rows", async () => {
		const t = createT();
		await seedOrg(t, A);
		await seedProfile(t, "p-a", A);
		await newRefresh(t, "p-a", "r1");
		await mint(t, "p-a", "a1", {
			refreshTokenHash: sha("r1"),
			clerkOrgSlug: A.clerkOrgSlug,
		});
		const res = await rotate(t, "p-a", "r1", { clerkOrgSlug: A.clerkOrgSlug });
		expect(res.status).toBe("ok");
		if (res.status !== "ok") return;

		expect(orgOf((await rowsOf(t, res.issued.access)).access)).toEqual(A);
		expect(orgOf((await rowsOf(t, res.issued.refresh)).refresh)).toEqual(A);
	});

	test("a token issued before the change rotates: new rows carry both, rights unchanged", async () => {
		const t = createT();
		await seedOrg(t, A);
		await seedProfile(t, "p-a", A);
		await seedOldPair(t, "p-a");
		const before = rightsOf(await lookup(t, "a1"));

		const res = await rotate(t, "p-a", "r1");
		expect(res.status).toBe("ok");
		if (res.status !== "ok") return;

		expect(orgOf((await rowsOf(t, res.issued.access)).access)).toEqual(A);
		expect(orgOf((await rowsOf(t, res.issued.refresh)).refresh)).toEqual(A);
		expect(rightsOf(await lookup(t, res.issued.access))).toEqual(before);
		// The old rows are not edited.
		expect(orgOf((await rowsOf(t, "a1")).access)).toEqual(NONE);
		expect(orgOf((await rowsOf(t, "r1")).refresh)).toEqual(NONE);
		// And the descent keeps rotating.
		expect((await rotate(t, "p-a", res.issued.refresh)).status).toBe("ok");
	});

	test("a profile of no organisation: neither column, still served", async () => {
		const t = createT();
		await seedProfile(t, "p-fleet");
		await seedOldPair(t, "p-fleet");
		const res = await rotate(t, "p-fleet", "r1");
		expect(res.status).toBe("ok");
		if (res.status !== "ok") return;

		expect(orgOf((await rowsOf(t, res.issued.access)).access)).toEqual(NONE);
		expect(orgOf((await rowsOf(t, res.issued.refresh)).refresh)).toEqual(NONE);
		expect(await lookup(t, res.issued.access)).not.toBeNull();
	});

	test("a label with no ID source is refused: nothing written, the token not consumed", async () => {
		const t = createT();
		await seedProfile(t, "p-x", { clerkOrgSlug: "org-x" });
		await seedOldPair(t, "p-x");
		const before = await rows(t);

		await expect(rotate(t, "p-x", "r1")).rejects.toThrow(
			/MINT_ORG_ID_REQUIRED/,
		);
		await expect(newRefresh(t, "p-x", "r9")).rejects.toThrow(
			/MINT_ORG_ID_REQUIRED/,
		);
		await expect(mint(t, "p-x", "a9")).rejects.toThrow(/MINT_ORG_ID_REQUIRED/);

		expect(await rows(t)).toEqual(before);
	});
});

describe("readers of the refresh row's organisation", () => {
	test("revoking organisation A reaches A's stamped seat token, not B's", async () => {
		const t = createT();
		await seedOrg(t, A);
		await seedOrg(t, B);
		await seedProfile(t, "p-a", A);
		await seedProfile(t, "p-b", B);
		await newRefresh(t, "p-a", "ra");
		await newRefresh(t, "p-b", "rb");

		await t.mutation(internal.oauth.revokePersonRefreshTokens, {
			clerkOrgId: A.clerkOrgId,
		});

		expect((await rowsOf(t, "ra")).refresh?.revokedAt).toBeDefined();
		expect((await rowsOf(t, "rb")).refresh?.revokedAt).toBeUndefined();
	});

	test.each([
		["another organisation", B, B],
		["no organisation", {}, NONE],
	])("a retarget to a profile of %s moves the seat refresh row, not a person's", async (_n, target, expected) => {
		const t = createT();
		await seedOrg(t, A);
		await seedOrg(t, B);
		await seedProfile(t, "p-a", A);
		await seedProfile(t, "p-next", target);
		await t.run(async (ctx) => {
			await ctx.db.insert("oauth_clients", {
				clientId: "client-1",
				clientSecretHash: "h",
				redirectUris: [],
				name: "client-1",
				scopeProfile: "p-a",
				createdAt: Date.now(),
			});
			await ctx.db.insert("oauth_refresh_tokens", {
				tokenHash: sha("person"),
				clientId: "client-1",
				userId: "user_1",
				scopeProfile: "p-a",
				expiresAt: Date.now() + 86_400_000,
				createdAt: Date.now(),
				principal: "person",
				...A,
			});
		});
		await newRefresh(t, "p-a", "r1");

		await asService(t).mutation(api.oauth.patchClientScopeAndRefreshTokens, {
			clientId: "client-1",
			newScopeProfile: "p-next",
			reason: "operator audit trail reason, well over twenty characters",
		});

		expect(orgOf((await rowsOf(t, "r1")).refresh)).toEqual(expected);
		expect(orgOf((await rowsOf(t, "person")).refresh)).toEqual(A);
	});
});
