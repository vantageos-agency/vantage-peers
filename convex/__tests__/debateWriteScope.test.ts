/// <reference types="vite/client" />
//
// Write-scope poles (task k178wah61pt890dwj10xsesxj98dh9fb) for debateTemplates,
// debateSettings and debateRooms. Settings and templates are org:admin doors; rooms are
// opened by a plain member. The scoped caller is never the service account.

import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { seedRosterAgent } from "../../tests/fixtures/rosterAgent";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api } from "../_generated/api";
import type { Id, TableNames } from "../_generated/dataModel";
import type { DebateSettings, DebateTemplate } from "../lib/debateTemplate";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];

const A = "org-a";
const B = "org-b";

const person = (t: T, org: string, subject: string, role: string) =>
	t.withIdentity({
		subject,
		org_slug: org,
		org_id: testClerkOrgId(org),
		org_role: role,
	} as Identity);
const adminA = (t: T) => person(t, A, "user_admin_a", "org:admin");
const adminB = (t: T) => person(t, B, "user_admin_b", "org:admin");
const memberA = (t: T) => person(t, A, "user_member_a", "org:member");
/** Signed in, no organisation claim of any kind. */
const preOrg = (t: T) => t.withIdentity({ subject: "user_no_org" } as Identity);
const service = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" } as Identity);

const SETTINGS: DebateSettings = {
	maxRoundLimit: 5,
	maxParticipants: 6,
	maxRefusalRows: 2,
	maxTurnMessageChars: 4000,
	pollSeconds: 5,
	maxAnswerCharsCeiling: 500,
	maxLabelChars: 40,
	maxTurnInstructionChars: 400,
	maxActiveRooms: 10,
};

async function world() {
	const t = createT();
	const agents = await t.run(async (ctx) => {
		for (const slug of [A, B]) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [],
				scopes: ["view-own-tasks"],
				displayName: slug,
				isActive: true,
				createdAt: 1,
			});
		}
		await ctx.db.insert("memberWriterRoles", {
			roles: ["org:admin", "org:member"],
			updatedAt: 1,
		});
		return {
			a1: await seedRosterAgent(ctx, A, "alpha"),
			a2: await seedRosterAgent(ctx, A, "amber"),
			b1: await seedRosterAgent(ctx, B, "bravo"),
			b2: await seedRosterAgent(ctx, B, "birch"),
		};
	});
	return { t, ...agents };
}
type World = Awaited<ReturnType<typeof world>>;

const template = (
	first: Id<"agents">,
	second: Id<"agents">,
	turnInstruction = "Answer in one paragraph.",
): DebateTemplate => ({
	id: "review",
	name: "Review",
	language: "en",
	turnInstruction,
	participants: [
		{
			id: "p1",
			label: "one",
			kind: "agent",
			agentId: first,
			transport: "waker",
		},
		{
			id: "p2",
			label: "two",
			kind: "agent",
			agentId: second,
			transport: "waker",
		},
	],
	roundLimit: 2,
	maxAnswerChars: 100,
	turnDeadlineSeconds: 3600,
	maxConsecutiveSkips: 2,
	voiceEnabled: false,
});

/** org-b's settings, template and one open room. */
async function seedB(w: World) {
	await adminB(w.t).mutation(api.debate.upsertSettings, SETTINGS);
	const templateId = await adminB(w.t).mutation(api.debate.upsertTemplate, {
		template: template(w.b1, w.b2),
	});
	const roomId = await adminB(w.t).mutation(api.debate.createRoom, {
		templateId,
		subject: "org-b subject",
	});
	return { templateId, roomId };
}

async function seedA(w: World) {
	await adminA(w.t).mutation(api.debate.upsertSettings, SETTINGS);
	return await adminA(w.t).mutation(api.debate.upsertTemplate, {
		template: template(w.a1, w.a2),
	});
}

const rows = <N extends TableNames>(t: T, table: N) =>
	t.run((ctx) => ctx.db.query(table).collect());
const ofOrg = async <
	N extends "debateSettings" | "debateTemplates" | "debateRooms",
>(
	t: T,
	table: N,
	org: string,
) =>
	(await rows(t, table)).filter((r) => r.tenantOrgId === testClerkOrgId(org));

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

async function expectNoOrg(call: () => Promise<unknown>) {
	const msg = await refusal(call());
	expect(msg).toContain(
		"RBAC_DENIED: The credential carries no verified organisation.",
	);
	expect(msg).toContain("no-verified-organisation");
}
async function expectAnonymous(call: () => Promise<unknown>) {
	const msg = await refusal(call());
	expect(msg).toContain("RBAC_DENIED");
	expect(msg).toContain("no-verified-subject");
}

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

// ── debateSettings ──────────────────────────────────────────────────────────
describe("debateSettings write scope", () => {
	test("debateSettings: W1 derives: upsertSettings stores the caller's own tenantId and tenantOrgId with no org argument", async () => {
		const w = await world();
		await adminA(w.t).mutation(api.debate.upsertSettings, SETTINGS);
		const stored = await rows(w.t, "debateSettings");
		expect(stored).toHaveLength(1);
		expect(stored[0]).toMatchObject({
			tenantId: A,
			tenantOrgId: testClerkOrgId(A),
		});
	});

	test("debateSettings: W2 foreign: an org-a upsert leaves org-b's row unchanged and stores under org-a", async () => {
		const w = await world();
		await adminB(w.t).mutation(api.debate.upsertSettings, SETTINGS);
		const before = await ofOrg(w.t, "debateSettings", B);
		await adminA(w.t).mutation(api.debate.upsertSettings, {
			...SETTINGS,
			pollSeconds: 9,
		});
		// a supplied tenant key is not an argument of the door
		await expect(
			adminA(w.t).mutation(api.debate.upsertSettings, {
				...SETTINGS,
				tenantOrgId: testClerkOrgId(B),
			} as never),
		).rejects.toThrow();
		expect(await ofOrg(w.t, "debateSettings", B)).toEqual(before);
		const own = await ofOrg(w.t, "debateSettings", A);
		expect(own).toHaveLength(1);
		expect(own[0]).toMatchObject({ tenantId: A, pollSeconds: 9 });
	});

	test("debateSettings: W3 refuse: signed in with no organisation, or anonymous, no row is written", async () => {
		const w = await world();
		await expectNoOrg(() =>
			preOrg(w.t).mutation(api.debate.upsertSettings, SETTINGS),
		);
		await expectAnonymous(() =>
			w.t.mutation(api.debate.upsertSettings, SETTINGS),
		);
		expect(await rows(w.t, "debateSettings")).toEqual([]);
	});

	test("debateSettings: W4 master: there is no service-account write path, the door refuses it and nothing is stored", async () => {
		const w = await world();
		expect(
			await refusal(service(w.t).mutation(api.debate.upsertSettings, SETTINGS)),
		).toContain("RBAC_DENIED");
		expect(await rows(w.t, "debateSettings")).toEqual([]);
	});
});

// ── debateTemplates ─────────────────────────────────────────────────────────
describe("debateTemplates write scope", () => {
	test("debateTemplates: W1 derives: upsertTemplate stores the caller's own tenantId and tenantOrgId with no org argument", async () => {
		const w = await world();
		const id = await seedA(w);
		expect(await w.t.run((ctx) => ctx.db.get(id))).toMatchObject({
			tenantId: A,
			tenantOrgId: testClerkOrgId(A),
		});
	});

	test("debateTemplates: W2 foreign: the same template key writes org-a's own row and org-b's template cannot be seated, replaced or erased", async () => {
		const w = await world();
		const b = await seedB(w);
		const before = await ofOrg(w.t, "debateTemplates", B);
		const ownId = await seedA(w);
		expect(ownId).not.toBe(b.templateId);
		expect(await w.t.run((ctx) => ctx.db.get(ownId))).toMatchObject({
			tenantId: A,
			tenantOrgId: testClerkOrgId(A),
		});
		expect(
			await refusal(
				adminA(w.t).mutation(api.debate.upsertTemplate, {
					template: template(w.b1, w.b2, "hijack"),
				}),
			),
		).toContain("RBAC_DENIED");
		expect(
			await refusal(
				adminA(w.t).mutation(api.erase.eraseRow, {
					table: "debateTemplates",
					rowId: b.templateId,
				}),
			),
		).toContain("RBAC_DENIED");
		expect(await ofOrg(w.t, "debateTemplates", B)).toEqual(before);
	});

	test("debateTemplates: W3 refuse: signed in with no organisation, or anonymous, no template is written or erased", async () => {
		const w = await world();
		const b = await seedB(w);
		const before = await rows(w.t, "debateTemplates");
		const upsert = { template: template(w.b1, w.b2, "changed") };
		await expectNoOrg(() =>
			preOrg(w.t).mutation(api.debate.upsertTemplate, upsert),
		);
		await expectAnonymous(() =>
			w.t.mutation(api.debate.upsertTemplate, upsert),
		);
		const erase = { table: "debateTemplates" as const, rowId: b.templateId };
		expect(
			await refusal(preOrg(w.t).mutation(api.erase.eraseRow, erase)),
		).toContain(
			"RBAC_DENIED: The credential does not identify a principal by ID.",
		);
		expect(await refusal(w.t.mutation(api.erase.eraseRow, erase))).toContain(
			"RBAC_DENIED",
		);
		expect(await rows(w.t, "debateTemplates")).toEqual(before);
	});

	test("debateTemplates: W4 master: there is no service-account write path without a proof, upsert and erase refuse it", async () => {
		const w = await world();
		const b = await seedB(w);
		const before = await rows(w.t, "debateTemplates");
		expect(
			await refusal(
				service(w.t).mutation(api.debate.upsertTemplate, {
					template: template(w.b1, w.b2, "changed"),
				}),
			),
		).toContain("RBAC_DENIED");
		expect(
			await refusal(
				service(w.t).mutation(api.erase.eraseRow, {
					table: "debateTemplates",
					rowId: b.templateId,
				}),
			),
		).toContain("RBAC_DENIED");
		expect(await rows(w.t, "debateTemplates")).toEqual(before);
	});
});

// ── debateRooms ─────────────────────────────────────────────────────────────
describe("debateRooms write scope", () => {
	test("debateRooms: W1 derives: a plain member opening a room stores its own tenantId and tenantOrgId with no org argument", async () => {
		const w = await world();
		const templateId = await seedA(w);
		const id = await memberA(w.t).mutation(api.debate.createRoom, {
			templateId,
			subject: "s",
		});
		expect(await w.t.run((ctx) => ctx.db.get(id))).toMatchObject({
			tenantId: A,
			tenantOrgId: testClerkOrgId(A),
			createdById: "user:user_member_a",
		});
	});

	test("debateRooms: W2 foreign: org-a cannot open a room on org-b's template nor post, close or erase org-b's room", async () => {
		const w = await world();
		const b = await seedB(w);
		await seedA(w);
		const before = await rows(w.t, "debateRooms");
		expect(
			await refusal(
				memberA(w.t).mutation(api.debate.createRoom, {
					templateId: b.templateId,
					subject: "s",
				}),
			),
		).toContain("DEBATE_TEMPLATE_NOT_FOUND");
		expect(
			await memberA(w.t).mutation(api.debate.postTurn, {
				roomId: b.roomId,
				turnSeq: 1,
				text: "x",
			}),
		).toMatchObject({ refused: "not_a_participant" });
		expect(
			await refusal(
				adminA(w.t).mutation(api.debate.closeRoom, { roomId: b.roomId }),
			),
		).toContain("RBAC_DENIED");
		expect(
			await refusal(
				adminA(w.t).mutation(api.erase.eraseRow, {
					table: "debateRooms",
					rowId: b.roomId,
				}),
			),
		).toContain("RBAC_DENIED");
		expect(await rows(w.t, "debateRooms")).toEqual(before);
		expect(await rows(w.t, "debateTurns")).toEqual([]);
	});

	test("debateRooms: W3 refuse: signed in with no organisation, or anonymous, no room is opened, changed or erased", async () => {
		const w = await world();
		const b = await seedB(w);
		const before = await rows(w.t, "debateRooms");
		const create = { templateId: b.templateId, subject: "s" };
		const post = { roomId: b.roomId, turnSeq: 1, text: "x" };
		const erase = { table: "debateRooms" as const, rowId: b.roomId };
		await expectNoOrg(() =>
			preOrg(w.t).mutation(api.debate.createRoom, create),
		);
		await expectNoOrg(() => preOrg(w.t).mutation(api.debate.postTurn, post));
		await expectNoOrg(() =>
			preOrg(w.t).mutation(api.debate.closeRoom, { roomId: b.roomId }),
		);
		await expectAnonymous(() => w.t.mutation(api.debate.createRoom, create));
		await expectAnonymous(() => w.t.mutation(api.debate.postTurn, post));
		await expectAnonymous(() =>
			w.t.mutation(api.debate.closeRoom, { roomId: b.roomId }),
		);
		expect(
			await refusal(preOrg(w.t).mutation(api.erase.eraseRow, erase)),
		).toContain(
			"RBAC_DENIED: The credential does not identify a principal by ID.",
		);
		expect(await refusal(w.t.mutation(api.erase.eraseRow, erase))).toContain(
			"RBAC_DENIED",
		);
		expect(await rows(w.t, "debateRooms")).toEqual(before);
		expect(await rows(w.t, "debateTurns")).toEqual([]);
	});

	test("debateRooms: W4 master: the service account posts for the seated agent and the room advances under its own tenant", async () => {
		const w = await world();
		const b = await seedB(w);
		const posted = await service(w.t).mutation(api.debate.postTurn, {
			roomId: b.roomId,
			turnSeq: 1,
			text: "an answer",
			verifiedActor: { agentId: w.b1, orgSlug: B },
		});
		expect(posted).toMatchObject({ accepted: true });
		expect(await w.t.run((ctx) => ctx.db.get(b.roomId))).toMatchObject({
			tenantId: B,
			tenantOrgId: testClerkOrgId(B),
			turnSeq: 2,
			awaiting: { participantId: "p2" },
		});
	});
});
