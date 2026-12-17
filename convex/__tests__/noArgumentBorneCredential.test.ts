/// <reference types="vite/client" />
// allow-missing-refs: new test file created by the specialist
/**
 * No live agent credential travels as a declared argument on a public function
 * (task k17a9w20vqxe1qtn5e42nkpyh18fdz5a).
 *
 * POLES
 *   REJECTED   tasks:start and messages:sendMessage refuse a call carrying
 *              `agentCredentialSecret` at the validator (the extra field is named).
 *   SWEEP      none of the 14 formerly-carrying public registrations declares
 *              `agentCredentialSecret` in its args validator.
 *   GRANTED    a non-master, org-bound agent proven by verifiedActor on the
 *              service transport still succeeds on both doors.
 *   REFUSED    a registered sender with no proof, or proven as another agent, is refused.
 *
 * The identity under test is an ORDINARY org member / service transport bound to
 * an ordinary org, never master: checkActorBinding returns early on
 * isMasterScope, so a master test would prove nothing.
 */

import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import schema from "../schema";
import * as messages from "../messages";
import * as tasks from "../tasks";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

type T = ReturnType<typeof convexTest>;
const createT = (): T =>
	convexTest(schema, modules) as unknown as ReturnType<typeof convexTest>;

const TASK_DOORS = [
	"attachReviewArtifact",
	"blockTask",
	"bulkComplete",
	"checkout",
	"complete",
	"correctSegment",
	"create",
	"deleteTask",
	"failTask",
	"pause",
	"resume",
	"start",
	"update",
] as const;

const adminOf = (t: T, org: string) =>
	t.withIdentity({
		subject: `admin-of-${org}`,
		org_slug: org,
		org_id: testClerkOrgId(org),
		org_role: "org:admin",
	} as Parameters<typeof t.withIdentity>[0]);

const memberOf = (t: T, org: string) =>
	t.withIdentity({
		subject: `reader-of-${org}`,
		organizationId: org,
		org_id: testClerkOrgId(org),
	} as Parameters<typeof t.withIdentity>[0]);

const asServiceAccount = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" });

async function world() {
	const t = createT();
	for (const org of ["org-a", "org-b"]) {
		await t.run(async (ctx) => {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: org,
				clerkOrgId: testClerkOrgId(org),
				allowedOrchestrators: ["clio", "vera", "recipient-role"],
				scopes: ["view-own-tasks"],
				displayName: org,
				isActive: true,
				createdAt: Date.now(),
			});
		});
	}
	for (const p of ["clio", "vera", "recipient-role"]) {
		await t.run(async (ctx) => {
			await ctx.db.insert("profiles", {
				orchestratorId: p,
				name: p,
				static: { role: p, workspace: "test", capabilities: [] },
				dynamic: { lastSeen: Date.now(), sessionCount: 1 },
			});
		});
	}
	const clio = await adminOf(t, "org-a").mutation(api.agents.registerAgent, {
		name: "clio",
	});
	const vera = await adminOf(t, "org-a").mutation(api.agents.registerAgent, {
		name: "vera",
	});
	// The task is created through the service transport proven as clio, so its
	// creator/assignee actor ids are clio's row, exactly as a live seat writes it.
	const taskId = await (asServiceAccount(t) as unknown as T).mutation(
		api.tasks.create as never,
		{
			title: "seed",
			assignedTo: "clio",
			project: "test-project",
			createdBy: "clio",
			priority: "medium",
			status: "todo",
			verifiedActor: { agentId: clio, orgSlug: "org-a" },
		} as never,
	);
	return { t, clio, vera, taskId };
}

async function errorText(p: Promise<unknown>): Promise<string> {
	try {
		await p;
	} catch (e) {
		return e instanceof ConvexError ? String(e.data) : String(e);
	}
	return "NO_ERROR";
}

describe("REJECTED: a call carrying agentCredentialSecret is refused at the validator", () => {
	test("tasks:start names the extra field", async () => {
		const { t, taskId } = await world();
		const text = await errorText(
			memberOf(t, "org-a").mutation(api.tasks.start as never, {
				taskId,
				callerOrchestrator: "clio",
				agentCredentialSecret: "x",
			} as never),
		);
		expect(text).toMatch(/agentCredentialSecret/);
		expect(text).toMatch(/extra field|unexpected field|Validator error/i);
	});

	test("messages:sendMessage names the extra field", async () => {
		const { t } = await world();
		const text = await errorText(
			memberOf(t, "org-a").mutation(api.messages.sendMessage as never, {
				from: "clio",
				channel: "recipient-role",
				content: "hello",
				agentCredentialSecret: "x",
			} as never),
		);
		expect(text).toMatch(/agentCredentialSecret/);
		expect(text).toMatch(/extra field|unexpected field|Validator error/i);
	});
});

describe("SWEEP: no formerly-carrying public registration declares agentCredentialSecret", () => {
	const regs: Array<[string, { exportArgs?: () => string }]> = [
		...TASK_DOORS.map(
			(n): [string, { exportArgs?: () => string }] => [
				`tasks:${n}`,
				(tasks as unknown as Record<string, { exportArgs?: () => string }>)[n],
			],
		),
		[
			"messages:sendMessage",
			messages.sendMessage as unknown as { exportArgs?: () => string },
		],
	];
	test("the list is the 14 named doors, each exposing its validator", () => {
		expect(regs).toHaveLength(14);
		for (const [, r] of regs) expect(typeof r.exportArgs).toBe("function");
	});
	test.each(regs)("%s", (_name, reg) => {
		expect(reg.exportArgs?.() ?? "").not.toMatch(/agentCredentialSecret/);
	});
});

describe("GRANTED / REFUSED under a non-master identity", () => {
	type Door = (
		t: T,
		taskId: Id<"tasks">,
		as: string,
		proof: Record<string, unknown>,
	) => Promise<unknown>;
	const doors: Array<[string, Door]> = [
		[
			"tasks:start",
			(t, taskId, as, proof) =>
				t.mutation(api.tasks.start as never, {
					taskId,
					callerOrchestrator: as,
					...proof,
				} as never),
		],
		[
			"messages:sendMessage",
			(t, _id, as, proof) =>
				t.mutation(api.messages.sendMessage as never, {
					from: as,
					channel: "recipient-role",
					content: "hello",
					...proof,
				} as never),
		],
	];

	test.each(doors)(
		"%s: verifiedActor on the service transport, bound to ordinary org-a, SUCCEEDS",
		async (_n, call) => {
			const { t, clio, taskId } = await world();
			const text = await errorText(
				call(asServiceAccount(t) as unknown as T, taskId, "clio", {
					verifiedActor: { agentId: clio, orgSlug: "org-a" },
				}),
			);
			expect(text).toBe("NO_ERROR");
		},
	);

	test.each(doors)(
		"%s: a registered sender with no proof is refused AGENT_CREDENTIAL_REQUIRED",
		async (_n, call) => {
			const { t, taskId } = await world();
			const text = await errorText(
				call(memberOf(t, "org-a") as unknown as T, taskId, "clio", {}),
			);
			expect(text).toMatch(/AGENT_CREDENTIAL_REQUIRED/);
		},
	);

	test.each(doors)(
		"%s: verifiedActor of another agent is refused AGENT_IDENTITY_MISMATCH",
		async (_n, call) => {
			const { t, vera, taskId } = await world();
			const text = await errorText(
				call(asServiceAccount(t) as unknown as T, taskId, "clio", {
					verifiedActor: { agentId: vera, orgSlug: "org-a" },
				}),
			);
			expect(text).toMatch(/AGENT_IDENTITY_MISMATCH/);
		},
	);

	test.each(doors)(
		"%s: an org member presenting verifiedActor is refused verified-actor-not-trusted",
		async (_n, call) => {
			const { t, clio, taskId } = await world();
			const text = await errorText(
				call(memberOf(t, "org-a") as unknown as T, taskId, "clio", {
					verifiedActor: { agentId: clio, orgSlug: "org-a" },
				}),
			);
			expect(text).toMatch(/verified-actor-not-trusted/);
		},
	);
});
