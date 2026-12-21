/// <reference types="vite/client" />
// allow-missing-refs: new test file created by this task
/**
 * convex/__tests__/missionsUpdateOwnerRbac.test.ts
 *
 * Task k17fmc1xx0sm5484cs5m7tgyk18c5sbq. On the AGENT path of missions:update
 * (callerOrchestrator given), only status="cancelled" was creator-gated: any
 * agent of the same org could patch name / priority / pilot / status / progress.
 * The rule pinned here: a write by an agent is authorised only when the caller's
 * actor ID equals the mission's createdById or pilotId (or the caller is the
 * fleet system caller); cancel stays creator-only. Human member path unchanged.
 *
 * Both poles: REFUSED (outsider, pilot-cancel) and SERVED (creator, pilot,
 * system, human member).
 */

import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { seedFleetAgents } from "../../tests/lib/seedFleetAgents";
import { seedOperatorOrg, seedRosterAgents } from "../../tests/lib/seedRosterAgents";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") && !path.includes("search") && !path.includes("backfill"),
	),
);

const LABELS = ["sigma", "pi", "eta"];

// Service-account transport (the MCP's): creator sigma, pilot pi, outsider eta.
async function fixture() {
	const t = convexTest(schema, modules).withIdentity({
		subject: "test-service-account-user-id",
	}) as unknown as ReturnType<typeof convexTest>;
	await seedFleetAgents(t, LABELS);
	const ids = await seedOperatorOrg(t, LABELS);
	const missionId = await t.run(async (ctx) => {
		const now = Date.now();
		return await ctx.db.insert("missions", {
			name: "Owned mission",
			project: "vantage-peers",
			status: "execute" as const,
			priority: "high" as const,
			pilot: "pi",
			agents: ["sigma", "pi"],
			createdBy: "sigma",
			pilotId: ids.pi,
			createdById: ids.sigma,
			createdAt: now,
			updatedAt: now,
		});
	});
	return { t, missionId };
}

const row = (t: Awaited<ReturnType<typeof fixture>>["t"], id: Id<"missions">) =>
	t.run(async (ctx) => ctx.db.get(id));

async function expectDenied(p: Promise<unknown>, door: string | null = "missions:update") {
	try {
		await p;
	} catch (error) {
		expect(error).toBeInstanceOf(ConvexError);
		const msg = (error as ConvexError<string>).message;
		expect(msg).toContain("RBAC_DENIED");
		if (door !== null) expect(msg).toContain(door);
		return;
	}
	expect.fail("expected RBAC_DENIED");
}

describe("missions:update — agent path owner rule", () => {
	test("(a) a same-org agent that is neither creator nor pilot cannot rename", async () => {
		const { t, missionId } = await fixture();
		await expectDenied(
			t.mutation(api.missions.update, { missionId, callerOrchestrator: "eta", name: "Hijacked" }),
		);
		expect((await row(t, missionId))?.name).toBe("Owned mission");
	});

	test.each([
		["priority", { priority: "low" as const }],
		["pilot", { pilot: "eta" }],
		["status=execute", { status: "execute" as const }],
		["progress", { progress: 99 }],
		["agents", { agents: ["eta"] }],
	])("(b) outsider cannot patch %s", async (_n, patch) => {
		const { t, missionId } = await fixture();
		const before = await row(t, missionId);
		await expectDenied(
			t.mutation(api.missions.update, { missionId, callerOrchestrator: "eta", ...patch }),
		);
		expect(await row(t, missionId)).toEqual(before);
	});

	test("(c) the creator renames", async () => {
		const { t, missionId } = await fixture();
		await t.mutation(api.missions.update, { missionId, callerOrchestrator: "sigma", name: "By creator" });
		expect((await row(t, missionId))?.name).toBe("By creator");
	});

	test("(d) the pilot patches progress", async () => {
		const { t, missionId } = await fixture();
		await t.mutation(api.missions.update, { missionId, callerOrchestrator: "pi", progress: 55 });
		expect((await row(t, missionId))?.progress).toBe(55);
	});

	test("(e) the fleet system caller succeeds", async () => {
		const { t, missionId } = await fixture();
		await t.mutation(api.missions.update, { missionId, callerOrchestrator: "system", name: "By system" });
		expect((await row(t, missionId))?.name).toBe("By system");
	});

	test("(g) the pilot (non-creator) still cannot cancel", async () => {
		const { t, missionId } = await fixture();
		await expectDenied(
			t.mutation(api.missions.update, {
				missionId,
				callerOrchestrator: "pi",
				status: "cancelled" as never,
				cancelReason: "pilot is not the creator",
			}),
			// The pre-existing creator-only cancel refusal is kept verbatim; it does not name the door.
			null,
		);
		expect((await row(t, missionId))?.status).toBe("execute");
	});
});

describe("missions:update — human member path unchanged", () => {
	test("(f) an org:editor member (no callerOrchestrator) renames, lastActedBy recorded", async () => {
		const t = convexTest(schema, modules);
		await t.run(async (ctx) => {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: "org-a",
				clerkOrgId: testClerkOrgId("org-a"),
				allowedOrchestrators: ["sigma"],
				scopes: ["view-own-missions"],
				displayName: "org-a",
				isActive: true,
				createdAt: Date.now(),
			});
			await ctx.db.insert("memberWriterRoles", {
				roles: ["org:admin", "org:editor"],
				updatedAt: Date.now(),
			});
		});
		const roster = await seedRosterAgents(t);
		const missionId = await t.run(async (ctx) => {
			const now = Date.now();
			return await ctx.db.insert("missions", {
				name: "Seed mission",
				project: "demo",
				status: "plan",
				priority: "medium",
				pilot: "sigma",
				agents: ["sigma"],
				createdBy: "sigma",
				pilotId: roster["org-a/sigma"],
				createdById: roster["org-a/sigma"],
				createdAt: now,
				updatedAt: now,
				orgId: "org-a",
				clerkOrgId: testClerkOrgId("org-a"),
			});
		});
		const member = t.withIdentity({
			subject: "user_m",
			organizationSlug: "org-a",
			org_id: testClerkOrgId("org-a"),
			org_role: "org:editor",
		} as Parameters<typeof t.withIdentity>[0]);
		await member.mutation(api.missions.update, { missionId, name: "By member" });
		const after = await t.run(async (ctx) => ctx.db.get(missionId));
		expect(after?.name).toBe("By member");
		expect(after?.lastActedBy).toBe("user:user_m");
	});
});
