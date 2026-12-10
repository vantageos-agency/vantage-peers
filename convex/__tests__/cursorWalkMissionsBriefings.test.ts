/// <reference types="vite/client" />
//
// cursorWalkMissionsBriefings.test.ts
// task k17fyg55yee3mrxegwq13an69x8cg8em (origin), reference fix pattern: parent
// task k171rbm2txe42jxzddyqakbg7n8ch7zr (tasks.list / listByMission cursor walk).
//
// DEFECT: a caller paginating by cursor (createdBefore = the last row's
// _creationTime) was served an EMPTY page while older matching rows remained,
// because a read took the newest `limit` rows, sliced to `limit`, and only THEN
// dropped the rows newer than the anchor.
//
// Every case seeds more matching rows than one page (limit 3, 8 matching rows
// interleaved with non-matching ones, the newest two rows non-matching), walks
// with the function's own cursor contract and asserts every matching row is
// seen exactly once and the walk terminates. Run as the fleet master AND as an
// ordinary org member, for each filter shape the code branches on.

import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { seedBriefingNoteAgents } from "../../tests/lib/seedBriefingNoteAgents";
import { seedFleetAgents } from "../../tests/lib/seedFleetAgents";
import { seedRosterAgents } from "../../tests/lib/seedRosterAgents";
import { api } from "../_generated/api";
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

const SERVICE_ACCOUNT = "test-service-account-user-id";
const ORG = "cursor-walk-org";
const LIMIT = 3;
const MAX_PAGES = 20;
// d = distractor (does not match the filter), m = matching row. Oldest first, so
// the two NEWEST rows are distractors and 8 rows match.
const PATTERN = "dmmdmmmdmmdmdd";
const BASE = 1_700_000_000_000;
const SINCE = BASE + 5_000;

const asMaster = (t: T) => t.withIdentity({ subject: SERVICE_ACCOUNT });
const asMember = (t: T) =>
	t.withIdentity({
		subject: `member-of-${ORG}`,
		organizationId: ORG,
		org_id: testClerkOrgId(ORG),
		organizationSlug: ORG,
		org_role: "org:admin",
	} as Parameters<T["withIdentity"]>[0]);

type Caller = "master" | "member";
type Page = { _id: string; _creationTime: number }[];

async function walk(
	fetchPage: (createdBefore: number | undefined) => Promise<Page>,
): Promise<{ ids: string[]; pages: number; terminated: boolean }> {
	const ids: string[] = [];
	let cursor: number | undefined;
	for (let pages = 1; pages <= MAX_PAGES; pages++) {
		const page = await fetchPage(cursor);
		if (page.length === 0) return { ids, pages, terminated: true };
		for (const row of page) ids.push(row._id);
		cursor = page[page.length - 1]._creationTime;
	}
	return { ids, pages: MAX_PAGES, terminated: false };
}

function expectCompleteWalk(
	result: { ids: string[]; terminated: boolean },
	expected: string[],
) {
	expect(result.terminated).toBe(true);
	// exactly once
	expect(new Set(result.ids).size).toBe(result.ids.length);
	expect([...result.ids].sort()).toEqual([...expected].sort());
}

// ─────────────────────────────────────────────────────────────────────────────
// missions.list
// ─────────────────────────────────────────────────────────────────────────────

type MissionShape =
	| "none"
	| "project"
	| "pilot"
	| "single-status"
	| "multi-status"
	| "updatedSince";

const MISSION_SHAPES: MissionShape[] = [
	// origin: task k17fyg55yee3mrxegwq13an69x8cg8em (convex/missions.ts list none branch; fix pattern of task k171rbm2txe42jxzddyqakbg7n8ch7zr)
	"none",
	// origin: task k17fyg55yee3mrxegwq13an69x8cg8em (convex/missions.ts list project branch; fix pattern of task k171rbm2txe42jxzddyqakbg7n8ch7zr)
	"project",
	// origin: task k17fyg55yee3mrxegwq13an69x8cg8em (convex/missions.ts list pilot branch; fix pattern of task k171rbm2txe42jxzddyqakbg7n8ch7zr)
	"pilot",
	// origin: task k17fyg55yee3mrxegwq13an69x8cg8em (convex/missions.ts list single-status branch; fix pattern of task k171rbm2txe42jxzddyqakbg7n8ch7zr)
	"single-status",
	// origin: task k17fyg55yee3mrxegwq13an69x8cg8em (convex/missions.ts list multi-status branch; fix pattern of task k171rbm2txe42jxzddyqakbg7n8ch7zr)
	"multi-status",
	// origin: task k17fyg55yee3mrxegwq13an69x8cg8em (convex/missions.ts list updatedSince branch; fix pattern of task k171rbm2txe42jxzddyqakbg7n8ch7zr)
	"updatedSince",
];

async function seedMissions(
	t: T,
	caller: Caller,
	shape: MissionShape,
): Promise<{ expected: string[]; pilot: string }> {
	const labels = caller === "master" ? ["sigma", "pi"] : ["walker", "other"];
	let agents: Record<string, string>;
	if (caller === "master") {
		agents = await seedFleetAgents(t, labels);
	} else {
		await t.run(async (ctx) => {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: ORG,
				clerkOrgId: testClerkOrgId(ORG),
				allowedOrchestrators: labels,
				scopes: ["view-own-tasks", "view-own-missions"],
				displayName: ORG,
				isActive: true,
				createdAt: 1,
			});
		});
		agents = await seedRosterAgents(t);
	}
	const pilot = labels[0];
	const pilotId =
		caller === "master" ? agents[pilot] : agents[`${ORG}/${pilot}`];
	const otherId =
		caller === "master" ? agents[labels[1]] : agents[`${ORG}/${labels[1]}`];
	const expected: string[] = [];
	await t.run(async (ctx) => {
		let k = 0;
		for (let i = 0; i < PATTERN.length; i++) {
			const matches = PATTERN[i] === "m" || shape === "none";
			let project = "walk-p";
			let status: "execute" | "plan" | "validate" | "complete" = "execute";
			let rowPilotId = pilotId;
			let updatedAt = BASE + i * 1_000;
			if (shape === "project") {
				project = matches ? "walk-p" : "other-p";
				status = (["execute", "plan", "validate"] as const)[k % 3];
			} else if (shape === "pilot") {
				rowPilotId = matches ? pilotId : otherId;
				status = (["execute", "plan", "validate"] as const)[k % 3];
			} else if (shape === "single-status") {
				status = matches ? "execute" : "plan";
			} else if (shape === "multi-status") {
				status = matches ? (k % 2 === 0 ? "execute" : "plan") : "complete";
			} else if (shape === "updatedSince") {
				// matching rows are recently updated; distractors are stale.
				updatedAt = matches ? SINCE + i * 1_000 : BASE - 1_000;
			}
			if (matches) k++;
			const id = await ctx.db.insert("missions", {
				name: `walk mission ${i}`,
				project,
				status,
				priority: "medium",
				pilot:
					caller === "master"
						? rowPilotId === pilotId
							? "sigma"
							: "pi"
						: rowPilotId === pilotId
							? "walker"
							: "other",
				pilotId: rowPilotId,
				agents: [],
				agentIds: [rowPilotId],
				createdBy: "sigma",
				createdAt: BASE + i * 1_000,
				updatedAt,
				...(caller === "member"
					? { orgId: ORG, clerkOrgId: testClerkOrgId(ORG) }
					: {}),
			} as never);
			if (matches) expected.push(id as unknown as string);
		}
	});
	return { expected, pilot };
}

function missionArgs(
	shape: MissionShape,
	pilot: string,
): Record<string, unknown> {
	switch (shape) {
		case "none":
			return {};
		case "project":
			return { project: "walk-p" };
		case "pilot":
			return { pilot };
		case "single-status":
			return { status: "execute" };
		case "multi-status":
			return { status: ["execute", "plan"] };
		case "updatedSince":
			return { updatedSince: SINCE };
	}
}

describe("missions.list — a cursor walk sees every matching row once (task k17fyg55yee3mrxegwq13an69x8cg8em, fix pattern of k171rbm2txe42jxzddyqakbg7n8ch7zr)", () => {
	for (const caller of ["master", "member"] as const) {
		for (const shape of MISSION_SHAPES) {
			test(`missions.list ${caller} / ${shape}: walk by createdBefore is complete and terminates (task k17fyg55yee3mrxegwq13an69x8cg8em)`, async () => {
				const t = createT();
				const { expected, pilot } = await seedMissions(t, caller, shape);
				const client = caller === "master" ? asMaster(t) : asMember(t);
				const result = await walk(
					async (createdBefore) =>
						(await client.query(api.missions.list, {
							...missionArgs(shape, pilot),
							limit: LIMIT,
							fields: "lite",
							...(createdBefore !== undefined ? { createdBefore } : {}),
						} as never)) as Page,
				);
				expectCompleteWalk(result, expected);
			});
		}
	}
});

// ─────────────────────────────────────────────────────────────────────────────
// briefingNotes.list
// ─────────────────────────────────────────────────────────────────────────────

type NoteShape = "none" | "topic" | "updatedSince" | "topic+updatedSince";
const NOTE_SHAPES: NoteShape[] = [
	// origin: task k17fyg55yee3mrxegwq13an69x8cg8em (convex/briefingNotes.ts list none branch; fix pattern of task k171rbm2txe42jxzddyqakbg7n8ch7zr)
	"none",
	// origin: task k17fyg55yee3mrxegwq13an69x8cg8em (convex/briefingNotes.ts list topic branch; fix pattern of task k171rbm2txe42jxzddyqakbg7n8ch7zr)
	"topic",
	// origin: task k17fyg55yee3mrxegwq13an69x8cg8em (convex/briefingNotes.ts list updatedSince branch; fix pattern of task k171rbm2txe42jxzddyqakbg7n8ch7zr)
	"updatedSince",
	// origin: task k17fyg55yee3mrxegwq13an69x8cg8em (convex/briefingNotes.ts list topic+updatedSince branch; fix pattern of task k171rbm2txe42jxzddyqakbg7n8ch7zr)
	"topic+updatedSince",
];

async function seedNotes(
	t: T,
	caller: Caller,
	shape: NoteShape,
): Promise<string[]> {
	if (caller === "member") {
		await t.run(async (ctx) => {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: ORG,
				clerkOrgId: testClerkOrgId(ORG),
				allowedOrchestrators: ["*"],
				scopes: ["view-own-tasks", "view-own-missions"],
				displayName: ORG,
				isActive: true,
				createdAt: 1,
			});
		});
	}
	const expected: string[] = [];
	await t.run(async (ctx) => {
		for (let i = 0; i < PATTERN.length; i++) {
			const matches = PATTERN[i] === "m" || shape === "none";
			const topicShape = shape === "topic" || shape === "topic+updatedSince";
			const sinceShape =
				shape === "updatedSince" || shape === "topic+updatedSince";
			const topic = topicShape
				? matches
					? "walk-topic"
					: "other-topic"
				: "walk-topic";
			// Matching rows alternate between "edited" (updatedAt set, recent) and
			// "never edited" (updatedAt absent, createdAt recent); distractors are
			// edited long ago. Both stay monotone with creation order.
			const createdAt = BASE + i * 1_000;
			// A never-edited row is "updated since" only through its createdAt, so the
			// rows created before SINCE must be edited ones to match.
			const edited =
				!sinceShape || !matches || i % 2 === 0 || createdAt < SINCE;
			const updatedAt = !sinceShape
				? undefined
				: matches
					? edited
						? SINCE + i * 1_000
						: undefined
					: BASE - 1_000;
			const id = await ctx.db.insert("briefingNotes", {
				title: `walk note ${i}`,
				topic,
				participants: ["walker"],
				content: `walk content ${i}`,
				createdBy: "walker",
				createdAt,
				...(updatedAt !== undefined ? { updatedAt } : {}),
				...(caller === "member"
					? { orgId: ORG, clerkOrgId: testClerkOrgId(ORG) }
					: {}),
			} as never);
			if (matches) expected.push(id as unknown as string);
		}
	});
	await seedBriefingNoteAgents(t);
	return expected;
}

function noteArgs(shape: NoteShape): Record<string, unknown> {
	switch (shape) {
		case "none":
			return {};
		case "topic":
			return { topic: "walk-topic" };
		case "updatedSince":
			return { updatedSince: SINCE };
		case "topic+updatedSince":
			return { topic: "walk-topic", updatedSince: SINCE };
	}
}

describe("briefingNotes.list — a cursor walk sees every matching row once (task k17fyg55yee3mrxegwq13an69x8cg8em, fix pattern of k171rbm2txe42jxzddyqakbg7n8ch7zr)", () => {
	for (const caller of ["master", "member"] as const) {
		for (const shape of NOTE_SHAPES) {
			test(`briefingNotes.list ${caller} / ${shape}: walk by createdBefore is complete and terminates (task k17fyg55yee3mrxegwq13an69x8cg8em)`, async () => {
				const t = createT();
				const expected = await seedNotes(t, caller, shape);
				const client = caller === "master" ? asMaster(t) : asMember(t);
				const result = await walk(
					async (createdBefore) =>
						(await client.query(api.briefingNotes.list, {
							...noteArgs(shape),
							limit: LIMIT,
							fields: "lite",
							...(createdBefore !== undefined ? { createdBefore } : {}),
						} as never)) as Page,
				);
				expectCompleteWalk(result, expected);
			});
		}
	}
});
