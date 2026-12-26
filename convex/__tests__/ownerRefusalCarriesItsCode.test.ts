/// <reference types="vite/client" />
/**
 * Backend-doctor R-16: an owner/creator refusal is a coded ConvexError, never an
 * opaque `Error("Unauthorized: ...")`.
 *
 * Every site now raises `ConvexError("RBAC_DENIED: ... — {registration, orgSlug,
 * reason}")`, the same shape `requireScope` / `requireResolvedCaller` raise, so a
 * reader branches on the CODE and on the DOOR that refused rather than on prose.
 *
 *   REFUSED  the wrong caller -> ConvexError carrying RBAC_DENIED + the door
 *   PRESENT  the row's own party -> succeeds (no grant withheld)
 */

import { withActorClaim } from "../../tests/lib/withFleetClaim";
import { ConvexError } from "convex/values";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { findAgentId, seedAgents } from "../../tests/lib/agentIdOf";
import { seedFleetAgents } from "../../tests/lib/seedFleetAgents";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";
import { seedRosterAgent } from "../../tests/fixtures/rosterAgent";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

beforeEach(() => {
	vi.stubEnv("BEARER_SECRET_MASTER", "test-master-token-owner-refusal");
});
afterEach(() => {
	vi.unstubAllEnvs();
});

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;

/**
 * `rosterAgents: false` leaves the seats unregistered: the briefing-note doors
 * (M10c) refuse a REGISTERED agent that asserts its name without a credential
 * (AGENT_CREDENTIAL_REQUIRED), so their non-creator poles run on bare seats.
 */
async function seedOrgA(t: T, rosterAgents = true) {
	await t.run(async (ctx) => {
		// A member writes or deletes a diary entry with a writer role (data).
		await ctx.db.insert("memberWriterRoles", { roles: ["org:admin", "org:editor"], updatedAt: 1 });
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: "org-a",
			clerkOrgId: testClerkOrgId("org-a"),
			allowedOrchestrators: ["seat-a", "seat-b"],
			scopes: ["view-own-tasks"],
			displayName: "org-a",
			isActive: true,
			createdAt: Date.now(),
		});
		if (rosterAgents) {
			for (const name of ["seat-a", "seat-b"]) await seedRosterAgent(ctx, "org-a", name);
		}
	});
}

const asMemberOfOrgA = (t: T) =>
	t.withIdentity({
		subject: "user-org-a",
		organizationId: "org-a",
		org_id: testClerkOrgId("org-a"),
		org_role: "org:editor",
	} as Parameters<typeof t.withIdentity>[0]);

// No role claim: an omitted caller from it is the HUMAN path, refused role-not-writer.
const asRolelessMemberOfOrgA = (t: T) =>
	t.withIdentity({
		subject: "user-org-a",
		organizationId: "org-a",
		org_id: testClerkOrgId("org-a"),
	} as Parameters<typeof t.withIdentity>[0]);

const asMaster = (t: T) =>
	withActorClaim(t.withIdentity({
		subject: "test-service-account-user-id",
	} as Parameters<typeof t.withIdentity>[0]));

/** Awaits a refused call and returns the structured ConvexError payload. */
async function refusalOf(call: Promise<unknown>): Promise<{
	text: string;
	payload: Record<string, string | null>;
}> {
	let caught: unknown;
	try {
		await call;
	} catch (e) {
		caught = e;
	}
	expect(caught).toBeInstanceOf(ConvexError);
	// convex-test hands ConvexError.data through JSON, so a string payload may
	// arrive quoted; unwrap it once.
	const raw = String((caught as ConvexError<string>).data);
	const text = raw.startsWith('"') ? (JSON.parse(raw) as string) : raw;
	expect(text).toMatch(/^RBAC_DENIED:/);
	const payload = JSON.parse(
		text.slice(Math.max(text.lastIndexOf("— ") + 2, text.lastIndexOf("-- ") + 3)),
	);
	return { text, payload };
}

/** The writer-role refusal is the package's message, on the wire unchanged. */
async function expectNotWriter(call: Promise<unknown>, door: string) {
	let caught: unknown;
	try {
		await call;
	} catch (e) {
		caught = e;
	}
	expect(caught).toBeInstanceOf(ConvexError);
	const raw = String((caught as ConvexError<string>).data);
	expect(raw.startsWith('"') ? (JSON.parse(raw) as string) : raw).toBe(
		`RBAC_DENIED: member role is not a writer role (role-not-writer, ${door})`,
	);
}

const seedNote = (t: T, createdBy: string) =>
	t.run((ctx) =>
		ctx.db.insert("briefingNotes", {
			title: "seed note",
			topic: "handoff",
			participants: [createdBy],
			content: "seed content",
			createdBy,
			createdAt: Date.now(),
			orgId: "org-a",
			clerkOrgId: testClerkOrgId("org-a"),
		}),
	);

const seedDiary = (t: T, orchestrator: string) =>
	t.run((ctx) =>
		ctx.db.insert("diary", {
			date: "2026-09-29",
			orchestrator,
			content: "seed diary",
			createdAt: Date.now(),
			orgId: "org-a",
			clerkOrgId: testClerkOrgId("org-a"),
		}),
	);

const seedMessage = (t: T, from: string) =>
	t.run((ctx) =>
		ctx.db.insert("messages", {
			from,
			channel: "seat-x",
			content: "seed message",
			createdAt: Date.now(),
			// sendMessage stamps the caller's org; deleteMessage's tenant gate reads it.
			tenantId: "org-a",
			tenantOrgId: testClerkOrgId("org-a"),
		}),
	);

const seedMandate = (t: T) =>
	t.run((ctx) =>
		ctx.db.insert("mandates", {
			requestedBy: "seat-b",
			fulfilledBy: "seat-b",
			service: "svc",
			budget: 100,
			status: "requested",
			createdAt: Date.now(),
			updatedAt: Date.now(),
		}),
	);

describe("R-16 — owner refusals raise a coded ConvexError naming their door", () => {
	test("briefingNotes:deleteBriefingNote — omitted caller and non-creator", async () => {
		const t = createT();
		await seedOrgA(t, false);
		const noteId = await seedNote(t, "seat-b");
		// Admin CRUD B2: an omitted caller from a non-master member is the HUMAN
		// path; this member carries no writer role, so it is refused as such (still
		// coded, still naming its door).
		await expectNotWriter(
			asRolelessMemberOfOrgA(t).mutation(api.briefingNotes.deleteBriefingNote, { noteId }),
			"briefingNotes:deleteBriefingNote",
		);
		const stranger = await refusalOf(
			asMemberOfOrgA(t).mutation(api.briefingNotes.deleteBriefingNote, {
				noteId,
				callerOrchestrator: "seat-a",
			}),
		);
		expect(stranger.payload.reason).toBe("not-creator");
		expect(stranger.payload.registration).toBe("briefingNotes:deleteBriefingNote");
		// PRESENT: the creator is still served (M10c: the transport-verified agent ID
		// of seat-b through the service account; the author is judged by agent ID).
		await seedAgents(t, [["org-a", "seat-b"]]);
		const verifiedActor = {
			agentId: (await findAgentId(t, "org-a", "seat-b")) as Id<"agents">,
			orgSlug: "org-a",
		};
		const ok = await asMaster(t).mutation(api.briefingNotes.deleteBriefingNote, {
			noteId,
			callerOrchestrator: "seat-b",
			verifiedActor,
		});
		expect(ok.deleted).toBe(true);
	});

	test("briefingNotes:update — non-creator", async () => {
		const t = createT();
		await seedOrgA(t, false);
		const noteId = await seedNote(t, "seat-b");
		const r = await refusalOf(
			asMemberOfOrgA(t).mutation(api.briefingNotes.update, {
				noteId,
				callerOrchestrator: "seat-a",
				title: "hijacked",
			}),
		);
		expect(r.payload).toEqual({
			registration: "briefingNotes:update",
			orgSlug: "org-a",
			reason: "not-creator",
		});
	});

	test("diary:deleteDiary — omitted caller and non-owner", async () => {
		const t = createT();
		await seedOrgA(t);
		const diaryId = await seedDiary(t, "seat-b");
		// Omitting the caller from an org member is the HUMAN path (task
		// k17d5k5bw741p3681bc0pq76ah8fk4sn): no writer role claim -> role-not-writer,
		// naming its door. The MASTER omitting it is still caller-orchestrator-required.
		await expectNotWriter(
			asRolelessMemberOfOrgA(t).mutation(api.diary.deleteDiary, { diaryId }),
			"diary:deleteDiary",
		);
		const masterMissing = await refusalOf(
			asMaster(t).mutation(api.diary.deleteDiary, { diaryId }),
		);
		expect(masterMissing.payload.registration).toBe("diary:deleteDiary");
		expect(masterMissing.payload.reason).toBe("caller-orchestrator-required");
		const stranger = await refusalOf(
			asMemberOfOrgA(t).mutation(api.diary.deleteDiary, {
				diaryId,
				callerOrchestrator: "seat-a",
			}),
		);
		expect(stranger.payload.reason).toBe("not-owner");
		expect(await t.run((ctx) => ctx.db.get(diaryId))).not.toBeNull();
	});

	test("messages:deleteMessage — omitted caller and non-sender", async () => {
		const t = createT();
		await seedOrgA(t);
		const messageId = await seedMessage(t, "seat-b");
		// Omitting the caller from an org member is now the HUMAN path (task
		// k17d5k5bw741p3681bc0pq76ah8fk4sn): a member with no writer role claim is
		// refused role-not-writer, naming its door. The MASTER omitting it is still
		// refused caller-orchestrator-required.
		await expectNotWriter(
			asRolelessMemberOfOrgA(t).mutation(api.messages.deleteMessage, { messageId }),
			"messages:deleteMessage",
		);
		const masterMissing = await refusalOf(
			asMaster(t).mutation(api.messages.deleteMessage, { messageId }),
		);
		expect(masterMissing.payload.registration).toBe("messages:deleteMessage");
		expect(masterMissing.payload.reason).toBe("caller-orchestrator-required");
		const stranger = await refusalOf(
			asMemberOfOrgA(t).mutation(api.messages.deleteMessage, {
				messageId,
				callerOrchestrator: "seat-a",
			}),
		);
		expect(stranger.payload.reason).toBe("not-sender");
		expect(await t.run((ctx) => ctx.db.get(messageId))).not.toBeNull();
	});

	test("mandates:accept / update / settle — a stranger AGENT (by verified ID) is refused by the master", async () => {
		const t = createT();
		const mandateId = await seedMandate(t);
		const tM = asMaster(t);
		// M11: the party is proven by agent ID; "seat-a" is a stranger to the mandate.
		const ids = await seedFleetAgents(t, ["seat-a", "seat-b"]);
		const orgSlug = (await t.run((ctx) => ctx.db.get(ids["seat-a"])))?.orgSlug as string;
		const verifiedActor = { agentId: ids["seat-a"], orgSlug };
		const accept = await refusalOf(
			tM.mutation(api.mandates.accept, { mandateId, callerOrchestrator: "seat-a", verifiedActor }),
		);
		expect(accept.payload.registration).toBe("mandates:accept");
		expect(accept.payload.reason).toBe("not-fulfilled-by");
		const update = await refusalOf(
			tM.mutation(api.mandates.update, {
				mandateId,
				callerOrchestrator: "seat-a",
				verifiedActor,
				status: "delivered",
			}),
		);
		expect(update.payload.registration).toBe("mandates:update");
		const settle = await refusalOf(
			tM.mutation(api.mandates.settle, {
				mandateId,
				callerOrchestrator: "seat-a",
				verifiedActor,
				finalCost: 1,
			}),
		);
		expect(settle.payload.registration).toBe("mandates:settle");
		expect(settle.payload.reason).toBe("not-requested-by");
		expect((await t.run((ctx) => ctx.db.get(mandateId)))?.status).toBe("requested");
	});

	test("oauth:provisionOrganization — a caller with no identity is a coded refusal", async () => {
		const t = createT();
		const r = await refusalOf(
			t.mutation(api.oauth.provisionOrganization, {
				clerkOrgSlug: "y",
				clerkOrgId: testClerkOrgId("y"),
				displayName: "y",
				orchestrators: [{ name: "a" }],
			}),
		);
		expect(r.payload).toEqual({
			door: "oauth:provisionOrganization",
			reason: "anonymous",
			targetOrgSlug: "y",
		});
	});

	test("oauth:provisionOrganization — the same caller passing a callerToken is refused by the service-account gate, naming the door", async () => {
		const t = createT();
		const err = await t
			.mutation(api.oauth.provisionOrganization, {
				// Its presence gates the call as the service account; its value is never read.
				callerToken: "wrong",
				clerkOrgSlug: "y",
				clerkOrgId: testClerkOrgId("y"),
				displayName: "y",
				orchestrators: [{ name: "a" }],
			})
			.then(
				() => null,
				(e: unknown) => e,
			);
		expect(err).toBeInstanceOf(ConvexError);
		const said = String((err as ConvexError<string>).data);
		expect(said).toContain("RBAC_DENIED");
		expect(said).toContain("oauth:provisionOrganization");
	});
});
