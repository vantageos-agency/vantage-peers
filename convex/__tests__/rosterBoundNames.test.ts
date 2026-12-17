/// <reference types="vite/client" />
//
// Roster-bound identity names (task k1763wdyfwzp1jxdkazswjd4vd8ff4px). VantagePeers Cloud.
// Poles per site under a SCOPED non-master member: REFUSED (name not on the caller roster),
// SERVED (own roster, case variant), MASTER unchanged. Sibling of intraOrgActingIdentity.test.ts.

import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { describe, expect, test } from "vitest";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { findAgentId } from "../../tests/lib/agentIdOf";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";
import {
	actingWith,
	seedFleetAgents,
	seedOrgAgents,
} from "../../tests/lib/seedFleetAgents";

const FILE_LABELS = ["BEA", "bea", "bob", "eta", "pi", "sigma"];
import { seedRosterAgents } from "../../tests/lib/seedRosterAgents";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];

// `org-b/<name>` -> credential of that org-b agent (written by fixture): a member
// acting as an agent of its org presents it (the task doors decide on agent IDs).
const secrets = new Map<string, string>();

// `agents: false` leaves the roster names unregistered (bare roster names).
async function fixture(opts: { agents?: boolean } = {}) {
	const t = createT();
	await seedFleetAgents(t, FILE_LABELS);
	await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: "org-b",
			clerkOrgId: testClerkOrgId("org-b"),
			allowedOrchestrators: ["bob", "bea"],
			scopes: ["view-own-tasks", "view-own-missions"],
			displayName: "org-b",
			isActive: true,
			createdAt: Date.now(),
		});
		// Admin CRUD B2: a member without callerOrchestrator is the human path
		// (writer role from the allowlist), so this member carries one.
		await ctx.db.insert("memberWriterRoles", {
			roles: ["org:admin", "org:editor"],
			updatedAt: Date.now(),
		});
	});
	if (opts.agents !== false) {
		for (const [k, v] of await seedOrgAgents(t, [
			["org-b", "bob"],
			["org-b", "bea"],
		])) {
			secrets.set(k, v);
		}
		// Since M10g the template door judges the org's roster BY agent ID, inside the
		// org by its permanent ID: the two agents carry org-b's ID and sit on the
		// stored ID roster.
		await t.run(async (ctx) => {
			const ids = (
				await ctx.db
					.query("agents")
					.withIndex("by_org", (q) => q.eq("orgSlug", "org-b"))
					.collect()
			).filter((agent) => ["bob", "bea"].includes(agent.name));
			for (const agent of ids) {
				await ctx.db.patch(agent._id, { clerkOrgId: testClerkOrgId("org-b") });
			}
			const mapping = await ctx.db
				.query("client_org_mapping")
				.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", "org-b"))
				.first();
			if (mapping !== null) {
				await ctx.db.patch(mapping._id, {
					allowedAgentIds: ids.map((agent) => agent._id),
				});
			}
		});
	}
	return t;
}

// The mission doors judge pilot and creator by agents-row ID (module M10e) on the
// org's ID roster: `seedRosterAgents` reuses the agents `fixture` registered for the
// task doors (M7) and sets `allowedAgentIds` to them.
async function missionFixture() {
	const t = await fixture();
	await seedRosterAgents(t);
	return t;
}

const member = (t: T) =>
	actingWith(
		t.withIdentity({ subject: "member-of-org-b", organizationId: "org-b", org_id: testClerkOrgId("org-b"), org_role: "org:editor" } as Identity),
		(name) => secrets.get(`org-b/${name}`),
		/^tasks:/,
	);
const master = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" } as Identity);

async function refusalOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		const data = (e as { data?: unknown }).data;
		return typeof data === "string" ? data : String(e);
	}
	throw new Error("expected a refusal, got a success");
}

async function expectDenied(p: Promise<unknown>, door: string, kind: string) {
	const refusal = await refusalOf(p);
	expect(refusal).toContain("RBAC_DENIED");
	expect(refusal).toContain(door);
	expect(refusal).toMatch(new RegExp(`reason\\\\*":\\\\*"${kind}-not-on-roster`));
}

// A mission's participant refusal carries the mission-actor reason (missionActors.ts).
async function expectParticipantDenied(p: Promise<unknown>, door: string) {
	const refusal = await refusalOf(p);
	expect(refusal).toContain("RBAC_DENIED");
	expect(refusal).toContain(door);
	expect(refusal).toContain("participant-not-an-agent-of-org");
}

async function seedMission(t: T, orgId: string | undefined) {
	const pilotId = orgId === undefined ? null : await findAgentId(t, orgId, "bob");
	return await t.run((ctx) =>
		ctx.db.insert("missions", {
			name: "m",
			project: "p",
			status: "plan",
			priority: "medium",
			pilot: "bob",
			agents: [],
			createdBy: "bob",
			...(pilotId !== null ? { pilotId, createdById: pilotId } : {}),
			createdAt: Date.now(),
			updatedAt: Date.now(),
			orgId,
			clerkOrgId: testClerkOrgId(orgId),
		}),
	);
}


const memberCI = (t: T) =>
	actingWith(
		t.withIdentity({ subject: "member-of-org-b", organizationId: "org-b", org_id: testClerkOrgId("org-b"), org_role: "org:editor" } as Identity),
		(name) => secrets.get(`org-b/${name.toLowerCase()}`),
		/^tasks:/,
	);
// An agent REGISTERED in org-b but NOT on its roster (allowedAgentIds): same org,
// off roster. Org-binding alone does not refuse it.
async function addOffRosterAgent(t: T, name: string) {
	await t.run(async (ctx) => {
		await ctx.db.insert("agents", {
			orgSlug: "org-b",
			clerkOrgId: testClerkOrgId("org-b"),
			name,
			normalizedName: name,
			isActive: true,
			createdAt: 1,
		});
	});
}

describe("missions:create / update - agents[] (participants) bound to the caller's roster", () => {
	const args = (agents: string[]) => ({
		name: "m",
		project: "p",
		status: "plan" as const,
		priority: "medium" as const,
		pilot: "bea",
		agents,
		createdBy: "bob",
	});
	test("REFUSED: a participant of another org ('eta') on create", async () => {
		const t = await missionFixture();
		await expectParticipantDenied(
			member(t).mutation(api.missions.create, args(["bob", "eta"])),
			"missions:create",
		);
		expect(await t.run((c) => c.db.query("missions").collect())).toHaveLength(0);
	});
	test("REFUSED: a participant registered in the org but off its roster on create", async () => {
		const t = await missionFixture();
		await addOffRosterAgent(t, "carol");
		await expectParticipantDenied(
			member(t).mutation(api.missions.create, args(["carol"])),
			"missions:create",
		);
		expect(await t.run((c) => c.db.query("missions").collect())).toHaveLength(0);
	});
	test("SERVED: own-roster participants, case variant included", async () => {
		const t = await missionFixture();
		await member(t).mutation(api.missions.create, args(["bob", "BEA"]));
		expect(await t.run((c) => c.db.query("missions").collect())).toHaveLength(1);
	});
	test("REFUSED on update: off-roster participant; row unchanged", async () => {
		const t = await missionFixture();
		await addOffRosterAgent(t, "carol");
		const missionId = await seedMission(t, "org-b");
		await expectParticipantDenied(
			member(t).mutation(api.missions.update, { missionId, agents: ["carol"] }),
			"missions:update",
		);
		expect((await t.run((c) => c.db.get(missionId)))?.agentIds).toBeUndefined();
	});
	test("SERVED on update: own roster", async () => {
		const t = await missionFixture();
		const missionId = await seedMission(t, "org-b");
		await member(t).mutation(api.missions.update, { missionId, agents: ["bea"] });
		expect((await t.run((c) => c.db.get(missionId)))?.agentIds).toHaveLength(1);
	});
	test("MASTER unchanged: any participant", async () => {
		const t = await missionFixture();
		await master(t).mutation(api.missions.create, args(["eta", "pi"]));
		expect(await t.run((c) => c.db.query("missions").collect())).toHaveLength(1);
	});
});

describe("briefingNotes:create / update - participants[] bound to the caller's roster", () => {
	// A seat reaches the door as the service account carrying the verified org and the
	// verified actor: the write then runs under THAT org's member scope.
	async function seat(t: T, name: string) {
		const agentId = (await findAgentId(t, "org-b", name)) as Id<"agents">;
		return {
			verifiedActor: { agentId, orgSlug: "org-b" },
			verifiedOrg: { orgSlug: "org-b", orgId: testClerkOrgId("org-b") },
		};
	}
	const args = (participants: string[]) => ({
		title: "t",
		topic: "x",
		participants,
		content: "c",
		createdBy: "bob",
	});
	const rows = (t: T) => t.run((c) => c.db.query("briefingNotes").collect());
	test("REFUSED: participant 'eta' (another org) on create; no row, no index rows", async () => {
		const t = await fixture();
		await expectDenied(
			master(t).mutation(api.briefingNotes.create, { ...args(["bob", "eta"]), ...(await seat(t, "bob")) }),
			"briefingNotes:create",
			"participant",
		);
		expect(await rows(t)).toHaveLength(0);
		expect(await t.run((c) => c.db.query("briefingNoteParticipants").collect())).toHaveLength(0);
	});
	test("UNCHANGED (declared residue): a HUMAN member's participants stay free labels", async () => {
		const t = await fixture();
		await member(t).mutation(api.briefingNotes.create, {
			title: "t",
			topic: "x",
			participants: ["laurent", "eta"],
			content: "c",
		});
		expect(await rows(t)).toHaveLength(1);
	});
	test("SERVED: own-roster participants, case variant included", async () => {
		const t = await fixture();
		await master(t).mutation(api.briefingNotes.create, { ...args(["bob", "BEA"]), ...(await seat(t, "bob")) });
		expect(await rows(t)).toHaveLength(1);
	});
	test("REFUSED on update: participants -> 'eta'; stored participants unchanged", async () => {
		const t = await fixture();
		const noteId = await master(t).mutation(api.briefingNotes.create, { ...args(["bob"]), ...(await seat(t, "bob")) });
		await expectDenied(
			master(t).mutation(api.briefingNotes.update, {
				noteId,
				callerOrchestrator: "bob",
				participants: ["eta"],
				...(await seat(t, "bob")),
			}),
			"briefingNotes:update",
			"participant",
		);
		expect((await rows(t))[0]?.participants).toEqual(["bob"]);
	});
	test("SERVED on update: own roster", async () => {
		const t = await fixture();
		const noteId = await master(t).mutation(api.briefingNotes.create, { ...args(["bob"]), ...(await seat(t, "bob")) });
		await master(t).mutation(api.briefingNotes.update, {
			noteId,
			callerOrchestrator: "bob",
			participants: ["bea"],
			...(await seat(t, "bob")),
		});
		expect((await rows(t))[0]?.participants).toEqual(["bea"]);
	});
	test("MASTER unchanged: any participant", async () => {
		const t = await fixture();
		await master(t).mutation(api.briefingNotes.create, args(["eta", "pi"]));
		expect(await rows(t)).toHaveLength(1);
	});
});

describe("PIN (already closed) - template step assignee, unread count, tasks:create createdBy normalisation", () => {
	test("template step assignee 'eta': member REFUSED, no task written", async () => {
		const t = await missionFixture();
		await t.run((ctx) =>
			ctx.db.insert("missionTemplates", {
				name: "tpl",
				description: "d",
				steps: [{ title: "s1", description: "d1", assignedTo: "eta" }],
				isDefault: false,
				createdBy: "system",
				createdAt: Date.now(),
				updatedAt: Date.now(),
			}),
		);
		const missionId = await seedMission(t, "org-b");
		await expectDenied(
			member(t).mutation(api.missionTemplates.instantiateTemplateIntoMission, {
				templateName: "tpl",
				missionId,
			}),
			"missionTemplates:instantiateTemplateIntoMission",
			"assignee",
		);
		expect(await t.run((c) => c.db.query("tasks").collect())).toHaveLength(0);
	});
	test("getUnreadCount: member naming a foreign recipient gets the typed refusal, own is served", async () => {
		const t = await fixture();
		expect(await member(t).query(api.messages.getUnreadCount, { orchestratorId: "eta" })).toEqual({
			refused: true,
			count: 0,
		});
		expect(await member(t).query(api.messages.getUnreadCount, { orchestratorId: "BOB" })).toBe(0);
	});
	test("tasks:create createdBy: a case variant of a roster name is served, a foreign one refused", async () => {
		const t = await fixture();
		const base = {
			title: "t",
			project: "test-project",
			assignedTo: "bea",
			priority: "medium" as const,
			status: "todo" as const,
		};
		await memberCI(t).mutation(api.tasks.create, { ...base, createdBy: "BOB" });
		expect(await t.run((c) => c.db.query("tasks").collect())).toHaveLength(1);
		expect(
			await refusalOf(memberCI(t).mutation(api.tasks.create, { ...base, createdBy: "ETA" })),
		).toContain("CALLER_IDENTITY_MISMATCH");
	});
});
