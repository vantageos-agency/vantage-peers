/// <reference types="vite/client" />
//
// The author ID stored on every write path the erase rule reads (task
// k170t9bg650dyw6hxjj627p9fx8hhpeq). A row is erasable by its author only when the
// author's ID was stored AT WRITE TIME from the verified caller: an agent's agents-row
// ID from the transport's proof (never from a typed label), a person's "user:<subject>".
//
//   SEAT    memories:storeMemory / episodes:storeEpisode / diary:write with a verifiedActor
//           store createdById = that agent's ID
//   PERSON  a Clerk member's row stores createdById = "user:<subject>"
//   NO PROOF a seat without a verified agent stores NO createdById (a label is not an ID)
//   OTHER ORG'S PROOF is refused before anything is written
//   FLEET STATION (task k175mghhq4az7sr8exh8q4282n8myn7j): the service account with NO
//           __actingOrg, carrying an operator-org agent as verifiedActor, stores that ID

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
const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;

const SERVICE = process.env.CLERK_SERVICE_ACCOUNT_USER_ID as string;
const A = "stamp-org-a";
const B = "stamp-org-b";
const ALICE = "alice";
const BOB = "bob";

let t: T;
let agents: Record<string, Id<"agents">>;

beforeEach(async () => {
	vi.useFakeTimers();
	t = createT();
	await t.run(async (ctx) => {
		for (const [slug, roster] of [
			[A, [ALICE]],
			[B, [BOB]],
		] as const) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [...roster],
				scopes: ["vantage:read", "vantage:write"],
				displayName: slug,
				isActive: true,
				createdAt: 1,
			});
		}
	});
	agents = await seedRosterAgents(t);
});
afterEach(() => {
	vi.useRealTimers();
});

const service = () => t.withIdentity({ subject: SERVICE });
const seat = (org: string, agent: string) => ({
	__actingOrg: testClerkOrgId(org),
	verifiedActor: { agentId: agents[`${org}/${agent}`], orgSlug: org },
});
const rowOf = <Tn extends "memories" | "diary">(table: Tn, id: string) =>
	t.run((ctx) => ctx.db.get(id as Id<Tn>));

async function code(p: Promise<unknown>): Promise<string> {
	try {
		await p;
		return "SERVED";
	} catch (e) {
		const text = e instanceof ConvexError ? String(e.data) : String(e);
		const m = /([A-Z][A-Z_]{3,}):/.exec(text);
		return m ? m[1] : `OTHER(${text.slice(0, 160)})`;
	}
}

describe("the author ID is stored from the verified caller", () => {
	test("memories:storeMemory — a seat stores its verified agent ID", async () => {
		const id = await service().mutation(api.memories.storeMemory, {
			namespace: `team/${testClerkOrgId(A)}`,
			type: "project",
			content: "seat memory",
			createdBy: ALICE,
			...seat(A, ALICE),
		} as never);
		const row = await rowOf("memories", id);
		expect(row?.createdById).toBe(agents[`${A}/${ALICE}`]);
	});

	test("memories:storeMemory — a seat WITHOUT a proof stores a label and no ID", async () => {
		const id = await service().mutation(api.memories.storeMemory, {
			namespace: `team/${testClerkOrgId(A)}`,
			type: "project",
			content: "unproven seat memory",
			createdBy: ALICE,
			__actingOrg: testClerkOrgId(A),
		} as never);
		const row = await rowOf("memories", id);
		expect(row?.createdBy).toBe(ALICE);
		expect(row?.createdById).toBeUndefined();
	});

	test("memories:storeMemory — a Clerk member stores user:<subject> as its ID", async () => {
		const member = t.withIdentity({
			subject: "user_member_a",
			org_slug: A,
			org_id: testClerkOrgId(A),
			org_role: "org:member",
		} as Parameters<typeof t.withIdentity>[0]);
		const id = await member.mutation(api.memories.storeMemory, {
			namespace: `team/${testClerkOrgId(A)}`,
			type: "project",
			content: "member memory",
		} as never);
		const row = await rowOf("memories", id);
		expect(row?.createdById).toBe("user:user_member_a");
	});

	test("memories:storeMemory — another org's agent as the proof is refused and nothing is written", async () => {
		const before = (await t.run((ctx) => ctx.db.query("memories").collect()))
			.length;
		expect(
			await code(
				service().mutation(api.memories.storeMemory, {
					namespace: `team/${testClerkOrgId(A)}`,
					type: "project",
					content: "forged",
					createdBy: ALICE,
					__actingOrg: testClerkOrgId(A),
					verifiedActor: { agentId: agents[`${B}/${BOB}`], orgSlug: B },
				} as never),
			),
		).not.toBe("SERVED");
		expect(
			(await t.run((ctx) => ctx.db.query("memories").collect())).length,
		).toBe(before);
	});

	test("episodes:storeEpisode — a seat stores its verified agent ID on the memories row", async () => {
		const id = await service().mutation(api.episodes.storeEpisode, {
			namespace: `team/${testClerkOrgId(A)}`,
			context: "c",
			goal: "g",
			action: "a",
			outcome: "o",
			insight: "i",
			severity: "minor",
			createdBy: ALICE,
			...seat(A, ALICE),
		} as never);
		const row = await rowOf("memories", id as string);
		expect(row?.createdById).toBe(agents[`${A}/${ALICE}`]);
	});

	test("diary:write — a seat stores its verified agent ID; no proof stores none", async () => {
		const proven = await service().mutation(api.diary.write, {
			orchestrator: ALICE,
			date: "2026-11-03",
			content: "proven",
			createdBy: ALICE,
			...seat(A, ALICE),
		} as never);
		expect((await rowOf("diary", proven))?.createdById).toBe(
			agents[`${A}/${ALICE}`],
		);
		const unproven = await service().mutation(api.diary.write, {
			orchestrator: ALICE,
			date: "2026-11-04",
			content: "unproven",
			createdBy: ALICE,
			__actingOrg: testClerkOrgId(A),
		} as never);
		expect((await rowOf("diary", unproven))?.createdById).toBeUndefined();
	});
});

// A fleet station: the service account acting for NO organisation (fleet master), with
// the operator-org agent the transport verified from its credential.
describe("a fleet station's proven agent is stored as the author ID", () => {
	const OPERATOR = "operator-fixture-org";
	let fleet: Record<string, Id<"agents">>;

	beforeEach(async () => {
		fleet = await seedOperatorOrg(t, ["sigma", "tau"], OPERATOR);
	});

	const proof = (name: string) => ({
		verifiedActor: { agentId: fleet[name], orgSlug: OPERATOR },
	});
	const count = async () =>
		await t.run(async (ctx) => ({
			memories: (await ctx.db.query("memories").collect()).length,
			diary: (await ctx.db.query("diary").collect()).length,
		}));

	const storeMemory = async (
		extra: Record<string, unknown>,
		namespace = "orchestrator/sigma",
	): Promise<string> =>
		await service().mutation(api.memories.storeMemory, {
			namespace,
			type: "project",
			content: "station memory",
			createdBy: "sigma",
			...extra,
		} as never);
	const storeEpisode = async (
		extra: Record<string, unknown>,
		namespace = "orchestrator/sigma",
	): Promise<string> =>
		(await service().mutation(api.episodes.storeEpisode, {
			namespace,
			context: "c",
			goal: "g",
			action: "a",
			outcome: "o",
			insight: "i",
			severity: "minor",
			createdBy: "sigma",
			...extra,
		} as never)) as string;
	const writeDiary = async (extra: Record<string, unknown>): Promise<string> =>
		(await service().mutation(api.diary.write, {
			orchestrator: "sigma",
			date: "2026-11-05",
			content: "station entry",
			createdBy: "sigma",
			...extra,
		} as never)) as string;

	const doors = [
		["memories:storeMemory", "memories", storeMemory],
		["episodes:storeEpisode", "memories", storeEpisode],
		["diary:write", "diary", writeDiary],
	] as const;

	describe.each(doors)("%s", (_name, table, door) => {
		test("stores the proven agent's ID", async () => {
			const id = await door(proof("sigma"));
			expect((await rowOf(table, id))?.createdById).toBe(fleet.sigma);
		});

		test("without a proof still writes, label stored, no ID", async () => {
			const id = await door({});
			const row = await rowOf(table, id);
			expect(row?.createdBy).toBe("sigma");
			expect(row?.createdById).toBeUndefined();
		});

		test("an inactive agent is refused and nothing is written", async () => {
			await t.run((ctx) => ctx.db.patch(fleet.sigma, { isActive: false }));
			const before = await count();
			expect(await code(door(proof("sigma")))).toBe("VERIFIED_ACTOR_INACTIVE");
			expect(await count()).toEqual(before);
		});

		test("an unknown agent ID is refused and nothing is written", async () => {
			await t.run((ctx) => ctx.db.delete(fleet.tau));
			const before = await count();
			expect(await code(door(proof("tau")))).toBe("VERIFIED_ACTOR_UNKNOWN");
			expect(await count()).toEqual(before);
		});

		test("an agent claiming an org not its own is refused and nothing is written", async () => {
			const before = await count();
			expect(
				await code(
					door({ verifiedActor: { agentId: fleet.sigma, orgSlug: A } }),
				),
			).toBe("ORG_MISMATCH");
			expect(await count()).toEqual(before);
		});
	});

	test("diary:write with no createdBy stores the proven ID, and judges the proof", async () => {
		const id = await writeDiary({ createdBy: undefined, ...proof("sigma") });
		expect((await rowOf("diary", id))?.createdById).toBe(fleet.sigma);
		await t.run((ctx) => ctx.db.delete(fleet.tau));
		expect(
			await code(
				writeDiary({
					createdBy: undefined,
					date: "2026-11-06",
					...proof("tau"),
				}),
			),
		).toBe("VERIFIED_ACTOR_UNKNOWN");
	});

	test("diary:write update keeps the author already stored", async () => {
		const id = await writeDiary(proof("sigma"));
		await writeDiary({ content: "rewritten", ...proof("tau") });
		const row = await rowOf("diary", id);
		expect(row?.content).toBe("rewritten");
		expect(row?.createdById).toBe(fleet.sigma);
	});

	test("diary:write update does not attribute an entry that has no author ID", async () => {
		const id = await writeDiary({});
		await writeDiary({ content: "rewritten", ...proof("sigma") });
		const row = await rowOf("diary", id);
		expect(row?.content).toBe("rewritten");
		expect(row?.createdById).toBeUndefined();
	});

	test("diary:write update with a refused proof changes nothing", async () => {
		const id = await writeDiary({});
		await t.run((ctx) => ctx.db.patch(fleet.sigma, { isActive: false }));
		expect(
			await code(writeDiary({ content: "rewritten", ...proof("sigma") })),
		).toBe("VERIFIED_ACTOR_INACTIVE");
		expect((await rowOf("diary", id))?.content).toBe("station entry");
	});

	test("fleet reads: with a proof both doors return the stored rows; without one listMemories serves them and listEpisodes is refused claimless", async () => {
		const namespace = "orchestrator/sigma";
		const memory = await storeMemory(proof("sigma"));
		const episode = await storeEpisode(proof("sigma"));
		const ids = (rows: unknown[]) =>
			(rows as Array<{ _id: string }>).map((row) => row._id).sort();
		const list = async (extra: Record<string, unknown>) =>
			(
				(await service().query(api.memories.listMemories, {
					namespace,
					...extra,
				} as never)) as { value: unknown[] }
			).value;
		const episodes = async (extra: Record<string, unknown>) =>
			(await service().query(api.episodes.listEpisodes, {
				namespace,
				...extra,
			} as never)) as unknown[];
		expect(ids(await list(proof("sigma")))).toEqual([memory, episode].sort());
		expect(ids(await episodes(proof("sigma")))).toEqual([episode]);
		expect(ids(await list({}))).toEqual([memory, episode].sort());
		const refused = await episodes({}).then(
			() => "SERVED",
			(error: unknown) => String((error as { data?: unknown }).data),
		);
		expect(refused).toContain("RBAC_DENIED");
		expect(refused).toContain("claimless-service-account");
		expect(refused).toContain("episodes:listEpisodes");
	});

	// ERASE BOUNDARY: a station may write into a namespace stamped with a CLIENT
	// organisation. Holding the author ID there must not let the fleet agent erase it.
	describe("a row stamped with a client organisation", () => {
		const erase = (rowId: string) =>
			service().mutation(api.erase.eraseRow, {
				table: "memories",
				rowId,
				...proof("sigma"),
			} as never);

		test("the station's authorship gives it no erase right on the client's row", async () => {
			const namespace = `team/${testClerkOrgId(A)}`;
			const ids = [
				await storeMemory(proof("sigma"), namespace),
				await storeEpisode(proof("sigma"), namespace),
			];
			for (const id of ids) {
				const before = await rowOf("memories", id);
				expect(before?.clerkOrgId).toBe(testClerkOrgId(A));
				expect(before?.createdById).toBe(fleet.sigma);
				expect(await code(erase(id))).toBe("RBAC_DENIED");
				expect(
					await code(
						service().mutation(api.memories.redactMemoryContentAsAgent, {
							memoryId: id,
							redactions: [{ find: "a", replaceWith: "b" }],
							...proof("sigma"),
						} as never),
					),
				).toBe("RBAC_DENIED");
				expect(await rowOf("memories", id)).toEqual(before);
			}
		});

		test("diary: a station cannot write in a client organisation, nor can another client's agent; the client's agent can, and the station erases only its own entry", async () => {
			const eraseDiary = (rowId: string) =>
				service().mutation(api.erase.eraseRow, {
					table: "diary",
					rowId,
					...proof("sigma"),
				} as never);
			const refusal = async (p: Promise<unknown>) =>
				await p.then(
					() => "SERVED",
					(error: unknown) => String((error as { data?: unknown }).data),
				);
			const inA = { orchestrator: ALICE, verifiedOrg: { orgSlug: A } };
			const before = await count();
			for (const attempt of [
				{ ...proof("sigma"), ...inA },
				{
					verifiedActor: { agentId: agents[`${B}/${BOB}`], orgSlug: B },
					createdBy: BOB,
					...inA,
				},
			]) {
				const text = await refusal(writeDiary(attempt));
				expect(text).toContain("ORG_MISMATCH");
				expect(text).toContain("diary:write");
			}
			expect(await count()).toEqual(before);

			const client = await writeDiary({
				verifiedActor: { agentId: agents[`${A}/${ALICE}`], orgSlug: A },
				createdBy: ALICE,
				...inA,
			});
			const row = await rowOf("diary", client);
			expect(row?.clerkOrgId).toBe(testClerkOrgId(A));
			expect(row?.createdById).toBe(agents[`${A}/${ALICE}`]);
			expect(await code(eraseDiary(client))).toBe("RBAC_DENIED");
			expect(await rowOf("diary", client)).toEqual(row);

			const own = await writeDiary(proof("sigma"));
			expect(await code(eraseDiary(own))).toBe("SERVED");
			expect(await rowOf("diary", own)).toBeNull();
		});

		test("control: the same station erases its own fleet row", async () => {
			const id = await storeMemory(proof("sigma"));
			expect(await code(erase(id))).toBe("SERVED");
			expect(await rowOf("memories", id)).toBeNull();
		});
	});
});
