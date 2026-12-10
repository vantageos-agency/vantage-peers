/// <reference types="vite/client" />
// ─────────────────────────────────────────────────────────────────────────────
// taskRepoStored.test.ts — task k178yn0cf41kqbycppkt752p2s8ks4wx.
// A station is never given work on a repository it does not own:
//   D1 `repo` is STORED on the task and served by tasks:get
//   D2 code work (PR ref / branch / RED:GREEN: TESTS / [REVIEW]) with no repo is refused
//   D3 assignee vs route owner (reviewer for [REVIEW]); update_task reassignment judged
//      against the STORED repo; routeOverrideReason (10+ chars) accepted and RECORDED
//   D4 a repo with no route for the org: "declare the repo first (add_repo_mapping)"
//   D5 the MCP start_task tool exposes and forwards outOfOrderReason
// Cross-org pole: a repo routed in org A cannot route a task of org B.
// Every pole runs as a scoped SEAT identity (org claim + agent credential).
// ─────────────────────────────────────────────────────────────────────────────

import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { actingWith, seedOrgAgents } from "../../tests/lib/seedFleetAgents";
import { api } from "../_generated/api";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);

const makeT = () => convexTest(schema, modules);
type T = ReturnType<typeof makeT>;

const ORCH = "eta"; // the caller and the owner of `<org>/mine`
const OWNER = "owner-x"; // the owner of `<org>/theirs`
const secrets = new Map<string, string>();
const CODE =
	"Implement it.\nbranch: sigma/task-x\nTESTS\nRED: fails\nGREEN: passes";

const asOrg = (t: T, slug: string) => {
	const member = t.withIdentity({
		subject: `user-${slug}`,
		organizationId: slug,
		org_id: testClerkOrgId(slug),
	} as Parameters<T["withIdentity"]>[0]);
	const secret = secrets.get(`${slug}/${ORCH}`);
	return secret === undefined ? member : actingWith(member, secret);
};

// org-a and org-b ADOPTED (each with its own table), org-c NOT adopted.
async function seed(t: T) {
	const slugs = ["org-a", "org-b", "org-c"];
	await t.run(async (ctx) => {
		for (const slug of slugs) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [ORCH, OWNER, "rev", "rev2", "stranger"],
				scopes: ["view-own-tasks", "manage-repo-mappings"],
				displayName: slug,
				isActive: true,
				createdAt: Date.now(),
			});
		}
		await ctx.db.insert("taskClosureConfig", {
			key: "reviewRoutingAdoptedOrgs",
			value: [`id:${testClerkOrgId("org-a")}`, `id:${testClerkOrgId("org-b")}`],
			updatedAt: 0,
		});
		for (const [i, slug] of slugs.entries()) {
			await ctx.db.insert("githubOwnerBindings", {
				owner: slug,
				orgId: slug,
				installationId: i + 1,
				accountType: "Organization",
				githubUserLogin: `gh-${slug}`,
				boundBy: `admin-${slug}`,
				boundAt: 1,
				active: true,
			});
		}
	});
	secrets.clear();
	const labels = [ORCH, OWNER, "rev", "rev2", "stranger"];
	for (const [k, val] of await seedOrgAgents(
		t,
		slugs.flatMap((s) => labels.map((l) => [s, l] as [string, string])),
	)) {
		secrets.set(k, val);
	}
	await t.run(async (ctx) => {
		for (const slug of slugs) {
			const id = async (label: string) => {
				const agent = await ctx.db
					.query("agents")
					.withIndex("by_org_normalized_name", (q) =>
						q.eq("orgSlug", slug).eq("normalizedName", label),
					)
					.first();
				if (agent === null) throw new Error(`no agent ${slug}/${label}`);
				return agent._id;
			};
			const stamp = { orgId: slug, clerkOrgId: testClerkOrgId(slug) };
			const rows: Array<Record<string, unknown>> = [
				{
					repo: `${slug}/mine`,
					orchestrator: ORCH,
					reviewer: "rev",
					fallbackReviewer: "rev2",
					orchestratorAgentId: await id(ORCH),
					reviewerAgentId: await id("rev"),
					fallbackReviewerAgentId: await id("rev2"),
				},
				{
					repo: `${slug}/theirs`,
					orchestrator: OWNER,
					reviewer: "rev",
					orchestratorAgentId: await id(OWNER),
					reviewerAgentId: await id("rev"),
				},
			];
			for (const r of rows) {
				await ctx.db.insert("githubRepoMapping", {
					project: "p",
					active: true,
					...stamp,
					...r,
				} as never);
			}
		}
	});
}

type Over = {
	title?: string;
	description?: string;
	assignedTo: string;
	repo?: string;
	tags?: string[];
	routeOverrideReason?: string;
};
const create = (t: T, slug: string, over: Over) =>
	asOrg(t, slug).mutation(api.tasks.create, {
		title: over.title ?? "work",
		project: "p",
		priority: "medium",
		status: "todo",
		createdBy: ORCH,
		assignedTo: over.assignedTo,
		...(over.description !== undefined
			? { description: over.description }
			: {}),
		...(over.tags !== undefined ? { tags: over.tags } : {}),
		...(over.repo !== undefined ? { repo: over.repo } : {}),
		...(over.routeOverrideReason !== undefined
			? { routeOverrideReason: over.routeOverrideReason }
			: {}),
	} as never);

const update = (
	t: T,
	slug: string,
	taskId: unknown,
	fields: Record<string, unknown>,
) =>
	asOrg(t, slug).mutation(api.tasks.update, {
		taskId,
		callerOrchestrator: ORCH,
		...fields,
	} as never);

const refusal = async (p: Promise<unknown>): Promise<string> => {
	try {
		await p;
	} catch (e) {
		return String((e as { data?: unknown }).data ?? (e as Error).message);
	}
	throw new Error("expected a refusal, the call succeeded");
};

const row = (t: T, id: unknown) =>
	t.run(async (ctx) => await ctx.db.get(id as never)) as Promise<
		Record<string, unknown>
	>;
const taskCount = (t: T) =>
	t.run(async (ctx) => (await ctx.db.query("tasks").collect()).length);

describe("D1: repo is stored and served", () => {
	test("the stored row carries repo, and tasks:get returns it", async () => {
		const t = makeT();
		await seed(t);
		const id = await create(t, "org-a", {
			assignedTo: ORCH,
			repo: "org-a/mine",
		});
		expect((await row(t, id)).repo).toBe("org-a/mine");
		const got = (await asOrg(t, "org-a").query(api.tasks.get, {
			taskId: id,
		} as never)) as Record<string, unknown> | null;
		expect(got?.repo).toBe("org-a/mine");
	});
	test("a [REVIEW] task titled with its repo stores the repo derived from the title", async () => {
		const t = makeT();
		await seed(t);
		const id = await create(t, "org-a", {
			title: "[REVIEW] PR #4 org-a/mine — x",
			assignedTo: "rev",
		});
		expect((await row(t, id)).repo).toBe("org-a/mine");
	});
	test("a task created without repo has none stored (legacy shape)", async () => {
		const t = makeT();
		await seed(t);
		const id = await create(t, "org-a", {
			assignedTo: "stranger",
			description: "write a memo",
		});
		expect((await row(t, id)).repo).toBeUndefined();
	});
});

describe("D2: code work with no repo is refused", () => {
	for (const [name, description] of [
		["a PR reference", "Fix it, see PR #12"],
		["a github pull URL", "https://github.com/org-a/mine/pull/9"],
		["a branch", "branch: sigma/x"],
		["a TESTS block", "TESTS\nRED: 3 failing\nGREEN: 3 passing"],
	] as const) {
		test(`DENY: ${name} and no repo, naming the field`, async () => {
			const t = makeT();
			await seed(t);
			const msg = await refusal(
				create(t, "org-a", { assignedTo: "stranger", description }),
			);
			expect(msg).toContain("RBAC_DENIED");
			expect(msg).toContain("repo-required-for-code-work");
			expect(msg).toContain("`repo`");
			expect(await taskCount(t)).toBe(0);
		});
	}
	test("DENY: a [REVIEW] task with no derivable repo", async () => {
		const t = makeT();
		await seed(t);
		const msg = await refusal(
			create(t, "org-a", { title: "[REVIEW] something", assignedTo: "rev" }),
		);
		expect(msg).toContain("`repo`");
		expect(await taskCount(t)).toBe(0);
	});
	test("ADMIT: code work WITH its repo, owner as assignee", async () => {
		const t = makeT();
		await seed(t);
		expect(
			await create(t, "org-a", {
				assignedTo: ORCH,
				repo: "org-a/mine",
				description: CODE,
			}),
		).toBeTruthy();
	});
	test("ADMIT: a non-code task with no repo", async () => {
		const t = makeT();
		await seed(t);
		expect(
			await create(t, "org-a", {
				assignedTo: "stranger",
				description: "book a room",
			}),
		).toBeTruthy();
	});
	test("ADMIT: an org that did not adopt routing is unchanged (code work, no repo)", async () => {
		const t = makeT();
		await seed(t);
		expect(
			await create(t, "org-c", { assignedTo: "stranger", description: CODE }),
		).toBeTruthy();
	});
});

describe("D3: assignee vs route, at create", () => {
	test("DENY: code work on a repo routed to another owner", async () => {
		const t = makeT();
		await seed(t);
		const msg = await refusal(
			create(t, "org-a", {
				assignedTo: ORCH,
				repo: "org-a/theirs",
				description: CODE,
			}),
		);
		expect(msg).toContain("repo-routed-to-other-owner");
		expect(await taskCount(t)).toBe(0);
	});
	test("DENY: a [REVIEW] task assigned to other than the routed/fallback reviewer", async () => {
		const t = makeT();
		await seed(t);
		const msg = await refusal(
			create(t, "org-a", {
				title: "[REVIEW] PR #1 org-a/mine — x",
				assignedTo: "stranger",
				repo: "org-a/mine",
			}),
		);
		expect(msg).toContain("reviewer-not-routed");
	});
	test("ADMIT: the fallback reviewer", async () => {
		const t = makeT();
		await seed(t);
		expect(
			await create(t, "org-a", {
				title: "[REVIEW] PR #1 x",
				assignedTo: "rev2",
				repo: "org-a/mine",
			}),
		).toBeTruthy();
	});
	test("override: routeOverrideReason of 10+ chars admits the other owner and is RECORDED", async () => {
		const t = makeT();
		await seed(t);
		const reason = "coordinator reassigned during the owner's leave";
		const id = await create(t, "org-a", {
			assignedTo: ORCH,
			repo: "org-a/theirs",
			description: CODE,
			routeOverrideReason: reason,
		});
		const stored = await row(t, id);
		expect(stored.routeOverrideReason).toBe(reason);
		expect(stored.repo).toBe("org-a/theirs");
	});
	test("override: a reason under 10 chars is refused, nothing inserted", async () => {
		const t = makeT();
		await seed(t);
		const msg = await refusal(
			create(t, "org-a", {
				assignedTo: ORCH,
				repo: "org-a/theirs",
				description: CODE,
				routeOverrideReason: "short",
			}),
		);
		expect(msg).toContain("routeOverrideReason");
		expect(await taskCount(t)).toBe(0);
	});
	test("override never excuses an undeclared repo", async () => {
		const t = makeT();
		await seed(t);
		const msg = await refusal(
			create(t, "org-a", {
				assignedTo: ORCH,
				repo: "org-a/never",
				description: CODE,
				routeOverrideReason: "a perfectly long reason here",
			}),
		);
		expect(msg).toContain("repo-not-declared");
	});
});

describe("D4: a repo with no route is refused with 'declare the repo first'", () => {
	test("DENY: undeclared repo", async () => {
		const t = makeT();
		await seed(t);
		const msg = await refusal(
			create(t, "org-a", {
				assignedTo: ORCH,
				repo: "org-a/never",
				description: CODE,
			}),
		);
		expect(msg).toContain("repo-not-declared");
		expect(msg).toContain("declare the repo first (add_repo_mapping)");
	});
});

describe("CROSS-ORG: a repo routed in org A cannot route a task in org B", () => {
	test("DENY: org-b names org-a's repo, answered as undeclared with none of org-a's content", async () => {
		const t = makeT();
		await seed(t);
		const msg = await refusal(
			create(t, "org-b", {
				assignedTo: ORCH,
				repo: "org-a/mine",
				description: CODE,
			}),
		);
		expect(msg).toContain("repo-not-declared");
		expect(msg).toContain("declare the repo first (add_repo_mapping)");
		expect(msg).not.toContain("rev2");
		expect(await taskCount(t)).toBe(0);
	});
	test("ADMIT: the same shape against org-b's own route", async () => {
		const t = makeT();
		await seed(t);
		expect(
			await create(t, "org-b", {
				assignedTo: ORCH,
				repo: "org-b/mine",
				description: CODE,
			}),
		).toBeTruthy();
	});
	test("DENY: org-b's override reason does not make org-a's repo routable", async () => {
		const t = makeT();
		await seed(t);
		const msg = await refusal(
			create(t, "org-b", {
				assignedTo: ORCH,
				repo: "org-a/mine",
				description: CODE,
				routeOverrideReason: "a perfectly long reason here",
			}),
		);
		expect(msg).toContain("repo-not-declared");
	});
});

describe("D3: update_task reassignment obeys the stored repo", () => {
	test("DENY: reassigning a stored-repo task to a station that does not own it; assignee unchanged", async () => {
		const t = makeT();
		await seed(t);
		const id = await create(t, "org-a", {
			assignedTo: ORCH,
			repo: "org-a/mine",
			description: CODE,
		});
		const msg = await refusal(
			update(t, "org-a", id, { assignedTo: "stranger" }),
		);
		expect(msg).toContain("repo-routed-to-other-owner");
		expect((await row(t, id)).assignedTo).toBe(ORCH);
	});
	test("DENY: the same by agent ID", async () => {
		const t = makeT();
		await seed(t);
		const id = await create(t, "org-a", {
			assignedTo: ORCH,
			repo: "org-a/mine",
			description: CODE,
		});
		const strangerId = await t.run(
			async (ctx) =>
				(
					await ctx.db
						.query("agents")
						.withIndex("by_org_normalized_name", (q) =>
							q.eq("orgSlug", "org-a").eq("normalizedName", "stranger"),
						)
						.first()
				)?._id,
		);
		const msg = await refusal(
			update(t, "org-a", id, { assignedToAgentId: strangerId }),
		);
		expect(msg).toContain("repo-routed-to-other-owner");
		expect((await row(t, id)).assignedTo).toBe(ORCH);
	});
	test("DENY: a [REVIEW] task moved to a non-routed reviewer", async () => {
		const t = makeT();
		await seed(t);
		const id = await create(t, "org-a", {
			title: "[REVIEW] PR #1 org-a/mine — x",
			assignedTo: "rev",
			repo: "org-a/mine",
		});
		const msg = await refusal(
			update(t, "org-a", id, { assignedTo: "stranger" }),
		);
		expect(msg).toContain("reviewer-not-routed");
	});
	test("ADMIT: a [REVIEW] task moved to the fallback reviewer", async () => {
		const t = makeT();
		await seed(t);
		const id = await create(t, "org-a", {
			title: "[REVIEW] PR #1 org-a/mine — x",
			assignedTo: "rev",
			repo: "org-a/mine",
		});
		await update(t, "org-a", id, { assignedTo: "rev2" });
		expect((await row(t, id)).assignedTo).toBe("rev2");
	});
	test("ADMIT: a [REVIEW] task handed back to the route owner (REVISE) needs no override", async () => {
		const t = makeT();
		await seed(t);
		const id = await create(t, "org-a", {
			title: "[REVIEW] PR #1 org-a/mine — x",
			assignedTo: "rev",
			repo: "org-a/mine",
		});
		await update(t, "org-a", id, { assignedTo: ORCH });
		expect((await row(t, id)).assignedTo).toBe(ORCH);
	});
	test("DENY: a [REVIEW] task moved to an agent that is neither reviewer, fallback nor owner", async () => {
		const t = makeT();
		await seed(t);
		const id = await create(t, "org-a", {
			title: "[REVIEW] PR #1 org-a/mine — x",
			assignedTo: "rev",
			repo: "org-a/mine",
		});
		const msg = await refusal(update(t, "org-a", id, { assignedTo: OWNER }));
		expect(msg).toContain("reviewer-not-routed");
		expect((await row(t, id)).assignedTo).toBe("rev");
	});
	test("ADMIT: a [REVIEW] task handed back to the owner returns to the reviewer", async () => {
		const t = makeT();
		await seed(t);
		const id = await create(t, "org-a", {
			title: "[REVIEW] PR #1 org-a/mine — x",
			assignedTo: "rev",
			repo: "org-a/mine",
		});
		await update(t, "org-a", id, { assignedTo: ORCH });
		await update(t, "org-a", id, { assignedTo: "rev" });
		expect((await row(t, id)).assignedTo).toBe("rev");
	});
	test("DENY: creating a [REVIEW] task assigned to the owner stays refused (never reviewed by its author)", async () => {
		const t = makeT();
		await seed(t);
		const msg = await refusal(
			create(t, "org-a", {
				title: "[REVIEW] PR #1 org-a/mine — x",
				assignedTo: ORCH,
				repo: "org-a/mine",
			}),
		);
		expect(msg).toContain("reviewer-not-routed");
		expect(await taskCount(t)).toBe(0);
	});
	test("override: reassignment with routeOverrideReason is accepted and recorded", async () => {
		const t = makeT();
		await seed(t);
		const id = await create(t, "org-a", {
			assignedTo: ORCH,
			repo: "org-a/mine",
			description: CODE,
		});
		const reason = "owner is offline, coordinator decision";
		await update(t, "org-a", id, {
			assignedTo: "stranger",
			routeOverrideReason: reason,
		});
		const stored = await row(t, id);
		expect(stored.assignedTo).toBe("stranger");
		expect(stored.routeOverrideReason).toBe(reason);
	});
	test("override under 10 chars is refused", async () => {
		const t = makeT();
		await seed(t);
		const id = await create(t, "org-a", {
			assignedTo: ORCH,
			repo: "org-a/mine",
			description: CODE,
		});
		const msg = await refusal(
			update(t, "org-a", id, {
				assignedTo: "stranger",
				routeOverrideReason: "nope",
			}),
		);
		expect(msg).toContain("routeOverrideReason");
		expect((await row(t, id)).assignedTo).toBe(ORCH);
	});
	test("ADMIT: a task with no stored repo (legacy row) reassigns as before", async () => {
		const t = makeT();
		await seed(t);
		const id = await create(t, "org-a", {
			assignedTo: "stranger",
			description: "book a room",
		});
		await update(t, "org-a", id, { assignedTo: OWNER });
		expect((await row(t, id)).assignedTo).toBe(OWNER);
	});
	test("ADMIT: a non-assignment edit on a stored-repo task is not re-judged", async () => {
		const t = makeT();
		await seed(t);
		const id = await create(t, "org-a", {
			assignedTo: ORCH,
			repo: "org-a/mine",
			description: CODE,
		});
		await update(t, "org-a", id, { priority: "high" });
		expect((await row(t, id)).priority).toBe("high");
	});
});

describe("D5: MCP start_task exposes and forwards outOfOrderReason", () => {
	const src = readFileSync(
		new URL("../../mcp-server/src/tools.ts", import.meta.url),
		"utf8",
	);
	const start = src.slice(src.indexOf('"start_task"'));
	const block = start.slice(0, start.indexOf('title: "Start task"'));
	test("the schema declares it as a string of 10+ chars", () => {
		expect(block).toMatch(
			/outOfOrderReason:\s*z\s*\.string\(\)\s*\.min\(10\)\s*\.optional\(\)/,
		);
	});
	test("the handler forwards it to tasks:start", () => {
		const handler = start.slice(
			start.indexOf("async ({ taskId"),
			start.indexOf("async ({ taskId") + 900,
		);
		expect(handler).toContain("outOfOrderReason");
		expect(handler).toContain('"tasks:start"');
	});
});
