/// <reference types="vite/client" />
//
// The two internal fill instruments of clientOrgMapping.ts
// (`listMappingsForClerkIdFill`, `setClerkOrgId`) read `client_org_mapping`
// through the one adapter, convex/lib/authOrgMapping.ts.
//
// Where the table is read is measured by backend-doctor (CR-2, R-53), not here:
// a source scan would know one spelling of the read. These tests pin the
// BEHAVIOUR the move must keep: the list includes inactive rows, carries
// `orgKind` defaulted to "client" and refuses over its read cap;
// `setClerkOrgId` refuses an id that another row holds, active or not, also
// when two rows already share it. The adapter hands back both holders: a row
// whose own id is shared never reaches that read (the provisioning resolver
// refuses it first), so "both rows" is pinned on the adapter itself.
// Hermetic: no deployment is touched. Fictitious identifiers only.

import { describe, expect, test } from "vitest";
import { internal } from "../_generated/api";
import { orgMappingRowsForClerkOrgId } from "../lib/authOrgMapping";
import schema from "../schema";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync"),
	),
);
const NOW = 1_700_000_000_000;
// MAPPING_FILL_READ_CAP in convex/clientOrgMapping.ts.
const CAP = 1000;

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;

function mappingRow(slug: string, extra: Record<string, unknown> = {}) {
	return {
		clerkOrgSlug: slug,
		allowedOrchestrators: ["seat-x"],
		scopes: ["view-own-tasks"],
		displayName: slug,
		isActive: true,
		createdAt: NOW,
		...extra,
	};
}

async function seed(t: T) {
	await t.run(async (ctx) => {
		for (const row of [
			mappingRow("org-a", { clerkOrgId: "org_AAA1" }),
			mappingRow("org-inactive", { isActive: false, clerkOrgId: "org_OFF1" }),
			mappingRow("dup-1", { clerkOrgId: "org_DUP1" }),
			mappingRow("dup-2", { clerkOrgId: "org_DUP1" }),
			mappingRow("fresh"),
		]) {
			await ctx.db.insert("client_org_mapping", row);
		}
	});
}

async function seedCount(t: T, count: number) {
	await t.run(async (ctx) => {
		for (let i = 0; i < count; i++) {
			await ctx.db.insert("client_org_mapping", mappingRow(`org-${i}`));
		}
	});
}

describe("fill instruments keep their behaviour", () => {
	const list = internal.clientOrgMapping.listMappingsForClerkIdFill;
	const set = internal.clientOrgMapping.setClerkOrgId;

	test("listMappingsForClerkIdFill lists every row, inactive included, orgKind defaulted", async () => {
		const t = createT();
		await seed(t);
		const rows = await t.query(list, {});
		expect(rows).toHaveLength(5);
		const bySlug = new Map(rows.map((r) => [r.clerkOrgSlug, r]));
		expect(bySlug.get("org-inactive")).toMatchObject({
			isActive: false,
			clerkOrgId: "org_OFF1",
			orgKind: "client",
		});
		expect(bySlug.get("fresh")?.clerkOrgId).toBeNull();
	});

	test("listMappingsForClerkIdFill answers a table of exactly the cap", async () => {
		const t = createT();
		await seedCount(t, CAP);
		expect(await t.query(list, {})).toHaveLength(CAP);
	});

	test("listMappingsForClerkIdFill refuses a table over the cap", async () => {
		const t = createT();
		await seedCount(t, CAP + 1);
		await expect(t.query(list, {})).rejects.toThrow(/MAPPING_FILL_OVER_CAP/);
	});

	test("setClerkOrgId refuses an id another row holds, also when two rows already share it", async () => {
		const t = createT();
		await seed(t);
		for (const clerkOrgId of ["org_AAA1", "org_OFF1", "org_DUP1"]) {
			await expect(
				t.mutation(set, { clerkOrgSlug: "fresh", clerkOrgId }),
			).rejects.toThrow(/CLERK_ORG_ID_TAKEN/);
		}
		const ok = await t.mutation(set, {
			clerkOrgSlug: "fresh",
			clerkOrgId: "org_FRESH1",
		});
		expect(ok).toEqual({
			clerkOrgSlug: "fresh",
			previous: null,
			current: "org_FRESH1",
		});
	});

	test("the adapter hands back both holders of a shared id, as stored", async () => {
		const t = createT();
		await seed(t);
		const slugs = await t.run(async (ctx) =>
			(await orgMappingRowsForClerkOrgId(ctx, "org_DUP1")).map(
				(row) => row.clerkOrgSlug,
			),
		);
		expect(slugs).toEqual(["dup-1", "dup-2"]);
	});
});
