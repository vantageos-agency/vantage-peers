/// <reference types="vite/client" />
/**
 * The owner check on a presented agent secret now lives at ONE door:
 * `agentCredentials:resolveAgentCredential` (PR #1547). The two other doors that
 * used to resolve a presented secret (`requireAgentCredentialMatch` and
 * `callerActorOf`, reached through a public `agentCredentialSecret` argument)
 * are gone: no credential travels as an argument of a public function (task
 * k17a9w20vqxe1qtn5e42nkpyh18fdz5a), so a call carries the MCP's own
 * `verifiedActor` instead, and the owner check runs where the MCP resolves the
 * header.
 *
 * VantagePeers Cloud (multi-tenant). Task k1778c2hvae8e8vz9f5bbbbbb98g62hw, item 4b.
 *
 * POLES (at resolveAgentCredential, as the service account)
 *   PRESENT          owner set + live orgMembership          -> resolves
 *   REFUSED owner    agent without ownerPersonId             -> refused (owner-missing)
 *   REFUSED member   owner set, no membership row            -> refused (agent-owner-not-member)
 *   REFUSED tombstone membership row with deletedAt          -> refused (agent-owner-not-member)
 *   RETIRED          a call that still sends the secret as an argument is rejected
 *                    by the validator (convex/__tests__/noArgumentBorneCredential.test.ts)
 */
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { describe, expect, test } from "vitest";
import { api } from "../_generated/api";
import schema from "../schema";
import { agentIdOf } from "../../tests/lib/agentIdOf";
import { ownAgent, ownerOf, tombstoneOwnerMembership } from "../../tests/lib/ownAgent";
import { seedFleetAgents } from "../../tests/lib/seedFleetAgents";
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

const ORG = "org-o";

async function seedOrg(t: T) {
	await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: ORG,
			clerkOrgId: testClerkOrgId(ORG),
			allowedOrchestrators: ["b"],
			scopes: ["view-own-tasks"],
			displayName: ORG,
			isActive: true,
			createdAt: Date.now(),
		});
	});
}

const adminOf = (t: T) =>
	t.withIdentity({
		subject: `admin-of-${ORG}`,
		org_slug: ORG,
		org_id: testClerkOrgId(ORG),
		org_role: "org:admin",
	} as Parameters<typeof t.withIdentity>[0]);

const asServiceAccount = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" });

/** An org with agent "b" and its minted secret; NO owner yet. */
async function mintUnowned(t: T): Promise<string> {
	await seedFleetAgents(t, ["b"]);
	await seedOrg(t);
	await adminOf(t).mutation(api.agents.registerAgent, { name: "b" });
	const minted = await adminOf(t).mutation(
		api.agentCredentials.mintAgentCredential,
		{ agentId: await agentIdOf(t, ORG, "b") },
	);
	return minted.secret;
}

async function setOwnerWithoutMembership(t: T) {
	const id = await agentIdOf(t, ORG, "b");
	await t.run(async (ctx) => {
		await ctx.db.patch(id, { ownerPersonId: ownerOf(ORG) });
	});
}

async function refusalOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		const data = (e as { data?: unknown }).data;
		return typeof data === "string" ? data : String(e);
	}
	throw new Error("expected a refusal, got a success");
}

const resolveAsB = (t: T, secret: string) =>
	asServiceAccount(t).query(api.agentCredentials.resolveAgentCredential, {
		presentedSecret: secret,
	});

function expectRefused(text: string, reason: string) {
	expect(text).toContain("RBAC_DENIED");
	expect(text).toContain(reason);
}

describe("resolveAgentCredential — owner check", () => {
	test("PRESENT: owned agent with a live membership resolves to its actor", async () => {
		const t = createT();
		const secret = await mintUnowned(t);
		await ownAgent(t, ORG, "b");
		expect(await resolveAsB(t, secret)).toMatchObject({
			agentId: await agentIdOf(t, ORG, "b"),
			orgSlug: ORG,
		});
	});

	test("REFUSED owner missing", async () => {
		const t = createT();
		const secret = await mintUnowned(t);
		expectRefused(await refusalOf(resolveAsB(t, secret)), "owner-missing");
	});

	test("REFUSED owner not a member", async () => {
		const t = createT();
		const secret = await mintUnowned(t);
		await setOwnerWithoutMembership(t);
		expectRefused(await refusalOf(resolveAsB(t, secret)), "agent-owner-not-member");
	});

	test("REFUSED tombstoned membership", async () => {
		const t = createT();
		const secret = await mintUnowned(t);
		await ownAgent(t, ORG, "b");
		expect(await resolveAsB(t, secret)).toBeTruthy();
		await tombstoneOwnerMembership(t, ORG, 5);
		expectRefused(await refusalOf(resolveAsB(t, secret)), "agent-owner-not-member");
	});
});
