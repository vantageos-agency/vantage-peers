import { type FunctionReference, getFunctionName } from "convex/server";
import { seedFleetAgents } from "./seedFleetAgents";

// TEST FIXTURE ONLY. M21 (task k1700vs1d5v3a82cgph88n5jbs8g6p8p): the doors below
// act inside a transport-verified identity, so the fleet service account is
// served only when the call carries the acting operator-organisation agent's
// `verifiedActor` (what the MCP transport forwards for an agent it verified).
// A suite that exercises the door's LOGIC as the fleet wraps its client here so
// each call to one of these doors carries that claim; the claimless refusal and
// the scoped poles live in convex/__tests__/unownedModules.twoPoles.test.ts.
// It forwards a claim only for the doors listed, only on `query`.

const CLAIM_DOORS: ReadonlySet<string> = new Set([
	"stats:orchestratorStats",
	"stats:openTaskCountsByOrchestrator",
	"stats:fleetStats",
	"improvisationDigest:scanWindow",
	"issueStatsQueries:getLatest",
	// R-54 (task k17er5a6yyccvxdh6gjcm5cand8fztkv): task reads no MCP tool calls.
	"tasks:listPaginated",
	"tasks:listUnlinkedBlocked",
	"tasks:listOverdue",
	"tasks:taskDurationDistribution",
	// Agent visibility (task k1782p9fnbw7n1fep52gmdktqs8k4vvj): an MCP-bound master
	// with no actor is refused; the actor below is flagged fleetReader, so it
	// reads the whole fleet, as the claimless master used to.
	"profiles:listProfiles",
]);

type Runner = {
	run: <R>(fn: (ctx: never) => Promise<R>) => Promise<R>;
	query: (ref: never, args: never) => Promise<unknown>;
};

export function withFleetClaim<T>(client: T): T {
	let actor: { agentId: string; orgSlug: string } | undefined;
	const resolveActor = async () => {
		if (actor !== undefined) return actor;
		const runner = client as unknown as Runner;
		const ids = await seedFleetAgents(
			runner as unknown as Parameters<typeof seedFleetAgents>[0],
			["sigma"],
		);
		const orgSlug = await (
			runner as unknown as {
				run: <R>(
					fn: (ctx: {
						db: {
							query: (t: string) => { collect: () => Promise<unknown[]> };
						};
					}) => Promise<R>,
				) => Promise<R>;
			}
		).run(async (ctx) => {
			const rows = (await ctx.db
				.query("client_org_mapping")
				.collect()) as Array<{
				isActive: boolean;
				orgKind?: string;
				clerkOrgSlug: string;
			}>;
			return rows.find((m) => m.isActive && m.orgKind === "operator")
				?.clerkOrgSlug as string;
		});
		actor = { agentId: ids.sigma, orgSlug };
		await (
			runner as unknown as {
				run: <R>(
					fn: (ctx: {
						db: { patch: (id: string, v: { fleetReader: boolean }) => Promise<void> };
					}) => Promise<R>,
				) => Promise<R>;
			}
		).run((ctx) => ctx.db.patch(ids.sigma, { fleetReader: true }));
		return actor;
	};
	return new Proxy(client as unknown as object, {
		get(target, prop) {
			const value = Reflect.get(target, prop, target) as unknown;
			if (typeof value !== "function") return value;
			if (prop === "query") {
				return async (
					ref: FunctionReference<"query">,
					args: Record<string, unknown> = {},
				) => {
					const forward = CLAIM_DOORS.has(getFunctionName(ref));
					const callArgs = forward
						? { ...args, verifiedActor: await resolveActor() }
						: args;
					return (value as (...a: unknown[]) => unknown).call(
						target,
						ref,
						callArgs,
					);
				};
			}
			return (value as (...a: unknown[]) => unknown).bind(target);
		},
	}) as T;
}

/**
 * TEST FIXTURE ONLY. The `verifiedActor` claim of the operator-organisation agent
 * `label`, for a mutation the suite sends as the fleet service account (R-54: that
 * account is admitted only with a transport-verified claim). Seeds the fleet agent
 * when it does not exist and reads the operator org slug from the stored mapping.
 */
export async function fleetActorClaim(
	t: unknown,
	label: string,
): Promise<{ verifiedActor: { agentId: never; orgSlug: string } }> {
	const runner = t as {
		run: <R>(
			fn: (ctx: {
				db: {
					get: (id: never) => Promise<{ orgSlug: string } | null>;
				};
			}) => Promise<R>,
		) => Promise<R>;
	};
	const ids = await seedFleetAgents(
		runner as unknown as Parameters<typeof seedFleetAgents>[0],
		[label],
	);
	const agentId = ids[label] as never;
	const orgSlug = await runner.run(async (ctx) => {
		const row = await ctx.db.get(agentId);
		return row?.orgSlug as string;
	});
	return { verifiedActor: { agentId, orgSlug } };
}

// The doors that refuse a claimless service account since task
// k17bqmh6a4b6nw0rzab50tf98x8fyepa and accept a `verifiedActor`.
const ACTOR_DOORS: ReadonlySet<string> = new Set([
	"briefingNotes:deleteBriefingNote",
	"dashboard:getProjectSummary",
	"diary:deleteDiary",
	"diary:listByDateRange",
	"episodes:getCriticalInsights",
	"episodes:listEpisodes",
	"errorMonitor:listDeployments",
	"errorMonitorFilters:getPendingAliasReleases",
	"errorMonitorFilters:listFilterRules",
	"fixPatterns:listByStack",
	"iframeEmbedSessions:getSession",
	"issues:listExternalOpen",
	"memoriesScoped:listMemoriesScoped",
	"memoriesScoped:storeMemoryScoped",
	"messages:listByChannel",
	"messages:listByChannelPaginated",
	"missionTemplates:listNames",
	"missions:updateProgress",
	"okfBundleDurable:cancelOkfBundleExportDurable",
	"okfBundleDurable:getOkfBundleExportDurableStatus",
	"okfBundleDurable:startOkfBundleExportDurable",
	"orgMembership:getMembership",
	"orgRoster:getMyOrgRoster",
]);

/**
 * TEST FIXTURE ONLY. Wraps a FLEET SERVICE ACCOUNT client: a call to one of the
 * doors above that carries no claim of its own is sent with the `verifiedActor`
 * of an operator-organisation agent, as the MCP transport would. The agent is
 * the one the call names (callerOrchestrator / createdBy), else a fleetReader
 * "sigma". Never wrap a session or anonymous client with it.
 */
export function withActorClaim<T>(client: T): T {
	const claimFor = async (label: string | undefined) => {
		if (label !== undefined && label !== "system") {
			return (await fleetActorClaim(client, label)).verifiedActor;
		}
		const { verifiedActor } = await fleetActorClaim(client, "sigma");
		await (
			client as unknown as {
				run: (
					fn: (ctx: {
						db: {
							patch: (id: string, v: { fleetReader: boolean }) => Promise<void>;
						};
					}) => Promise<void>,
				) => Promise<void>;
			}
		).run((ctx) => ctx.db.patch(verifiedActor.agentId, { fleetReader: true }));
		return verifiedActor;
	};
	return new Proxy(client as unknown as object, {
		get(target, prop) {
			const value = Reflect.get(target, prop, target) as unknown;
			if (typeof value !== "function") return value;
			if (prop !== "query" && prop !== "mutation") {
				return (value as (...a: unknown[]) => unknown).bind(target);
			}
			return async (
				ref: FunctionReference<"query">,
				args: Record<string, unknown> = {},
			) => {
				const claimless =
					args.verifiedActor === undefined && args.verifiedOrg === undefined;
				if (claimless && getFunctionName(ref) === "orgRoster:getForAccessToken") {
					const verifiedOrg = await tokenOrgClaim(client, args.tokenHash as string);
					return (value as (...a: unknown[]) => unknown).call(target, ref, {
						...args,
						verifiedOrg,
					});
				}
				const callArgs =
					claimless && ACTOR_DOORS.has(getFunctionName(ref))
						? {
								...args,
								verifiedActor: await claimFor(
									(args.callerOrchestrator ?? args.createdBy) as
										| string
										| undefined,
								),
							}
						: args;
				return (value as (...a: unknown[]) => unknown).call(
					target,
					ref,
					callArgs,
				);
			};
		},
	}) as T;
}

/**
 * TEST FIXTURE ONLY. The `verifiedOrg` claim of the organisation the token was
 * minted for, read from the stored rows. A token that is unknown or carries no
 * organisation gets the operator organisation's claim, so the call still reaches
 * the refusal about the token itself.
 */
async function tokenOrgClaim(
	t: unknown,
	tokenHash: string,
): Promise<{ orgSlug: string; orgId: string }> {
	await seedFleetAgents(t as Parameters<typeof seedFleetAgents>[0], ["sigma"]);
	return await (t as Parameters<typeof seedFleetAgents>[0]).run(async (ctx) => {
		const token = await ctx.db
			.query("oauth_access_tokens")
			.withIndex("by_tokenHash", (q) => q.eq("tokenHash", tokenHash))
			.first();
		const mappings = await ctx.db.query("client_org_mapping").collect();
		const row =
			mappings.find((m) => m.clerkOrgId === token?.clerkOrgId && m.isActive) ??
			mappings.find((m) => m.isActive && m.orgKind === "operator");
		return {
			orgSlug: row?.clerkOrgSlug as string,
			orgId: row?.clerkOrgId as string,
		};
	});
}
