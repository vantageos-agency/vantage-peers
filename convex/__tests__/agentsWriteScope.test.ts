/// <reference types="vite/client" />
//
// Write-scope poles (task k178wah61pt890dwj10xsesxj98dh9fb) for the tables written by
// the agent registry doors: agents, agent_relations, agentLinks, agent_credentials.
// The scoped caller is the org:admin of a CLIENT organisation (these doors admit no
// plain member), never the service account.

import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api } from "../_generated/api";
import type { Id, TableNames } from "../_generated/dataModel";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];

const A = "org-a";
const B = "org-b";
const ADMIN_A = "user_admin_a";
const ADMIN_B = "user_admin_b";

const admin = (t: T, org: string, subject: string) =>
	t.withIdentity({
		subject,
		org_slug: org,
		org_id: testClerkOrgId(org),
		org_role: "org:admin",
	} as Identity);
const adminA = (t: T) => admin(t, A, ADMIN_A);
const adminB = (t: T) => admin(t, B, ADMIN_B);
/** Signed in, no organisation claim of any kind. */
const preOrg = (t: T) => t.withIdentity({ subject: "user_no_org" } as Identity);
const service = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" } as Identity);

async function world() {
	const t = createT();
	const ids = await t.run(async (ctx) => {
		for (const [slug, subject] of [
			[A, ADMIN_A],
			[B, ADMIN_B],
		] as const) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: ["seat"],
				scopes: ["view-own-tasks"],
				displayName: slug,
				isActive: true,
				createdAt: 1,
			});
			await ctx.db.insert("orgMembership", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				clerkUserId: subject,
				role: "admin",
				createdAt: 1,
				updatedAt: 1,
			});
		}
		const agent = (orgSlug: string, name: string) =>
			ctx.db.insert("agents", {
				orgSlug,
				clerkOrgId: testClerkOrgId(orgSlug),
				name,
				normalizedName: name,
				isActive: true,
				createdAt: 1,
			});
		return {
			a1: await agent(A, "alpha"),
			a2: await agent(A, "amber"),
			b1: await agent(B, "bravo"),
			b2: await agent(B, "birch"),
		};
	});
	return { t, ...ids };
}
type World = Awaited<ReturnType<typeof world>>;

const rows = <N extends TableNames>(t: T, table: N) =>
	t.run((ctx) => ctx.db.query(table).collect());

const ofOrg = async <N extends TableNames>(t: T, table: N, org: string) =>
	(await rows(t, table)).filter((r) => {
		const row = r as {
			orgSlug?: string;
			clerkOrgId?: string;
			toOrgId?: string;
		};
		return (
			row.orgSlug === org ||
			row.clerkOrgId === testClerkOrgId(org) ||
			row.toOrgId === testClerkOrgId(org)
		);
	});

/** The refusal text of a call that must be refused. */
async function refusal(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		if (e instanceof ConvexError) return String(e.data);
		throw e;
	}
	throw new Error("expected a refusal, the call succeeded");
}

/** Signed-in-no-org and anonymous are both refused by every call, and `table` is untouched. */
async function expectNoCallerRefused<N extends TableNames>(
	w: World,
	table: N,
	calls: (c: ReturnType<typeof preOrg> | T) => Array<() => Promise<unknown>>,
) {
	const before = await rows(w.t, table);
	for (const call of calls(preOrg(w.t))) {
		const msg = await refusal(call());
		expect(msg).toContain(
			"RBAC_DENIED: The credential carries no verified organisation.",
		);
		expect(msg).toContain("no-verified-organisation");
	}
	for (const call of calls(w.t)) {
		const msg = await refusal(call());
		expect(msg).toContain("RBAC_DENIED");
		expect(msg).toContain("no-verified-subject");
	}
	expect(await rows(w.t, table)).toEqual(before);
}

// ── agents ──────────────────────────────────────────────────────────────────
describe("agents write scope", () => {
	test("agents: W1 derives: registerAgent stores the caller's own orgSlug and clerkOrgId with no org argument", async () => {
		const w = await world();
		const id = await adminA(w.t).mutation(api.agents.registerAgent, {
			name: "new-one",
		});
		expect(await w.t.run((ctx) => ctx.db.get(id))).toMatchObject({
			orgSlug: A,
			clerkOrgId: testClerkOrgId(A),
			name: "new-one",
		});
	});

	test("agents: W2 foreign: an org-b slug is ignored on register and org-b's agent cannot be changed", async () => {
		const w = await world();
		const before = await ofOrg(w.t, "agents", B);
		const id = await adminA(w.t).mutation(api.agents.registerAgent, {
			name: "new-one",
			orgSlug: B,
		});
		expect(await w.t.run((ctx) => ctx.db.get(id))).toMatchObject({
			orgSlug: A,
			clerkOrgId: testClerkOrgId(A),
		});
		const calls = [
			adminA(w.t).mutation(api.agents.setAgentAddress, {
				agentId: w.b1,
				address: "https://x",
			}),
			adminA(w.t).mutation(api.agents.deactivateAgent, { agentId: w.b1 }),
			adminA(w.t).mutation(api.agents.reactivateAgent, { agentId: w.b1 }),
			adminA(w.t).mutation(api.agents.renameAgent, {
				agentId: w.b1,
				newName: "taken-over",
			}),
		];
		for (const call of calls)
			expect(await refusal(call)).toContain("RBAC_DENIED");
		// provisioning naming org-b's slug: its admin path is org-b's admin only.
		expect(
			await refusal(
				adminA(w.t).mutation(api.oauth.provisionOrganization, {
					clerkOrgSlug: B,
					clerkOrgId: testClerkOrgId(B),
					displayName: B,
					orchestrators: [{ name: "intruder" }],
				}),
			),
		).toContain("RBAC_DENIED");
		expect(await ofOrg(w.t, "agents", B)).toEqual(before);
	});

	test("agents: W3 refuse: signed in with no organisation, or anonymous, no registry door writes", async () => {
		const w = await world();
		await expectNoCallerRefused(w, "agents", (c) => [
			() =>
				c.mutation(api.agents.registerAgent, { name: "new-one", orgSlug: A }),
			() =>
				c.mutation(api.agents.setAgentAddress, {
					agentId: w.a1,
					address: "https://x",
				}),
			() => c.mutation(api.agents.deactivateAgent, { agentId: w.a1 }),
			() => c.mutation(api.agents.reactivateAgent, { agentId: w.a1 }),
			() =>
				c.mutation(api.agents.renameAgent, { agentId: w.a1, newName: "other" }),
		]);
	});

	test("agents: W4 master: the service account provisions an organisation and its seat agents carry that org's keys", async () => {
		const { t } = await world();
		await service(t).mutation(api.oauth.provisionOrganizationAsService, {
			clerkOrgSlug: "org-new",
			clerkOrgId: testClerkOrgId("org-new"),
			displayName: "New",
			orchestrators: [{ name: "nova" }],
		});
		const created = (await rows(t, "agents")).filter((r) => r.name === "nova");
		expect(created).toHaveLength(1);
		expect(created[0]).toMatchObject({
			orgSlug: "org-new",
			clerkOrgId: testClerkOrgId("org-new"),
			isActive: true,
		});
	});
});

// ── agent_relations ─────────────────────────────────────────────────────────
const linkB = (w: World) =>
	adminB(w.t).mutation(api.agentRelations.linkChild, {
		parentAgentId: w.b1,
		childAgentId: w.b2,
	});

describe("agent_relations write scope", () => {
	test("agent_relations: W1 derives: linkChild stores the caller's own orgSlug and clerkOrgId with no org argument", async () => {
		const w = await world();
		const id = await adminA(w.t).mutation(api.agentRelations.linkChild, {
			parentAgentId: w.a1,
			childAgentId: w.a2,
		});
		expect(await w.t.run((ctx) => ctx.db.get(id))).toMatchObject({
			orgSlug: A,
			clerkOrgId: testClerkOrgId(A),
			parentName: "alpha",
			childName: "amber",
		});
	});

	test("agent_relations: W2 foreign: org-b agents and edges are out of reach, an org-b slug is ignored", async () => {
		const w = await world();
		await linkB(w);
		const before = await ofOrg(w.t, "agent_relations", B);
		for (const call of [
			adminA(w.t).mutation(api.agentRelations.linkChild, {
				parentAgentId: w.b1,
				childAgentId: w.b2,
			}),
			adminA(w.t).mutation(api.agentRelations.linkChild, {
				parentAgentId: w.a1,
				childAgentId: w.b2,
			}),
			adminA(w.t).mutation(api.agentRelations.unlinkChild, {
				parentAgentId: w.b1,
				childAgentId: w.b2,
			}),
		]) {
			expect(await refusal(call)).toContain("RBAC_DENIED");
		}
		const id = await adminA(w.t).mutation(api.agentRelations.linkChild, {
			orgSlug: B,
			parentAgentId: w.a1,
			childAgentId: w.a2,
		});
		expect(await w.t.run((ctx) => ctx.db.get(id))).toMatchObject({
			orgSlug: A,
			clerkOrgId: testClerkOrgId(A),
		});
		expect(await ofOrg(w.t, "agent_relations", B)).toEqual(before);
	});

	test("agent_relations: W3 refuse: signed in with no organisation, or anonymous, no edge is written or removed", async () => {
		const w = await world();
		await linkB(w);
		await expectNoCallerRefused(w, "agent_relations", (c) => [
			() =>
				c.mutation(api.agentRelations.linkChild, {
					parentAgentId: w.a1,
					childAgentId: w.a2,
				}),
			() =>
				c.mutation(api.agentRelations.unlinkChild, {
					parentAgentId: w.b1,
					childAgentId: w.b2,
				}),
		]);
	});

	test("agent_relations: W4 master: there is no service-account write path, both doors refuse it and nothing changes", async () => {
		const w = await world();
		await linkB(w);
		const before = await rows(w.t, "agent_relations");
		for (const call of [
			service(w.t).mutation(api.agentRelations.linkChild, {
				parentAgentId: w.a1,
				childAgentId: w.a2,
			}),
			service(w.t).mutation(api.agentRelations.unlinkChild, {
				parentAgentId: w.b1,
				childAgentId: w.b2,
			}),
		]) {
			expect(await refusal(call)).toContain("RBAC_DENIED");
		}
		expect(await rows(w.t, "agent_relations")).toEqual(before);
	});
});

// ── agentLinks ──────────────────────────────────────────────────────────────
const REASON = "coordination between the two organisations";
/** org-b's admin lets org-a's alpha reach bravo. */
const grantIntoB = (w: World) =>
	adminB(w.t).mutation(api.agentLinks.grant, {
		fromAgentId: w.a1,
		toAgentId: w.b1,
		reason: REASON,
	});

describe("agentLinks write scope", () => {
	test("agentLinks: W1 derives: grant stores the target organisation's orgSlug and org ids from the stored agent rows", async () => {
		const w = await world();
		const id = await adminA(w.t).mutation(api.agentLinks.grant, {
			fromAgentId: w.b1,
			toAgentId: w.a1,
			reason: REASON,
		});
		expect(await w.t.run((ctx) => ctx.db.get(id))).toMatchObject({
			orgSlug: A,
			toOrgId: testClerkOrgId(A),
			fromOrgId: testClerkOrgId(B),
			grantedBy: ADMIN_A,
		});
	});

	test("agentLinks: W2 foreign: an org-a admin can neither grant into org-b nor revoke org-b's link", async () => {
		const w = await world();
		await grantIntoB(w);
		const before = await rows(w.t, "agentLinks");
		for (const call of [
			adminA(w.t).mutation(api.agentLinks.grant, {
				fromAgentId: w.a2,
				toAgentId: w.b1,
				reason: REASON,
			}),
			adminA(w.t).mutation(api.agentLinks.revoke, {
				fromAgentId: w.a1,
				toAgentId: w.b1,
			}),
		]) {
			expect(await refusal(call)).toContain("RBAC_DENIED");
		}
		expect(await rows(w.t, "agentLinks")).toEqual(before);
	});

	test("agentLinks: W3 refuse: signed in with no organisation, or anonymous, no link is granted or revoked", async () => {
		const w = await world();
		await grantIntoB(w);
		await expectNoCallerRefused(w, "agentLinks", (c) => [
			() =>
				c.mutation(api.agentLinks.grant, {
					fromAgentId: w.b1,
					toAgentId: w.a1,
					reason: REASON,
				}),
			() =>
				c.mutation(api.agentLinks.revoke, {
					fromAgentId: w.a1,
					toAgentId: w.b1,
				}),
		]);
	});

	test("agentLinks: W4 master: there is no service-account write path, both doors refuse it and nothing changes", async () => {
		const w = await world();
		await grantIntoB(w);
		const before = await rows(w.t, "agentLinks");
		for (const call of [
			service(w.t).mutation(api.agentLinks.grant, {
				fromAgentId: w.b1,
				toAgentId: w.a1,
				reason: REASON,
			}),
			service(w.t).mutation(api.agentLinks.revoke, {
				fromAgentId: w.a1,
				toAgentId: w.b1,
			}),
		]) {
			expect(await refusal(call)).toContain("RBAC_DENIED");
		}
		expect(await rows(w.t, "agentLinks")).toEqual(before);
	});
});

// ── agent_credentials ───────────────────────────────────────────────────────
const mintB = (w: World) =>
	adminB(w.t).mutation(api.agentCredentials.mintAgentCredential, {
		agentId: w.b1,
	});

describe("agent_credentials write scope", () => {
	test("agent_credentials: W1 derives: mintAgentCredential stores the caller's own orgSlug and clerkOrgId with no org argument", async () => {
		const w = await world();
		await adminA(w.t).mutation(api.agentCredentials.mintAgentCredential, {
			agentId: w.a1,
		});
		const stored = await rows(w.t, "agent_credentials");
		expect(stored).toHaveLength(1);
		expect(stored[0]).toMatchObject({
			orgSlug: A,
			clerkOrgId: testClerkOrgId(A),
			agentId: w.a1,
			isActive: true,
		});
	});

	test("agent_credentials: W2 foreign: org-b's credential cannot be minted, revoked or swept, an org-b slug is ignored", async () => {
		const w = await world();
		await mintB(w);
		const before = await ofOrg(w.t, "agent_credentials", B);
		for (const call of [
			adminA(w.t).mutation(api.agentCredentials.mintAgentCredential, {
				agentId: w.b1,
			}),
			adminA(w.t).mutation(api.agentCredentials.revokeAgentCredential, {
				agentId: w.b1,
			}),
			adminA(w.t).mutation(api.agents.deactivateAgent, { agentId: w.b1 }),
			adminA(w.t).mutation(api.agents.reactivateAgent, { agentId: w.b1 }),
		]) {
			expect(await refusal(call)).toContain("RBAC_DENIED");
		}
		await adminA(w.t).mutation(api.agentCredentials.mintAgentCredential, {
			agentId: w.a1,
			orgSlug: B,
		});
		const own = (await rows(w.t, "agent_credentials")).filter(
			(r) => r.agentId === w.a1,
		);
		expect(own).toHaveLength(1);
		expect(own[0]).toMatchObject({ orgSlug: A, clerkOrgId: testClerkOrgId(A) });
		expect(await ofOrg(w.t, "agent_credentials", B)).toEqual(before);
	});

	test("agent_credentials: W3 refuse: signed in with no organisation, or anonymous, no credential is written or revoked", async () => {
		const w = await world();
		await mintB(w);
		await expectNoCallerRefused(w, "agent_credentials", (c) => [
			() =>
				c.mutation(api.agentCredentials.mintAgentCredential, { agentId: w.a1 }),
			() =>
				c.mutation(api.agentCredentials.revokeAgentCredential, {
					agentId: w.b1,
				}),
			() => c.mutation(api.agents.deactivateAgent, { agentId: w.b1 }),
		]);
	});

	test("agent_credentials: W4 master: there is no service-account write path, mint and revoke refuse it and nothing changes", async () => {
		const w = await world();
		await mintB(w);
		const before = await rows(w.t, "agent_credentials");
		for (const call of [
			service(w.t).mutation(api.agentCredentials.mintAgentCredential, {
				agentId: w.a1,
			}),
			service(w.t).mutation(api.agentCredentials.revokeAgentCredential, {
				agentId: w.b1,
			}),
		]) {
			expect(await refusal(call)).toContain("RBAC_DENIED");
		}
		expect(await rows(w.t, "agent_credentials")).toEqual(before);
	});
});
