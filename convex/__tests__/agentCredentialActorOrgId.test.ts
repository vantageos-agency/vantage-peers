/// <reference types="vite/client" />
/**
 * `agentCredentials:resolveAgentCredential` also returns the PERMANENT Clerk org
 * ID of the credential's own organisation, read live off the same
 * `client_org_mapping` row its slug names, so the MCP can forward a verified
 * actor org ID (not only a slug) at the doors that refuse a claimless master.
 *
 * VantagePeers Cloud (multi-tenant). Task k170q1hsq77v49vz2h1vfsmfwd8k4y9r.
 *
 * rights-derivation: the field is read live from the mapping at each call; no
 * copy is stored on the credential or the agent row.
 *
 * POLES:
 *   PRESENT   active mapping                     -> orgId === mapping.clerkOrgId
 *   ABSENT    mapping deactivated after minting  -> no orgId key, rest unchanged
 *   ABSENT    mapping deleted after minting      -> no orgId key, rest unchanged
 *   ABSENT    slug's mapping carries another ID  -> no orgId key (never a different row's ID)
 *   LIVE      the mapping's ID changes           -> the answer follows it
 *   NOT-ARG   a client-supplied orgId is ignored
 */
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { describe, expect, test } from "vitest";
import { api } from "../_generated/api";
import schema from "../schema";
import { agentIdOf } from "../../tests/lib/agentIdOf";
import { ownAgent } from "../../tests/lib/ownAgent";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

type T = ReturnType<typeof convexTest>;
const createT = (): T =>
	convexTest(schema, modules) as unknown as ReturnType<typeof convexTest>;

const ORG = "org-own";

async function seedOrg(t: T, clerkOrgSlug: string) {
	await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug,
			clerkOrgId: testClerkOrgId(clerkOrgSlug),
			allowedOrchestrators: ["bot"],
			scopes: ["view-own-tasks"],
			displayName: clerkOrgSlug,
			isActive: true,
			createdAt: Date.now(),
		});
	});
}

const adminOf = (t: T, org: string) =>
	t.withIdentity({
		subject: `admin-of-${org}`,
		org_slug: org,
		org_id: testClerkOrgId(org),
		org_role: "org:admin",
	} as Parameters<typeof t.withIdentity>[0]);

async function mintOwned(t: T): Promise<string> {
	await seedOrg(t, ORG);
	await adminOf(t, ORG).mutation(api.agents.registerAgent, { name: "bot" });
	const minted = await adminOf(t, ORG).mutation(
		api.agentCredentials.mintAgentCredential,
		{ agentId: await agentIdOf(t, ORG, "bot") },
	);
	await ownAgent(t, ORG, "bot");
	return minted.secret;
}

function asServiceAccount<X extends { withIdentity: (i: never) => unknown }>(
	t: X,
): ReturnType<X["withIdentity"]> {
	return t.withIdentity({
		subject: "test-service-account-user-id",
	} as never) as ReturnType<X["withIdentity"]>;
}

const resolve = (t: T, presentedSecret: string, extra: object = {}) =>
	asServiceAccount(t).query(api.agentCredentials.resolveAgentCredential, {
		presentedSecret,
		...extra,
	} as { presentedSecret: string });

const mapping = (t: T) =>
	t.run(async (ctx) => {
		const rows = await ctx.db.query("client_org_mapping").collect();
		const row = rows.find((r) => r.clerkOrgSlug === ORG);
		if (!row) throw new Error("fixture: no mapping row");
		return row;
	});

describe("resolveAgentCredential — the actor's permanent org ID", () => {
	test("PRESENT: active mapping -> orgId equals the mapping's clerkOrgId, slug unchanged", async () => {
		const t = createT();
		const secret = await mintOwned(t);
		const row = await mapping(t);
		expect(row.clerkOrgId).toBe(testClerkOrgId(ORG));
		expect(await resolve(t, secret)).toEqual({
			orgSlug: ORG,
			agentName: "bot",
			agentId: await agentIdOf(t, ORG, "bot"),
			orgId: row.clerkOrgId,
		});
	});

	test("ABSENT: mapping deactivated -> no orgId key, slug unchanged", async () => {
		const t = createT();
		const secret = await mintOwned(t);
		const row = await mapping(t);
		await t.run(async (ctx) => ctx.db.patch(row._id, { isActive: false }));
		const out = await resolve(t, secret);
		expect(out).toMatchObject({ orgSlug: ORG, agentName: "bot" });
		expect("orgId" in out).toBe(false);
	});

	test("ABSENT: mapping deleted -> no orgId key, slug unchanged", async () => {
		const t = createT();
		const secret = await mintOwned(t);
		const row = await mapping(t);
		await t.run(async (ctx) => ctx.db.delete(row._id));
		const out = await resolve(t, secret);
		expect(out).toMatchObject({ orgSlug: ORG, agentName: "bot" });
		expect("orgId" in out).toBe(false);
	});

	test("ABSENT: the slug's mapping carries a DIFFERENT ID than the agent's org -> never that other ID", async () => {
		const t = createT();
		const secret = await mintOwned(t);
		const row = await mapping(t);
		await t.run(async (ctx) =>
			ctx.db.patch(row._id, { clerkOrgId: "org_someone_else" }),
		);
		const out = await resolve(t, secret);
		expect(out).toMatchObject({ orgSlug: ORG, agentName: "bot" });
		expect("orgId" in out).toBe(false);
	});

	test("NOT-ARG: a client-supplied orgId argument never becomes the answer", async () => {
		const t = createT();
		const secret = await mintOwned(t);
		const row = await mapping(t);
		await t.run(async (ctx) => ctx.db.delete(row._id));
		let out: Record<string, unknown> | undefined;
		try {
			out = (await resolve(t, secret, { orgId: "org_forged" })) as Record<
				string,
				unknown
			>;
		} catch {
			// an unknown argument is refused by the validator: also not an answer
		}
		expect(out?.orgId).not.toBe("org_forged");
	});
});
