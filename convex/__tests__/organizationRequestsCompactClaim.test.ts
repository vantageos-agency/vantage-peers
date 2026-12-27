/// <reference types="vite/client" />
/**
 * The organisation request door judges Clerk's compact organisation claim `o`
 * (session token v2) by the ID it names, like a long `org_id`. Every other door
 * reads the long claims only.
 */

import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api } from "../_generated/api";
import { withOrgScope } from "../lib/auth";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Ident = Parameters<T["withIdentity"]>[0];

const OPERATOR = "operator-org";
const CLIENT = "client-org";
const DORMANT = "dormant";
const SERVICE_ACCOUNT = { subject: "test-service-account-user-id" };
const CLIENT_ID = testClerkOrgId(CLIENT);
const GHOST_ID = testClerkOrgId("ghost-org");

async function seedOrg(
	t: T,
	slug: string,
	orgKind: "operator" | "client",
	isActive = true,
) {
	await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: slug,
			clerkOrgId: testClerkOrgId(slug),
			allowedOrchestrators: ["seat-x"],
			scopes: ["view-own-tasks", "view-own-missions"],
			displayName: slug,
			isActive,
			createdAt: Date.now(),
			orgKind,
		});
	});
}

async function world() {
	const t = createT();
	await seedOrg(t, OPERATOR, "operator");
	await seedOrg(t, CLIENT, "client");
	await seedOrg(t, DORMANT, "client", false);
	return t;
}

const session = (t: T, claims: Record<string, unknown>) =>
	t.withIdentity({ subject: "user_compact", ...claims } as unknown as Ident);

const rows = (t: T) =>
	t.run(async (ctx) => ctx.db.query("organization_requests").collect());

const ask = (who: ReturnType<typeof session>) =>
	who.mutation(api.organizationRequests.requestOrganization, { name: "Acme" });

async function refusedAndNothingStored(
	claims: Record<string, unknown>,
	reason: string,
) {
	const t = await world();
	const attempt = ask(session(t, claims));
	await expect(attempt).rejects.toThrow(/RBAC_DENIED/);
	await expect(attempt).rejects.toThrow(new RegExp(`"reason":"${reason}"`));
	expect(await rows(t)).toEqual([]);
}

const compact = (id: string) => ({ o: { id, rol: "admin", slg: "any-slug" } });

describe("organizationRequests:requestOrganization, compact claim `o`", () => {
	test.each([
		["object form", compact(GHOST_ID)],
		["dotted form", { "o.id": GHOST_ID, "o.rol": "admin" }],
	])("SERVED: an organisation no mapping holds (%s)", async (_form, claims) => {
		const t = await world();
		const id = await ask(session(t, claims));
		expect(await rows(t)).toMatchObject([
			{ _id: id, requesterSubject: "user_compact", status: "pending" },
		]);
	});

	test.each([
		["active, object form", compact(CLIENT_ID), "standing-not-allowed"],
		["active, dotted form", { "o.id": CLIENT_ID }, "standing-not-allowed"],
		[
			"inactive, object form",
			compact(testClerkOrgId(DORMANT)),
			"organisation-not-active",
		],
		[
			"inactive, dotted form",
			{ "o.id": testClerkOrgId(DORMANT) },
			"organisation-not-active",
		],
	])("REFUSED a known organisation (%s), nothing stored", async (_what, claims, reason) => {
		await refusedAndNothingStored(claims, reason);
	});

	test.each([
		["`o` a string", { o: GHOST_ID }],
		["`o` an array", { o: [GHOST_ID] }],
		["`o` with no id", { o: { rol: "admin", slg: "ghost-org" } }],
		["an id that is not a Clerk organisation ID", { o: { id: "ghost" } }],
		["a non-string id", { o: { id: 42 } }],
		["dotted keys with no id", { "o.rol": "admin" }],
		["a dotted id that is not a Clerk organisation ID", { "o.id": "ghost" }],
		[
			"an unmapped id beside a mapped org_id",
			{ ...compact(GHOST_ID), org_id: CLIENT_ID },
		],
		[
			"a mapped id beside an unmapped org_id",
			{ ...compact(CLIENT_ID), org_id: GHOST_ID },
		],
		[
			"a dotted id beside another org_id",
			{ "o.id": GHOST_ID, org_id: CLIENT_ID },
		],
		[
			"object and dotted ids that differ",
			{ ...compact(GHOST_ID), "o.id": CLIENT_ID },
		],
	])("REFUSED %s, nothing stored", async (_what, claims) => {
		await refusedAndNothingStored(claims, "no-verified-organisation");
	});

	test.each([
		["with no organisation claim", {}],
		["carrying an unmapped `o`", compact(GHOST_ID)],
	])("REFUSED the fleet service account %s", async (_what, claims) => {
		await refusedAndNothingStored(
			{ ...SERVICE_ACCOUNT, ...claims },
			"principal-not-a-person",
		);
	});

	test("REFUSED anonymous", async () => {
		const t = await world();
		await expect(
			t.mutation(api.organizationRequests.requestOrganization, {
				name: "Acme",
			}),
		).rejects.toThrow(/"reason":"no-verified-subject"/);
		expect(await rows(t)).toEqual([]);
	});
});

describe("a door resolved by withOrgScope, session carrying only `o`", () => {
	test.each([
		["a mapped organisation", compact(CLIENT_ID)],
		["an unmapped organisation", compact(GHOST_ID)],
		["a mapped organisation, dotted form", { "o.id": CLIENT_ID }],
	])("REFUSED as having no active organisation: %s", async (_what, claims) => {
		const t = await world();
		const who = session(t, claims);
		await expect(who.run(async (ctx) => withOrgScope(ctx))).rejects.toThrow(
			/No active organization/,
		);
		await expect(who.query(api.messages.listMessages, {})).rejects.toThrow(
			/RBAC_DENIED/,
		);
	});
});
