/// <reference types="vite/client" />
//
// Task k17bcdzxhf7v013dyb3y62x3t98mm0gn: a durable export started by a caller
// holding no organisation ID is never filed as the fleet's. convex-test has no
// `createFunctionHandle` and cannot run the engine component, so both are stood
// in for; what is asserted is the tenant the start door files the job under.

import { describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { api } from "../_generated/api";
import schema from "../schema";

const filed: string[] = [];

vi.mock("convex/server", async (original) => ({
	...(await original<typeof import("convex/server")>()),
	createFunctionHandle: async () => "function://step",
}));
vi.mock("../lib/auth", async (original) => {
	const real = await original<typeof import("../lib/auth")>();
	return {
		...real,
		// A member scope whose organisation has no permanent ID, with the
		// namespace gate passed: the state the start door's fallback answers.
		withOrgScope: async () => ({
			userId: "user-no-id",
			orgSlug: "acme",
			allowedOrchestrators: [],
			allowedAgentIds: [],
			fleetWide: false,
			scopes: [],
			isMaster: false,
		}),
		requireTenantNamespace: () => {},
	};
});
vi.mock("../lib/functions", async (original) => {
	const real = await original<typeof import("../lib/functions")>();
	type Def = { handler: (ctx: object, args: object) => unknown };
	const build = real.mutation as unknown as (def: Def) => unknown;
	return {
		...real,
		// The engine's `start` is the one runMutation of the start door.
		mutation: (def: Def) =>
			build({
				...def,
				handler: (ctx: object, args: object) =>
					def.handler(
						{
							...ctx,
							runMutation: async (_ref: unknown, a: { orgId: string }) => {
								filed.push(a.orgId);
								return "job-1";
							},
						},
						args,
					),
			}),
	};
});

const modules = import.meta.glob([
	"../**/*.ts",
	"!../**/ragSync.ts",
	"!../__tests__/**",
]);

describe("a durable export started without an organisation ID", () => {
	test("is filed under a tenant that is not the fleet's", async () => {
		const t = convexTest(schema, modules);
		// biome-ignore lint/suspicious/noExplicitAny: codegen-lag, as in okfBundleDurable.test.ts
		const start = (api as any).okfBundleDurable.startOkfBundleExportDurable;
		await t
			.withIdentity({ subject: "user-no-id" })
			.mutation(start, { namespace: "team/acme", totalSteps: 3 });
		expect(filed).toEqual(["no-org-id"]);
		const progress = await t.run(async (ctx) =>
			ctx.db.query("okfDurableExportProgress").collect(),
		);
		expect(progress.map((p) => p.orgId)).toEqual(["no-org-id"]);
	});
});
