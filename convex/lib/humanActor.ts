import {
	assertOrgAdmin,
	type CallerStanding,
	IdentityRefusalError,
	isPersonActorName,
	PERSON_ACTOR_PREFIX,
	personActorName,
	requireWriterRole,
	resolveCallerStanding,
	resolvePersonTenantAccess,
} from "@vantageos/cloud-identity";
import { ConvexError } from "convex/values";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { loadMemberWriterRoles } from "../memberWriterRoles";
import { personPrincipalLookups } from "./actingPrincipal";
import type { OrgScope } from "./auth";
import { isRowVisibleToScope } from "./auth";
import {
	relayIdentityRefusal,
	wireIdentityRefusal,
} from "./identityRefusalWire";

// ─────────────────────────────────────────────────────────────────────────────
// resolveHumanActor — the ONE decision "may this human act on this door, and
// under what name". Used by every task door a dashboard human reaches
// (start / complete / blockTask / create / update / pause / resume / failTask /
// deleteTask) and by the mission and briefing-note doors (`row`). No door carries its own copy of this logic.
//
// Pi rulings: a human acts in its OWN name, never under an agent's name; own
// organisation only, never across orgs; write access comes from the writer-role
// allowlist held as DATA (convex/memberWriterRoles.ts); the actor is recorded
// as "user:<Clerk subject>" (never a bare slug, so it can never be read as an
// orchestrator name).
//
// Contract. Call it ONLY when `callerOrchestrator === undefined` (the agent
// path is decided elsewhere and is untouched). It returns the actor string or
// throws a ConvexError carrying the existing RBAC_DENIED codes:
//   - master scope / signed-in-no-org / refused scope -> "callerOrchestrator is
//     required" (the human path admits only a resolved NON-master org member);
//   - `task` given and not visible to the member's org (other org, or unstamped)
//     -> tenant-boundary RBAC_DENIED;
//   - verified org_role not on the writer list -> the package's
//     "role-not-writer" refusal, unchanged;
//   - `adminOnly` and not an admin (package `assertOrgAdmin`) -> the package's
//     "role-not-admin" refusal, unchanged.
// Order: eligibility, tenant, writer role, admin role (as the original gate).
// ─────────────────────────────────────────────────────────────────────────────

// The spelling and the reservation belong to @vantageos/cloud-identity.
export const MEMBER_ACTOR_PREFIX = PERSON_ACTOR_PREFIX;
const ADMIN_ROLE = "org:admin";

/**
 * True when `name` is spelled like a human actor ("user:<subject>", after
 * normalizeOrchestratorId). Such a name is RESERVED: agent registration, agent
 * rename and seat provisioning refuse it, so a stored actor "user:..." can only
 * ever have been written by `memberActorOf` from a verified subject, and an
 * agent can never be named so as to read as a person.
 */
export function isHumanActorName(name: string): boolean {
	return isPersonActorName(name);
}

/** How a HUMAN org member is written down as "who did it" (verified subject only). */
export function memberActorOf(scope: OrgScope): string {
	return personActorName(scope.userId);
}

/** The TENANT compare shared by every task write site (same predicate as the readers). */
export function assertTaskVisibleToCaller(
	task: { orgId?: string; assignedTo?: string; pilot?: string },
	callerScope: OrgScope,
	taskId: string,
): void {
	assertRowVisibleToCaller(task, callerScope, "task", taskId);
}

/**
 * Row-generic TENANT compare (tasks, missions, briefing notes). Default: the
 * same predicate as the readers (`isRowVisibleToScope`: tenant gate, then the
 * roster as a narrowing intersect). `tenantOnly` is for a row that carries no
 * orchestrator field at all (a briefing note): the roster leg has nothing to
 * compare and would refuse every row, so only the tenant stamp decides — an
 * absent `orgId` still never equals a resolved org slug, so an unstamped row
 * is refused.
 */
export function assertRowVisibleToCaller(
	row: { orgId?: string; assignedTo?: string; pilot?: string },
	callerScope: OrgScope,
	kind: string,
	rowId: string,
	tenantOnly = false,
): void {
	// tenantOnly: the organisation compare is the package's; the roster leg of
	// `isRowVisibleToScope` is this backend's own and has nothing to compare on
	// a row without an orchestrator field.
	const visible = tenantOnly
		? callerScope.orgSlug !== null &&
			resolvePersonTenantAccess({
				principal: {
					subject: callerScope.userId,
					orgSlug: callerScope.orgSlug,
					actor: memberActorOf(callerScope),
				},
				rowOrgId: row.orgId,
				door: kind,
			}).ok
		: isRowVisibleToScope(callerScope, row);
	if (!visible) {
		throw new ConvexError(
			`RBAC_DENIED: ${kind} ${rowId} is outside the caller's organisation (tenant boundary) — ${JSON.stringify({ rowId, kind, callerOrg: callerScope.orgSlug })}`,
		);
	}
}

/**
 * The package's standing of the VERIFIED human session behind `scope`: subject,
 * permanent org ID and role claim go in; `resolveCallerStanding` answers. This
 * function only builds the credential from the resolved scope.
 */
export function humanStandingOf(
	ctx: QueryCtx | MutationCtx,
	scope: OrgScope,
	door: string,
): Promise<CallerStanding> {
	return resolveCallerStanding(
		scope.orgClerkId === undefined
			? null
			: {
					kind: "person",
					personId: scope.userId,
					verifiedOrgId: scope.orgClerkId,
					verifiedOrgRole: scope.orgRole,
				},
		personPrincipalLookups(ctx, scope.userId),
		{ adminRoles: [ADMIN_ROLE], door },
	);
}

export async function resolveHumanActor(
	ctx: QueryCtx | MutationCtx,
	scope: OrgScope,
	opts: {
		door: string;
		/** Absent for create (the tenant is stamped from the scope, not compared). */
		task?: { orgId?: string; assignedTo?: string; pilot?: string };
		taskId?: string;
		/** Row-generic form of `task`/`taskId` for missions and briefing notes. */
		row?: { orgId?: string; assignedTo?: string; pilot?: string };
		rowKind?: string;
		rowId?: string;
		/** The row has no orchestrator field (briefing note): tenant stamp only. */
		tenantOnly?: boolean;
		adminOnly?: boolean;
	},
): Promise<string> {
	// WHO MAY ACT AS A HUMAN is @vantageos/cloud-identity's decision: the verified
	// session (subject + the permanent org ID + the role claim) is resolved to a
	// person principal of that org, and only a MEMBER or an ADMIN of it acts here.
	// The fleet service account, an anonymous session, a session with no
	// organisation and a session whose org ID resolves no active organisation
	// are not members, so they are refused.
	const standing = await humanStandingOf(ctx, scope, opts.door);
	if (
		scope.orgSlug === null ||
		(standing.standing !== "member" && standing.standing !== "admin")
	) {
		throw new ConvexError(
			`RBAC_DENIED: callerOrchestrator is required — omitting it is refused, not exempted — ${JSON.stringify({ taskId: opts.taskId })}`,
		);
	}
	if (opts.task !== undefined) {
		assertTaskVisibleToCaller(opts.task, scope, opts.taskId ?? "");
	}
	if (opts.row !== undefined) {
		assertRowVisibleToCaller(
			opts.row,
			scope,
			opts.rowKind ?? "row",
			opts.rowId ?? "",
			opts.tenantOnly === true,
		);
	}
	const writerRoles = await loadMemberWriterRoles(ctx, scope.orgSlug);
	relayIdentityRefusal(() =>
		requireWriterRole({
			role: scope.orgRole,
			writerRoles,
			door: opts.door,
			orgSlug: scope.orgSlug,
		}),
	);
	if (opts.adminOnly === true) {
		const admin = assertOrgAdmin(standing.principal, scope.orgClerkId, {
			adminRoles: [ADMIN_ROLE],
			door: opts.door,
		});
		if (!admin.ok) {
			const { code, reason } = admin.refusal;
			if (reason !== "role-not-admin") {
				throw wireIdentityRefusal(new IdentityRefusalError(admin.refusal));
			}
			// The wire text its readers parse; the verdict and reason are the package's.
			throw new ConvexError(
				`${code}: member role is not an admin role — ${JSON.stringify({ reason, door: opts.door, role: scope.orgRole ?? null, orgSlug: scope.orgSlug })}`,
			);
		}
	}
	return memberActorOf(scope);
}
