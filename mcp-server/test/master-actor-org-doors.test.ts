/**
 * A master bearer carrying a VERIFIED actor is handed its actor's organisation as
 * `verifiedOrg` at the doors that refuse a claimless master, and nowhere else
 * (VantagePeers Cloud; coordinator ruling, option a). src/doorCall.ts
 * MASTER_ACTOR_ORG_DOORS.
 *
 * Two parts:
 *   1. The door set is DERIVED from convex/ by the TypeScript AST and must equal
 *      MASTER_ACTOR_ORG_DOORS. The domain of the derivation is enumerated and every
 *      member is either attributed or refused loudly, naming the site:
 *        - emitters of the rule: every string literal "verified-org-required" in
 *          convex/ must sit inside requireVerifiedOrgFromServiceAccount
 *          (convex/lib/verifiedOrg.ts); any other emitter fails the derivation;
 *        - uses of the helper: every identifier `requireVerifiedOrgFromServiceAccount`
 *          is its declaration, an un-aliased import specifier, or the callee of a
 *          call; anything else (an alias, a re-export, the helper passed as a value)
 *          fails the derivation;
 *        - call sites: every call is attributed to the exported Convex registration
 *          that encloses it (`export const X = query|mutation|action(...)`), as
 *          `<module>:<X>`; a call outside one (a wrapping helper) fails the
 *          derivation, and an internal registration is reported separately (the MCP
 *          cannot reach it).
 *   2. Behaviour, under bearer contexts shaped as auth.ts builds them (never the
 *      stdio trust context): master WITH actor at getRoute -> the actor's org;
 *      master WITHOUT actor -> no claim, the door's refusal relayed; master WITH
 *      actor at an "always" door outside the set (tasks:list) -> no claim.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	_setInternalClientForTest,
	bearerAuthMiddleware,
	type OAuthContext,
} from "../src/auth.js";
import {
	claimFor,
	claimOrDenial,
	createDoorClient,
	MASTER_ACTOR_ORG_DOORS,
	MASTER_ACTOR_ORG_EXCLUDED,
	verifiedCallerOf,
} from "../src/doorCall.js";
import { DOOR_SCOPE } from "../src/doorScope.js";
import { registerTools } from "../src/tools.js";
import { registerKbIngestTools } from "../src/tools/kbIngest.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONVEX = resolve(HERE, "../../convex");
const HELPER = "requireVerifiedOrgFromServiceAccount";
const RULE = "verified-org-required";
const HELPER_FILE = "lib/verifiedOrg.ts";
const PUBLIC_KINDS = new Set(["query", "mutation", "action"]);
const INTERNAL_KINDS = new Set([
	"internalQuery",
	"internalMutation",
	"internalAction",
]);

function convexSources(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		if (name === "_generated" || name === "node_modules") continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) out.push(...convexSources(path));
		else if (/\.tsx?$/.test(name) && !/\.d\.ts$/.test(name)) out.push(path);
	}
	return out;
}

type Derivation = {
	readonly doors: string[];
	readonly internal: string[];
	readonly unreadable: string[];
	readonly emitters: number;
	readonly calls: number;
};

function where(sf: ts.SourceFile, node: ts.Node): string {
	const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
	return `convex/${relative(CONVEX, sf.fileName)}:${line + 1}`;
}

function enclosingFunctionName(node: ts.Node): string | undefined {
	for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
		if (ts.isFunctionDeclaration(n)) return n.name?.text;
	}
	return undefined;
}

/** The exported registration `export const X = <kind>({...})` enclosing `node`. */
function enclosingRegistration(
	node: ts.Node,
): { name: string; kind: string } | undefined {
	for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
		if (
			ts.isVariableDeclaration(n) &&
			ts.isIdentifier(n.name) &&
			n.initializer !== undefined &&
			ts.isCallExpression(n.initializer) &&
			ts.isIdentifier(n.initializer.expression)
		) {
			const stmt = n.parent?.parent;
			const exported =
				stmt !== undefined &&
				ts.isVariableStatement(stmt) &&
				(stmt.modifiers ?? []).some(
					(m) => m.kind === ts.SyntaxKind.ExportKeyword,
				);
			if (!exported) return undefined;
			return { name: n.name.text, kind: n.initializer.expression.text };
		}
	}
	return undefined;
}

function deriveRefusingDoors(): Derivation {
	const doors: string[] = [];
	const internal: string[] = [];
	const unreadable: string[] = [];
	let emitters = 0;
	let calls = 0;
	for (const file of convexSources(CONVEX)) {
		const text = readFileSync(file, "utf8");
		if (!text.includes(HELPER) && !text.includes(RULE)) continue;
		const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
		const rel = relative(CONVEX, file);
		const module = rel.replace(/\.tsx?$/, "");
		const visit = (node: ts.Node): void => {
			if (
				(ts.isStringLiteral(node) ||
					ts.isNoSubstitutionTemplateLiteral(node)) &&
				node.text.includes(RULE)
			) {
				emitters += 1;
				if (rel !== HELPER_FILE || enclosingFunctionName(node) !== HELPER) {
					unreadable.push(
						`${where(sf, node)}: an emitter of "${RULE}" outside ${HELPER} — follow it to its doors`,
					);
				}
			}
			if (ts.isIdentifier(node) && node.text === HELPER) {
				const parent = node.parent;
				if (ts.isFunctionDeclaration(parent) && parent.name === node) {
					if (rel !== HELPER_FILE)
						unreadable.push(`${where(sf, node)}: a second ${HELPER}`);
				} else if (ts.isImportSpecifier(parent)) {
					if (parent.propertyName !== undefined)
						unreadable.push(
							`${where(sf, node)}: ${HELPER} imported under an alias`,
						);
				} else if (ts.isCallExpression(parent) && parent.expression === node) {
					calls += 1;
					const reg = enclosingRegistration(parent);
					if (reg === undefined) {
						unreadable.push(
							`${where(sf, node)}: a call of ${HELPER} outside an exported registration — follow the wrapper to its doors`,
						);
					} else if (PUBLIC_KINDS.has(reg.kind)) {
						doors.push(`${module}:${reg.name}`);
					} else if (INTERNAL_KINDS.has(reg.kind)) {
						internal.push(`${module}:${reg.name}`);
					} else {
						unreadable.push(
							`${where(sf, node)}: a call of ${HELPER} inside "${reg.kind}(...)", a registration kind this derivation does not know`,
						);
					}
				} else {
					unreadable.push(
						`${where(sf, node)}: ${HELPER} used as a value (${ts.SyntaxKind[parent.kind]}) — not a form this derivation can attribute`,
					);
				}
			}
			ts.forEachChild(node, visit);
		};
		visit(sf);
	}
	return {
		doors: [...new Set(doors)].sort(),
		internal: [...new Set(internal)].sort(),
		unreadable,
		emitters,
		calls,
	};
}

describe("MASTER_ACTOR_ORG_DOORS is derived from convex/", () => {
	const derived = deriveRefusingDoors();

	it("every member of the domain is attributed (no emitter, use or call site it cannot read)", () => {
		expect(derived.unreadable).toEqual([]);
	});

	it("positive control: the derivation sees the one emitter and at least one call", () => {
		expect(derived.emitters).toBe(1);
		expect(derived.calls).toBeGreaterThan(0);
		expect(derived.doors.length).toBeGreaterThan(0);
	});

	it("no internal registration refuses this way (the MCP could not reach it)", () => {
		expect(derived.internal).toEqual([]);
	});

	it("every refusing door of the backend is either forwarded or a ruled exclusion, never neither", () => {
		const ruled = [
			...MASTER_ACTOR_ORG_DOORS,
			...Object.keys(MASTER_ACTOR_ORG_EXCLUDED),
		].sort();
		expect(ruled).toEqual(derived.doors);
	});

	it("no door is both forwarded and excluded", () => {
		for (const door of Object.keys(MASTER_ACTOR_ORG_EXCLUDED)) {
			expect(MASTER_ACTOR_ORG_DOORS.has(door), door).toBe(false);
		}
	});

	it("each ruled exclusion is a refusing door of the backend and carries its written reason", () => {
		for (const [door, reason] of Object.entries(MASTER_ACTOR_ORG_EXCLUDED)) {
			expect(derived.doors, door).toContain(door);
			expect(reason.length, door).toBeGreaterThan(20);
		}
	});

	it("kbMutations:claimUpload is the ruled exclusion (Pi ruling: a fleet master never authors a client's upload)", () => {
		expect(derived.doors).toContain("kbMutations:claimUpload");
		expect(MASTER_ACTOR_ORG_EXCLUDED["kbMutations:claimUpload"]).toContain(
			"never the author of a client's upload",
		);
		expect(MASTER_ACTOR_ORG_DOORS.has("kbMutations:claimUpload")).toBe(false);
	});

	it("each door of the set accepts verifiedOrg through DOOR_SCOPE", () => {
		for (const door of MASTER_ACTOR_ORG_DOORS) {
			expect(DOOR_SCOPE[door]?.verifiedOrg, door).toBe("always");
		}
	});
});

// ── behaviour ────────────────────────────────────────────────────────────────

const ACTOR_ORG = "northwind-hr";
const OTHER_ACTOR_ORG = "contoso-labs";

const MASTER: OAuthContext = {
	clientId: "master",
	userId: "master",
	scopes: ["vantage:read", "vantage:write"],
	scopeProfile: "master",
	fromAllowList: ["*"],
	namespaceReadPrefixes: ["*"],
	namespaceWritePrefixes: ["*"],
	expiresAt: Date.now() + 3_600_000,
	isMaster: true,
	viaMasterBearer: true,
};
const masterWithActor = (orgSlug: string, orgId?: string): OAuthContext => ({
	...MASTER,
	actor: {
		orgSlug,
		agentName: "dedale",
		agentId: "agent_dedale",
		...(orgId !== undefined ? { orgId } : {}),
	},
});

type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>;
type ToolResult = {
	content: Array<{ text: string }>;
	isError?: boolean;
	structuredContent?: Record<string, unknown>;
};

const REFUSAL = `RBAC_DENIED: the service account must carry a verified organisation claim — ${JSON.stringify({ reason: RULE, door: "githubRepoMapping:getRoute" })}`;

/** A fake getRoute that refuses a claimless master the way the door does. */
function fakeDoor(name: string, args: Record<string, unknown>): unknown {
	if (name === "githubRepoMapping:getRoute") {
		if (args.verifiedOrg === undefined) throw new Error(REFUSAL);
		return { state: "routed", owner: "dedale", reviewer: "minos" };
	}
	if (name === "tasks:list") return [];
	return null;
}

async function callTool(
	ctx: OAuthContext,
	tool: string,
	args: Record<string, unknown>,
) {
	const handlers = new Map<string, ToolHandler>();
	const reg = (...a: unknown[]) => {
		handlers.set(a[0] as string, a[a.length - 1] as ToolHandler);
		return {};
	};
	const query = vi.fn(async (name: string, a: Record<string, unknown>) =>
		fakeDoor(name, a),
	);
	registerTools(
		{ tool: reg, registerTool: reg } as unknown as McpServer,
		{ query, mutation: vi.fn(), action: vi.fn() } as never,
		ctx,
	);
	const raw = (await handlers.get(tool)?.(args)) as ToolResult;
	return {
		raw,
		text: raw.content[0]?.text ?? "",
		calls: query.mock.calls as [string, Record<string, unknown>][],
	};
}

const doorArgs = (
	calls: [string, Record<string, unknown>][],
	door: string,
): Record<string, unknown>[] =>
	calls.filter(([d]) => d === door).map(([, a]) => a);

describe("get_repo_route under a master bearer", () => {
	it("WITH a verified actor: getRoute receives the actor's organisation and the routed answer is served", async () => {
		const { raw, calls } = await callTool(
			masterWithActor(ACTOR_ORG),
			"get_repo_route",
			{
				repo: "acme-corp/widgets",
			},
		);
		expect(raw.isError).not.toBe(true);
		expect(doorArgs(calls, "githubRepoMapping:getRoute")).toEqual([
			{ repo: "acme-corp/widgets", verifiedOrg: { orgSlug: ACTOR_ORG } },
		]);
		expect(raw.structuredContent).toEqual({
			state: "routed",
			owner: "dedale",
			reviewer: "minos",
			repo: "acme-corp/widgets",
		});
	});

	it("the organisation follows the actor (a second actor org yields a second claim)", async () => {
		const { calls } = await callTool(
			masterWithActor(OTHER_ACTOR_ORG),
			"get_repo_route",
			{
				repo: "acme-corp/widgets",
			},
		);
		expect(doorArgs(calls, "githubRepoMapping:getRoute")).toEqual([
			{ repo: "acme-corp/widgets", verifiedOrg: { orgSlug: OTHER_ACTOR_ORG } },
		]);
	});

	it("WITHOUT an actor: no claim is sent and the door's verified-org-required refusal is relayed, unchanged", async () => {
		const { raw, text, calls } = await callTool(MASTER, "get_repo_route", {
			repo: "acme-corp/widgets",
		});
		expect(doorArgs(calls, "githubRepoMapping:getRoute")).toEqual([
			{ repo: "acme-corp/widgets" },
		]);
		expect(raw.isError).toBe(true);
		expect(text).toContain("RBAC_DENIED");
		expect(text).toContain(RULE);
	});
});

describe("outside the set, a master with a verified actor stays fleet-wide", () => {
	it('tasks:list (an "always" door) receives no verifiedOrg', async () => {
		const { raw, calls } = await callTool(
			masterWithActor(ACTOR_ORG),
			"list_tasks",
			{},
		);
		expect(raw.isError).not.toBe(true);
		const sent = doorArgs(calls, "tasks:list");
		expect(sent).toHaveLength(1);
		expect(sent[0]).not.toHaveProperty("verifiedOrg");
	});

	it("every DOOR_SCOPE door outside the set gets no verifiedOrg from a master with an actor", () => {
		const caller = verifiedCallerOf(masterWithActor(ACTOR_ORG));
		for (const door of Object.keys(DOOR_SCOPE)) {
			if (MASTER_ACTOR_ORG_DOORS.has(door)) continue;
			const resolved = claimOrDenial(caller, door);
			if ("denied" in resolved) continue;
			expect(resolved.claim, door).not.toHaveProperty("verifiedOrg");
		}
	});
});

describe("the claim at each door of the set", () => {
	it("master with an actor: the actor's org, slug only, at every door of the set", () => {
		const caller = verifiedCallerOf(masterWithActor(ACTOR_ORG));
		for (const door of MASTER_ACTOR_ORG_DOORS) {
			expect(claimFor(caller, door).verifiedOrg, door).toEqual({
				orgSlug: ACTOR_ORG,
			});
		}
	});

	it("an org ID on the master context is never paired with the actor's slug", () => {
		const caller = verifiedCallerOf({
			...masterWithActor(ACTOR_ORG),
			orgClerkId: "org_SOMEONE_ELSE",
		});
		expect(claimFor(caller, "githubRepoMapping:getRoute").verifiedOrg).toEqual({
			orgSlug: ACTOR_ORG,
		});
	});

	it("master without an actor, or an actor with no agent ID: no claim at the set", () => {
		for (const ctx of [
			MASTER,
			{ ...MASTER, actor: { orgSlug: ACTOR_ORG, agentName: "dedale" } },
		]) {
			const caller = verifiedCallerOf(ctx);
			for (const door of MASTER_ACTOR_ORG_DOORS) {
				expect(claimFor(caller, door), door).not.toHaveProperty("verifiedOrg");
			}
		}
	});

	it("a non-master seat keeps its own verified org and ID (unchanged)", () => {
		const caller = verifiedCallerOf({
			clientId: "c",
			userId: "u",
			scopes: ["mcp:full"],
			expiresAt: Date.now() + 3_600_000,
			scopeProfile: "tenant",
			fromAllowList: ["clio"],
			namespaceReadPrefixes: [`team/${ACTOR_ORG}`],
			namespaceWritePrefixes: [`team/${ACTOR_ORG}`],
			isMaster: false,
			accessTokenHash: "hash-seat",
			clerkOrgSlug: ACTOR_ORG,
			orgClerkId: "org_NORTHWIND",
			actor: { orgSlug: ACTOR_ORG, agentName: "clio", agentId: "agent_clio" },
		});
		expect(claimFor(caller, "githubRepoMapping:getRoute").verifiedOrg).toEqual({
			orgSlug: ACTOR_ORG,
			orgId: "org_NORTHWIND",
		});
	});
});

describe("claim_upload stays refused to a master with a verified actor (ruled exclusion)", () => {
	it("AUTH_NO_ORG_ID before the door, and the door is never called", async () => {
		const handlers = new Map<string, ToolHandler>();
		const server = {
			tool: (n: string, ...rest: unknown[]) =>
				handlers.set(n, rest[rest.length - 1] as ToolHandler),
			registerTool: (n: string, _c: unknown, h: ToolHandler) =>
				handlers.set(n, h),
		};
		const ctx = masterWithActor(ACTOR_ORG);
		const mutation = vi.fn(async () => ({ storageId: "sid", orgId: "org" }));
		registerKbIngestTools(
			server as never,
			createDoorClient(
				{ query: vi.fn(), mutation, action: vi.fn() } as never,
				verifiedCallerOf(ctx),
			),
			ctx,
		);
		const handler = handlers.get("claim_upload");
		expect(handler).toBeDefined();
		await expect(handler?.({ storageId: "sid", ticket: "t" })).rejects.toThrow(
			/AUTH_NO_ORG_ID/,
		);
		expect(mutation).not.toHaveBeenCalled();
	});

	it("no verifiedOrg is built for kbMutations:claimUpload from a master's actor", () => {
		const caller = verifiedCallerOf(masterWithActor(ACTOR_ORG));
		expect(claimFor(caller, "kbMutations:claimUpload")).not.toHaveProperty(
			"verifiedOrg",
		);
	});
});

describe("the actor's org ID: authoritative when the credential resolution carries it, never from elsewhere", () => {
	it("an actor WITH an org ID: the claim carries {orgSlug, orgId}, the ID being the actor's", () => {
		const caller = verifiedCallerOf(masterWithActor(ACTOR_ORG, "org_ACTOR"));
		for (const door of MASTER_ACTOR_ORG_DOORS) {
			expect(claimFor(caller, door).verifiedOrg, door).toEqual({
				orgSlug: ACTOR_ORG,
				orgId: "org_ACTOR",
			});
		}
	});

	it("an actor WITHOUT an org ID: slug only", () => {
		const caller = verifiedCallerOf(masterWithActor(ACTOR_ORG));
		for (const door of MASTER_ACTOR_ORG_DOORS) {
			expect(claimFor(caller, door).verifiedOrg, door).toEqual({
				orgSlug: ACTOR_ORG,
			});
		}
	});

	it("the master context's orgClerkId is never used: neither beside the actor's ID nor in its place", () => {
		const withId = verifiedCallerOf({
			...masterWithActor(ACTOR_ORG, "org_ACTOR"),
			orgClerkId: "org_CONTEXT",
		});
		const withoutId = verifiedCallerOf({
			...masterWithActor(ACTOR_ORG),
			orgClerkId: "org_CONTEXT",
		});
		expect(claimFor(withId, "githubRepoMapping:getRoute").verifiedOrg).toEqual({
			orgSlug: ACTOR_ORG,
			orgId: "org_ACTOR",
		});
		expect(
			claimFor(withoutId, "githubRepoMapping:getRoute").verifiedOrg,
		).toEqual({
			orgSlug: ACTOR_ORG,
		});
	});

	it("outside the set, an actor's org ID forwards nothing", () => {
		const caller = verifiedCallerOf(masterWithActor(ACTOR_ORG, "org_ACTOR"));
		expect(claimFor(caller, "tasks:list")).not.toHaveProperty("verifiedOrg");
	});
});

describe("end to end through the bearer boundary (master bearer + agent credential header)", () => {
	const MASTER_BEARER = "test-master-token"; // vitest.config.ts BEARER_SECRET_MASTER
	const HEADER = "x-vantage-agent-credential";
	const RESOLUTIONS: Record<string, Record<string, string>> = {
		"secret-with-org-id": {
			orgSlug: ACTOR_ORG,
			agentName: "dedale",
			agentId: "agent_dedale",
			orgId: "org_ACTOR",
		},
		"secret-without-org-id": {
			orgSlug: ACTOR_ORG,
			agentName: "dedale",
			agentId: "agent_dedale",
		},
	};

	afterEach(() => {
		_setInternalClientForTest(null);
	});

	async function routeThroughBoundary(secret: string) {
		process.env.CONVEX_URL_INTERNAL = "https://internal.example.convex.cloud";
		_setInternalClientForTest({
			query: async (name: string, args: { presentedSecret?: string }) => {
				if (name === "agentCredentials:resolveAgentCredential")
					return RESOLUTIONS[args.presentedSecret ?? ""] ?? null;
				throw new Error(`unmocked query: ${name}`);
			},
			mutation: async (name: string) => {
				throw new Error(`unmocked mutation: ${name}`);
			},
		} as never);
		const query = vi.fn(async (name: string, a: Record<string, unknown>) =>
			fakeDoor(name, a),
		);
		const app = new Hono();
		app.use("*", bearerAuthMiddleware());
		app.post("/route", async (c) => {
			const ctx = c.get("oauthContext") as OAuthContext;
			const handlers = new Map<string, ToolHandler>();
			const reg = (...a: unknown[]) => {
				handlers.set(a[0] as string, a[a.length - 1] as ToolHandler);
				return {};
			};
			registerTools(
				{ tool: reg, registerTool: reg } as unknown as McpServer,
				{ query, mutation: vi.fn(), action: vi.fn() } as never,
				ctx,
			);
			return c.json(
				(await handlers.get("get_repo_route")?.({
					repo: "acme-corp/widgets",
				})) as never,
			);
		});
		const res = await app.request("http://localhost/route", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${MASTER_BEARER}`,
				"Content-Type": "application/json",
				[HEADER]: secret,
			},
			body: "{}",
		});
		return {
			status: res.status,
			sent: doorArgs(
				query.mock.calls as [string, Record<string, unknown>][],
				"githubRepoMapping:getRoute",
			),
		};
	}

	it("a credential resolving WITH an org ID: getRoute receives {orgSlug, orgId}", async () => {
		const { status, sent } = await routeThroughBoundary("secret-with-org-id");
		expect(status).toBe(200);
		expect(sent).toEqual([
			{
				repo: "acme-corp/widgets",
				verifiedOrg: { orgSlug: ACTOR_ORG, orgId: "org_ACTOR" },
			},
		]);
	});

	it("a credential resolving WITHOUT an org ID (today's Convex): getRoute receives the slug only", async () => {
		const { status, sent } = await routeThroughBoundary(
			"secret-without-org-id",
		);
		expect(status).toBe(200);
		expect(sent).toEqual([
			{ repo: "acme-corp/widgets", verifiedOrg: { orgSlug: ACTOR_ORG } },
		]);
	});
});
