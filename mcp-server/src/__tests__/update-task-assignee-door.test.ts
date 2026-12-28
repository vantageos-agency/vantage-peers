/**
 * update_task reassignment: the roster decision is the Convex door's
 * (tasks:update, requireOrchestratorOnRoster), not a second one in the MCP
 * (task k17bqmh6a4b6nw0rzab50tf98x8fyepa).
 *
 * Both poles per kind of non-master connection, through the REAL tool handler
 * against the REAL Convex function, reached the way production reaches it: the
 * fleet service account acting for the bearer's organisation (`withActingOrg`).
 *   served  - a member of the caller's organisation is assigned, the row moves;
 *   refused - a name outside the roster is refused by Convex, the row is
 *             byte-identical afterwards.
 */

import type { ConvexHttpClient } from "convex/browser";
import { anyApi } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import schema from "../../../convex/schema.js";
import { convexTest } from "../../../tests/fixtures/convexTestWithServiceAccount";
import { testClerkOrgId } from "../../../tests/fixtures/testClerkOrgId";
import { agentIdOf } from "../../../tests/lib/agentIdOf.js";
import { insertTaskRow } from "../../../tests/lib/seedFleetAgents.js";
import { seedRosterAgents } from "../../../tests/lib/seedRosterAgents.js";
import { _setInternalClientForTest, type OAuthContext } from "../auth.js";
import { withActingOrg } from "../authenticatedConvexClient.js";
import { registerTools } from "../tools.js";

const modules = Object.fromEntries(
	Object.entries(
		import.meta.glob<Record<string, unknown>>("../../../convex/**/*.ts"),
	).filter(([path]) => !path.includes("backfill")),
);

type T = ReturnType<typeof convexTest>;
type Result = { isError?: boolean; content: Array<{ text: string }> };
type Handler = (args: Record<string, unknown>) => Promise<Result>;

const ORG = "assign-org";
const ORG_ID = testClerkOrgId(ORG);
const FUTURE = Date.now() + 3_600_000;

let t: T;
let asService: T;

function resolveRef(dotted: string) {
	const [mod, fn] = dotted.split(":");
	return (anyApi as Record<string, Record<string, unknown>>)[mod][fn];
}

function bridge(as: T): ConvexHttpClient {
	return {
		query: (name: string, args: unknown) =>
			as.query(resolveRef(name) as never, args as never),
		mutation: (name: string, args: unknown) =>
			as.mutation(resolveRef(name) as never, args as never),
		action: (name: string, args: unknown) =>
			as.action(resolveRef(name) as never, args as never),
	} as unknown as ConvexHttpClient;
}

async function tokenRow(tokenHash: string, extra: Record<string, unknown>) {
	await t.run(async (ctx) => {
		await ctx.db.insert("oauth_access_tokens", {
			tokenHash,
			clientId: "client",
			userId: "user-assign",
			scopes: ["mcp:full"],
			scopeProfile: "tenant",
			fromAllowList: ["mimir"],
			namespaceReadPrefixes: [],
			namespaceWritePrefixes: [],
			expiresAt: FUTURE,
			createdAt: Date.now(),
			clerkOrgSlug: ORG,
			clerkOrgId: ORG_ID,
			...extra,
		} as never);
	});
}

const baseContext = (): OAuthContext => ({
	clientId: "client",
	userId: "user-assign",
	scopes: ["mcp:full"],
	scopeProfile: "tenant",
	fromAllowList: ["mimir"],
	namespaceReadPrefixes: [`team/${ORG_ID}`],
	namespaceWritePrefixes: [`team/${ORG_ID}`],
	expiresAt: FUTURE,
	isMaster: false,
	clerkOrgSlug: ORG,
	orgClerkId: ORG_ID,
});

type Kind = {
	name: string;
	connect: () => Promise<{ ctx: OAuthContext; client: ConvexHttpClient }>;
	args: Record<string, unknown>;
};

const overServiceAccount = (ctx: OAuthContext) => ({
	ctx,
	client: withActingOrg(bridge(asService), ORG_ID),
});

const KINDS: Kind[] = [
	{
		name: "seat token with an agent credential",
		args: { callerOrchestrator: "mimir" },
		connect: async () => {
			await tokenRow("hash-seat-cred", {});
			return overServiceAccount({
				...baseContext(),
				accessTokenHash: "hash-seat-cred",
				actor: {
					orgSlug: ORG,
					agentName: "mimir",
					agentId: String(await agentIdOf(t as never, ORG, "mimir")),
				},
			});
		},
	},
	{
		name: "seat token resolved to its agent by ID, no credential header",
		args: { callerOrchestrator: "mimir" },
		connect: async () => {
			await tokenRow("hash-seat", {});
			return overServiceAccount({
				...baseContext(),
				accessTokenHash: "hash-seat",
				seatAgent: {
					orgId: ORG,
					agentName: "mimir",
					agentId: String(await agentIdOf(t as never, ORG, "mimir")),
				},
			});
		},
	},
	{
		name: "person token",
		args: {},
		connect: async () => {
			await tokenRow("hash-person", {
				principal: "person",
				orgRole: "org:admin",
			});
			return overServiceAccount({
				...baseContext(),
				accessTokenHash: "hash-person",
				principal: "person",
				orgRole: "org:admin",
			});
		},
	},
];

async function updateTask(
	kind: Kind,
	args: Record<string, unknown>,
): Promise<Result> {
	const { ctx, client } = await kind.connect();
	const handlers = new Map<string, Handler>();
	const reg = (...a: unknown[]) => {
		handlers.set(a[0] as string, a[a.length - 1] as Handler);
		return {};
	};
	registerTools({ tool: reg, registerTool: reg } as never, client, ctx);
	const handler = handlers.get("update_task");
	if (!handler) throw new Error("update_task is not registered");
	return await handler({ ...kind.args, ...args });
}

async function seedTask(): Promise<string> {
	return await t.run(async (ctx) => {
		const now = Date.now();
		return (await insertTaskRow(ctx, {
			title: "to reassign",
			assignedTo: "mimir",
			createdBy: "mimir",
			priority: "low",
			status: "todo",
			orgId: ORG,
			clerkOrgId: ORG_ID,
			createdAt: now,
			updatedAt: now,
		})) as string;
	});
}

const readRow = (id: string) =>
	t.run(
		async (ctx) => (await ctx.db.get(id as never)) as { assignedTo: string },
	);

beforeEach(async () => {
	vi.useFakeTimers();
	t = convexTest(schema as never, modules as never) as unknown as T;
	asService = t.withIdentity({
		subject: "test-service-account-user-id",
	} as never) as unknown as T;
	await t.run(async (ctx) => {
		await ctx.db.insert("client_org_mapping", {
			clerkOrgSlug: ORG,
			clerkOrgId: ORG_ID,
			allowedOrchestrators: ["mimir", "ivo"],
			scopes: ["view-own-tasks"],
			displayName: ORG,
			isActive: true,
			createdAt: Date.now(),
		});
		await ctx.db.insert("memberWriterRoles", {
			roles: ["org:admin"],
			updatedAt: Date.now(),
		});
	});
	await seedRosterAgents(t as never);
	_setInternalClientForTest(bridge(asService) as never);
});

afterEach(async () => {
	_setInternalClientForTest(null);
	await t.finishAllScheduledFunctions(vi.runAllTimers);
	vi.useRealTimers();
});

describe.each(KINDS)("update_task reassignment — $name", (kind) => {
	it("served: a member of the organisation is assigned", async () => {
		const id = await seedTask();
		const res = await updateTask(kind, { taskId: id, assignedTo: "ivo" });
		expect(res.isError, res.content[0]?.text).not.toBe(true);
		expect((await readRow(id)).assignedTo).toBe("ivo");
	});

	it("refused: a name outside the roster, by the Convex door, row unchanged", async () => {
		const id = await seedTask();
		const before = JSON.stringify(await readRow(id));
		const res = await updateTask(kind, { taskId: id, assignedTo: "outsider" });
		expect(res.isError).toBe(true);
		expect(res.content[0]?.text).toContain("RBAC_DENIED");
		expect(res.content[0]?.text).toContain("assignee-not-on-roster");
		expect(res.content[0]?.text).toContain("tasks:update");
		expect(JSON.stringify(await readRow(id))).toBe(before);
	});
});

describe("update_task reassignment — a bearer with no organisation", () => {
	it("is refused before any door, row unchanged", async () => {
		const id = await seedTask();
		const before = JSON.stringify(await readRow(id));
		const res = await updateTask(
			{
				name: "legacy",
				args: { callerOrchestrator: "mimir" },
				connect: async () => {
					const {
						clerkOrgSlug: _slug,
						orgClerkId: _id,
						...ctx
					} = baseContext();
					return { ctx, client: bridge(asService) };
				},
			},
			{ taskId: id, assignedTo: "ivo" },
		);
		expect(res.isError).toBe(true);
		expect(res.content[0]?.text).toContain("AGENT_CREDENTIAL_REQUIRED");
		expect(JSON.stringify(await readRow(id))).toBe(before);
	});
});

// A Clerk session carries no agent: update_task's acting-name gate refuses it
// before the assignee is read, so no roster decision is reachable on this path.
describe("update_task reassignment — a Clerk session with no agent", () => {
	it.each([
		"ivo",
		"outsider",
	])("is refused before any door (assignedTo=%s), row unchanged", async (assignedTo) => {
		const id = await seedTask();
		const before = JSON.stringify(await readRow(id));
		const res = await updateTask(
			{
				name: "Clerk session",
				args: { callerOrchestrator: "mimir" },
				connect: async () => ({
					ctx: {
						...baseContext(),
						fromAllowList: ["mimir", "ivo"],
						scopeProfile: "team-member",
						clerkJwt: "session.jwt.value",
					},
					client: bridge(
						t.withIdentity({
							subject: "user-assign",
							org_id: ORG_ID,
							org_slug: ORG,
							org_role: "org:admin",
						} as never) as unknown as T,
					),
				}),
			},
			{ taskId: id, assignedTo },
		);
		expect(res.isError).toBe(true);
		expect(res.content[0]?.text).toContain("AGENT_CREDENTIAL_REQUIRED");
		expect(JSON.stringify(await readRow(id))).toBe(before);
	});
});
