/// <reference types="vite/client" />
// allow-missing-refs: new file
//
// VantagePeers Cloud, task k17bqmh6a4b6nw0rzab50tf98x8fyepa.
//
// 1. The admin-role and writer-role refusals are @vantageos/cloud-identity's
//    refusals, on the wire UNCHANGED.
// 2. An agent the transport forwards (`verifiedActor`) is bound to the
//    organisation the call writes in: an agent of another organisation is
//    refused at briefingNotes:create, briefingNotes:update and diary:write, and
//    nothing is written.

import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { operatorClerkOrgId } from "../../tests/lib/operatorClerkOrgId";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { normalizeOrchestratorId } from "../_helpers/normalizeOrchestratorId";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("search"),
	),
);
const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];

const NOW = 1_700_000_000_000;
const SEAT = "seat-x";
const A_ID = "org_BINDA1";
const B_ID = "org_BINDB1";

const asMaster = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" } as Identity);
const asPerson = (t: T, role: string) =>
	t.withIdentity({
		subject: `user-${role}`,
		organizationSlug: "bind-a",
		org_id: A_ID,
		org_role: role,
	} as Identity);

async function world() {
	const t = createT();
	// Seeds the operator org and its service account.
	await asMaster(t).run(async () => {});
	const opId = await operatorClerkOrgId(t);
	if (opId === undefined) throw new Error("no operator org seeded");
	const ids = await t.run(async (ctx) => {
		await ctx.db.insert("memberWriterRoles", {
			roles: ["org:admin", "org:editor"],
			updatedAt: 1,
		});
		const op = (await ctx.db.query("client_org_mapping").collect()).find(
			(r) => r.clerkOrgId === opId,
		);
		if (op === undefined) throw new Error("no operator mapping");
		const agent = (orgSlug: string, clerkOrgId: string) =>
			ctx.db.insert("agents", {
				orgSlug,
				clerkOrgId,
				name: SEAT,
				normalizedName: normalizeOrchestratorId(SEAT),
				isActive: true,
				createdAt: NOW,
			});
		const out: Record<"op" | "a" | "b", Id<"agents">> = {
			op: await agent(op.clerkOrgSlug, opId),
			a: await agent("bind-a", A_ID),
			b: await agent("bind-b", B_ID),
		};
		for (const [slug, clerkOrgId, id] of [
			["bind-a", A_ID, out.a],
			["bind-b", B_ID, out.b],
		] as const) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId,
				allowedOrchestrators: [SEAT],
				allowedAgentIds: [id],
				scopes: ["view-own-tasks"],
				displayName: slug,
				isActive: true,
				createdAt: NOW,
			});
		}
		return { ...out, opSlug: op.clerkOrgSlug };
	});
	return { t, ids };
}

const actor = (agentId: Id<"agents">, orgSlug: string) => ({ agentId, orgSlug });

const noteArgs = {
	title: "t",
	topic: "handoff",
	participants: [SEAT],
	content: "c",
};

const seedNoteOfB = (t: T, authorId: Id<"agents">) =>
	t.run((ctx) =>
		ctx.db.insert("briefingNotes", {
			...noteArgs,
			createdBy: SEAT,
			createdById: authorId,
			createdAt: NOW,
			orgId: "bind-b",
			clerkOrgId: B_ID,
		}),
	);

async function dataOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		const data = (e as { data?: unknown }).data;
		return typeof data === "string" && data.startsWith('"')
			? String(JSON.parse(data))
			: String(data ?? e);
	}
	return "";
}

const count = (t: T, table: "diary" | "briefingNotes") =>
	t.run(async (ctx) => (await ctx.db.query(table).collect()).length);

const otherOrg = (door: string) =>
	`RBAC_DENIED: The verified agent belongs to another organisation than the one this call acts in. (other-organisation, ${door})`;

describe("role refusals are the package's, unchanged", () => {
	const notWriter = (door: string) =>
		`RBAC_DENIED: member role is not a writer role (role-not-writer, ${door})`;

	test("writer role: diary:write", async () => {
		const { t } = await world();
		const args = { date: "2026-10-01", orchestrator: SEAT, content: "c" };
		expect(
			await dataOf(asPerson(t, "org:viewer").mutation(api.diary.write, args)),
		).toBe(notWriter("diary:write"));
		expect(await count(t, "diary")).toBe(0);
		await asPerson(t, "org:editor").mutation(api.diary.write, args);
		expect(await count(t, "diary")).toBe(1);
	});

	test("writer role: briefingNotes:create (human path)", async () => {
		const { t } = await world();
		expect(
			await dataOf(
				asPerson(t, "org:viewer").mutation(api.briefingNotes.create, noteArgs),
			),
		).toBe(notWriter("briefingNotes:create"));
		expect(await count(t, "briefingNotes")).toBe(0);
		await asPerson(t, "org:editor").mutation(
			api.briefingNotes.create,
			noteArgs,
		);
		expect(await count(t, "briefingNotes")).toBe(1);
	});

	test("admin role: briefingNotes:deleteBriefingNote (human path)", async () => {
		const { t } = await world();
		const noteId = await asPerson(t, "org:editor").mutation(
			api.briefingNotes.create,
			noteArgs,
		);
		expect(
			await dataOf(
				asPerson(t, "org:editor").mutation(
					api.briefingNotes.deleteBriefingNote,
					{ noteId },
				),
			),
		).toBe(
			"RBAC_DENIED: The principal's role is not an organisation-admin role. (role-not-admin, briefingNotes:deleteBriefingNote)",
		);
		expect(await count(t, "briefingNotes")).toBe(1);
		await asPerson(t, "org:admin").mutation(
			api.briefingNotes.deleteBriefingNote,
			{ noteId },
		);
		expect(await count(t, "briefingNotes")).toBe(0);
	});
});

describe("briefingNotes:create binds the forwarded agent to the written org", () => {
	test("REFUSED: a client org's agent, no verified org (the note is fleet-owned)", async () => {
		const { t, ids } = await world();
		expect(
			await dataOf(
				asMaster(t).mutation(api.briefingNotes.create, {
					...noteArgs,
					createdBy: SEAT,
					verifiedActor: actor(ids.b, "bind-b"),
				}),
			),
		).toBe(otherOrg("briefingNotes:create"));
		expect(await count(t, "briefingNotes")).toBe(0);
	});

	test("REFUSED: B's agent in a write made for A", async () => {
		const { t, ids } = await world();
		expect(
			await dataOf(
				asMaster(t).mutation(api.briefingNotes.create, {
					...noteArgs,
					createdBy: SEAT,
					verifiedActor: actor(ids.b, "bind-b"),
					verifiedOrg: { orgSlug: "bind-a" },
				}),
			),
		).toBe(otherOrg("briefingNotes:create"));
		expect(await count(t, "briefingNotes")).toBe(0);
	});

	test("ADMITTED: A's seat, with and without an acting org, and the operator's agent", async () => {
		const { t, ids } = await world();
		await asMaster(t).mutation(api.briefingNotes.create, {
			...noteArgs,
			createdBy: SEAT,
			verifiedActor: actor(ids.a, "bind-a"),
			verifiedOrg: { orgSlug: "bind-a" },
		});
		await asMaster(t).mutation(api.briefingNotes.create, {
			...noteArgs,
			createdBy: SEAT,
			verifiedActor: actor(ids.a, "bind-a"),
			verifiedOrg: { orgSlug: "bind-a" },
			// The reserved argument the public builders strip (lib/actingOrg.ts).
			...({ __actingOrg: A_ID } as object),
		});
		await asMaster(t).mutation(api.briefingNotes.create, {
			...noteArgs,
			createdBy: SEAT,
			verifiedActor: actor(ids.op, ids.opSlug),
		});
		expect(await count(t, "briefingNotes")).toBe(3);
	});
});

describe("briefingNotes:update binds the forwarded agent to the written org", () => {
	test("REFUSED: a client org's agent with no verified org; the note is unchanged", async () => {
		const { t, ids } = await world();
		const noteId = await seedNoteOfB(t, ids.b);
		expect(
			await dataOf(
				asMaster(t).mutation(api.briefingNotes.update, {
					noteId,
					callerOrchestrator: SEAT,
					verifiedActor: actor(ids.b, "bind-b"),
					title: "changed",
				}),
			),
		).toBe(otherOrg("briefingNotes:update"));
		expect((await t.run((ctx) => ctx.db.get(noteId)))?.title).toBe("t");
	});

	test("ADMITTED: the same agent in a write made for its own org", async () => {
		const { t, ids } = await world();
		const noteId = await seedNoteOfB(t, ids.b);
		await asMaster(t).mutation(api.briefingNotes.update, {
			noteId,
			callerOrchestrator: SEAT,
			verifiedActor: actor(ids.b, "bind-b"),
			verifiedOrg: { orgSlug: "bind-b" },
			title: "changed",
		});
		expect((await t.run((ctx) => ctx.db.get(noteId)))?.title).toBe("changed");
	});
});

describe("diary:write binds the forwarded agent to the written org", () => {
	const args = { date: "2026-10-01", orchestrator: SEAT, content: "c" };

	test("REFUSED: B's agent, with A's verified org or none; nothing written", async () => {
		const { t, ids } = await world();
		for (const extra of [{}, { verifiedOrg: { orgSlug: "bind-a" } }]) {
			expect(
				await dataOf(
					asMaster(t).mutation(api.diary.write, {
						...args,
						...extra,
						createdBy: SEAT,
						verifiedActor: actor(ids.b, "bind-b"),
					}),
				),
			).toBe(otherOrg("diary:write"));
		}
		expect(await count(t, "diary")).toBe(0);
	});

	test("REFUSED: a person presenting verifiedActor; nothing written", async () => {
		const { t, ids } = await world();
		expect(
			await dataOf(
				asPerson(t, "org:editor").mutation(api.diary.write, {
					...args,
					verifiedActor: actor(ids.a, "bind-a"),
				}),
			),
		).toContain("(standing-not-allowed, diary:write)");
		expect(await count(t, "diary")).toBe(0);
	});

	test("ADMITTED: the agent of the written org is stored as author by ID", async () => {
		const { t, ids } = await world();
		const own = await asMaster(t).mutation(api.diary.write, {
			...args,
			createdBy: SEAT,
			verifiedActor: actor(ids.a, "bind-a"),
			verifiedOrg: { orgSlug: "bind-a" },
		});
		const fleet = await asMaster(t).mutation(api.diary.write, {
			...args,
			createdBy: SEAT,
			verifiedActor: actor(ids.op, ids.opSlug),
		});
		expect((await t.run((ctx) => ctx.db.get(own)))?.createdById).toBe(ids.a);
		expect((await t.run((ctx) => ctx.db.get(fleet)))?.createdById).toBe(ids.op);
	});
});
