/// <reference types="vite/client" />
// allow-missing-refs: new test file created by the specialist
/**
 * A system notice takes the organisation of the task it speaks of (task
 * k1750je84hrvezsfesyg4h9xz18mwkzv; ruling of 2026-12-28, replacing the earlier
 * one that left a fleet waiter's notice unstamped).
 *
 *   waiter with an org ID  -> notice and receipt stamped tenantOrgId = that ID,
 *                             tenantId = the org's slug, fleet included
 *   waiter with no org ID  -> notice and receipt stay unstamped
 */

import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { insertTaskRow, seedFleetAgents } from "../../tests/lib/seedFleetAgents";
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

const CLIENT = "client-w";
const CLIENT_ID = testClerkOrgId(CLIENT) as string;
const OPERATOR = "fleet-operator";
const OPERATOR_ID = testClerkOrgId(OPERATOR) as string;
const OTHER = "client-x";
const OTHER_ID = testClerkOrgId(OTHER) as string;
const SERVICE = process.env.CLERK_SERVICE_ACCOUNT_USER_ID as string;

type Closing = "complete" | "fail" | "erase";

async function scenario(
	waiterOrg:
		| "client"
		| "client-id-only"
		| "fleet"
		| "operator"
		| "operator-id-only",
	closing: Closing,
) {
	const isClient = waiterOrg === "client" || waiterOrg === "client-id-only";
	const t = convexTest(schema, modules);
	await seedFleetAgents(t, ["eta", "sigma"]);
	const { blockerId, waiterId } = await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: CLIENT,
			clerkOrgId: CLIENT_ID,
			allowedOrchestrators: ["cw-agent"],
			scopes: ["view-own-tasks"],
			displayName: CLIENT,
			isActive: true,
			createdAt: 5,
		});
		// The client org's own agent, so its tasks carry assignee IDs and its
		// blocker can be closed by it.
		const clientAgentId = await ctx.db.insert("agents", {
			orgSlug: CLIENT,
			clerkOrgId: CLIENT_ID,
			name: "cw-agent",
			normalizedName: "cw-agent",
			isActive: true,
			createdAt: 1,
		});
		const blockerId = await insertTaskRow(ctx, {
			title: "blocker",
			assignedTo: isClient ? "cw-agent" : "eta",
			createdBy: isClient ? "cw-agent" : "eta",
			priority: "medium",
			status: "in_progress",
			// The blocker is of the waiter's own organisation: a pointer across
			// organisations is skipped by the unblock loop (blockTaskOrgScope.test.ts).
			...(isClient ? { orgId: CLIENT, clerkOrgId: CLIENT_ID } : {}),
			createdAt: 1,
			updatedAt: 1,
		});
		const waiterId = await insertTaskRow(ctx, {
			title: "waiter",
			assignedTo: isClient ? "cw-agent" : "sigma",
			createdBy: isClient ? "cw-agent" : "sigma",
			priority: "medium",
			status: "blocked",
			blockedOnTaskId: blockerId,
			...(waiterOrg === "client" ? { orgId: CLIENT, clerkOrgId: CLIENT_ID } : {}),
			// The permanent ID and no slug. The assignee ID is given here: with no
			// slug the fixture would look the label up in the operator org.
			...(waiterOrg === "client-id-only"
				? { clerkOrgId: CLIENT_ID, assignedToId: clientAgentId }
				: {}),
			// A task created before 2026-10-29 carries the operator org stamp: still the fleet's.
			...(waiterOrg === "operator"
				? {
						orgId: "fleet-operator",
						clerkOrgId: testClerkOrgId("fleet-operator"),
					}
				: {}),
			// The fleet's write stamp today: the permanent ID, no slug.
			...(waiterOrg === "operator-id-only"
				? { clerkOrgId: testClerkOrgId("fleet-operator") }
				: {}),
			createdAt: 2,
			updatedAt: 2,
		});
		return { blockerId, waiterId };
	});
	// A client org's blocker is closed by a member of that org; the fleet's by the
	// service account acting as its agent.
	if (isClient) {
		await t.run(async (ctx) => {
			await ctx.db.insert("memberWriterRoles", {
				roles: ["org:admin", "org:editor"],
				updatedAt: 1,
			});
		});
	}
	const svc =
		isClient
			? t.withIdentity({
					subject: "user-w",
					org_slug: CLIENT,
					org_id: CLIENT_ID,
					org_role: "org:admin",
				} as Parameters<typeof t.withIdentity>[0])
			: t.withIdentity({ subject: SERVICE });
	const closer = isClient ? undefined : "eta";
	if (closing === "erase") {
		await t.mutation(internal.erase.eraseRowFleet, {
			table: "tasks",
			rowId: blockerId,
		});
	} else if (closing === "complete") {
		await svc.mutation(api.tasks.complete, {
			taskId: blockerId,
			callerOrchestrator: closer,
			completionNote: "Merged PR #667, all tests pass 18/18",
		});
	} else {
		await svc.mutation(api.tasks.failTask, {
			taskId: blockerId,
			callerOrchestrator: closer,
			failureNote: "The prerequisite could not be built, 0/3 gates pass",
		});
	}
	const rows = await t.run(async (ctx) => ({
		notices: (await ctx.db.query("messages").collect()).filter(
			(m) => m.content.includes(waiterId),
		),
		receipts: await ctx.db.query("messageReceipts").collect(),
	}));
	return { t, rows };
}

type Scenario = Awaited<ReturnType<typeof scenario>>;

describe("unblockWaitersOn stamps the notice with the waiter's organisation", () => {
	for (const closing of ["complete", "fail"] as const) {
		test(`TENANT waiter (${closing}): notice and receipt carry the waiter's org and its own org reads them`, async () => {
			const { t, rows } = await scenario("client", closing);
			expect(rows.notices).toHaveLength(1);
			expect(rows.notices[0].tenantId).toBe(CLIENT);
			expect(rows.notices[0].tenantOrgId).toBe(CLIENT_ID);
			expect(rows.receipts).toHaveLength(1);
			expect(rows.receipts[0].tenantId).toBe(CLIENT);
			expect(rows.receipts[0].tenantOrgId).toBe(CLIENT_ID);
			const member = t.withIdentity({
				subject: "user-w",
				org_slug: CLIENT,
				org_id: CLIENT_ID,
				org_role: "org:admin",
			} as Parameters<typeof t.withIdentity>[0]);
			const seen = await member.query(api.messages.checkNewMessages, {
				recipient: "cw-agent",
			});
			expect(seen.map((m) => m.from)).toEqual(["system"]);
		});

		test(`TENANT waiter (${closing}): the claimless fleet service account does not read the stamped notice by name`, async () => {
			const { t, rows } = await scenario("client", closing);
			expect(rows.receipts).toHaveLength(1);
			expect(rows.receipts[0].recipient).toBe("cw-agent");
			expect(rows.receipts[0].readAt).toBeUndefined();
			const svc = t.withIdentity({ subject: SERVICE });
			const byName = { recipient: "cw-agent" };
			expect(await svc.query(api.messages.checkNewMessages, byName)).toEqual([]);
			expect(
				(await svc.query(api.messages.checkNewMessagesEnvelope, byName))
					.messages,
			).toEqual([]);
			expect(
				await svc.query(api.messages.getUnreadCount, {
					orchestratorId: "cw-agent",
				}),
			).toBe(0);
		});

		test.each(["operator", "operator-id-only"] as const)(`OPERATOR-org waiter (%s, ${closing}): notice and receipt carry the operator org's stamp`, async (shape) => {
			const { rows } = await scenario(shape, closing);
			expect(rows.notices).toHaveLength(1);
			expect(rows.receipts).toHaveLength(1);
			for (const row of [rows.notices[0], rows.receipts[0]]) {
				expect(row.tenantId).toBe(OPERATOR);
				expect(row.tenantOrgId).toBe(OPERATOR_ID);
			}
		});

		test(`waiter WITHOUT an organisation (${closing}): notice unstamped, still received`, async () => {
			const { t, rows } = await scenario("fleet", closing);
			expect(rows.notices).toHaveLength(1);
			expect(rows.receipts).toHaveLength(1);
			for (const row of [rows.notices[0], rows.receipts[0]]) {
				expect(row.tenantId).toBeUndefined();
				expect(row.tenantOrgId).toBeUndefined();
			}
			const svc = t.withIdentity({ subject: SERVICE });
			expect(
				await svc.query(api.messages.checkNewMessages, { recipient: "sigma" }),
			).toHaveLength(1);
			expect(
				await svc.query(api.messages.getUnreadCount, { orchestratorId: "sigma" }),
			).toBe(1);
		});
	}
});

test("ERASED blocker: the notice and its receipt carry the waiter's organisation", async () => {
	const { rows } = await scenario("client", "erase");
	expect(rows.notices).toHaveLength(1);
	expect(rows.notices[0].content).toContain("was erased by its owner");
	expect(rows.receipts).toHaveLength(1);
	for (const row of [rows.notices[0], rows.receipts[0]]) {
		expect(row.tenantId).toBe(CLIENT);
		expect(row.tenantOrgId).toBe(CLIENT_ID);
	}
});

test("client waiter with a permanent ID and no slug: notice and receipt carry tenantOrgId and no tenantId", async () => {
	const { rows } = await scenario("client-id-only", "complete");
	expect(rows.notices).toHaveLength(1);
	expect(rows.receipts).toHaveLength(1);
	for (const row of [rows.notices[0], rows.receipts[0]]) {
		expect(row.tenantOrgId).toBe(CLIENT_ID);
		expect(row.tenantId).toBeUndefined();
	}
});

const member = (t: Scenario["t"], slug: string, id: string) =>
	t.withIdentity({
		subject: `user-of-${slug}`,
		org_slug: slug,
		org_id: id,
		org_role: "org:member",
	} as Parameters<Scenario["t"]["withIdentity"]>[0]);

/** Another client org with an agent of the SAME name as the waiter's, and a roster naming it. */
async function seedReaders(t: Scenario["t"], name: string) {
	return await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: OTHER,
			clerkOrgId: OTHER_ID,
			allowedOrchestrators: [name],
			scopes: ["view-own-tasks"],
			displayName: OTHER,
			isActive: true,
			createdAt: 6,
		});
		const operator = (await ctx.db.query("client_org_mapping").collect()).find(
			(m) => m.clerkOrgSlug === OPERATOR,
		);
		if (operator) {
			await ctx.db.patch(operator._id, {
				allowedOrchestrators: ["sigma"],
				scopes: ["view-own-tasks"],
			});
		}
		return await ctx.db.insert("agents", {
			orgSlug: OTHER,
			clerkOrgId: OTHER_ID,
			name,
			normalizedName: name,
			isActive: true,
			createdAt: 1,
		});
	});
}

describe.each([
	{ shape: "operator" as const, name: "sigma", slug: OPERATOR, id: OPERATOR_ID },
	{ shape: "client" as const, name: "cw-agent", slug: CLIENT, id: CLIENT_ID },
])("who reads the notice of a $shape waiter", ({ shape, name, slug, id }) => {
	test("the addressee receives it (both check forms) and counts it unread", async () => {
		const { t } = await scenario(shape, "complete");
		const svc = t.withIdentity({ subject: SERVICE });
		const agentId = await t.run(
			async (ctx) =>
				(await ctx.db.query("agents").collect()).find(
					(a) => a.name === name && a.orgSlug === slug,
				)?._id,
		);
		if (agentId === undefined) throw new Error("no addressee");
		const me = { verifiedActor: { agentId, orgSlug: slug } };
		const bare = await svc.query(api.messages.checkNewMessages, me);
		expect(bare.map((m) => m.from)).toEqual(["system"]);
		const envelope = await svc.query(api.messages.checkNewMessagesEnvelope, me);
		expect(envelope.messages.map((m) => m.from)).toEqual(["system"]);
		expect(await svc.query(api.messages.getUnreadCount, me)).toBe(1);
		if (shape === "operator") {
			const byName = await svc.query(api.messages.checkNewMessages, {
				recipient: name,
			});
			expect(byName).toHaveLength(1);
		}
	});

	test("an agent of another organisation reads it by no message read", async () => {
		const { t, rows } = await scenario(shape, "complete");
		const otherAgent = await seedReaders(t, name);
		const notice = rows.notices[0]._id;
		const svc = t.withIdentity({ subject: SERVICE });
		const stranger = member(t, OTHER, OTHER_ID);
		const me = { verifiedActor: { agentId: otherAgent, orgSlug: OTHER } };
		expect(await svc.query(api.messages.checkNewMessages, me)).toEqual([]);
		expect(
			(await svc.query(api.messages.checkNewMessagesEnvelope, me)).messages,
		).toEqual([]);
		expect(await svc.query(api.messages.getUnreadCount, me)).toBe(0);
		expect(await stranger.query(api.messages.listMessages, {})).toEqual([]);
		expect(
			await stranger.query(api.messages.listByChannel, { channel: name }),
		).toEqual([]);
		expect(await stranger.query(api.messages.listByChannel, {})).toEqual([]);
		expect(
			await stranger.query(api.messages.searchMessagesByKeyword, {
				query: "UNBLOCKED",
			}),
		).toEqual([]);
		await expect(
			stranger.query(api.messages.getById, { messageId: notice }),
		).rejects.toThrow("RBAC_DENIED");
	});
});

test("a member of the operator organisation reads a fleet notice through its org-scoped reads", async () => {
	const { t, rows } = await scenario("operator", "complete");
	await seedReaders(t, "sigma");
	const notice = rows.notices[0]._id;
	const reader = member(t, OPERATOR, OPERATOR_ID);
	const listed = await reader.query(api.messages.listMessages, {});
	expect(listed.map((m) => m._id)).toEqual([notice]);
	const byChannel = await reader.query(api.messages.listByChannel, {
		channel: "sigma",
	});
	expect(Array.isArray(byChannel) && byChannel.map((m) => m._id)).toEqual([notice]);
	const found = await reader.query(api.messages.searchMessagesByKeyword, {
		query: "UNBLOCKED",
	});
	expect(found.map((m) => m._id)).toEqual([notice]);
	expect((await reader.query(api.messages.getById, { messageId: notice }))?._id).toBe(
		notice,
	);
	expect(
		await reader.query(api.messages.getUnreadCount, { orchestratorId: "sigma" }),
	).toBe(1);
});
