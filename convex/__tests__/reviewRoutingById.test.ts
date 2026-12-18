/// <reference types="vite/client" />
// reviewRoutingById.test.ts — who may reassign a system review task is decided
// by AGENT ID, never by a label two organisations can both hold.
//
// The caller of `mayReassignReviewTask` is an agents-row ID (the verified
// actor's). The repo's owner is the agents-row ID the mapping row stores, or, for
// a legacy row that stores only a label, the agent that label names in the ROW'S
// OWN organisation. A coordinator is an agent of the operator organisation that
// the operator-maintained list names. A same-named agent of another organisation
// is a different agent and is refused at every pole.

import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import type { Id } from "../_generated/dataModel";
import { normalizeOrchestratorId } from "../_helpers/normalizeOrchestratorId";
import { mayReassignReviewTask } from "../lib/reviewRouting";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

const OP = "fleet-operator";
const OTHER = "org-b";
const FLEET_REPO = "fleet-operator/app";
const LEGACY_REPO = "fleet-operator/legacy";
const OTHER_REPO = "org-b/app";

type World = {
	opSigma: Id<"agents">;
	opEta: Id<"agents">;
	otherSigma: Id<"agents">;
	otherEta: Id<"agents">;
	inactiveSigma: Id<"agents">;
};

async function seedWorld(
	t: ReturnType<typeof convexTest>,
	opts: { coordinators?: string[] } = {},
): Promise<World> {
	return await t.run(async (ctx) => {
		for (const [slug, kind] of [
			[OP, "operator"],
			[OTHER, undefined],
		] as const) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [],
				scopes: [],
				displayName: slug,
				isActive: true,
				createdAt: 1,
				...(kind !== undefined ? { orgKind: kind } : {}),
			});
		}
		const agent = (slug: string, name: string, isActive = true) =>
			ctx.db.insert("agents", {
				orgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				name,
				normalizedName: normalizeOrchestratorId(name),
				isActive,
				createdAt: 1,
			});
		const opSigma = await agent(OP, "sigma");
		const opEta = await agent(OP, "eta");
		const otherSigma = await agent(OTHER, "sigma");
		const otherEta = await agent(OTHER, "eta");
		// Same label, a second row: an agent switched off.
		const inactiveSigma = await agent(OP, "sigma-retired", false);

		// A fleet row (no stamp) naming its owner by ID.
		await ctx.db.insert("githubRepoMapping", {
			repo: FLEET_REPO,
			orchestrator: "sigma",
			orchestratorAgentId: opSigma,
			project: "p",
			active: true,
		});
		// A legacy fleet row: the label only, no ID.
		await ctx.db.insert("githubRepoMapping", {
			repo: LEGACY_REPO,
			orchestrator: "sigma",
			project: "p",
			active: true,
		});
		// A client org's row, the same label, its own agent's ID.
		await ctx.db.insert("githubRepoMapping", {
			repo: OTHER_REPO,
			orchestrator: "sigma",
			orchestratorAgentId: otherSigma,
			project: "p",
			active: true,
			orgId: OTHER,
			clerkOrgId: testClerkOrgId(OTHER),
		});
		if (opts.coordinators !== undefined) {
			await ctx.db.insert("taskClosureConfig", {
				key: "reviewCoordinators",
				value: opts.coordinators,
				updatedAt: 1,
			});
		}
		return { opSigma, opEta, otherSigma, otherEta, inactiveSigma };
	});
}

const may = (
	t: ReturnType<typeof convexTest>,
	caller: string | undefined,
	repo: string | undefined,
) => t.run(async (ctx) => await mayReassignReviewTask(ctx, caller, repo));

describe("mayReassignReviewTask: the repo owner is matched by agent ID", () => {
	test("PRESENT: the owner agent the fleet row stores may reassign", async () => {
		const t = convexTest(schema, modules);
		const w = await seedWorld(t);
		expect(await may(t, w.opSigma, FLEET_REPO)).toBe(true);
	});

	test("REFUSED: a same-named agent of another organisation may not reassign a fleet row", async () => {
		const t = convexTest(schema, modules);
		const w = await seedWorld(t);
		expect(await may(t, w.otherSigma, FLEET_REPO)).toBe(false);
	});

	test("PRESENT: a client org's own agent may reassign its row; the operator's same-named agent may not", async () => {
		const t = convexTest(schema, modules);
		const w = await seedWorld(t);
		expect(await may(t, w.otherSigma, OTHER_REPO)).toBe(true);
		expect(await may(t, w.opSigma, OTHER_REPO)).toBe(false);
	});

	test("PRESENT: a legacy row that stores only a label is read in the row's own organisation", async () => {
		const t = convexTest(schema, modules);
		const w = await seedWorld(t);
		expect(await may(t, w.opSigma, LEGACY_REPO)).toBe(true);
		expect(await may(t, w.otherSigma, LEGACY_REPO)).toBe(false);
	});

	test("REFUSED: another agent of the owning organisation, an unknown repo, no caller, no repo", async () => {
		const t = convexTest(schema, modules);
		const w = await seedWorld(t);
		expect(await may(t, w.opEta, FLEET_REPO)).toBe(false);
		expect(await may(t, w.opSigma, "fleet-operator/unmapped")).toBe(false);
		expect(await may(t, undefined, FLEET_REPO)).toBe(false);
		expect(await may(t, w.opSigma, undefined)).toBe(false);
		expect(await may(t, "not-an-agent-id", FLEET_REPO)).toBe(false);
	});

	test("REFUSED: an agent that is switched off", async () => {
		const t = convexTest(schema, modules);
		const w = await seedWorld(t);
		await t.run(async (ctx) => {
			await ctx.db.patch(w.opSigma, { isActive: false });
		});
		expect(await may(t, w.opSigma, FLEET_REPO)).toBe(false);
		expect(await may(t, w.inactiveSigma, FLEET_REPO)).toBe(false);
	});
});

describe("mayReassignReviewTask: a coordinator is an agent of the operator organisation", () => {
	test("PRESENT: a listed operator-org agent may reassign any repo's review task", async () => {
		const t = convexTest(schema, modules);
		const w = await seedWorld(t, { coordinators: ["eta"] });
		expect(await may(t, w.opEta, FLEET_REPO)).toBe(true);
		expect(await may(t, w.opEta, OTHER_REPO)).toBe(true);
	});

	test("REFUSED: a same-named agent of a client organisation is not the coordinator", async () => {
		const t = convexTest(schema, modules);
		const w = await seedWorld(t, { coordinators: ["eta"] });
		expect(await may(t, w.otherEta, FLEET_REPO)).toBe(false);
		expect(await may(t, w.otherEta, OTHER_REPO)).toBe(false);
	});

	test("REFUSED: no coordinator configured admits nobody by that road", async () => {
		const t = convexTest(schema, modules);
		const w = await seedWorld(t);
		expect(await may(t, w.opEta, FLEET_REPO)).toBe(false);
	});
});
