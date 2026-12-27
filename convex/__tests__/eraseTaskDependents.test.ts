/// <reference types="vite/client" />
//
// erase:eraseRow on a task releases what pointed at it. Task k178me753hrgdfyef9chs868xd8hgp4w.
//
// Before: the row was deleted and two references survived. A task whose `dependsOn` listed it
// was skipped by next_task forever (a dependency that does not exist is not done) while
// tasks:start let the same task start, and a task `blockedOnTaskId` it stayed blocked on a row
// that no longer exists, never auto-released.
//
// POLES
//   (a) DEPENDENT       A depends on B, B erased by its org admin: A is handed out, dependsOn drops B
//   (b) BLOCKED WAITER  C blocked on B, B erased: C leaves blocked exactly as when a blocker completes
//   (c) OTHER ORG       a task of ANOTHER org that lists B is untouched (guard pole)
//   (d) REFUSED         a non-author member's refused erase changes no dependent (guard pole)

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { seedRosterAgents } from "../../tests/lib/seedRosterAgents";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { CHAIN_SCAN_CAP } from "../lib/eraseRow";
import schema from "../schema";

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

const SERVICE = process.env.CLERK_SERVICE_ACCOUNT_USER_ID as string;
const A = "erase-dep-org-a";
const B = "erase-dep-org-b";
const ALICE = "alice";
const CAROL = "carol";
const BOB = "bob";
const H_ADMIN_A = "a".repeat(64);
const H_MEMBER_A = "b".repeat(64);

let t: T;
let agents: Record<string, Id<"agents">>;

beforeEach(async () => {
	vi.useFakeTimers();
	t = createT();
	const now = Date.now();
	await t.run(async (ctx) => {
		await ctx.db.insert("memberWriterRoles", {
			roles: ["org:admin", "org:editor"],
			updatedAt: Date.now(),
		});
		for (const [slug, roster] of [
			[A, [ALICE, CAROL]],
			[B, [BOB]],
		] as const) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [...roster],
				scopes: ["vantage:read", "vantage:write", "view-own-tasks", "view-own-missions"],
				displayName: slug,
				isActive: true,
				createdAt: now,
			});
		}
		const base = {
			clientId: "c",
			scopes: ["vantage:read", "vantage:write"],
			scopeProfile: "person",
			fromAllowList: [ALICE],
			expiresAt: now + 3_600_000,
			createdAt: now,
			principal: "person" as const,
			namespaceReadPrefixes: [`team/${A}`],
			namespaceWritePrefixes: [`team/${A}`],
			clerkOrgSlug: A,
		};
		await ctx.db.insert("oauth_access_tokens", {
			...base,
			tokenHash: H_ADMIN_A,
			userId: "user_admin_a",
			orgRole: "org:admin",
		});
		await ctx.db.insert("oauth_access_tokens", {
			...base,
			tokenHash: H_MEMBER_A,
			userId: "user_member_a",
			orgRole: "org:member",
		});
	});
	agents = await seedRosterAgents(t);
});
afterEach(() => {
	vi.useRealTimers();
});

const service = () => t.withIdentity({ subject: SERVICE });
const eraseAs = (hash: string, rowId: string) =>
	service().mutation(api.erase.eraseRow, {
		table: "tasks",
		rowId,
		__actingOrg: testClerkOrgId(A),
		verifiedPerson: { accessTokenHash: hash },
	} as never);

type Seed = {
	title: string;
	org: string;
	assignee: string;
	createdBy?: string;
	status?: "todo" | "blocked";
	dependsOn?: Id<"tasks">[];
	blockedOnTaskId?: Id<"tasks">;
};
const seed = (s: Seed): Promise<Id<"tasks">> =>
	t.run((ctx) =>
		ctx.db.insert("tasks", {
			title: s.title,
			assignedTo: s.assignee,
			assignedToId: agents[`${s.org}/${s.assignee}`],
			priority: "medium",
			status: s.status ?? "todo",
			createdBy: s.createdBy ?? "someone",
			createdAt: Date.now(),
			updatedAt: Date.now(),
			orgId: s.org,
			clerkOrgId: testClerkOrgId(s.org),
			...(s.dependsOn !== undefined ? { dependsOn: s.dependsOn } : {}),
			...(s.blockedOnTaskId !== undefined ? { blockedOnTaskId: s.blockedOnTaskId } : {}),
		}),
	);
const row = (id: Id<"tasks">) => t.run((ctx) => ctx.db.get(id));

// next_task as the org's own editor, reading the assignee's queue
const nextFor = (agent: string, org: string) =>
	t
		.withIdentity({
			subject: `p-editor-${org}`,
			organizationId: org,
			org_id: testClerkOrgId(org),
			org_role: "org:editor",
		} as Parameters<typeof t.withIdentity>[0])
		.query(api.tasks.nextForAssignee, { assignedTo: agent });

describe("erasing a task releases what pointed at it", () => {
	test("(a) a task that depends on the erased one is handed out, and no longer lists it", async () => {
		const b = await seed({ title: "B prerequisite", org: A, assignee: CAROL });
		const a = await seed({ title: "A dependent", org: A, assignee: ALICE, dependsOn: [b] });
		// the guard: while B exists, A is not ready
		expect((await nextFor(ALICE, A)).found).toBe(false);

		const result = (await eraseAs(H_ADMIN_A, b)) as { cascaded: Record<string, number> };

		expect((await row(b)) === null).toBe(true);
		expect((await row(a))?.dependsOn ?? []).not.toContain(b);
		const next = (await nextFor(ALICE, A)) as { found: boolean; task?: { _id: string } };
		expect(next.found).toBe(true);
		expect(next.task?._id).toBe(a);
		expect(result.cascaded.dependentsUnlinked).toBe(1);
	});

	test("(a2) only the erased id leaves dependsOn; the other prerequisites stay", async () => {
		const b = await seed({ title: "B", org: A, assignee: CAROL });
		const other = await seed({ title: "other prerequisite", org: A, assignee: CAROL });
		const a = await seed({ title: "A", org: A, assignee: ALICE, dependsOn: [other, b] });
		await eraseAs(H_ADMIN_A, b);
		expect((await row(a))?.dependsOn).toEqual([other]);
	});

	test("(b) a task blocked on the erased one leaves blocked exactly as when a blocker completes", async () => {
		const b = await seed({ title: "B blocker", org: A, assignee: CAROL });
		const c = await seed({
			title: "C waiter",
			org: A,
			assignee: ALICE,
			status: "blocked",
			blockedOnTaskId: b,
		});

		const result = (await eraseAs(H_ADMIN_A, b)) as { cascaded: Record<string, number> };

		const after = await row(c);
		expect(after?.status).toBe("todo");
		expect(after?.blockedOnTaskId).toBeUndefined();
		expect(result.cascaded.blockedReleased).toBe(1);
		// the same notice the completion path writes: one message to the waiter's assignee
		const notices = await t.run((ctx) =>
			ctx.db
				.query("messages")
				.collect()
				.then((rows) => rows.filter((m) => m.content.includes(`UNBLOCKED: task ${c}`))),
		);
		expect(notices).toHaveLength(1);
		expect(notices[0].channel).toBe(ALICE);
	});

	test("(c) GUARD: a task of another org that lists the erased id is untouched", async () => {
		const b = await seed({ title: "B", org: A, assignee: CAROL });
		const foreignDependent = await seed({ title: "foreign dependent", org: B, assignee: BOB, dependsOn: [b] });
		const foreignWaiter = await seed({
			title: "foreign waiter",
			org: B,
			assignee: BOB,
			status: "blocked",
			blockedOnTaskId: b,
		});
		const result = (await eraseAs(H_ADMIN_A, b)) as { cascaded: Record<string, number> };
		expect((await row(foreignDependent))?.dependsOn).toEqual([b]);
		const waiter = await row(foreignWaiter);
		expect(waiter?.status).toBe("blocked");
		expect(waiter?.blockedOnTaskId).toBe(b);
		expect(result.cascaded.dependentsUnlinked ?? 0).toBe(0);
		expect(result.cascaded.blockedReleased ?? 0).toBe(0);
	});

	test("(d) GUARD: a refused erase (non-author member) changes no dependent", async () => {
		const b = await seed({ title: "B", org: A, assignee: CAROL, createdBy: "someone-else" });
		const a = await seed({ title: "A", org: A, assignee: ALICE, dependsOn: [b] });
		const c = await seed({
			title: "C",
			org: A,
			assignee: ALICE,
			status: "blocked",
			blockedOnTaskId: b,
		});
		await expect(eraseAs(H_MEMBER_A, b)).rejects.toThrow();
		expect((await row(b)) !== null).toBe(true);
		expect((await row(a))?.dependsOn).toEqual([b]);
		expect((await row(c))?.status).toBe("blocked");
		expect((await row(c))?.blockedOnTaskId).toBe(b);
	});

	// ── an organisation too large to be read whole: refuse, never unlink a subset ──
	// The scan reads each LIVE status of the caller's organisation, the erased row included.
	const fill = (count: number, org: string, assignee: string) =>
		t.run(async (ctx) => {
			for (let i = 0; i < count; i++) {
				await ctx.db.insert("tasks", {
					title: `filler ${i}`,
					assignedTo: assignee,
					priority: "medium",
					status: "todo",
					createdBy: "someone",
					createdAt: Date.now(),
					updatedAt: Date.now(),
					orgId: org,
					clerkOrgId: testClerkOrgId(org),
				});
			}
		});

	test("(e) past the scan cap (2001 todo tasks) the erase is refused ERASE_TASK_SCAN_TOO_LARGE, nothing patched", async () => {
		const b = await seed({ title: "B", org: A, assignee: CAROL });
		const a = await seed({ title: "A", org: A, assignee: ALICE, dependsOn: [b] });
		const c = await seed({ title: "C", org: A, assignee: ALICE, status: "blocked", blockedOnTaskId: b });
		await fill(CHAIN_SCAN_CAP - 1, A, CAROL); // B + A + 1999 = 2001 todo
		await expect(eraseAs(H_ADMIN_A, b)).rejects.toThrow(/ERASE_TASK_SCAN_TOO_LARGE/);
		expect((await row(b)) !== null).toBe(true);
		expect((await row(a))?.dependsOn).toEqual([b]);
		expect((await row(c))?.status).toBe("blocked");
		expect((await row(c))?.blockedOnTaskId).toBe(b);
	});

	test("(f) exactly at the cap (2000 todo tasks) the erase is served", async () => {
		const b = await seed({ title: "B", org: A, assignee: CAROL });
		const a = await seed({ title: "A", org: A, assignee: ALICE, dependsOn: [b] });
		await fill(CHAIN_SCAN_CAP - 2, A, CAROL); // B + A + 1998 = 2000 todo
		await eraseAs(H_ADMIN_A, b);
		expect((await row(b)) === null).toBe(true);
		expect((await row(a))?.dependsOn).toEqual([]);
	});

	test("(g) 2001 tasks in ANOTHER organisation do not count: the erase is served", async () => {
		const b = await seed({ title: "B", org: A, assignee: CAROL });
		await fill(CHAIN_SCAN_CAP + 1, B, BOB);
		await eraseAs(H_ADMIN_A, b);
		expect((await row(b)) === null).toBe(true);
	});
});
