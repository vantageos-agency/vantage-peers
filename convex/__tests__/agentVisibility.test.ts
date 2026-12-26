/// <reference types="vite/client" />
// allow-missing-refs: new file
//
// VantagePeers Cloud + Self-host backend, task k1782p9fnbw7n1fep52gmdktqs8k4vvj.
// Operator ruling 2026-11-29: only the coordinator sees every agent; every other
// caller sees only its own organisation's agents.
//
// The fleet-wide right is a DATA fact on the agent row (`agents.fleetReader`),
// read LIVE from the verified actor's row at each request. Nothing here names a
// coordinator: the "coordinator-like" caller is an operator-org agent whose row
// carries the flag.
//
// Doors under test: profiles:listProfiles, orgRoster:getMyAgentDirectory,
// orgRoster:getAgentDirectoryForAccessToken (narrowed), orgRoster:getForAccessToken
// (proved to stay inside the token's own org), orgRoster:getMyOrgRoster (unchanged).
//
// Callers (scoped identities; the master bypass is never the subject):
//   SEAT      a client-org member                  -> own org only (unchanged)
//   STATION   MCP-bound master + actor, no flag   -> own org only
//   COORD     MCP-bound master + actor, flagged   -> every org
//   CLAIMLESS MCP-bound master, no actor          -> REFUSED, typed (actor-required) while the
//             claimless-master switch is ON; served (as before) while OFF, the default
//   OPERATOR  operator-org admin Clerk session    -> whole fleet, unchanged
//             (vantage-peers-dashboard components/orchestrators/orchestrators-grid.tsx:55
//             calls listProfiles with this session and no actor)

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { seedRosterAgents } from "../../tests/lib/seedRosterAgents";
import { withActorClaim } from "../../tests/lib/withFleetClaim";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { holdsFleetReader } from "../lib/fleetVisibility";
import type { ProfileAgent } from "../lib/profileActors";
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
type Client = ReturnType<T["withIdentity"]>;

const OP = "av-op";
const A = "av-a";
const B = "av-b";
const claim = (slug: string) => ({ orgSlug: slug, orgId: testClerkOrgId(slug) });

const asMaster = (t: T) =>
	withActorClaim(t.withIdentity({ subject: "test-service-account-user-id" } as Identity));
const memberOf = (t: T, slug: string) =>
	t.withIdentity({
		subject: `member-of-${slug}`,
		org_slug: slug,
		org_id: testClerkOrgId(slug),
		org_role: "org:member",
	} as Identity);
const adminOf = (t: T, slug: string) =>
	t.withIdentity({
		subject: `admin-of-${slug}`,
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

type World = {
	t: T;
	ids: Record<string, Id<"agents">>;
	profile: Record<string, Id<"profiles">>;
};

async function world(): Promise<World> {
	const t = createT();
	await t.run(async (ctx) => {
		const org = (slug: string, roster: string, kind: "operator" | "client") =>
			ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [roster],
				scopes: ["view-own-tasks", "view-own-missions", "view-stats-aggregated"],
				displayName: slug,
				isActive: true,
				orgKind: kind,
				createdAt: 1,
			});
		await org(OP, "opa", "operator");
		await org(A, "alice", "client");
		await org(B, "bob", "client");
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
		for (const [slug, id] of [
			[OP, testClerkOrgId(OP)],
			[A, testClerkOrgId(A)],
			[B, testClerkOrgId(B)],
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
	return { t, ids, profile };
}

const actor = (w: World, slug: string, name: string) => ({
	agentId: w.ids[`${slug}/${name}`],
	orgSlug: slug,
});
const flag = (w: World, slug: string, name: string, on: boolean) =>
	w.t.mutation(internal.agents.setFleetReader, {
		agentId: w.ids[`${slug}/${name}`],
		fleetReader: on,
	});

const setClaimlessRefused = (w: World, refused: boolean) =>
	w.t.mutation(internal.fleetVisibility.setClaimlessMasterRefused, { refused });

// A flagged agent that was then deactivated: the row still says fleetReader=true.
const flagThenDeactivate = async (w: World, slug: string, name: string) => {
	await flag(w, slug, name, true);
	await w.t.run((ctx) =>
		ctx.db.patch(w.ids[`${slug}/${name}`], { isActive: false }),
	);
};

const idsOf = (rows: unknown) =>
	(rows as Array<{ _id: Id<"profiles"> }>).map((r) => r._id).sort();

describe("profiles:listProfiles — only a flagged agent sees every organisation's agents", () => {
	test("SEAT: a client-org member is refused with the envelope, unchanged", async () => {
		const w = await world();
		expect(await q(memberOf(w.t, A), api.profiles.listProfiles, {})).toEqual({
			refused: true,
			items: [],
		});
	});

	test("STATION: a master carrying an unflagged operator-org actor sees its own org's agents only", async () => {
		const w = await world();
		const rows = await q(asMaster(w.t), api.profiles.listProfiles, {
			verifiedActor: actor(w, OP, "opa"),
		});
		expect(idsOf(rows)).toEqual([w.profile.opa]);
	});

	test("STATION (client actor): a master carrying a client-org actor sees that org's agents only", async () => {
		const w = await world();
		const rows = await q(asMaster(w.t), api.profiles.listProfiles, {
			verifiedActor: actor(w, A, "alice"),
		});
		expect(idsOf(rows)).toEqual([w.profile.alice]);
	});

	test("COORD: a master carrying a flagged actor sees every organisation's agents", async () => {
		const w = await world();
		await flag(w, OP, "opa", true);
		const rows = await q(asMaster(w.t), api.profiles.listProfiles, {
			verifiedActor: actor(w, OP, "opa"),
		});
		expect(idsOf(rows)).toEqual(
			[w.profile.opa, w.profile.alice, w.profile.bob].sort(),
		);
	});

	test("INACTIVE: a deactivated actor whose row still carries fleetReader=true is refused, never served a foreign org's agents", async () => {
		const w = await world();
		await flagThenDeactivate(w, OP, "opa");
		const out = await codeOf(
			q(asMaster(w.t), api.profiles.listProfiles, {
				verifiedActor: actor(w, OP, "opa"),
			}),
		);
		expect(out).toContain("VERIFIED_ACTOR_INACTIVE");
		expect(out).toContain("profiles:listProfiles");
	});

	test("CLAIMLESS, switch ON: an MCP-bound master with no actor is REFUSED, typed, not an empty success", async () => {
		const w = await world();
		await setClaimlessRefused(w, true);
		const out = await codeOf(q(asMaster(w.t), api.profiles.listProfiles, {}));
		expect(out).toContain("RBAC_DENIED");
		expect(out).toContain("actor-required");
		expect(out).toContain("profiles:listProfiles");
	});

	test("OPERATOR: the operator-org admin Clerk session keeps the whole-fleet view, a bare array", async () => {
		const w = await world();
		const rows = await q(adminOf(w.t, OP), api.profiles.listProfiles, {});
		expect(Array.isArray(rows)).toBe(true);
		expect(idsOf(rows)).toEqual(
			[w.profile.opa, w.profile.alice, w.profile.bob].sort(),
		);
	});

	test("ABSENT: an unflagged actor of an org with no profile gets a bare empty array", async () => {
		const w = await world();
		await w.t.run(async (ctx) => {
			await ctx.db.delete(w.profile.bob);
		});
		const rows = await q(asMaster(w.t), api.profiles.listProfiles, {
			verifiedActor: actor(w, B, "bob"),
		});
		expect(rows).toEqual([]);
	});
});

describe("holdsFleetReader — the flag counts only on an active agent row", () => {
	const holds = async (w: World, active: boolean) => {
		await flag(w, OP, "opa", true);
		await w.t.run((ctx) =>
			ctx.db.patch(w.ids[`${OP}/opa`], { isActive: active }),
		);
		return w.t.run(async (ctx) => {
			const agent = await ctx.db.get(w.ids[`${OP}/opa`]);
			return holdsFleetReader({ agent } as unknown as ProfileAgent);
		});
	};

	test("an active flagged agent holds the right", async () => {
		expect(await holds(await world(), true)).toBe(true);
	});

	test("DENY: a deactivated agent whose row still carries fleetReader=true does not hold it", async () => {
		expect(await holds(await world(), false)).toBe(false);
	});
});

describe("the connection issued before the change: the right is read live, never copied", () => {
	test("one station connection (token row minted wide, never re-minted) loses the foreign view when the flag is withdrawn and gains it when granted", async () => {
		const w = await world();
		// The old connection: an operator-org token row carrying a wide copy of
		// rights, minted before this change. It is not touched below.
		await w.t.run((ctx) =>
			ctx.db.insert("oauth_access_tokens", {
				tokenHash: "old-station",
				clientId: "c",
				userId: "u",
				scopes: ["*"],
				scopeProfile: "fleet",
				fromAllowList: ["*"],
				namespaceReadPrefixes: ["*"],
				namespaceWritePrefixes: ["*"],
				expiresAt: Date.now() + 3_600_000,
				createdAt: 1,
				clerkOrgSlug: OP,
				clerkOrgId: testClerkOrgId(OP),
			}),
		);
		const read = () =>
			q(asMaster(w.t), api.profiles.listProfiles, {
				verifiedActor: actor(w, OP, "opa"),
			});
		expect(idsOf(await read())).toEqual([w.profile.opa]);
		await flag(w, OP, "opa", true);
		expect(idsOf(await read())).toHaveLength(3);
		await flag(w, OP, "opa", false);
		expect(idsOf(await read())).toEqual([w.profile.opa]);
		const tok = await w.t.run((ctx) =>
			ctx.db
				.query("oauth_access_tokens")
				.withIndex("by_tokenHash", (x) => x.eq("tokenHash", "old-station"))
				.unique(),
		);
		expect(tok?.fromAllowList).toEqual(["*"]);
	});
});

describe("orgRoster:getMyAgentDirectory — the directory of the org asked for, for an actor of that org or a flagged one", () => {
	const dir = (w: World, extra: Record<string, unknown>) =>
		q<Array<{ name: string }>>(
			asMaster(w.t),
			api.orgRoster.getMyAgentDirectory,
			extra,
		);

	test("SEAT: a member reads its own org's directory, unchanged", async () => {
		const w = await world();
		const r = await q<Array<{ name: string }>>(
			memberOf(w.t, A),
			api.orgRoster.getMyAgentDirectory,
			{},
		);
		expect(r.map((e) => e.name)).toEqual(["alice"]);
	});

	test("STATION: an actor of org A asking for org A reads A's directory", async () => {
		const w = await world();
		const r = await dir(w, {
			verifiedOrg: claim(A),
			verifiedActor: actor(w, A, "alice"),
		});
		expect(r.map((e) => e.name)).toEqual(["alice"]);
	});

	test("STATION (foreign): an unflagged actor of org OP asking for org A is REFUSED", async () => {
		const w = await world();
		const out = await codeOf(
			dir(w, { verifiedOrg: claim(A), verifiedActor: actor(w, OP, "opa") }),
		);
		expect(out).toContain("RBAC_DENIED");
		expect(out).toContain("actor-outside-org");
	});

	test("COORD: a flagged actor of org OP asking for org A reads A's directory", async () => {
		const w = await world();
		await flag(w, OP, "opa", true);
		const r = await dir(w, {
			verifiedOrg: claim(A),
			verifiedActor: actor(w, OP, "opa"),
		});
		expect(r.map((e) => e.name)).toEqual(["alice"]);
	});

	test("INACTIVE: a deactivated actor whose row still carries fleetReader=true is REFUSED a foreign org", async () => {
		const w = await world();
		await flagThenDeactivate(w, OP, "opa");
		const out = await codeOf(
			dir(w, { verifiedOrg: claim(A), verifiedActor: actor(w, OP, "opa") }),
		);
		expect(out).toContain("VERIFIED_ACTOR_INACTIVE");
		expect(out).toContain("orgRoster:getMyAgentDirectory");
	});

	test("CLAIMLESS, switch ON: a master with a verified org and no actor is REFUSED, typed", async () => {
		const w = await world();
		await setClaimlessRefused(w, true);
		const out = await codeOf(dir(w, { verifiedOrg: claim(A) }));
		expect(out).toContain("RBAC_DENIED");
		expect(out).toContain("actor-required");
		expect(out).toContain("orgRoster:getMyAgentDirectory");
	});
});

describe("orgRoster:getAgentDirectoryForAccessToken — same narrowing by the token's org", () => {
	const dir = (w: World, extra: Record<string, unknown>) =>
		q<Array<{ name: string }>>(
			asMaster(w.t),
			api.orgRoster.getAgentDirectoryForAccessToken,
			extra,
		);

	test("STATION: an actor of org A with A's token reads A's directory", async () => {
		const w = await world();
		const r = await dir(w, {
			tokenHash: `tok-${A}`,
			verifiedOrg: claim(A),
			verifiedActor: actor(w, A, "alice"),
		});
		expect(r.map((e) => e.name)).toEqual(["alice"]);
	});

	test("STATION (foreign): an unflagged actor of org OP with B's token is REFUSED", async () => {
		const w = await world();
		const out = await codeOf(
			dir(w, {
				tokenHash: `tok-${B}`,
				verifiedOrg: claim(B),
				verifiedActor: actor(w, OP, "opa"),
			}),
		);
		expect(out).toContain("RBAC_DENIED");
		expect(out).toContain("actor-outside-org");
	});

	test("COORD: a flagged actor of org OP with B's token reads B's directory", async () => {
		const w = await world();
		await flag(w, OP, "opa", true);
		const r = await dir(w, {
			tokenHash: `tok-${B}`,
			verifiedOrg: claim(B),
			verifiedActor: actor(w, OP, "opa"),
		});
		expect(r.map((e) => e.name)).toEqual(["bob"]);
	});

	test("INACTIVE: a deactivated actor whose row still carries fleetReader=true is REFUSED a foreign token's org", async () => {
		const w = await world();
		await flagThenDeactivate(w, OP, "opa");
		const out = await codeOf(
			dir(w, {
				tokenHash: `tok-${B}`,
				verifiedOrg: claim(B),
				verifiedActor: actor(w, OP, "opa"),
			}),
		);
		expect(out).toContain("VERIFIED_ACTOR_INACTIVE");
		expect(out).toContain("orgRoster:getAgentDirectoryForAccessToken");
	});

	test("CLAIMLESS, switch ON: a master with a token and no actor is REFUSED, typed", async () => {
		const w = await world();
		await setClaimlessRefused(w, true);
		const out = await codeOf(dir(w, { tokenHash: `tok-${B}` }));
		expect(out).toContain("RBAC_DENIED");
		expect(out).toContain("actor-required");
		expect(out).toContain("orgRoster:getAgentDirectoryForAccessToken");
	});
});

describe("orgRoster:getForAccessToken and getMyOrgRoster — proved to stay inside the org, left unchanged", () => {
	test("a master with A's token reads A's roster names and never B's, with or without a claim", async () => {
		const w = await world();
		const m = asMaster(w.t);
		const own = await q<string[]>(m, api.orgRoster.getForAccessToken, {
			tokenHash: `tok-${A}`,
		});
		expect(own).toEqual(["alice"]);
		const claimed = await q<string[]>(m, api.orgRoster.getForAccessToken, {
			tokenHash: `tok-${A}`,
			verifiedOrg: claim(A),
		});
		expect(claimed).toEqual(["alice"]);
		expect([...own, ...claimed]).not.toContain("bob");
		expect([...own, ...claimed]).not.toContain("opa");
	});

	test("a master with A's token and a claim naming B is refused: no B row is returned", async () => {
		const w = await world();
		const out = await codeOf(
			q(asMaster(w.t), api.orgRoster.getForAccessToken, {
				tokenHash: `tok-${A}`,
				verifiedOrg: claim(B),
			}),
		);
		expect(out).toContain("RBAC_DENIED");
		expect(out).toContain("token-outside-verified-org");
	});

	test("getMyOrgRoster lists no agent of any org for a master: an operator-agent claim answers the wildcard sentinel, an org claim answers that org's names", async () => {
		const w = await world();
		expect(await q(asMaster(w.t), api.orgRoster.getMyOrgRoster, {})).toEqual(["*"]);
		expect(
			await q(asMaster(w.t), api.orgRoster.getMyOrgRoster, { verifiedOrg: claim(A) }),
		).toEqual(["alice"]);
	});
});

describe("claimless-master switch default", () => {
	test("DEFAULT OFF: with no switch row a claimless master is served on all three doors, not refused", async () => {
		const w = await world();
		const rows = await q(asMaster(w.t), api.profiles.listProfiles, {});
		expect(Array.isArray(rows)).toBe(true);
		expect(idsOf(rows)).toEqual(
			[w.profile.opa, w.profile.alice, w.profile.bob].sort(),
		);
		const mine = await q<Array<{ name: string }>>(
			asMaster(w.t),
			api.orgRoster.getMyAgentDirectory,
			{ verifiedOrg: claim(A) },
		);
		expect(Array.isArray(mine)).toBe(true);
		const byToken = await q<Array<{ name: string }>>(
			asMaster(w.t),
			api.orgRoster.getAgentDirectoryForAccessToken,
			{ tokenHash: `tok-${B}` },
		);
		expect(Array.isArray(byToken)).toBe(true);
	});
});
