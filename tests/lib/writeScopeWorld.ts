/**
 * TEST FIXTURE ONLY. The two-organisation world and the callers of the core and
 * tasks write-scope suites (task k178wah61pt890dwj10xsesxj98dh9fb).
 */

import schema from "../../convex/schema";
import { convexTest } from "../fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../fixtures/testClerkOrgId";
import { seedOperatorOrg, seedRosterAgents } from "./seedRosterAgents";

type Modules = Record<string, () => Promise<unknown>>;

export const A = testClerkOrgId("org-a");
export const B = testClerkOrgId("org-b");
const createT = (modules: Modules) => convexTest(schema, modules);
export type T = ReturnType<typeof createT>;
export type Caller = Pick<T, "mutation" | "action" | "query">;

export async function world(modules: Modules) {
	const t = createT(modules);
	await t.run(async (ctx) => {
		for (const slug of ["org-a", "org-b"]) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [slug === "org-a" ? "seat-a" : "seat-b"],
				scopes: ["view-own-tasks"],
				displayName: slug,
				isActive: true,
				createdAt: 1,
			});
		}
		for (const seat of ["seat-a", "seat-b", "sigma"]) {
			await ctx.db.insert("profiles", {
				orchestratorId: seat,
				name: seat,
				static: { role: seat, workspace: "test", capabilities: [] },
				dynamic: { lastSeen: 1, sessionCount: 1 },
			});
		}
		await ctx.db.insert("memberWriterRoles", {
			roles: ["org:admin", "org:editor"],
			updatedAt: 1,
		});
	});
	const agents = await seedRosterAgents(t);
	await seedOperatorOrg(t, ["sigma"]);
	return { t, agents };
}

const identity = (t: T, claims: Record<string, unknown>) =>
	t.withIdentity(claims as Parameters<T["withIdentity"]>[0]);
const orgA = (t: T, role: string) =>
	identity(t, {
		subject: "user-a",
		organizationId: "org-a",
		organizationSlug: "org-a",
		org_id: A,
		org_role: role,
	});
export const member = (t: T) => orgA(t, "org:editor");
export const admin = (t: T) => orgA(t, "org:admin");
export const preOrg = (t: T) => identity(t, { subject: "user-without-org" });
export const master = (t: T) =>
	identity(t, { subject: "test-service-account-user-id" });

export async function outcome(write: () => Promise<unknown>): Promise<string> {
	try {
		await write();
		return "SUCCESS";
	} catch (e) {
		const data = (e as { data?: unknown }).data;
		if (typeof data !== "string") return String((e as Error).message ?? e);
		// convex-test hands back the ConvexError data JSON-encoded.
		return data.startsWith('"') ? (JSON.parse(data) as string) : data;
	}
}

// What the two no-key callers are told is missing.
const NO_ORG =
	/"orgSlug":null|caller has no verified organisation|credential does not identify a principal by ID|carries no verified organisation|is a fleet-master measurement/;
export const ANON =
	/AUTH_REQUIRED: no verified identity|no credential presented|"orgSlug":null|caller has no verified organisation|requires an authenticated org|carries no verified organisation|No verified identity was presented/;
export const noKeyCallers = (t: T): [Caller, RegExp][] => [
	[preOrg(t), NO_ORG],
	[t, ANON],
];
