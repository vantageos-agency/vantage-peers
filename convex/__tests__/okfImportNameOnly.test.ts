/// <reference types="vite/client" />
/**
 * An imported task or briefing takes its `orgId` from its namespace's segment.
 * When that segment names no known organisation, the row would carry a name and
 * no permanent ID: served only where no operator organisation exists
 * (self-host), refused `ORG_NOT_FOUND` everywhere else (task
 * k1768vhaqbsf7kvtb4z8xhx6818hg19t). One rule for `team/<x>` and `project/<x>`.
 */

import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { internal } from "../_generated/api";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("search"),
	),
);

type Kind = "self-host" | "cloud" | "undecidable";
const OPERATORS: Record<Kind, string[]> = {
	"self-host": [],
	cloud: ["op-a"],
	undecidable: ["op-a", "op-b"],
};
const PREFIXES = ["team", "project"] as const;
const TABLES = ["tasks", "briefingNotes"] as const;
type Table = (typeof TABLES)[number];
const DOOR: Record<Table, RegExp> = {
	tasks: /ORG_NOT_FOUND.*okfBundle:_insertImportedTask/,
	briefingNotes: /ORG_NOT_FOUND.*okfBundle:_insertImportedBriefing/,
};

async function seed(kind: Kind) {
	const t = convexTest(schema, modules);
	await t.run(async (ctx) => {
		const mapping = (
			slug: string,
			clerkOrgId: string | undefined,
			orgKind: "operator" | "client",
		) =>
			ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				...(clerkOrgId === undefined ? {} : { clerkOrgId }),
				displayName: slug,
				allowedOrchestrators: [],
				scopes: [],
				isActive: true,
				orgKind,
				createdAt: 1,
			});
		for (const slug of OPERATORS[kind]) {
			await mapping(slug, testClerkOrgId(slug), "operator");
		}
		await mapping("acme", testClerkOrgId("acme"), "client");
		await mapping("noid", undefined, "client");
	});
	return t;
}
type T = Awaited<ReturnType<typeof seed>>;

const write = (t: T, table: Table, namespace: string) =>
	table === "tasks"
		? t.mutation(internal.okfBundle._insertImportedTask, {
				reader: { isMaster: true, fleetWide: true, masterSource: "service-account" },
				namespace,
				title: "t",
				project: "p",
				assignedTo: "a",
				priority: "medium",
				status: "todo",
				createdBy: "a",
				contentHash: namespace,
				now: 1,
			})
		: t.mutation(internal.okfBundle._insertImportedBriefing, {
				reader: { isMaster: true, fleetWide: true, masterSource: "service-account" },
				namespace,
				title: "t",
				topic: "x",
				participants: [],
				content: "c",
				createdBy: "a",
				contentHash: namespace,
				now: 1,
			});

const written = (t: T, table: Table) =>
	t.run(async (ctx) =>
		(await ctx.db.query(table).collect()).map((r) => ({
			orgId: r.orgId,
			clerkOrgId: r.clerkOrgId,
		})),
	);

describe.each(TABLES)("%s import", (table) => {
	describe.each(PREFIXES)("%s/ namespace", (prefix) => {
		test("self-host: a segment naming no organisation is written as before", async () => {
			const t = await seed("self-host");
			await write(t, table, `${prefix}/ghost`);
			expect(await written(t, table)).toEqual([
				{ orgId: "ghost", clerkOrgId: undefined },
			]);
		});

		test.each(["cloud", "undecidable"] as const)(
			"%s: a segment naming no organisation is refused, nothing written",
			async (kind) => {
				const t = await seed(kind);
				await expect(write(t, table, `${prefix}/ghost`)).rejects.toThrow(
					DOOR[table],
				);
				expect(await written(t, table)).toEqual([]);
			},
		);

		test.each(["self-host", "cloud", "undecidable"] as const)(
			"%s: a known organisation is stamped, or refused without an ID",
			async (kind) => {
				const t = await seed(kind);
				await expect(write(t, table, `${prefix}/noid`)).rejects.toThrow(
					/ORG_MAPPING_NOT_FOUND/,
				);
				await write(t, table, `${prefix}/acme`);
				expect(await written(t, table)).toEqual([
					{ orgId: "acme", clerkOrgId: testClerkOrgId("acme") },
				]);
			},
		);
	});

	test.each(["self-host", "cloud", "undecidable"] as const)(
		"%s: the phase-1 namespace writes neither column",
		async (kind) => {
			const t = await seed(kind);
			await write(t, table, "project/elpi-corp");
			expect(await written(t, table)).toEqual([
				{ orgId: undefined, clerkOrgId: undefined },
			]);
		},
	);
});
