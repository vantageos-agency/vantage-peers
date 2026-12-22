/// <reference types="vite/client" />
//
// Task k172nktkz9mfexgjs6h1xqp4yx8mkksp - profiles.orchestratorId / instanceId
// are stored normalised so the seat-sender check of `sendMessage` can read
// `profiles` by index. Who is refused must not change, in any of the three states
// of the rollout: before the backfill, after it before the marker, and after the
// marker.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

const SEAT_ORG = "seat-org";
const asMaster = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" });

async function seedProfile(
	t: T,
	orchestratorId: string,
	instanceId?: string,
	agentId?: Id<"agents">,
): Promise<Id<"profiles">> {
	return await t.run((ctx) =>
		ctx.db.insert("profiles", {
			orchestratorId,
			...(instanceId !== undefined ? { instanceId } : {}),
			...(agentId !== undefined ? { agentId } : {}),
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

/** The seat org, a foreign org with mixed-case roster names, and legacy rows. */
async function seedWorld(t: T) {
	await seedOrg(t, SEAT_ORG, ["neo", "hal", "bot"]);
	// The one recipient of every seat send below.
	await seedProfile(t, "bot");
	// Values read from prod client_org_mapping (2026-12-22).
	await seedOrg(t, "other-org", ["Ada", "Bram", "SP", "ChatGPT"]);
	const ids = {
		// Trimmed prod profile rows (jh7dfpv09cw8..., jh7743kqx2tx..., jh7da6h36ytj...).
		uranie: await seedProfile(t, "uranie", "uranie-vps"),
		minos: await seedProfile(t, "minos", "minos"),
		minosVps: await seedProfile(t, "minos", "minos-vps"),
		// Fixtures: rows written before this change, stored un-normalised.
		nadia: await seedProfile(t, "Nadia", "Nadia-VPS"),
		zed: await seedProfile(t, "  ZED  "),
		box: await seedProfile(t, "carrier", "Relay-Box"),
	};
	return ids;
}

const sendAsSeat = (t: T, from: string) =>
	asMaster(t).mutation(api.messages.sendMessage, {
		from,
		channel: "bot",
		content: "x",
		seatOrgSlug: SEAT_ORG,
	});

const FOREIGN = [
	"uranie",
	"uranie-vps",
	"uranie-vps-1",
	"ada",
	"ADA",
	"bram",
	"sp",
	"chatgpt",
	"minos-vps",
	"nadia",
	"NADIA",
	"nadia-vps",
	"Nadia-VPS-2",
	"nadia-1",
	"zed",
	"relay-box",
	"RELAY-BOX-7",
];
const ADMITTED = ["neo", "hal", "NEO", "neo-vps", "cgt-alsachimie", "nad", "uran"];

async function expectSeatVerdicts(t: T) {
	for (const from of FOREIGN) {
		await expect(sendAsSeat(t, from), from).rejects.toThrow(
			/seat-sender-foreign-identity/,
		);
	}
	for (const from of ADMITTED) {
		await expect(sendAsSeat(t, from), from).resolves.toBeDefined();
	}
}

const MIGRATION = () => internal.migrations.profileIdNormalisation;

async function runBackfill(t: T, numItems = 2, dryRun = false) {
	let cursor: string | null = null;
	let pages = 0;
	let written = 0;
	let toWrite = 0;
	let examined = 0;
	for (;;) {
		const page: {
			isDone: boolean;
			continueCursor: string;
			written: number;
			toWrite: number;
			examined: number;
		} = await t.mutation(MIGRATION().backfill, { cursor, numItems, dryRun });
		pages++;
		written += page.written;
		toWrite += page.toWrite;
		examined += page.examined;
		if (page.isDone) break;
		cursor = page.continueCursor;
	}
	return { pages, written, toWrite, examined };
}

const snapshot = async (t: T) =>
	(await t.run((ctx) => ctx.db.query("profiles").collect())).map((p) => ({
		_id: p._id,
		orchestratorId: p.orchestratorId,
		instanceId: p.instanceId,
		name: p.name,
		role: p.static.role,
	}));

const STATES = ["before backfill", "backfilled, unmarked", "marked"] as const;
async function reach(t: T, state: (typeof STATES)[number]) {
	if (state === "before backfill") return;
	await runBackfill(t);
	if (state === "marked") await t.mutation(MIGRATION().markComplete, {});
}

describe("seat sender check: today's verdicts", () => {
	test("foreign by orchestratorId, instanceId, hyphen prefix, mixed case; own roster and unowned labels admitted", async () => {
		const t = createT();
		await seedWorld(t);
		await expectSeatVerdicts(t);
	});
});

describe("seat sender check: same verdicts in every rollout state", () => {
	for (const state of STATES) {
		test(state, async () => {
			const t = createT();
			await seedWorld(t);
			await reach(t, state);
			await expectSeatVerdicts(t);
		});
	}
});

describe("profiles writes are stored normalised", () => {
	test("upsertProfile and updateDynamic normalise both id columns and no display field", async () => {
		const t = createT();
		await asMaster(t).mutation(api.profiles.upsertProfile, {
			orchestratorId: " Kira ",
			instanceId: "Kira-VPS",
			name: "Kira The First",
			static: { role: "Lead", workspace: "W", capabilities: [] },
		});
		await asMaster(t).mutation(api.profiles.updateDynamic, {
			orchestratorId: "Lumen",
			instanceId: "Lumen-VPS",
		});
		expect(
			(await snapshot(t)).map(({ _id, ...rest }) => rest),
		).toEqual([
			{
				orchestratorId: "kira",
				instanceId: "kira-vps",
				name: "Kira The First",
				role: "Lead",
			},
			{
				orchestratorId: "lumen",
				instanceId: "lumen-vps",
				name: "Lumen-VPS",
				role: "Lumen",
			},
		]);
	});

	for (const state of STATES) {
		test(`a write typed in mixed case lands on the existing row, ${state}`, async () => {
			const t = createT();
			const ids = await seedWorld(t);
			await reach(t, state);
			const count = (await snapshot(t)).length;
			const id = await asMaster(t).mutation(api.profiles.upsertProfile, {
				orchestratorId: "Nadia",
				instanceId: "Nadia-VPS",
				name: "renamed",
			});
			expect(id).toBe(ids.nadia);
			await asMaster(t).mutation(api.profiles.updateDynamic, {
				orchestratorId: "Nadia",
				instanceId: "Nadia-VPS",
				currentTask: "t",
			});
			expect((await snapshot(t)).length).toBe(count);
		});

		test(`an acting agent's mixed-case instance finds its own row, ${state}`, async () => {
			const t = createT();
			await seedOrg(t, SEAT_ORG, ["neo"]);
			const agentId = await t.run((ctx) =>
				ctx.db.insert("agents", {
					orgSlug: SEAT_ORG,
					clerkOrgId: testClerkOrgId(SEAT_ORG),
					name: "neo",
					normalizedName: "neo",
					isActive: true,
					createdAt: 1,
				}),
			);
			await seedProfile(t, "neo", "Neo-A", agentId);
			const second = await seedProfile(t, "neo", "Neo-B", agentId);
			await reach(t, state);
			const id = await asMaster(t).mutation(api.profiles.upsertProfile, {
				orchestratorId: "neo",
				instanceId: "Neo-B",
				verifiedActor: { agentId, orgSlug: SEAT_ORG },
			});
			expect(id).toBe(second);
			expect((await snapshot(t)).length).toBe(2);
		});
	}
});

describe("a lookup typed in mixed case keeps finding its row", () => {
	for (const state of STATES) {
		test(`getProfile and direct send, ${state}`, async () => {
			const t = createT();
			const ids = await seedWorld(t);
			await reach(t, state);
			const byRole = await asMaster(t).query(api.profiles.getProfile, {
				orchestratorId: "Nadia",
			});
			expect(byRole?._id).toBe(ids.nadia);
			const byInstance = await asMaster(t).query(api.profiles.getProfile, {
				instanceId: "Nadia-VPS",
			});
			expect(byInstance?._id).toBe(ids.nadia);
			for (const channel of ["Nadia", "Nadia-VPS", "uranie,Relay-Box"]) {
				await expect(
					asMaster(t).mutation(api.messages.sendMessage, {
						from: "pi",
						channel,
						content: "x",
					}),
					channel,
				).resolves.toBeDefined();
			}
		});
	}

	for (const state of STATES) {
		test(`listProfiles returns the row once, ${state}`, async () => {
			const t = createT();
			const ids = await seedWorld(t);
			await reach(t, state);
			const listed = await asMaster(t).query(api.profiles.listProfiles, {
				orchestratorId: "Nadia",
			});
			if (!Array.isArray(listed)) throw new Error("the master was refused");
			expect(listed.map((p) => p._id)).toEqual([ids.nadia]);
		});
	}

	test("after the marker, any casing finds the row and the receipt carries the stored id", async () => {
		const t = createT();
		const ids = await seedWorld(t);
		await reach(t, "marked");
		const found = await asMaster(t).query(api.profiles.getProfile, {
			orchestratorId: "NADIA",
		});
		expect(found?._id).toBe(ids.nadia);
		const messageId = await asMaster(t).mutation(api.messages.sendMessage, {
			from: "pi",
			channel: "NADIA",
			content: "x",
		});
		const receipts = await t.run((ctx) =>
			ctx.db.query("messageReceipts").collect(),
		);
		expect(
			receipts.filter((r) => r.messageId === messageId).map((r) => r.recipient),
		).toEqual(["nadia"]);
	});
});

describe("master broadcast keeps its exclusions across the backfill", () => {
	for (const state of STATES) {
		test(`a client-bound mixed-case orchestrator stays excluded, ${state}`, async () => {
			const t = createT();
			await seedOrg(t, "other-org", ["Ada"]);
			await seedProfile(t, "Ada");
			await seedProfile(t, "eta");
			await reach(t, state);
			const messageId = await asMaster(t).mutation(api.messages.sendMessage, {
				from: "pi",
				channel: "broadcast",
				content: "x",
			});
			const receipts = await t.run((ctx) =>
				ctx.db.query("messageReceipts").collect(),
			);
			expect(
				receipts
					.filter((r) => r.messageId === messageId)
					.map((r) => r.recipient),
			).toEqual(["eta"]);
		});
	}
});

describe("migrations/profileIdNormalisation", () => {
	test("inventory counts per column, lists ids and names rows that become equal", async () => {
		const t = createT();
		const ids = await seedWorld(t);
		const twin = await seedProfile(t, "nadia", "other");
		const report = await t.query(MIGRATION().inventory, {});
		expect(report.total).toBe(8);
		expect(report.unnormalisedOrchestratorId).toBe(2);
		expect(report.unnormalisedInstanceId).toBe(2);
		expect([...report.unnormalisedIds].sort()).toEqual(
			[ids.nadia, ids.zed, ids.box].sort(),
		);
		expect(report.collisions).toEqual([
			{
				column: "orchestratorId",
				value: "nadia",
				profileIds: [ids.nadia, twin],
			},
		]);
	});

	test("dry run (the default) writes nothing", async () => {
		const t = createT();
		await seedWorld(t);
		const before = await snapshot(t);
		const page = await t.mutation(MIGRATION().backfill, {});
		expect(page).toMatchObject({ dryRun: true, toWrite: 3, written: 0 });
		expect(await snapshot(t)).toEqual(before);
		expect(
			await t.run((ctx) =>
				ctx.db.query("profile_id_normalisation_originals").collect(),
			),
		).toEqual([]);
	});

	test("covers more rows than one page, and a second run is a no-op", async () => {
		const t = createT();
		await seedWorld(t);
		const first = await runBackfill(t, 2);
		expect(first.pages).toBeGreaterThan(1);
		expect(first).toMatchObject({ examined: 7, toWrite: 3, written: 3 });
		const after = await snapshot(t);
		expect((await runBackfill(t, 2)).written).toBe(0);
		expect(await snapshot(t)).toEqual(after);
		expect(after.length).toBe(7);
	});

	test("markComplete refuses while one row is un-normalised", async () => {
		const t = createT();
		await seedProfile(t, "fine");
		await seedProfile(t, "fine", "Bad-One");
		await expect(t.mutation(MIGRATION().markComplete, {})).rejects.toThrow(
			/NOT_NORMALISED/,
		);
		expect(
			await t.run((ctx) =>
				ctx.db.query("profile_id_normalisation_marker").collect(),
			),
		).toEqual([]);
		await runBackfill(t);
		expect(await t.mutation(MIGRATION().markComplete, {})).toEqual({
			marked: true,
		});
		expect(await t.mutation(MIGRATION().markComplete, {})).toEqual({
			marked: false,
		});
	});

	test("revert removes the marker and restores the exact original values", async () => {
		const t = createT();
		await seedWorld(t);
		const original = await snapshot(t);
		await reach(t, "marked");
		let done = false;
		let restored = 0;
		while (!done) {
			const page = await t.mutation(MIGRATION().revert, { numItems: 2 });
			restored += page.restored;
			done = page.isDone;
		}
		expect(restored).toBe(3);
		expect(await snapshot(t)).toEqual(original);
		expect(
			await t.run((ctx) =>
				ctx.db.query("profile_id_normalisation_marker").collect(),
			),
		).toEqual([]);
	});

	test("revert leaves a value written after the backfill and names the row", async () => {
		const t = createT();
		const ids = await seedWorld(t);
		await runBackfill(t);
		await t.run((ctx) =>
			ctx.db.patch("profiles", ids.nadia, { instanceId: "moved" }),
		);
		const page = await t.mutation(MIGRATION().revert, {});
		expect(page.skippedIds).toEqual([ids.nadia]);
		const row = await t.run((ctx) => ctx.db.get("profiles", ids.nadia));
		expect(row).toMatchObject({
			orchestratorId: "Nadia",
			instanceId: "moved",
		});
	});

	test("only the migration writes the marker", () => {
		const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
		const writers = fs
			.readdirSync(root, { recursive: true, encoding: "utf8" })
			.filter((f) => f.endsWith(".ts") && !f.includes("__tests__"))
			.filter((f) => !f.endsWith(".test.ts"))
			.filter((f) =>
				/insert\(\s*"profile_id_normalisation_marker"/.test(
					fs.readFileSync(path.join(root, f), "utf8"),
				),
			);
		expect(writers).toEqual(["migrations/profileIdNormalisation.ts"]);
	});
});

describe("lines a mutation survived", () => {
	const broadcast = async (t: T, from: string) => {
		await asMaster(t).mutation(api.messages.sendMessage, {
			from,
			channel: "broadcast",
			content: "x",
		});
		return (
			await t.run((ctx) => ctx.db.query("messageReceipts").collect())
		).map((r) => r.recipient);
	};

	test("the broadcast sender is excluded whatever its casing", async () => {
		const t = createT();
		await seedProfile(t, "nadia");
		await seedProfile(t, "eta");
		expect(await broadcast(t, "Nadia")).toEqual(["eta"]);
	});

	test("upsertProfile stores an existing row's new instanceId normalised", async () => {
		const t = createT();
		const id = await seedProfile(t, "kira");
		await asMaster(t).mutation(api.profiles.upsertProfile, {
			orchestratorId: "kira",
			instanceId: " Kira-VPS ",
		});
		const row = await t.run((ctx) => ctx.db.get("profiles", id));
		expect(row?.instanceId).toBe("kira-vps");
	});

	test("a second backfill keeps the first recorded original, which revert restores", async () => {
		const t = createT();
		const id = await seedProfile(t, "Nadia", "Nadia-VPS");
		await runBackfill(t);
		await t.run((ctx) =>
			ctx.db.patch("profiles", id, {
				orchestratorId: "NADIA",
				instanceId: "NADIA-VPS",
			}),
		);
		await runBackfill(t);
		await t.mutation(MIGRATION().revert, {});
		const row = await t.run((ctx) => ctx.db.get("profiles", id));
		expect(row).toMatchObject({
			orchestratorId: "Nadia",
			instanceId: "Nadia-VPS",
		});
	});

	test("after the marker a padded prefix is refused as the name it pads", async () => {
		const t = createT();
		await seedWorld(t);
		await reach(t, "marked");
		await expect(sendAsSeat(t, "uranie -x")).rejects.toThrow(
			/seat-sender-foreign-identity/,
		);
	});
});
