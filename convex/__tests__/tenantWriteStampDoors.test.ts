/// <reference types="vite/client" />
/**
 * A row that carries an organisation's slug also carries its permanent ID, or the
 * write is refused with a typed code; a row with neither is a fleet row and stays
 * allowed (task k1768vhaqbsf7kvtb4z8xhx6818hg19t).
 *
 * Organisations here: `acme` (mapping with a permanent ID) and `noid` (mapping
 * without one). No operator organisation is seeded, as on a self-host deployment.
 * Person doors run under a member identity, never the fleet service account.
 */

import { describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";
import { api, internal } from "../_generated/api";
import type { TableNames } from "../_generated/dataModel";
import { upsertAdminMembership } from "../orgMembership";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("search"),
	),
);

const ACME = "acme";
const ACME_ID = testClerkOrgId(ACME) as string;
const NOID = "noid";
const NOT_FOUND_ID = /ORG_MAPPING_NOT_FOUND/;

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;

async function seed(): Promise<T> {
	const t = createT();
	await t.run(async (ctx) => {
		for (const [slug, clerkOrgId] of [
			[ACME, ACME_ID],
			[NOID, undefined],
		] as const) {
			const agentId = await ctx.db.insert("agents", {
				orgSlug: slug,
				...(clerkOrgId === undefined ? {} : { clerkOrgId }),
				name: `${slug}-agent`,
				normalizedName: `${slug}-agent`,
				isActive: true,
				createdAt: 1,
			});
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				...(clerkOrgId === undefined ? {} : { clerkOrgId }),
				displayName: slug,
				allowedOrchestrators: [`${slug}-agent`, "lea"],
				allowedAgentIds: [agentId],
				scopes: ["view-own-tasks", "view-own-missions", "manage-repo-mappings"],
				isActive: true,
				createdAt: 1,
			});
		}
	});
	return t;
}

const member = (t: T) =>
	t.withIdentity({
		subject: "person-acme",
		org_id: ACME_ID,
		organizationId: ACME,
		org_role: "org:admin",
	} as Parameters<T["withIdentity"]>[0]);

const allowMemberWrites = (t: T) =>
	t.run(async (ctx) => {
		await ctx.db.insert("memberWriterRoles", {
			orgSlug: ACME,
			clerkOrgId: ACME_ID,
			roles: ["org:admin"],
			updatedAt: 1,
		});
	});

const rows = (t: T, table: TableNames) =>
	t.run(async (ctx) => (await ctx.db.query(table).collect()) as unknown[]);
const rowsOf = async (t: T, table: TableNames) =>
	(await rows(t, table)) as Record<string, unknown>[];

const STAMPED = { orgId: ACME, clerkOrgId: ACME_ID };

describe("member doors: the row carries the slug and the ID", () => {
	test("messages:sendMessage stamps message and receipt", async () => {
		const t = await seed();
		await allowMemberWrites(t);
		await t.run(async (ctx) => {
			await ctx.db.insert("profiles", {
				orchestratorId: "acme-agent",
				name: "acme-agent",
				static: { role: "r", workspace: "w", capabilities: [] },
				dynamic: { lastSeen: 1, sessionCount: 1 },
			});
		});
		await member(t).mutation(api.messages.sendMessage, {
			from: "lea",
			channel: "acme-agent",
			content: "hello",
		});
		for (const table of ["messages", "messageReceipts"] as const) {
			for (const row of await rowsOf(t, table)) {
				expect(row).toMatchObject({ tenantId: ACME, tenantOrgId: ACME_ID });
			}
		}
		expect((await rowsOf(t, "messages")).length).toBe(1);
	});

	test("missions:create, businessUnits:create, tasks:create, recurringTasks:create, tasks:bulkComplete, instantiate", async () => {
		const t = await seed();
		await allowMemberWrites(t);
		const missionId = await member(t).mutation(api.missions.create, {
			name: "m",
			project: "p",
			status: "plan",
			priority: "medium",
			pilot: "acme-agent",
			agents: ["acme-agent"],
		});
		await member(t).mutation(api.businessUnits.create, {
			name: "bu",
			description: "d",
			purpose: "p",
			orchestratorId: "acme-agent",
			status: "idea",
			businessModel: "b",
			targetCustomers: "c",
			services: [],
			pricing: "x",
			revenueProjections: { y1: 0, y2: 0, y3: 0 },
			coreTeam: { agents: [], skills: [], hooks: [], plugins: [] },
			coreProcesses: [],
			dependencies: [],
			kpis: [],
		});
		await member(t).mutation(api.tasks.create, {
			title: "one",
			createdBy: "lea",
			project: "p",
			assignedTo: "acme-agent",
			priority: "medium",
			status: "todo",
		});
		await member(t).mutation(api.recurringTasks.create, {
			title: "r",
			project: "p",
			assignedTo: "acme-agent",
			priority: "medium",
			cronExpression: "0 9 * * *",
		});
		const [agent] = await rowsOf(t, "agents");
		await t.run(async (ctx) => {
			await ctx.db.insert("taskClosureConfig", {
				key: "billableProjects",
				value: [],
				updatedAt: 1,
			});
		});
		// The transport's door: the fleet service account acting FOR the org (it
		// then runs as that org's member), with the agent's verified proof.
		const transport = t.withIdentity({
			subject: "test-service-account-user-id",
		});
		await transport.mutation(api.tasks.bulkComplete, {
			verifiedOrg: { orgSlug: ACME, orgId: ACME_ID },
			filter: { assignedTo: "acme-agent" },
			dryRun: false,
			callerOrchestrator: "acme-agent",
			verifiedActor: { agentId: agent._id as never, orgSlug: ACME },
		});
		await t.run(async (ctx) => {
			await ctx.db.insert("missionTemplates", {
				name: "tpl",
				isDefault: false,
				description: "d",
				steps: [{ title: "s", description: "d" }],
				createdBy: "acme-agent",
				createdAt: 1,
				updatedAt: 1,
			});
		});
		await member(t).mutation(
			api.missionTemplates.instantiateTemplateIntoMission,
			{ templateName: "tpl", missionId },
		);
		for (const table of [
			"missions",
			"businessUnits",
			"tasks",
			"recurringTasks",
			"bulk_complete_runs",
		] as const) {
			const written = await rowsOf(t, table);
			expect(written.length, table).toBeGreaterThan(0);
			for (const row of written) expect(row, table).toMatchObject(STAMPED);
		}
		expect((await rowsOf(t, "tasks")).length).toBe(2);
	});

	test("githubRepoMapping:add stamps both", async () => {
		const t = await seed();
		await allowMemberWrites(t);
		await t.run(async (ctx) => {
			await ctx.db.insert("githubOwnerBindings", {
				owner: "acme-gh",
				orgId: ACME,
				clerkOrgId: ACME_ID,
				installationId: 1,
				accountType: "Organization",
				githubUserLogin: "x",
				boundBy: "person-acme",
				boundAt: 1,
				active: true,
			});
		});
		await member(t).mutation(api.githubRepoMapping.add, {
			repo: "acme-gh/app",
			orchestrator: "acme-agent",
			project: "p",
		});
		expect((await rowsOf(t, "githubRepoMapping"))[0]).toMatchObject(STAMPED);
	});

	test("a member of an organisation whose mapping has no ID writes nothing", async () => {
		const t = await seed();
		const noidMember = t.withIdentity({
			subject: "person-noid",
			org_id: testClerkOrgId(NOID),
			organizationId: NOID,
			org_role: "org:admin",
		} as Parameters<T["withIdentity"]>[0]);
		await expect(
			noidMember.mutation(api.missions.create, {
				name: "m",
				project: "p",
				status: "plan",
				priority: "medium",
				pilot: "noid-agent",
				agents: [],
			}),
		).rejects.toThrow(/RBAC_DENIED/);
		expect(await rows(t, "missions")).toHaveLength(0);
	});
});

describe("messages: a tenant named by slug", () => {
	const send = (t: T, tenantId: string | undefined, channel: string) =>
		t.mutation(internal.messages.sendMessageInternal, {
			from: "system",
			channel,
			content: "c",
			...(tenantId === undefined ? {} : { tenantId }),
		});

	test("no ID in the mapping: refused, nothing written", async () => {
		const t = await seed();
		await t.run(async (ctx) => {
			await ctx.db.insert("profiles", {
				orchestratorId: "noid-agent",
				name: "noid-agent",
				static: { role: "r", workspace: "w", capabilities: [] },
				dynamic: { lastSeen: 1, sessionCount: 1 },
			});
		});
		await expect(send(t, NOID, "noid-agent")).rejects.toThrow(NOT_FOUND_ID);
		expect(await rows(t, "messages")).toHaveLength(0);
		expect(await rows(t, "messageReceipts")).toHaveLength(0);
	});

	test("fleet send with no operator organisation still writes, with neither", async () => {
		const t = await seed();
		await t.run(async (ctx) => {
			await ctx.db.insert("profiles", {
				orchestratorId: "solo",
				name: "solo",
				static: { role: "r", workspace: "w", capabilities: [] },
				dynamic: { lastSeen: 1, sessionCount: 1 },
			});
		});
		await send(t, undefined, "solo");
		const [message] = await rowsOf(t, "messages");
		expect(message.tenantId).toBeUndefined();
		expect(message.tenantOrgId).toBeUndefined();
	});
});

describe("scope profiles, mappings, seats and memberships", () => {
	const profile = (clerkOrgSlug?: string) => ({
		profileId: "p1",
		description: "d",
		fromAllowList: [],
		namespaceReadPrefixes: [],
		namespaceWritePrefixes: [],
		...(clerkOrgSlug === undefined ? {} : { clerkOrgSlug }),
	});

	test("oauth:upsertScopeProfile", async () => {
		const t = await seed();
		await expect(
			t.mutation(internal.oauth.upsertScopeProfile, { profile: profile(NOID) }),
		).rejects.toThrow(NOT_FOUND_ID);
		expect(await rows(t, "oauth_scope_profiles")).toHaveLength(0);
		await t.mutation(internal.oauth.upsertScopeProfile, {
			profile: profile(ACME),
		});
		expect((await rowsOf(t, "oauth_scope_profiles"))[0]).toMatchObject({
			clerkOrgSlug: ACME,
			clerkOrgId: ACME_ID,
		});
		await expect(
			t.mutation(internal.oauth.upsertScopeProfile, { profile: profile(NOID) }),
		).rejects.toThrow(NOT_FOUND_ID);
		// A profile naming no organisation leaves the stored pair alone.
		await t.mutation(internal.oauth.upsertScopeProfile, { profile: profile() });
		expect((await rowsOf(t, "oauth_scope_profiles"))[0]).toMatchObject({
			clerkOrgSlug: ACME,
			clerkOrgId: ACME_ID,
		});
	});

	test("tenantOrgSeed: bind and move", async () => {
		const t = await seed();
		await t.mutation(internal.oauth.upsertScopeProfile, { profile: profile() });
		await expect(
			t.mutation(internal.tenantOrgSeed.bindScopeProfileToOrg, {
				profileId: "p1",
				clerkOrgSlug: NOID,
			}),
		).rejects.toThrow(NOT_FOUND_ID);
		await t.mutation(internal.tenantOrgSeed.bindScopeProfileToOrg, {
			profileId: "p1",
			clerkOrgSlug: ACME,
		});
		expect((await rowsOf(t, "oauth_scope_profiles"))[0]).toMatchObject({
			clerkOrgSlug: ACME,
			clerkOrgId: ACME_ID,
		});
		await expect(
			t.mutation(internal.tenantOrgSeed.moveScopeProfileToOrg, {
				profileId: "p1",
				targetClerkOrgSlug: NOID,
				confirmProfileId: "p1",
				reason: "moving the seat for a test",
			}),
		).rejects.toThrow(NOT_FOUND_ID);
		expect((await rowsOf(t, "oauth_scope_profiles"))[0]).toMatchObject({
			clerkOrgSlug: ACME,
		});
	});

	test("tenantOrgSeed:seedClientOrgMapping requires the permanent ID", async () => {
		const t = await seed();
		const args = {
			clerkOrgSlug: "new-org",
			displayName: "n",
			allowedOrchestrators: [],
			scopes: [],
		};
		await expect(
			t.mutation(internal.tenantOrgSeed.seedClientOrgMapping, args),
		).rejects.toThrow(/CLERK_ORG_ID_INVALID/);
		await expect(
			t.mutation(internal.tenantOrgSeed.seedClientOrgMapping, {
				...args,
				clerkOrgId: ACME_ID,
			}),
		).rejects.toThrow(/CLERK_ORG_ID_TAKEN/);
		expect(await rows(t, "client_org_mapping")).toHaveLength(2);
		await t.mutation(internal.tenantOrgSeed.seedClientOrgMapping, {
			...args,
			clerkOrgId: "org_new",
		});
		expect((await rowsOf(t, "client_org_mapping"))[2]).toMatchObject({
			clerkOrgSlug: "new-org",
			clerkOrgId: "org_new",
		});
	});

	test("clientOrgMapping:seedSeatAgents", async () => {
		const t = await seed();
		const [acme, noid] = await rowsOf(t, "client_org_mapping");
		await expect(
			t.mutation(internal.clientOrgMapping.seedSeatAgents, {
				mappingId: noid._id as never,
				names: ["seat"],
			}),
		).rejects.toThrow(NOT_FOUND_ID);
		expect(await rows(t, "agents")).toHaveLength(2);
		await t.mutation(internal.clientOrgMapping.seedSeatAgents, {
			mappingId: acme._id as never,
			names: ["seat"],
		});
		expect((await rowsOf(t, "agents"))[2]).toMatchObject({
			orgSlug: ACME,
			clerkOrgId: ACME_ID,
		});
	});

	test("orgMembership upsertAdminMembership", async () => {
		const t = await seed();
		await expect(
			t.run((ctx) => upsertAdminMembership(ctx, NOID, "u1")),
		).rejects.toThrow(NOT_FOUND_ID);
		expect(await rows(t, "orgMembership")).toHaveLength(0);
		await t.run((ctx) => upsertAdminMembership(ctx, ACME, "u1"));
		expect((await rowsOf(t, "orgMembership"))[0]).toMatchObject({
			clerkOrgSlug: ACME,
			clerkOrgId: ACME_ID,
		});
	});

	test("memberWriterRoles:setMemberWriterRoles", async () => {
		const t = await seed();
		const set = (orgSlug?: string) =>
			t.mutation(internal.memberWriterRoles.setMemberWriterRoles, {
				...(orgSlug === undefined ? {} : { orgSlug }),
				roles: ["org:admin"],
			});
		await expect(set("ghost")).rejects.toThrow(NOT_FOUND_ID);
		await expect(set(NOID)).rejects.toThrow(NOT_FOUND_ID);
		expect(await rows(t, "memberWriterRoles")).toHaveLength(0);
		await set();
		await set(ACME);
		const written = await rowsOf(t, "memberWriterRoles");
		expect(written[0].clerkOrgId).toBeUndefined();
		expect(written[1]).toMatchObject({ orgSlug: ACME, clerkOrgId: ACME_ID });
	});

	test("the client token walk skips a token it cannot stamp", async () => {
		const t = await seed();
		await t.mutation(internal.oauth.upsertScopeProfile, { profile: profile() });
		await t.run(async (ctx) => {
			// A profile bound to an organisation whose mapping has no ID.
			await ctx.db.insert("oauth_scope_profiles", {
				...profile(NOID),
				profileId: "p-noid",
				createdAt: 1,
				updatedAt: 1,
			});
			await ctx.db.insert("oauth_access_tokens", {
				tokenHash: "h",
				clientId: "c",
				userId: "u",
				scopes: [],
				scopeProfile: "p1",
				fromAllowList: [],
				namespaceReadPrefixes: [],
				namespaceWritePrefixes: [],
				expiresAt: Date.now() + 1e9,
				createdAt: 1,
			});
		});
		await t.mutation(internal.oauth.continueClientTokenWalk, {
			op: "retarget_scope",
			clientId: "c",
			now: Date.now(),
			newScopeProfile: "p-noid",
			accessCursor: null,
			accessDone: false,
			refreshCursor: null,
			refreshDone: true,
		});
		const [token] = await rowsOf(t, "oauth_access_tokens");
		expect(token.scopeProfile).toBe("p1");
		expect(token.clerkOrgSlug).toBeUndefined();
	});
});

describe("webhook, cron and imports", () => {
	const event = {
		repo: "acme-gh/app",
		issueNumber: 1,
		title: "t",
		body: "b",
		htmlUrl: "u",
		labels: [],
		status: "open" as const,
		githubCreatedAt: 1,
		githubUpdatedAt: 1,
	};

	// The permanent ID of an organisation that has one.
	const idOf = (orgId: string) =>
		orgId === NOID ? {} : { clerkOrgId: testClerkOrgId(orgId) as string };

	async function mapRepo(t: T, orgId: string | undefined) {
		await t.run(async (ctx) => {
			const [old] = await ctx.db.query("githubRepoMapping").collect();
			if (old) await ctx.db.delete(old._id);
			if (orgId === undefined) return;
			await ctx.db.insert("githubRepoMapping", {
				repo: event.repo,
				orchestrator: "a",
				project: "p",
				active: true,
				orgId,
				...idOf(orgId),
			});
			await ctx.db.insert("githubOwnerBindings", {
				owner: "acme-gh",
				orgId,
				...idOf(orgId),
				installationId: 1,
				accountType: "Organization",
				githubUserLogin: "x",
				boundBy: "u",
				boundAt: 1,
				active: true,
			});
		});
	}

	test("issues:upsertFromGitHub stamps both, never clears, refuses a slug without ID", async () => {
		const t = await seed();
		await mapRepo(t, ACME);
		await t.mutation(internal.issues.upsertFromGitHub, event);
		expect((await rowsOf(t, "issues"))[0]).toMatchObject(STAMPED);
		await mapRepo(t, undefined);
		await t.mutation(internal.issues.upsertFromGitHub, {
			...event,
			title: "t2",
		});
		expect((await rowsOf(t, "issues"))[0]).toMatchObject({
			...STAMPED,
			title: "t2",
		});

		const u = await seed();
		await mapRepo(u, NOID);
		await expect(
			u.mutation(internal.issues.upsertFromGitHub, event),
		).rejects.toThrow("MAPPING_UNPROVEN");
		expect(await rows(u, "issues")).toHaveLength(0);
	});

	test("issues:upsertFromGitHub: an event carrying an ID alone never changes a stored organisation", async () => {
		const t = await seed();
		await mapRepo(t, ACME);
		await t.mutation(internal.issues.upsertFromGitHub, event);
		// A fleet mapping stamped with another organisation's ID and no slug.
		await mapRepo(t, undefined);
		await t.run(async (ctx) => {
			await ctx.db.insert("githubRepoMapping", {
				repo: event.repo,
				orchestrator: "a",
				project: "p",
				active: true,
				clerkOrgId: testClerkOrgId("other") as string,
			});
		});
		await t.mutation(internal.issues.upsertFromGitHub, {
			...event,
			title: "t3",
		});
		expect((await rowsOf(t, "issues"))[0]).toMatchObject({
			...STAMPED,
			title: "t3",
		});
	});

	test("recurringTasks:processDueTasks skips and records a slug it cannot stamp", async () => {
		const t = await seed();
		await t.run(async (ctx) => {
			for (const orgId of [ACME, NOID, undefined]) {
				await ctx.db.insert("recurringTasks", {
					title: `r-${orgId ?? "fleet"}`,
					assignedTo: "a",
					priority: "medium",
					project: "p",
					cronExpression: "0 9 * * *",
					nextRunAt: 1,
					active: true,
					createdBy: "a",
					...(orgId === undefined ? {} : { orgId }),
					createdAt: 1,
					updatedAt: 1,
				});
			}
		});
		const result = await t.mutation(
			internal.recurringTasks.processDueTasks,
			{},
		);
		expect(result).toEqual({ created: 2, failed: 1 });
		const tasks = await rowsOf(t, "tasks");
		expect(tasks.map((r) => r.title).sort()).toEqual(["r-acme", "r-fleet"]);
		expect(tasks.find((r) => r.title === "r-acme")).toMatchObject(STAMPED);
		const skipped = (await rowsOf(t, "recurringTasks")).find(
			(r) => r.orgId === NOID,
		);
		expect(skipped?.lastSkipReason).toMatch(NOT_FOUND_ID);
	});

	test("imports: a namespace naming an organisation is stamped or refused", async () => {
		const t = await seed();
		const memory = (namespace: string, contentHash: string) =>
			t.mutation(internal.okfBundle._insertImportedMemory, {
				namespace,
				type: "reference",
				content: "c",
				createdBy: "a",
				contentHash,
				now: 1,
			});
		const task = (namespace: string, contentHash: string) =>
			t.mutation(internal.okfBundle._insertImportedTask, {
				reader: { isMaster: true, fleetWide: true, masterSource: "service-account" },
				namespace,
				title: "t",
				project: "p",
				assignedTo: "a",
				priority: "medium",
				status: "todo",
				createdBy: "a",
				contentHash,
				now: 1,
			});
		const briefing = (namespace: string, contentHash: string) =>
			t.mutation(internal.okfBundle._insertImportedBriefing, {
				reader: { isMaster: true, fleetWide: true, masterSource: "service-account" },
				namespace,
				title: "t",
				topic: "x",
				participants: [],
				content: "c",
				createdBy: "a",
				contentHash,
				now: 1,
			});
		const chunk = (namespace: string) =>
			t.mutation(internal.kbMutations.insertChunk, {
				namespace,
				content: "c",
				filename: "f",
				mimeType: "text/plain",
				chunkIndex: 0,
				storageId: "s",
				docId: "d",
			});
		for (const write of [
			() => memory(`team/${NOID}`, "1"),
			() => task(`team/${NOID}`, "1"),
			() => briefing(`team/${NOID}`, "1"),
			() => chunk(`team/${NOID}`),
		]) {
			await expect(write()).rejects.toThrow(NOT_FOUND_ID);
		}
		for (const table of ["memories", "tasks", "briefingNotes"] as const) {
			expect(await rows(t, table), table).toHaveLength(0);
		}
		await task(`team/${ACME_ID}`, "2");
		await briefing(`team/${ACME_ID}`, "2");
		for (const table of ["tasks", "briefingNotes"] as const) {
			expect((await rowsOf(t, table))[0]).toMatchObject({
				orgId: ACME_ID,
				clerkOrgId: ACME_ID,
			});
		}
		// No operator organisation here (self-host): a name that is no organisation is served.
		await task("project/some-repo", "3");
		await memory("project/some-repo", "3");
		await chunk("orchestrator/someone");
		expect(await rows(t, "memories")).toHaveLength(2);
	});
});

describe("migrations skip a row they would stamp with a slug alone", () => {
	async function operator(t: T, clerkOrgId: string | undefined) {
		await t.run(async (ctx) => {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: "ops",
				...(clerkOrgId === undefined ? {} : { clerkOrgId }),
				displayName: "ops",
				allowedOrchestrators: [],
				scopes: [],
				isActive: true,
				orgKind: "operator",
				createdAt: 1,
			});
		});
	}
	const note = (t: T, createdBy: string) =>
		t.run((ctx) =>
			ctx.db.insert("briefingNotes", {
				title: "n",
				topic: "x",
				participants: [],
				content: "body",
				createdBy,
				createdAt: 1,
			}),
		);

	test("backfill_org_stamp: stampOne and run", async () => {
		const t = await seed();
		await operator(t, "org_ops");
		const bad = await note(t, "noid-agent");
		const one = await t.mutation(internal.migrations.backfill_org_stamp.stampOne, {
			table: "briefingNotes",
			id: bad,
			dryRun: false,
		});
		expect(one.decided).toBe("skippedNoOrgId");
		const page = await t.mutation(internal.migrations.backfill_org_stamp.run, {
			table: "briefingNotes",
			dryRun: false,
		});
		expect(page).toMatchObject({ stamped: 0, skippedNoOrgId: 1 });
		expect((await rowsOf(t, "briefingNotes"))[0].orgId).toBeUndefined();
		await note(t, "acme-agent");
		await t.mutation(internal.migrations.backfill_org_stamp.run, {
			table: "briefingNotes",
			dryRun: false,
		});
		expect((await rowsOf(t, "briefingNotes"))[1]).toMatchObject(STAMPED);
	});

	test("offloadNoteBody:offloadOne offloads and leaves the row unstamped", async () => {
		const t = await seed();
		await operator(t, "org_ops");
		const id = await note(t, "noid-agent");
		const result = await t.mutation(
			internal.migrations.offloadNoteBody.offloadOne,
			{ id, dryRun: false },
		);
		expect(result).toMatchObject({
			body: "offloaded",
			stamp: "skippedNoOrgId",
			stampedTo: null,
		});
		expect((await rowsOf(t, "briefingNotes"))[0].orgId).toBeUndefined();
	});

	test("fleetOrgStamp and stampFleetRepoMappings: an operator without ID stamps nothing", async () => {
		const t = await seed();
		await operator(t, undefined);
		await t.run(async (ctx) => {
			await ctx.db.insert("agents", {
				orgSlug: "ops",
				name: "ops-agent",
				normalizedName: "ops-agent",
				isActive: true,
				createdAt: 1,
			});
			await ctx.db.insert("missions", {
				name: "m",
				project: "p",
				status: "plan",
				priority: "medium",
				pilot: "ops-agent",
				agents: [],
				createdBy: "ops-agent",
				createdAt: 1,
				updatedAt: 1,
			});
			await ctx.db.insert("githubRepoMapping", {
				repo: "o/r",
				orchestrator: "a",
				project: "p",
				active: true,
			});
		});
		const stamped = await t.mutation(internal.migrations.fleetOrgStamp.run, {
			table: "missions",
			apply: true,
		});
		expect(stamped).toMatchObject({ stamped: 0, skippedNoOrgId: 1 });
		const repos = await t.mutation(
			internal.migrations.stampFleetRepoMappings.run,
			{ apply: true },
		);
		expect(repos).toMatchObject({ stampedIds: [], skippedNoOrgId: 1 });
		expect((await rowsOf(t, "missions"))[0].orgId).toBeUndefined();
		expect((await rowsOf(t, "githubRepoMapping"))[0].orgId).toBeUndefined();
	});

	test("backfillOrgIds skips a task whose parent's organisation has no ID", async () => {
		const t = await seed();
		await t.run(async (ctx) => {
			const missionId = await ctx.db.insert("missions", {
				name: "m",
				project: "p",
				status: "plan",
				priority: "medium",
				pilot: "a",
				agents: [],
				createdBy: "a",
				orgId: NOID,
				createdAt: 1,
				updatedAt: 1,
			});
			await ctx.db.insert("tasks", {
				title: "t",
				assignedTo: "a",
				priority: "medium",
				status: "todo",
				createdBy: "a",
				missionId,
				createdAt: 1,
				updatedAt: 1,
			});
		});
		vi.useFakeTimers();
		await t.mutation(internal.migrations.backfillOrgIds.run, { apply: true });
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		vi.useRealTimers();
		expect((await rowsOf(t, "tasks"))[0].orgId).toBeUndefined();
	});

	test("receiptTenantBackfill counts the receipt it cannot stamp", async () => {
		const t = await seed();
		await t.run(async (ctx) => {
			const messageId = await ctx.db.insert("messages", {
				from: "noid-agent",
				channel: "noid-agent",
				content: "c",
				createdAt: 1,
			});
			await ctx.db.insert("messageReceipts", {
				messageId,
				recipient: "noid-agent",
			});
		});
		const result = await t.mutation(
			internal.receiptTenantBackfill.backfillReceiptTenants,
			{ dryRun: false },
		);
		expect(result).toMatchObject({ notTouched: 1 });
		expect((await rowsOf(t, "messageReceipts"))[0].tenantId).toBeUndefined();
	});

	test("moveRepoMappingToOrg:revert never restores a slug without its ID", async () => {
		const t = await seed();
		const id = await t.run((ctx) =>
			ctx.db.insert("githubRepoMapping", {
				repo: "o/r",
				orchestrator: "a",
				project: "p",
				active: true,
				...STAMPED,
			}),
		);
		const result = await t.mutation(
			internal.migrations.moveRepoMappingToOrg.revert,
			{ moved: [{ id, prior: { orgId: NOID } }] },
		);
		expect(result).toEqual({ reverted: 0, skippedNoOrgId: 1 });
		expect((await rowsOf(t, "githubRepoMapping"))[0]).toMatchObject(STAMPED);
	});
});
