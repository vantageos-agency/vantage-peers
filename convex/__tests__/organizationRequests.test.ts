/// <reference types="vite/client" />
/**
 * A person whose session has no active organisation names the one they want;
 * the operator organisation's admin decides (task k17brdmy8j5rf03mjnyr625cxd8mk3qe).
 *
 * Both poles of every refusal: anonymous, fleet service account, session with an
 * active organisation, session with none, operator admin, operator member who is not
 * admin, admin of a client organisation. A request grants nothing.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api, internal } from "../_generated/api";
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
const SERVICE_ACCOUNT = { subject: "test-service-account-user-id" };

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
	return t;
}

const inOrg = (t: T, org: string, role: string, sub = `user_${role}_${org}`) =>
	t.withIdentity({
		subject: sub,
		organizationSlug: org,
		org_id: testClerkOrgId(org),
		orgRole: role,
	} as Ident);
const person = (t: T, sub = "user_newcomer", email = `${sub}@example.test`) =>
	t.withIdentity({ subject: sub, email } as Ident);
const operatorAdmin = (t: T) =>
	inOrg(t, OPERATOR, "org:admin", "user_op_admin");

const rows = (t: T) =>
	t.run(async (ctx) => ctx.db.query("organization_requests").collect());

async function refusedWith(p: Promise<unknown>, code: string, reason: string) {
	await expect(p).rejects.toThrow(new RegExp(code));
	await expect(p).rejects.toThrow(new RegExp(`"reason":"${reason}"`));
}

/** Callers who are not the operator organisation's admin, with a credential. */
const NOT_OPERATOR_ADMIN: Array<[string, (t: T) => ReturnType<typeof person>]> =
	[
		["session with no active organisation", (t) => person(t)],
		[
			"operator member who is not admin",
			(t) => inOrg(t, OPERATOR, "org:member"),
		],
		["admin of a client organisation", (t) => inOrg(t, CLIENT, "org:admin")],
		["member of a client organisation", (t) => inOrg(t, CLIENT, "org:member")],
		["fleet service account", (t) => t.withIdentity(SERVICE_ACCOUNT)],
	];

describe("organizationRequests:requestOrganization", () => {
	test("SERVED: a session with no active organisation; subject and email from the credential, name trimmed", async () => {
		const t = await world();
		const id = await person(t).mutation(
			api.organizationRequests.requestOrganization,
			{ name: "  Acme Labs  " },
		);
		const all = await rows(t);
		expect(all).toHaveLength(1);
		expect(all[0]).toMatchObject({
			_id: id,
			requesterSubject: "user_newcomer",
			requestedName: "Acme Labs",
			email: "user_newcomer@example.test",
			status: "pending",
		});
		expect(all[0].clerkOrgId).toBeUndefined();
	});

	// The door judges the SESSION, not the membership.
	test("SERVED: a member of a known organisation with none active", async () => {
		const t = await world();
		await t.run(async (ctx) => {
			await ctx.db.insert("orgMembership", {
				clerkOrgSlug: CLIENT,
				clerkOrgId: testClerkOrgId(CLIENT),
				clerkUserId: "user_newcomer",
				role: "member",
				createdAt: 1,
				updatedAt: 1,
			});
		});
		const id = await person(t).mutation(
			api.organizationRequests.requestOrganization,
			{ name: "Acme" },
		);
		expect(await rows(t)).toMatchObject([{ _id: id, status: "pending" }]);
	});

	test.each([
		["orgRole", { orgRole: "org:admin" }],
		["org_role", { org_role: "org:member" }],
		["organizationRole", { organizationRole: "org:member" }],
	])("REFUSED by raising: a role (%s) with no organisation ID", async (_claim, role) => {
		const t = await world();
		await refusedWith(
			t
				.withIdentity({ subject: "user_odd", ...role } as unknown as Ident)
				.mutation(api.organizationRequests.requestOrganization, {
					name: "Acme",
				}),
			"RBAC_DENIED",
			"no-verified-organisation",
		);
		expect(await rows(t)).toEqual([]);
	});

	test("a repeat updates the pending request, never adds a row", async () => {
		const t = await world();
		const first = await person(t).mutation(
			api.organizationRequests.requestOrganization,
			{ name: "Acme" },
		);
		const second = await person(t).mutation(
			api.organizationRequests.requestOrganization,
			{ name: "Acme Two" },
		);
		expect(second).toBe(first);
		const all = await rows(t);
		expect(all).toHaveLength(1);
		expect(all[0].requestedName).toBe("Acme Two");
	});

	test("after a refusal the person may ask again (a new row)", async () => {
		const t = await world();
		const first = await person(t).mutation(
			api.organizationRequests.requestOrganization,
			{ name: "Acme" },
		);
		await operatorAdmin(t).mutation(
			api.organizationRequests.decideOrganizationRequest,
			{ requestId: first, decision: { status: "refused" } },
		);
		const second = await person(t).mutation(
			api.organizationRequests.requestOrganization,
			{ name: "Acme" },
		);
		expect(second).not.toBe(first);
		expect(await rows(t)).toHaveLength(2);
	});

	test.each([
		"",
		"   ",
		"a",
		"x".repeat(81),
		"bad\nname",
	])("REFUSED name %j, nothing written", async (name) => {
		const t = await world();
		await expect(
			person(t).mutation(api.organizationRequests.requestOrganization, {
				name,
			}),
		).rejects.toThrow(/INVALID_ARGUMENT/);
		expect(await rows(t)).toEqual([]);
	});

	test("REFUSED anonymous", async () => {
		const t = await world();
		await refusedWith(
			t.mutation(api.organizationRequests.requestOrganization, {
				name: "Acme",
			}),
			"RBAC_DENIED",
			"no-verified-subject",
		);
		expect(await rows(t)).toEqual([]);
	});

	test("REFUSED fleet service account", async () => {
		const t = await world();
		await refusedWith(
			t
				.withIdentity(SERVICE_ACCOUNT)
				.mutation(api.organizationRequests.requestOrganization, {
					name: "Acme",
				}),
			"RBAC_DENIED",
			"principal-not-a-person",
		);
		expect(await rows(t)).toEqual([]);
	});

	test.each([
		[CLIENT, "org:member"],
		[CLIENT, "org:admin"],
		[OPERATOR, "org:admin"],
	])("REFUSED a caller of %s (%s): a session with an active organisation", async (org, role) => {
		const t = await world();
		await refusedWith(
			inOrg(t, org, role).mutation(
				api.organizationRequests.requestOrganization,
				{ name: "Acme" },
			),
			"RBAC_DENIED",
			"standing-not-allowed",
		);
		expect(await rows(t)).toEqual([]);
	});

	// A Clerk organisation the person created themselves, with no mapping row:
	// unusable here, so they may ask. It grants nothing.
	test.each([
		[
			"ID and slug",
			{ organizationSlug: "ghost-org", org_id: testClerkOrgId("ghost-org") },
		],
		["ID only", { org_id: testClerkOrgId("ghost-org") }],
	])("SERVED: a Clerk organisation with no mapping row (%s), and still no access", async (_what, claims) => {
		const t = await world();
		const who = t.withIdentity({
			subject: "user_self_made",
			orgRole: "org:admin",
			...claims,
		} as Ident);
		const id = await who.mutation(
			api.organizationRequests.requestOrganization,
			{ name: "Acme" },
		);
		expect(await rows(t)).toMatchObject([
			{ _id: id, requesterSubject: "user_self_made", status: "pending" },
		]);
		expect(
			await who.query(api.organizationRequests.getMyOrganizationRequest, {}),
		).toMatchObject({ status: "pending" });
		await expect(who.query(api.messages.listMessages, {})).rejects.toThrow(
			/RBAC_DENIED/,
		);
	});

	test("REFUSED a session in a mapped but INACTIVE organisation", async () => {
		const t = await world();
		await seedOrg(t, "dormant", "client", false);
		await expect(
			inOrg(t, "dormant", "org:admin").mutation(
				api.organizationRequests.requestOrganization,
				{ name: "Acme" },
			),
		).rejects.toThrow(/RBAC_DENIED/);
		expect(await rows(t)).toEqual([]);
	});

	test("REFUSED an organisation ID two mapping rows claim", async () => {
		const t = await world();
		await seedOrg(t, "twin", "client");
		await seedOrg(t, "twin", "client");
		await expect(
			inOrg(t, "twin", "org:admin").mutation(
				api.organizationRequests.requestOrganization,
				{ name: "Acme" },
			),
		).rejects.toThrow(/RBAC_DENIED/);
		expect(await rows(t)).toEqual([]);
	});

	const GHOST_ID = testClerkOrgId("ghost-org");
	test.each([
		[
			"a mapped ID beside an unmapped one",
			{ org_id: GHOST_ID, organizationId: testClerkOrgId(CLIENT) },
		],
		[
			"two different unmapped IDs",
			{ org_id: GHOST_ID, orgId: testClerkOrgId("other-ghost") },
		],
		["a slug with no ID", { organizationSlug: "ghost-org" }],
		["an ID that is not a Clerk organisation ID", { org_id: "ghost" }],
		["an empty ID", { org_id: "" }],
		["a non-string ID", { org_id: 42 }],
	])("REFUSED %s", async (_what, claims) => {
		const t = await world();
		await expect(
			t
				.withIdentity({ subject: "user_odd", ...claims } as unknown as Ident)
				.mutation(api.organizationRequests.requestOrganization, {
					name: "Acme",
				}),
		).rejects.toThrow(/RBAC_DENIED/);
		expect(await rows(t)).toEqual([]);
	});

	// Organisations are compared by permanent ID only: a slug claim decides
	// nothing beside an ID no mapping row carries.
	test.each([
		["a mapped organisation's slug", { organizationSlug: CLIENT }],
		["two different slugs", { organizationSlug: "a-ghost", org_slug: "b" }],
		["an empty slug", { organizationSlug: "" }],
	])("SERVED: an unmapped ID beside %s", async (_what, slugs) => {
		const t = await world();
		const id = await t
			.withIdentity({
				subject: "user_odd",
				org_id: GHOST_ID,
				...slugs,
			} as unknown as Ident)
			.mutation(api.organizationRequests.requestOrganization, {
				name: "Acme",
			});
		expect(await rows(t)).toMatchObject([{ _id: id, status: "pending" }]);
	});

	test("REFUSED fleet service account carrying an unmapped organisation", async () => {
		const t = await world();
		await refusedWith(
			t
				.withIdentity({ ...SERVICE_ACCOUNT, org_id: GHOST_ID } as Ident)
				.mutation(api.organizationRequests.requestOrganization, {
					name: "Acme",
				}),
			"RBAC_DENIED",
			"principal-not-a-person",
		);
		expect(await rows(t)).toEqual([]);
	});

	// `messages:listMessages` raises for a session with no active organisation.
	// (Subscribed reads such as `missions:list` answer that caller `[]`.)
	test("asking, and being pending, gives access to nothing", async () => {
		const t = await world();
		await expect(
			person(t).query(api.messages.listMessages, {}),
		).rejects.toThrow(/RBAC_DENIED/);
		await person(t).mutation(api.organizationRequests.requestOrganization, {
			name: "Acme",
		});
		await expect(
			person(t).query(api.messages.listMessages, {}),
		).rejects.toThrow(/RBAC_DENIED/);
		expect(
			await t.run(async (ctx) => ctx.db.query("client_org_mapping").collect()),
		).toHaveLength(2);
	});
});

describe("organizationRequests:getMyOrganizationRequest", () => {
	test("ABSENT is null; PRESENT is the caller's own, another person reads nothing of it", async () => {
		const t = await world();
		const get = api.organizationRequests.getMyOrganizationRequest;
		expect(await person(t).query(get, {})).toBeNull();
		await person(t).mutation(api.organizationRequests.requestOrganization, {
			name: "Acme",
		});
		const mine = await person(t).query(get, {});
		expect(mine).toMatchObject({ requestedName: "Acme", status: "pending" });
		expect(mine).not.toHaveProperty("requesterSubject");
		expect(mine).not.toHaveProperty("decidedBy");
		expect(await person(t, "user_other").query(get, {})).toBeNull();
		expect(await inOrg(t, CLIENT, "org:admin").query(get, {})).toBeNull();
		expect(await operatorAdmin(t).query(get, {})).toBeNull();
	});

	test("REFUSED anonymous and fleet service account, by raising", async () => {
		const t = await world();
		const get = api.organizationRequests.getMyOrganizationRequest;
		await refusedWith(t.query(get, {}), "RBAC_DENIED", "no-verified-subject");
		await refusedWith(
			t.withIdentity(SERVICE_ACCOUNT).query(get, {}),
			"RBAC_DENIED",
			"principal-not-a-person",
		);
	});
});

describe("organizationRequests:listOrganizationRequests", () => {
	const list = api.organizationRequests.listOrganizationRequests;

	test("the queue is oldest first", async () => {
		const t = await world();
		for (const [sub, name] of [
			["user_first", "First Co"],
			["user_second", "Second Co"],
			["user_third", "Third Co"],
		]) {
			await person(t, sub).mutation(
				api.organizationRequests.requestOrganization,
				{ name },
			);
		}
		const served = await operatorAdmin(t).query(list, {});
		if (!Array.isArray(served)) throw new Error("expected a served array");
		expect(served.map((r) => r.requestedName)).toEqual([
			"First Co",
			"Second Co",
			"Third Co",
		]);
	});

	test("operator admin: a bare array, pending by default, absence is []", async () => {
		const t = await world();
		expect(await operatorAdmin(t).query(list, {})).toEqual([]);
		await person(t).mutation(api.organizationRequests.requestOrganization, {
			name: "Acme",
		});
		expect(await operatorAdmin(t).query(list, {})).toMatchObject([
			{
				requesterSubject: "user_newcomer",
				requestedName: "Acme",
				status: "pending",
			},
		]);
		expect(await operatorAdmin(t).query(list, { status: "refused" })).toEqual(
			[],
		);
	});

	test.each(
		NOT_OPERATOR_ADMIN,
	)("REFUSED %s: the typed envelope, never the rows and never a bare []", async (_who, as) => {
		const t = await world();
		await person(t, "user_secret").mutation(
			api.organizationRequests.requestOrganization,
			{ name: "Secret Co" },
		);
		expect(await as(t).query(list, {})).toEqual({
			refused: true,
			items: [],
		});
	});

	test("REFUSED anonymous by raising", async () => {
		const t = await world();
		await refusedWith(t.query(list, {}), "RBAC_DENIED", "no-verified-subject");
	});
});

describe("organizationRequests:decideOrganizationRequest", () => {
	const decide = api.organizationRequests.decideOrganizationRequest;

	async function pending() {
		const t = await world();
		const requestId = await person(t).mutation(
			api.organizationRequests.requestOrganization,
			{ name: "Acme" },
		);
		return { t, requestId };
	}

	test("approval records org ID and slug from the active mapping; a second decision is refused", async () => {
		const { t, requestId } = await pending();
		await seedOrg(t, "acme", "client");
		await operatorAdmin(t).mutation(decide, {
			requestId,
			decision: { status: "approved", clerkOrgId: testClerkOrgId("acme") },
		});
		const [row] = await rows(t);
		expect(row).toMatchObject({
			status: "approved",
			clerkOrgId: testClerkOrgId("acme"),
			slug: "acme",
			decidedBy: "user_op_admin",
		});
		expect(row.decidedAt).toBeTypeOf("number");
		await refusedWith(
			operatorAdmin(t).mutation(decide, {
				requestId,
				decision: { status: "refused" },
			}),
			"INVALID_TRANSITION",
			"already-decided",
		);
		expect((await rows(t))[0].status).toBe("approved");
		// The approval itself grants the person nothing.
		await expect(
			person(t).query(api.messages.listMessages, {}),
		).rejects.toThrow(/RBAC_DENIED/);
	});

	test("REFUSED approval of an organisation that is not provisioned", async () => {
		const { t, requestId } = await pending();
		await refusedWith(
			operatorAdmin(t).mutation(decide, {
				requestId,
				decision: { status: "approved", clerkOrgId: testClerkOrgId("nope") },
			}),
			"ORG_MAPPING_NOT_FOUND",
			"organisation-not-provisioned",
		);
		expect((await rows(t))[0].status).toBe("pending");
	});

	test("REFUSED approval of an inactive mapping", async () => {
		const { t, requestId } = await pending();
		await seedOrg(t, "dormant", "client", false);
		await refusedWith(
			operatorAdmin(t).mutation(decide, {
				requestId,
				decision: {
					status: "approved",
					clerkOrgId: testClerkOrgId("dormant"),
				},
			}),
			"ORG_MAPPING_INACTIVE",
			"organisation-inactive",
		);
		expect((await rows(t))[0].status).toBe("pending");
	});

	test("refusal stores a trimmed short reason; a too long one is refused", async () => {
		const { t, requestId } = await pending();
		await expect(
			operatorAdmin(t).mutation(decide, {
				requestId,
				decision: { status: "refused", reason: "x".repeat(501) },
			}),
		).rejects.toThrow(/REASON_TOO_LONG/);
		await operatorAdmin(t).mutation(decide, {
			requestId,
			decision: { status: "refused", reason: "  Duplicate.  " },
		});
		expect((await rows(t))[0]).toMatchObject({
			status: "refused",
			refusalReason: "Duplicate.",
		});
		expect(
			await person(t).query(
				api.organizationRequests.getMyOrganizationRequest,
				{},
			),
		).toMatchObject({ status: "refused", refusalReason: "Duplicate." });
	});

	test.each(
		NOT_OPERATOR_ADMIN,
	)("REFUSED %s, row unchanged", async (_who, as) => {
		const { t, requestId } = await pending();
		await expect(
			as(t).mutation(decide, { requestId, decision: { status: "refused" } }),
		).rejects.toThrow(/RBAC_DENIED/);
		expect((await rows(t))[0].status).toBe("pending");
	});

	test("REFUSED anonymous", async () => {
		const { t, requestId } = await pending();
		await refusedWith(
			t.mutation(decide, { requestId, decision: { status: "refused" } }),
			"RBAC_DENIED",
			"no-verified-subject",
		);
		expect((await rows(t))[0].status).toBe("pending");
	});
});

describe("organizationRequests:deleteOrganizationRequest", () => {
	const erase = api.organizationRequests.deleteOrganizationRequest;

	async function two() {
		const t = await world();
		const ask = (sub: string) =>
			person(t, sub).mutation(api.organizationRequests.requestOrganization, {
				name: "Acme",
			});
		const requestId = await ask("user_a");
		const other = await ask("user_b");
		return { t, requestId, other };
	}

	test("SERVED: the operator admin deletes that one row and nothing else", async () => {
		const { t, requestId, other } = await two();
		await seedOrg(t, "acme", "client");
		await operatorAdmin(t).mutation(
			api.organizationRequests.decideOrganizationRequest,
			{
				requestId,
				decision: {
					status: "approved",
					clerkOrgId: testClerkOrgId("acme"),
				},
			},
		);
		const mappings = () =>
			t.run(async (ctx) => ctx.db.query("client_org_mapping").collect());
		const before = await mappings();
		await operatorAdmin(t).mutation(erase, { requestId });
		expect((await rows(t)).map((r) => r._id)).toEqual([other]);
		expect(await mappings()).toEqual(before);
	});

	test("an absent row is told apart from a refusal", async () => {
		const { t, requestId } = await two();
		await operatorAdmin(t).mutation(erase, { requestId });
		const again = operatorAdmin(t).mutation(erase, { requestId });
		await refusedWith(again, "INVALID_TARGET", "request-not-found");
		await expect(again).rejects.not.toThrow(/RBAC_DENIED/);
		expect(await rows(t)).toHaveLength(1);
	});

	test.each(
		NOT_OPERATOR_ADMIN,
	)("REFUSED %s: row kept, and an absent row reads the same", async (_who, as) => {
		const { t, requestId, other } = await two();
		await expect(as(t).mutation(erase, { requestId })).rejects.toThrow(
			/RBAC_DENIED/,
		);
		expect(await rows(t)).toHaveLength(2);
		await operatorAdmin(t).mutation(erase, { requestId: other });
		await expect(as(t).mutation(erase, { requestId: other })).rejects.toThrow(
			/RBAC_DENIED/,
		);
	});

	test("REFUSED anonymous", async () => {
		const { t, requestId } = await two();
		await refusedWith(
			t.mutation(erase, { requestId }),
			"RBAC_DENIED",
			"no-verified-subject",
		);
		expect(await rows(t)).toHaveLength(2);
	});
});

describe("organizationRequests:getProvisioningState", () => {
	const get = api.organizationRequests.getProvisioningState;
	const ACME_ID = testClerkOrgId("acme");

	test("operator admin: none, active and inactive, and nothing else about the organisation", async () => {
		const t = await world();
		const ask = (clerkOrgId: string) =>
			operatorAdmin(t).query(get, { clerkOrgId });
		expect(await ask(ACME_ID)).toEqual({ state: "none" });
		await seedOrg(t, "acme", "client");
		expect(await ask(ACME_ID)).toEqual({ state: "active" });
		await seedOrg(t, "dormant", "client", false);
		expect(await ask(testClerkOrgId("dormant"))).toEqual({
			state: "inactive",
		});
		// By the permanent ID only: a slug is not a key.
		expect(await ask("acme")).toEqual({ state: "none" });
	});

	test.each(
		NOT_OPERATOR_ADMIN,
	)("REFUSED %s: typed, never a state", async (_who, as) => {
		const t = await world();
		await seedOrg(t, "acme", "client");
		expect(await as(t).query(get, { clerkOrgId: ACME_ID })).toEqual({
			refused: true,
		});
	});

	test("REFUSED anonymous by raising", async () => {
		const t = await world();
		await refusedWith(
			t.query(get, { clerkOrgId: ACME_ID }),
			"RBAC_DENIED",
			"no-verified-subject",
		);
	});
});

// Retention: a decided request is deleted 30 days after the decision, an
// undecided one 90 days after it was made; both durations are settings.
describe("organizationRequests retention", () => {
	const DAY = 86_400_000;
	const T0 = Date.UTC(2027, 0, 1);
	const DECIDED = "ORGANISATION_REQUEST_DECIDED_RETENTION_DAYS";
	const UNDECIDED = "ORGANISATION_REQUEST_UNDECIDED_RETENTION_DAYS";

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(T0);
		delete process.env[DECIDED];
		delete process.env[UNDECIDED];
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		delete process.env[DECIDED];
		delete process.env[UNDECIDED];
	});

	const ask = (t: T, sub = "user_newcomer", name = "Acme") =>
		person(t, sub).mutation(api.organizationRequests.requestOrganization, {
			name,
		});
	const purge = (t: T) =>
		t.mutation(
			internal.organizationRequests.purgeExpiredOrganizationRequests,
			{},
		);
	/** The number of rows left after a purge run at `at`. */
	const leftAt = async (t: T, at: number) => {
		vi.setSystemTime(at);
		await purge(t);
		return (await rows(t)).length;
	};
	const refuse = (t: T, requestId: Awaited<ReturnType<typeof ask>>) =>
		operatorAdmin(t).mutation(
			api.organizationRequests.decideOrganizationRequest,
			{ requestId, decision: { status: "refused" } },
		);

	test("pending: kept just before 90 days, deleted just after", async () => {
		const t = await world();
		await ask(t);
		expect(await leftAt(t, T0 + 90 * DAY - 1)).toBe(1);
		expect(await leftAt(t, T0 + 90 * DAY + 1)).toBe(0);
	});

	test("an edit of a pending request keeps its original date", async () => {
		const t = await world();
		await ask(t);
		vi.setSystemTime(T0 + 80 * DAY);
		await ask(t, "user_newcomer", "Acme Two");
		expect((await rows(t))[0].createdAt).toBe(T0);
		expect(await leftAt(t, T0 + 90 * DAY + 1)).toBe(0);
	});

	test("decided: 30 days from the decision, not from the request", async () => {
		const t = await world();
		const id = await ask(t);
		vi.setSystemTime(T0 + 80 * DAY);
		await refuse(t, id);
		expect(await leftAt(t, T0 + 90 * DAY + 1)).toBe(1);
		expect(await leftAt(t, T0 + 110 * DAY - 1)).toBe(1);
		expect(await leftAt(t, T0 + 110 * DAY + 1)).toBe(0);
	});

	test("approved: the request is deleted, the organisation is untouched", async () => {
		const t = await world();
		const id = await ask(t);
		await seedOrg(t, "acme", "client");
		await operatorAdmin(t).mutation(
			api.organizationRequests.decideOrganizationRequest,
			{
				requestId: id,
				decision: {
					status: "approved",
					clerkOrgId: testClerkOrgId("acme"),
				},
			},
		);
		const mappings = () =>
			t.run(async (ctx) => ctx.db.query("client_org_mapping").collect());
		const before = await mappings();
		expect(await leftAt(t, T0 + 30 * DAY - 1)).toBe(1);
		expect(await leftAt(t, T0 + 30 * DAY + 1)).toBe(0);
		expect(await mappings()).toEqual(before);
	});

	test("a full batch re-schedules itself until the backlog is gone", async () => {
		const t = await world();
		await t.run(async (ctx) => {
			for (let n = 0; n < 250; n++)
				await ctx.db.insert("organization_requests", {
					requesterSubject: `user_${n}`,
					requestedName: "Old",
					status: "pending",
					createdAt: T0 - 100 * DAY,
					expiresAt: T0 - 10 * DAY,
				});
		});
		expect(await purge(t)).toEqual({ deleted: 100, rescheduled: true });
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		expect(await rows(t)).toHaveLength(0);
	});

	test("the settings are read", async () => {
		process.env[UNDECIDED] = "10";
		process.env[DECIDED] = "2";
		const t = await world();
		await ask(t, "user_a");
		await refuse(t, await ask(t, "user_b"));
		expect(await leftAt(t, T0 + 2 * DAY + 1)).toBe(1);
		expect(await leftAt(t, T0 + 10 * DAY - 1)).toBe(1);
		expect(await leftAt(t, T0 + 10 * DAY + 1)).toBe(0);
	});

	test.each([
		"0",
		"-5",
		"thirty",
		"30d",
		"Infinity",
	])("a bad setting (%s) is the ruled duration, and is logged", async (raw) => {
		process.env[UNDECIDED] = raw;
		process.env[DECIDED] = raw;
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const t = await world();
		await ask(t, "user_a");
		await refuse(t, await ask(t, "user_b"));
		expect(warn.mock.calls.join()).toContain(UNDECIDED);
		expect(warn.mock.calls.join()).toContain(DECIDED);
		expect(await leftAt(t, T0 + 30 * DAY - 1)).toBe(2);
		expect(await leftAt(t, T0 + 30 * DAY + 1)).toBe(1);
		expect(await leftAt(t, T0 + 90 * DAY - 1)).toBe(1);
		expect(await leftAt(t, T0 + 90 * DAY + 1)).toBe(0);
	});
});

// The set-up door records the organisation's permanent ID on the request it
// serves; the decision door reads it.
describe("organizationRequests: a request whose organisation is set up", () => {
	const decide = api.organizationRequests.decideOrganizationRequest;
	const mine = api.organizationRequests.getMyOrganizationRequest;
	const ACME_ID = testClerkOrgId("acme");

	async function setUp() {
		const t = await world();
		const requestId = await person(t).mutation(
			api.organizationRequests.requestOrganization,
			{ name: "Acme" },
		);
		await operatorAdmin(t).mutation(api.oauth.provisionOrganization, {
			clerkOrgSlug: "acme",
			clerkOrgId: ACME_ID,
			displayName: "Acme",
			orchestrators: [{ name: "acme-lead" }],
			organizationRequestId: requestId,
		});
		return { t, requestId };
	}

	const editAcme = (t: T, change: "deactivate" | "delete") =>
		t.run(async (ctx) => {
			const mapping = await ctx.db
				.query("client_org_mapping")
				.withIndex("by_clerk_org_id", (q) => q.eq("clerkOrgId", ACME_ID))
				.unique();
			if (mapping === null) throw new Error("no mapping to edit");
			if (change === "delete") await ctx.db.delete(mapping._id);
			else await ctx.db.patch(mapping._id, { isActive: false });
		});

	test.each([
		"active",
		"inactive",
	])("REFUSED refusal once the organisation is set up (%s mapping), row unchanged", async (state) => {
		const { t, requestId } = await setUp();
		if (state === "inactive") await editAcme(t, "deactivate");
		const before = await rows(t);
		await refusedWith(
			operatorAdmin(t).mutation(decide, {
				requestId,
				decision: { status: "refused", reason: "No." },
			}),
			"INVALID_TRANSITION",
			"organisation-already-provisioned",
		);
		expect(await rows(t)).toEqual(before);
	});

	test("REFUSED refusal while two mapping rows hold the recorded ID", async () => {
		const { t, requestId } = await setUp();
		await seedOrg(t, "acme", "client");
		await refusedWith(
			operatorAdmin(t).mutation(decide, {
				requestId,
				decision: { status: "refused" },
			}),
			"INVALID_TRANSITION",
			"organisation-already-provisioned",
		);
		expect((await rows(t))[0].status).toBe("pending");
	});

	test("SERVED refusal when no mapping holds the recorded ID", async () => {
		const { t, requestId } = await setUp();
		await editAcme(t, "delete");
		await operatorAdmin(t).mutation(decide, {
			requestId,
			decision: { status: "refused" },
		});
		expect((await rows(t))[0].status).toBe("refused");
		expect(await person(t).query(mine, {})).not.toHaveProperty("clerkOrgId");
	});

	test("REFUSED approval with another organisation than the recorded one; the recorded one is approved", async () => {
		const { t, requestId } = await setUp();
		const before = await rows(t);
		await refusedWith(
			operatorAdmin(t).mutation(decide, {
				requestId,
				decision: { status: "approved", clerkOrgId: testClerkOrgId(CLIENT) },
			}),
			"INVALID_TRANSITION",
			"organisation-id-conflict",
		);
		expect(await rows(t)).toEqual(before);
		await operatorAdmin(t).mutation(decide, {
			requestId,
			decision: { status: "approved", clerkOrgId: ACME_ID },
		});
		expect(await person(t).query(mine, {})).toMatchObject({
			status: "approved",
			clerkOrgId: ACME_ID,
		});
	});

	test("the requester sees no ID while pending; the operator's list does", async () => {
		const { t } = await setUp();
		const own = await person(t).query(mine, {});
		expect(own).toMatchObject({ status: "pending" });
		expect(own).not.toHaveProperty("clerkOrgId");
		expect(
			await operatorAdmin(t).query(
				api.organizationRequests.listOrganizationRequests,
				{},
			),
		).toMatchObject([{ status: "pending", clerkOrgId: ACME_ID }]);
	});
});
