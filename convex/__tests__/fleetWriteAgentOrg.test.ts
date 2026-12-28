/// <reference types="vite/client" />
//
// A fleet write without a verified organisation is made by an operator agent: a
// client organisation's agent is refused unless the row written is its own
// organisation's (task k17bqmh6a4b6nw0rzab50tf98x8fyepa).

import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import {
	seedOperatorOrg,
	seedRosterAgents,
} from "../../tests/lib/seedRosterAgents";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);
const OPERATOR = "operator-write-org";
const CLIENT = "client-write-org";

async function world() {
	const t = convexTest(schema, modules);
	await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: CLIENT,
			clerkOrgId: testClerkOrgId(CLIENT),
			allowedOrchestrators: ["clio"],
			scopes: ["vantage:read", "vantage:write"],
			displayName: CLIENT,
			isActive: true,
			createdAt: 1,
		});
	});
	const client = await seedRosterAgents(t);
	const fleet = await seedOperatorOrg(t, ["sigma"], OPERATOR);
	const service = t.withIdentity({
		subject: process.env.CLERK_SERVICE_ACCOUNT_USER_ID as string,
	});
	return {
		t,
		service,
		operator: {
			name: "sigma",
			verifiedActor: { agentId: fleet.sigma, orgSlug: OPERATOR },
		},
		clio: {
			name: "clio",
			verifiedActor: { agentId: client[`${CLIENT}/clio`], orgSlug: CLIENT },
		},
	};
}
type World = Awaited<ReturnType<typeof world>>;
type Agent = World["operator"];

const refusal = async (p: Promise<unknown>) =>
	await p.then(
		() => "SERVED",
		(error: unknown) =>
			error instanceof ConvexError ? String(error.data) : String(error),
	);
const rows = (w: World) =>
	w.t.run(async (ctx) => ({
		diary: (await ctx.db.query("diary").collect()).length,
		notes: (await ctx.db.query("briefingNotes").collect()).length,
		memories: (await ctx.db.query("memories").collect()).length,
	}));

const doors = [
	[
		"diary:write",
		(w: World, a: Agent) =>
			w.service.mutation(api.diary.write, {
				orchestrator: a.name,
				date: "2026-11-05",
				content: "c",
				createdBy: a.name,
				verifiedActor: a.verifiedActor,
			} as never),
	],
	[
		"briefingNotes:create",
		(w: World, a: Agent) =>
			w.service.mutation(api.briefingNotes.create, {
				title: "t",
				topic: "handoff",
				participants: [a.name],
				content: "c",
				createdBy: a.name,
				verifiedActor: a.verifiedActor,
			} as never),
	],
	[
		"memories:storeMemory",
		(w: World, a: Agent) =>
			w.service.mutation(api.memories.storeMemory, {
				namespace: "orchestrator/sigma",
				type: "project",
				content: "c",
				createdBy: a.name,
				verifiedActor: a.verifiedActor,
			} as never),
	],
	[
		"episodes:storeEpisode",
		(w: World, a: Agent) =>
			w.service.mutation(api.episodes.storeEpisode, {
				namespace: "orchestrator/sigma",
				context: "c",
				goal: "g",
				action: "a",
				outcome: "o",
				insight: "i",
				severity: "minor",
				createdBy: a.name,
				verifiedActor: a.verifiedActor,
			} as never),
	],
] as const;

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

describe.each(doors)(
	"%s from the fleet with no verified organisation",
	(_d, write) => {
		test("an operator agent is served", async () => {
			const w = await world();
			expect(await refusal(write(w, w.operator))).toBe("SERVED");
		});

		test("a client organisation's agent is refused and nothing is written", async () => {
			const w = await world();
			const before = await rows(w);
			expect(await refusal(write(w, w.clio))).toContain("ORG_MISMATCH");
			expect(await rows(w)).toEqual(before);
		});
	},
);

describe("a client agent writing in its own organisation is served", () => {
	test.each(["memories:storeMemory", "episodes:storeEpisode"] as const)(
		"%s into its own team namespace",
		async (door) => {
			const w = await world();
			const base = {
				namespace: `team/${testClerkOrgId(CLIENT)}`,
				createdBy: "clio",
				verifiedActor: w.clio.verifiedActor,
			};
			const call =
				door === "memories:storeMemory"
					? w.service.mutation(api.memories.storeMemory, {
							...base,
							type: "project",
							content: "c",
						} as never)
					: w.service.mutation(api.episodes.storeEpisode, {
							...base,
							context: "c",
							goal: "g",
							action: "a",
							outcome: "o",
							insight: "i",
							severity: "minor",
						} as never);
			expect(await refusal(call)).toBe("SERVED");
		},
	);

	test("but not into the operator organisation's team namespace", async () => {
		const w = await world();
		const before = await rows(w);
		const text = await refusal(
			w.service.mutation(api.memories.storeMemory, {
				namespace: `team/${testClerkOrgId(OPERATOR)}`,
				type: "project",
				content: "c",
				createdBy: "clio",
				verifiedActor: w.clio.verifiedActor,
			} as never),
		);
		expect(text).toContain("ORG_MISMATCH");
		expect(await rows(w)).toEqual(before);
	});

	const seedNote = (w: World) =>
		w.t.run((ctx) =>
			ctx.db.insert("briefingNotes", {
				title: "t",
				topic: "handoff",
				participants: ["clio"],
				content: "c",
				createdBy: "clio",
				createdById: w.clio.verifiedActor.agentId as Id<"agents">,
				createdAt: 1,
				orgId: CLIENT,
				clerkOrgId: testClerkOrgId(CLIENT),
			}),
		);
	const update = (w: World, noteId: Id<"briefingNotes">, a: Agent) =>
		w.service.mutation(api.briefingNotes.update, {
			noteId,
			callerOrchestrator: a.name,
			verifiedActor: a.verifiedActor,
			title: "changed",
		} as never);

	test("briefingNotes:update of its own organisation's note", async () => {
		const w = await world();
		const noteId = await seedNote(w);
		expect(await refusal(update(w, noteId, w.clio))).toBe("SERVED");
	});
});
