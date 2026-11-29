/// <reference types="vite/client" />
// allow-missing-refs: new file
//
// VantagePeers Cloud, task k17bcj237901qqfghbzsnj13258k0adb (mcp-server-standard
// S-28 expand: orgRoster:getMyAgentDirectory,
// orgRoster:getAgentDirectoryForAccessToken).
//
// Each door below takes `verifiedOrg` (believed from the fleet service account
// only) and answers the claim as a member of that organisation is answered.
// Doors: orgRoster:getMyAgentDirectory, orgRoster:getAgentDirectoryForAccessToken
//
// Poles per door:
//   OWN        the claim names the row's organisation -> that org's directory
//   FOREIGN    the claim names another active organisation -> that org's
//              directory (getMyAgentDirectory) / refused (token of another org)
//   UNCHANGED  no claim -> as before (expand only)
//   REFUSED    a non-service caller presenting the claim -> RBAC_DENIED
//   INACTIVE   a claim naming an inactive organisation -> RBAC_DENIED

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { seedRosterAgents } from "../../tests/lib/seedRosterAgents";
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

// Writes schedule RAG-sync functions; fake timers keep the scheduler under the
// test's control (same pattern as s28DoorDecisions.test.ts).
beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

let ids: Record<string, Id<"agents">> = {};
const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];
type Client = ReturnType<T["withIdentity"]>;

const OP = "s28x-op";
const A = "s28x-a";
const B = "s28x-b";
const D = "s28x-dead";
const OP_ID = testClerkOrgId(OP);
const A_ID = testClerkOrgId(A);
const B_ID = testClerkOrgId(B);
const D_ID = testClerkOrgId(D);
const claimA = { orgSlug: A, orgId: A_ID };
const claimB = { orgSlug: B, orgId: B_ID };
const claimDead = { orgSlug: D, orgId: D_ID };

// A master reads a directory as a verified acting agent of that organisation
// (an actor-less master is refused, convex/lib/fleetVisibility.ts).
const actorOf = (slug: string, name: string) => ({
	agentId: ids[`${slug}/${name}`],
	orgSlug: slug,
});

const asService = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" } as Identity);
const memberOf = (t: T, slug: string) =>
	t.withIdentity({
		subject: `member-of-${slug}`,
		org_slug: slug,
		org_id: testClerkOrgId(slug),
		org_role: "org:admin",
	} as Identity);

const q = <R>(c: Client, ref: unknown, args: Record<string, unknown>) =>
	c.query(ref as never, args as never) as Promise<R>;

async function codeOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		const data = (e as { data?: unknown }).data;
		return `${(e as Error).message} ${typeof data === "string" ? data : JSON.stringify(data ?? "")}`;
	}
	return "NO-REFUSAL";
}

// One operator organisation, two client organisations and one inactive one, each
// active org with its roster agent (by ID).
async function seedOrgs(t: T): Promise<Record<string, Id<"agents">>> {
	await t.run(async (ctx) => {
		const org = (
			slug: string,
			id: string,
			roster: string,
			isActive: boolean,
			orgKind: "operator" | "client",
		) =>
			ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: id,
				allowedOrchestrators: [roster],
				scopes: [
					"view-own-tasks",
					"view-own-missions",
					"view-stats-aggregated",
				],
				displayName: slug,
				isActive,
				orgKind,
				createdAt: 1,
			});
		await org(OP, OP_ID, "opa", true, "operator");
		await org(A, A_ID, "alice", true, "client");
		await org(B, B_ID, "bob", true, "client");
		await org(D, D_ID, "dan", false, "client");
	});
	return await seedRosterAgents(t);
}

async function world() {
	const t = createT();
	ids = await seedOrgs(t);
	await t.run(async (ctx) => {
		for (const [slug, id] of [
			[A, A_ID],
			[B, B_ID],
		] as const) {
			await ctx.db.insert("oauth_access_tokens", {
				tokenHash: `tok-${slug}`,
				clientId: "c",
				userId: "u",
				scopes: [],
				scopeProfile: "p",
				fromAllowList: [],
				namespaceReadPrefixes: [],
				namespaceWritePrefixes: [],
				expiresAt: Date.now() + 3_600_000,
				createdAt: Date.now(),
				clerkOrgSlug: slug,
				clerkOrgId: id,
			});
		}
	});
	return t;
}

describe("orgRoster:getMyAgentDirectory applies the verified org inside the read", () => {
	test("OWN: verifiedOrg A is A's own directory", async () => {
		const t = await world();
		const r = await q<unknown[]>(
			asService(t),
			api.orgRoster.getMyAgentDirectory,
			{
				verifiedOrg: claimA,
				verifiedActor: actorOf(A, "alice"),
			},
		);
		expect(r).toEqual([{ name: "alice", agentId: ids[`${A}/alice`] }]);
	});
	test("FOREIGN: verifiedOrg B is B's directory, never A's", async () => {
		const t = await world();
		const r = await q<unknown[]>(
			asService(t),
			api.orgRoster.getMyAgentDirectory,
			{
				verifiedOrg: claimB,
				verifiedActor: actorOf(B, "bob"),
			},
		);
		expect(r).toEqual([{ name: "bob", agentId: ids[`${B}/bob`] }]);
	});
	test("UNCHANGED: the service account with no claim is still refused (no organisation)", async () => {
		const t = await world();
		const out = await codeOf(
			q(asService(t), api.orgRoster.getMyAgentDirectory, {}),
		);
		expect(out).toContain("RBAC_DENIED");
	});
	test("UNCHANGED: a member with no claim reads its own directory", async () => {
		const t = await world();
		const r = await q<unknown[]>(
			memberOf(t, A),
			api.orgRoster.getMyAgentDirectory,
			{},
		);
		expect(r).toEqual([{ name: "alice", agentId: ids[`${A}/alice`] }]);
	});
	test("REFUSED: a member presenting verifiedOrg is refused RBAC_DENIED", async () => {
		const t = await world();
		const out = await codeOf(
			q(memberOf(t, A), api.orgRoster.getMyAgentDirectory, {
				verifiedOrg: claimA,
			}),
		);
		expect(out).toContain("RBAC_DENIED");
		expect(out).toContain("verified-org-not-trusted");
	});
	test("INACTIVE: a claim naming an inactive org is refused", async () => {
		const t = await world();
		const out = await codeOf(
			q(asService(t), api.orgRoster.getMyAgentDirectory, {
				verifiedOrg: claimDead,
				verifiedActor: actorOf(A, "alice"),
			}),
		);
		expect(out).toContain("RBAC_DENIED");
		expect(out).toContain("org-not-active");
	});
});

describe("orgRoster:getAgentDirectoryForAccessToken applies the verified org inside the read", () => {
	test("OWN: A's token with verifiedOrg A is A's directory", async () => {
		const t = await world();
		const r = await q<unknown[]>(
			asService(t),
			api.orgRoster.getAgentDirectoryForAccessToken,
			{ tokenHash: `tok-${A}`, verifiedOrg: claimA, verifiedActor: actorOf(A, "alice") },
		);
		expect(r).toEqual([{ name: "alice", agentId: ids[`${A}/alice`] }]);
	});
	test("FOREIGN: A's token with verifiedOrg B is refused, no directory", async () => {
		const t = await world();
		const out = await codeOf(
			q(asService(t), api.orgRoster.getAgentDirectoryForAccessToken, {
				tokenHash: `tok-${A}`,
				verifiedOrg: claimB,
				verifiedActor: actorOf(A, "alice"),
			}),
		);
		expect(out).toContain("RBAC_DENIED");
		expect(out).toContain("token-outside-verified-org");
	});
	test("UNCHANGED: the service account with no claim reads B's token directory", async () => {
		const t = await world();
		const r = await q<unknown[]>(
			asService(t),
			api.orgRoster.getAgentDirectoryForAccessToken,
			{ tokenHash: `tok-${B}`, verifiedActor: actorOf(B, "bob") },
		);
		expect(r).toEqual([{ name: "bob", agentId: ids[`${B}/bob`] }]);
	});
	test("REFUSED: a member presenting verifiedOrg is refused RBAC_DENIED", async () => {
		const t = await world();
		const out = await codeOf(
			q(memberOf(t, A), api.orgRoster.getAgentDirectoryForAccessToken, {
				tokenHash: `tok-${A}`,
				verifiedOrg: claimA,
			}),
		);
		expect(out).toContain("RBAC_DENIED");
	});
	test("INACTIVE: a claim naming an inactive org is refused", async () => {
		const t = await world();
		const out = await codeOf(
			q(asService(t), api.orgRoster.getAgentDirectoryForAccessToken, {
				tokenHash: `tok-${A}`,
				verifiedOrg: claimDead,
				verifiedActor: actorOf(A, "alice"),
			}),
		);
		expect(out).toContain("RBAC_DENIED");
		expect(out).toContain("org-not-active");
	});
});
