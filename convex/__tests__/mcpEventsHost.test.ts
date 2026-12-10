/// <reference types="vite/client" />
// allow-missing-refs: new file
//
// VantagePeers Cloud + Self-host, task k1764xw6f0gt278k1ew4r1nqcn8fjach (MCP-DIST
// E1) slice 3: the HOST side of the shared MCP Events component. The component
// (packages/mcp-events) never resolves identity; convex/mcpEvents.ts does, from
// the VERIFIED caller, and hands it (principal, tenant). This suite runs the four
// public doors through the real component, under identities that are NOT the
// fleet bypass, and pins:
//
//   ANONYMOUS   no credential at all is RAISED at (RBAC_DENIED naming the door),
//               never served an empty page;
//   IDENTITY    principal and tenant come from the verified caller: an argument
//               that says who the caller is is not accepted at all;
//   ISOLATION   two principals, two tenants, BOTH directions: each holds its own
//               subscription and receives its own events, and neither can end or
//               read the other's;
//   SEAT        the service account carrying the transport's claims is judged
//               by the verified agent, never by the organisation alone;
//   DEFAULT     an event with no host rule is refused (deny by default);
//   DELIVERY    the delivery-time authorize re-decides from live rows.

import { ConvexError, type Value } from "convex/values";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import componentSchema from "../../packages/mcp-events/src/component/schema";
import { api, components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { normalizeOrchestratorId } from "../_helpers/normalizeOrchestratorId";
import {
	registerEventRule,
	unregisterEventRule,
} from "../lib/mcpEventsAuthorize";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("search"),
	),
);
const componentModules = import.meta.glob(
	"../../packages/mcp-events/src/component/**/*.ts",
);

const createT = () => {
	const t = convexTest(schema, modules);
	t.registerComponent("mcpEvents", componentSchema as never, componentModules as never);
	return t;
};
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];

const NOW = 1_800_000_000_000;
const A_SLUG = "ev-a";
const B_SLUG = "ev-b";
const A_ID = testClerkOrgId(A_SLUG);
const B_ID = testClerkOrgId(B_SLUG);
const SERVICE = "test-service-account-user-id";
const EVENT = "evt.host";
const NO_RULE_EVENT = "evt.norule";
const URL_1 = "https://hooks.example.com/one";
const SECRET = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const ARGS = JSON.stringify({ project: "p1" });

const asMember = (t: T, slug: string, orgId: string, subject: string) =>
	t.withIdentity({
		subject,
		organizationSlug: slug,
		org_id: orgId,
		org_role: "org:editor",
	} as Identity);
const asService = (t: T) => t.withIdentity({ subject: SERVICE } as Identity);

// biome-ignore lint/suspicious/noExplicitAny: the component's own functions are reached by path in a test
const comp = (components as any).mcpEvents;

async function world() {
	const t = createT();
	const ids: Record<string, Id<"agents">> = {};
	await t.run(async (ctx) => {
		const agent = (orgSlug: string, clerkOrgId: string, name: string) =>
			ctx.db.insert("agents", {
				orgSlug,
				clerkOrgId,
				name,
				normalizedName: normalizeOrchestratorId(name),
				isActive: true,
				createdAt: NOW,
			});
		ids.a1 = await agent(A_SLUG, A_ID, "seat-a1");
		ids.a2 = await agent(A_SLUG, A_ID, "seat-a2");
		ids.b1 = await agent(B_SLUG, B_ID, "seat-b1");
		const mapping = (
			slug: string,
			orgId: string,
			agentIds: Id<"agents">[],
		) =>
			ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: orgId,
				allowedOrchestrators: [],
				allowedAgentIds: agentIds,
				scopes: ["view-own-tasks"],
				displayName: slug,
				isActive: true,
				createdAt: NOW,
			});
		await mapping(A_SLUG, A_ID, [ids.a1, ids.a2]);
		await mapping(B_SLUG, B_ID, [ids.b1]);
		for (const name of [EVENT, NO_RULE_EVENT]) {
			await ctx.runMutation(comp.descriptors.upsertDescriptor, {
				name,
				description: `descriptor of ${name}`,
				delivery: ["webhook", "poll"],
				inputSchemaJson: JSON.stringify({ type: "object" }),
				payloadSchemaJson: JSON.stringify({ type: "object" }),
				replay: true,
				hostVisibility: [],
			});
		}
	});
	return { t, ids };
}

beforeAll(() => {
	registerEventRule(EVENT, () => true);
	unregisterEventRule(NO_RULE_EVENT);
});
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
});
afterEach(() => {
	vi.useRealTimers();
});

const subArgs = (over: Record<string, unknown> = {}) => ({
	url: URL_1,
	eventName: EVENT,
	argumentsJson: ARGS,
	secret: SECRET,
	...over,
});
const keyArgs = (over: Record<string, unknown> = {}) => ({
	url: URL_1,
	eventName: EVENT,
	argumentsJson: ARGS,
	...over,
});
const pollArgs = (over: Record<string, unknown> = {}) => ({
	eventName: EVENT,
	argumentsJson: ARGS,
	nowMs: NOW,
	...over,
});

/** convex-test hands a structured ConvexError payload back as JSON text. */
function structured(e: ConvexError<Value>): { kind: string; code: number } {
	let d: unknown = e.data;
	// The text may be encoded more than once on its way out of the component.
	while (typeof d === "string") d = JSON.parse(d);
	return d as { kind: string; code: number };
}

async function refusal(run: () => Promise<unknown>): Promise<ConvexError<Value>> {
	try {
		await run();
	} catch (e) {
		expect(e).toBeInstanceOf(ConvexError);
		return e as ConvexError<Value>;
	}
	throw new Error("expected a refusal, got a success");
}

async function emitFor(t: T, tenant: string, upstreamId: string) {
	await t.run((ctx) =>
		ctx.runMutation(comp.emit.emit, {
			tenant,
			eventName: EVENT,
			upstreamId,
			dataJson: JSON.stringify({ n: upstreamId }),
			scopeArgsJson: ARGS,
		}),
	);
}

const stored = (t: T, principal: string, over: Record<string, unknown> = {}) =>
	t.run((ctx) =>
		ctx.runQuery(comp.subscriptions.getSubscription, {
			principal,
			url: URL_1,
			eventName: EVENT,
			argumentsJson: ARGS,
			...over,
		}),
	);

describe("ANONYMOUS: no credential is refused at every door, naming the door", () => {
	test("listEvents, subscribe, unsubscribe and poll raise RBAC_DENIED", async () => {
		const { t } = await world();
		const doors: Array<[string, () => Promise<unknown>]> = [
			[
				"mcpEvents:listEvents",
				() => t.query(api.mcpEvents.listEvents, { paginationOpts: { numItems: 5, cursor: null } }),
			],
			["mcpEvents:subscribe", () => t.mutation(api.mcpEvents.subscribe, subArgs())],
			["mcpEvents:unsubscribe", () => t.mutation(api.mcpEvents.unsubscribe, keyArgs())],
			["mcpEvents:poll", () => t.query(api.mcpEvents.poll, pollArgs())],
		];
		for (const [door, run] of doors) {
			const e = await refusal(run);
			expect(String(e.data), door).toContain("RBAC_DENIED");
			expect(String(e.data), door).toContain(door);
		}
	});
});

describe("IDENTITY: principal and tenant come from the verified caller", () => {
	test("a member subscribes as user:<its subject> in its own tenant", async () => {
		const { t } = await world();
		const a = asMember(t, A_SLUG, A_ID, "user-a");
		const r = await a.mutation(api.mcpEvents.subscribe, subArgs());
		expect(r.created).toBe(true);
		expect(await stored(t, "user:user-a")).not.toBeNull();
		expect(await stored(t, "user:user-b")).toBeNull();
	});

	test("an argument that names the principal or the tenant is not accepted at all", async () => {
		const { t } = await world();
		const a = asMember(t, A_SLUG, A_ID, "user-a");
		await expect(
			a.mutation(api.mcpEvents.subscribe, subArgs({ principal: "user:victim" })),
		).rejects.toThrow();
		await expect(
			a.mutation(api.mcpEvents.subscribe, subArgs({ tenant: B_ID })),
		).rejects.toThrow();
		expect(await stored(t, "user:victim")).toBeNull();
	});

	test("the claimless service account is refused at every door (R-54), the catalogue included; with a verified organisation it reads the catalogue", async () => {
		const { t } = await world();
		const m = asService(t);
		const e = await refusal(() => m.mutation(api.mcpEvents.subscribe, subArgs()));
		expect(String(e.data)).toContain("RBAC_DENIED");
		expect(String(e.data)).toContain("verified-claim-required");
		const listed = await refusal(() =>
			m.query(api.mcpEvents.listEvents, {
				paginationOpts: { numItems: 10, cursor: null },
			}),
		);
		expect(String(listed.data)).toContain("verified-claim-required");
		const page = await m.query(api.mcpEvents.listEvents, {
			paginationOpts: { numItems: 10, cursor: null },
			verifiedOrg: { orgSlug: A_SLUG, orgId: A_ID },
		});
		expect(page.page.map((d) => d.name).sort()).toEqual([EVENT, NO_RULE_EVENT].sort());
	});

	test("a verified organisation alone gives the service account a tenant but no principal: refused at subscribe", async () => {
		const { t } = await world();
		const m = asService(t);
		const e = await refusal(() =>
			m.mutation(api.mcpEvents.subscribe, {
				...subArgs(),
				verifiedOrg: { orgSlug: A_SLUG, orgId: A_ID },
			}),
		);
		expect(String(e.data)).toContain("principal-required");
	});
});

describe("CLAIM GUARD: the claimless service account is refused at each of the four doors", () => {
	const doorCalls = (m: ReturnType<typeof asService>) =>
		[
			[
				"mcpEvents:listEvents",
				() => m.query(api.mcpEvents.listEvents, { paginationOpts: { numItems: 5, cursor: null } }),
			],
			["mcpEvents:subscribe", () => m.mutation(api.mcpEvents.subscribe, subArgs())],
			["mcpEvents:unsubscribe", () => m.mutation(api.mcpEvents.unsubscribe, keyArgs())],
			["mcpEvents:poll", () => m.query(api.mcpEvents.poll, pollArgs())],
		] as const;

	for (const door of [
		"mcpEvents:listEvents",
		"mcpEvents:subscribe",
		"mcpEvents:unsubscribe",
		"mcpEvents:poll",
	]) {
		test(`${door}: RBAC_DENIED verified-claim-required, naming the door`, async () => {
			const { t } = await world();
			const call = doorCalls(asService(t)).find(([name]) => name === door);
			if (call === undefined) throw new Error(`no call for ${door}`);
			const e = await refusal(call[1]);
			const data = String(e.data);
			expect(data).toContain("RBAC_DENIED");
			expect(data).toContain(door);
			expect(data).toContain("verified-claim-required");
		});
	}
});

describe("NO TENANT: a resolved scope with no permanent organisation ID is refused", () => {
	// Reached through the doors: a mapping row whose clerkOrgId is not filled yet
	// (expand phase) is resolved by its slug and carries a verified organisation
	// claim, so the claim guard passes and only the no-tenant refusal stands.
	test("a service account claiming an organisation whose mapping has no clerkOrgId is refused at subscribe and poll", async () => {
		const { t } = await world();
		await t.run((ctx) =>
			ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: "ev-c",
				allowedOrchestrators: [],
				allowedAgentIds: [],
				scopes: ["view-own-tasks"],
				displayName: "ev-c",
				isActive: true,
				createdAt: NOW,
			}),
		);
		const m = asService(t);
		const claim = { verifiedOrg: { orgSlug: "ev-c" } };
		const sub = await refusal(() =>
			m.mutation(api.mcpEvents.subscribe, { ...subArgs(), ...claim }),
		);
		expect(String(sub.data)).toContain("no-tenant");
		const polled = await refusal(() =>
			m.query(api.mcpEvents.poll, { ...pollArgs(), ...claim }),
		);
		expect(String(polled.data)).toContain("no-tenant");
	});
});

describe("ISOLATION: two principals, two tenants, both directions", () => {
	test("each holds its own subscription; neither ends or reads the other's", async () => {
		const { t } = await world();
		const a = asMember(t, A_SLUG, A_ID, "user-a");
		const b = asMember(t, B_SLUG, B_ID, "user-b");
		const ra = await a.mutation(api.mcpEvents.subscribe, subArgs());
		const rb = await b.mutation(api.mcpEvents.subscribe, subArgs());
		expect(ra.id).not.toBe(rb.id);

		// The same key from two principals is two rows.
		const bEndsOwn = await b.mutation(api.mcpEvents.unsubscribe, keyArgs());
		expect(bEndsOwn.removed).toBe(true); // the id derives from the caller: B ends B's row, not A's
		expect((await stored(t, "user:user-a"))?.active).toBe(true);
		expect((await stored(t, "user:user-b"))?.active).toBe(false);
		const aEnds = await a.mutation(api.mcpEvents.unsubscribe, keyArgs());
		expect(aEnds.removed).toBe(true);
		expect((await stored(t, "user:user-a"))?.active).toBe(false);
		// A second end finds nothing: not an error, and not another principal's row.
		expect((await b.mutation(api.mcpEvents.unsubscribe, keyArgs())).removed).toBe(false);
	});

	test("each receives its own tenant's events and never the other's", async () => {
		const { t } = await world();
		const a = asMember(t, A_SLUG, A_ID, "user-a");
		const b = asMember(t, B_SLUG, B_ID, "user-b");
		const startA = (await a.query(api.mcpEvents.poll, pollArgs())).cursor;
		const startB = (await b.query(api.mcpEvents.poll, pollArgs())).cursor;
		expect(startA).not.toBeNull();
		expect(startB).not.toBeNull();

		await emitFor(t, A_ID, "up_a");
		const gotA = await a.query(api.mcpEvents.poll, pollArgs({ cursor: startA }));
		expect(gotA.events.map((e) => JSON.parse(e.dataJson).n)).toEqual(["up_a"]);
		const seenByB = await b.query(api.mcpEvents.poll, pollArgs({ cursor: startB }));
		expect(seenByB.events).toEqual([]);

		await emitFor(t, B_ID, "up_b");
		const gotB = await b.query(api.mcpEvents.poll, pollArgs({ cursor: startB }));
		expect(gotB.events.map((e) => JSON.parse(e.dataJson).n)).toEqual(["up_b"]);
		const againA = await a.query(api.mcpEvents.poll, pollArgs({ cursor: startA }));
		expect(againA.events.map((e) => JSON.parse(e.dataJson).n)).toEqual(["up_a"]);
	});
});

describe("SEAT: the service account with the transport's claims is judged by the verified agent", () => {
	const seat = (t: T, orgId: string, slug: string) => (agentId?: Id<"agents">) => ({
		__actingOrg: orgId,
		verifiedOrg: { orgSlug: slug, orgId },
		...(agentId !== undefined ? { verifiedActor: { agentId, orgSlug: slug } } : {}),
	});

	test("a seat subscribes as agent:<its verified id>; a sibling agent of the same org cannot end it", async () => {
		const { t, ids } = await world();
		const m = asService(t);
		const claimA = seat(t, A_ID, A_SLUG);
		const r = await m.mutation(api.mcpEvents.subscribe, { ...subArgs(), ...claimA(ids.a1) });
		expect(r.created).toBe(true);
		expect(await stored(t, `agent:${ids.a1}`)).not.toBeNull();

		const sibling = await m.mutation(api.mcpEvents.unsubscribe, { ...keyArgs(), ...claimA(ids.a2) });
		expect(sibling.removed).toBe(false);
		expect((await stored(t, `agent:${ids.a1}`))?.active).toBe(true);
		const own = await m.mutation(api.mcpEvents.unsubscribe, { ...keyArgs(), ...claimA(ids.a1) });
		expect(own.removed).toBe(true);
	});

	test("a seat that carries no agent proof is refused (principal-required), not served as the org", async () => {
		const { t } = await world();
		const e = await refusal(() =>
			asService(t).mutation(api.mcpEvents.subscribe, { ...subArgs(), ...seat(t, A_ID, A_SLUG)() }),
		);
		expect(String(e.data)).toContain("principal-required");
	});

	test("an agent of ANOTHER organisation is refused under this organisation's acting claim", async () => {
		const { t, ids } = await world();
		await expect(
			asService(t).mutation(api.mcpEvents.subscribe, {
				...subArgs(),
				...seat(t, A_ID, A_SLUG)(ids.b1),
			}),
		).rejects.toThrow();
		expect(await stored(t, `agent:${ids.b1}`)).toBeNull();
	});

	test("a member cannot present the transport's claims (believed from the service account only)", async () => {
		const { t, ids } = await world();
		const a = asMember(t, A_SLUG, A_ID, "user-a");
		await expect(
			a.mutation(api.mcpEvents.subscribe, {
				...subArgs(),
				verifiedActor: { agentId: ids.a1, orgSlug: A_SLUG },
			}),
		).rejects.toThrow();
	});
});

describe("DEFAULT: an event with no host rule is refused", () => {
	test("subscribe to a described event with no rule is Forbidden; an unknown event is NotFound", async () => {
		const { t } = await world();
		const a = asMember(t, A_SLUG, A_ID, "user-a");
		const forbidden = await refusal(() =>
			a.mutation(api.mcpEvents.subscribe, subArgs({ eventName: NO_RULE_EVENT })),
		);
		expect(structured(forbidden)).toMatchObject({ kind: "Forbidden", code: -32024 });
		const missing = await refusal(() =>
			a.mutation(api.mcpEvents.subscribe, subArgs({ eventName: "evt.unknown" })),
		);
		expect(structured(missing)).toMatchObject({ kind: "NotFound", code: -32023 });
	});
});

describe("DELIVERY: the delivery-time authorize re-decides from live rows", () => {
	const req = (principal: string, tenant: string) => ({
		principal,
		tenant,
		eventName: EVENT,
		argumentsJson: ARGS,
	});

	test("an agent of the tenant is admitted; the same agent under another tenant is not", async () => {
		const { t, ids } = await world();
		expect(await t.query(internal.mcpEvents.authorizeDelivery, req(`agent:${ids.a1}`, A_ID))).toBe(true);
		expect(await t.query(internal.mcpEvents.authorizeDelivery, req(`agent:${ids.a1}`, B_ID))).toBe(false);
		expect(await t.query(internal.mcpEvents.authorizeDelivery, req(`agent:${ids.b1}`, A_ID))).toBe(false);
	});

	test("a deactivated agent, a deactivated organisation and an event with no rule are refused", async () => {
		const { t, ids } = await world();
		const principal = `agent:${ids.a1}`;
		expect(
			await t.query(internal.mcpEvents.authorizeDelivery, { ...req(principal, A_ID), eventName: NO_RULE_EVENT }),
		).toBe(false);
		await t.run((ctx) => ctx.db.patch(ids.a1, { isActive: false }));
		expect(await t.query(internal.mcpEvents.authorizeDelivery, req(principal, A_ID))).toBe(false);
		expect(await t.query(internal.mcpEvents.authorizeDelivery, req(`agent:${ids.a2}`, A_ID))).toBe(true);
		await t.run(async (ctx) => {
			const row = await ctx.db
				.query("client_org_mapping")
				.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", A_SLUG))
				.first();
			if (row !== null) await ctx.db.patch(row._id, { isActive: false });
		});
		expect(await t.query(internal.mcpEvents.authorizeDelivery, req(`agent:${ids.a2}`, A_ID))).toBe(false);
	});

	test("unreadable arguments are a refusal, never a throw that could read as allow", async () => {
		const { t, ids } = await world();
		expect(
			await t.query(internal.mcpEvents.authorizeDelivery, {
				...req(`agent:${ids.a1}`, A_ID),
				argumentsJson: "not json",
			}),
		).toBe(false);
	});
});
