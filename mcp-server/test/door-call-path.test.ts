/**
 * The ONE call path from a tool to a Convex door (src/doorCall.ts, S-28: every data
 * path forwards the caller's verified claim, and refuses when it has none).
 *
 * Four pins:
 *   1. The call itself refuses an argument object without its door's claim, or with
 *      the claim built for another door: nothing reaches the raw client.
 *   2. Caller classes, one door per DOOR_SCOPE family (and the actor doors): a member
 *      with a verified org carries it, a person acting as itself carries its proof, a
 *      seat carries its agent ID, the fleet master and a Clerk session are served
 *      claimless (Convex scopes them itself), a bearer that resolves no organisation is
 *      refused with the typed RBAC_DENIED and the raw client is never called.
 *   3. A door that takes no claim (noClaim) is served exactly as before, whoever calls
 *      it, and every door the source calls through noClaim declares no verified*
 *      argument in its own Convex validator.
 *   4. The raw client is not reachable outside the call path: no tool-layer file
 *      imports a raw-client producer, the raw parameter of registerTools is handed to
 *      createDoorClient and nothing else, and registerUiResources takes the call path
 *      the HTTP entry builds.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { OAuthContext } from "../src/auth.js";
import {
	type ClaimedArgs,
	claimFor,
	CLAIM_WITHHELD,
	claimOrDenial,
	claimWithheld,
	createDoorClient,
	DOOR_CLAIM,
	DoorCallError,
	DoorClaimRefusal,
	noClaim,
	takesClaim,
	verifiedCallerOf,
} from "../src/doorCall.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const MCP_ROOT = resolve(HERE, "..");
const REPO_ROOT = resolve(MCP_ROOT, "..");

const ORG = { orgSlug: "org-a", orgId: "org_AAAA" };

function ctx(over: Partial<OAuthContext> = {}): OAuthContext {
	return {
		clientId: "c1",
		userId: "user_1",
		scopes: ["vantage:read", "vantage:write"],
		scopeProfile: "team-member",
		fromAllowList: ["alice"],
		namespaceReadPrefixes: ["team/org-a"],
		namespaceWritePrefixes: ["team/org-a"],
		expiresAt: Date.now() + 3_600_000,
		isMaster: false,
		...over,
	};
}

/** A non-master bearer whose organisation resolved (an org-level token, no agent). */
const MEMBER = ctx({
	accessTokenHash: "a".repeat(64),
	clerkOrgSlug: ORG.orgSlug,
	orgClerkId: ORG.orgId,
});
/** A seat: an agent credential bound to the bearer's organisation. */
const SEAT = ctx({
	accessTokenHash: "b".repeat(64),
	clerkOrgSlug: ORG.orgSlug,
	orgClerkId: ORG.orgId,
	actor: { agentId: "agent_7", orgSlug: ORG.orgSlug, agentName: "alice" },
});
/** A person token acting in its own name. */
const PERSON = ctx({
	principal: "person",
	accessTokenHash: "c".repeat(64),
	clerkOrgSlug: ORG.orgSlug,
	orgClerkId: ORG.orgId,
});
/** The fleet master (the service account is its claim). */
const MASTER = ctx({
	isMaster: true,
	fromAllowList: ["*"],
	namespaceReadPrefixes: ["*"],
	namespaceWritePrefixes: ["*"],
});
/** A Clerk session: its own JWT reaches Convex. */
const CLERK = ctx({ clerkJwt: "jwt.a.b", clerkOrgSlug: ORG.orgSlug });
/** A non-master bearer that resolves no organisation. */
const NO_ORG = ctx({ accessTokenHash: "d".repeat(64) });

type Stub = {
	query: ReturnType<typeof vi.fn>;
	mutation: ReturnType<typeof vi.fn>;
	action: ReturnType<typeof vi.fn>;
};
function stub(): Stub {
	return {
		query: vi.fn(async () => "served"),
		mutation: vi.fn(async () => "served"),
		action: vi.fn(async () => "served"),
	};
}

/** The arguments the raw client receives for one call made through the call path. */
async function wireOf(
	caller: OAuthContext,
	door: string,
	args: Record<string, unknown>,
	actingName?: string,
): Promise<Record<string, unknown> | "refused"> {
	const raw = stub();
	const client = createDoorClient(raw as never, verifiedCallerOf(caller));
	try {
		await client.query(door, {
			...args,
			...claimFor(client.caller, door, actingName),
		});
	} catch (err) {
		if (err instanceof DoorClaimRefusal) {
			expect(raw.query).not.toHaveBeenCalled();
			expect(err.message).toMatch(/^RBAC_DENIED: .*verified-org-unresolved/);
			return "refused";
		}
		throw err;
	}
	expect(raw.query).toHaveBeenCalledTimes(1);
	const [name, sent] = raw.query.mock.calls[0] as [
		string,
		Record<string, unknown>,
	];
	expect(name).toBe(door);
	expect(Object.getOwnPropertySymbols(sent)).toEqual([]);
	return sent;
}

describe("pin 1 — the call refuses an argument object without its door's claim", () => {
	it("no claim at all: DoorCallError, the raw client is never called", async () => {
		const raw = stub();
		const client = createDoorClient(raw as never, verifiedCallerOf(MEMBER));
		await expect(
			client.query("tasks:list", { limit: 5 } as unknown as ClaimedArgs),
		).rejects.toBeInstanceOf(DoorCallError);
		expect(raw.query).not.toHaveBeenCalled();
	});
	it("the claim of another door: DoorCallError naming both doors", async () => {
		const raw = stub();
		const client = createDoorClient(raw as never, verifiedCallerOf(MEMBER));
		await expect(
			client.mutation("tasks:update", {
				taskId: "t1",
				...claimFor(client.caller, "tasks:list"),
			}),
		).rejects.toThrow(
			/"tasks:update" was called with the claim built for "tasks:list"/,
		);
		expect(raw.mutation).not.toHaveBeenCalled();
	});
	it("the tag never reaches the wire; the tool's arguments travel unchanged", async () => {
		const raw = stub();
		const client = createDoorClient(raw as never, verifiedCallerOf(MASTER));
		await client.action("issues:updateStatus", {
			repo: "o/r",
			issueNumber: 1,
			status: "open",
			...noClaim("issues:updateStatus"),
		});
		expect(raw.action).toHaveBeenCalledWith("issues:updateStatus", {
			repo: "o/r",
			issueNumber: 1,
			status: "open",
		});
	});
	it("claimFor and noClaim refuse the wrong door kind (programming errors)", () => {
		expect(() => noClaim("tasks:list")).toThrow(DoorCallError);
		expect(() =>
			claimFor(verifiedCallerOf(MASTER), "issues:updateStatus"),
		).toThrow(DoorCallError);
	});
});

describe("pin 2 — caller classes, one door per DOOR_SCOPE family", () => {
	it('verifiedOrg "always" (tasks:list)', async () => {
		expect(await wireOf(MEMBER, "tasks:list", { limit: 5 })).toEqual({
			limit: 5,
			verifiedOrg: ORG,
		});
		expect(await wireOf(MASTER, "tasks:list", { limit: 5 })).toEqual({
			limit: 5,
		});
		expect(await wireOf(CLERK, "tasks:list", { limit: 5 })).toEqual({
			limit: 5,
		});
		expect(await wireOf(NO_ORG, "tasks:list", { limit: 5 })).toBe("refused");
	});

	it('verifiedPerson + verifiedOrg "unless-person" (tasks:create, an actor door)', async () => {
		expect(await wireOf(MEMBER, "tasks:create", { title: "t" })).toEqual({
			title: "t",
			verifiedOrg: ORG,
		});
		expect(await wireOf(SEAT, "tasks:create", { title: "t" })).toEqual({
			title: "t",
			verifiedOrg: ORG,
			verifiedActor: { agentId: "agent_7", orgSlug: ORG.orgSlug },
		});
		// A person acting in its own name carries its proof and nothing beside it.
		expect(await wireOf(PERSON, "tasks:create", { title: "t" })).toEqual({
			title: "t",
			verifiedPerson: { accessTokenHash: "c".repeat(64) },
		});
		// Acting under a name, the same person carries its org instead.
		expect(
			await wireOf(PERSON, "tasks:create", { title: "t" }, "alice"),
		).toEqual({ title: "t", verifiedOrg: ORG });
		expect(await wireOf(MASTER, "tasks:create", { title: "t" })).toEqual({
			title: "t",
		});
		expect(await wireOf(CLERK, "tasks:create", { title: "t" })).toEqual({
			title: "t",
		});
		expect(await wireOf(NO_ORG, "tasks:create", { title: "t" })).toBe(
			"refused",
		);
	});

	it('verifiedOrg "unless-proof" (messages:checkNewMessagesEnvelope, an inbox door)', async () => {
		const door = "messages:checkNewMessagesEnvelope";
		expect(await wireOf(MEMBER, door, { recipient: "alice" })).toEqual({
			recipient: "alice",
			verifiedOrg: ORG,
		});
		// The reader is the verified agent ID: no organisation beside it.
		expect(await wireOf(SEAT, door, { recipient: "alice" })).toEqual({
			recipient: "alice",
			verifiedActor: { agentId: "agent_7", orgSlug: ORG.orgSlug },
		});
		expect(await wireOf(MASTER, door, { recipient: "alice" })).toEqual({
			recipient: "alice",
		});
		expect(await wireOf(CLERK, door, { recipient: "alice" })).toEqual({
			recipient: "alice",
		});
		expect(await wireOf(NO_ORG, door, { recipient: "alice" })).toBe("refused");
	});

	it("verifiedPerson only (memories:storeMemory)", async () => {
		const door = "memories:storeMemory";
		expect(await wireOf(PERSON, door, { content: "x" })).toEqual({
			content: "x",
			verifiedPerson: { accessTokenHash: "c".repeat(64) },
		});
		// A member with a verified org and no person proof carries none here: the
		// call acts for its organisation (__actingOrg), and it is not refused.
		expect(await wireOf(MEMBER, door, { content: "x" })).toEqual({
			content: "x",
		});
		expect(await wireOf(SEAT, door, { content: "x" })).toEqual({
			content: "x",
			verifiedActor: { agentId: "agent_7", orgSlug: ORG.orgSlug },
		});
		expect(await wireOf(MASTER, door, { content: "x" })).toEqual({
			content: "x",
		});
		expect(await wireOf(NO_ORG, door, { content: "x" })).toBe("refused");
	});

	it("seatOrgSlug (messages:sendMessage): the seat's org, or the refusal returned", () => {
		const member = claimOrDenial(
			verifiedCallerOf(MEMBER),
			"messages:sendMessage",
			"alice",
		);
		expect("claim" in member && member.claim.seatOrgSlug).toBe(ORG.orgSlug);
		const master = claimOrDenial(
			verifiedCallerOf(MASTER),
			"messages:sendMessage",
			"pi",
		);
		expect("claim" in master).toBe(true);
	});

	it("an actor door outside DOOR_SCOPE (search:recall)", async () => {
		expect(await wireOf(SEAT, "search:recall", { query: "q" })).toEqual({
			query: "q",
			verifiedActor: { agentId: "agent_7", orgSlug: ORG.orgSlug },
		});
		// An org-level token with no agent: no claim to carry, and not refused (its
		// organisation resolved; the door judges it).
		expect(await wireOf(MEMBER, "search:recall", { query: "q" })).toEqual({
			query: "q",
		});
		expect(await wireOf(MASTER, "search:recall", { query: "q" })).toEqual({
			query: "q",
		});
		expect(await wireOf(NO_ORG, "search:recall", { query: "q" })).toBe(
			"refused",
		);
	});

	it("the claim carries what the wrapped client would add, so the two never disagree", async () => {
		// A master with an agent ID on a MASTER_ACTOR_CLAIM_DOORS door: the actor is
		// left to the wrapped client, which sees the whole call.
		const masterAgent = ctx({
			...MASTER,
			actor: { agentId: "agent_pi", orgSlug: "elpi", agentName: "pi" },
		});
		expect(
			await wireOf(masterAgent, "tasks:nextForAssignee", { assignedTo: "x" }),
		).toEqual({
			assignedTo: "x",
			verifiedActor: { agentId: "agent_pi", orgSlug: "elpi" },
		});
	});
});

describe("pin 3 — a door that takes no claim is served as before", () => {
	it("a claimless service-account call (the master) is served unchanged", async () => {
		const raw = stub();
		const client = createDoorClient(raw as never, verifiedCallerOf(MASTER));
		await expect(
			client.mutation("issues:updateStatus", {
				repo: "o/r",
				issueNumber: 3,
				status: "closed",
				...noClaim("issues:updateStatus"),
			}),
		).resolves.toBe("served");
		expect(raw.mutation).toHaveBeenCalledWith("issues:updateStatus", {
			repo: "o/r",
			issueNumber: 3,
			status: "closed",
		});
	});
	it("no caller class is refused by the call path on such a door", async () => {
		for (const c of [MEMBER, SEAT, PERSON, MASTER, CLERK, NO_ORG]) {
			const raw = stub();
			const client = createDoorClient(raw as never, verifiedCallerOf(c));
			await expect(
				client.mutation("errorMonitor:removeDeployment", {
					name: "d1",
					...noClaim("errorMonitor:removeDeployment"),
				}),
			).resolves.toBe("served");
		}
	});

	// Every noClaim("<module>:<fn>") / claimWithheld("<module>:<fn>") in the server
	// source, read from the tree.
	const SRC_FILES = walk(join(MCP_ROOT, "src"));
	const callsOf = (fn: string): Set<string> => {
		const doors = new Set<string>();
		for (const f of SRC_FILES) {
			for (const m of readFileSync(f, "utf8").matchAll(
				new RegExp(
					`\\b${fn}\\(\\s*(?:[A-Za-z_.]+,\\s*)?"([A-Za-z0-9_]+):([A-Za-z0-9_]+)"\\s*\\)`,
					"g",
				),
			))
				doors.add(`${m[1]}:${m[2]}`);
		}
		return doors;
	};
	const noClaimDoors = callsOf("noClaim");
	const withheldDoors = callsOf("claimWithheld");
	it("the census finds the noClaim calls (positive control)", () => {
		expect(noClaimDoors.has("issues:updateStatus")).toBe(true);
		expect(noClaimDoors.size).toBeGreaterThan(5);
	});
	it("every declared withheld claim is called, and only those", () => {
		expect([...withheldDoors].sort()).toEqual(
			Object.keys(CLAIM_WITHHELD).sort(),
		);
		expect(() => claimWithheld(verifiedCallerOf(MASTER), "tasks:list")).toThrow(
			DoorCallError,
		);
		// profiles:listProfiles left the table (agent-visibility ruling): withholding
		// its claim is now a programming error, and the claim is built by claimFor,
		// which still refuses a caller with no organisation, as claimWithheld did.
		expect(() =>
			claimWithheld(verifiedCallerOf(MASTER), "profiles:listProfiles"),
		).toThrow(DoorCallError);
		expect(() =>
			claimFor(verifiedCallerOf(NO_ORG), "profiles:listProfiles"),
		).toThrow(DoorClaimRefusal);
		expect(
			claimFor(verifiedCallerOf(MASTER), "profiles:listProfiles")[DOOR_CLAIM],
		).toBe("profiles:listProfiles");
	});
	for (const door of [...noClaimDoors].sort()) {
		it(`${door} declares no claim argument and is in no claim table`, async () => {
			expect(takesClaim(door)).toBe(false);
			expect(await claimArgsOf(door)).toEqual([]);
		});
	}
	for (const door of [...withheldDoors].sort()) {
		it(`${door} (withheld on purpose) does declare a claim argument`, async () => {
			expect(CLAIM_WITHHELD[door]?.length ?? 0).toBeGreaterThan(20);
			expect((await claimArgsOf(door)).length).toBeGreaterThan(0);
		});
	}
});

/**
 * The claim arguments a door's own validator declares (read from the registered Convex
 * function, spreads resolved): a `verified<Name>` argument whose validator is an object
 * (verifiedOrg, verifiedPerson, verifiedActor), and the seat-org arguments. A plain
 * `verified<Name>` string (issues:verify `verifiedBy`, a name) is not a claim.
 */
async function claimArgsOf(door: string): Promise<string[]> {
	const [mod, fn] = door.split(":");
	const module = (await import(`${REPO_ROOT}/convex/${mod}.ts`)) as Record<
		string,
		{ exportArgs?: () => string }
	>;
	const reg = module[fn];
	if (typeof reg?.exportArgs !== "function")
		throw new Error(`${door} is not a registered door`);
	const args = JSON.parse(reg.exportArgs()) as {
		value: Record<string, { fieldType?: { type?: string; value?: unknown } }>;
	};
	const isObject = (
		t: { type?: string; value?: unknown } | undefined,
	): boolean =>
		t?.type === "object" ||
		(t?.type === "union" &&
			Array.isArray(t.value) &&
			(t.value as { type?: string }[]).some((m) => m.type === "object"));
	return Object.entries(args.value)
		.filter(
			([k, v]) =>
				(/^verified[A-Z]/.test(k) && isObject(v.fieldType)) ||
				k === "seatOrgSlug" ||
				k === "seatOrgClerkId",
		)
		.map(([k]) => k);
}

/** `text` with block and line comments blanked (line count kept); strings are kept. */
function withoutComments(text: string): string {
	return text
		.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, " "))
		.replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
}

function walk(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === "__tests__") continue;
		const p = join(dir, name);
		if (statSync(p).isDirectory()) walk(p, out);
		else if (
			name.endsWith(".ts") &&
			!name.endsWith(".test.ts") &&
			!name.endsWith(".d.ts")
		)
			out.push(p);
	}
	return out;
}

describe("pin 4 — the raw client is not reachable outside the call path", () => {
	// The forms a raw (claimless) Convex client is obtained in this tree: the SDK
	// itself, the per-request client factories, the internal (pre-authentication)
	// client, and the wrappers that sit under the call path. Enumerated by grep over
	// mcp-server/src, server.ts and server-http.ts.
	const RAW_CLIENT =
		/from\s+["']convex\/browser["']|\binternalClient\b|\bcreateServiceAccountConvexClient\b|\bselectConvexClientForRequest\b|\bwithVerifiedActor\b|\bwithActingOrg\b|\bwithQueryRetry\b/;
	// The files below the call path, each with the reason it may hold a raw client.
	// Every other file of mcp-server/src is the tool layer, DERIVED by the walk.
	const BELOW_THE_CALL_PATH: Readonly<Record<string, string>> = {
		"src/doorCall.ts": "the call path itself: wraps the raw client once",
		"src/verifiedActor.ts":
			"the actor rule the call path applies (withVerifiedActor)",
		"src/authenticatedConvexClient.ts":
			"builds the per-request raw clients the call path wraps",
		"src/auth.ts":
			"the identity layer: defines internalClient, which resolves the verified caller before one exists",
		"src/authorize.ts":
			"the OAuth authorization flow (internalClient), before any tool caller exists",
		"src/actorFromAgentId.ts":
			"the bearer boundary: resolves an acting name to an agent ID (internalClient) before the handler",
		"src/registerTool.ts":
			"the pre-handler writer-role gate: sends the person's verified token proof (verifiedPerson) on internalClient",
	};
	const LAYER_FILES = walk(join(MCP_ROOT, "src")).map((f) =>
		relative(MCP_ROOT, f),
	);

	it("every allowed file exists (no stale entry)", () => {
		for (const f of Object.keys(BELOW_THE_CALL_PATH))
			expect(LAYER_FILES, f).toContain(f);
	});

	it("positive control: the pattern matches the call path module itself", () => {
		const text = readFileSync(join(MCP_ROOT, "src/doorCall.ts"), "utf8");
		expect(RAW_CLIENT.test(text)).toBe(true);
	});

	it("no tool-layer file imports or names a raw-client producer", () => {
		const offenders: string[] = [];
		for (const f of LAYER_FILES) {
			if (BELOW_THE_CALL_PATH[f] !== undefined) continue;
			const lines = withoutComments(
				readFileSync(join(MCP_ROOT, f), "utf8"),
			).split("\n");
			lines.forEach((line, i) => {
				if (RAW_CLIENT.test(line))
					offenders.push(`${f}:${i + 1}: ${line.trim()}`);
			});
		}
		expect(offenders).toEqual([]);
	});

	it("the raw parameter of registerTools goes to createDoorClient and nowhere else", () => {
		const text = readFileSync(join(MCP_ROOT, "src/tools.ts"), "utf8");
		const uses = [...text.matchAll(/\brawConvex\b/g)].length;
		expect(uses, "src/tools.ts: rawConvex occurrences").toBe(2);
		expect(text).toMatch(/createDoorClient\(\s*rawConvex\b/);
	});

	it("registerUiResources takes the door call path, never a raw client", () => {
		const text = readFileSync(
			join(MCP_ROOT, "src/ui-resources/register.ts"),
			"utf8",
		);
		expect(text).toMatch(/\tconvex: Pick<DoorClient, "query" \| "caller">,/);
	});

	it("createDoorClient is called by registerTools in the tool layer, and by the HTTP entry for ui://", () => {
		const callers = LAYER_FILES.filter((f) =>
			/\bcreateDoorClient\(/.test(
				readFileSync(join(MCP_ROOT, f), "utf8").replace(
					/export function createDoorClient\(/,
					"",
				),
			),
		).sort();
		expect(callers).toEqual(["src/tools.ts"]);
		const entry = readFileSync(join(MCP_ROOT, "server-http.ts"), "utf8");
		expect(entry).toMatch(
			/registerUiResources\(\s*server,\s*createDoorClient\(convex, verifiedCallerOf\(oauthCtx\)\),/,
		);
	});
});

describe("the tag is a symbol: spreads carry it, JSON never sees it", () => {
	it("survives a spread and is dropped by JSON", () => {
		const claim = claimFor(verifiedCallerOf(MEMBER), "tasks:list");
		const spread = { a: 1, ...claim };
		expect(spread[DOOR_CLAIM]).toBe("tasks:list");
		expect(JSON.parse(JSON.stringify(spread))).toEqual({
			a: 1,
			verifiedOrg: ORG,
		});
	});
});
