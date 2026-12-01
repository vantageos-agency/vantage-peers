/// <reference types="vite/client" />
// S-28 could-not-judge ACTION doors, called by a MEMBER of a client org.
//   okfBundleNode:exportOkfBundle: a foreign namespace is refused; the member's own namespace
//     passes the authorization and stops at the next check (format "tree" -> OKF_FORMAT_UNSUPPORTED),
//     which is the positive control that the test reaches the door.
//   search:searchFixPatterns: the member gets the typed empty array before any search runs.
// Source: reviewer probe minosProbeS28b.test.ts (briefing note js7fdk7mbpvje5wqth1jg8jrgx8k8j3f).
import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { seedRosterAgents } from "../../tests/lib/seedRosterAgents";
import { api } from "../_generated/api";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");
const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];
const OP = "mpb-op";
const A = "mpb-a";
const memberOf = (t: T, slug: string) =>
	t.withIdentity({
		subject: `member-of-${slug}`,
		org_slug: slug,
		org_id: testClerkOrgId(slug),
		org_role: "org:admin",
	} as Identity);

async function outcome(p: Promise<unknown>): Promise<string> {
	try {
		const v = await p;
		return `RESOLVED ${JSON.stringify(v).slice(0, 80)}`;
	} catch (e) {
		const data = (e as { data?: unknown }).data;
		return `THROWN ${(e as Error).message} ${typeof data === "string" ? data : JSON.stringify(data ?? "")}`;
	}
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

describe("S-28 could-not-judge: action doors", () => {
	test("exportOkfBundle: a member of A is refused a foreign namespace, and reaches the door on its own", async () => {
		const t = await world();
		const foreign = await outcome(
			memberOf(t, A).action(api.okfBundleNode.exportOkfBundle as never, { namespace: `team/${OP}`, format: "tree" } as never),
		);
		const own = await outcome(
			memberOf(t, A).action(api.okfBundleNode.exportOkfBundle as never, { namespace: `team/${A}`, format: "tree" } as never),
		);
		expect(own).toMatch(/OKF_FORMAT_UNSUPPORTED/);
		expect(foreign).toMatch(/^THROWN/);
		expect(foreign).not.toMatch(/OKF_FORMAT_UNSUPPORTED/);
	});

	test("searchFixPatterns: a member of A gets the typed empty array", async () => {
		const t = await world();
		const got = await outcome(
			memberOf(t, A).action(api.search.searchFixPatterns as never, { query: "anything" } as never),
		);
		expect(got).toBe("RESOLVED []");
	});

	// Grant direction: the service account is NOT answered with the gate's typed empty array.
	// An always-empty searchFixPatterns would give both callers "RESOLVED []"; the service account
	// passes the namespace gate and meets the search itself, which answers differently here.
	test("searchFixPatterns: the service account is not answered with the member's typed empty array", async () => {
		const t = await world();
		const svc = t.withIdentity({ subject: "test-service-account-user-id" } as Identity);
		const got = await outcome(svc.action(api.search.searchFixPatterns as never, { query: "anything" } as never));
		console.log("PROBE service searchFixPatterns", got.slice(0, 200));
		expect(got).not.toBe("RESOLVED []");
	});
});
