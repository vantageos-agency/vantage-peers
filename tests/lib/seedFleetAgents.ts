import { type GenericMutationCtx, getFunctionName } from "convex/server";
import type { DataModel, Id } from "../../convex/_generated/dataModel";
import { normalizeOrchestratorId } from "../../convex/_helpers/normalizeOrchestratorId";
import { seedServiceAccount } from "../fixtures/seedServiceAccount";
import { testClerkOrgId } from "../fixtures/testClerkOrgId";
import { findAgentId } from "./agentIdOf";
import { ownAgent } from "./ownAgent";

type Runner = {
	run: <Output>(
		func: (ctx: GenericMutationCtx<DataModel>) => Promise<Output>,
	) => Promise<Output>;
};

/** The orchestrator labels the task suites act as and assign to. */
export const FLEET_LABELS = [
	"sigma",
	"eta",
	"pi",
	"beta",
	"alpha",
	"gamma",
	"zeta",
	"theta",
	"agent-a",
	"agent-b",
	"orchestrator-a",
	"orchestrator-b",
	"worker",
	"reviewer",
] as const;

/**
 * TEST FIXTURE ONLY. Seeds the fleet the task doors resolve actors in (M7: a
 * door decides on agents-row IDs): ONE active operator organisation and one
 * ACTIVE agents row per label in it. Idempotent: an operator org / agent that
 * already exists is reused. Returns label -> agent ID.
 */
export async function seedFleetAgents(
	t: Runner,
	labels: readonly string[] = FLEET_LABELS,
): Promise<Record<string, Id<"agents">>> {
	return await t.run(async (ctx) => {
		const mappings = await ctx.db.query("client_org_mapping").collect();
		const operator = mappings.find((m) => m.isActive && m.orgKind === "operator");
		let slug = operator?.clerkOrgSlug;
		// An agent is found by its organisation's permanent ID, so a seeded row carries it.
		let orgId = operator?.clerkOrgId;
		if (slug === undefined) {
			slug = "fleet-operator";
			orgId = testClerkOrgId(slug);
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: slug,
				clerkOrgId: orgId,
				allowedOrchestrators: [],
				scopes: [],
				displayName: slug,
				isActive: true,
				createdAt: 1,
				orgKind: "operator",
			});
		}
		const ids: Record<string, Id<"agents">> = {};
		for (const name of labels) {
			const key = normalizeOrchestratorId(name);
			const existing = await ctx.db
				.query("agents")
				.withIndex("by_org_normalized_name", (q) =>
					q.eq("orgSlug", slug as string).eq("normalizedName", key),
				)
				.first();
			ids[name] =
				existing?._id ??
				(await ctx.db.insert("agents", {
					orgSlug: slug as string,
					...(orgId !== undefined ? { clerkOrgId: orgId } : {}),
					name,
					normalizedName: key,
					isActive: true,
					createdAt: 1,
				}));
		}
		return ids;
	});
}

type TaskInsertCtx = GenericMutationCtx<DataModel>;

/**
 * TEST FIXTURE ONLY. Inserts a task row the way the creating door would have
 * stamped it (M7): `createdById` / `assignedToId` / `lastAssignedToId` are the
 * agents-row IDs of the labels, looked up in the row's OWN org (the operator org
 * when the row is unstamped). An ID the test names explicitly is kept; a label
 * that names no agent there leaves the column unset (the legacy row shape).
 */
// One lookup per (org, label) per transaction: suites insert thousands of rows.
const lookupCache = new WeakMap<object, Map<string, string | undefined>>();

export async function insertTaskRow(
	ctx: TaskInsertCtx,
	doc: Record<string, unknown>,
): Promise<Id<"tasks">> {
	const cache = lookupCache.get(ctx) ?? new Map<string, string | undefined>();
	lookupCache.set(ctx, cache);
	let slug = typeof doc.orgId === "string" ? doc.orgId : undefined;
	if (slug === undefined) {
		if (!cache.has("\0operator")) {
			const ops = (await ctx.db.query("client_org_mapping").collect()).filter(
				(m) => m.isActive && m.orgKind === "operator",
			);
			cache.set("\0operator", ops.length === 1 ? ops[0].clerkOrgSlug : undefined);
		}
		slug = cache.get("\0operator");
	}
	const idOf = async (label: unknown): Promise<string | undefined> => {
		if (typeof label !== "string" || slug === undefined) return undefined;
		if (label.startsWith("user:")) return label;
		const key = `${slug}\0${label}`;
		if (cache.has(key)) return cache.get(key);
		const row = await ctx.db
			.query("agents")
			.withIndex("by_org_normalized_name", (q) =>
				q
					.eq("orgSlug", slug as string)
					.eq("normalizedName", normalizeOrchestratorId(label)),
			)
			.first();
		cache.set(key, row?._id);
		return row?._id;
	};
	const stamped: Record<string, unknown> = { ...doc };
	for (const [label, column] of [
		["createdBy", "createdById"],
		["assignedTo", "assignedToId"],
		["lastAssignedTo", "lastAssignedToId"],
	] as const) {
		if (stamped[column] !== undefined) continue;
		const id = await idOf(doc[label]);
		if (id !== undefined) stamped[column] = id;
	}
	return await ctx.db.insert("tasks", stamped as never);
}

type AdminRunner = Runner & {
	withIdentity: (identity: never) => {
		mutation: (fn: never, args: never) => Promise<unknown>;
	};
};

/**
 * TEST FIXTURE ONLY. Mints a per-agent credential for the agent an org holds
 * under `label` (the row must exist and the org's mapping must carry its
 * clerkOrgId) and returns the secret. A registered agent acting without a proof
 * is refused AGENT_CREDENTIAL_REQUIRED, so a member that acts as an agent of its
 * org presents this.
 */
export async function mintAgentSecret(
	t: AdminRunner,
	orgSlug: string,
	label: string,
	clerkOrgId: string = testClerkOrgId(orgSlug),
): Promise<string> {
	const { api } = await import("../../convex/_generated/api");
	const agentId = await findAgentId(t, orgSlug, label);
	if (agentId === null) {
		throw new Error(`mintAgentSecret: ${orgSlug} holds no agent "${label}"`);
	}
	// The registry doors act only on an agent that carries its permanent org id
	// (a row stamped with none names no organisation), and a credential resolves
	// only for one too. Rows a fixture inserted directly may carry only the slug:
	// stamp the id the way registerAgent does BEFORE the mint.
	await t.run(async (ctx) => {
		const row = await ctx.db.get(agentId);
		if (row !== null && row.clerkOrgId === undefined) {
			await ctx.db.patch(agentId, { clerkOrgId });
		}
	});
	const admin = t.withIdentity({
		subject: `admin-of-${orgSlug}`,
		org_slug: orgSlug,
		org_id: clerkOrgId,
		org_role: "org:admin",
	} as never);
	const minted = (await admin.mutation(
		api.agentCredentials.mintAgentCredential as never,
		{ agentId } as never,
	)) as { secret: string };
	await ownAgent(t, orgSlug, label, clerkOrgId);
	// No credential travels as an argument any more: the secret is the fixture's
	// handle on the proof the MCP would derive from the header (see actingWith).
	PROOF_OF_SECRET.set(minted.secret, { agentId, orgSlug, clerkOrgId, root: t });
	return minted.secret;
}

/**
 * TEST FIXTURE ONLY. Registers a credential minted elsewhere (a test's own mint
 * helper) as the proof of the agent it was minted for, so `actingWith` can send
 * the call on the service transport with that agent's verifiedActor.
 */
export function rememberSecretProof(
	secret: string,
	root: AdminRunner,
	agentId: Id<"agents">,
	orgSlug: string,
	clerkOrgId: string = testClerkOrgId(orgSlug),
): void {
	PROOF_OF_SECRET.set(secret, { agentId, orgSlug, clerkOrgId, root });
}

/** secret -> the verifiedActor the MCP would resolve from the header carrying it. */
const PROOF_OF_SECRET = new Map<
	string,
	{ agentId: Id<"agents">; orgSlug: string; clerkOrgId: string; root: AdminRunner }
>();

/** The verifiedActor / verifiedOrg claims the MCP derives for `secret`, or undefined. */
export function proofOfSecret(secret: string):
	| {
			verifiedActor: { agentId: Id<"agents">; orgSlug: string };
			verifiedOrg: { orgSlug: string; orgId: string };
			root: AdminRunner;
	  }
	| undefined {
	const p = PROOF_OF_SECRET.get(secret);
	if (p === undefined) return undefined;
	return {
		verifiedActor: { agentId: p.agentId, orgSlug: p.orgSlug },
		verifiedOrg: { orgSlug: p.orgSlug, orgId: p.clerkOrgId },
		root: p.root,
	};
}

type Acting = {
	mutation: (fn: never, args: never, ...rest: never[]) => Promise<unknown>;
	query: (fn: never, args: never, ...rest: never[]) => Promise<unknown>;
};

/**
 * TEST FIXTURE ONLY. A caller that acts as the agent `secret` was minted for, the
 * way a live seat does: the MCP resolves the agent credential header and reaches
 * Convex as the fleet service account carrying `verifiedActor` (and the org it
 * verified, `verifiedOrg`). No credential is an argument of a public function
 * (task k17a9w20vqxe1qtn5e42nkpyh18fdz5a), so every task-door mutation (`tasks:*`,
 * or the doors `only` matches) that names a `callerOrchestrator` (or a
 * `createdBy`) and carries no proof of its own is sent on the service transport
 * with that proof. A secret that was never minted adds no proof, so the call
 * meets the real refusal. Other functions pass through untouched.
 */
export function actingWith<A extends Acting>(
	acting: A,
	secret: string | ((name: string) => string | undefined),
	only: RegExp = /^tasks:/,
): A {
	const proofFor = (fn: unknown, args: unknown) => {
		if (typeof args !== "object" || args === null) return undefined;
		if (!only.test(getFunctionName(fn as never))) return undefined;
		const a = args as Record<string, unknown>;
		const names = a.callerOrchestrator ?? a.createdBy ?? a.from;
		// "system" is a word, not an agent: it carries no credential.
		// A call that names its own verifiedOrg is a member presenting that claim
		// (to be refused): it is never moved onto the service transport.
		if (
			names === undefined ||
			names === "system" ||
			a.verifiedActor !== undefined ||
			a.verifiedOrg !== undefined
		) {
			return undefined;
		}
		const token = typeof secret === "string" ? secret : secret(String(names));
		return token === undefined ? undefined : proofOfSecret(token);
	};
	return new Proxy(acting, {
		get(target, prop) {
			const value = Reflect.get(target, prop, target) as unknown;
			if (prop === "mutation") {
				return async (fn: never, args: never, ...rest: never[]) => {
					const proof = proofFor(fn, args);
					if (proof === undefined) return target.mutation(fn, args, ...rest);
					const subject = process.env.CLERK_SERVICE_ACCOUNT_USER_ID ?? "";
					const { root, ...claims } = proof;
					await seedServiceAccount(root as never, subject);
					const service = (
						root as unknown as {
							withIdentity: (i: { subject: string }) => Acting;
						}
					).withIdentity({ subject });
					const a = args as unknown as Record<string, unknown>;
					const carried: Record<string, unknown> = { ...a, ...claims };
					// messages:sendMessage declares no verifiedOrg: the proof's org is the
					// verifiedActor's own.
					if (/^messages:/.test(getFunctionName(fn as never))) {
						delete carried.verifiedOrg;
					}
					return service.mutation(fn, carried as never, ...rest);
				};
			}
			return typeof value === "function"
				? (value as (...a: unknown[]) => unknown).bind(target)
				: value;
		},
	});
}

/**
 * TEST FIXTURE ONLY. Registers the agents of the given [orgSlug, label] pairs and
 * mints a credential for each (the org's mapping row must already exist with its
 * clerkOrgId). Returns `${orgSlug}/${label}` -> secret.
 */
export async function seedOrgAgents(
	t: AdminRunner,
	pairs: ReadonlyArray<readonly [orgSlug: string, label: string]>,
): Promise<Map<string, string>> {
	await t.run(async (ctx) => {
		for (const [orgSlug, name] of pairs) {
			const mapping = await ctx.db
				.query("client_org_mapping")
				.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", orgSlug))
				.first();
			await ctx.db.insert("agents", {
				orgSlug,
				clerkOrgId: mapping?.clerkOrgId ?? testClerkOrgId(orgSlug),
				name,
				normalizedName: normalizeOrchestratorId(name),
				isActive: true,
				createdAt: 1,
			});
		}
	});
	const secrets = new Map<string, string>();
	for (const [orgSlug, label] of pairs) {
		secrets.set(`${orgSlug}/${label}`, await mintAgentSecret(t, orgSlug, label));
	}
	return secrets;
}
