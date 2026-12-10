/// <reference types="vite/client" />
/**
 * Task k17ejk3vjgqtk7qgsm06tz33ws8kr75h. A Convex component cannot run the Node
 * runtime: `"use node"` in a component directory makes codegen and every push
 * fail ("use node directive is not supported in components"), which froze every
 * deployment. The Node sender therefore lives in the host (convex/mcpEventsSender.ts)
 * and the component wakes it through a function handle the host registers.
 */

import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../src/component/schema";
import { createSender, type SenderComponent } from "../src/sender/host";
import { scripted } from "./lib/senderFakes";

const modules = import.meta.glob("../src/component/**/*.ts");
/** Every file of every package's component directory (packages/<name>/src/component). */
const componentSources = import.meta.glob("../../*/src/component/**/*.ts", {
	query: "?raw",
	import: "default",
	eager: true,
}) as Record<string, string>;

/**
 * A `"use node"` directive as the FIRST statement: either quote, optional
 * semicolon, optional trailing comment, and only comments or blank lines before it.
 */
const USE_NODE =
	/^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(["'])use node\1\s*;?[ \t]*(?:\/\/[^\n]*)?(?:\n|$)/;

const mut = (name: string) => makeFunctionReference<"mutation">(name);
const qry = (name: string) => makeFunctionReference<"query">(name);

const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);
const SECRET = `whsec_${Buffer.alloc(32, 1).toString("base64")}`;
const URL_A = "https://hooks.example.com/a";
const schemaJson = JSON.stringify({ type: "object" });

const fresh = () => convexTest(schema, modules);
type T = ReturnType<typeof fresh>;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(T0);
});
afterEach(() => {
	vi.useRealTimers();
});

describe("no Node runtime inside a component", () => {
	test("the directive matcher recognises every spelling it must refuse", () => {
		for (const text of [
			'"use node";\nexport const a = 1;',
			"'use node';\n",
			'"use node"\n',
			'"use node"; // sender\n',
			'// header\n/* more */\n"use node";\n',
			'"use node";',
		]) {
			expect(USE_NODE.test(text), JSON.stringify(text)).toBe(true);
		}
		for (const text of [
			'export const a = "use node";\n',
			'// "use node" is refused in a component\nexport const a = 1;\n',
			'import x from "y";\n"use node";\n',
			"",
		]) {
			expect(USE_NODE.test(text), JSON.stringify(text)).toBe(false);
		}
	});

	test("no .ts file under packages/*/src/component starts with a use-node directive", () => {
		const paths = Object.keys(componentSources);
		// Guard against a glob that matches nothing and so passes vacuously.
		expect(paths.length).toBeGreaterThan(10);
		expect(paths.some((p) => p.endsWith("/component/config.ts"))).toBe(true);
		const offenders = paths.filter((p) => USE_NODE.test(componentSources[p] ?? ""));
		expect(offenders).toEqual([]);
	});

	test("the Node sender is not a component module any more", () => {
		expect(Object.keys(modules).some((p) => p.endsWith("/senderNode.ts"))).toBe(false);
	});
});

describe("the component wakes the host's sender through a registered handle", () => {
	// Every timer faked: a scheduled run must be OBSERVED in `_scheduled_functions`,
	// never executed (the handle is a stand-in with no function behind it).
	beforeEach(() => {
		vi.useRealTimers();
		vi.useFakeTimers();
		vi.setSystemTime(T0);
	});
	afterEach(() => {
		vi.clearAllTimers();
	});

	const upsertDescriptor = mut("descriptors:upsertDescriptor");
	const subscribe = mut("subscriptions:subscribe");
	const emit = mut("emit:emit");
	const enableDelivery = mut("config:enableDelivery");
	const registerSender = mut("config:registerSender");

	async function seed(t: T) {
		await t.mutation(upsertDescriptor, {
			name: "evt.alpha",
			description: "alpha",
			delivery: ["poll", "webhook"],
			inputSchemaJson: schemaJson,
			payloadSchemaJson: schemaJson,
			replay: true,
			hostVisibility: [],
		});
		await t.mutation(subscribe, {
			principal: "user_A",
			tenant: "org_1",
			authorized: true,
			url: URL_A,
			eventName: "evt.alpha",
			argumentsJson: JSON.stringify({ project: "p1" }),
			secret: SECRET,
		});
	}
	const emitOne = (t: T) =>
		t.mutation(emit, {
			tenant: "org_1",
			eventName: "evt.alpha",
			upstreamId: "up_1",
			dataJson: JSON.stringify({ n: 1 }),
			scopeArgsJson: JSON.stringify({ project: "p1" }),
		});
	const scheduled = (t: T) =>
		t.run(async (ctx) => await ctx.db.system.query("_scheduled_functions").collect());
	const loopRows = (t: T) => t.run(async (ctx) => await ctx.db.query("deliveryLoop").collect());

	test("delivery enabled but no sender handle registered: nothing is scheduled (fail closed)", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(enableDelivery, {});
		await emitOne(t);
		expect(await scheduled(t)).toHaveLength(0);
		expect(await loopRows(t)).toHaveLength(0);
	});

	test("a sender handle registered but delivery not enabled: nothing is scheduled", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(registerSender, { handle: "function://host/run" });
		await emitOne(t);
		expect(await scheduled(t)).toHaveLength(0);
	});

	test("handle registered and delivery enabled: emit schedules exactly one run", async () => {
		const t = fresh();
		await seed(t);
		await t.mutation(registerSender, { handle: "function://host/run" });
		await t.mutation(enableDelivery, {});
		await emitOne(t);
		expect(await scheduled(t)).toHaveLength(1);
		expect(await loopRows(t)).toHaveLength(1);
	});

	test("an empty handle is refused, never stored", async () => {
		const t = fresh();
		let code: unknown;
		try {
			await t.mutation(registerSender, { handle: "  " });
		} catch (e) {
			code = e instanceof ConvexError ? e.data : e;
		}
		expect(JSON.stringify(code)).toContain("InvalidParams");
		const rows = await t.run(async (ctx) => await ctx.db.query("hostConfig").collect());
		expect(rows).toHaveLength(0);
	});
});

describe("the host-side sender reaches the component through references it is given", () => {
	test("run claims, delivers through the injected transport and plans the next run", async () => {
		const t = fresh();
		await t.mutation(mut("descriptors:upsertDescriptor"), {
			name: "evt.alpha",
			description: "alpha",
			delivery: ["poll", "webhook"],
			inputSchemaJson: schemaJson,
			payloadSchemaJson: schemaJson,
			replay: true,
			hostVisibility: [],
		});
		await t.mutation(mut("subscriptions:subscribe"), {
			principal: "user_A",
			tenant: "org_1",
			authorized: true,
			url: URL_A,
			eventName: "evt.alpha",
			argumentsJson: JSON.stringify({ project: "p1" }),
			secret: SECRET,
		});
		await t.mutation(mut("emit:emit"), {
			tenant: "org_1",
			eventName: "evt.alpha",
			upstreamId: "up_1",
			dataJson: JSON.stringify({ n: 1 }),
			scopeArgsJson: JSON.stringify({ project: "p1" }),
		});

		const used: string[] = [];
		const ref = (kind: "mutation" | "query", name: string) => {
			const r = kind === "mutation" ? mut(name) : qry(name);
			used.push(name);
			return r;
		};
		const component = {
			delivery: {
				claim: ref("mutation", "delivery:claim"),
				complete: ref("mutation", "delivery:complete"),
				endSubscription: ref("mutation", "delivery:endSubscription"),
				clearGap: ref("mutation", "delivery:clearGap"),
				scheduleNext: ref("mutation", "delivery:scheduleNext"),
			},
			verification: {
				begin: ref("mutation", "verification:begin"),
				complete: ref("mutation", "verification:complete"),
				isVerified: ref("query", "verification:isVerified"),
			},
			subscriptions: { signingSecrets: ref("query", "subscriptions:signingSecrets") },
			config: { getAuthorizeHandle: ref("query", "config:getAuthorizeHandle") },
		} as unknown as SenderComponent;

		const rec = scripted({
			reply: (req) => {
				const body = JSON.parse(req.bodyText) as { type?: string; challenge?: string };
				return body.type === "verification"
					? { status: 200, body: JSON.stringify({ challenge: body.challenge }) }
					: { status: 200 };
			},
		});
		const sender = createSender(component, rec.deps);
		const ctx = {
			runMutation: (r: unknown, a: unknown) =>
				t.mutation(r as ReturnType<typeof mut>, a as Record<string, unknown>),
			runQuery: (r: unknown, a: unknown) =>
				t.query(r as ReturnType<typeof qry>, a as Record<string, unknown>),
		};
		vi.setSystemTime(T0 + 1000);
		expect(await sender.run(ctx)).toBeNull();

		const kinds = rec.requests.map((r) => (JSON.parse(r.bodyText) as { type?: string }).type);
		expect(kinds).toEqual(["verification", undefined]);
		const rows = await t.run(async (c) => await c.db.query("outbox").collect());
		expect(rows.map((r) => r.status)).toEqual(["delivered"]);
		for (const name of [
			"delivery:claim",
			"delivery:complete",
			"delivery:scheduleNext",
			"verification:begin",
			"subscriptions:signingSecrets",
			"config:getAuthorizeHandle",
		]) {
			expect(used, name).toContain(name);
		}
	});

	test("verifyEndpoint refuses a blank principal or tenant before any network call", async () => {
		const rec = scripted({ reply: () => ({ status: 200 }) });
		const component = {
			delivery: {},
			verification: {},
			subscriptions: {},
			config: {},
		} as unknown as SenderComponent;
		const sender = createSender(component, rec.deps);
		let data: unknown;
		try {
			await sender.verifyEndpoint(
				{ runMutation: async () => null, runQuery: async () => null },
				{ principal: " ", tenant: "org_1", url: URL_A, secret: SECRET },
			);
		} catch (e) {
			data = e instanceof ConvexError ? e.data : e;
		}
		expect(JSON.stringify(data)).toContain("Forbidden");
		expect(rec.requests).toHaveLength(0);
	});
});
