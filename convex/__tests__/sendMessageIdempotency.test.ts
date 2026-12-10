/// <reference types="vite/client" />
//
// Task k17a2t0tn9msbegtzkhct4fv7s8e1aqc — messages:sendMessage idempotency key.
//
// A dead keep-alive socket cannot tell "request never sent" from "request
// executed", so the MCP may replay a send only if the replay is harmless. The
// key makes it harmless: the same (sender, key) in the same organisation is ONE
// message and ONE receipt set, however many times the call arrives.
//
// Every pole COUNTS rows by query; comparing returned ids alone would pass a
// backend that inserted twice and returned the first id.

import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { describe, expect, test } from "vitest";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api } from "../_generated/api";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;

const KEY_A = "idem-key-aaaaaaaaaaaa-0001";
const KEY_B = "idem-key-bbbbbbbbbbbb-0002";

async function seedProfile(t: T, orchestratorId: string) {
	await t.run(async (ctx) => {
		await ctx.db.insert("profiles", {
			orchestratorId,
			name: orchestratorId,
			static: { role: orchestratorId, workspace: "test", capabilities: [] },
			dynamic: { lastSeen: Date.now(), sessionCount: 1 },
		});
	});
}

async function seedOrg(t: T, slug: string, allowed: string[]) {
	await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: slug,
			clerkOrgId: testClerkOrgId(slug),
			allowedOrchestrators: allowed,
			scopes: ["view-own-tasks", "view-own-missions"],
			displayName: slug,
			isActive: true,
			createdAt: Date.now(),
		});
	});
}

function identityFor(t: T, subject: string, org: string) {
	return t.withIdentity({
		subject,
		organizationId: org,
		org_id: testClerkOrgId(org),
	} as Parameters<typeof t.withIdentity>[0]);
}

async function rowsWith(t: T, content: string) {
	const messages = await t.run((ctx) => ctx.db.query("messages").collect());
	const mine = messages.filter((m) => m.content === content);
	const receipts = await t.run((ctx) =>
		ctx.db.query("messageReceipts").collect(),
	);
	const ids = new Set(mine.map((m) => m._id));
	return {
		messages: mine,
		receipts: receipts.filter((r) => ids.has(r.messageId)),
	};
}

async function setup() {
	const t = createT();
	await seedOrg(t, "acme", ["victor", "noe"]);
	await seedProfile(t, "victor");
	await seedProfile(t, "noe");
	const caller = identityFor(t, "user-acme-1", "acme");
	// Setup landed: a keyless send writes exactly one row and one receipt.
	await caller.mutation(api.messages.sendMessage, {
		from: "victor",
		channel: "noe",
		content: "setup-probe",
		tenantId: "acme",
	});
	const probe = await rowsWith(t, "setup-probe");
	expect(probe.messages).toHaveLength(1);
	expect(probe.receipts).toHaveLength(1);
	return { t, caller };
}

const send = (
	caller: Awaited<ReturnType<typeof setup>>["caller"],
	content: string,
	extra: { from?: string; channel?: string; idempotencyKey?: string } = {},
) =>
	caller.mutation(api.messages.sendMessage, {
		from: extra.from ?? "victor",
		channel: extra.channel ?? "noe",
		content,
		tenantId: "acme",
		...(extra.idempotencyKey !== undefined
			? { idempotencyKey: extra.idempotencyKey }
			: {}),
	});

describe("sendMessage idempotency key", () => {
	test("same key twice -> ONE messages row, ONE receipt set, same id", async () => {
		const { t, caller } = await setup();
		const first = await send(caller, "once", { idempotencyKey: KEY_A });
		const second = await send(caller, "once", { idempotencyKey: KEY_A });
		expect(second).toBe(first);
		const rows = await rowsWith(t, "once");
		expect(rows.messages).toHaveLength(1);
		expect(rows.receipts).toHaveLength(1);
	});

	test("two different keys -> two rows", async () => {
		const { t, caller } = await setup();
		const a = await send(caller, "twice", { idempotencyKey: KEY_A });
		const b = await send(caller, "twice", { idempotencyKey: KEY_B });
		expect(b).not.toBe(a);
		const rows = await rowsWith(t, "twice");
		expect(rows.messages).toHaveLength(2);
		expect(rows.receipts).toHaveLength(2);
	});

	test("no key, sent twice -> two rows (legacy unchanged)", async () => {
		const { t, caller } = await setup();
		await send(caller, "legacy");
		await send(caller, "legacy");
		const rows = await rowsWith(t, "legacy");
		expect(rows.messages).toHaveLength(2);
		expect(rows.receipts).toHaveLength(2);
	});

	test("same key by a DIFFERENT sender -> two rows (the key is per sender)", async () => {
		const { t, caller } = await setup();
		await send(caller, "per-sender", { idempotencyKey: KEY_A });
		await send(caller, "per-sender", {
			from: "noe",
			channel: "victor",
			idempotencyKey: KEY_A,
		});
		const rows = await rowsWith(t, "per-sender");
		expect(rows.messages).toHaveLength(2);
		expect(rows.messages.map((m) => m.from).sort()).toEqual(["noe", "victor"]);
	});

	test("same sender label and key in ANOTHER organisation never matches", async () => {
		const { t, caller } = await setup();
		await seedOrg(t, "globex", ["victor", "noe"]);
		const other = identityFor(t, "user-globex-1", "globex");
		await send(caller, "cross-org", { idempotencyKey: KEY_A });
		await other.mutation(api.messages.sendMessage, {
			from: "victor",
			channel: "noe",
			content: "cross-org",
			tenantId: "globex",
			idempotencyKey: KEY_A,
		});
		const rows = await rowsWith(t, "cross-org");
		expect(rows.messages).toHaveLength(2);
		expect(new Set(rows.messages.map((m) => m.tenantId))).toEqual(
			new Set(["acme", "globex"]),
		);
	});

	test("a malformed key is refused and writes nothing", async () => {
		const { t, caller } = await setup();
		for (const bad of ["short", "x".repeat(129), "has space in it 123456", "bad/char/1234567890"]) {
			await expect(
				send(caller, "bad-key", { idempotencyKey: bad }),
			).rejects.toThrow();
		}
		const rows = await rowsWith(t, "bad-key");
		expect(rows.messages).toHaveLength(0);
	});
});
