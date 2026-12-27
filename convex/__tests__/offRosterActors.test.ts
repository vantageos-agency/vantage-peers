/// <reference types="vite/client" />
//
// migrations/offRosterActors:inventory -- read-only list of the actors a mission or a briefing
// note names that are off their organisation's roster. Task k17by9rqza43p7x8bsx33k4p4h8m92s4.
// Every verdict is by ID; a label only appears in "label-without-id".

import { convexTest } from "convex-test";
import { beforeEach, describe, expect, test } from "vitest";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("search"),
	),
);
const createT = () => convexTest(schema, modules);

const A = "off-roster-org-a";
const B = "off-roster-org-b";
const W = "off-roster-org-wild";
const U = "off-roster-org-unmapped";
const PERSON = "user:someone";

type Table = "missions" | "briefingNotes";

let t: ReturnType<typeof createT>;
let listed: Id<"agents">;
let unlisted: Id<"agents">;
let retired: Id<"agents">;
let foreign: Id<"agents">;
let wild: Id<"agents">;

beforeEach(async () => {
	t = createT();
	await t.run(async (ctx) => {
		const agent = (org: string, name: string, isActive = true) =>
			ctx.db.insert("agents", {
				orgSlug: org,
				clerkOrgId: testClerkOrgId(org),
				name,
				normalizedName: name,
				isActive,
				createdAt: 1,
			});
		listed = await agent(A, "listed");
		unlisted = await agent(A, "unlisted");
		retired = await agent(A, "retired", false);
		foreign = await agent(B, "foreign");
		wild = await agent(W, "wild");
		const mapping = (
			org: string,
			allowedOrchestrators: string[],
			allowedAgentIds?: Id<"agents">[],
			fleetWide?: boolean,
		) =>
			ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: org,
				clerkOrgId: testClerkOrgId(org),
				allowedOrchestrators,
				...(allowedAgentIds ? { allowedAgentIds } : {}),
				...(fleetWide ? { fleetWide } : {}),
				scopes: [],
				displayName: org,
				isActive: true,
				createdAt: 1,
			});
		await mapping(A, [], [listed, retired]);
		await mapping(B, [], [foreign]);
		await mapping(W, [], undefined, true);
	});
});

type Actors = {
	pilot?: string;
	agents?: string[];
	createdBy?: string;
	pilotId?: string;
	agentIds?: string[];
	createdById?: string;
};
const stamp = (org: string | null) =>
	org === null ? {} : { orgId: org, clerkOrgId: testClerkOrgId(org) };

const mission = (org: string | null, a: Actors) =>
	t.run((ctx) =>
		ctx.db.insert("missions", {
			name: "m",
			project: "p",
			status: "plan",
			priority: "medium",
			pilot: a.pilot ?? "pilot-label",
			agents: a.agents ?? [],
			createdBy: a.createdBy ?? "creator-label",
			createdAt: 1,
			updatedAt: 1,
			...(a.pilotId !== undefined ? { pilotId: a.pilotId } : {}),
			...(a.agentIds !== undefined ? { agentIds: a.agentIds } : {}),
			...(a.createdById !== undefined ? { createdById: a.createdById } : {}),
			...stamp(org),
		}),
	);

const note = (
	org: string | null,
	a: { participants?: string[]; createdBy?: string; participantIds?: string[]; createdById?: string },
) =>
	t.run((ctx) =>
		ctx.db.insert("briefingNotes", {
			title: "n",
			topic: "t",
			content: "c",
			participants: a.participants ?? [],
			createdBy: a.createdBy ?? "creator-label",
			createdAt: 1,
			...(a.participantIds !== undefined ? { participantIds: a.participantIds } : {}),
			...(a.createdById !== undefined ? { createdById: a.createdById } : {}),
			...stamp(org),
		}),
	);

const page = (table: Table, extra: { limit?: number; cursor?: string } = {}) =>
	t.query(internal.migrations.offRosterActors.inventory, { table, ...extra });

const clean = () => ({ pilotId: listed, agentIds: [listed, PERSON], createdById: PERSON });

describe("offRosterActors:inventory", () => {
	test("a clean row is examined and not listed; an inactive agent still on the roster is not off it", async () => {
		await mission(A, clean());
		await mission(A, { pilotId: retired, agentIds: [], createdById: listed });
		const r = await page("missions");
		expect(r).toMatchObject({ table: "missions", examined: 2, offRoster: 0, rows: [], isDone: true });
	});

	test("agent-not-on-roster: an agent of the org absent from allowedAgentIds", async () => {
		const id = await mission(A, { ...clean(), pilotId: unlisted });
		const r = await page("missions");
		expect(r.rows).toEqual([
			{ id, clerkOrgId: testClerkOrgId(A), column: "pilotId", agentId: unlisted, reason: "agent-not-on-roster" },
		]);
		expect(r.offRoster).toBe(1);
	});

	test("agent-not-in-org: another org's agent is not excused by its own roster, nor is an ID naming no agent", async () => {
		const id = await mission(A, {
			pilotId: listed,
			agentIds: [foreign, foreign],
			createdById: "not-an-id",
		});
		const r = await page("missions");
		expect(r.rows).toEqual([
			{ id, clerkOrgId: testClerkOrgId(A), column: "agentIds", agentId: foreign, reason: "agent-not-in-org" },
			{ id, clerkOrgId: testClerkOrgId(A), column: "createdById", agentId: "not-an-id", reason: "agent-not-in-org" },
		]);
	});

	test("label-without-id: every label of an unset ID column, persons excepted", async () => {
		const id = await mission(A, { pilot: "listed", agents: ["listed", PERSON], createdBy: PERSON });
		const r = await page("missions");
		const base = { id, clerkOrgId: testClerkOrgId(A), reason: "label-without-id" };
		expect(r.rows).toEqual([
			{ ...base, column: "pilotId", label: "listed" },
			{ ...base, column: "agentIds", label: "listed" },
		]);
	});

	test("a fleetWide org has no off-roster agent, but a foreign agent is still not in it", async () => {
		await mission(W, { pilotId: wild, agentIds: [wild], createdById: wild });
		const id = await mission(W, { pilotId: foreign, agentIds: [], createdById: wild });
		const r = await page("missions");
		expect(r.rows).toEqual([
			{ id, clerkOrgId: testClerkOrgId(W), column: "pilotId", agentId: foreign, reason: "agent-not-in-org" },
		]);
	});

	test("org-unmapped: an unmapped org and a row with no organisation are listed once each, never skipped", async () => {
		const unmapped = await mission(U, clean());
		const orgless = await mission(null, clean());
		const r = await page("missions");
		expect(r.rows).toEqual([
			{ id: unmapped, clerkOrgId: testClerkOrgId(U), column: "clerkOrgId", reason: "org-unmapped" },
			{ id: orgless, clerkOrgId: null, column: "clerkOrgId", reason: "org-unmapped" },
		]);
		expect(r.examined).toBe(2);
	});

	test("briefingNotes: participantIds and createdById are judged the same way", async () => {
		await note(A, { participantIds: [listed], createdById: listed });
		const bad = await note(A, { participantIds: [unlisted], createdById: foreign });
		const bare = await note(A, { participants: ["someone"], createdBy: "listed" });
		const r = await page("briefingNotes");
		const org = testClerkOrgId(A);
		expect(r.table).toBe("briefingNotes");
		expect(r.examined).toBe(3);
		expect(r.rows).toEqual([
			{ id: bad, clerkOrgId: org, column: "participantIds", agentId: unlisted, reason: "agent-not-on-roster" },
			{ id: bad, clerkOrgId: org, column: "createdById", agentId: foreign, reason: "agent-not-in-org" },
			{ id: bare, clerkOrgId: org, column: "participantIds", label: "someone", reason: "label-without-id" },
			{ id: bare, clerkOrgId: org, column: "createdById", label: "listed", reason: "label-without-id" },
		]);
	});

	test("paging: the pages add up to the whole", async () => {
		for (let i = 0; i < 5; i++) await mission(A, { ...clean(), pilotId: unlisted });
		let cursor: string | undefined;
		let pages = 0;
		let examined = 0;
		let offRoster = 0;
		for (;;) {
			const r = await page("missions", { limit: 2, ...(cursor ? { cursor } : {}) });
			pages++;
			examined += r.examined;
			offRoster += r.offRoster;
			if (r.isDone) break;
			cursor = r.continueCursor;
		}
		expect(pages).toBeGreaterThan(2);
		expect(examined).toBe(5);
		expect(offRoster).toBe(5);
	});

	test("a limit out of range is refused", async () => {
		for (const limit of [0, 501, 1.5]) {
			await expect(page("missions", { limit })).rejects.toThrow(/BAD_ARGS.*out of expected range 1-500/);
		}
	});
});
