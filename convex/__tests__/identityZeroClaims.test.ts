/// <reference types="vite/client" />
/**
 * Task k17bqmh6a4b6nw0rzab50tf98x8fyepa (VantagePeers Cloud), class (d), first
 * slice: a public door no legitimate caller reaches without a claim refuses the
 * fleet service account that carries none, instead of serving it as the fleet.
 *
 * Poles, per door:
 *   REFUSED   the service account with no claim -> RBAC_DENIED
 *             `claimless-service-account`, naming the door
 *   CLAIMED   the service account with a valid claim is served what that claim
 *             allows (operator agent: the fleet; organisation: its member scope)
 *   BAD       a claim naming an unknown / inactive organisation or agent is refused
 *   SESSION   an ordinary session is served as before
 */
import { describe, expect, test } from "vitest";
import agentEngineSchema from "../../node_modules/@vantageos/agent-engine/dist/component/schema.js";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { seedAgents } from "../../tests/lib/agentIdOf";
import {
	insertTaskRow,
	seedFleetAgents,
} from "../../tests/lib/seedFleetAgents";
import { api } from "../_generated/api";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

// biome-ignore lint/suspicious/noExplicitAny: the doors are addressed by table-driven reference
const apiAny = api as any;

const SERVICE = "test-service-account-user-id";
const A = "idz-org-a";
const B = "idz-org-b";
const OFF = "idz-org-off";
const A_ID = testClerkOrgId(A);
const B_ID = testClerkOrgId(B);
const NOW = 1_753_000_000_000;
const PERSON = "user_idz_person";
const TOKEN_HASH = "idz-token-hash";
const PERSON_HASH = "idz-person-hash";

function createT() {
	const t = convexTest(schema, modules);
	t.registerComponent(
		"agentEngine",
		agentEngineSchema as never,
		import.meta.glob(
			"../../node_modules/@vantageos/agent-engine/dist/component/**/*.js",
		) as never,
	);
	return t;
}
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];

const asService = (t: T) => t.withIdentity({ subject: SERVICE } as Identity);
const asMember = (t: T, org: string, role = "org:admin") =>
	t.withIdentity({
		subject: `member-of-${org}`,
		org_slug: org,
		org_id: testClerkOrgId(org),
		org_role: role,
	} as Identity);
const asPreOrg = (t: T) =>
	t.withIdentity({ subject: "user_no_org" } as Identity);

async function world() {
	const t = createT();
	const fleet = await seedFleetAgents(t, ["sigma", "eta"]);
	const operator = await t.run(async (ctx) => {
		const row = (await ctx.db.query("client_org_mapping").collect()).find(
			(m) => m.orgKind === "operator",
		);
		if (row === undefined) throw new Error("no operator org seeded");
		return { slug: row.clerkOrgSlug, id: row.clerkOrgId as string };
	});
	await t.run(async (ctx) => {
		for (const [slug, roster, isActive] of [
			[A, ["ada"], true],
			[B, ["bob"], true],
			[OFF, ["ada"], false],
		] as const) {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				allowedOrchestrators: [...roster],
				scopes: [
					"view-own-tasks",
					"view-own-missions",
					"view-stats-aggregated",
				],
				displayName: slug,
				isActive,
				createdAt: NOW,
			});
		}
	});
	await seedAgents(t, [
		[A, "ada"],
		[B, "bob"],
	]);
	const agents = await t.run(async (ctx) => {
		const all = await ctx.db.query("agents").collect();
		// The roster by agent ID, which the member-scope reads decide on.
		for (const mapping of await ctx.db.query("client_org_mapping").collect()) {
			if (mapping.clerkOrgSlug !== A && mapping.clerkOrgSlug !== B) continue;
			await ctx.db.patch(mapping._id, {
				allowedAgentIds: all
					.filter((a) => a.orgSlug === mapping.clerkOrgSlug)
					.map((a) => a._id),
			});
		}
		const ada = all.find((a) => a.name === "ada" && a.orgSlug === A);
		if (ada === undefined) throw new Error("ada not seeded");
		const retired = await ctx.db.insert("agents", {
			orgSlug: operator.slug,
			clerkOrgId: operator.id,
			name: "retired",
			normalizedName: "retired",
			isActive: false,
			createdAt: NOW,
		});
		return { ada: ada._id, retired };
	});

	const actor = { agentId: fleet.sigma, orgSlug: operator.slug };
	const claims = {
		actor: { verifiedActor: actor },
		orgA: { verifiedOrg: { orgSlug: A, orgId: A_ID } },
		retiredActor: {
			verifiedActor: { agentId: agents.retired, orgSlug: operator.slug },
		},
		clientActor: { verifiedActor: { agentId: agents.ada, orgSlug: A } },
		unknownOrg: {
			verifiedOrg: { orgSlug: "idz-nobody", orgId: "org_Tnobody" },
		},
		offOrg: { verifiedOrg: { orgSlug: OFF, orgId: testClerkOrgId(OFF) } },
	};

	const ids = await t.run(async (ctx) => {
		const orgStamp = (slug: string) => ({
			orgId: slug,
			clerkOrgId: testClerkOrgId(slug),
		});
		const operatorStamp = { orgId: operator.slug, clerkOrgId: operator.id };

		const note = (title: string, createdBy: string, extra: object) =>
			ctx.db.insert("briefingNotes", {
				title,
				topic: "t",
				participants: [],
				content: "c",
				createdBy,
				createdAt: NOW,
				...extra,
			});
		const fleetNote = await note("fleet", "sigma", {
			...operatorStamp,
			createdById: fleet.sigma,
		});
		const noteA = await note("a", "ada", orgStamp(A));

		const diary = (orchestrator: string, extra: object) =>
			ctx.db.insert("diary", {
				date: "2026-01-02",
				orchestrator,
				content: "d",
				createdAt: NOW,
				...extra,
			});
		const diaryFleet = await diary("sigma", {
			...operatorStamp,
			createdById: fleet.sigma,
		});
		const diaryA = await diary("ada", orgStamp(A));
		await diary("bob", orgStamp(B));

		for (const [assignedTo, project, extra] of [
			["sigma", "project-fleet", operatorStamp],
			["ada", "project-a", orgStamp(A)],
			["bob", "project-b", orgStamp(B)],
		] as const) {
			await insertTaskRow(ctx, {
				title: project,
				assignedTo,
				createdBy: assignedTo,
				priority: "medium",
				status: "todo",
				project,
				createdAt: NOW,
				updatedAt: NOW,
				...extra,
			});
		}

		for (const slug of [A, B]) {
			await ctx.db.insert("messages", {
				from: "x",
				channel: "broadcast",
				content: `msg-${slug}`,
				tenantId: slug,
				tenantOrgId: testClerkOrgId(slug),
				createdAt: NOW,
			});
			await ctx.db.insert("memories", {
				namespace: `team/${testClerkOrgId(slug)}`,
				type: "episode",
				content: `episode-${slug}`,
				createdBy: "x",
				relations: [],
				isLatest: true,
				episode: {
					context: "c",
					goal: "g",
					action: "a",
					outcome: "o",
					insight: `insight-${slug}`,
					severity: "critical",
				},
				createdAt: NOW,
				updatedAt: NOW,
				clerkOrgId: testClerkOrgId(slug),
			});
		}

		await ctx.db.insert("monitoredDeployments", {
			name: "dep",
			deploymentUrl: "https://example.invalid",
			deployKeyEnvVar: "X",
			githubRepo: "o/r",
			orchestrator: "sigma",
			active: true,
			createdAt: NOW,
		});
		await ctx.db.insert("errorMonitorFilterRules", {
			functionName: "tasks:complete",
			errorMessageRegex: "x",
			reason: "r",
			severity: "skip",
			active: true,
			createdAt: NOW,
		});
		await ctx.db.insert("errorMonitorConfig", {
			key: "pendingAliasReleases",
			value: ["alias-1"],
			updatedAt: NOW,
		});
		await ctx.db.insert("fixPatterns", {
			symptom: "s",
			rootCause: "r",
			tags: [],
			stack: ["convex"],
			sourceProject: "p",
			createdBy: "sigma",
			severity: "minor",
			createdAt: NOW,
			updatedAt: NOW,
		});
		await ctx.db.insert("issues", {
			repo: "o/r",
			issueNumber: 1,
			title: "external",
			body: "",
			htmlUrl: "https://example.invalid/1",
			labels: [],
			status: "open",
			priority: "low",
			assignedOrchestrator: "sigma",
			project: "p",
			githubCreatedAt: NOW,
			githubUpdatedAt: NOW,
			externalRepo: "x/y",
		});
		await ctx.db.insert("missionTemplates", {
			name: "template-one",
			steps: [],
			isDefault: false,
			createdBy: "sigma",
			createdAt: NOW,
			updatedAt: NOW,
		});
		for (const slug of [A, B]) {
			await ctx.db.insert("iframeEmbedSessions", {
				sessionId: `session-${slug}`,
				tenantId: slug,
				tenantOrgId: testClerkOrgId(slug),
				origin: "https://example.invalid",
				createdAt: NOW,
				lastSeenAt: NOW,
				expiresAt: Date.now() + 3_600_000,
				revoked: false,
			});
			await ctx.db.insert("orgMembership", {
				clerkOrgSlug: slug,
				clerkOrgId: testClerkOrgId(slug),
				clerkUserId: `member-of-${slug}`,
				role: "admin",
				createdAt: NOW,
				updatedAt: NOW,
			});
			await ctx.db.insert("okfDurableExportProgress", {
				jobId: `job-${slug}`,
				orgId: testClerkOrgId(slug),
				namespace: `team/${testClerkOrgId(slug)}`,
				memoriesCursor: null,
				memoriesDone: false,
				briefingsCursor: null,
				briefingsDone: false,
				tasksCursor: null,
				tasksDone: false,
				memoryCount: 0,
				briefingCount: 0,
				taskCount: 0,
				stepsCompleted: 0,
				status: "running",
				createdAt: NOW,
				updatedAt: NOW,
			});
		}
		const missionA = await ctx.db.insert("missions", {
			name: "m",
			project: "project-a",
			status: "execute",
			priority: "low",
			pilot: "ada",
			agents: [],
			createdBy: "ada",
			createdAt: NOW,
			updatedAt: NOW,
			...orgStamp(A),
		});

		const token = (tokenHash: string, extra: object) =>
			ctx.db.insert("oauth_access_tokens", {
				tokenHash,
				clientId: "c",
				userId: PERSON,
				scopes: ["vantage:read"],
				scopeProfile: "p",
				fromAllowList: [],
				namespaceReadPrefixes: [],
				namespaceWritePrefixes: [],
				expiresAt: Date.now() + 3_600_000,
				createdAt: NOW,
				clerkOrgSlug: A,
				clerkOrgId: A_ID,
				...extra,
			});
		await token(TOKEN_HASH, {});
		await token(PERSON_HASH, { principal: "person", orgRole: "org:member" });
		const inbox = await ctx.db.insert("messages", {
			from: "ada",
			channel: `user:${PERSON}`,
			content: "for the person",
			tenantId: A,
			tenantOrgId: A_ID,
			createdAt: NOW,
		});
		await ctx.db.insert("messageReceipts", {
			messageId: inbox,
			recipient: `user:${PERSON}`,
			tenantId: A,
			tenantOrgId: A_ID,
		});

		return { fleetNote, noteA, diaryFleet, diaryA, missionA };
	});

	return { t, fleet, claims, ids };
}
type World = Awaited<ReturnType<typeof world>>;
type Claim = Record<string, unknown>;
type Client = ReturnType<typeof asService>;
type Claimable = "actor" | "org";

type Door = {
	name: string;
	/** The claims the door honours. */
	takes: Claimable[];
	call: (client: Client, w: World, claim: Claim) => Promise<unknown>;
};

const [q, m] = ["query", "mutation"] as const;
function door(
	name: string,
	kind: typeof q | typeof m,
	takes: Claimable[],
	args: (w: World, claim: Claim) => Record<string, unknown> = () => ({}),
): Door {
	const [module, fn] = name.split(":");
	return {
		name,
		takes,
		call: (client, w, claim) =>
			(client[kind] as (ref: unknown, a: unknown) => Promise<unknown>)(
				apiAny[module][fn],
				{ ...args(w, claim), ...claim },
			),
	};
}

const page = { paginationOpts: { numItems: 20, cursor: null } };
const upload = () => ({ orgId: A, namespace: `team/${A}` });
const range = { from: "2026-01-01", to: "2026-01-31" };

const DOORS: Door[] = [
	door("briefingNotes:deleteBriefingNote", m, ["actor"], (w) => ({
		noteId: w.ids.fleetNote,
		callerOrchestrator: "sigma",
	})),
	door("dashboard:getProjectSummary", q, ["actor", "org"]),
	door("diary:deleteDiary", m, ["actor"], (w) => ({
		diaryId: w.ids.diaryFleet,
		callerOrchestrator: "sigma",
	})),
	door("kbMutations:generateUploadUrl", m, ["org"], upload),
	door("kbMutations:generateUploadUrlWithTicket", m, ["org"], () => ({
		...upload(),
		sha256: "a".repeat(64),
	})),
	door("messages:listByChannel", q, ["actor", "org"]),
	door("messages:listByChannelPaginated", q, ["actor", "org"], () => page),
	door("oauth:canCreateOrganization", q, []),
	door("orgRoster:getMyOrgRoster", q, ["actor", "org"]),
	door("orgRoster:getForAccessToken", q, ["org"], () => ({
		tokenHash: TOKEN_HASH,
	})),
	door("diary:listByDateRange", q, ["actor", "org"], () => range),
	door("episodes:listEpisodes", q, ["actor"], () => ({
		namespace: `team/${A_ID}`,
	})),
	door("episodes:getCriticalInsights", q, ["actor", "org"]),
	door("errorMonitor:listDeployments", q, ["actor"]),
	door("errorMonitorFilters:listFilterRules", q, ["actor"]),
	door("errorMonitorFilters:getPendingAliasReleases", q, ["actor"]),
	door("fixPatterns:listByStack", q, ["actor"], () => ({ stack: "convex" })),
	door("iframeEmbedSessions:getSession", q, ["actor", "org"], () => ({
		sessionId: `session-${A}`,
	})),
	door("issues:listExternalOpen", q, ["actor"]),
	door("memoriesScoped:storeMemoryScoped", m, ["actor"], () => ({
		namespace: "global",
		type: "project",
		content: "stored",
		createdBy: "sigma",
	})),
	door("memoriesScoped:listMemoriesScoped", q, ["actor", "org"], () => ({
		namespace: `team/${A_ID}`,
	})),
	door("messages:listMyInbox", q, []),
	door("missionTemplates:listNames", q, ["actor"]),
	door("missions:updateProgress", m, ["actor"], (w) => ({
		missionId: w.ids.missionA,
		progress: 40,
	})),
	door(
		"okfBundleDurable:startOkfBundleExportDurable",
		m,
		["actor", "org"],
		() => ({
			namespace: `team/${A_ID}`,
			totalSteps: 3,
		}),
	),
	door(
		"okfBundleDurable:getOkfBundleExportDurableStatus",
		q,
		["actor", "org"],
		() => ({ jobId: `job-${A}` }),
	),
	door(
		"okfBundleDurable:cancelOkfBundleExportDurable",
		m,
		["actor", "org"],
		() => ({ jobId: `job-${A}` }),
	),
	door("orgMembership:getMembership", q, ["actor", "org"]),
];

const byName = (name: string) => {
	const found = DOORS.find((d) => d.name === name);
	if (found === undefined) throw new Error(`unknown door ${name}`);
	return found;
};

/** The error text of a refused call; fails when the call is served. */
async function refusalOf(call: Promise<unknown>): Promise<string> {
	try {
		await call;
	} catch (error) {
		const data = (error as { data?: unknown }).data;
		return `${String(error)} ${typeof data === "string" ? data : JSON.stringify(data ?? "")}`;
	}
	throw new Error("expected a refusal, the call was served");
}

test("the slice covers 28 doors", () => {
	expect(new Set(DOORS.map((d) => d.name)).size).toBe(28);
});

describe.each(DOORS)("$name", (d) => {
	test("REFUSED: the service account with no claim", async () => {
		const w = await world();
		const said = await refusalOf(d.call(asService(w.t), w, {}));
		expect(said).toContain("RBAC_DENIED");
		expect(said).toContain("claimless-service-account");
		expect(said).toContain(d.name);
	});

	if (d.takes.includes("actor")) {
		test("BAD: an inactive operator agent is refused", async () => {
			const w = await world();
			const said = await refusalOf(
				d.call(asService(w.t), w, w.claims.retiredActor),
			);
			expect(said).not.toContain("ArgumentValidationError");
			expect(said).not.toContain("Validator");
			expect(said).toMatch(/RBAC_DENIED|AGENT_|ORG_|ACTOR|PRINCIPAL/i);
		});

		// listEpisodes declared `verifiedActor` before this change and ignores it
		// from a session (the seat rule, `seatAgentIdOf`): unchanged here.
		if (d.name !== "episodes:listEpisodes") {
			test("BAD: an actor claim from an ordinary session is refused", async () => {
				const w = await world();
				const said = await refusalOf(
					d.call(asMember(w.t, A), w, w.claims.actor),
				);
				expect(said).toContain("RBAC_DENIED");
			});
		}
	}

	if (d.takes.includes("org")) {
		test("BAD: an unknown organisation is refused", async () => {
			const w = await world();
			const said = await refusalOf(
				d.call(asService(w.t), w, w.claims.unknownOrg),
			);
			expect(said).toContain("org-not-active");
		});

		test("BAD: an inactive organisation is refused", async () => {
			const w = await world();
			const said = await refusalOf(d.call(asService(w.t), w, w.claims.offOrg));
			expect(said).toContain("org-not-active");
		});
	}
});

// Fleet-only doors and doors over an organisation's rows: an actor claim naming
// an agent of a CLIENT organisation is not the operator's and is refused.
describe.each(
	DOORS.filter(
		(d) =>
			d.takes.includes("actor") &&
			// These two judge the actor as the note's / entry's author instead.
			d.name !== "briefingNotes:deleteBriefingNote",
	),
)("$name", (d) => {
	test("BAD: a client organisation's agent is not the fleet", async () => {
		const w = await world();
		const said = await refusalOf(
			d.call(asService(w.t), w, w.claims.clientActor),
		);
		expect(said).toContain("RBAC_DENIED");
	});
});

const served = async (name: string, claim: keyof World["claims"] | "none") => {
	const w = await world();
	const client = asService(w.t);
	const value = await byName(name).call(
		client,
		w,
		claim === "none" ? {} : w.claims[claim],
	);
	return { w, value };
};

const sorted = (list: string[]) => [...list].sort();
const names = (rows: unknown) =>
	sorted((rows as Array<{ name: string }>).map((r) => r.name));
const contents = (rows: unknown) =>
	sorted((rows as Array<{ content: string }>).map((r) => r.content));

describe("CLAIMED: what each claim is served", () => {
	test("deleteBriefingNote: the operator agent deletes its own note", async () => {
		const { value } = await served("briefingNotes:deleteBriefingNote", "actor");
		expect(value).toEqual({ deleted: true });
	});

	test("getProjectSummary: fleet for the actor, one organisation for the org", async () => {
		const fleet = await served("dashboard:getProjectSummary", "actor");
		expect(names(fleet.value)).toEqual([
			"project-a",
			"project-b",
			"project-fleet",
		]);
		const org = await served("dashboard:getProjectSummary", "orgA");
		expect(names(org.value)).toEqual(["project-a"]);
	});

	test("deleteDiary: the operator agent deletes under its own name only", async () => {
		const { value } = await served("diary:deleteDiary", "actor");
		expect(value).toEqual({ deleted: true });
		const w = await world();
		await refusalOf(
			asService(w.t).mutation(api.diary.deleteDiary, {
				diaryId: w.ids.diaryA,
				callerOrchestrator: "ada",
				...w.claims.actor,
			} as never),
		);
	});

	test("upload doors: the claimed organisation only", async () => {
		const url = await served("kbMutations:generateUploadUrl", "orgA");
		expect(typeof url.value).toBe("string");
		const ticket = await served(
			"kbMutations:generateUploadUrlWithTicket",
			"orgA",
		);
		expect(ticket.value).toHaveProperty("ticket");
		const w = await world();
		for (const name of [
			"kbMutations:generateUploadUrl",
			"kbMutations:generateUploadUrlWithTicket",
		]) {
			const said = await refusalOf(
				byName(name).call(asService(w.t), w, {
					...w.claims.orgA,
					orgId: B,
					namespace: `team/${B}`,
				}),
			);
			expect(said).toContain("RBAC_DENIED");
		}
	});

	test("listByChannel and its paginated sibling", async () => {
		const fleet = await served("messages:listByChannel", "actor");
		expect(contents(fleet.value)).toContain(`msg-${B}`);
		const org = await served("messages:listByChannel", "orgA");
		expect(contents(org.value)).toEqual([`msg-${A}`]);
		const paged = await served("messages:listByChannelPaginated", "orgA");
		expect(contents((paged.value as { page: unknown }).page)).toEqual([
			`msg-${A}`,
		]);
		const all = await served("messages:listByChannelPaginated", "actor");
		expect(contents((all.value as { page: unknown }).page)).toContain(
			`msg-${B}`,
		);
	});

	test("rosters", async () => {
		expect((await served("orgRoster:getMyOrgRoster", "actor")).value).toEqual([
			"*",
		]);
		expect((await served("orgRoster:getMyOrgRoster", "orgA")).value).toEqual([
			"ada",
		]);
		expect((await served("orgRoster:getForAccessToken", "orgA")).value).toEqual(
			["ada"],
		);
		const w = await world();
		const said = await refusalOf(
			asService(w.t).query(api.orgRoster.getForAccessToken, {
				tokenHash: TOKEN_HASH,
				verifiedOrg: { orgSlug: B, orgId: B_ID },
			}),
		);
		expect(said).toContain("token-outside-verified-org");
	});

	test("listByDateRange", async () => {
		const fleet = await served("diary:listByDateRange", "actor");
		expect(fleet.value).toHaveLength(3);
		const org = await served("diary:listByDateRange", "orgA");
		expect(
			(org.value as Array<{ orchestrator: string }>).map((r) => r.orchestrator),
		).toEqual(["ada"]);
	});

	test("episodes", async () => {
		const own = await served("episodes:listEpisodes", "actor");
		expect(contents(own.value)).toEqual([`episode-${A}`]);
		const fleet = await served("episodes:getCriticalInsights", "actor");
		expect(fleet.value).toHaveLength(2);
		const org = await served("episodes:getCriticalInsights", "orgA");
		expect(
			(org.value as Array<{ insight: string }>).map((r) => r.insight),
		).toEqual([`insight-${A}`]);
	});

	test("fleet-only reads are served to the operator agent", async () => {
		expect(
			(await served("errorMonitor:listDeployments", "actor")).value,
		).toHaveLength(1);
		expect(
			(await served("errorMonitorFilters:listFilterRules", "actor")).value,
		).toHaveLength(1);
		expect(
			(await served("errorMonitorFilters:getPendingAliasReleases", "actor"))
				.value,
		).toEqual(["alias-1"]);
		expect(
			(await served("fixPatterns:listByStack", "actor")).value,
		).toHaveLength(1);
		expect(
			(
				(await served("issues:listExternalOpen", "actor")).value as {
					issues: unknown[];
				}
			).issues,
		).toHaveLength(1);
		expect((await served("missionTemplates:listNames", "actor")).value).toEqual(
			["template-one"],
		);
	});

	test("getSession: an organisation claim reads its own sessions only", async () => {
		const fleet = await served("iframeEmbedSessions:getSession", "actor");
		expect(fleet.value).toMatchObject({ sessionId: `session-${A}` });
		const org = await served("iframeEmbedSessions:getSession", "orgA");
		expect(org.value).toMatchObject({ sessionId: `session-${A}` });
		const w = await world();
		const other = await asService(w.t).query(
			api.iframeEmbedSessions.getSession,
			{ sessionId: `session-${B}`, ...w.claims.orgA } as never,
		);
		expect(other).toBeNull();
	});

	test("storeMemoryScoped: authored by the verified agent, by ID", async () => {
		const { w, value } = await served(
			"memoriesScoped:storeMemoryScoped",
			"actor",
		);
		const row = await w.t.run((ctx) => ctx.db.get(value as never));
		expect(row).toMatchObject({
			createdBy: "sigma",
			createdById: w.fleet.sigma,
		});
		const said = await refusalOf(
			asService(w.t).mutation(api.memoriesScoped.storeMemoryScoped, {
				namespace: "global",
				type: "project",
				content: "borrowed name",
				createdBy: "eta",
				...w.claims.actor,
			} as never),
		);
		expect(said).not.toContain("ArgumentValidationError");
	});

	test("listMemoriesScoped: the organisation claim cannot read another's", async () => {
		const org = await served("memoriesScoped:listMemoriesScoped", "orgA");
		expect(contents(org.value)).toEqual([`episode-${A}`]);
		const w = await world();
		const said = await refusalOf(
			asService(w.t).query(api.memoriesScoped.listMemoriesScoped, {
				namespace: `team/${B_ID}`,
				...w.claims.orgA,
			} as never),
		);
		expect(said).toContain("AUTH_NAMESPACE_DENIED");
	});

	test("listMyInbox: the verified person is the claim", async () => {
		const w = await world();
		const inbox = await asService(w.t).query(api.messages.listMyInbox, {
			verifiedPerson: { accessTokenHash: PERSON_HASH },
		});
		expect(contents(inbox.items)).toEqual(["for the person"]);
		const said = await refusalOf(
			asService(w.t).query(api.messages.listMyInbox, {
				verifiedPerson: { accessTokenHash: "nobody" },
			}),
		);
		expect(said).not.toContain("claimless-service-account");
	});

	test("updateProgress", async () => {
		const { w } = await served("missions:updateProgress", "actor");
		const mission = await w.t.run((ctx) => ctx.db.get(w.ids.missionA));
		expect(mission?.progress).toBe(40);
	});

	test("okf durable export: the claim passes the gate for its own namespace only", async () => {
		// convex-test cannot run the engine's `start` across the component
		// boundary (see okfBundleDurable.test.ts): reaching it proves admission.
		for (const claim of ["actor", "orgA"] as const) {
			await expect(
				served("okfBundleDurable:startOkfBundleExportDurable", claim),
			).rejects.toThrow(/getFunctionMetadata/);
			for (const name of [
				"okfBundleDurable:getOkfBundleExportDurableStatus",
				"okfBundleDurable:cancelOkfBundleExportDurable",
			]) {
				const w = await world();
				try {
					await byName(name).call(asService(w.t), w, w.claims[claim]);
				} catch (error) {
					// Past the gate. The engine call itself then fails on main too
					// (the component requires an `orgId` these two doors do not pass).
					expect(String(error)).not.toContain("RBAC_DENIED");
				}
			}
		}
		const w = await world();
		for (const [name, args] of [
			[
				"okfBundleDurable:startOkfBundleExportDurable",
				{ namespace: `team/${B_ID}` },
			],
			[
				"okfBundleDurable:getOkfBundleExportDurableStatus",
				{ jobId: `job-${B}` },
			],
			["okfBundleDurable:cancelOkfBundleExportDurable", { jobId: `job-${B}` }],
		] as const) {
			const said = await refusalOf(
				byName(name).call(asService(w.t), w, { ...w.claims.orgA, ...args }),
			);
			expect(said).toContain("RBAC_DENIED");
		}
	});

	test("getMembership: the claimed organisation's members only", async () => {
		const org = await served("orgMembership:getMembership", "orgA");
		expect(
			(org.value as Array<{ clerkOrgSlug: string }>).map((r) => r.clerkOrgSlug),
		).toEqual([A]);
		const w = await world();
		const said = await refusalOf(
			asService(w.t).query(api.orgMembership.getMembership, {
				clerkOrgSlug: B,
				...w.claims.orgA,
			} as never),
		);
		expect(said).toContain("not-own-organisation");
		const fleet = await asService(w.t).query(api.orgMembership.getMembership, {
			clerkOrgSlug: B,
			...w.claims.actor,
		} as never);
		expect(fleet).toHaveLength(1);
	});
});

describe("SESSION: ordinary sessions are served as before", () => {
	test("a member reads and writes its own organisation", async () => {
		const w = await world();
		await w.t.run((ctx) =>
			ctx.db.insert("memberWriterRoles", {
				roles: ["org:admin"],
				updatedAt: NOW,
			}),
		);
		const me = asMember(w.t, A);
		const run = (name: string) => byName(name).call(me, w, {});
		expect(names(await run("dashboard:getProjectSummary"))).toEqual([
			"project-a",
		]);
		expect(contents(await run("messages:listByChannel"))).toEqual([`msg-${A}`]);
		expect(await run("orgRoster:getMyOrgRoster")).toEqual(["ada"]);
		expect(await run("diary:listByDateRange")).toHaveLength(1);
		expect(await run("oauth:canCreateOrganization")).toEqual({
			allowed: false,
		});
		expect(typeof (await run("kbMutations:generateUploadUrl"))).toBe("string");
		expect(
			await me.mutation(api.diary.deleteDiary, { diaryId: w.ids.diaryA }),
		).toEqual({ deleted: true });
		expect(
			await me.mutation(api.briefingNotes.deleteBriefingNote, {
				noteId: w.ids.noteA,
			}),
		).toEqual({ deleted: true });
		await run("missions:updateProgress");
	});

	test("a signed-in person with no organisation gets the shape it got", async () => {
		const w = await world();
		const me = asPreOrg(w.t);
		expect(await me.query(api.messages.listByChannel, {})).toEqual({
			refused: true,
			items: [],
		});
		expect(await me.query(api.oauth.canCreateOrganization, {})).toEqual({
			allowed: false,
		});
		expect(await me.query(api.orgRoster.getMyOrgRoster, {})).toEqual([]);
		expect(await me.query(api.dashboard.getProjectSummary, {})).toEqual({
			refused: true,
			items: [],
		});
	});

	test("the operator admin may still create an organisation", async () => {
		const w = await world();
		const operator = await w.t.run(async (ctx) =>
			(await ctx.db.query("client_org_mapping").collect()).find(
				(r) => r.orgKind === "operator",
			),
		);
		const admin = w.t.withIdentity({
			subject: "operator-human",
			org_slug: operator?.clerkOrgSlug,
			org_id: operator?.clerkOrgId,
			org_role: "org:admin",
		} as Identity);
		expect(await admin.query(api.oauth.canCreateOrganization, {})).toEqual({
			allowed: true,
		});
	});

	test("an anonymous caller is not told it is a claimless service account", async () => {
		const w = await world();
		const said = await refusalOf(w.t.query(api.messages.listByChannel, {}));
		expect(said).toContain("RBAC_DENIED");
		expect(said).not.toContain("claimless-service-account");
	});
});

// With a verified agent, a diary entry is owned by ID, never by name: the entry
// is the fleet's and the agent wrote it.
describe("diary:deleteDiary ownership by agent ID", () => {
	const entry = (w: World, extra: Record<string, unknown>) =>
		w.t.run((ctx) =>
			ctx.db.insert("diary", {
				date: "2026-01-03",
				orchestrator: "sigma",
				content: "d",
				createdAt: NOW,
				...extra,
			}),
		);
	const operatorStampOf = (w: World) =>
		w.t.run(async (ctx) => {
			const row = await ctx.db.get(w.ids.diaryFleet);
			return { orgId: row?.orgId, clerkOrgId: row?.clerkOrgId };
		});
	const clientStamp = { orgId: B, clerkOrgId: B_ID };

	const refusedAndKept = async (
		w: World,
		diaryId: Awaited<ReturnType<typeof entry>>,
		reason: string,
	) => {
		const said = await refusalOf(
			asService(w.t).mutation(api.diary.deleteDiary, {
				diaryId,
				callerOrchestrator: "sigma",
				...w.claims.actor,
			} as never),
		);
		expect(said).toContain("RBAC_DENIED");
		expect(said).toContain("diary:deleteDiary");
		expect(said).toContain(reason);
		expect(await w.t.run((ctx) => ctx.db.get(diaryId))).not.toBeNull();
	};

	test("PRESENT: the operator agent deletes the entry it wrote", async () => {
		const w = await world();
		const diaryId = await entry(w, {
			...(await operatorStampOf(w)),
			createdById: w.fleet.sigma,
		});
		expect(
			await asService(w.t).mutation(api.diary.deleteDiary, {
				diaryId,
				callerOrchestrator: "sigma",
				...w.claims.actor,
			} as never),
		).toEqual({ deleted: true });
		expect(await w.t.run((ctx) => ctx.db.get(diaryId))).toBeNull();
	});

	test("REFUSED: a client seat of the same name wrote it", async () => {
		const w = await world();
		const diaryId = await entry(w, {
			...clientStamp,
			createdById: "another-organisation-agent",
		});
		await refusedAndKept(w, diaryId, "entry-not-fleet");
	});

	test("REFUSED: a client organisation's entry, even carrying the agent's ID", async () => {
		const w = await world();
		const diaryId = await entry(w, {
			...clientStamp,
			createdById: w.fleet.sigma,
		});
		await refusedAndKept(w, diaryId, "entry-not-fleet");
	});

	test("REFUSED: another operator agent wrote it", async () => {
		const w = await world();
		const diaryId = await entry(w, {
			...(await operatorStampOf(w)),
			createdById: w.fleet.eta,
		});
		await refusedAndKept(w, diaryId, "not-author");
	});

	test("REFUSED: a legacy row with no author ID", async () => {
		const w = await world();
		const diaryId = await entry(w, await operatorStampOf(w));
		await refusedAndKept(w, diaryId, "no-author-id");
	});

	test("UNCHANGED: an organisation admin deletes its own organisation's entry, author ID or not", async () => {
		const w = await world();
		await w.t.run((ctx) =>
			ctx.db.insert("memberWriterRoles", {
				roles: ["org:admin"],
				updatedAt: NOW,
			}),
		);
		expect(
			await asMember(w.t, A).mutation(api.diary.deleteDiary, {
				diaryId: w.ids.diaryA,
			}),
		).toEqual({ deleted: true });
	});
});
