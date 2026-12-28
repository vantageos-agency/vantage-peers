import {
	requireWriterRole,
	selectWriterRoles,
} from "@vantageos/cloud-identity";
import { ConvexError, v } from "convex/values";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internalMutation } from "./_generated/server";
import { query } from "./lib/functions";
import { requireResolvedCaller, withOrgScope } from "./lib/auth";
import { relayIdentityRefusal } from "./lib/identityRefusalWire";
import { clerkOrgIdForSlug, ORG_SLUG_COLUMNS, requireOrgStamp } from "./lib/orgClerkId";
import {
	resolveVerifiedPerson,
	verifiedPersonValidator,
} from "./lib/personPrincipal";

// ─────────────────────────────────────────────────────────────────────────────
// Writer-role allowlist for the member-acting path (tasks.start / complete /
// blockTask with no callerOrchestrator). Pi ruling, task
// k170hs77p7me28wr7xfqgntm0x8fkzxc.
//
// The list lives in the `memberWriterRoles` table (DATA, not code). Resolution:
//   1. a row for the caller's org  -> its `roles` (empty = nobody writes);
//   2. else the fleet default row (orgSlug absent);
//   3. else NO list -> refuse. A missing or empty list never means "all roles".
// The caller's role is the VERIFIED `org_role` claim (OrgScope.orgRole). A role
// that is absent, or not in the list, is refused — never inherited.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * STORAGE READ of the writer-role list for an org. Which stored list applies
 * (the org's row, else the fleet default, else none) is the package's
 * `selectWriterRoles`; whether a role may write is its `requireWriterRole`,
 * called by each door. No organisation has no list, hence `[]` (refuses all).
 */
export async function loadMemberWriterRoles(
	ctx: QueryCtx | MutationCtx,
	orgSlug: string | null,
): Promise<string[]> {
	if (orgSlug === null) return [];
	const orgRow = await ctx.db
		.query("memberWriterRoles")
		.withIndex("by_org", (q) => q.eq("orgSlug", orgSlug))
		.first();
	const fleetRow = await ctx.db
		.query("memberWriterRoles")
		.withIndex("by_org", (q) => q.eq("orgSlug", undefined))
		.first();
	return selectWriterRoles(orgRow?.roles, fleetRow?.roles).roles;
}

/**
 * setMemberWriterRoles — the ONE operator instrument for the list. Run:
 *   npx convex run memberWriterRoles:setMemberWriterRoles \
 *     '{"roles":["org:admin","org:editor"]}'                  # fleet default
 *   npx convex run memberWriterRoles:setMemberWriterRoles \
 *     '{"orgSlug":"acme-hr","roles":["org:admin"]}'           # one org override
 * internalMutation: never reachable from a client or an MCP tool.
 */
export const setMemberWriterRoles = internalMutation({
	args: {
		orgSlug: v.optional(v.string()),
		roles: v.array(v.string()),
	},
	returns: v.object({
		orgSlug: v.union(v.string(), v.null()),
		roles: v.array(v.string()),
	}),
	handler: async (ctx, args) => {
		for (const r of args.roles) {
			if (r === "" || r !== r.trim()) {
				throw new ConvexError(
					`INVALID_ROLE: a role key must be non-empty with no surrounding whitespace — ${JSON.stringify({ role: r })}`,
				);
			}
		}
		const roles = [...new Set(args.roles)];
		const existing = await ctx.db
			.query("memberWriterRoles")
			.withIndex("by_org", (q) => q.eq("orgSlug", args.orgSlug))
			.first();
		if (existing) {
			await ctx.db.patch(existing._id, { roles, updatedAt: Date.now() });
		} else {
			await ctx.db.insert("memberWriterRoles", {
				...(requireOrgStamp(ORG_SLUG_COLUMNS, args.orgSlug, await clerkOrgIdForSlug(ctx, args.orgSlug), "memberWriterRoles:setMemberWriterRoles")),
				roles,
				updatedAt: Date.now(),
			});
		}
		return { orgSlug: args.orgSlug ?? null, roles };
	},
});

/**
 * assertPersonMayWrite — the writer-role gate for an MCP PERSON token.
 *
 * A person token reaches Convex under the MCP server's service-account
 * identity, so the verified person's role is not on `ctx.auth` here. The MCP
 * server forwards the ONE claim it holds, the hash of the bearer the person
 * presented (`verifiedPerson`, the same proof the task and mission doors take),
 * and nothing else: the organisation and the role are re-read from that token
 * row by `resolveVerifiedPerson`, which believes the claim from the service
 * account only and refuses a token that is not live, not a person's, or bound to
 * no active organisation. The claim is MANDATORY: a call that names an
 * organisation or a role by argument, or carries no token, has no way in. The
 * decision is then the same pair the member-acting path uses:
 * `loadMemberWriterRoles` (storage) and the package's `requireWriterRole` (fail
 * closed: an absent role, an absent list or an empty list never means "all").
 */
export const assertPersonMayWrite = query({
	args: {
		verifiedPerson: verifiedPersonValidator,
		door: v.string(),
	},
	returns: v.object({ allowed: v.literal(true) }),
	handler: async (ctx, args) => {
		// isolation-contract: no reactive subscriber exists — enumerated with `grep -rnE "api\.memberWriterRoles\." app components hooks lib contexts providers` in vantage-peers-dashboard 71da625 -> 0 matches. The only caller is the MCP server's imperative defineTool gate (mcp-server/src/registerTool.ts), so a throw cannot crash a render. R-50 declared divergence.
		const transportScope = await withOrgScope(ctx, {
			refuseWithoutThrow: true,
		});
		requireResolvedCaller(
			transportScope,
			"memberWriterRoles:assertPersonMayWrite",
			{ alsoRefusePreOrg: true, masterOnly: true, mcpBoundOnly: true },
		);
		const person = await resolveVerifiedPerson(
			ctx,
			transportScope,
			args.verifiedPerson,
			{ door: args.door },
		);
		const writerRoles = await loadMemberWriterRoles(ctx, person.orgSlug);
		relayIdentityRefusal(() =>
			requireWriterRole({
				role: person.orgRole,
				writerRoles,
				door: args.door,
				orgSlug: person.orgSlug,
			}),
		);
		return { allowed: true as const };
	},
});
