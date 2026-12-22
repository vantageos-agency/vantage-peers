/// <reference types="vite/client" />
//
// Task k172nktkz9mfexgjs6h1xqp4yx8mkksp - mail is filed under the stored
// (normalised) profile id, so the name readers of the inbox must find both the
// typed and the normalised spelling. A station named "Nadia" receives its mail,
// and nobody receives mail that is not theirs.

import { beforeAll, describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([p]) => !p.includes("ragSync") && !p.includes("backfill"),
	),
);
const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;

// The modules this file calls are loaded lazily by convex-test: loaded here, so
// the first test does not pay for it inside its own time limit.
beforeAll(async () => {
	await Promise.all(
		[
			"../messages.ts",
			"../profiles.ts",
			"../migrations/profileIdNormalisation.ts",
		].map((file) => modules[file]()),
	);
}, 60_000);

const asMaster = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" });
const asMember = (t: T, org: string) =>
	t.withIdentity({
		subject: `user_${org}`,
		organizationSlug: org,
		org_id: testClerkOrgId(org),
		org_role: "org:editor",
	} as Parameters<T["withIdentity"]>[0]);

const MIGRATION = () => internal.migrations.profileIdNormalisation;
const STATES = ["before backfill", "backfilled, unmarked", "marked"] as const;

async function backfill(t: T) {
	let cursor: string | null = null;
	for (;;) {
		const page: { isDone: boolean; continueCursor: string } = await t.mutation(
			MIGRATION().backfill,
			{ cursor, dryRun: false },
		);
		if (page.isDone) return;
		cursor = page.continueCursor;
	}
}

async function reach(t: T, state: (typeof STATES)[number]) {
	if (state === "before backfill") return;
	await backfill(t);
	if (state === "marked") await t.mutation(MIGRATION().markComplete, {});
}

async function seedProfile(t: T, orchestratorId: string, instanceId?: string) {
	return await t.run((ctx) =>
		ctx.db.insert("profiles", {
			orchestratorId,
			...(instanceId !== undefined ? { instanceId } : {}),
			name: instanceId ?? orchestratorId,
			static: { role: orchestratorId, workspace: "test", capabilities: [] },
			dynamic: { lastSeen: 1, sessionCount: 1 },
		}),
	);
}

async function seedOrg(t: T, slug: string, allowedOrchestrators: string[]) {
	await t.run((ctx) =>
		ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: slug,
			clerkOrgId: testClerkOrgId(slug),
			allowedOrchestrators,
			scopes: ["view-own-tasks"],
			displayName: slug,
			isActive: true,
			createdAt: 1,
		}),
	);
}

/** A message and its receipt as a writer stores them, spelling untouched. */
async function seedReceipt(
	t: T,
	content: string,
	recipient: string,
	extra: {
		recipientInstanceId?: string;
		recipientId?: string;
		tenantId?: string;
	} = {},
): Promise<Id<"messageReceipts">> {
	return await t.run(async (ctx) => {
		const { tenantId, ...receipt } = extra;
		const stamp =
			tenantId === undefined
				? {}
				: { tenantId, tenantOrgId: testClerkOrgId(tenantId) };
		const messageId = await ctx.db.insert("messages", {
			from: "pi",
			channel: recipient,
			content,
			createdAt: 1,
			...stamp,
		});
		return await ctx.db.insert("messageReceipts", {
			messageId,
			recipient,
			...receipt,
			...stamp,
		});
	});
}

const send = (t: T, channel: string, content: string, from = "pi") =>
	asMaster(t).mutation(api.messages.sendMessage, { from, channel, content });

type Reader = { recipient: string; recipientInstanceId?: string };
const nadia: Reader = { recipient: "Nadia", recipientInstanceId: "Nadia-vps" };
const lower: Reader = { recipient: "nadia", recipientInstanceId: "nadia-vps" };

async function bothDoors(t: T, reader: Reader) {
	const bare = await asMaster(t).query(api.messages.checkNewMessages, reader);
	const envelope = await asMaster(t).query(
		api.messages.checkNewMessagesEnvelope,
		reader,
	);
	expect(envelope.messages.map((m) => m.receiptId)).toEqual(
		bare.map((m) => m.receiptId),
	);
	return bare;
}

async function readThenAck(t: T, reader: Reader, contents: string[]) {
	const rows = await bothDoors(t, reader);
	expect(rows.map((m) => m.content)).toEqual(contents);
	expect(
		await asMaster(t).mutation(api.messages.markAsRead, {
			receiptIds: rows.map((m) => m.receiptId),
			callerOrchestrator: reader.recipient,
		}),
	).toBe(contents.length);
	expect(await bothDoors(t, reader)).toEqual([]);
}

const ROWS = [
	{ label: "set_summary creates, mail to the role", channel: "role", via: "summary" },
	{ label: "set_summary creates, mail to the instance", channel: "instance", via: "summary" },
	{ label: "set_summary creates, broadcast", channel: "broadcast", via: "summary" },
	{ label: "update_profile on an existing row, mail to the instance", channel: "instance", via: "update" },
] as const;

describe("a station reads the mail filed for its name", () => {
	for (const reader of [nadia, lower]) {
		for (const row of ROWS) {
			test(`${reader.recipient}: ${row.label}`, async () => {
				const t = createT();
				const id = reader.recipient;
				const instanceId = reader.recipientInstanceId as string;
				if (row.via === "summary") {
					await asMaster(t).mutation(api.profiles.updateDynamic, {
						orchestratorId: id,
						instanceId,
					});
				} else {
					await seedProfile(t, "nadia");
					await asMaster(t).mutation(api.profiles.upsertProfile, {
						orchestratorId: id,
						instanceId,
					});
				}
				const channel = { role: id, instance: instanceId, broadcast: "broadcast" }[
					row.channel
				];
				await send(t, channel, "hello");
				await readThenAck(t, reader, ["hello"]);
			});
		}
	}

	for (const state of STATES) {
		test(`mail stored under the typed spelling before the change, and mail sent now, ${state}`, async () => {
			const t = createT();
			await seedProfile(t, "Nadia", "Nadia-vps");
			await seedReceipt(t, "old role", "Nadia");
			await seedReceipt(t, "old instance", "Nadia", {
				recipientInstanceId: "Nadia-vps",
			});
			await reach(t, state);
			await send(t, "Nadia", "new role");
			await send(t, "Nadia-vps", "new instance");
			expect(
				await asMaster(t).query(api.messages.getUnreadCount, {
					orchestratorId: "Nadia",
				}),
			).toBe(4);
			await readThenAck(t, nadia, [
				"old role",
				"old instance",
				"new role",
				"new instance",
			]);
		});
	}

	test("oldest first, `limit` and `since` hold across two spellings", async () => {
		const t = createT();
		for (const [i, name] of ["Nadia", "nadia", "Nadia", "nadia", "Nadia"].entries()) {
			await seedReceipt(t, `m${i}`, name);
		}
		const first = await asMaster(t).query(
			api.messages.checkNewMessagesEnvelope,
			{ recipient: "Nadia", limit: 3 },
		);
		expect(first.messages.map((m) => m.content)).toEqual(["m0", "m1", "m2"]);
		expect(first.truncated).toBe(true);
		const rest = await asMaster(t).query(
			api.messages.checkNewMessagesEnvelope,
			{ recipient: "Nadia", limit: 3, since: first.nextSince as number },
		);
		expect(rest.messages.map((m) => m.content)).toEqual(["m3", "m4"]);
		expect(rest.truncated).toBe(false);
	});

	test("a verified agent reads its instance mail whatever the casing, not another instance's", async () => {
		const t = createT();
		await seedOrg(t, "acme", ["nadia"]);
		const agentId = await t.run((ctx) =>
			ctx.db.insert("agents", {
				orgSlug: "acme",
				clerkOrgId: testClerkOrgId("acme"),
				name: "nadia",
				normalizedName: "nadia",
				isActive: true,
				createdAt: 1,
			}),
		);
		const own = { recipientId: agentId, tenantId: "acme" };
		await seedReceipt(t, "stored lower", "nadia", {
			...own,
			recipientInstanceId: "nadia-vps",
		});
		await seedReceipt(t, "stored typed", "nadia", {
			...own,
			recipientInstanceId: "Nadia-VPS",
		});
		await seedReceipt(t, "other instance", "nadia", {
			...own,
			recipientInstanceId: "nadia-two",
		});
		const rows = await asMaster(t).query(api.messages.checkNewMessages, {
			recipientInstanceId: "Nadia-VPS",
			verifiedActor: { agentId, orgSlug: "acme" },
		});
		expect(rows.map((m) => m.content)).toEqual(["stored lower", "stored typed"]);
	});

	test("a member acknowledges its own roster's receipt under either spelling", async () => {
		const t = createT();
		await seedOrg(t, "acme", ["Nadia"]);
		const receiptId = await seedReceipt(t, "c", "nadia", { tenantId: "acme" });
		const rows = await asMember(t, "acme").query(api.messages.checkNewMessages, {
			recipient: "Nadia",
		});
		expect(rows.map((m) => m.receiptId)).toEqual([receiptId]);
		expect(
			await asMember(t, "acme").mutation(api.messages.markAsRead, {
				receiptIds: [receiptId],
				callerOrchestrator: "Nadia",
			}),
		).toBe(1);
	});
});

describe("nobody gains mail that is not theirs", () => {
	test("another name, a name split inside, another instance read nothing", async () => {
		const t = createT();
		const receiptId = await seedReceipt(t, "c", "nadia");
		await seedReceipt(t, "i", "nadia", { recipientInstanceId: "nadia-vps" });
		for (const recipient of ["Nadi", "Na dia", "Nadia2", "Nadia-vps"]) {
			expect(await bothDoors(t, { recipient }), recipient).toEqual([]);
			await expect(
				asMaster(t).mutation(api.messages.markAsRead, {
					receiptIds: [receiptId],
					callerOrchestrator: recipient,
				}),
				recipient,
			).rejects.toThrow(/RBAC_DENIED/);
		}
		const other = await bothDoors(t, {
			recipient: "Nadia",
			recipientInstanceId: "Nadia-two",
		});
		expect(other.map((m) => m.content)).toEqual(["c"]);
	});

	test("another tenant's nadia stays unreadable to a member and to the fleet", async () => {
		const t = createT();
		await seedOrg(t, "org-a", ["nadia"]);
		await seedOrg(t, "org-b", ["nadia"]);
		await seedReceipt(t, "a", "nadia", { tenantId: "org-a" });
		const b = await seedReceipt(t, "b", "nadia", { tenantId: "org-b" });
		const rows = await asMember(t, "org-a").query(api.messages.checkNewMessages, {
			recipient: "Nadia",
		});
		expect(rows.map((m) => m.content)).toEqual(["a"]);
		await expect(
			asMember(t, "org-a").mutation(api.messages.markAsRead, {
				receiptIds: [b],
				callerOrchestrator: "Nadia",
			}),
		).rejects.toThrow(/RBAC_DENIED/);
		expect(await bothDoors(t, { recipient: "Nadia" })).toEqual([]);
		await expect(
			asMaster(t).mutation(api.messages.markAsRead, {
				receiptIds: [b],
				callerOrchestrator: "Nadia",
			}),
		).rejects.toThrow(/RBAC_DENIED/);
	});

	test("a person's subject is never folded: it is case-sensitive", async () => {
		const t = createT();
		// Unstamped, so the fleet reader is inside the receipt's tenant and only the
		// name comparison stands between the caller and the mail.
		const receiptId = await seedReceipt(t, "private", "user:user_abc");
		for (const recipient of ["USER:user_abc", "user:user_ABC", " user:user_abc"]) {
			expect(await bothDoors(t, { recipient }), recipient).toEqual([]);
			await expect(
				asMaster(t).mutation(api.messages.markAsRead, {
					receiptIds: [receiptId],
					callerOrchestrator: recipient,
				}),
				recipient,
			).rejects.toThrow(/RBAC_DENIED/);
		}
	});
});

describe("one inbox, one receipt", () => {
	const recipients = async (t: T) =>
		(await t.run((ctx) => ctx.db.query("messageReceipts").collect())).map(
			(r) => r.recipient,
		);

	test("a channel naming one inbox twice", async () => {
		const t = createT();
		await seedProfile(t, "nadia");
		await send(t, "nadia,Nadia", "c");
		expect(await recipients(t)).toEqual(["nadia"]);
	});

	test("two legacy rows that differ by case: the normalised spelling is kept", async () => {
		for (const channel of ["Nadia,nadia", "broadcast"]) {
			const t = createT();
			await seedProfile(t, "Nadia");
			await seedProfile(t, "nadia");
			await send(t, channel, "c");
			expect(await recipients(t), channel).toEqual(["nadia"]);
		}
	});
});
