/// <reference types="vite/client" />
/**
 * oauthOrphanTokens.test.ts - VantagePeers Cloud (multi-tenant).
 * task k17b8c3xzzhbfd15etjc5tkvzh8e49sd.
 *
 * migrations/oauthOrphanTokens:inventory names the clientIds that issued tokens
 * (access or refresh) but have no oauth_clients row. Poles:
 *   ORPHAN        a token whose client is absent is reported; a resolvable one is not
 *   POSITIVE      a resolvable token is counted in `resolved` through the SAME exported
 *                 join (`clientResolves`) the orphan detection uses
 *   REFRESH       the refresh table is covered the same way
 *   THREE STATES  a truncated scan with no orphan is "could-not-measure", never "clean"
 *   NO SECRET     clientIds and counts only
 */
import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { internal } from "../_generated/api";
import { clientResolves } from "../migrations/oauthOrphanTokens";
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

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;

async function client(t: T, clientId: string) {
	await t.run((ctx) =>
		ctx.db.insert("oauth_clients", {
			clientId,
			clientSecretHash: "SECRET-HASH-OF-CLIENT",
			redirectUris: [],
			name: clientId,
			scopeProfile: "p",
			createdAt: 1,
		}),
	);
}

async function access(
	t: T,
	hash: string,
	clientId: string,
	over: { revokedAt?: number; expiresAt?: number } = {},
) {
	await t.run((ctx) =>
		ctx.db.insert("oauth_access_tokens", {
			tokenHash: hash,
			clientId,
			userId: "u",
			scopes: ["mcp:full"],
			scopeProfile: "p",
			fromAllowList: [],
			namespaceReadPrefixes: [],
			namespaceWritePrefixes: [],
			expiresAt: over.expiresAt ?? Date.now() + 3_600_000,
			createdAt: 1,
			...(over.revokedAt !== undefined ? { revokedAt: over.revokedAt } : {}),
		}),
	);
}

async function refresh(t: T, hash: string, clientId: string) {
	await t.run((ctx) =>
		ctx.db.insert("oauth_refresh_tokens", {
			tokenHash: hash,
			clientId,
			userId: "u",
			scopeProfile: "p",
			expiresAt: Date.now() + 3_600_000,
			createdAt: 1,
		}),
	);
}

describe("oauthOrphanTokens:inventory", () => {
	test("ORPHAN: the absent clientId is reported with count 1, the resolvable one is not", async () => {
		const t = createT();
		await client(t, "known");
		await access(t, "HASH-A", "known");
		await access(t, "HASH-B", "ghost");
		const r = await t.query(
			internal.migrations.oauthOrphanTokens.inventory,
			{},
		);
		expect(r.state).toBe("orphans-found");
		expect(r.oauth_access_tokens.orphans).toEqual([
			{ clientId: "ghost", count: 1, expired: 0, revoked: 0 },
		]);
		expect(r.oauth_access_tokens.scanned).toBe(2);
	});

	test("POSITIVE CONTROL: a resolvable token row is counted through the exported join", async () => {
		const t = createT();
		await client(t, "known");
		await access(t, "HASH-A", "known");
		const joined = await t.run(async (ctx) => {
			const row = await ctx.db.query("oauth_access_tokens").first();
			return clientResolves(ctx.db, row?.clientId ?? "");
		});
		expect(joined).toBe(true);
		const r = await t.query(
			internal.migrations.oauthOrphanTokens.inventory,
			{},
		);
		expect(r.oauth_access_tokens.resolved).toBe(1);
		expect(r.oauth_access_tokens.orphans).toEqual([]);
		expect(r.state).toBe("clean");
		const absent = await t.run((ctx) => clientResolves(ctx.db, "ghost"));
		expect(absent).toBe(false);
	});

	test("expired and revoked orphan rows are counted per clientId", async () => {
		const t = createT();
		await access(t, "H1", "ghost", { expiresAt: 1 });
		await access(t, "H2", "ghost", { revokedAt: 5 });
		await access(t, "H3", "ghost");
		const r = await t.query(
			internal.migrations.oauthOrphanTokens.inventory,
			{},
		);
		expect(r.oauth_access_tokens.orphans).toEqual([
			{ clientId: "ghost", count: 3, expired: 1, revoked: 1 },
		]);
	});

	test("REFRESH: an orphan refresh token is reported, a resolvable one is not", async () => {
		const t = createT();
		await client(t, "known");
		await refresh(t, "R-A", "known");
		await refresh(t, "R-B", "ghost");
		const r = await t.query(
			internal.migrations.oauthOrphanTokens.inventory,
			{},
		);
		expect(r.state).toBe("orphans-found");
		expect(r.oauth_refresh_tokens.resolved).toBe(1);
		expect(r.oauth_refresh_tokens.orphans).toEqual([
			{ clientId: "ghost", count: 1, expired: 0, revoked: 0 },
		]);
		expect(r.oauth_access_tokens.orphans).toEqual([]);
	});

	test("THREE STATES: truncated with no orphan is could-not-measure, a large cap is clean", async () => {
		const t = createT();
		await client(t, "known");
		await access(t, "H1", "known");
		await access(t, "H2", "known");
		await access(t, "H3", "known");
		const cut = await t.query(internal.migrations.oauthOrphanTokens.inventory, {
			cap: 2,
		});
		expect(cut.state).toBe("could-not-measure");
		expect(cut.oauth_access_tokens.truncated).toBe(true);
		expect(cut.oauth_access_tokens.scanned).toBe(2);
		expect(cut.state).not.toBe("clean");
		const full = await t.query(
			internal.migrations.oauthOrphanTokens.inventory,
			{ cap: 100 },
		);
		expect(full.state).toBe("clean");
		expect(full.oauth_access_tokens.truncated).toBe(false);
		expect(full.oauth_access_tokens.scanned).toBe(3);
	});

	test("REFRESH truncated with no orphan in view is could-not-measure, never clean", async () => {
		const t = createT();
		await client(t, "known");
		await refresh(t, "R1", "known");
		await refresh(t, "R2", "known");
		await refresh(t, "R3", "known");
		const r = await t.query(internal.migrations.oauthOrphanTokens.inventory, {
			cap: 2,
		});
		expect(r.oauth_access_tokens.truncated).toBe(false);
		expect(r.oauth_refresh_tokens.truncated).toBe(true);
		expect(r.oauth_refresh_tokens.orphans).toEqual([]);
		expect(r.state).toBe("could-not-measure");
	});

	test("exactly `cap` rows in each table is not truncated and reads clean", async () => {
		const t = createT();
		await client(t, "known");
		await access(t, "H1", "known");
		await access(t, "H2", "known");
		await refresh(t, "R1", "known");
		await refresh(t, "R2", "known");
		const r = await t.query(internal.migrations.oauthOrphanTokens.inventory, {
			cap: 2,
		});
		expect(r.oauth_access_tokens.truncated).toBe(false);
		expect(r.oauth_refresh_tokens.truncated).toBe(false);
		expect(r.oauth_access_tokens.scanned).toBe(2);
		expect(r.state).toBe("clean");
	});

	test("a truncated scan that already found an orphan is orphans-found", async () => {
		const t = createT();
		await access(t, "H1", "ghost");
		await access(t, "H2", "ghost");
		await access(t, "H3", "ghost");
		const r = await t.query(internal.migrations.oauthOrphanTokens.inventory, {
			cap: 2,
		});
		expect(r.state).toBe("orphans-found");
		expect(r.oauth_access_tokens.truncated).toBe(true);
	});

	test("NO SECRET: the output carries no token hash, token or secret", async () => {
		const t = createT();
		await client(t, "known");
		await access(t, "HASH-LEAK-CANARY", "ghost");
		await refresh(t, "REFRESH-LEAK-CANARY", "ghost");
		const r = await t.query(
			internal.migrations.oauthOrphanTokens.inventory,
			{},
		);
		const json = JSON.stringify(r);
		expect(json).not.toMatch(/tokenHash|token"|secret|Secret/);
		expect(json).not.toContain("LEAK-CANARY");
		expect(json).not.toContain("SECRET-HASH-OF-CLIENT");
	});

	test("a cap above the explicit maximum is refused", async () => {
		const t = createT();
		await expect(
			t.query(internal.migrations.oauthOrphanTokens.inventory, {
				cap: 1_000_000,
			}),
		).rejects.toThrow();
	});
});
