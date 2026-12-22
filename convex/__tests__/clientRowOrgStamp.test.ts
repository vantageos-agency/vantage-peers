/// <reference types="vite/client" />
//
// migrations/clientRowOrgStamp: client rows with neither an organisation name nor a
// permanent ID get the organisation an ID proves, never one a name suggests
// (task k1768vhaqbsf7kvtb4z8xhx6818hg19t, steps 2 and 3).

import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("search"),
	),
);
const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;

const door = internal.migrations.clientRowOrgStamp;

const OP = "crs-operator";
const A = "crs-client-a";
const B = "crs-client-b";
const OFF = "crs-client-off";
const OP_ID = testClerkOrgId(OP);
const A_ID = testClerkOrgId(A);
const B_ID = testClerkOrgId(B);
const UNKNOWN_ORG_ID = "org_NOMAPPING1";

const TABLES = ["memories", "messages", "messageReceipts", "diary"] as const;
type TableName = (typeof TABLES)[number];

const NO_BUCKET = {
	hasOrg: 0,
	stamp: 0,
	fleet: 0,
	conflict: 0,
	orgInactive: 0,
	parentNameOnly: 0,
	personOnly: 0,
	noEvidence: 0,
	diaryClash: 0,
};

const CONTENT = "SECRET-BODY";

async function seedOrgs(t: T) {
	return await t.run(async (ctx) => {
		const agent = (orgSlug: string, name: string) =>
			ctx.db.insert("agents", {
				orgSlug,
				clerkOrgId: testClerkOrgId(orgSlug),
				name,
				isActive: true,
				createdAt: 1,
			});
		const ids = {
			sigma: await agent(OP, "sigma"),
			alice: await agent(A, "alice"),
			// The only agent of the deployment named "camille".
			camille: await agent(A, "camille"),
			bob: await agent(B, "bob"),
			ivan: await agent(OFF, "ivan"),
		};
		const rosters: Record<string, [string, Id<"agents">][]> = {
			[OP]: [["sigma", ids.sigma]],
			[A]: [
				["alice", ids.alice],
				["camille", ids.camille],
			],
			[B]: [["bob", ids.bob]],
			[OFF]: [["ivan", ids.ivan]],
		};
		for (const slug of [OP, A, B, OFF]) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: rosters[slug].map(([name]) => name),
				allowedAgentIds: rosters[slug].map(([, id]) => id),
				scopes: ["view-own-tasks", "view-own-missions"],
				displayName: slug,
				isActive: slug !== OFF,
				createdAt: 1,
				...(slug === OP ? { orgKind: "operator" as const } : {}),
			});
		}
		return ids;
	});
}

type Agents = Awaited<ReturnType<typeof seedOrgs>>;

type MemoryRow = {
	createdBy: string;
	createdById?: string;
	namespace?: string;
	clerkOrgId?: string;
};
const memory = (t: T, row: MemoryRow) =>
	t.run((ctx) =>
		ctx.db.insert("memories", {
			namespace: "global",
			type: "project",
			content: CONTENT,
			relations: [],
			isLatest: true,
			createdAt: 1,
			updatedAt: 1,
			...row,
		}),
	);

type MessageRow = {
	from: string;
	fromId?: string;
	tenantId?: string;
	tenantOrgId?: string;
};
const message = (t: T, row: MessageRow) =>
	t.run((ctx) =>
		ctx.db.insert("messages", {
			channel: "broadcast",
			content: CONTENT,
			createdAt: 1,
			...row,
		}),
	);

type ReceiptRow = {
	messageId: Id<"messages">;
	recipient?: string;
	recipientId?: string;
	tenantId?: string;
	tenantOrgId?: string;
};
const receipt = (t: T, row: ReceiptRow) =>
	t.run((ctx) =>
		ctx.db.insert("messageReceipts", { recipient: "alice", ...row }),
	);

type DiaryRow = {
	orchestrator?: string;
	date?: string;
	createdBy?: string;
	createdById?: string;
	orgId?: string;
	clerkOrgId?: string;
};
const diary = (t: T, row: DiaryRow) =>
	t.run((ctx) =>
		ctx.db.insert("diary", {
			date: "2026-12-01",
			orchestrator: "alice",
			content: CONTENT,
			createdAt: 1,
			...row,
		}),
	);

type Seeded = {
	/** label of the row -> its id */
	ids: Record<string, string>;
	/** label -> expected stamp (org slug), for the rows `run` must stamp */
	stamped: Record<string, string>;
	buckets: typeof NO_BUCKET;
};

async function seedMemories(t: T, a: Agents): Promise<Seeded> {
	const rows: Record<string, MemoryRow> = {
		byCreatorId: { createdBy: "x", createdById: a.alice },
		byAgentNamespace: { createdBy: "x", namespace: `orchestrator/${a.alice}` },
		byTeamId: { createdBy: "x", namespace: `team/${A_ID}/notes` },
		byProjectId: { createdBy: "x", namespace: `project/${B_ID}` },
		personInTeam: { createdBy: "user:user_one", namespace: `team/${B_ID}` },
		hasId: { createdBy: "x", createdById: a.alice, clerkOrgId: B_ID },
		fleetById: { createdBy: "x", createdById: a.sigma },
		fleetByNamespace: { createdBy: "x", namespace: `team/${OP_ID}` },
		twoClients: {
			createdBy: "x",
			createdById: a.alice,
			namespace: `team/${B_ID}`,
		},
		fleetAndClient: {
			createdBy: "x",
			createdById: a.sigma,
			namespace: `project/${A_ID}`,
		},
		inactiveAgentOrg: { createdBy: "x", createdById: a.ivan },
		unmappedOrgId: { createdBy: "x", namespace: `team/${UNKNOWN_ORG_ID}` },
		personOne: { createdBy: "user:user_one" },
		personTwo: { createdBy: "x", createdById: "user_two" },
		personThird: { createdBy: "user:user_gone" },
		nameOnly: { createdBy: "camille" },
		nameNamespaces: { createdBy: "alice", namespace: `team/${A}` },
		projectName: { createdBy: "alice", namespace: `project/${A}` },
		orchestratorName: { createdBy: "alice", namespace: "orchestrator/alice" },
		danglingAgent: { createdBy: "alice", createdById: "not-an-agent-id" },
	};
	const ids: Record<string, string> = {};
	for (const [label, row] of Object.entries(rows))
		ids[label] = await memory(t, row);
	return {
		ids,
		stamped: {
			byCreatorId: A,
			byAgentNamespace: A,
			byTeamId: A,
			byProjectId: B,
			personInTeam: B,
		},
		buckets: {
			...NO_BUCKET,
			stamp: 5,
			hasOrg: 1,
			fleet: 2,
			conflict: 2,
			orgInactive: 2,
			personOnly: 3,
			noEvidence: 5,
		},
	};
}

async function seedMessages(t: T, a: Agents): Promise<Seeded> {
	const rows: Record<string, MessageRow> = {
		fromAlice: { from: "x", fromId: a.alice },
		fromBob: { from: "x", fromId: a.bob },
		nameStamped: { from: "x", fromId: a.alice, tenantId: B },
		idStamped: { from: "x", fromId: a.alice, tenantOrgId: B_ID },
		fromSigma: { from: "x", fromId: a.sigma },
		fromIvan: { from: "x", fromId: a.ivan },
		personOne: { from: "user:user_one" },
		personTwo: { from: "x", fromId: "user:user_two" },
		personNone: { from: "user_none" },
		nameOnly: { from: "camille" },
	};
	const ids: Record<string, string> = {};
	for (const [label, row] of Object.entries(rows))
		ids[label] = await message(t, row);
	return {
		ids,
		stamped: { fromAlice: A, fromBob: B },
		buckets: {
			...NO_BUCKET,
			stamp: 2,
			hasOrg: 2,
			fleet: 1,
			orgInactive: 1,
			personOnly: 3,
			noEvidence: 1,
		},
	};
}

async function seedReceipts(t: T, a: Agents): Promise<Seeded> {
	const stampedA = await message(t, {
		from: "x",
		tenantId: A,
		tenantOrgId: A_ID,
	});
	const byAlice = await message(t, { from: "x", fromId: a.alice });
	const bySigma = await message(t, { from: "x", fromId: a.sigma });
	const byCamille = await message(t, { from: "camille" });
	const byPerson = await message(t, { from: "user:user_one" });
	const namedAgrees = await message(t, {
		from: "x",
		fromId: a.alice,
		tenantId: A,
	});
	const namedDisagrees = await message(t, {
		from: "x",
		fromId: a.alice,
		tenantId: B,
	});
	const nameAlone = await message(t, { from: "x", tenantId: A });
	const gone = await message(t, { from: "x", fromId: a.alice });
	await t.run((ctx) => ctx.db.delete(gone));
	const rows: Record<string, ReceiptRow> = {
		parentStamped: { messageId: stampedA },
		parentProven: { messageId: byAlice, recipientId: a.alice },
		toOperatorAgent: {
			messageId: byAlice,
			recipient: "sigma",
			recipientId: a.sigma,
		},
		parentNameAgrees: { messageId: namedAgrees },
		hasName: { messageId: byAlice, tenantId: B },
		hasId: { messageId: byAlice, tenantOrgId: B_ID },
		// The recipient never decides: a fleet message to a client agent stays fleet.
		fleetToClient: { messageId: bySigma, recipientId: a.alice },
		recipientElsewhere: {
			messageId: byAlice,
			recipient: "bob",
			recipientId: a.bob,
		},
		parentNameDisagrees: { messageId: namedDisagrees },
		parentPerson: { messageId: byPerson },
		parentNameOnlyAuthor: { messageId: byCamille, recipientId: a.alice },
		parentNameAlone: { messageId: nameAlone },
		parentGone: { messageId: gone },
	};
	const ids: Record<string, string> = {};
	for (const [label, row] of Object.entries(rows))
		ids[label] = await receipt(t, row);
	return {
		ids,
		stamped: {
			parentStamped: A,
			parentProven: A,
			toOperatorAgent: A,
		},
		buckets: {
			...NO_BUCKET,
			stamp: 3,
			hasOrg: 2,
			fleet: 1,
			conflict: 1,
			parentNameOnly: 3,
			personOnly: 1,
			noEvidence: 2,
		},
	};
}

async function seedDiary(t: T, a: Agents): Promise<Seeded> {
	const rows: Record<string, DiaryRow> = {
		byAlice: { createdById: a.alice },
		byBob: { createdById: a.bob, orchestrator: "bob" },
		hasName: { createdById: a.alice, orgId: B },
		taken: {
			createdById: a.alice,
			date: "2026-12-02",
			orgId: A,
			clerkOrgId: A_ID,
		},
		clashesStored: { createdById: a.alice, date: "2026-12-02" },
		clashesPage: { createdById: a.alice },
		fleet: { createdById: a.sigma, orchestrator: "sigma" },
		inactive: { createdById: a.ivan, orchestrator: "ivan" },
		personOne: { createdBy: "user:user_one", date: "2026-12-03" },
		nameOnly: {
			createdBy: "camille",
			orchestrator: "camille",
		},
	};
	const ids: Record<string, string> = {};
	for (const [label, row] of Object.entries(rows))
		ids[label] = await diary(t, row);
	return {
		ids,
		stamped: { byAlice: A, byBob: B },
		buckets: {
			...NO_BUCKET,
			stamp: 2,
			hasOrg: 2,
			fleet: 1,
			orgInactive: 1,
			personOnly: 1,
			noEvidence: 1,
			diaryClash: 2,
		},
	};
}

const SEEDS: Record<TableName, (t: T, a: Agents) => Promise<Seeded>> = {
	memories: seedMemories,
	messages: seedMessages,
	messageReceipts: seedReceipts,
	diary: seedDiary,
};

/** The columns a stamp writes, per table. */
const columnsOf = (table: TableName, slug: string) => {
	const orgId = testClerkOrgId(slug);
	switch (table) {
		case "memories":
			return { clerkOrgId: orgId };
		case "diary":
			return { orgId: slug, clerkOrgId: orgId };
		default:
			return { tenantId: slug, tenantOrgId: orgId };
	}
};

const snapshot = (t: T, table: TableName) =>
	t.run(async (ctx) => await ctx.db.query(table).collect());

const byId = (rows: { _id: string }[]) => new Map(rows.map((r) => [r._id, r]));

describe.each(TABLES)("%s", (table) => {
	test("dry run by default: bucket counts, per-organisation counts, ids; nothing written; no content", async () => {
		const t = createT();
		const seeded = await SEEDS[table](t, await seedOrgs(t));
		const before = await snapshot(t, table);
		const r = await t.mutation(door.run, { table });
		expect(r.dryRun).toBe(true);
		expect(r.examined).toBe(before.length);
		expect(r.buckets).toEqual(seeded.buckets);
		expect(r.written).toBe(0);
		const expectedIds = Object.keys(seeded.stamped).map((l) => seeded.ids[l]);
		expect([...r.ids].sort()).toEqual(expectedIds.sort());
		const perOrg: Record<string, number> = {};
		for (const slug of Object.values(seeded.stamped)) {
			perOrg[slug] = (perOrg[slug] ?? 0) + 1;
		}
		expect(
			Object.fromEntries(r.perOrg.map((o) => [o.orgSlug, o.rows])),
		).toEqual(perOrg);
		for (const o of r.perOrg) expect(o.orgId).toBe(testClerkOrgId(o.orgSlug));
		expect(JSON.stringify(r)).not.toMatch(
			/SECRET-BODY|camille|alice|bob|sigma|user_/,
		);
		expect(await snapshot(t, table)).toEqual(before);
	});

	test("apply writes exactly the stamp on exactly those rows; a second apply writes 0", async () => {
		const t = createT();
		const seeded = await SEEDS[table](t, await seedOrgs(t));
		const before = byId(await snapshot(t, table));
		const r = await t.mutation(door.run, { table, dryRun: false });
		expect(r.written).toBe(Object.keys(seeded.stamped).length);
		const labelOfId = new Map(
			Object.entries(seeded.ids).map(([label, id]) => [id, label]),
		);
		for (const row of await snapshot(t, table)) {
			const slug = seeded.stamped[labelOfId.get(row._id) ?? ""];
			expect(row, labelOfId.get(row._id)).toEqual(
				slug === undefined
					? before.get(row._id)
					: { ...before.get(row._id), ...columnsOf(table, slug) },
			);
		}
		const again = await t.mutation(door.run, { table, dryRun: false });
		expect(again.written).toBe(0);
		expect(again.ids).toEqual([]);
		expect(again.perOrg).toEqual([]);
	});

	test("revert: dry by default, restores the exact previous rows, leaves a changed or missing row", async () => {
		const t = createT();
		await SEEDS[table](t, await seedOrgs(t));
		const before = await snapshot(t, table);
		const { ids } = await t.mutation(door.run, { table, dryRun: false });
		const applied = await snapshot(t, table);

		const dry = await t.mutation(door.revert, { table, ids });
		expect(dry).toMatchObject({
			dryRun: true,
			requested: ids.length,
			revertible: ids.length,
			reverted: 0,
		});
		expect(await snapshot(t, table)).toEqual(applied);

		const done = await t.mutation(door.revert, { table, ids, dryRun: false });
		expect(done).toMatchObject({
			reverted: ids.length,
			changedSince: 0,
			missing: 0,
		});
		expect(await snapshot(t, table)).toEqual(before);

		const twice = await t.mutation(door.revert, { table, ids, dryRun: false });
		expect(twice).toMatchObject({ reverted: 0, changedSince: ids.length });

		const second = await t.mutation(door.run, { table, dryRun: false });
		const [changed, removed] = second.ids;
		const column =
			table === "memories" || table === "diary" ? "clerkOrgId" : "tenantOrgId";
		await t.run(async (ctx) => {
			await ctx.db.patch(changed as Id<"diary">, { [column]: OP_ID } as never);
			await ctx.db.delete(removed as Id<"diary">);
		});
		const r = await t.mutation(door.revert, {
			table,
			ids: [changed, removed],
			dryRun: false,
		});
		expect(r).toMatchObject({ reverted: 0, changedSince: 1, missing: 1 });
		expect(
			(await snapshot(t, table)).find((x) => x._id === changed),
		).toMatchObject({ [column]: OP_ID });
	});
});

describe("what a member can newly read equals the per-organisation count", () => {
	const member = (t: T, slug: string) =>
		t.withIdentity({
			subject: `user_reader_${slug}`,
			organizationSlug: slug,
			org_id: testClerkOrgId(slug),
			org_role: "org:editor",
		} as never);

	type Read = (t: T, slug: string, all: string[]) => Promise<number>;
	const READS: Record<TableName, Read> = {
		memories: async (t, slug, all) => {
			let n = 0;
			for (const memoryId of all) {
				if (await member(t, slug).query(api.memories.getMemory, { memoryId }))
					n += 1;
			}
			return n;
		},
		messages: async (t, slug) =>
			(await member(t, slug).query(api.messages.listMessages, {})).length,
		messageReceipts: async (t, slug) => {
			const n = await member(t, slug).query(api.messages.getUnreadCount, {
				orchestratorId: slug === A ? "alice" : "bob",
			});
			return typeof n === "number" ? n : n.count;
		},
		diary: async (t, slug) => {
			const r = await member(t, slug).query(api.diary.list, {});
			return Array.isArray(r) ? r.length : r.items.length;
		},
	};

	/** Two provable rows of A, one of B, one a name alone would give to A. */
	async function seedVisible(t: T, table: TableName, a: Agents) {
		const authors = [a.alice, a.alice, a.bob];
		for (const [i, author] of [...authors, undefined].entries()) {
			const org = author === a.bob ? "bob" : "alice";
			const by = author === undefined ? {} : { fromId: author };
			if (table === "memories") {
				await memory(t, {
					createdBy: "camille",
					...(author === undefined ? {} : { createdById: author }),
				});
			} else if (table === "diary") {
				await diary(t, {
					orchestrator: org,
					date: `2026-12-1${i}`,
					createdBy: "camille",
					...(author === undefined ? {} : { createdById: author }),
				});
			} else {
				const messageId = await message(t, { from: "camille", ...by });
				if (table === "messageReceipts") {
					await receipt(t, { messageId, recipient: org });
				}
			}
		}
	}

	test.each(TABLES)("%s", async (table) => {
		const t = createT();
		await seedVisible(t, table, await seedOrgs(t));
		const all = (await snapshot(t, table)).map((r) => r._id as string);
		const before: Record<string, number> = {
			[A]: await READS[table](t, A, all),
			[B]: await READS[table](t, B, all),
		};
		const r = await t.mutation(door.run, { table, dryRun: false });
		const counted: Record<string, number> = Object.fromEntries(
			r.perOrg.map((o) => [o.orgSlug, o.rows]),
		);
		expect(counted).toEqual({ [A]: 2, [B]: 1 });
		for (const slug of [A, B]) {
			expect((await READS[table](t, slug, all)) - before[slug], slug).toBe(
				counted[slug],
			);
		}
	});
});

describe("diary clash: one entry per organisation and day, never decided by name", () => {
	test("another orchestrator's entry that day withholds the row; another day does not", async () => {
		const t = createT();
		const a = await seedOrgs(t);
		await diary(t, {
			orchestrator: "camille",
			date: "2026-12-05",
			orgId: A,
			clerkOrgId: A_ID,
		});
		const sameDay = await diary(t, {
			date: "2026-12-05",
			createdById: a.alice,
		});
		const otherDay = await diary(t, {
			date: "2026-12-06",
			createdById: a.alice,
		});
		const r = await t.mutation(door.run, { table: "diary" });
		expect(r.ids).toEqual([otherDay]);
		expect(r.ids).not.toContain(sameDay);
		expect(r.buckets.diaryClash).toBe(1);
	});

	test("a day over the read bound refuses the run", async () => {
		const t = createT();
		const a = await seedOrgs(t);
		await diary(t, { createdById: a.alice });
		for (let i = 0; i < 500; i++)
			await diary(t, { orgId: B, clerkOrgId: B_ID });
		await expect(
			t.mutation(door.run, { table: "diary", pageSize: 1 }),
		).rejects.toThrow(/SCAN_CAP_EXCEEDED/);
	});
});

describe("organisation mappings are read once, by permanent ID", () => {
	const mapping = (t: T, slug: string, orgId: string, isActive: boolean) =>
		t.run((ctx) =>
			ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: orgId,
				allowedOrchestrators: [],
				scopes: [],
				displayName: slug,
				isActive,
				createdAt: 1,
			}),
		);

	test.each([
		"run",
		"revert",
	] as const)("%s refuses two active mappings carrying one ID", async (fn) => {
		const t = createT();
		await seedOrgs(t);
		await mapping(t, "crs-twin", A_ID, true);
		await expect(
			fn === "run"
				? t.mutation(door.run, { table: "memories" })
				: t.mutation(door.revert, { table: "memories", ids: [] }),
		).rejects.toThrow(/DUPLICATE_ACTIVE_ORG_ID/);
	});

	test("an inactive mapping beside the active one does not hide or rename it", async () => {
		const t = createT();
		const a = await seedOrgs(t);
		await mapping(t, "crs-former", A_ID, false);
		await memory(t, { createdBy: "x", createdById: a.alice });
		const r = await t.mutation(door.run, { table: "memories" });
		expect(r.perOrg).toEqual([{ orgId: A_ID, orgSlug: A, rows: 1 }]);
	});

	test("a mapping table over the read bound refuses the run", async () => {
		const t = createT();
		await seedOrgs(t);
		await t.run(async (ctx) => {
			for (let i = 0; i < 1000; i++) {
				await ctx.db.insert("client_org_mapping", {
					clerkOrgSlug: `crs-filler-${i}`,
					allowedOrchestrators: [],
					scopes: [],
					displayName: "f",
					isActive: false,
					createdAt: 1,
				});
			}
		});
		await expect(t.mutation(door.run, { table: "memories" })).rejects.toThrow(
			/truncated read/,
		);
	});
});

describe("refusals", () => {
	test.each([
		"run",
		"revert",
	] as const)("%s refuses without exactly one operator organisation", async (fn) => {
		const t = createT();
		await expect(
			fn === "run"
				? t.mutation(door.run, { table: "memories" })
				: t.mutation(door.revert, { table: "memories", ids: [] }),
		).rejects.toThrow(/OPERATOR_ORG_NOT_ONE/);
	});

	test("revert is bounded", async () => {
		const t = createT();
		await seedOrgs(t);
		await expect(
			t.mutation(door.revert, {
				table: "memories",
				ids: Array.from({ length: 201 }, (_, i) => `id${i}`),
			}),
		).rejects.toThrow(/at most 200/);
	});

	test("one call reads one page and the cursor continues", async () => {
		const t = createT();
		await seedMemories(t, await seedOrgs(t));
		let cursor: string | null = null;
		let examined = 0;
		let stamp = 0;
		let calls = 0;
		do {
			const r: {
				examined: number;
				buckets: { stamp: number };
				nextCursor: string | null;
			} = await t.mutation(door.run, {
				table: "memories",
				pageSize: 3,
				cursor,
			});
			expect(r.examined).toBeLessThanOrEqual(3);
			examined += r.examined;
			stamp += r.buckets.stamp;
			cursor = r.nextCursor;
			calls += 1;
		} while (cursor !== null && calls < 20);
		expect({ examined, stamp }).toEqual({ examined: 20, stamp: 5 });
	});
});
