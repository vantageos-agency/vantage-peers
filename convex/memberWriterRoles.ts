import { resolveWriterRole } from "@vantageos/cloud-identity";
import { ConvexError, v } from "convex/values";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internalMutation } from "./_generated/server";
import { query } from "./lib/functions";
import { type OrgScope, requireResolvedCaller, withOrgScope } from "./lib/auth";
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

/** Resolve the writer-role list for an org; `[]` when no list exists anywhere. */
export async function loadMemberWriterRoles(
	ctx: QueryCtx | MutationCtx,
	orgSlug: string,
): Promise<string[]> {
	const orgRow = await ctx.db
		.query("memberWriterRoles")
		.withIndex("by_org", (q) => q.eq("orgSlug", orgSlug))
		.first();
	if (orgRow !== null) return orgRow.roles;
	const fleetRow = await ctx.db
		.query("memberWriterRoles")
		.withIndex("by_org", (q) => q.eq("orgSlug", undefined))
		.first();
	return fleetRow?.roles ?? [];
}

/**
 * Refuse a member whose verified role is not on the allowlist. The decision is
 * @vantageos/cloud-identity's `resolveWriterRole` (fail closed: an absent role,
 * an absent list and an empty list all refuse); this adapter only says it in
 * the backend's wire shape.
 */
export function assertMemberMayWrite(
	scope: Pick<OrgScope, "orgRole" | "orgSlug">,
	writerRoles: readonly string[],
	door: string,
): void {
	const decision = resolveWriterRole({
		role: scope.orgRole,
		writerRoles,
		door,
		orgSlug: scope.orgSlug,
	});
	if (!decision.ok) {
		const r = decision.refusal;
		throw new ConvexError(
			`${r.code}: member role is not a writer role — ${JSON.stringify({
				reason: r.reason,
				door: r.door,
				role: r.role,
				orgSlug: r.orgSlug,
			})}`,
		);
	}
}

/**
 * The writer-role gate of a door that an ORG MEMBER reaches directly (no agent
 * proof): the member's verified role must be on the allowlist of its own org
 * (`loadMemberWriterRoles`, fail closed). A scope with no organisation refuses.
 * The fleet does not pass through here: its standing is the package's, decided
 * by the door.
 */
export async function requireMemberWriterRole(
	ctx: QueryCtx | MutationCtx,
	scope: Pick<OrgScope, "orgRole" | "orgSlug" | "serviceTransport">,
	door: string,
): Promise<void> {
	// The fleet service account acting for an org (`__actingOrg`, task
	// k179y0wpsd6fv7055f4p2w6b358hdrxe) carries no human role to judge: a person
	// token's writer role is judged at the MCP bearer (registerTool,
	// memberWriterRoles:assertPersonMayWrite) and a seat token has none, exactly
	// as when this account was resolved fleet master and skipped this gate.
	if (scope.serviceTransport === true) return;
	if (scope.orgSlug === null) {
		throw new ConvexError(
			`RBAC_DENIED: caller has no organisation to write in — ${JSON.stringify({ reason: "no-organisation", door })}`,
		);
	}
	assertMemberMayWrite(
		scope,
		await loadMemberWriterRoles(ctx, scope.orgSlug),
		door,
	);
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
 * `loadMemberWriterRoles` (org row, else fleet default, else none) and
 * `assertMemberMayWrite` (fail closed: an absent role, an absent list or an
 * empty list never means "all").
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
		await requireMemberWriterRole(ctx, person, args.door);
		return { allowed: true as const };
	},
});
