/// <reference types="vite/client" />
// Write scope of the durable OKF export (tables okfDurableExportProgress and
// okfDurableExportEntries), four poles each. The public door is
// startOkfBundleExportDurable; the entries are written by the step the engine
// runs with the tenant it was started with. The real engine cannot start under
// convex-test (okfBundleDurable.test.ts), so a stub component stands in for
// `durableJob.start` and records that tenant.

import { defineSchema, mutationGeneric } from "convex/server";
import { v } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { fleetActorClaim } from "../../tests/lib/withFleetClaim";
import { api, internal } from "../_generated/api";
import schema from "../schema";

// The tenant each job was handed to the engine under.
const startedTenants = new Map<string, string>();
const engineStub = {
	"./_generated/server.js": async () => ({}),
	"./engine/durableJob.js": async () => ({
		start: mutationGeneric({
			args: {
				orgId: v.string(),
				kind: v.string(),
				stepFunctionHandle: v.string(),
				totalSteps: v.number(),
				maxAttemptsPerStep: v.number(),
			},
			handler: async (_ctx, args) => {
				const jobId = `job-${startedTenants.size + 1}`;
				startedTenants.set(jobId, args.orgId);
				return jobId;
			},
		}),
	}),
};

// Scheduled engine steps are recorded, never fired.
beforeEach(() => {
	vi.useFakeTimers();
	startedTenants.clear();
});
afterEach(() => vi.useRealTimers());

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);
// biome-ignore lint/suspicious/noExplicitAny: codegen-lag workaround
const apiAny = api as any;
// biome-ignore lint/suspicious/noExplicitAny: codegen-lag workaround
const internalAny = internal as any;
const START = apiAny.okfBundleDurable.startOkfBundleExportDurable;

const A_ID = testClerkOrgId("org-a");

async function createT() {
	const t = convexTest(schema, modules);
	t.registerComponent("agentEngine", defineSchema({}), engineStub);
	await t.run(async (ctx) => {
		for (const slug of ["org-a", "org-b"]) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: ["sigma"],
				scopes: ["view-own-tasks"],
				displayName: slug,
				isActive: true,
				createdAt: 1,
			});
			await ctx.db.insert("memories", {
				namespace: `team/${slug}`,
				type: "project",
				content: `memory of ${slug}`,
				clerkOrgId: testClerkOrgId(slug),
				createdBy: "sigma",
				relations: [],
				isLatest: true,
				createdAt: 1,
				updatedAt: 1,
			});
		}
	});
	return t;
}
type T = Awaited<ReturnType<typeof createT>>;

const memberA = (t: T) =>
	t.withIdentity({
		subject: "user-org-a",
		organizationId: "org-a",
		org_id: A_ID,
		org_role: "org:member",
	} as Parameters<T["withIdentity"]>[0]);
const preOrg = (t: T) =>
	t.withIdentity({ subject: "signed-in-with-no-organisation" });
const service = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" });

const progress = (t: T) =>
	t.run((ctx) => ctx.db.query("okfDurableExportProgress").collect());
const entries = (t: T) =>
	t.run((ctx) => ctx.db.query("okfDurableExportEntries").collect());

const start = (caller: ReturnType<typeof memberA>, namespace: string) =>
	caller.mutation(START, { namespace, totalSteps: 3 }) as Promise<string>;

/** R-54: the service account starts a job only inside a verified claim. */
async function startAsFleet(t: T, namespace: string): Promise<string> {
	const args = { namespace, totalSteps: 3 };
	expect(await refusal(service(t).mutation(START, args))).toContain(
		'"reason":"claimless-service-account"',
	);
	expect(await progress(t)).toEqual([]);
	return service(t).mutation(START, {
		...args,
		...(await fleetActorClaim(t, "sigma")),
	});
}

/** What the engine does for one step, with the tenant the job was keyed by. */
async function runStep(t: T, jobId: string) {
	const orgId = startedTenants.get(jobId);
	if (orgId === undefined) throw new Error(`the engine never got ${jobId}`);
	await t.run((ctx) =>
		ctx.runMutation(internalAny.okfBundleDurable._exportOkfBundleStepInternal, {
			orgId,
			jobId,
			stepIndex: 0,
		}),
	);
}

async function refusal(p: Promise<unknown>): Promise<string> {
	try {
		await p;
		return "SERVED";
	} catch (err) {
		return String((err as { data?: unknown }).data ?? err).replace(/\\/g, "");
	}
}

describe("okfDurableExportProgress write scope", () => {
	test("okfDurableExportProgress W1 derives: a member's job is keyed by its own Clerk org ID", async () => {
		const t = await createT();
		const jobId = await start(memberA(t), "team/org-a");
		const all = await progress(t);
		expect(all).toHaveLength(1);
		expect(all[0]).toMatchObject({
			jobId,
			orgId: A_ID,
			namespace: "team/org-a",
		});
		expect(startedTenants.get(jobId)).toBe(A_ID);
	});

	test("okfDurableExportProgress W2 foreign: a member cannot start an export of org-b's namespace", async () => {
		const t = await createT();
		await expect(start(memberA(t), "team/org-b")).rejects.toThrow(
			/RBAC_DENIED/,
		);
		expect(await progress(t)).toEqual([]);
	});

	test("okfDurableExportProgress W3 refuse: a signed-in caller with no organisation, and an anonymous one, start nothing", async () => {
		const t = await createT();
		for (const caller of [preOrg(t), t]) {
			const text = await refusal(start(caller, "team/org-a"));
			expect(text).toMatch(/RBAC_DENIED/);
			expect(text).toContain('"orgSlug":null');
		}
		expect(await progress(t)).toEqual([]);
	});

	test("okfDurableExportProgress W4 master: the service account starts a job under the fleet marker", async () => {
		const t = await createT();
		const jobId = await startAsFleet(t, "team/org-b");
		const all = await progress(t);
		expect(all).toHaveLength(1);
		expect(all[0]).toMatchObject({
			jobId,
			orgId: "fleet",
			namespace: "team/org-b",
		});
	});
});

describe("okfDurableExportEntries write scope", () => {
	test("okfDurableExportEntries W1 derives: the entries of a member's job carry its own Clerk org ID and rows", async () => {
		const t = await createT();
		const jobId = await start(memberA(t), "team/org-a");
		await runStep(t, jobId);
		const all = await entries(t);
		expect(all).toHaveLength(1);
		expect(all[0]).toMatchObject({
			jobId,
			orgId: A_ID,
			content: "memory of org-a",
		});
	});

	test("okfDurableExportEntries W2 foreign: a member aiming at org-b gets no job and no entry of org-b", async () => {
		const t = await createT();
		await expect(start(memberA(t), "team/org-b")).rejects.toThrow(
			/RBAC_DENIED/,
		);
		expect(await progress(t)).toEqual([]);
		expect(await entries(t)).toEqual([]);
	});

	test("okfDurableExportEntries W3 refuse: a caller with no organisation gets no job, so no entry is written", async () => {
		const t = await createT();
		for (const caller of [preOrg(t), t]) {
			const text = await refusal(start(caller, "team/org-a"));
			expect(text).toMatch(/RBAC_DENIED/);
			expect(text).toContain('"orgSlug":null');
		}
		expect(await progress(t)).toEqual([]);
		expect(await entries(t)).toEqual([]);
	});

	test("okfDurableExportEntries W4 master: the service account's job writes entries under the fleet marker", async () => {
		const t = await createT();
		const jobId = await startAsFleet(t, "team/org-b");
		await runStep(t, jobId);
		const all = await entries(t);
		expect(all).toHaveLength(1);
		expect(all[0]).toMatchObject({
			jobId,
			orgId: "fleet",
			content: "memory of org-b",
		});
	});
});
