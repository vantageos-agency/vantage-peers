/// <reference types="vite/client" />
// S-28 could-not-judge doors: each master-only door that the S-28 gate cannot judge from the
// MCP side is called by a MEMBER of a foreign client organisation (scoped identity, not the
// service-account bypass). The call must be refused with RBAC_DENIED before any write, and the
// table must be unchanged. Positive controls: the service account is served on the two doors
// that need no seeded row.
// Source: reviewer probe minosProbeS28.test.ts (briefing note js7fdk7mbpvje5wqth1jg8jrgx8k8j3f).
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { seedRosterAgents } from "../../tests/lib/seedRosterAgents";
import { api } from "../_generated/api";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];

const OP = "mp-op";
const A = "mp-a";
const asService = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" } as Identity);
const memberOf = (t: T, slug: string) =>
	t.withIdentity({
		subject: `member-of-${slug}`,
		org_slug: slug,
		org_id: testClerkOrgId(slug),
		org_role: "org:admin",
	} as Identity);

async function codeOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		const data = (e as { data?: unknown }).data;
		return `${(e as Error).message} ${typeof data === "string" ? data : JSON.stringify(data ?? "")}`;
	}
	return "NO-REFUSAL";
}

async function world() {
	const t = createT();
	await t.run(async (ctx) => {
		const org = (slug: string, roster: string, orgKind: "operator" | "client") =>
			ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [roster],
				scopes: ["view-own-tasks", "view-own-missions", "view-stats-aggregated"],
				displayName: slug,
				isActive: true,
				orgKind,
				createdAt: 1,
			});
		await org(OP, "opa", "operator");
		await org(A, "alice", "client");
	});
	await seedRosterAgents(t);
	return t;
}

const counts = async (t: T) =>
	t.run(async (ctx) => ({
		fixPatterns: (await ctx.db.query("fixPatterns").collect()).length,
		mandates: (await ctx.db.query("mandates").collect()).length,
		monitoredDeployments: (await ctx.db.query("monitoredDeployments").collect()).length,
		issues: (await ctx.db.query("issues").collect()).length,
	}));

const fpArgs = {
	symptom: "s",
	rootCause: "r",
	tags: [],
	stack: [],
	sourceProject: "p",
	createdBy: "opa",
	severity: "major",
};
const depArgs = {
	name: "mp-dep",
	deploymentUrl: "https://mp-dep.convex.cloud",
	deployKeyEnvVar: "X",
	githubRepo: "o/r",
	orchestrator: "opa",
};

describe("S-28 could-not-judge: master-only doors refuse a foreign member", () => {
	const cases: Array<[string, unknown, Record<string, unknown>]> = [
		["mandates:create", api.mandates.create, { requestedBy: "alice", service: "s", budget: 1 }],
		["issues:updateStatus", api.issues.updateStatus, { repo: "o/r", issueNumber: 1, status: "fixed" }],
		["issues:linkCommit", api.issues.linkCommit, { repo: "o/r", issueNumber: 1, commitSha: "a".repeat(40), fixedBy: "alice" }],
		["issues:verify", api.issues.verify, { repo: "o/r", issueNumber: 1, verifiedBy: "alice" }],
		["fixPatterns:create", api.fixPatterns.create, fpArgs],
		["errorMonitor:addDeployment", api.errorMonitor.addDeployment, depArgs],
		["errorMonitor:removeDeployment", api.errorMonitor.removeDeployment, { name: "mp-dep" }],
	];
	for (const [door, ref, args] of cases) {
		test(`${door}: a member of a client org is refused RBAC_DENIED, nothing written`, async () => {
			const t = await world();
			const before = await counts(t);
			const got = await codeOf(memberOf(t, A).mutation(ref as never, args as never));
			expect(got).not.toBe("NO-REFUSAL");
			expect(got).not.toMatch(/ArgumentValidationError|Validator error/);
			expect(got).toMatch(/RBAC_DENIED/);
			expect(await counts(t)).toEqual(before);
		});
	}

	test("fixPatterns:validate / linkIssue: a member of a client org is refused on an existing pattern", async () => {
		const t = await world();
		const id = await asService(t).mutation(api.fixPatterns.create as never, fpArgs as never);
		for (const [, ref, args] of [
			["fixPatterns:validate", api.fixPatterns.validate, { patternId: id, validatedFix: "v" }],
			["fixPatterns:linkIssue", api.fixPatterns.linkIssue, { patternId: id, issueId: "1" }],
		] as Array<[string, unknown, Record<string, unknown>]>) {
			const got = await codeOf(memberOf(t, A).mutation(ref as never, args as never));
			expect(got).toMatch(/RBAC_DENIED/);
		}
	});

	// Grant direction, door by door: the service account must NOT be refused where the member is.
	// A deny-all mutation of any one door fails here, not only the deny-half tests above.
	test("positive controls: the service account is served on mandates:create and the pattern and deployment doors", async () => {
		const t = await world();
		const svc = asService(t);
		const before = await counts(t);
		await svc.mutation(api.mandates.create as never, { requestedBy: "alice", fulfilledBy: "opa", service: "s", budget: 1 } as never);
		const id = await svc.mutation(api.fixPatterns.create as never, fpArgs as never);
		await svc.mutation(api.fixPatterns.validate as never, { patternId: id, validatedFix: "v" } as never);
		await svc.mutation(api.fixPatterns.linkIssue as never, { patternId: id, issueId: "1" } as never);
		await svc.mutation(api.errorMonitor.addDeployment as never, depArgs as never);
		await svc.mutation(api.errorMonitor.removeDeployment as never, { name: "mp-dep" } as never);
		const after = await counts(t);
		expect(after.mandates).toBe(before.mandates + 1);
		expect(after.fixPatterns).toBe(before.fixPatterns + 1);
		expect(after.monitoredDeployments).toBe(before.monitoredDeployments);
	});

	test("positive controls: the service account is not refused on the three issues doors", async () => {
		const t = await world();
		const svc = asService(t);
		for (const [ref, args] of [
			[api.issues.updateStatus, { repo: "o/r", issueNumber: 1, status: "fixed" }],
			[api.issues.linkCommit, { repo: "o/r", issueNumber: 1, commitSha: "a".repeat(40), fixedBy: "alice" }],
			[api.issues.verify, { repo: "o/r", issueNumber: 1, verifiedBy: "alice" }],
		] as Array<[unknown, Record<string, unknown>]>) {
			// No issue row is seeded: a served caller meets a different, non-RBAC outcome.
			const got = await codeOf(svc.mutation(ref as never, args as never));
			expect(got).not.toMatch(/RBAC_DENIED/);
		}
	});

	test("positive controls: the service account is served (fixPatterns:create, errorMonitor:addDeployment)", async () => {
		const t = await world();
		const before = await counts(t);
		await asService(t).mutation(api.fixPatterns.create as never, fpArgs as never);
		await asService(t).mutation(api.errorMonitor.addDeployment as never, depArgs as never);
		const after = await counts(t);
		expect(after.fixPatterns).toBe(before.fixPatterns + 1);
		expect(after.monitoredDeployments).toBe(before.monitoredDeployments + 1);
	});
});
