/// <reference types="vite/client" />
//
// migrations/orphanOrgStamp: rows with no permanent organisation ID are counted per
// table, the ones an author proves are stamped, the rest are listed and left
// (task k1750je84hrvezsfesyg4h9xz18mwkzv, line k17bxddj6c03z70ssfxtw093dx8fv1gy).

import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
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

const door = internal.migrations.orphanOrgStamp;

const OP = "oos-operator";
const A = "oos-client-a";
const B = "oos-client-b";
const OFF = "oos-client-off";
const OP_ID = testClerkOrgId(OP);
const A_ID = testClerkOrgId(A);
const B_ID = testClerkOrgId(B);

const TABLES = [
	"tasks",
	"messages",
	"messageReceipts",
	"missions",
	"briefingNotes",
	"diary",
] as const;
type Table = (typeof TABLES)[number];

const CONTENT = "SECRET-BODY";

async function seed(t: T) {
	return await t.run(async (ctx) => {
		const agent = (orgSlug: string, name: string) =>
			ctx.db.insert("agents", {
				orgSlug,
				clerkOrgId: testClerkOrgId(orgSlug),
				name,
				normalizedName: name,
				isActive: true,
				createdAt: 1,
			});
		for (const slug of [OP, A, B, OFF]) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: slug === A ? ["alice"] : [],
				scopes: ["view-own-tasks"],
				displayName: slug,
				isActive: slug !== OFF,
				createdAt: 1,
				...(slug === OP ? { orgKind: "operator" as const } : {}),
			});
		}
		const dangling = await agent(A, "ghost");
		await ctx.db.delete(dangling);
		await agent(A, "twin");
		await agent(B, "twin");
		return {
			sigma: await agent(OP, "sigma"),
			pi: await agent(OP, "pi"),
			alice: await agent(A, "alice"),
			bob: await agent(B, "bob"),
			ivan: await agent(OFF, "ivan"),
			dangling,
		};
	});
}

type Author = { label?: string; id?: string; orgId?: string };

/** One row of `table` with no permanent org ID, written by `author`. */
async function row(t: T, table: Table, author: Author, extra = {}) {
	const { label, id, orgId } = author;
	return await t.run(async (ctx): Promise<string> => {
		const by = {
			createdBy: label ?? "nobody",
			...(id !== undefined ? { createdById: id } : {}),
			...(orgId !== undefined ? { orgId } : {}),
		};
		const message = {
			from: label ?? "nobody",
			...(id !== undefined ? { fromId: id } : {}),
			...(orgId !== undefined ? { tenantId: orgId } : {}),
			channel: "broadcast",
			content: CONTENT,
			createdAt: 1,
		};
		switch (table) {
			case "tasks":
				return await ctx.db.insert("tasks", {
					title: CONTENT,
					status: "todo",
					priority: "low",
					assignedTo: "sigma",
					createdAt: 1,
					updatedAt: 1,
					...by,
					...extra,
				});
			case "missions":
				return await ctx.db.insert("missions", {
					name: CONTENT,
					project: "p",
					status: "plan",
					priority: "low",
					pilot: "sigma",
					agents: [],
					createdAt: 1,
					updatedAt: 1,
					...by,
					...extra,
				});
			case "briefingNotes":
				return await ctx.db.insert("briefingNotes", {
					title: CONTENT,
					topic: "x",
					participants: [],
					content: CONTENT,
					createdAt: 1,
					...by,
					...extra,
				});
			case "diary":
				return await ctx.db.insert("diary", {
					date: "2026-12-01",
					orchestrator: "sigma",
					content: CONTENT,
					createdAt: 1,
					...by,
					...extra,
				});
			case "messages":
				return await ctx.db.insert("messages", { ...message, ...extra });
			case "messageReceipts": {
				const messageId = await ctx.db.insert("messages", message);
				return await ctx.db.insert("messageReceipts", {
					messageId,
					recipient: "eta",
					...(orgId !== undefined ? { tenantId: orgId } : {}),
					...extra,
				});
			}
		}
	});
}

const read = (t: T, id: string) =>
	t.run(async (ctx) => await ctx.db.get(id as Id<"tasks">)) as Promise<Record<
		string,
		unknown
	> | null>;

const inventory = (t: T, table: Table) =>
	t.query(door.inventory, { table, pageSize: 100 });
const run = (t: T, table: Table, dryRun?: boolean) =>
	t.mutation(door.run, {
		table,
		pageSize: 100,
		...(dryRun === undefined ? {} : { dryRun }),
	});

const isMessageTable = (table: Table) =>
	table === "messages" || table === "messageReceipts";

/** The columns `run` adds, per table and owner. */
const added = (table: Table, orgId: string, slug: string) =>
	isMessageTable(table)
		? { tenantOrgId: orgId, tenantId: slug }
		: orgId === OP_ID
			? { clerkOrgId: orgId }
			: { clerkOrgId: orgId, orgId: slug };

describe.each(TABLES)("%s: every verdict", (table) => {
	test("resolvable by ID and by fleet label; run stamps only those; revert restores", async () => {
		const t = createT();
		const a = await seed(t);
		const date = (d: string) => (table === "diary" ? { date: d } : {});
		const fleetById = await row(t, table, { id: a.sigma }, date("2026-01-01"));
		const fleetByLabel = await row(t, table, { label: "Sigma" }, date("2026-01-02"));
		const clientById = await row(t, table, { id: a.alice }, date("2026-01-03"));
		const unresolved = [
			await row(t, table, { id: a.dangling, label: "sigma" }, date("2026-02-01")),
			await row(t, table, { id: "user_one", label: "sigma" }, date("2026-02-02")),
			await row(t, table, { label: "user:user_one" }, date("2026-02-03")),
			await row(t, table, { label: "alice" }, date("2026-02-04")),
			await row(t, table, { label: "twin" }, date("2026-02-05")),
			await row(t, table, { label: "unknown-name" }, date("2026-02-06")),
			await row(t, table, { id: a.ivan }, date("2026-02-07")),
			await row(t, table, { label: "sigma", orgId: A }, date("2026-02-08")),
		];

		const before = await inventory(t, table);
		expect(before.resolvable.fleet).toMatchObject({ byAuthorId: 1, byLabel: 1 });
		expect(before.resolvable.client).toMatchObject({ byAuthorId: 1, byLabel: 0 });
		expect(before.unresolved).toMatchObject({
			danglingId: 1,
			personOnly: 2,
			clientLabelOnly: 1,
			labelSeveralAgents: 1,
			labelNoAgent: 1,
			orgInactive: 1,
		});
		expect(before.slugOnly).toMatchObject({ backfillable: 1 });
		expect([...before.unresolvedIds].sort()).toEqual([...unresolved].sort());
		expect(before.resolvableDates?.oldest).toBeLessThanOrEqual(
			before.resolvableDates?.newest ?? 0,
		);
		expect(before.unresolvedDates).not.toBeNull();
		expect(JSON.stringify(before)).not.toContain(CONTENT);
		expect(JSON.stringify(before)).not.toContain("user_one");

		const ids = [fleetById, fleetByLabel, clientById];
		const original = await Promise.all(ids.map((id) => read(t, id)));
		const untouched = await Promise.all(unresolved.map((id) => read(t, id)));

		const dry = await run(t, table);
		expect(dry).toMatchObject({ dryRun: true, written: 0 });
		expect(await Promise.all(ids.map((id) => read(t, id)))).toEqual(original);

		const real = await run(t, table, false);
		expect(real.written).toBe(3);
		expect(real.stamped).toEqual(dry.stamped);
		expect(real.stamped).toEqual([
			{ id: fleetById, orgId: OP_ID },
			{ id: fleetByLabel, orgId: OP_ID },
			{ id: clientById, orgId: A_ID },
		]);
		expect(await read(t, fleetById)).toEqual({ ...original[0], ...added(table, OP_ID, OP) });
		expect(await read(t, clientById)).toEqual({ ...original[2], ...added(table, A_ID, A) });
		expect(await Promise.all(unresolved.map((id) => read(t, id)))).toEqual(untouched);

		expect((await run(t, table, false)).written).toBe(0);

		const dryRevert = await t.mutation(door.revert, { table, rows: real.stamped });
		expect(dryRevert).toMatchObject({ revertible: 3, reverted: 0 });
		const wrongOrg = await t.mutation(door.revert, {
			table,
			rows: real.stamped.map((s) => ({ id: s.id, orgId: B_ID })),
			dryRun: false,
		});
		expect(wrongOrg).toMatchObject({ reverted: 0, changedSince: 3 });
		const reverted = await t.mutation(door.revert, {
			table,
			rows: real.stamped,
			dryRun: false,
		});
		expect(reverted).toMatchObject({ reverted: 3, changedSince: 0, missing: 0 });
		expect(await Promise.all(ids.map((id) => read(t, id)))).toEqual(original);
	});
});

describe("messages and receipts", () => {
	test("a system message with no author has its own reason", async () => {
		const t = createT();
		await seed(t);
		await row(t, "messages", { label: "system" });
		await row(t, "messageReceipts", { label: "system" });
		expect((await inventory(t, "messageReceipts")).unresolved.systemNoAuthor).toBe(1);
		expect((await inventory(t, "messages")).unresolved.systemNoAuthor).toBe(2);
	});

	test("a receipt follows its message's stamp, whoever the recipient is", async () => {
		const t = createT();
		const a = await seed(t);
		const fleet = await row(t, "messageReceipts", { id: a.alice }, { recipientId: a.pi });
		const stamped = await t.run(async (ctx) => {
			const messageId = await ctx.db.insert("messages", {
				from: "alice",
				channel: "broadcast",
				content: CONTENT,
				createdAt: 1,
				tenantId: OP,
				tenantOrgId: OP_ID,
			});
			return await ctx.db.insert("messageReceipts", {
				messageId,
				recipient: "alice",
				recipientId: a.alice,
			});
		});
		const out = await run(t, "messageReceipts", false);
		expect(out.stamped).toEqual([
			{ id: fleet, orgId: A_ID },
			{ id: stamped, orgId: OP_ID },
		]);
	});

	test("missing message, slug-only message and third-organisation recipient stay unresolved", async () => {
		const t = createT();
		const a = await seed(t);
		const gone = await row(t, "messageReceipts", { id: a.sigma });
		await t.run(async (ctx) => {
			const receipt = await ctx.db.get(gone as Id<"messageReceipts">);
			if (receipt) await ctx.db.delete(receipt.messageId);
		});
		await row(t, "messageReceipts", { id: a.sigma, orgId: A }, { tenantId: undefined });
		await row(t, "messageReceipts", { id: a.alice }, { recipientId: a.bob });
		const out = await inventory(t, "messageReceipts");
		expect(out.unresolved).toMatchObject({
			missingMessage: 1,
			messageSlugOnly: 1,
			conflict: 1,
		});
		expect((await run(t, "messageReceipts", false)).written).toBe(0);
	});

	test("counts the unread client receipts that a name-only fleet inbox holds today", async () => {
		const t = createT();
		const a = await seed(t);
		await row(t, "messageReceipts", { id: a.alice });
		expect((await inventory(t, "messageReceipts")).unreadNameOnlyClient).toBe(1);
	});
});

describe("system notices take the organisation of their task", () => {
	const notice = (content: string) => ({ content });
	const carried = (taskId: string, prose = "UNBLOCKED: task x is unblocked") =>
		`${prose} — ${JSON.stringify({ taskId, unblockedBy: "y" })}`;

	async function world() {
		const t = createT();
		const a = await seed(t);
		const task = (org: string | undefined) =>
			row(t, "tasks", { label: "sigma" }, org === undefined ? {} : { clerkOrgId: org });
		const tasks = {
			fleet: await task(OP_ID),
			client: await task(A_ID),
			none: await task(undefined),
			off: await task(testClerkOrgId(OFF)),
			erased: await task(A_ID),
		};
		await t.run(async (ctx) => ctx.db.delete(tasks.erased as Id<"tasks">));
		const send = (content: string, recipientId?: string) =>
			t.run(async (ctx) => {
				const messageId = await ctx.db.insert("messages", {
					from: "system",
					channel: "sigma",
					createdAt: 1,
					...notice(content),
				});
				const receiptId = await ctx.db.insert("messageReceipts", {
					messageId,
					recipient: "sigma",
					...(recipientId === undefined ? {} : { recipientId }),
				});
				return { messageId: messageId as string, receiptId: receiptId as string };
			});
		return { t, a, tasks, send };
	}

	async function mailbox() {
		const w = await world();
		const { tasks, send, a } = w;
		const resolved = {
			fleet: await send(carried(tasks.fleet)),
			client: await send(carried(tasks.client), a.alice),
		};
		const left = [
			await send(carried(tasks.none)),
			await send(carried(tasks.off)),
			await send(carried(tasks.erased)),
			await send(`${carried(tasks.client).slice(0, -1)}`),
			await send(`UNBLOCKED — {"taskId":"${tasks.client}",}`),
			await send(`${carried(tasks.client)} and then some prose`),
			await send(`see taskId "${tasks.client}" for the context`),
			await send(carried(a.alice)),
			await send(`UNBLOCKED — ${JSON.stringify({ reason: "no task" })}`),
		];
		return { ...w, resolved, left };
	}

	test.each(["messages", "messageReceipts"] as const)(
		"%s: counted on its own line; dry run writes nothing; run then revert restores",
		async (table) => {
			const { t, resolved, left } = await mailbox();
			const key = table === "messages" ? "messageId" : "receiptId";
			const ids = [resolved.fleet[key], resolved.client[key]];
			const all = [...ids, ...left.map((m) => m[key])];
			const original = await Promise.all(all.map((id) => read(t, id)));

			const before = await inventory(t, table);
			expect(before.resolvable.fleet.bySystemNoticeTask).toBe(1);
			expect(before.resolvable.client.bySystemNoticeTask).toBe(1);
			expect(before.unresolved.systemNoAuthor).toBe(left.length);
			expect([...before.unresolvedIds].sort()).toEqual(
				left.map((m) => m[key]).sort(),
			);

			const dry = await run(t, table);
			expect(dry).toMatchObject({ dryRun: true, written: 0 });
			expect(await Promise.all(all.map((id) => read(t, id)))).toEqual(original);

			const real = await run(t, table, false);
			expect(real.stamped).toEqual([
				{ id: ids[0], orgId: OP_ID },
				{ id: ids[1], orgId: A_ID },
			]);
			expect(await read(t, ids[0])).toEqual({ ...original[0], ...added(table, OP_ID, OP) });
			expect(await read(t, ids[1])).toEqual({ ...original[1], ...added(table, A_ID, A) });

			const reverted = await t.mutation(door.revert, {
				table,
				rows: real.stamped,
				dryRun: false,
			});
			expect(reverted).toMatchObject({ reverted: 2, changedSince: 0 });
			expect(await Promise.all(all.map((id) => read(t, id)))).toEqual(original);
		},
	);

	test("a notice whose prose carries a block of the same shape takes the FINAL task's organisation", async () => {
		const { t, tasks, send } = await world();
		// A task title that is itself a notice tail, naming a task of another org.
		const title = carried(tasks.fleet);
		const sent = await send(
			carried(tasks.client, `UNBLOCKED: task x ("${title}") is unblocked`),
		);
		const before = await inventory(t, "messages");
		expect(before.resolvable.client.bySystemNoticeTask).toBe(1);
		expect(before.resolvable.fleet.bySystemNoticeTask).toBe(0);
		const out = await run(t, "messages", false);
		expect(out.stamped).toEqual([{ id: sent.messageId, orgId: A_ID }]);
		expect(await read(t, sent.messageId)).toMatchObject({
			tenantOrgId: A_ID,
			tenantId: A,
		});
	});

	test("receipts follow a message already stamped", async () => {
		const { t } = await mailbox();
		await run(t, "messages", false);
		const out = await run(t, "messageReceipts", false);
		expect(out.stamped.map((s) => s.orgId)).toEqual([OP_ID, A_ID]);
	});

	test("a receipt whose recipient agent is of a third organisation is a conflict", async () => {
		const { t, a, tasks, send } = await world();
		await send(carried(tasks.client), a.bob);
		expect((await inventory(t, "messageReceipts")).unresolved.conflict).toBe(1);
		expect((await run(t, "messageReceipts", false)).written).toBe(0);
	});
});

// Invented names only. A ruling is data the caller passes: no label is in the code.
const operatorRuling = (label: string) => ({
	label,
	judge: "operator" as const,
	reason: "relay of the operator",
});
const fieldRuling = (label: string) => ({
	label,
	judge: "orchestratorField" as const,
	reason: "transport label, the orchestrator field names the writer",
});

type Ruling = ReturnType<typeof operatorRuling | typeof fieldRuling>;
const ruledInventory = (t: T, table: Table, labelRulings: Ruling[]) =>
	t.query(door.inventory, { table, pageSize: 100, labelRulings });
const ruledRun = (t: T, table: Table, labelRulings: Ruling[], dryRun?: boolean) =>
	t.mutation(door.run, {
		table,
		pageSize: 100,
		labelRulings,
		...(dryRun === undefined ? {} : { dryRun }),
	});

describe.each(TABLES)("%s: label rulings", (table) => {
	test("a ruled label is stamped; a label left out, a client agent's, a person, a slug and an author ID are not moved", async () => {
		const t = createT();
		const a = await seed(t);
		const date = (d: string) => (table === "diary" ? { date: d } : {});
		const ruled = await row(t, table, { label: "relay-hub" }, date("2026-04-01"));
		const byId = await row(t, table, { id: a.alice, label: "relay-hub" }, date("2026-04-02"));
		const listed = [
			await row(t, table, { label: "bluefin-old-station" }, date("2026-05-01")),
			await row(t, table, { label: A }, date("2026-05-02")),
			await row(t, table, { label: "zz-test-label" }, date("2026-05-03")),
			await row(t, table, { label: "Relay-Hub" }, date("2026-05-04")),
			await row(t, table, { label: "alice" }, date("2026-05-05")),
			await row(t, table, { label: "user:user_one" }, date("2026-05-06")),
			await row(t, table, { id: a.dangling, label: "relay-hub" }, date("2026-05-07")),
			await row(t, table, { label: "relay-hub", orgId: A }, date("2026-05-08")),
		];
		const rulings = [
			operatorRuling("relay-hub"),
			operatorRuling("alice"),
			operatorRuling("user:user_one"),
		];

		// Without the argument, nothing changes.
		const plain = await inventory(t, table);
		expect(plain.resolvable.fleet.byRuling).toBe(0);
		expect(plain.byRuling).toEqual([]);
		expect(plain.unresolvedIds).toContain(ruled);

		const before = await ruledInventory(t, table, rulings);
		expect(before.byRuling).toEqual([{ label: "relay-hub", count: 1 }]);
		expect(before.resolvable.fleet.byRuling).toBe(1);
		expect([...before.unresolvedIds].sort()).toEqual([...listed].sort());

		const all = [ruled, byId, ...listed];
		const original = await Promise.all(all.map((id) => read(t, id)));
		const dry = await ruledRun(t, table, rulings);
		expect(dry).toMatchObject({ dryRun: true, written: 0 });
		expect(dry.byRuling).toEqual([{ label: "relay-hub", count: 1 }]);
		expect(await Promise.all(all.map((id) => read(t, id)))).toEqual(original);

		const real = await ruledRun(t, table, rulings, false);
		expect(real.byRuling).toEqual([{ label: "relay-hub", count: 1 }]);
		expect(real.stamped).toEqual([
			{ id: ruled, orgId: OP_ID },
			{ id: byId, orgId: A_ID },
		]);
		expect(await read(t, ruled)).toEqual({ ...original[0], ...added(table, OP_ID, OP) });
		expect(await Promise.all(listed.map((id) => read(t, id)))).toEqual(original.slice(2));

		const reverted = await t.mutation(door.revert, {
			table,
			rows: real.stamped,
			dryRun: false,
		});
		expect(reverted).toMatchObject({ reverted: 2, changedSince: 0 });
		expect(await Promise.all(all.map((id) => read(t, id)))).toEqual(original);
	});
});

describe("label rulings: the orchestrator field, notices and refusals", () => {
	test("a diary under a transport label takes the organisation of a known operator orchestrator only", async () => {
		const t = createT();
		await seed(t);
		const entry = (orchestrator: string, date: string) =>
			row(t, "diary", { label: "transport-hub" }, { orchestrator, date });
		const stamped = await entry("sigma", "2026-06-01");
		const clash = await entry("pi", "2026-06-01");
		const listed = [
			await entry("nobody-here", "2026-06-02"),
			await entry("alice", "2026-06-03"),
			await entry("twin", "2026-06-04"),
		];
		const rulings = [fieldRuling("transport-hub")];
		const before = await ruledInventory(t, "diary", rulings);
		expect(before.byRuling).toEqual([{ label: "transport-hub", count: 1 }]);
		expect(before.unresolved).toMatchObject({ labelNoAgent: 3, diaryClash: 1 });
		const untouched = await Promise.all([clash, ...listed].map((id) => read(t, id)));
		const original = await read(t, stamped);

		const real = await ruledRun(t, "diary", rulings, false);
		expect(real.stamped).toEqual([{ id: stamped, orgId: OP_ID }]);
		expect(await Promise.all([clash, ...listed].map((id) => read(t, id)))).toEqual(untouched);
		await t.mutation(door.revert, { table: "diary", rows: real.stamped, dryRun: false });
		expect(await read(t, stamped)).toEqual(original);
	});

	test("a system notice is not moved by a ruling on its sender word", async () => {
		const t = createT();
		await seed(t);
		await row(t, "messages", { label: "system" });
		const out = await ruledRun(t, "messages", [operatorRuling("system")], false);
		expect(out.written).toBe(0);
	});

	test("a receipt follows its message, ruling included", async () => {
		const t = createT();
		await seed(t);
		const receipt = await row(t, "messageReceipts", { label: "relay-hub" });
		const out = await ruledRun(t, "messageReceipts", [operatorRuling("relay-hub")], false);
		expect(out.stamped).toEqual([{ id: receipt, orgId: OP_ID }]);
		expect(out.byRuling).toEqual([{ label: "relay-hub", count: 1 }]);
	});

	test.each([
		["an empty label", "tasks", [operatorRuling(" ")]],
		["an empty reason", "tasks", [{ ...operatorRuling("x"), reason: " " }]],
		["the same label twice", "tasks", [operatorRuling("x"), operatorRuling("x")]],
		["orchestratorField off the diary", "tasks", [fieldRuling("x")]],
	] as const)("refuses %s", async (_name, table, rulings) => {
		const t = createT();
		await seed(t);
		await expect(ruledInventory(t, table, [...rulings])).rejects.toThrow("LABEL_RULING_REFUSED");
		await expect(ruledRun(t, table, [...rulings], false)).rejects.toThrow("LABEL_RULING_REFUSED");
	});
});

describe("diary", () => {
	test("a day the organisation already holds is left, for a client and for the fleet", async () => {
		const t = createT();
		const a = await seed(t);
		for (const id of [a.alice, a.sigma]) {
			const date = id === a.alice ? "2026-03-01" : "2026-03-02";
			await row(t, "diary", { id }, { date });
			await row(t, "diary", { id }, { date });
		}
		const out = await inventory(t, "diary");
		expect(out.unresolved.diaryClash).toBe(2);
		expect((await run(t, "diary", false)).written).toBe(2);
		expect((await run(t, "diary", false)).written).toBe(0);
	});
});

describe("readers after a fleet stamp", () => {
	async function mailbox() {
		const t = createT();
		const a = await seed(t);
		const send = (recipient: string, recipientId?: string) =>
			t.run(async (ctx) => {
				const messageId = await ctx.db.insert("messages", {
					from: "sigma",
					fromId: a.sigma,
					channel: recipient,
					content: CONTENT,
					createdAt: 1,
				});
				await ctx.db.insert("messageReceipts", {
					messageId,
					recipient,
					...(recipientId === undefined ? {} : { recipientId }),
				});
			});
		// "eta" has no agents row: the name-keyed fleet reader. "pi" is read by ID.
		await send("eta");
		await send("pi", a.pi);
		const service = t.withIdentity({ subject: "test-service-account-user-id" });
		const member = t.withIdentity({
			subject: "user_member",
			org_slug: A,
			org_id: A_ID,
			org_role: "org:member",
		} as never);
		const piSeat = { verifiedActor: { agentId: a.pi, orgSlug: OP } };
		const view = async () => ({
			byName: (
				await service.query(api.messages.checkNewMessagesEnvelope, { recipient: "eta" })
			).messages.map((m) => m.messageId),
			byId: (
				await service.query(api.messages.checkNewMessagesEnvelope, piSeat)
			).messages.map((m) => m.messageId),
			unreadByName: await service.query(api.messages.getUnreadCount, {
				orchestratorId: "eta",
			}),
			unreadById: await service.query(api.messages.getUnreadCount, piSeat),
			history: (await service.query(api.messages.listMessages, {})).map((m) => m._id),
			client: (await member.query(api.messages.listMessages, {})).length,
		});
		return { t, service, view };
	}

	test("the fleet recipient still reads and counts them; a client member never does", async () => {
		const { t, service, view } = await mailbox();
		const before = await view();
		expect(before.byName).toHaveLength(1);
		expect(before.byId).toHaveLength(1);
		expect(before).toMatchObject({ unreadByName: 1, unreadById: 1, client: 0 });

		expect((await run(t, "messages", false)).written).toBe(2);
		expect((await run(t, "messageReceipts", false)).written).toBe(2);
		expect(await view()).toEqual(before);

		const [mine] = (
			await service.query(api.messages.checkNewMessagesEnvelope, { recipient: "eta" })
		).messages;
		expect(
			await service.mutation(api.messages.markAsRead, {
				receiptIds: [mine.receiptId],
			}),
		).toBe(1);
	});
});
