/// <reference types="vite/client" />
//
// Consumer-side test for the agent-visibility doors (VantagePeers Cloud and
// Self-host share this backend), task k1782p9fnbw7n1fep52gmdktqs8k4vvj. It lives
// OUTSIDE convex/ on purpose: it plays the MCP's list_peers / readDirectory
// consumer (mcp-server/src/tools.ts, actorFromAgentId.ts), which calls the
// directory doors and profiles:listProfiles as the fleet service account carrying
// the transport-verified acting agent as `verifiedActor`, through the generated
// `api` / `internal` references.
//
// The consumer's contract: an unflagged station agent is served its own
// organisation's agents only; an agent whose row carries `fleetReader` (set by
// internal.agents.setFleetReader) is served every organisation's; a service-account
// call that carries no actor is refused, typed, never an empty success.

import { describe, expect, test } from "vitest";
import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import schema from "../../convex/schema";
import { convexTest } from "../fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../fixtures/testClerkOrgId";
import { seedRosterAgents } from "../lib/seedRosterAgents";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../../convex/**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];

const OP = "fr-op";
const A = "fr-a";

// The fleet service account: what the MCP's Convex client authenticates as.
const asMcp = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" } as Identity);

async function world() {
	const t = createT();
	await t.run(async (ctx) => {
		for (const [slug, roster, kind] of [
			[OP, "opa", "operator"],
			[A, "alice", "client"],
		] as const) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [roster],
				scopes: ["view-own-tasks", "view-own-missions", "view-stats-aggregated"],
				displayName: slug,
				isActive: true,
				orgKind: kind,
				createdAt: 1,
			});
		}
	});
	const ids = await seedRosterAgents(t);
	const profile: Record<string, Id<"profiles">> = {};
	await t.run(async (ctx) => {
		for (const [key, agentId] of Object.entries(ids)) {
			const name = key.split("/")[1];
			profile[name] = await ctx.db.insert("profiles", {
				orchestratorId: name,
				agentId,
				name,
				static: { role: "r", workspace: "/w", capabilities: [] },
				dynamic: { lastSeen: 1, sessionCount: 0 },
			});
		}
		for (const slug of [OP, A]) {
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
				clerkOrgId: testClerkOrgId(slug),
			});
		}
	});
	return { t, ids, profile };
}

const claim = (slug: string) => ({ orgSlug: slug, orgId: testClerkOrgId(slug) });
const actorOf = (ids: Record<string, Id<"agents">>, slug: string, name: string) => ({
	agentId: ids[`${slug}/${name}`],
	orgSlug: slug,
});

async function refusal(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		const data = (e as { data?: unknown }).data;
		return typeof data === "string" ? data : String(e);
	}
	return "NO-REFUSAL";
}

describe("list_peers consumer of the agent-visibility doors (verifiedActor, fleetReader)", () => {
	test("(a) unflagged station agent: getAgentDirectoryForAccessToken and getMyAgentDirectory serve its own org only", async () => {
		const { t, ids } = await world();
		const actor = actorOf(ids, A, "alice");
		const byToken = await asMcp(t).query(api.orgRoster.getAgentDirectoryForAccessToken, {
			tokenHash: `tok-${A}`,
			verifiedOrg: claim(A),
			verifiedActor: actor,
		});
		expect(byToken.map((e) => e.name)).toEqual(["alice"]);
		const mine = await asMcp(t).query(api.orgRoster.getMyAgentDirectory, {
			verifiedOrg: claim(A),
			verifiedActor: actor,
		});
		expect(mine.map((e) => e.name)).toEqual(["alice"]);

		const foreign = await refusal(
			asMcp(t).query(api.orgRoster.getAgentDirectoryForAccessToken, {
				tokenHash: `tok-${A}`,
				verifiedOrg: claim(A),
				verifiedActor: actorOf(ids, OP, "opa"),
			}),
		);
		expect(foreign).toContain("RBAC_DENIED");
		expect(foreign).toContain("actor-outside-org");
	});

	test("(b) fleetReader agent: the other org's directory is served on both doors", async () => {
		const { t, ids } = await world();
		await t.mutation(internal.agents.setFleetReader, {
			agentId: ids[`${OP}/opa`],
			fleetReader: true,
		});
		const actor = actorOf(ids, OP, "opa");
		const byToken = await asMcp(t).query(api.orgRoster.getAgentDirectoryForAccessToken, {
			tokenHash: `tok-${A}`,
			verifiedOrg: claim(A),
			verifiedActor: actor,
		});
		expect(byToken.map((e) => e.name)).toEqual(["alice"]);
		const mine = await asMcp(t).query(api.orgRoster.getMyAgentDirectory, {
			verifiedOrg: claim(A),
			verifiedActor: actor,
		});
		expect(mine.map((e) => e.name)).toEqual(["alice"]);

		const row = await t.run((ctx) => ctx.db.get(ids[`${OP}/opa`]));
		expect(row?.fleetReader).toBe(true);
	});

	test("(c) profiles:listProfiles: unflagged serves own org only, flagged serves every org", async () => {
		const { t, ids, profile } = await world();
		const actor = actorOf(ids, OP, "opa");
		const own = await asMcp(t).query(api.profiles.listProfiles, { verifiedActor: actor });
		expect(Array.isArray(own)).toBe(true);
		expect((own as Array<{ _id: string }>).map((p) => p._id)).toEqual([profile.opa]);

		await t.mutation(internal.agents.setFleetReader, {
			agentId: ids[`${OP}/opa`],
			fleetReader: true,
		});
		const all = await asMcp(t).query(api.profiles.listProfiles, { verifiedActor: actor });
		expect((all as Array<{ _id: string }>).map((p) => p._id).sort()).toEqual(
			[profile.opa, profile.alice].sort(),
		);
	});

	test("(d) claimless service account, switch ON: RBAC_DENIED actor-required on all three doors, never an empty success", async () => {
		const { t } = await world();
		await t.mutation(internal.fleetVisibility.setClaimlessMasterRefused, {
			refused: true,
		});
		const doors: Array<[string, Promise<unknown>]> = [
			[
				"orgRoster:getAgentDirectoryForAccessToken",
				asMcp(t).query(api.orgRoster.getAgentDirectoryForAccessToken, {
					tokenHash: `tok-${A}`,
				}),
			],
			[
				"orgRoster:getMyAgentDirectory",
				asMcp(t).query(api.orgRoster.getMyAgentDirectory, { verifiedOrg: claim(A) }),
			],
			["profiles:listProfiles", asMcp(t).query(api.profiles.listProfiles, {})],
		];
		for (const [door, call] of doors) {
			const out = await refusal(call);
			expect(out).toContain("RBAC_DENIED");
			expect(out).toContain("actor-required");
			expect(out).toContain(door);
		}
	});
	test("(e) switch OFF (no row, the default): a claimless service account is served as before the refusal existed, on all three doors", async () => {
		const { t, profile } = await world();
		const byToken = await asMcp(t).query(
			api.orgRoster.getAgentDirectoryForAccessToken,
			{ tokenHash: `tok-${A}` },
		);
		expect(byToken.map((e) => e.name)).toEqual(["alice"]);
		const mine = await asMcp(t).query(api.orgRoster.getMyAgentDirectory, {
			verifiedOrg: claim(A),
		});
		expect(mine.map((e) => e.name)).toEqual(["alice"]);
		const all = await asMcp(t).query(api.profiles.listProfiles, {});
		expect(Array.isArray(all)).toBe(true);
		expect((all as Array<{ _id: string }>).map((p) => p._id).sort()).toEqual(
			[profile.opa, profile.alice].sort(),
		);
	});

	test("(f) switch set ON then OFF again: the claimless call is served again; the writer reports previous/current", async () => {
		const { t, profile } = await world();
		const on = await t.mutation(internal.fleetVisibility.setClaimlessMasterRefused, {
			refused: true,
		});
		expect(on).toEqual({ previous: false, current: true, changed: true });
		expect(await refusal(asMcp(t).query(api.profiles.listProfiles, {}))).toContain(
			"actor-required",
		);
		const off = await t.mutation(internal.fleetVisibility.setClaimlessMasterRefused, {
			refused: false,
		});
		expect(off).toEqual({ previous: true, current: false, changed: true });
		const all = await asMcp(t).query(api.profiles.listProfiles, {});
		expect((all as Array<{ _id: string }>).length).toBe(2);
		expect(profile.opa).toBeDefined();
	});

	test("(g) switch ON does not widen or narrow an actor-carrying caller: the unflagged agent still sees its own org only", async () => {
		const { t, ids } = await world();
		await t.mutation(internal.fleetVisibility.setClaimlessMasterRefused, {
			refused: true,
		});
		const mine = await asMcp(t).query(api.orgRoster.getMyAgentDirectory, {
			verifiedOrg: claim(A),
			verifiedActor: actorOf(ids, A, "alice"),
		});
		expect(mine.map((e) => e.name)).toEqual(["alice"]);
	});
});
