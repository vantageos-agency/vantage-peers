/// <reference types="vite/client" />
/**
 * Closing a GitHub issue cancels the untouched automation chain it spawned.
 *
 * `issues.opened` creates mission `Fix #N — <title>` plus a T0..T(N-1) cascade
 * of `createdBy: "system"` todo rows. Before this change `issues.closed` only
 * upserted the issue row, and the 6h sweep matched on an issue URL the webhook
 * missions never carry, so the rows stayed open forever.
 *
 * The rows are CANCELLED, never "done": nobody performed them.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import {
	TEST_WEBHOOK_SECRET,
	signGithubBody,
} from "../../tests/lib/githubWebhookSignature";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

const REPO = "acme/chain-close-repo";
const PROJECT = "chain-close-project";

type T = Awaited<ReturnType<typeof makeT>>;

const makeT = async () => {
	const t = convexTest(schema, modules);
	await t.mutation(internal.missionTemplates.seed, {});
	await t.run(async (ctx) => {
		await ctx.db.insert("githubRepoMapping", {
			repo: REPO,
			orchestrator: "sigma",
			project: PROJECT,
			active: true,
		});
		await ctx.db.insert("profiles", {
			orchestratorId: "sigma",
			name: "sigma",
			static: { role: "sigma", workspace: "test", capabilities: [] },
			dynamic: { lastSeen: Date.now(), sessionCount: 1 },
		});
	});
	return t;
};

let deliverySeq = 0;
const post = (t: T, payload: unknown, event = "issues") => {
	const body = JSON.stringify(payload);
	deliverySeq += 1;
	return t.fetch("/github/webhook", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-github-event": event,
			"x-hub-signature-256": signGithubBody(body),
			"x-github-delivery": `chain-close-${deliverySeq}`,
		},
		body,
	});
};

const issueOf = (number: unknown, state: "open" | "closed") => ({
	number,
	title: `Chain close probe ${String(number)}`,
	state,
	html_url: `https://github.com/${REPO}/issues/${String(number)}`,
	body: "b",
	labels: [],
	created_at: "2026-01-01T00:00:00Z",
	updated_at: "2026-01-01T00:00:00Z",
	user: { login: "external-user", type: "User" },
});

const event = (action: "opened" | "closed", number: unknown) => ({
	action,
	repository: { full_name: REPO },
	issue: issueOf(number, action === "opened" ? "open" : "closed"),
});

const chainOf = async (t: T, n: number): Promise<Doc<"tasks">[]> =>
	t.run(async (ctx) =>
		(await ctx.db.query("tasks").collect()).filter((r) =>
			r.title.startsWith(`[#${n}] `),
		),
	);

const missionOf = async (t: T, n: number): Promise<Doc<"missions">> => {
	const rows = await t.run(async (ctx) =>
		(await ctx.db.query("missions").collect()).filter((m) =>
			new RegExp(`^Fix #${n}\\b`).test(m.name),
		),
	);
	expect(rows).toHaveLength(1);
	return rows[0];
};

describe("issues.closed cancels the untouched automation chain", () => {
	beforeEach(() => {
		process.env.GITHUB_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
		delete process.env.GITHUB_TOKEN;
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
	});
	afterEach(() => {
		delete process.env.GITHUB_WEBHOOK_SECRET;
		vi.restoreAllMocks();
	});

	test("POSITIVE CONTROL: open #101 -> chain exists -> close #101 -> every row cancelled naming #101, none done", async () => {
		const t = await makeT();
		expect((await post(t, event("opened", 101))).status).toBe(200);

		// Setup landed: a real chain of automation todo rows, and its mission.
		const before = await chainOf(t, 101);
		expect(before.length).toBeGreaterThanOrEqual(5);
		expect(before.every((r) => r.status === "todo")).toBe(true);
		expect(before.every((r) => r.createdBy === "system")).toBe(true);
		expect((await missionOf(t, 101)).status).toBe("execute");

		expect((await post(t, event("closed", 101))).status).toBe(200);

		const after = await chainOf(t, 101);
		expect(after).toHaveLength(before.length);
		for (const row of after) {
			expect(row.status).toBe("cancelled");
			expect(row.cancelReason).toContain(`${REPO}#101`);
			expect(row.cancelReason).toContain("never started");
		}
		expect(after.filter((r) => r.status === "done")).toHaveLength(0);
		expect((await missionOf(t, 101)).status).toBe("cancelled");
	});

	test("BITING: an issue #102 left OPEN keeps every row todo after #101 closes", async () => {
		const t = await makeT();
		await post(t, event("opened", 101));
		await post(t, event("opened", 102));

		const chain101 = await chainOf(t, 101);
		const chain102 = await chainOf(t, 102);
		expect(chain101.length).toBeGreaterThanOrEqual(5);
		expect(chain102.length).toBeGreaterThanOrEqual(5);

		await post(t, event("closed", 101));

		expect((await chainOf(t, 101)).every((r) => r.status === "cancelled")).toBe(true);
		const still = await chainOf(t, 102);
		expect(still).toHaveLength(chain102.length);
		expect(still.every((r) => r.status === "todo")).toBe(true);
		expect((await missionOf(t, 102)).status).toBe("execute");
	});

	test("#10 closing does not reach #101 (anchored name match)", async () => {
		const t = await makeT();
		await post(t, event("opened", 10));
		await post(t, event("opened", 101));
		expect((await chainOf(t, 10)).length).toBeGreaterThanOrEqual(5);
		expect((await chainOf(t, 101)).length).toBeGreaterThanOrEqual(5);

		await post(t, event("closed", 10));

		expect((await chainOf(t, 10)).every((r) => r.status === "cancelled")).toBe(true);
		expect((await chainOf(t, 101)).every((r) => r.status === "todo")).toBe(true);
	});

	test("HUMAN-TOUCHED: a started row stays in_progress and the mission is not terminal", async () => {
		const t = await makeT();
		await post(t, event("opened", 103));
		const before = await chainOf(t, 103);
		expect(before.length).toBeGreaterThanOrEqual(5);
		const touched = before[0]._id;
		await t.run(async (ctx) => {
			await ctx.db.patch(touched, { status: "in_progress", startedAt: Date.now() });
		});
		const seeded = await t.run(async (ctx) => ctx.db.get(touched));
		expect(seeded?.status).toBe("in_progress");

		await post(t, event("closed", 103));

		const after = await chainOf(t, 103);
		const row = after.find((r) => r._id === touched);
		expect(row?.status).toBe("in_progress");
		expect(row?.cancelReason).toBeUndefined();
		expect(after.filter((r) => r._id !== touched).every((r) => r.status === "cancelled")).toBe(true);
		expect((await missionOf(t, 103)).status).toBe("execute");
	});

	test("a human-created todo row in the mission is left open, and so is the mission", async () => {
		const t = await makeT();
		await post(t, event("opened", 104));
		const mission = await missionOf(t, 104);
		const humanRow = await t.run(async (ctx) =>
			ctx.db.insert("tasks", {
				title: "human follow-up",
				assignedTo: "sigma",
				priority: "low",
				status: "todo",
				missionId: mission._id,
				project: PROJECT,
				createdBy: "laurent",
				createdAt: Date.now(),
				updatedAt: Date.now(),
			}),
		);
		expect((await t.run(async (ctx) => ctx.db.get(humanRow)))?.status).toBe("todo");

		await post(t, event("closed", 104));

		expect((await t.run(async (ctx) => ctx.db.get(humanRow)))?.status).toBe("todo");
		expect((await missionOf(t, 104)).status).toBe("execute");
	});

	test("no chain for the issue -> 200, nothing changes", async () => {
		const t = await makeT();
		await post(t, event("opened", 105));
		expect((await chainOf(t, 105)).length).toBeGreaterThanOrEqual(5);
		const res = await post(t, event("closed", 999));
		expect(res.status).toBe(200);
		expect((await chainOf(t, 105)).every((r) => r.status === "todo")).toBe(true);
	});

	const snapshot = (t: T) =>
		t.run(async (ctx) => ({
			tasks: await ctx.db.query("tasks").collect(),
			missions: await ctx.db.query("missions").collect(),
			issues: await ctx.db.query("issues").collect(),
		}));

	test.each([
		["missing", undefined],
		["non-numeric", "abc"],
		["zero", 0],
		["fractional", 1.5],
	])("REFUSAL: issue.number %s -> 400 naming the field, zero rows changed", async (_label, bad) => {
		const t = await makeT();
		await post(t, event("opened", 106));
		expect((await chainOf(t, 106)).length).toBeGreaterThanOrEqual(5);
		const before = await snapshot(t);

		const res = await post(t, event("closed", bad));
		expect(res.status).toBe(400);
		expect(await res.text()).toContain("payload.issue.number unreadable");

		expect(await snapshot(t)).toEqual(before);
	});

	test("SWEEP: cancelUntouchedChain called the sweep's way cancels, never completes", async () => {
		const t = convexTest(schema, modules);
		const missionId = await t.run(async (ctx) => {
			const now = Date.now();
			const id: Id<"missions"> = await ctx.db.insert("missions", {
				name: "Fix #77 — sweep probe",
				project: PROJECT,
				status: "execute",
				priority: "high",
				pilot: "sigma",
				agents: ["sigma"],
				createdBy: "system",
				createdAt: now,
				updatedAt: now,
			});
			for (let i = 0; i < 3; i++) {
				await ctx.db.insert("tasks", {
					title: `[#77] T${i} — step`,
					assignedTo: "sigma",
					priority: "high",
					status: "todo",
					missionId: id,
					project: PROJECT,
					createdBy: "system",
					createdAt: now,
					updatedAt: now,
				});
			}
			return id;
		});
		const seeded = await t.run(async (ctx) =>
			ctx.db
				.query("tasks")
				.withIndex("by_mission", (q) => q.eq("missionId", missionId).eq("status", "todo"))
				.collect(),
		);
		expect(seeded).toHaveLength(3);

		const res = await t.mutation(internal.issueChainClose.cancelUntouchedChain, {
			missionId,
			issueRef: `${REPO}#77`,
			reason: "issueClosedSweep",
		});
		expect(res).toEqual({ cancelled: 3, leftOpen: 0 });

		const rows = await t.run(async (ctx) =>
			ctx.db.query("tasks").collect(),
		);
		expect(rows.every((r) => r.status === "cancelled")).toBe(true);
		expect(rows.some((r) => r.status === "done")).toBe(false);
		expect((await t.run(async (ctx) => ctx.db.get(missionId)))?.status).toBe("cancelled");
	});
});
