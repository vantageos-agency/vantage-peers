/// <reference types="vite/client" />
/**
 * Task k1764xw6f0gt278k1ew4r1nqcn8fjach — [MCP-DIST E1] slice 1.
 * Contract of the shared MCP Events Convex component (`mcpEvents`), driven the
 * way a host drives it: a verified principal (and tenant) passed in, never
 * resolved by the component. Spec: SEP-3415 (ext-events events.mdx @ c77b8439),
 * requirement ids R.. are those of /tmp/sigma-e1-ref/part-events.md section 1.
 *
 * The component is the ROOT of convexTest here (its own schema and modules),
 * functions are addressed by "module:name" references.
 */

import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ERROR_CODES } from "../src/component/errors";
import { canonicalJson } from "../src/component/lib/canonicalJson";
import schema from "../src/component/schema";

const modules = import.meta.glob("../src/component/**/*.ts");
const sources = import.meta.glob("../src/**/*.ts", {
	query: "?raw",
	import: "default",
	eager: true,
}) as Record<string, string>;

const mut = (name: string) => makeFunctionReference<"mutation">(name);
const qry = (name: string) => makeFunctionReference<"query">(name);

const upsertDescriptor = mut("descriptors:upsertDescriptor");
const listEvents = qry("descriptors:listEvents");
const upsertHostProfile = mut("hostProfiles:upsertHostProfile");
const getHostProfile = qry("hostProfiles:getHostProfile");
const subscribe = mut("subscriptions:subscribe");
const unsubscribe = mut("subscriptions:unsubscribe");
const getSubscription = qry("subscriptions:getSubscription");
const deliveryStatus = qry("subscriptions:deliveryStatus");
const signingSecrets = qry("subscriptions:signingSecrets");
const emit = mut("emit:emit");
const poll = qry("poll:poll");

const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
const HOUR = 3_600_000;
const SECRET_A = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
const SECRET_B = `whsec_${Buffer.alloc(32, 2).toString("base64")}`;

const schemaJson = JSON.stringify({ type: "object" });

function descriptor(name: string, over: Record<string, unknown> = {}) {
	return {
		name,
		description: `desc ${name}`,
		delivery: ["poll", "webhook"],
		inputSchemaJson: schemaJson,
		payloadSchemaJson: schemaJson,
		replay: true,
		hostVisibility: [] as string[],
		...over,
	};
}

function subArgs(over: Record<string, unknown> = {}) {
	return {
		principal: "user_A",
		tenant: "org_1",
		authorized: true,
		url: "https://hooks.example.com/a",
		eventName: "evt.alpha",
		argumentsJson: JSON.stringify({ project: "p1", assignee: "x" }),
		secret: SECRET_A,
		...over,
	};
}

function emitArgs(over: Record<string, unknown> = {}) {
	return {
		tenant: "org_1",
		eventName: "evt.alpha",
		upstreamId: "up_1",
		dataJson: JSON.stringify({ n: 1 }),
		scopeArgsJson: JSON.stringify({ project: "p1", assignee: "x" }),
		...over,
	};
}

function pollArgs(over: Record<string, unknown> = {}) {
	return {
		principal: "user_A",
		tenant: "org_1",
		authorized: true,
		eventName: "evt.alpha",
		argumentsJson: "{}",
		nowMs: T0,
		...over,
	};
}

async function refusal(p: Promise<unknown>): Promise<Record<string, unknown>> {
	try {
		await p;
	} catch (e) {
		if (e instanceof ConvexError) {
			const data: unknown = e.data;
			// convex-test hands structured error data back as JSON text.
			const value = typeof data === "string" ? JSON.parse(data) : data;
			return value as Record<string, unknown>;
		}
		throw e;
	}
	throw new Error("expected a refusal, the call succeeded");
}

const fresh = () => convexTest(schema, modules);
type T = ReturnType<typeof fresh>;

async function seed(t: T) {
	await t.mutation(upsertDescriptor, descriptor("evt.alpha"));
	await t.mutation(
		upsertDescriptor,
		descriptor("evt.emitonly", { replay: false }),
	);
	await t.mutation(
		upsertDescriptor,
		descriptor("evt.pushonly", { delivery: ["push"] }),
	);
	await t.mutation(
		upsertDescriptor,
		descriptor("evt.webhookonly", { delivery: ["webhook"], replay: false }),
	);
	await t.mutation(
		upsertDescriptor,
		descriptor("evt.chatgptonly", { hostVisibility: ["chatgpt"] }),
	);
}

const outboxRows = (t: T) =>
	t.run(async (ctx) => await ctx.db.query("outbox").collect());
const subRows = (t: T) =>
	t.run(async (ctx) => await ctx.db.query("subscriptions").collect());

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(T0);
});
afterEach(() => {
	vi.useRealTimers();
});

describe("error code table (R77, X19)", () => {
	test("the final codes live in one table", () => {
		expect(ERROR_CODES.final).toEqual({
			InvalidParams: -32602,
			NotFound: -32023,
			Forbidden: -32024,
			ResourceExhausted: -32025,
			Unsupported: -32026,
			CallbackEndpointError: -32027,
		});
	});
});

describe("canonical JSON (R34)", () => {
	test("sorted keys at every depth, array order kept", () => {
		expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe(
			'{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}',
		);
	});
	test("key order is irrelevant, array order is not", () => {
		expect(canonicalJson({ x: 1, y: 2 })).toBe(canonicalJson({ y: 2, x: 1 }));
		expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
	});
	test("scalars and escaping follow JSON", () => {
		expect(canonicalJson(null)).toBe("null");
		expect(canonicalJson('a"b\n')).toBe('"a\\"b\\n"');
		expect(canonicalJson({ k: [true, false, null, 1.5, -0] })).toBe(
			'{"k":[true,false,null,1.5,0]}',
		);
	});
	test("a non-finite number is refused", () => {
		expect(() => canonicalJson({ n: Number.NaN })).toThrow();
		expect(() => canonicalJson({ n: Number.POSITIVE_INFINITY })).toThrow();
	});
});

describe("descriptor registry as data (R06-R08, X03)", () => {
	test("no event name is typed into component code", () => {
		const names = [
			"task.updated",
			"message.received",
			"mission.status_changed",
			"memory.stored",
			"email.received",
			"incident.created",
			"evt.alpha",
		];
		for (const [path, text] of Object.entries(sources)) {
			for (const n of names) {
				expect(text.includes(`"${n}"`), `${path} hard-codes ${n}`).toBe(false);
			}
		}
	});

	test("listEvents paginates, each name once, ordered", async () => {
		const t = fresh();
		for (const n of ["e.5", "e.1", "e.3", "e.2", "e.4"]) {
			await t.mutation(upsertDescriptor, descriptor(n));
		}
		const seen: string[] = [];
		let cursor: string | null = null;
		const sizes: number[] = [];
		for (let i = 0; i < 5; i++) {
			const r: {
				page: { name: string }[];
				isDone: boolean;
				continueCursor: string;
			} = await t.query(listEvents, {
				paginationOpts: { numItems: 2, cursor },
			});
			sizes.push(r.page.length);
			seen.push(...r.page.map((d) => d.name));
			if (r.isDone) break;
			cursor = r.continueCursor;
		}
		expect(sizes).toEqual([2, 2, 1]);
		expect(seen).toEqual(["e.1", "e.2", "e.3", "e.4", "e.5"]);
	});

	test("a descriptor carries the full shape and round-trips", async () => {
		const t = fresh();
		await t.mutation(
			upsertDescriptor,
			descriptor("e.full", {
				descriptionI18n: { fr: "description" },
				inputSchemaJson: JSON.stringify({
					$schema: "x",
					properties: { a: {} },
				}),
			}),
		);
		const r = await t.query(listEvents, {
			paginationOpts: { numItems: 10, cursor: null },
		});
		expect(r.page[0]).toMatchObject({
			name: "e.full",
			description: "desc e.full",
			descriptionI18n: { fr: "description" },
			delivery: ["poll", "webhook"],
			replay: true,
		});
		expect(JSON.parse(r.page[0].inputSchemaJson).$schema).toBe("x");
	});

	test("an empty delivery set or invalid schema JSON is InvalidParams", async () => {
		const t = fresh();
		const a = await refusal(
			t.mutation(upsertDescriptor, descriptor("e.x", { delivery: [] })),
		);
		expect(a.code).toBe(-32602);
		const b = await refusal(
			t.mutation(
				upsertDescriptor,
				descriptor("e.y", { payloadSchemaJson: "{nope" }),
			),
		);
		expect(b.code).toBe(-32602);
	});

	test("host visibility hides a descriptor from other host classes", async () => {
		const t = fresh();
		await seed(t);
		const names = async (hostClass?: string) => {
			const r = await t.query(listEvents, {
				paginationOpts: { numItems: 50, cursor: null },
				hostClass,
			});
			return r.page.map((d: { name: string }) => d.name);
		};
		expect(await names("chatgpt")).toContain("evt.chatgptonly");
		expect(await names("opencode")).not.toContain("evt.chatgptonly");
		expect(await names()).not.toContain("evt.chatgptonly");
	});
});

describe("host profiles as data (X28, D04, D06)", () => {
	test("a stored profile is read back", async () => {
		const t = fresh();
		await t.mutation(upsertHostProfile, {
			hostClass: "chatgpt",
			webhookIdMode: "eventId",
			controlEnvelopes: false,
			errorCodeSet: "final",
		});
		expect(await t.query(getHostProfile, { hostClass: "chatgpt" })).toEqual({
			hostClass: "chatgpt",
			webhookIdMode: "eventId",
			controlEnvelopes: false,
			errorCodeSet: "final",
			source: "row",
		});
	});
	test("an unknown host class reads the default profile", async () => {
		const t = fresh();
		expect(await t.query(getHostProfile, { hostClass: "nobody" })).toEqual({
			hostClass: "default",
			webhookIdMode: "message",
			controlEnvelopes: true,
			errorCodeSet: "final",
			source: "fallback",
		});
	});
	test("an error code set that has no table is refused", async () => {
		const t = fresh();
		const e = await refusal(
			t.mutation(upsertHostProfile, {
				hostClass: "x",
				webhookIdMode: "message",
				controlEnvelopes: true,
				errorCodeSet: "made-up",
			}),
		);
		expect(e.code).toBe(-32602);
	});
});

describe("subscriptions (R31-R37, R42, X06-X08)", () => {
	test("same key, same id; argument key order is irrelevant (R34, R35)", async () => {
		const t = fresh();
		await seed(t);
		const a = await t.mutation(subscribe, subArgs());
		const b = await t.mutation(
			subscribe,
			subArgs({ argumentsJson: JSON.stringify({ assignee: "x", project: "p1" }) }),
		);
		expect(a.id).toMatch(/^sub_[0-9a-f]{32}$/);
		expect(b.id).toBe(a.id);
		expect(a.created).toBe(true);
		expect(b.created).toBe(false);
		expect(await subRows(t)).toHaveLength(1);
	});

	test("another principal, url, name or arguments is another id (R34)", async () => {
		const t = fresh();
		await seed(t);
		const base = (await t.mutation(subscribe, subArgs())).id;
		const ids = [
			(await t.mutation(subscribe, subArgs({ principal: "user_B" }))).id,
			(
				await t.mutation(
					subscribe,
					subArgs({ url: "https://hooks.example.com/b" }),
				)
			).id,
			(await t.mutation(subscribe, subArgs({ eventName: "evt.webhookonly" })))
				.id,
			(await t.mutation(subscribe, subArgs({ argumentsJson: "{}" }))).id,
		];
		expect(new Set([base, ...ids]).size).toBe(5);
	});

	test("the secret is never returned by any read (R31)", async () => {
		const t = fresh();
		await seed(t);
		const s = await t.mutation(subscribe, subArgs());
		const g = await t.query(getSubscription, {
			principal: "user_A",
			url: "https://hooks.example.com/a",
			eventName: "evt.alpha",
			argumentsJson: JSON.stringify({ project: "p1", assignee: "x" }),
		});
		const d = await t.query(deliveryStatus, {
			principal: "user_A",
			url: "https://hooks.example.com/a",
			eventName: "evt.alpha",
			argumentsJson: JSON.stringify({ project: "p1", assignee: "x" }),
			nowMs: T0,
		});
		for (const out of [s, g, d]) {
			expect(JSON.stringify(out)).not.toContain(SECRET_A);
			expect(JSON.stringify(out)).not.toContain("whsec_");
		}
	});

	test("secret shape: whsec_ plus 24..64 bytes of base64 (R31)", async () => {
		const t = fresh();
		await seed(t);
		const bad = [
			"plain",
			`whsec_${Buffer.alloc(23, 1).toString("base64")}`,
			`whsec_${Buffer.alloc(65, 1).toString("base64")}`,
			`whsec_${"!".repeat(40)}`,
			SECRET_A.replace("whsec_", "whsek_"),
		];
		for (const secret of bad) {
			const e = await refusal(t.mutation(subscribe, subArgs({ secret })));
			expect(e.code).toBe(-32602);
		}
		await t.mutation(
			subscribe,
			subArgs({ secret: `whsec_${Buffer.alloc(24, 3).toString("base64")}` }),
		);
		await t.mutation(
			subscribe,
			subArgs({
				url: "https://hooks.example.com/z",
				secret: `whsec_${Buffer.alloc(64, 3).toString("base64")}`,
			}),
		);
	});

	test("callback URL must be https (R32)", async () => {
		const t = fresh();
		await seed(t);
		for (const url of ["http://hooks.example.com/a", "not a url", "ftp://x/y"]) {
			const e = await refusal(t.mutation(subscribe, subArgs({ url })));
			expect(e.code).toBe(-32602);
		}
		expect(await subRows(t)).toHaveLength(0);
	});

	test("granted TTL is clamped and never null (R36, R37, X06, X07)", async () => {
		const t = fresh();
		await seed(t);
		const limits = {
			ttlFloorMs: HOUR,
			ttlDefaultMs: 2 * HOUR,
			ttlCeilingMs: 4 * HOUR,
		};
		const grant = async (ttlMs: number | null | undefined, n: number) =>
			(
				await t.mutation(
					subscribe,
					subArgs({
						url: `https://hooks.example.com/${n}`,
						ttlMs,
						limits,
					}),
				)
			).refreshBefore;
		expect(await grant(undefined, 1)).toBe(T0 + 2 * HOUR);
		expect(await grant(10, 2)).toBe(T0 + HOUR);
		expect(await grant(HOUR + 5, 3)).toBe(T0 + HOUR + 5);
		expect(await grant(100 * HOUR, 4)).toBe(T0 + 4 * HOUR);
		const noExpiry = await grant(null, 5);
		expect(noExpiry).toBe(T0 + 4 * HOUR);
		expect(typeof noExpiry).toBe("number");
		for (const row of await subRows(t)) {
			expect(typeof row.refreshBefore).toBe("number");
		}
	});

	test("a non-positive TTL suggestion is InvalidParams; incoherent limits too", async () => {
		const t = fresh();
		await seed(t);
		expect((await refusal(t.mutation(subscribe, subArgs({ ttlMs: 0 })))).code).toBe(
			-32602,
		);
		expect((await refusal(t.mutation(subscribe, subArgs({ ttlMs: -5 })))).code).toBe(
			-32602,
		);
		const e = await refusal(
			t.mutation(
				subscribe,
				subArgs({
					limits: { ttlFloorMs: 10 * HOUR, ttlCeilingMs: HOUR },
				}),
			),
		);
		expect(e.code).toBe(-32602);
	});

	test("subscribing again resets the TTL from now (R35)", async () => {
		const t = fresh();
		await seed(t);
		const first = await t.mutation(subscribe, subArgs({ ttlMs: HOUR }));
		vi.setSystemTime(T0 + HOUR / 2);
		const second = await t.mutation(subscribe, subArgs({ ttlMs: HOUR }));
		expect(first.refreshBefore).toBe(T0 + HOUR);
		expect(second.refreshBefore).toBe(T0 + HOUR / 2 + HOUR);
	});

	test("the per-principal cap answers ResourceExhausted (R77)", async () => {
		const t = fresh();
		await seed(t);
		const limits = { maxSubscriptionsPerPrincipal: 2 };
		const at = (n: number, principal = "user_A") =>
			subArgs({ principal, url: `https://hooks.example.com/${n}`, limits });
		await t.mutation(subscribe, at(1));
		await t.mutation(subscribe, at(2));
		const e = await refusal(t.mutation(subscribe, at(3)));
		expect(e.code).toBe(-32025);
		expect(e.kind).toBe("ResourceExhausted");
		// a refresh of an existing subscription is not a new one
		await t.mutation(subscribe, at(2));
		// another principal has its own budget
		await t.mutation(subscribe, at(3, "user_B"));
		// an unsubscribed one frees a slot
		await t.mutation(unsubscribe, {
			principal: "user_A",
			url: "https://hooks.example.com/1",
			eventName: "evt.alpha",
			argumentsJson: JSON.stringify({ project: "p1", assignee: "x" }),
		});
		await t.mutation(subscribe, at(3));
	});

	test("an expired subscription does not count against the cap", async () => {
		const t = fresh();
		await seed(t);
		const limits = { maxSubscriptionsPerPrincipal: 1, ttlFloorMs: 1 };
		await t.mutation(
			subscribe,
			subArgs({ url: "https://hooks.example.com/1", ttlMs: 1000, limits }),
		);
		vi.setSystemTime(T0 + 5000);
		await t.mutation(
			subscribe,
			subArgs({ url: "https://hooks.example.com/2", limits }),
		);
	});

	test("a refused authorization creates nothing (R33, R67)", async () => {
		const t = fresh();
		await seed(t);
		const e = await refusal(
			t.mutation(subscribe, subArgs({ authorized: false })),
		);
		expect(e.code).toBe(-32024);
		expect(e.kind).toBe("Forbidden");
		expect(await subRows(t)).toHaveLength(0);
		const blank = await refusal(
			t.mutation(subscribe, subArgs({ principal: "  " })),
		);
		expect(blank.code).toBe(-32024);
	});

	test("unknown, hidden and unsupported events are refused with their codes", async () => {
		const t = fresh();
		await seed(t);
		expect(
			(await refusal(t.mutation(subscribe, subArgs({ eventName: "nope" }))))
				.code,
		).toBe(-32023);
		expect(
			(
				await refusal(
					t.mutation(subscribe, subArgs({ eventName: "evt.chatgptonly" })),
				)
			).code,
		).toBe(-32023);
		expect(
			(
				await refusal(
					t.mutation(subscribe, subArgs({ eventName: "evt.pushonly" })),
				)
			).code,
		).toBe(-32026);
		await t.mutation(
			subscribe,
			subArgs({ eventName: "evt.chatgptonly", hostClass: "chatgpt" }),
		);
	});

	test("a replacement secret is kept with the old one for the grace window (R40, X08)", async () => {
		const t = fresh();
		await seed(t);
		const limits = { secretGraceMs: 1000 };
		const a = await t.mutation(subscribe, subArgs({ limits }));
		expect(await t.query(signingSecrets, { subscriptionId: a.id, nowMs: T0 }))
			.toEqual({ secrets: [SECRET_A] });
		vi.setSystemTime(T0 + 100);
		await t.mutation(subscribe, subArgs({ secret: SECRET_B, limits }));
		expect(
			await t.query(signingSecrets, { subscriptionId: a.id, nowMs: T0 + 500 }),
		).toEqual({ secrets: [SECRET_B, SECRET_A] });
		expect(
			await t.query(signingSecrets, { subscriptionId: a.id, nowMs: T0 + 1100 }),
		).toEqual({ secrets: [SECRET_B] });
	});

	test("refreshing with the same secret starts no rotation", async () => {
		const t = fresh();
		await seed(t);
		const a = await t.mutation(subscribe, subArgs());
		await t.mutation(subscribe, subArgs());
		expect(
			await t.query(signingSecrets, { subscriptionId: a.id, nowMs: T0 }),
		).toEqual({ secrets: [SECRET_A] });
	});

	test("unsubscribe by key deactivates, wipes the secret, and is idempotent (R42)", async () => {
		const t = fresh();
		await seed(t);
		const a = await t.mutation(subscribe, subArgs());
		const key = {
			principal: "user_A",
			url: "https://hooks.example.com/a",
			eventName: "evt.alpha",
			argumentsJson: JSON.stringify({ assignee: "x", project: "p1" }),
		};
		expect(await t.mutation(unsubscribe, key)).toEqual({ removed: true });
		expect(await t.mutation(unsubscribe, key)).toEqual({ removed: false });
		const rows = await subRows(t);
		expect(rows[0].active).toBe(false);
		expect(
			await t.query(signingSecrets, { subscriptionId: a.id, nowMs: T0 }),
		).toEqual({ secrets: [] });
		await t.mutation(emit, emitArgs());
		expect(await outboxRows(t)).toHaveLength(0);
	});
});

describe("emit (R15, X06)", () => {
	test("one outbox row per matching subscription, none for the others", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs({ principal: "u1", argumentsJson: "{}" }));
		await t.mutation(
			subscribe,
			subArgs({
				principal: "u2",
				argumentsJson: JSON.stringify({ project: "p1" }),
			}),
		);
		await t.mutation(
			subscribe,
			subArgs({
				principal: "u3",
				argumentsJson: JSON.stringify({ project: "p2" }),
			}),
		);
		await t.mutation(
			subscribe,
			subArgs({ principal: "u4", tenant: "org_2", argumentsJson: "{}" }),
		);
		await t.mutation(
			subscribe,
			subArgs({
				principal: "u5",
				argumentsJson: "{}",
				ttlMs: 1000,
				limits: { ttlFloorMs: 1 },
			}),
		);
		await t.mutation(
			subscribe,
			subArgs({ principal: "u6", argumentsJson: "{}", eventName: "evt.webhookonly" }),
		);
		const gone = subArgs({ principal: "u7", argumentsJson: "{}" });
		await t.mutation(subscribe, gone);
		await t.mutation(unsubscribe, {
			principal: "u7",
			url: gone.url,
			eventName: gone.eventName,
			argumentsJson: gone.argumentsJson,
		});
		vi.setSystemTime(T0 + 5000);
		const r = await t.mutation(emit, emitArgs());
		expect(r).toMatchObject({ status: "ok", matched: 2 });
		const rows = await outboxRows(t);
		expect(rows.map((x) => x.principal).sort()).toEqual(["u1", "u2"]);
		for (const row of rows) {
			expect(row).toMatchObject({
				eventId: "up_1",
				eventName: "evt.alpha",
				tenant: "org_1",
				status: "pending",
				attempts: 0,
				nextAttemptAt: T0 + 5000,
			});
		}
	});

	test("an array argument matches any of its values", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(
			subscribe,
			subArgs({ argumentsJson: JSON.stringify({ status: ["done", "review"] }) }),
		);
		await t.mutation(
			emit,
			emitArgs({ scopeArgsJson: JSON.stringify({ status: "done" }) }),
		);
		await t.mutation(
			emit,
			emitArgs({
				upstreamId: "up_2",
				scopeArgsJson: JSON.stringify({ status: "todo" }),
			}),
		);
		expect((await outboxRows(t)).map((r) => r.eventId)).toEqual(["up_1"]);
	});

	test("the same event reaches every matching subscription; none is suppressed (R15)", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs({ principal: "u1" }));
		await t.mutation(
			subscribe,
			subArgs({ principal: "u1", argumentsJson: JSON.stringify({ project: "p1" }) }),
		);
		await t.mutation(subscribe, subArgs({ principal: "u2" }));
		await t.mutation(emit, emitArgs());
		const rows = await outboxRows(t);
		expect(rows).toHaveLength(3);
		expect(new Set(rows.map((r) => r.eventId))).toEqual(new Set(["up_1"]));
		expect(new Set(rows.map((r) => r.subscriptionId)).size).toBe(3);
	});

	test("webhook-id follows the host profile (R44, D04)", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(upsertHostProfile, {
			hostClass: "chatgpt",
			webhookIdMode: "eventId",
			controlEnvelopes: false,
			errorCodeSet: "final",
		});
		await t.mutation(
			subscribe,
			subArgs({ principal: "u1", hostClass: "chatgpt" }),
		);
		await t.mutation(subscribe, subArgs({ principal: "u2" }));
		await t.mutation(subscribe, subArgs({ principal: "u3", hostClass: "other" }));
		await t.mutation(emit, emitArgs({ upstreamId: "up/odd id" }));
		const rows = await outboxRows(t);
		const by = (p: string) => rows.find((r) => r.principal === p);
		expect(by("u1")?.webhookId).toBe("up/odd id");
		expect(by("u2")?.webhookId).not.toBe("up/odd id");
		expect(by("u3")?.webhookId).not.toBe("up/odd id");
		expect(by("u2")?.webhookId).not.toBe(by("u3")?.webhookId);
		expect(by("u2")?.webhookId).toMatch(/^msg_[0-9a-f-]{36}$/);
	});

	test("a body over 262144 bytes is rejected, not truncated, and writes nothing", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs());
		const overhead = (pad: number) => {
			const body = JSON.stringify({
				eventId: "up_1",
				name: "evt.alpha",
				timestamp: new Date(T0).toISOString(),
				data: { pad: "x".repeat(pad) },
			});
			return new TextEncoder().encode(body).length;
		};
		const fit = 262144 - (overhead(0) - 0);
		expect(overhead(fit)).toBe(262144);
		const ok = await t.mutation(
			emit,
			emitArgs({ dataJson: JSON.stringify({ pad: "x".repeat(fit) }) }),
		);
		expect(ok.status).toBe("ok");
		const big = await t.mutation(
			emit,
			emitArgs({
				upstreamId: "up_2",
				dataJson: JSON.stringify({ pad: "x".repeat(fit + 1) }),
			}),
		);
		expect(big).toMatchObject({ status: "payload_too_large", matched: 0 });
		expect(big.sizeBytes).toBe(262145);
		expect((await outboxRows(t)).map((r) => r.eventId)).toEqual(["up_1"]);
		const log = await t.run(async (ctx) => await ctx.db.query("eventLog").collect());
		expect(log.map((r) => r.eventId)).toEqual(["up_1"]);
	});

	test("an unknown event is reported, not thrown (the host's write must not roll back)", async () => {
		const t = fresh();
		await seed(t);
		expect(await t.mutation(emit, emitArgs({ eventName: "nope" }))).toMatchObject({
			status: "unknown_event",
			matched: 0,
		});
	});

	test.each([
		["NaN", { occurredAtMs: Number.NaN }],
		["Infinity", { occurredAtMs: Number.POSITIVE_INFINITY }],
		["-Infinity", { occurredAtMs: Number.NEGATIVE_INFINITY }],
		["1e20", { occurredAtMs: 1e20 }],
		["8.64e15 + 1 (ceiling pinned from above)", { occurredAtMs: 8.64e15 + 1 }],
		["an empty upstreamId", { upstreamId: "" }],
		["a blank upstreamId", { upstreamId: "   " }],
	])("%s is reported as invalid_payload, not thrown", async (_label, over) => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs({ argumentsJson: "{}" }));
		expect(await t.mutation(emit, emitArgs(over))).toMatchObject({
			status: "invalid_payload",
			matched: 0,
		});
		expect(await outboxRows(t)).toHaveLength(0);
		const log = await t.run(async (ctx) => await ctx.db.query("eventLog").collect());
		expect(log).toHaveLength(0);
	});

	test("control: a timestamp at the Date limit and a valid id are accepted", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs({ argumentsJson: "{}" }));
		expect(
			await t.mutation(emit, emitArgs({ occurredAtMs: 8.64e15 })),
		).toMatchObject({ status: "ok", matched: 1 });
		expect(
			await t.mutation(emit, emitArgs({ upstreamId: "up_2", occurredAtMs: T0 })),
		).toMatchObject({ status: "ok", matched: 1 });
	});

	test("cross-tenant: tenant A's event reaches A's subscription and never B's (same event, same arguments)", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(
			subscribe,
			subArgs({ principal: "uA", tenant: "org_A", argumentsJson: "{}" }),
		);
		await t.mutation(
			subscribe,
			subArgs({ principal: "uB", tenant: "org_B", argumentsJson: "{}" }),
		);
		expect(await t.mutation(emit, emitArgs({ tenant: "org_A" }))).toMatchObject({
			status: "ok",
			matched: 1,
		});
		const rows = await outboxRows(t);
		expect(rows.filter((r) => r.tenant === "org_A")).toHaveLength(1);
		expect(rows.filter((r) => r.tenant === "org_B")).toHaveLength(0);
		expect(rows).toHaveLength(1);
	});

	test("only replay types are logged", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(emit, emitArgs());
		await t.mutation(emit, emitArgs({ eventName: "evt.emitonly" }));
		const log = await t.run(async (ctx) => await ctx.db.query("eventLog").collect());
		expect(log.map((r) => r.eventName)).toEqual(["evt.alpha"]);
	});
});

describe("poll (R16-R20, R41, R70-R74, X04, X14)", () => {
	const emitN = async (t: T, n: number, extra: Record<string, unknown> = {}) => {
		for (let i = 1; i <= n; i++) {
			await t.mutation(
				emit,
				emitArgs({ upstreamId: `e${i}`, dataJson: JSON.stringify({ i }), ...extra }),
			);
		}
	};

	test("a null cursor returns no events and a fresh cursor (R17); absent equals null (R71)", async () => {
		const t = fresh();
		await seed(t);
		await emitN(t, 2);
		for (const cursor of [null, undefined]) {
			const r = await t.query(poll, pollArgs({ cursor }));
			expect(r.events).toEqual([]);
			expect(r.hasMore).toBe(false);
			expect(r.truncated).toBe(false);
			expect(typeof r.cursor).toBe("string");
			expect(typeof r.nextPollMs).toBe("number");
		}
	});

	test("batches by maxEvents with hasMore and an intermediate cursor (R18)", async () => {
		const t = fresh();
		await seed(t);
		const start = (await t.query(poll, pollArgs({ cursor: null }))).cursor;
		await emitN(t, 3);
		const p1 = await t.query(poll, pollArgs({ cursor: start, maxEvents: 2 }));
		expect(p1.events.map((e: { eventId: string }) => e.eventId)).toEqual([
			"e1",
			"e2",
		]);
		expect(p1.hasMore).toBe(true);
		const p2 = await t.query(poll, pollArgs({ cursor: p1.cursor, maxEvents: 2 }));
		expect(p2.events.map((e: { eventId: string }) => e.eventId)).toEqual(["e3"]);
		expect(p2.hasMore).toBe(false);
		const p3 = await t.query(poll, pollArgs({ cursor: p2.cursor }));
		expect(p3.events).toEqual([]);
		expect(p3.cursor).toBe(p2.cursor);
		expect(p1.events[0]).toMatchObject({
			eventId: "e1",
			name: "evt.alpha",
			timestamp: new Date(T0).toISOString(),
			dataJson: JSON.stringify({ i: 1 }),
		});
		expect(p1.events[1].cursor).toBe(p1.cursor);
	});

	test("the arguments filter the stream", async () => {
		const t = fresh();
		await seed(t);
		const start = (await t.query(poll, pollArgs({ cursor: null }))).cursor;
		await emitN(t, 1);
		await t.mutation(
			emit,
			emitArgs({
				upstreamId: "other",
				scopeArgsJson: JSON.stringify({ project: "p2" }),
			}),
		);
		const r = await t.query(
			poll,
			pollArgs({ cursor: start, argumentsJson: JSON.stringify({ project: "p2" }) }),
		);
		expect(r.events.map((e: { eventId: string }) => e.eventId)).toEqual(["other"]);
	});

	test("maxAgeMs bounds replay to the later of cursor and now - maxAgeMs (R72)", async () => {
		const t = fresh();
		await seed(t);
		const start = (await t.query(poll, pollArgs({ cursor: null }))).cursor;
		vi.setSystemTime(T0);
		await t.mutation(emit, emitArgs({ upstreamId: "old" }));
		vi.setSystemTime(T0 + 10_000);
		await t.mutation(emit, emitArgs({ upstreamId: "new" }));
		const r = await t.query(
			poll,
			pollArgs({ cursor: start, maxAgeMs: 5000, nowMs: T0 + 12_000 }),
		);
		expect(r.events.map((e: { eventId: string }) => e.eventId)).toEqual(["new"]);
		expect(r.truncated).toBe(false);
	});

	test("a server-side replay ceiling that skips events is truncated: true (R73, R74)", async () => {
		const t = fresh();
		await seed(t);
		const start = (await t.query(poll, pollArgs({ cursor: null }))).cursor;
		vi.setSystemTime(T0);
		await t.mutation(emit, emitArgs({ upstreamId: "old" }));
		vi.setSystemTime(T0 + 10_000);
		await t.mutation(emit, emitArgs({ upstreamId: "new" }));
		const r = await t.query(
			poll,
			pollArgs({
				cursor: start,
				nowMs: T0 + 12_000,
				limits: { replayCeilingMs: 5000 },
			}),
		);
		expect(r.events.map((e: { eventId: string }) => e.eventId)).toEqual(["new"]);
		expect(r.truncated).toBe(true);
		const none = await t.query(
			poll,
			pollArgs({ cursor: r.cursor, nowMs: T0 + 12_000, limits: { replayCeilingMs: 5000 } }),
		);
		expect(none.truncated).toBe(false);
	});

	test("an emit-only type answers cursor null, always (R70)", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(emit, emitArgs({ eventName: "evt.emitonly" }));
		for (const cursor of [null, undefined, "c1.7"]) {
			const r = await t.query(
				poll,
				pollArgs({ eventName: "evt.emitonly", cursor }),
			);
			expect(r.cursor).toBeNull();
			expect(r.events).toEqual([]);
			expect(r.hasMore).toBe(false);
			expect(r.truncated).toBe(false);
		}
	});

	test("refusals: forbidden, unknown, no poll mode, bad cursor, bad maxEvents (R20)", async () => {
		const t = fresh();
		await seed(t);
		expect(
			(await refusal(t.query(poll, pollArgs({ authorized: false })))).code,
		).toBe(-32024);
		expect(
			(await refusal(t.query(poll, pollArgs({ eventName: "nope" })))).code,
		).toBe(-32023);
		expect(
			(await refusal(t.query(poll, pollArgs({ eventName: "evt.webhookonly" }))))
				.code,
		).toBe(-32026);
		expect(
			(await refusal(t.query(poll, pollArgs({ cursor: "garbage" })))).code,
		).toBe(-32602);
		expect(
			(await refusal(t.query(poll, pollArgs({ cursor: null, maxEvents: 0 }))))
				.code,
		).toBe(-32602);
	});

	test("maxEvents is clamped to the configured ceiling", async () => {
		const t = fresh();
		await seed(t);
		const start = (await t.query(poll, pollArgs({ cursor: null }))).cursor;
		await emitN(t, 3);
		const r = await t.query(
			poll,
			pollArgs({
				cursor: start,
				maxEvents: 1000,
				limits: { maxEventsCeiling: 2 },
			}),
		);
		expect(r.events).toHaveLength(2);
		expect(r.hasMore).toBe(true);
	});

	test("the subscribe response carries the watermark cursor (R41)", async () => {
		const t = fresh();
		await seed(t);
		await emitN(t, 2);
		const a = await t.mutation(subscribe, subArgs());
		const nothing = await t.query(poll, pollArgs({ cursor: a.cursor }));
		expect(nothing.events).toEqual([]);
		await t.mutation(emit, emitArgs({ upstreamId: "later" }));
		const later = await t.query(poll, pollArgs({ cursor: a.cursor }));
		expect(later.events.map((e: { eventId: string }) => e.eventId)).toEqual([
			"later",
		]);
		const emitOnly = await t.mutation(
			subscribe,
			subArgs({ eventName: "evt.webhookonly" }),
		);
		expect(emitOnly.cursor).toBeNull();
	});
});

describe("deliveryStatus (R55, X15)", () => {
	test("is read from outbox data", async () => {
		const t = fresh();
		await seed(t);
		const key = {
			principal: "user_A",
			url: "https://hooks.example.com/a",
			eventName: "evt.alpha",
			argumentsJson: JSON.stringify({ project: "p1", assignee: "x" }),
		};
		await t.mutation(subscribe, subArgs());
		await t.mutation(emit, emitArgs({ upstreamId: "d1" }));
		await t.mutation(emit, emitArgs({ upstreamId: "d2" }));
		expect(await t.query(deliveryStatus, { ...key, nowMs: T0 })).toEqual({
			active: true,
			pending: 2,
			lastDeliveryAt: null,
			lastError: null,
			throttled: false,
			retryAfterMs: null,
		});
		await t.run(async (ctx) => {
			const rows = await ctx.db.query("outbox").collect();
			await ctx.db.patch(rows[0]._id, {
				status: "delivered",
				deliveredAt: T0 + 50,
			});
			await ctx.db.patch(rows[1]._id, { status: "failed", lastError: "timeout" });
		});
		expect(await t.query(deliveryStatus, { ...key, nowMs: T0 })).toMatchObject({
			pending: 0,
			lastDeliveryAt: T0 + 50,
			lastError: "timeout",
		});
		expect(
			await t.query(deliveryStatus, { ...key, nowMs: T0 + 100 * HOUR }),
		).toMatchObject({ active: false });
	});

	test("an unknown key reads as null", async () => {
		const t = fresh();
		await seed(t);
		expect(
			await t.query(deliveryStatus, {
				principal: "user_A",
				url: "https://hooks.example.com/a",
				eventName: "evt.alpha",
				argumentsJson: "{}",
				nowMs: T0,
			}),
		).toBeNull();
	});
});

describe("two-principal isolation, both directions (R33, R42, R67, X06)", () => {
	const keyOf = (principal: string) => ({
		principal,
		url: "https://hooks.example.com/shared",
		eventName: "evt.alpha",
		argumentsJson: JSON.stringify({ project: "p1" }),
	});

	test("B never sees or removes A's subscription; A does", async () => {
		const t = fresh();
		await seed(t);
		const a = await t.mutation(
			subscribe,
			subArgs({ ...keyOf("user_A"), secret: SECRET_A }),
		);
		// A reads it
		expect(await t.query(getSubscription, keyOf("user_A"))).toMatchObject({
			id: a.id,
			active: true,
		});
		expect(
			await t.query(deliveryStatus, { ...keyOf("user_A"), nowMs: T0 }),
		).not.toBeNull();
		// B, presenting the very same url/name/arguments, reads nothing of A's
		expect(await t.query(getSubscription, keyOf("user_B"))).toBeNull();
		expect(
			await t.query(deliveryStatus, { ...keyOf("user_B"), nowMs: T0 }),
		).toBeNull();
		// B's unsubscribe removes nothing
		expect(await t.mutation(unsubscribe, keyOf("user_B"))).toEqual({
			removed: false,
		});
		expect((await subRows(t))[0].active).toBe(true);
		// B subscribing makes B's own, with another id and another secret
		const b = await t.mutation(
			subscribe,
			subArgs({ ...keyOf("user_B"), secret: SECRET_B }),
		);
		expect(b.id).not.toBe(a.id);
		expect(
			await t.query(signingSecrets, { subscriptionId: a.id, nowMs: T0 }),
		).toEqual({ secrets: [SECRET_A] });
		expect(
			await t.query(signingSecrets, { subscriptionId: b.id, nowMs: T0 }),
		).toEqual({ secrets: [SECRET_B] });
		// A's unsubscribe removes A's and leaves B's
		expect(await t.mutation(unsubscribe, keyOf("user_A"))).toEqual({
			removed: true,
		});
		const rows = await subRows(t);
		expect(rows.find((r) => r.principal === "user_A")?.active).toBe(false);
		expect(rows.find((r) => r.principal === "user_B")?.active).toBe(true);
	});

	test("a delivery row belongs to the subscriber's principal only", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(subscribe, subArgs({ ...keyOf("user_A") }));
		await t.mutation(
			subscribe,
			subArgs({ ...keyOf("user_B"), tenant: "org_2" }),
		);
		await t.mutation(emit, emitArgs({ scopeArgsJson: JSON.stringify({ project: "p1" }) }));
		const rows = await outboxRows(t);
		expect(rows.map((r) => r.principal)).toEqual(["user_A"]);
	});

	test("poll serves a tenant its own events and no one else's", async () => {
		const t = fresh();
		await seed(t);
		const startA = (await t.query(poll, pollArgs({ cursor: null }))).cursor;
		const startB = (
			await t.query(poll, pollArgs({ cursor: null, tenant: "org_2", principal: "user_B" }))
		).cursor;
		await t.mutation(emit, emitArgs({ upstreamId: "for-a" }));
		await t.mutation(emit, emitArgs({ upstreamId: "for-b", tenant: "org_2" }));
		const a = await t.query(poll, pollArgs({ cursor: startA }));
		const b = await t.query(
			poll,
			pollArgs({ cursor: startB, tenant: "org_2", principal: "user_B" }),
		);
		expect(a.events.map((e: { eventId: string }) => e.eventId)).toEqual(["for-a"]);
		expect(b.events.map((e: { eventId: string }) => e.eventId)).toEqual(["for-b"]);
		// a cursor minted in one tenant moves nothing in the other
		const crossed = await t.query(
			poll,
			pollArgs({ cursor: startA, tenant: "org_2", principal: "user_B" }),
		);
		expect(
			crossed.events.map((e: { eventId: string }) => e.eventId),
		).not.toContain("for-a");
	});
});
