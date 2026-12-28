/// <reference types="vite/client" />
/**
 * Write-scope poles (W1 derives / W2 foreign / W3 refuse / W4 master) for the
 * memories, messages, messageReceipts, diary, recurringTasks and businessUnits
 * tables (task k178wah61pt890dwj10xsesxj98dh9fb). W1/W2/W3 callers are ordinary
 * members of org-a, never the service account, except where a door only admits a
 * seat (the service account carrying a verified org-a agent).
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { storeClaimed } from "../../tests/fixtures/storeClaimed";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { seedBillableProjects } from "../../tests/lib/seedBillableProjects";
import { insertTaskRow } from "../../tests/lib/seedFleetAgents";
import { fleetActorClaim } from "../../tests/lib/withFleetClaim";
import {
	A,
	ANON,
	admin,
	B,
	type Caller,
	master,
	member,
	noKeyCallers,
	outcome,
	world as seedWorld,
	type T,
} from "../../tests/lib/writeScopeWorld";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

// Fake timers keep the RAG jobs the doors schedule from running.
beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
});

const world = () => seedWorld(modules);

const TABLES = [
	"memories",
	"messages",
	"messageReceipts",
	"diary",
	"recurringTasks",
	"businessUnits",
] as const;
type Table = (typeof TABLES)[number];

/** R-54: what the service account is told at a door that needs a verified claim. */
const CLAIMLESS = /"reason":"claimless-service-account"/;

/** Every row of the table, for "nothing was written / changed". */
const rows = (t: T, table: Table) =>
	t.run(
		async (ctx) =>
			(await ctx.db.query(table).collect()) as Record<string, unknown>[],
	);

const snapshot = async (t: T) => {
	const all: Record<string, unknown> = {};
	for (const table of TABLES) all[table] = await rows(t, table);
	return all;
};

/** A write refused for `reason` that leaves all six tables as they were. */
async function refused(t: T, write: () => Promise<unknown>, reason: RegExp) {
	const before = await snapshot(t);
	const got = await outcome(write);
	console.log(`REFUSAL ${expect.getState().currentTestName} :: ${got}`);
	expect(got).toMatch(reason);
	expect(await snapshot(t)).toEqual(before);
}

// ── row seeders ─────────────────────────────────────────────────────────────

type Org = "org-a" | "org-b";
const seatOf = (org: Org) => (org === "org-a" ? "seat-a" : "seat-b");

const seedMemory = (t: T, org: Org, extra: Record<string, unknown> = {}) =>
	t.run((ctx) =>
		ctx.db.insert("memories", {
			namespace: `team/${testClerkOrgId(org)}/notes`,
			type: "project",
			content: `${org} secret`,
			createdBy: "user:user-a",
			createdById: "user:user-a",
			relations: [],
			isLatest: true,
			clerkOrgId: testClerkOrgId(org),
			createdAt: 1,
			updatedAt: 1,
			...extra,
		}),
	);

const seedMessage = (t: T, org: Org) =>
	t.run(async (ctx) => {
		const messageId = await ctx.db.insert("messages", {
			from: seatOf(org),
			channel: seatOf(org),
			content: `${org} message`,
			tenantId: org,
			tenantOrgId: testClerkOrgId(org),
			createdAt: 1,
		});
		const receiptId = await ctx.db.insert("messageReceipts", {
			messageId,
			recipient: seatOf(org),
			tenantId: org,
			tenantOrgId: testClerkOrgId(org),
		});
		return { messageId, receiptId };
	});

const seedDiary = (t: T, org: Org) =>
	t.run((ctx) =>
		ctx.db.insert("diary", {
			date: "2026-01-01",
			orchestrator: seatOf(org),
			content: `${org} diary`,
			createdBy: "user:user-a",
			orgId: org,
			clerkOrgId: testClerkOrgId(org),
			createdAt: 1,
		}),
	);

const seedSchedule = (t: T, agents: Record<string, Id<"agents">>, org: Org) =>
	t.run((ctx) =>
		ctx.db.insert("recurringTasks", {
			title: `${org} schedule`,
			assignedTo: seatOf(org),
			assignedToId: agents[`${org}/${seatOf(org)}`],
			createdBy: "user:user-a",
			createdById: "user:user-a",
			priority: "medium",
			project: "p",
			cronExpression: "0 9 * * *",
			nextRunAt: 10,
			active: true,
			orgId: org,
			clerkOrgId: testClerkOrgId(org),
			createdAt: 1,
			updatedAt: 1,
		}),
	);

const BU = {
	name: "unit",
	description: "d",
	purpose: "p",
	status: "idea" as const,
	businessModel: "b",
	targetCustomers: "c",
	services: ["s"],
	pricing: "x",
	revenueProjections: { y1: 1, y2: 2, y3: 3 },
	coreTeam: { agents: [], skills: [], hooks: [], plugins: [] },
	coreProcesses: [],
	dependencies: [],
	kpis: [],
};

const seedUnit = (t: T, agents: Record<string, Id<"agents">>, org: Org) =>
	t.run((ctx) =>
		ctx.db.insert("businessUnits", {
			...BU,
			name: `${org} unit`,
			orchestratorId: seatOf(org),
			ownerId: agents[`${org}/${seatOf(org)}`],
			managementFee: 10,
			orgId: org,
			clerkOrgId: testClerkOrgId(org),
			createdAt: 1,
			updatedAt: 1,
		}),
	);

// ── memories ────────────────────────────────────────────────────────────────

const storeArgs = (namespace: string, extra: Record<string, unknown> = {}) => ({
	namespace,
	type: "project" as const,
	content: "new content",
	...extra,
});
const episodeArgs = (namespace: string) => ({
	namespace,
	context: "c",
	goal: "g",
	action: "a",
	outcome: "o",
	insight: "i",
	severity: "minor" as const,
});
const chunkArgs = async (t: T, ownerKey: string, orgId: string) => ({
	storageId: await t.run((ctx) =>
		storeClaimed(
			ctx as never,
			ownerKey,
			new Blob(["kb text"], { type: "text/plain" }),
		),
	),
	mimeType: "text/plain",
	filename: "f.txt",
	docId: "doc1",
	orgId,
	namespace: `team/${orgId}`,
});

/** Doors that create a memory row in `namespace`. */
const MEMORY_CREATORS: [
	string,
	(who: Caller, ns: string) => Promise<unknown>,
][] = [
	[
		"storeMemory",
		(who, ns) => who.mutation(api.memories.storeMemory, storeArgs(ns)),
	],
	[
		"storeMemoryScoped",
		(who, ns) =>
			who.mutation(api.memoriesScoped.storeMemoryScoped, storeArgs(ns)),
	],
	[
		"storeEpisode",
		(who, ns) => who.mutation(api.episodes.storeEpisode, episodeArgs(ns)),
	],
];

/** Doors that change an existing memory row. */
const MEMORY_ROW_DOORS: [
	string,
	(who: Caller, id: Id<"memories">) => Promise<unknown>,
][] = [
	[
		"softDeleteMemory",
		(who, id) => who.mutation(api.memories.softDeleteMemory, { memoryId: id }),
	],
	[
		"storeMemory updates relation",
		(who, id) =>
			who.mutation(
				api.memories.storeMemory,
				storeArgs(`team/${A}/notes`, {
					relations: [{ targetId: id, type: "updates" }],
				}),
			),
	],
	[
		"redactMemoryContent",
		(who, id) =>
			who.mutation(api.memories.redactMemoryContent, {
				memoryId: id,
				redactions: [{ find: "secret", replaceWith: "x" }],
			}),
	],
	[
		"eraseRow",
		(who, id) =>
			who.mutation(api.erase.eraseRow, { table: "memories", rowId: id }),
	],
];

describe("memories write scope", () => {
	test("memories W1 derives: the stored clerkOrgId and author come from the member's scope", async () => {
		for (const [name, create] of MEMORY_CREATORS) {
			const { t } = await world();
			await create(member(t), `team/${A}/notes`);
			const [row, ...rest] = await rows(t, "memories");
			expect(rest, name).toEqual([]);
			expect(row.clerkOrgId, name).toBe(A);
			expect(row.createdBy, name).toBe("user:user-a");
		}
		const { t } = await world();
		await member(t).action(
			api.kb.storeDocumentChunked,
			await chunkArgs(t, "org-a", "org-a"),
		);
		const chunks = await rows(t, "memories");
		expect(chunks.length).toBeGreaterThan(0);
		for (const chunk of chunks) expect(chunk.clerkOrgId).toBe(A);
	});

	test("memories W2 foreign: org-b's namespace, author and rows are refused and unchanged", async () => {
		for (const [, create] of MEMORY_CREATORS) {
			for (const ns of [`team/${B}/notes`, "team/org-b/notes"]) {
				const { t } = await world();
				await seedMemory(t, "org-b");
				await refused(
					t,
					() => create(member(t), ns),
					/RBAC_DENIED|AUTH_NAMESPACE_DENIED/,
				);
			}
			const { t } = await world();
			await refused(
				t,
				() =>
					member(t).mutation(
						api.memories.storeMemory,
						storeArgs(`team/${A}/notes`, { createdBy: "seat-b" }),
					),
				/author-not-caller/,
			);
		}
		for (const [, run] of MEMORY_ROW_DOORS) {
			const { t } = await world();
			const id = await seedMemory(t, "org-b");
			await refused(
				t,
				() => run(admin(t), id),
				/RBAC_DENIED|ERASE_|not-in-caller-org|FORBIDDEN/,
			);
			// Control: the same call on the caller's own row changes memories.
			const own = await seedMemory(t, "org-a");
			const before = await rows(t, "memories");
			await run(admin(t), own);
			expect(await rows(t, "memories")).not.toEqual(before);
		}
		const { t } = await world();
		const chunk = await chunkArgs(t, "org-b", "org-b");
		await refused(
			t,
			() => member(t).action(api.kb.storeDocumentChunked, chunk),
			/RBAC_DENIED|AUTH_/,
		);
		await seedMemory(t, "org-b", { namespace: "team/org-b/doc1" });
		await refused(
			t,
			() =>
				member(t).action(api.kb.softDeleteDocument, {
					docId: "doc1",
					orgId: "org-b",
					namespace: "team/org-b",
				}),
			/RBAC_DENIED|AUTH_/,
		);
		// Members are refused this door whatever the namespace (master only).
		await refused(
			t,
			() =>
				member(t).action(api.okfBundleNode.importOkfBundle, {
					targetNamespace: "team/org-b",
					mode: "merge",
					bundleUrl: "https://example.invalid/b.zip",
				}),
			/is a fleet-master measurement/,
		);
	});

	test("memories W3 refuse: a signed-in caller with no organisation and an anonymous caller write nothing", async () => {
		const { t } = await world();
		const id = await seedMemory(t, "org-a");
		await seedMemory(t, "org-a", { namespace: "team/org-a/doc1" });
		const chunk = await chunkArgs(t, "org-a", "org-a");
		for (const [who, reason] of noKeyCallers(t)) {
			for (const [, create] of MEMORY_CREATORS) {
				await refused(t, () => create(who, `team/${A}/notes`), reason);
			}
			for (const [, run] of MEMORY_ROW_DOORS) {
				await refused(t, () => run(who, id), reason);
			}
			await refused(
				t,
				() => who.action(api.kb.storeDocumentChunked, chunk),
				reason,
			);
			await refused(
				t,
				() =>
					who.action(api.kb.softDeleteDocument, {
						docId: "doc1",
						orgId: "org-a",
						namespace: "team/org-a",
					}),
				reason,
			);
			await refused(
				t,
				() =>
					who.action(api.okfBundleNode.importOkfBundle, {
						targetNamespace: "team/org-a",
						mode: "merge",
						bundleUrl: "https://example.invalid/b.zip",
					}),
				reason,
			);
		}
	});

	test("memories W4 master: the service account writes, stamped from the namespace it names", async () => {
		const ns = `team/${A}/notes`;
		type Claim = Partial<Awaited<ReturnType<typeof fleetActorClaim>>>;
		const storeScoped = (who: Caller, claim: Claim) =>
			who.mutation(
				api.memoriesScoped.storeMemoryScoped,
				storeArgs(ns, { createdBy: "sigma", ...claim }),
			);
		const asMaster: ((who: Caller, claim: Claim) => Promise<unknown>)[] = [
			(who) =>
				who.mutation(
					api.memories.storeMemory,
					storeArgs(ns, { createdBy: "sigma" }),
				),
			storeScoped,
			(who) =>
				who.mutation(api.episodes.storeEpisode, {
					...episodeArgs(ns),
					createdBy: "sigma",
				}),
		];
		for (const create of asMaster) {
			const { t } = await world();
			await create(master(t), await fleetActorClaim(t, "sigma"));
			const [row] = await rows(t, "memories");
			expect(row.clerkOrgId).toBe(A);
			expect(row.createdBy).toBe("sigma");
		}
		const { t } = await world();
		await refused(t, () => storeScoped(master(t), {}), CLAIMLESS);
		const id = await seedMemory(t, "org-a");
		await master(t).mutation(api.memories.softDeleteMemory, { memoryId: id });
		expect((await rows(t, "memories"))[0].isLatest).toBe(false);
	});
});

// ── messages and messageReceipts ────────────────────────────────────────────

const send = (who: Caller, extra: Record<string, unknown> = {}) =>
	who.mutation(api.messages.sendMessage, {
		channel: "seat-a",
		content: "hello",
		...extra,
	});

async function expectSentToOrgA(t: T, table: "messages" | "messageReceipts") {
	const written = await rows(t, table);
	expect(written.length).toBeGreaterThan(0);
	for (const row of written) {
		expect(row.tenantId).toBe("org-a");
		expect(row.tenantOrgId).toBe(A);
	}
}

const markRead = (who: Caller, receiptId: Id<"messageReceipts">) =>
	who.mutation(api.messages.markAsRead, { receiptIds: [receiptId] });
const remove = (who: Caller, messageId: Id<"messages">) =>
	who.mutation(api.messages.deleteMessage, { messageId });
const eraseMessage = (who: Caller, id: Id<"messages">) =>
	who.mutation(api.erase.eraseRow, { table: "messages", rowId: id });

// sendMessage writes both tables in one transaction: the two tables share the pole bodies.
async function sendStoresOwnTenant(table: "messages" | "messageReceipts") {
	const { t } = await world();
	await send(member(t));
	await expectSentToOrgA(t, table);

	// The second writer: the system notice tasks:complete sends a blocked waiter.
	const notice = await world();
	await seedBillableProjects(notice.t);
	const task = (extra: Record<string, unknown>) =>
		notice.t.run((ctx) =>
			insertTaskRow(ctx, {
				title: "t",
				assignedTo: "seat-a",
				createdBy: "seat-a",
				priority: "medium",
				project: "p",
				orgId: "org-a",
				clerkOrgId: A,
				createdAt: 1,
				updatedAt: 1,
				...extra,
			}),
		);
	const started = Date.now() - 3_600_000;
	const blocker = await task({
		status: "in_progress",
		startedAt: started,
		workSegments: [{ start: started }],
	});
	await task({ status: "blocked", blockedOnTaskId: blocker });
	await admin(notice.t).mutation(api.tasks.complete, {
		taskId: blocker,
		completionNote:
			"closed with proof: 12 tests green, commit 0f1bc0240d37e88678424f2d99241055f6d0cd56",
	});
	await expectSentToOrgA(notice.t, table);
}

async function foreignNeverWritten(table: "messages" | "messageReceipts") {
	const { t } = await world();
	await send(member(t), { tenantId: "org-b" });
	await expectSentToOrgA(t, table);
	await refused(
		t,
		() => send(member(t), { channel: "seat-b" }),
		/recipient-not-on-roster/,
	);
	await refused(
		t,
		() => send(member(t), { from: "seat-b" }),
		/sender-not-on-roster/,
	);
	const foreign = await seedMessage(t, "org-b");
	await refused(
		t,
		() => markRead(admin(t), foreign.receiptId),
		/may not mark receipt/,
	);
	await refused(
		t,
		() => remove(admin(t), foreign.messageId),
		/tenant boundary/,
	);
	await refused(
		t,
		() => eraseMessage(admin(t), foreign.messageId),
		/target-other-organisation/,
	);
}

async function noKeyWritesNothing() {
	const { t } = await world();
	const own = await seedMessage(t, "org-a");
	for (const [who, reason] of noKeyCallers(t)) {
		// An anonymous bare send is turned away by the human-actor check.
		await refused(
			t,
			() => send(who),
			reason === ANON ? /callerOrchestrator is required/ : reason,
		);
		await refused(t, () => markRead(who, own.receiptId), reason);
		await refused(t, () => remove(who, own.messageId), reason);
		await refused(t, () => eraseMessage(who, own.messageId), reason);
		// Naming the row's own seat supplies no organisation.
		const named = { callerOrchestrator: "seat-a" };
		await refused(t, () => send(who, { from: "seat-a" }), reason);
		await refused(
			t,
			() =>
				who.mutation(api.messages.markAsRead, {
					receiptIds: [own.receiptId],
					...named,
				}),
			reason,
		);
		await refused(
			t,
			() =>
				who.mutation(api.messages.deleteMessage, {
					messageId: own.messageId,
					...named,
				}),
			reason,
		);
	}
}

async function masterSends(table: "messages" | "messageReceipts") {
	const { t } = await world();
	await send(master(t), { from: "sigma", tenantId: "org-a" });
	await expectSentToOrgA(t, table);
}

describe("messages write scope", () => {
	test("messages W1 derives: a member's send stores its own tenant slug and Clerk org ID", () =>
		sendStoresOwnTenant("messages"));
	test("messages W2 foreign: an org-b tenant, seat or row is never written by org-a", () =>
		foreignNeverWritten("messages"));
	test("messages W3 refuse: a signed-in caller with no organisation and an anonymous caller write nothing", () =>
		noKeyWritesNothing());
	test("messages W4 master: the service account sends a fleet message to a named tenant", () =>
		masterSends("messages"));
});

describe("messageReceipts write scope", () => {
	test("messageReceipts W1 derives: a member's send stores its own tenant slug and Clerk org ID", () =>
		sendStoresOwnTenant("messageReceipts"));
	test("messageReceipts W2 foreign: an org-b tenant, seat or row is never written by org-a", () =>
		foreignNeverWritten("messageReceipts"));
	test("messageReceipts W3 refuse: a signed-in caller with no organisation and an anonymous caller write nothing", () =>
		noKeyWritesNothing());
	test("messageReceipts W4 master: the service account sends a fleet message to a named tenant", () =>
		masterSends("messageReceipts"));
});

// ── diary ───────────────────────────────────────────────────────────────────

const writeDiary = (who: Caller, extra: Record<string, unknown> = {}) =>
	who.mutation(api.diary.write, {
		date: "2026-01-01",
		orchestrator: "seat-a",
		content: "new entry",
		...extra,
	});
const deleteDiary = (who: Caller, diaryId: Id<"diary">) =>
	who.mutation(api.diary.deleteDiary, { diaryId });
const eraseDiary = (who: Caller, id: Id<"diary">) =>
	who.mutation(api.erase.eraseRow, { table: "diary", rowId: id });

describe("diary write scope", () => {
	test("diary W1 derives: the stored orgId and clerkOrgId come from the member's scope", async () => {
		const { t } = await world();
		await writeDiary(member(t));
		const [row] = await rows(t, "diary");
		expect(row.orgId).toBe("org-a");
		expect(row.clerkOrgId).toBe(A);
		expect(row.createdBy).toBe("user:user-a");
	});

	test("diary W2 foreign: org-b's seat, entry and org claim are refused and unchanged", async () => {
		const { t } = await world();
		const foreign = await seedDiary(t, "org-b");
		await refused(
			t,
			() => writeDiary(member(t), { orchestrator: "seat-b" }),
			/RBAC_DENIED.*orchestrator-not-listed/,
		);
		await refused(
			t,
			() =>
				writeDiary(member(t), { verifiedOrg: { orgSlug: "org-b", orgId: B } }),
			/verified-org-not-trusted/,
		);
		await refused(
			t,
			() => deleteDiary(admin(t), foreign),
			/RBAC_DENIED.*row-not-in-caller-org/,
		);
		await refused(
			t,
			() => eraseDiary(admin(t), foreign),
			/target-other-organisation/,
		);
		// Same seat name and date stored by org-b: org-a's write gets its own row.
		await t.run((ctx) => ctx.db.patch(foreign, { orchestrator: "seat-a" }));
		const before = await t.run((ctx) => ctx.db.get(foreign));
		await writeDiary(member(t));
		expect(await t.run((ctx) => ctx.db.get(foreign))).toEqual(before);
		const all = await rows(t, "diary");
		expect(all.map((r) => r.orgId).sort()).toEqual(["org-a", "org-b"]);
	});

	test("diary W3 refuse: a signed-in caller with no organisation and an anonymous caller write nothing", async () => {
		const { t } = await world();
		const own = await seedDiary(t, "org-a");
		for (const [who, reason] of noKeyCallers(t)) {
			await refused(t, () => writeDiary(who), reason);
			await refused(t, () => deleteDiary(who, own), reason);
			await refused(
				t,
				() =>
					who.mutation(api.diary.deleteDiary, {
						diaryId: own,
						callerOrchestrator: "seat-a",
					}),
				reason,
			);
			await refused(t, () => eraseDiary(who, own), reason);
		}
	});

	test("diary W4 master: the service account writes a fleet entry and deletes it", async () => {
		const { t } = await world();
		const claim = await fleetActorClaim(t, "sigma");
		const id = await writeDiary(master(t), {
			orchestrator: "sigma",
			createdBy: "sigma",
			...claim,
		});
		const [row] = await rows(t, "diary");
		expect(row.orgId).toBeUndefined();
		expect(row.clerkOrgId).toBe(testClerkOrgId("operator-fixture-org"));
		expect(row.createdBy).toBe("sigma");
		expect(row.createdById).toBe(claim.verifiedActor.agentId);
		const erase = { diaryId: id as Id<"diary">, callerOrchestrator: "sigma" };
		await refused(
			t,
			() => master(t).mutation(api.diary.deleteDiary, erase),
			CLAIMLESS,
		);
		await master(t).mutation(api.diary.deleteDiary, {
			...erase,
			...claim,
		});
		expect(await rows(t, "diary")).toEqual([]);
	});
});

// ── recurringTasks ──────────────────────────────────────────────────────────

const createSchedule = (who: Caller, extra: Record<string, unknown> = {}) =>
	who.mutation(api.recurringTasks.create, {
		title: "r",
		assignedTo: "seat-a",
		priority: "medium",
		project: "p",
		cronExpression: "0 9 * * *",
		...extra,
	});

const SCHEDULE_DOORS: [
	string,
	(who: Caller, id: Id<"recurringTasks">) => Promise<unknown>,
][] = [
	[
		"update",
		(who, id) =>
			who.mutation(api.recurringTasks.update, {
				recurringTaskId: id,
				title: "changed",
			}),
	],
	[
		"pause",
		(who, id) => who.mutation(api.recurringTasks.pause, { taskId: id }),
	],
	[
		"resume",
		(who, id) => who.mutation(api.recurringTasks.resume, { taskId: id }),
	],
	[
		"remove",
		(who, id) => who.mutation(api.recurringTasks.remove, { taskId: id }),
	],
	[
		"eraseRow",
		(who, id) =>
			who.mutation(api.erase.eraseRow, { table: "recurringTasks", rowId: id }),
	],
];

describe("recurringTasks write scope", () => {
	test("recurringTasks W1 derives: the stored orgId and clerkOrgId come from the member's scope", async () => {
		const { t } = await world();
		await createSchedule(member(t));
		const [row] = await rows(t, "recurringTasks");
		expect(row.orgId).toBe("org-a");
		expect(row.clerkOrgId).toBe(A);
		expect(row.createdBy).toBe("user:user-a");
	});

	test("recurringTasks W2 foreign: org-b's seat and schedules are refused and unchanged", async () => {
		const { t, agents } = await world();
		const foreign = await seedSchedule(t, agents, "org-b");
		await refused(
			t,
			() => createSchedule(member(t), { assignedTo: "seat-b" }),
			/assignee-not-on-roster/,
		);
		await refused(
			t,
			() => createSchedule(member(t), { createdBy: "seat-b" }),
			/CALLER_IDENTITY_MISMATCH/,
		);
		for (const [, run] of SCHEDULE_DOORS) {
			await refused(
				t,
				() => run(admin(t), foreign),
				/does not belong to the caller's organisation|tenant boundary|target-other-organisation/,
			);
			const own = await seedSchedule(t, agents, "org-a");
			await t.run((ctx) => ctx.db.patch(own, { active: false }));
			const before = await rows(t, "recurringTasks");
			const got = await outcome(() => run(admin(t), own));
			expect(got).toBe("SUCCESS");
			expect(await rows(t, "recurringTasks")).not.toEqual(before);
		}
	});

	test("recurringTasks W3 refuse: a signed-in caller with no organisation and an anonymous caller write nothing", async () => {
		const { t, agents } = await world();
		const own = await seedSchedule(t, agents, "org-a");
		for (const [who, reason] of noKeyCallers(t)) {
			await refused(t, () => createSchedule(who), reason);
			await refused(
				t,
				() => createSchedule(who, { createdBy: "seat-a" }),
				reason,
			);
			for (const [, run] of SCHEDULE_DOORS) {
				await refused(t, () => run(who, own), reason);
			}
		}
	});

	test("recurringTasks W4 master: the service account creates a fleet schedule and pauses it", async () => {
		const { t } = await world();
		const id = await createSchedule(master(t), {
			assignedTo: "sigma",
			createdBy: "sigma",
		});
		await master(t).mutation(api.recurringTasks.pause, {
			taskId: id as string,
		});
		const [row] = await rows(t, "recurringTasks");
		expect(row.orgId).toBeUndefined();
		expect(row.clerkOrgId).toBe(testClerkOrgId("operator-fixture-org"));
		expect(row.active).toBe(false);
	});
});

// ── businessUnits ───────────────────────────────────────────────────────────

const createUnit = (who: Caller, extra: Record<string, unknown> = {}) =>
	who.mutation(api.businessUnits.create, {
		...BU,
		orchestratorId: "seat-a",
		...extra,
	});

const UNIT_DOORS: [
	string,
	(who: Caller, id: Id<"businessUnits">) => Promise<unknown>,
][] = [
	[
		"update",
		(who, id) =>
			who.mutation(api.businessUnits.update, { buId: id, name: "changed" }),
	],
	["remove", (who, id) => who.mutation(api.businessUnits.remove, { buId: id })],
	[
		"eraseRow",
		(who, id) =>
			who.mutation(api.erase.eraseRow, { table: "businessUnits", rowId: id }),
	],
];

describe("businessUnits write scope", () => {
	test("businessUnits W1 derives: the stored orgId and clerkOrgId come from the member's scope", async () => {
		const { t } = await world();
		await createUnit(member(t));
		const [row] = await rows(t, "businessUnits");
		expect(row.orgId).toBe("org-a");
		expect(row.clerkOrgId).toBe(A);
	});

	test("businessUnits W2 foreign: org-b's owner, claim and units are refused and unchanged", async () => {
		const { t, agents } = await world();
		const foreign = await seedUnit(t, agents, "org-b");
		await refused(
			t,
			() => createUnit(member(t), { orchestratorId: "seat-b" }),
			/owner-not-on-roster/,
		);
		await refused(
			t,
			() =>
				createUnit(member(t), { verifiedOrg: { orgSlug: "org-b", orgId: B } }),
			/verified-org-not-trusted/,
		);
		for (const [, run] of UNIT_DOORS) {
			await refused(
				t,
				() => run(admin(t), foreign),
				/row-not-in-caller-org|target-other-organisation/,
			);
			const own = await seedUnit(t, agents, "org-a");
			const before = await rows(t, "businessUnits");
			const got = await outcome(() => run(admin(t), own));
			expect(got).toBe("SUCCESS");
			expect(await rows(t, "businessUnits")).not.toEqual(before);
		}
	});

	test("businessUnits W3 refuse: a signed-in caller with no organisation and an anonymous caller write nothing", async () => {
		const { t, agents } = await world();
		const own = await seedUnit(t, agents, "org-a");
		for (const [who, reason] of noKeyCallers(t)) {
			await refused(t, () => createUnit(who), reason);
			for (const [, run] of UNIT_DOORS) {
				await refused(t, () => run(who, own), reason);
			}
		}
	});

	test("businessUnits W4 master: the service account creates a fleet unit and removes it", async () => {
		const { t } = await world();
		const id = await createUnit(master(t), { orchestratorId: "sigma" });
		const [row] = await rows(t, "businessUnits");
		expect(row.orgId).toBeUndefined();
		expect(row.clerkOrgId).toBe(testClerkOrgId("operator-fixture-org"));
		await master(t).mutation(api.businessUnits.remove, {
			buId: id as Id<"businessUnits">,
		});
		expect(await rows(t, "businessUnits")).toEqual([]);
	});
});
