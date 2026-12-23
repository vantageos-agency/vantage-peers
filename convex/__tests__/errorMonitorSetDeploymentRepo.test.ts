/// <reference types="vite/client" />
/**
 * errorMonitor:setDeploymentRepo -- corrects the repository name of one
 * `monitoredDeployments` row, selected by its row ID, and nothing else.
 *
 * Poles:
 *   - the change leaves every other field identical, on an inactive row that
 *     holds a cursor and on an active one, and leaves a neighbour row alone
 *     even when that neighbour carries the same name;
 *   - each refusal carries its code and writes nothing;
 *   - the function is internal: no client can reach it.
 */
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { resolveFunctionVisibility } from "../errorMonitorFunctionVisibility";
import { BACKEND_FUNCTIONS } from "../lib/backendManifest";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);
const makeT = () => convexTest(schema, modules);
type T = ReturnType<typeof makeT>;

const NAME = "prod-logs";
const OLD_REPO = "old-owner/vantage-peers";
const NEW_REPO = "vantageos-agency/vantage-peers";
const CREATED = Date.UTC(2026, 10, 29, 10, 0, 0);

async function seedRow(
	t: T,
	row: { active: boolean; lastCursor?: number },
): Promise<Id<"monitoredDeployments">> {
	return await t.run(async (ctx) =>
		ctx.db.insert("monitoredDeployments", {
			name: NAME,
			deploymentUrl: "https://example.convex.cloud",
			deployKeyEnvVar: "TEST_DEPLOY_KEY",
			githubRepo: OLD_REPO,
			orchestrator: "sigma",
			active: row.active,
			...(row.lastCursor !== undefined ? { lastCursor: row.lastCursor } : {}),
			createdAt: CREATED,
		}),
	);
}

// The monitor's health markers live in errorMonitorConfig, keyed by deployment.
async function seedHealth(t: T) {
	await t.run(async (ctx) => {
		await ctx.db.insert("errorMonitorConfig", {
			key: `monitorPollOk:${NAME}`,
			value: [NAME],
			updatedAt: CREATED,
		});
	});
}

const snapshot = async (t: T) =>
	await t.run(async (ctx) => ({
		deployments: await ctx.db.query("monitoredDeployments").collect(),
		config: await ctx.db.query("errorMonitorConfig").collect(),
	}));

async function refusalOf(run: Promise<unknown>): Promise<string> {
	try {
		await run;
	} catch (e) {
		// A coded ConvexError carries its text in `data`; anything else is shown
		// by its message, so a wrong failure is readable.
		const { data, message } = e as { data?: unknown; message?: string };
		if (data === undefined) return `UNCODED ${message}`;
		// convex-test hands `data` back JSON-encoded.
		const text = String(data);
		return text.startsWith('"') ? (JSON.parse(text) as string) : text;
	}
	throw new Error("expected a refusal, got a success");
}

describe("setDeploymentRepo -- changes githubRepo and nothing else", () => {
	test.each([
		{ label: "an inactive row with a cursor", active: false, lastCursor: 42 },
		{ label: "an active row with a cursor", active: true, lastCursor: 7 },
		{ label: "an active row never polled", active: true },
	])("$label", async ({ active, lastCursor }) => {
		const t = makeT();
		// The neighbour is seeded first and has the same name and repository, so
		// a selection by name would reach it instead of the row asked for.
		const neighbour = await seedRow(t, { active: !active, lastCursor: 99 });
		const id = await seedRow(t, { active, lastCursor });
		await seedHealth(t);
		const before = await snapshot(t);

		const result = await t.mutation(internal.errorMonitor.setDeploymentRepo, {
			deploymentId: id,
			expectedRepo: OLD_REPO,
			githubRepo: NEW_REPO,
		});

		expect(result).toEqual({ before: OLD_REPO, after: NEW_REPO });
		const after = await snapshot(t);
		expect(after.deployments).toStrictEqual(
			before.deployments.map((d) =>
				d._id === id ? { ...d, githubRepo: NEW_REPO } : d,
			),
		);
		expect(after.deployments.find((d) => d._id === neighbour)).toStrictEqual(
			before.deployments.find((d) => d._id === neighbour),
		);
		expect(after.config).toStrictEqual(before.config);
	});
});

describe("setDeploymentRepo -- each refusal carries its code and writes nothing", () => {
	test("DEPLOYMENT_NOT_FOUND: the ID names no row", async () => {
		const t = makeT();
		await seedRow(t, { active: true, lastCursor: 1 });
		const gone = await seedRow(t, { active: false });
		await t.run(async (ctx) => {
			await ctx.db.delete(gone);
		});
		const before = await snapshot(t);
		const refusal = await refusalOf(
			t.mutation(internal.errorMonitor.setDeploymentRepo, {
				deploymentId: gone,
				expectedRepo: OLD_REPO,
				githubRepo: NEW_REPO,
			}),
		);
		expect(refusal).toMatch(/^DEPLOYMENT_NOT_FOUND: /);
		expect(refusal).toContain("errorMonitor:setDeploymentRepo");
		expect(await snapshot(t)).toStrictEqual(before);
	});

	test("DEPLOYMENT_REPO_MISMATCH: the row holds another repository than expected", async () => {
		const t = makeT();
		const id = await seedRow(t, { active: false, lastCursor: 42 });
		const before = await snapshot(t);
		const refusal = await refusalOf(
			t.mutation(internal.errorMonitor.setDeploymentRepo, {
				deploymentId: id,
				expectedRepo: "someone-else/vantage-peers",
				githubRepo: NEW_REPO,
			}),
		);
		expect(refusal).toMatch(/^DEPLOYMENT_REPO_MISMATCH: /);
		expect(refusal).toContain(OLD_REPO);
		expect(await snapshot(t)).toStrictEqual(before);
	});

	test.each([
		"vantage-peers",
		"",
		"vantageos-agency/",
		"/vantage-peers",
		"vantageos-agency/vantage-peers/issues",
		"https://github.com/vantageos-agency/vantage-peers",
		" vantageos-agency/vantage-peers",
	])("INVALID_REPO: %j is not owner/name", async (githubRepo) => {
		const t = makeT();
		const id = await seedRow(t, { active: true, lastCursor: 42 });
		const before = await snapshot(t);
		const refusal = await refusalOf(
			t.mutation(internal.errorMonitor.setDeploymentRepo, {
				deploymentId: id,
				expectedRepo: OLD_REPO,
				githubRepo,
			}),
		);
		expect(refusal).toMatch(/^INVALID_REPO: /);
		expect(await snapshot(t)).toStrictEqual(before);
	});
});

describe("setDeploymentRepo -- internal, no client can call it", () => {
	test("registered internal, and absent from the public function manifest", () => {
		expect(resolveFunctionVisibility("errorMonitor:setDeploymentRepo")).toBe(
			"internal",
		);
		expect(BACKEND_FUNCTIONS).not.toContain("errorMonitor:setDeploymentRepo");
		// The manifest is the right instrument: it does list this module's public doors.
		expect(BACKEND_FUNCTIONS).toContain("errorMonitor:addDeployment");
	});
});
