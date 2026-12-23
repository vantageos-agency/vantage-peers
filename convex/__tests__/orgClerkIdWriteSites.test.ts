/// <reference types="vite/client" />
//
// Org identity by Clerk org ID (Pi ruling (d), task k174d95s5qqy8t2r5rdrz3pr3d8fqv82),
// EXPAND phase: THE CLASS-CLOSING TEST.
//
// backfill_org_clerk_id fills the id column of every table in ORG_COLUMNS ONCE. Every
// row written after it is only correct if the write path stamps the id beside the
// slug. A test that pins the sites someone remembered cannot catch the site nobody
// did (Argus REVISE on PR #1482: five tables wrote the slug and no id). So this test
// does not list sites. It walks ORG_COLUMNS itself:
//
//   1. DRIVERS must have exactly one entry per table in ORG_COLUMNS. A table added to
//      ORG_COLUMNS without a driver fails the coverage test below, and fails `tsc`
//      (`satisfies Record<OrgIdTable, Driver>`): the author cannot add a table and
//      forget the write.
//   2. Each driver performs a REAL write through the table's public or internal write
//      path, as a member of an organisation whose mapping carries an id.
//   3. The assertion reads the rows the table now holds and requires at least one to
//      carry the slug AND the id, and every row that carries a slug to carry the id
//      of THAT slug's mapping.
//
// Hermetic: no deployment is touched. Fictitious identifiers only.

import { createHash } from "node:crypto";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import {
	type OrgIdTable,
	ORG_COLUMNS,
	TABLE_ORDER,
} from "../migrations/backfill_org_clerk_id";
import { upsertAdminMembership } from "../orgMembership";
import schema from "../schema";
import { mintAgentSecret, actingWith } from "../../tests/lib/seedFleetAgents";
import { seedRosterAgent } from "../../tests/fixtures/rosterAgent";
import { seedRosterAgents } from "../../tests/lib/seedRosterAgents";
import { agentIdOf, seedAgents } from "../../tests/lib/agentIdOf";
import { testClerkOrgId } from "../../tests/fixtures/testClerkOrgId";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync"),
	),
);
const NOW = 1_700_000_000_000;
const SEAT = "seat-x";
const MASTER = "test-master-token-org-clerk-id-write-sites";

const ACME = { slug: "acme-hr", id: "org_ACME1" };
const ID_BY_SLUG: Record<string, string> = { [ACME.slug]: ACME.id };

const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof createT>;
type Identity = Parameters<T["withIdentity"]>[0];

const asOrg = (t: T, slug: string) =>
	t.withIdentity({
		subject: `user-${slug}`,
		organizationId: slug,
		org_id: ID_BY_SLUG[slug],
		org_role: "org:editor",
	} as Identity);
const adminOf = (t: T, org: string) =>
	t.withIdentity({
		subject: `admin-of-${org}`,
		org_slug: org,
		org_id: ID_BY_SLUG[org],
		org_role: "org:admin",
	} as Identity);
const serviceAccount = (t: T) =>
	t.withIdentity({ subject: "test-service-account-user-id" } as Identity);

async function seedWorld(t: T, mappingClerkOrgId: string | undefined) {
	await t.run(async (ctx) => {
		// A member writes or deletes a diary entry with a writer role (data).
		await ctx.db.insert("memberWriterRoles", { roles: ["org:admin", "org:editor"], updatedAt: 1 });
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: ACME.slug,
			allowedOrchestrators: [SEAT],
			scopes: ["view-own-tasks", "view-own-missions"],
			displayName: ACME.slug,
			isActive: true,
			createdAt: NOW,
			...(mappingClerkOrgId === undefined
				? {}
				: { clerkOrgId: mappingClerkOrgId }),
		});
		await ctx.db.insert("taskClosureConfig", {
			key: "billableProjects",
			value: [],
			updatedAt: 0,
		});
		await ctx.db.insert("profiles", {
			orchestratorId: "recipient-role",
			name: "recipient-role",
			static: { role: "recipient-role", workspace: "w", capabilities: [] },
			dynamic: { lastSeen: NOW, sessionCount: 1 },
		});
	});
}

type Driver = (t: T) => Promise<unknown>;

// The task doors decide on agent IDs: the seat is an agent of the org and the
// member acting as it presents its credential.
async function seatCredential(t: T): Promise<string> {
	await seedAgents(t, [[ACME.slug, SEAT]]);
	return await mintAgentSecret(t, ACME.slug, SEAT, ACME.id);
}

// A member of ACME may map a repo only with the scope and a GitHub-verified
// owner binding for the repo's owner.
async function mapAcmeRepo(t: T) {
	await t.run(async (ctx) => {
		const m = await ctx.db
			.query("client_org_mapping")
			.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", ACME.slug))
			.unique();
		if (m) {
			await ctx.db.patch(m._id, {
				scopes: [...m.scopes, "manage-repo-mappings"],
			});
		}
		await ctx.db.insert("githubOwnerBindings", {
			owner: "acme-gh",
			orgId: ACME.slug,
			clerkOrgId: ACME.id,
			installationId: 1,
			accountType: "Organization",
			githubUserLogin: "gh-acme",
			boundBy: "admin-acme",
			boundAt: 1,
			active: true,
		});
	});
	return await asOrg(t, ACME.slug).mutation(api.githubRepoMapping.add, {
		repo: "acme-gh/repo",
		orchestrator: SEAT,
		project: "acme-proj",
	});
}

// One REAL write path per table of ORG_COLUMNS, acting as a member of ACME.
// Tables that still carry the org columns (the backfill migrations keep them) but
// have NO write path any more: iframeEmbedSessions lost createSession /
// touchSession / revokeSession (task k17cbr6y6da096t5e1k869kgb18hd0ht, no caller
// in any repo of the organisation). A table leaves this set the day a door that
// writes it returns, and then needs a driver.
const NO_WRITE_PATH: ReadonlySet<string> = new Set(["iframeEmbedSessions"]);
const WRITTEN_TABLES = TABLE_ORDER.filter(
	(table) => !NO_WRITE_PATH.has(table),
) as Exclude<OrgIdTable, "iframeEmbedSessions">[];

const DRIVERS = {
	missions: async (t) => {
		// A mission names its pilot, participants and creator by agents-row ID
		// (module M10e): the roster's labels are registered as agents first.
		await seedRosterAgents(t);
		return await asOrg(t, ACME.slug).mutation(api.missions.create, {
			name: "m",
			project: "p",
			status: "execute",
			priority: "medium",
			pilot: SEAT,
			agents: [SEAT],
			createdBy: SEAT,
		});
	},
	messages: (t) =>
		t.mutation(internal.messages.sendMessageInternal, {
			from: "pi",
			channel: "recipient-role",
			content: "hello",
			tenantId: ACME.slug,
		}),
	tasks: async (t) =>
		actingWith(asOrg(t, ACME.slug), await seatCredential(t), /./).mutation(api.tasks.create, { project: "test-project",
			title: "t",
			assignedTo: SEAT,
			priority: "high",
			status: "todo",
			createdBy: SEAT,
		}),
	messageReceipts: (t) =>
		t.mutation(internal.messages.sendMessageInternal, {
			from: "pi",
			channel: "recipient-role",
			content: "hello",
			tenantId: ACME.slug,
		}),
	briefingNotes: async (t) => {
		// The human path (no createdBy): the author is the verified subject. An
		// agent author is proved by verifiedActor through the service account,
		// which is a fleet scope and stamps no tenant (no secret argument exists).
		await t.run((ctx) =>
			ctx.db.insert("memberWriterRoles", { roles: ["org:admin"], updatedAt: NOW }),
		);
		return await adminOf(t, ACME.slug).mutation(api.briefingNotes.create, {
			title: "b",
			topic: "t",
			participants: [SEAT],
			content: "c",
		});
	},
	recurringTasks: async (t) => {
		await seedAgents(t, [[ACME.slug, SEAT]]);
		return await t.withIdentity({ subject: "test-service-account-user-id" }).mutation(api.recurringTasks.create, {
			project: "p",
			title: "r",
			assignedTo: SEAT,
			priority: "low",
			cronExpression: "0 9 * * *",
			createdBy: SEAT,
			verifiedActor: {
				agentId: await agentIdOf(t, ACME.slug, SEAT),
				orgSlug: ACME.slug,
			},
		});
	},
	diary: async (t) => {
		// The diary judges the seat by agent ID on the org's ID roster.
		await t.run((ctx) => seedRosterAgent(ctx, ACME.slug, SEAT));
		return await asOrg(t, ACME.slug).mutation(api.diary.write, {
			date: "2026-10-01",
			orchestrator: SEAT,
			content: "d",
		});
	},
	businessUnits: async (t) => {
		// Since M10f a member writes a business unit with a writer role, for an
		// owner that is an agent of its own org on its roster BY ID.
		await seatCredential(t);
		await t.run(async (ctx) => {
			await ctx.db.insert("memberWriterRoles", {
				roles: ["org:admin"],
				updatedAt: NOW,
			});
			const mapping = await ctx.db
				.query("client_org_mapping")
				.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", ACME.slug))
				.unique();
			const seat = (
				await ctx.db
					.query("agents")
					.withIndex("by_org", (q) => q.eq("orgSlug", ACME.slug))
					.collect()
			).find((agent) => agent.name === SEAT);
			if (mapping === null || seat === undefined) throw new Error("seed: seat");
			// The agent carries its org's permanent ID, as a provisioned agent does.
			await ctx.db.patch(seat._id, { clerkOrgId: mapping.clerkOrgId });
			await ctx.db.patch(mapping._id, { allowedAgentIds: [seat._id] });
		});
		return await adminOf(t, ACME.slug).mutation(api.businessUnits.create, {
			name: "bu",
			description: "d",
			purpose: "p",
			orchestratorId: SEAT,
			status: "idea",
			businessModel: "m",
			targetCustomers: "c",
			services: [],
			pricing: "p",
			revenueProjections: { y1: 0, y2: 0, y3: 0 },
			coreTeam: { agents: [], skills: [], hooks: [], plugins: [] },
			coreProcesses: [],
			dependencies: [],
			kpis: [],
		});
	},
	bulk_complete_runs: async (t) =>
		actingWith(asOrg(t, ACME.slug), await seatCredential(t), /./).mutation(api.tasks.bulkComplete, {
			filter: { assignedTo: SEAT },
			dryRun: false,
			callerOrchestrator: SEAT,
		}),
	agents: (t) =>
		adminOf(t, ACME.slug).mutation(api.agents.registerAgent, {
			name: "neo",
		}),
	agent_relations: async (t) => {
		for (const name of ["neo", "trinity"]) {
			await adminOf(t, ACME.slug).mutation(api.agents.registerAgent, {
				name,
			});
		}
		return await adminOf(t, ACME.slug).mutation(api.agentRelations.linkChild, {
			parentAgentId: await agentIdOf(t, ACME.slug, "neo"),
			childAgentId: await agentIdOf(t, ACME.slug, "trinity"),
		});
	},
	agent_credentials: async (t) => {
		await adminOf(t, ACME.slug).mutation(api.agents.registerAgent, {
			name: "neo",
		});
		return await adminOf(t, ACME.slug).mutation(
			api.agentCredentials.mintAgentCredential,
			{ agentId: await agentIdOf(t, ACME.slug, "neo") },
		);
	},
	orgMembership: (t) =>
		t.run((ctx) => upsertAdminMembership(ctx, ACME.slug, "user_admin_1")),
	memberWriterRoles: (t) =>
		t.mutation(internal.memberWriterRoles.setMemberWriterRoles, {
			orgSlug: ACME.slug,
			roles: ["org:admin"],
		}),
	oauth_access_tokens: async (t) => {
		// The token is minted from a profile that carries the org's ID, as a
		// provisioned seat profile does; with no ID on the mapping there is none.
		await t.run(async (ctx) => {
			const mapping = await ctx.db
				.query("client_org_mapping")
				.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", ACME.slug))
				.first();
			if (mapping?.clerkOrgId === undefined) return;
			await ctx.db.insert("oauth_scope_profiles", {
				profileId: "p",
				description: "p",
				fromAllowList: [SEAT],
				namespaceReadPrefixes: [],
				namespaceWritePrefixes: [],
				createdAt: 1,
				updatedAt: 1,
				clerkOrgSlug: ACME.slug,
				clerkOrgId: mapping.clerkOrgId,
			});
		});
		return await serviceAccount(t).mutation(api.oauth.createAccessToken, {
			tokenHash: "hash-1",
			clientId: "client-1",
			userId: SEAT,
			scopes: ["mcp:full"],
			scopeProfile: "p",
			fromAllowList: [SEAT],
			namespaceReadPrefixes: [],
			namespaceWritePrefixes: [],
			expiresAt: NOW + 1000,
			clerkOrgSlug: ACME.slug,
		});
	},
	oauth_scope_profiles: (t) =>
		t.mutation(internal.oauth.upsertScopeProfile, {
			profile: {
				profileId: "seat-profile",
				description: "d",
				fromAllowList: [SEAT],
				namespaceReadPrefixes: [],
				namespaceWritePrefixes: [],
				clerkOrgSlug: ACME.slug,
			},
		}),
	githubRepoMapping: (t) => mapAcmeRepo(t),
	issues: async (t) => {
		await mapAcmeRepo(t);
		return await t.mutation(internal.issues.upsertFromGitHub, {
			repo: "acme-gh/repo",
			issueNumber: 1,
			title: "i",
			body: "b",
			htmlUrl: "https://example.test/acme-gh/repo/1",
			labels: [],
			status: "open",
			githubCreatedAt: NOW,
			githubUpdatedAt: NOW,
		});
	},
	kbUploads: async (t) => {
		const sha256 = createHash("sha256").update("file").digest("hex");
		const member = asOrg(t, ACME.slug);
		const { ticket } = await member.mutation(
			api.kbMutations.generateUploadUrlWithTicket,
			{ orgId: ACME.slug, namespace: `team/${ACME.slug}`, sha256 },
		);
		const storageId = await t.run((ctx) =>
			ctx.storage.store(new Blob(["file"])),
		);
		return await member.mutation(api.kbMutations.claimUpload, {
			storageId,
			ticket,
		});
	},
} satisfies Record<Exclude<OrgIdTable, "iframeEmbedSessions">, Driver>;

const rowsOf = (t: T, table: OrgIdTable) =>
	t.run(
		async (ctx) =>
			(await ctx.db.query(table).collect()) as unknown as Record<
				string,
				unknown
			>[],
	);

beforeEach(() => {
	vi.stubEnv("BEARER_SECRET_MASTER", MASTER);
});
afterEach(() => {
	vi.unstubAllEnvs();
});

// The fleet master is the verified service account (the MCP server's own identity);
// the master secret passed as callerToken no longer authorises anything.
const FLEET_MASTER = { subject: "test-service-account-user-id" };

describe("every table in ORG_COLUMNS has a real write path that stamps slug AND id", () => {
	test("COVERAGE: a driver exists for exactly the tables of ORG_COLUMNS", () => {
		expect(Object.keys(DRIVERS).sort()).toEqual([...WRITTEN_TABLES].sort());
	});

	for (const table of WRITTEN_TABLES) {
		test(`${table}: a real write stamps ${ORG_COLUMNS[table].slugField} and ${ORG_COLUMNS[table].idField}`, async () => {
			const { slugField, idField } = ORG_COLUMNS[table];
			const t = createT();
			await seedWorld(t, ACME.id);
			await (DRIVERS[table] as Driver)(t);

			const rows = await rowsOf(t, table);
			// The write happened.
			expect(rows.length).toBeGreaterThan(0);
			// It was an ORG-owned row: the slug is the caller's own org.
			const stamped = rows.filter((r) => r[slugField] === ACME.slug);
			expect(stamped.length).toBeGreaterThan(0);
			// Every row that carries a slug carries the id of THAT slug's mapping.
			for (const r of rows) {
				const slug = r[slugField];
				if (typeof slug === "string") {
					expect(r[idField]).toBe(ID_BY_SLUG[slug]);
				}
			}
		});
	}
});

describe("a mapping with no id yet: a member is refused, and no id is ever invented", () => {
	// M4 ruling 2: a member's org is resolved from its org_id claim BY ID only, so a
	// mapping whose clerkOrgId is not filled serves no member (no label fallback).
	// A write path that does not resolve a member (service account, internal)
	// is refused too: a slug is never written without its ID. No row carries an
	// invented id.
	for (const table of WRITTEN_TABLES) {
		test(`${table}: refused while the mapping has no clerkOrgId, never slug only`, async () => {
			const { slugField, idField } = ORG_COLUMNS[table];
			const t = createT();
			await seedWorld(t, undefined);
			let refusal = "";
			try {
				await (DRIVERS[table] as Driver)(t);
			} catch (e) {
				refusal = String((e as { data?: unknown }).data ?? e);
			}
			const rows = await rowsOf(t, table);
			const stamped = rows.filter((r) => r[slugField] === ACME.slug);
			if (refusal !== "") {
				expect(
					refusal.includes("RBAC_DENIED") ||
						refusal.includes("MINT_ORG_ID_REQUIRED") ||
						refusal.includes("ORG_MAPPING_NOT_FOUND"),
				).toBe(true);
				// The refusal is the org not being found, or - for a door that names an
				// assignee first - the assignee not being an agent of an org that has no
				// permanent ID yet (an agent is selected by that ID, never by the slug).
				expect(
					refusal.includes("MINT_ORG_ID_REQUIRED") ||
						refusal.includes("ORG_MAPPING_NOT_FOUND") ||
						refusal.includes("org-mapping-not-found") ||
						refusal.includes("assignee-not-an-agent-of-org"),
				).toBe(true);
			} else {
				// A door that did not refuse wrote no row naming the org.
				expect(stamped).toHaveLength(0);
			}
			for (const r of stamped) expect(r[idField]).toBeUndefined();
		});
	}
});

describe("provisionOrganization: seat rows are keyed by the ID from their first write", () => {
	test("the mapping, oauth_scope_profiles and oauth_access_tokens carry the presented ID; the backfill has nothing to fill", async () => {
		const t = createT();
		const slug = "fresh-org";
		const id = testClerkOrgId(slug);
		await t.withIdentity(FLEET_MASTER).mutation(api.oauth.provisionOrganizationAsService, {
			clerkOrgSlug: slug,
			clerkOrgId: id,
			displayName: slug,
			orchestrators: [{ name: "neo" }],
		});
		const mapping = (
			await t.run((ctx) => ctx.db.query("client_org_mapping").collect())
		).filter((r) => r.clerkOrgSlug === slug);
		expect(mapping.map((r) => r.clerkOrgId)).toEqual([id]);
		for (const table of ["oauth_scope_profiles", "oauth_access_tokens"] as const) {
			const rows = (await rowsOf(t, table)).filter(
				(r) => r.clerkOrgSlug === slug,
			);
			expect(rows.length).toBeGreaterThan(0);
			for (const r of rows) expect(r.clerkOrgId).toBe(id);
			const report = await t.mutation(internal.migrations.backfill_org_clerk_id.run, {
				table,
				dryRun: true,
				cursor: null,
			});
			expect(report.toFill).toBe(0);
			expect(report.undecidable).toBe(0);
		}
	});
});
