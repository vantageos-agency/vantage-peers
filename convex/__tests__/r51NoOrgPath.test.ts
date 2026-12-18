/// <reference types="vite/client" />
/**
 * R-51 — THE NO-ORGANISATION PATH OF A PUBLIC WRITE, AND THE TRUTH OF THE
 * CLAIM THAT JUSTIFIES IT.
 *
 * A public mutation that throws for a caller with no organisation carries a
 * `write-contract` marker saying why no client render can reach the throw. The
 * marker is a CLAIM about the dashboard, and nothing checked it: seven task
 * doors and a dozen others said "0 hits in vantage-peers-dashboard" while the
 * dashboard calls them through `useMutation` (`components/tasks/task-detail-
 * sheet.tsx:219-223`, among others). A false claim of absence is how a real
 * caller gets exempted without anyone having looked.
 *
 * TWO PARTS.
 *
 * 1. THE CLAIM. `DASHBOARD_CALLED` is the inventory of public mutations the
 *    dashboard calls, measured, per door, with:
 *      git -C vantage-peers-dashboard grep -nE "api\.<module>\.<fn>\b" origin/main \
 *        -- app components hooks lib contexts providers
 *    at dashboard origin/main 7bdae4b (2026-12-18). The marker of every door in
 *    it must NOT say the dashboard has no caller (`0 hits in
 *    vantage-peers-dashboard`, `MCP-transport-only`, `no caller exists outside
 *    convex-test`) and MUST carry a dashboard call site, so the next reader
 *    checks a real file and not an assertion.
 *
 * 2. THE BEHAVIOUR. A write has no empty shape, so the refusal stays a RAISE
 *    (`.claude/rules/refusal-is-distinguishable-from-absence.md`). For the doors
 *    whose markers were false, a signed-in caller with no organisation, and an
 *    anonymous caller, are each refused `RBAC_DENIED`/`AUTH_REQUIRED` and the
 *    table is left UNCHANGED. Neither pole runs as the service account.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ConvexError } from "convex/values";
import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { api } from "../_generated/api";
import schema from "../schema";

const CONVEX_DIR = resolve(__dirname, "..");

/** Public mutations the dashboard calls (module -> functions). */
const DASHBOARD_CALLED: Record<string, readonly string[]> = {
	agents: [
		"registerAgent",
		"setAgentAddress",
		"deactivateAgent",
		"reactivateAgent",
		"renameAgent",
	],
	briefingNotes: ["create", "deleteBriefingNote", "update"],
	businessUnits: ["create", "update", "remove"],
	diary: ["write", "deleteDiary"],
	githubRepoMapping: ["add"],
	kbMutations: [
		"generateUploadUrl",
		"generateUploadUrlWithTicket",
		"claimUpload",
	],
	messages: ["sendMessage", "markAsRead", "deleteMessage"],
	missions: ["create", "update", "updateStatus"],
	oauth: ["provisionOrganization"],
	recurringTasks: ["create", "update", "pause", "resume", "remove"],
	tasks: [
		"create",
		"update",
		"reorderQueue",
		"blockTask",
		"complete",
		"failTask",
		"start",
		"pause",
		"resume",
		"deleteTask",
	],
};

const NO_DASHBOARD_CLAIM =
	/0 hits in (?:the )?vantage-peers-dashboard|0 dashboard hit|MCP-transport-only|no caller exists outside convex-test/;

/** The `write-contract` marker text of `export const <fn> = mutation(` in a module. */
function markerOf(moduleName: string, fn: string): string | null {
	const source = readFileSync(resolve(CONVEX_DIR, `${moduleName}.ts`), "utf8");
	const open = new RegExp(`^export const ${fn} = mutation\\(`, "m").exec(
		source,
	);
	if (!open) return null;
	const rest = source.slice(open.index + open[0].length);
	const next = rest.search(/^export const /m);
	const block = next === -1 ? rest : rest.slice(0, next);
	const at = block.indexOf("write-contract");
	if (at === -1) return null;
	// The marker is a run of `//` comment lines.
	const lines = block.slice(at).split("\n");
	const out = [lines[0]];
	for (const line of lines.slice(1)) {
		if (!line.trim().startsWith("//")) break;
		out.push(line);
	}
	return out.join("\n");
}

/** A dashboard call-site citation: a dashboard source path with its line. */
const DASHBOARD_CALL_SITE =
	/\b(?:components|app|hooks|lib|contexts|providers)\/[\w\-./[\]]+\.tsx?:\d+/;

describe("R-51 every dashboard-reached door carries a marker that names its dashboard call site", () => {
	for (const [moduleName, fns] of Object.entries(DASHBOARD_CALLED)) {
		for (const fn of fns) {
			test(`${moduleName}:${fn} has a marker, does not deny the dashboard caller, and cites it`, () => {
				const marker = markerOf(moduleName, fn);
				// A listed door the dashboard reaches must say why no pre-org
				// shell can reach its throw: a missing marker is a failure.
				expect(marker, `${moduleName}:${fn} has no marker`).not.toBeNull();
				expect(marker).not.toMatch(NO_DASHBOARD_CLAIM);
				expect(marker, `${moduleName}:${fn}`).toMatch(DASHBOARD_CALL_SITE);
			});
		}
	}

	test("the inventory lists every door and each one resolves (not vacuous)", () => {
		const all = Object.entries(DASHBOARD_CALLED).flatMap(([m, fns]) =>
			fns.map((fn) => `${m}:${fn}`),
		);
		expect(all.length).toBe(40);
		const missing = Object.entries(DASHBOARD_CALLED).flatMap(([m, fns]) =>
			fns.filter((fn) => markerOf(m, fn) === null).map((fn) => `${m}:${fn}`),
		);
		expect(missing).toEqual([]);
	});
});

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);
const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;

const SERVICE_ACCOUNT_USER_ID = "test-service-account-user-id";
const PRE_ORG: string = "signed-in-user-with-no-organisation-yet";
if (PRE_ORG === SERVICE_ACCOUNT_USER_ID) {
	throw new Error(
		"test-integrity: the pre-org subject must not be the service account",
	);
}
const NOW = 1_748_390_400_000;

const asPreOrg = (t: T) =>
	t.withIdentity({ subject: PRE_ORG } as Parameters<typeof t.withIdentity>[0]);

async function outcome(write: () => Promise<unknown>): Promise<string> {
	try {
		await write();
		return "SUCCESS";
	} catch (e) {
		return String((e as ConvexError<string>).data ?? e);
	}
}

const seedTask = (t: T) =>
	t.run((ctx) =>
		ctx.db.insert("tasks", {
			title: "seed task",
			assignedTo: "seat-a",
			priority: "medium",
			status: "todo",
			createdBy: "seat-a",
			createdAt: NOW,
			updatedAt: NOW,
		} as never),
	);

const taskSnapshot = (t: T) =>
	t.run(async (ctx) => JSON.stringify(await ctx.db.query("tasks").collect()));

const REFUSED = /RBAC_DENIED|AUTH_REQUIRED/;

describe("R-51 no-organisation path of the doors whose marker was false", () => {
	type Door = {
		name: string;
		call: (
			c: Pick<T, "mutation">,
			taskId: Awaited<ReturnType<typeof seedTask>>,
		) => Promise<unknown>;
	};
	const doors: Door[] = [
		{
			name: "tasks:create",
			call: (c) =>
				c.mutation(api.tasks.create, {
					title: "t",
					assignedTo: "seat-a",
					priority: "medium",
					status: "todo",
					createdBy: "seat-a",
				} as never),
		},
		{
			name: "tasks:update",
			call: (c, taskId) => c.mutation(api.tasks.update, { taskId, title: "x" }),
		},
		{
			name: "tasks:blockTask",
			call: (c, taskId) => c.mutation(api.tasks.blockTask, { taskId }),
		},
		{
			name: "tasks:failTask",
			call: (c, taskId) =>
				c.mutation(api.tasks.failTask, { taskId, failureNote: "n" }),
		},
		{
			name: "tasks:pause",
			call: (c, taskId) => c.mutation(api.tasks.pause, { taskId }),
		},
		{
			name: "tasks:resume",
			call: (c, taskId) => c.mutation(api.tasks.resume, { taskId }),
		},
		{
			name: "tasks:deleteTask",
			call: (c, taskId) => c.mutation(api.tasks.deleteTask, { taskId }),
		},
		{
			name: "kbMutations:generateUploadUrl",
			call: (c) =>
				c.mutation(api.kbMutations.generateUploadUrl, {
					orgId: "org-a",
					namespace: "kb/x",
				}),
		},
	];

	for (const door of doors) {
		test(`${door.name}: signed in with no organisation is refused and nothing is written`, async () => {
			const t = createT();
			const taskId = await seedTask(t);
			const before = await taskSnapshot(t);
			const result = await outcome(() => door.call(asPreOrg(t), taskId));
			expect(result).toMatch(REFUSED);
			expect(await taskSnapshot(t)).toBe(before);
		});

		test(`${door.name}: an anonymous caller is refused, never served and never an empty success`, async () => {
			const t = createT();
			const taskId = await seedTask(t);
			const before = await taskSnapshot(t);
			const result = await outcome(() => door.call(t, taskId));
			expect(result).not.toBe("SUCCESS");
			expect(result).toMatch(REFUSED);
			expect(await taskSnapshot(t)).toBe(before);
		});
	}
});
