// organizationRequests -- a person whose session has no active organisation
// (or one no mapping row carries) names the organisation they want; the
// operator organisation's admin approves or refuses
// (task k17brdmy8j5rf03mjnyr625cxd8mk3qe). A request grants NOTHING: access
// stays by invitation. Approval is recorded only once an active
// client_org_mapping row carries the organisation's permanent ID.
//
// The admission judges the SESSION, not the membership: a member of a known
// organisation who signs in with none active is admitted. The operator's list
// therefore names the organisations the requester is on record as a member of.
//
// The dashboard chains: create the Clerk organisation,
// oauth:provisionOrganization, invite the person, then
// decideOrganizationRequest. getProvisioningState says whether the organisation
// is already provisioned, to resume a chain that stopped after provisioning.
//
// Retention: each row carries `expiresAt`, set from the settings when the
// request is made and again when it is decided; an hourly cron deletes the rows
// past it (lib/organizationRequestRetention.ts). Editing a pending request moves
// no date.

import {
	readOrganisationById,
	requireOperatorAdminStanding,
	resolveCallerFromClaims,
	resolvePersonSubjectFromIdentity,
	resolvePersonWithoutOrganisation,
} from "@vantageos/cloud-identity";
import { ConvexError, type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, type QueryCtx } from "./_generated/server";
import { anonymousRefusal } from "./lib/agentIdentity";
import {
	lookupOrgMapping,
	ORG_ADMIN_ROLES,
	refusalError,
	resolveOperatorAdmin,
} from "./lib/auth";
import { mutation, query } from "./lib/functions";
import {
	decidedRetentionMs,
	undecidedRetentionMs,
} from "./lib/organizationRequestRetention";
import {
	orgByIdLookups,
	orgByIdPrincipalLookups,
	serviceAccountIdentityLookups,
} from "./lib/orgIdLookups";
import { RETIREMENT } from "./lib/retired";

const NAME_MIN = 2;
const NAME_MAX = 80;
const REASON_MAX = 500;
const LIST_LIMIT = 100;
export const PURGE_BATCH = 100;
// At most 30 memberships are read per request listed.
const MEMBERSHIP_PAGE = 10;
const MEMBERSHIP_PAGES = 3;

const statusValidator = v.union(
	v.literal("pending"),
	v.literal("approved"),
	v.literal("refused"),
);

const ownFields = {
	_id: v.id("organization_requests"),
	requestedName: v.string(),
	email: v.optional(v.string()),
	status: statusValidator,
	createdAt: v.number(),
	decidedAt: v.optional(v.number()),
	refusalReason: v.optional(v.string()),
	clerkOrgId: v.optional(v.string()),
	slug: v.optional(v.string()),
};
const ownView = v.object(ownFields);
const operatorView = v.object({
	...ownFields,
	requesterSubject: v.string(),
	decidedBy: v.optional(v.string()),
	// The known organisations the requester is a live member of, on record.
	memberOf: v.array(
		v.object({
			clerkOrgId: v.string(),
			label: v.string(),
			organisationActive: v.boolean(),
		}),
	),
	memberOfIncomplete: v.boolean(),
});

function toOwnView(row: Doc<"organization_requests">): Infer<typeof ownView> {
	const { _creationTime, requesterSubject, decidedBy, expiresAt, ...view } =
		row;
	return view;
}

function invalid(
	code: string,
	door: string,
	reason: string,
	detail: string,
): never {
	throw new ConvexError(
		`${code}: ${detail} -- ${JSON.stringify({ door, reason })}`,
	);
}

// The organisations a mapping row carries that this subject is a live member
// of, by the person's ID and the organisation's permanent ID. The read is a fill
// loop, so memberships of organisations nobody provisioned hide no known one;
// whatever could not be read is reported as incomplete, never left unsaid.
async function knownMembershipsOf(ctx: QueryCtx, subject: string) {
	const memberOf = [];
	let memberOfIncomplete = false;
	let after = 0;
	for (let page = 0; page < MEMBERSHIP_PAGES; page++) {
		const memberships = await ctx.db
			.query("orgMembership")
			.withIndex("by_user", (q) =>
				q.eq("clerkUserId", subject).gt("_creationTime", after),
			)
			.filter((q) => q.eq(q.field(RETIREMENT.orgMembership.field), undefined))
			.take(MEMBERSHIP_PAGE);
		for (const membership of memberships) {
			after = membership._creationTime;
			const { clerkOrgId } = membership;
			if (clerkOrgId === undefined) {
				memberOfIncomplete = true;
				continue;
			}
			const target = await readOrganisationById(
				clerkOrgId,
				orgByIdLookups(ctx),
			);
			if (target.kind === "unreadable") memberOfIncomplete = true;
			if (target.kind !== "active" && target.kind !== "inactive") continue;
			memberOf.push({
				clerkOrgId,
				label: target.label,
				organisationActive: target.kind === "active",
			});
		}
		if (memberships.length < MEMBERSHIP_PAGE) {
			return { memberOf, memberOfIncomplete };
		}
	}
	return { memberOf, memberOfIncomplete: true };
}

// A signed-in person, in whatever organisation; never a service account.
async function requirePerson(ctx: QueryCtx, door: string) {
	const person = await resolvePersonSubjectFromIdentity(
		await ctx.auth.getUserIdentity(),
		{ serviceAccounts: serviceAccountIdentityLookups(ctx) },
		{ door },
	);
	if (!person.ok) throw refusalError(person.refusal);
	return person;
}

export const requestOrganization = mutation({
	args: { name: v.string() },
	returns: v.id("organization_requests"),
	handler: async (ctx, args) => {
		// write-contract: imperative, never a render -- a form submission by a signed-in person whose session has no active organisation, or one no mapping row carries. Anonymous, the service account and a session whose active organisation is mapped, active or not, are refused by raising.
		const door = "organizationRequests:requestOrganization";
		// Admitted: a session with no active organisation, or one no mapping row
		// carries by ID. The package judges the session, not the membership.
		// `orgByIdLookups` throws on two rows for one ID, which the package
		// refuses as an unreadable mapping.
		const person = await resolvePersonWithoutOrganisation(
			await ctx.auth.getUserIdentity(),
			{
				orgLookups: orgByIdLookups(ctx),
				serviceAccounts: serviceAccountIdentityLookups(ctx),
			},
			{ door },
		);
		if (!person.ok) throw refusalError(person.refusal);
		const { subject, email } = person;
		const requestedName = args.name.trim();
		if (
			requestedName.length < NAME_MIN ||
			requestedName.length > NAME_MAX ||
			/\p{Cc}/u.test(requestedName)
		) {
			invalid(
				"INVALID_ARGUMENT",
				door,
				"organisation-name-invalid",
				`the organisation name must be ${NAME_MIN} to ${NAME_MAX} characters with no control character`,
			);
		}
		// A new row is written only when none is pending, so a pending row is
		// always the person's latest.
		const latest = await ctx.db
			.query("organization_requests")
			.withIndex("by_subject", (q) => q.eq("requesterSubject", subject))
			.order("desc")
			.first();
		if (latest?.status === "pending") {
			await ctx.db.patch(latest._id, {
				requestedName,
				...(email ? { email } : {}),
			});
			return latest._id;
		}
		const now = Date.now();
		return await ctx.db.insert("organization_requests", {
			requesterSubject: subject,
			requestedName,
			...(email ? { email } : {}),
			status: "pending",
			createdAt: now,
			expiresAt: now + undecidedRetentionMs(),
		});
	},
});

export const getMyOrganizationRequest = query({
	args: {},
	returns: v.union(v.null(), ownView),
	handler: async (ctx) => {
		// isolation-contract: a dashboard page subscribes to this from a session with no active organisation, so that caller is never thrown at (R-50). `null` is an absence; anonymous and the service account are refused by raising. Only rows of the verified subject are read.
		const door = "organizationRequests:getMyOrganizationRequest";
		const { subject } = await requirePerson(ctx, door);
		const latest = await ctx.db
			.query("organization_requests")
			.withIndex("by_subject", (q) => q.eq("requesterSubject", subject))
			.order("desc")
			.first();
		return latest ? toOwnView(latest) : null;
	},
});

export const listOrganizationRequests = query({
	args: { status: v.optional(statusValidator) },
	returns: v.union(
		v.array(operatorView),
		v.object({ refused: v.literal(true), items: v.array(operatorView) }),
	),
	handler: async (ctx, args) => {
		// isolation-contract: a subscribed list read. The operator organisation's admin gets a bare array; any other signed-in caller gets the typed envelope, never a throw and never the bytes of an absence; anonymous is refused by raising.
		const verdict = await resolveOperatorAdmin(ctx);
		if (!verdict.ok) {
			if (verdict.reason === "anonymous") {
				throw anonymousRefusal("organizationRequests:listOrganizationRequests");
			}
			return { refused: true as const, items: [] };
		}
		const status = args.status ?? "pending";
		// Oldest first: a bounded queue never starves its oldest request.
		const rows = await ctx.db
			.query("organization_requests")
			.withIndex("by_status", (q) => q.eq("status", status))
			.take(LIST_LIMIT);
		return await Promise.all(
			rows.map(async ({ _creationTime, expiresAt, ...row }) => ({
				...row,
				...(await knownMembershipsOf(ctx, row.requesterSubject)),
			})),
		);
	},
});

// Lets the operator resume an approval whose provisioning answer was lost: the
// organisation may already be provisioned, so decide without provisioning again.
export const getProvisioningState = query({
	args: { clerkOrgId: v.string() },
	returns: v.union(
		v.object({
			state: v.union(
				v.literal("none"),
				v.literal("active"),
				v.literal("inactive"),
			),
		}),
		v.object({ refused: v.literal(true) }),
	),
	handler: async (ctx, args) => {
		// isolation-contract: may be subscribed. The operator organisation's admin gets the state; any other signed-in caller gets the typed refusal, never a throw; anonymous is refused by raising. Nothing else of the organisation is returned.
		const verdict = await resolveOperatorAdmin(ctx);
		if (!verdict.ok) {
			if (verdict.reason === "anonymous") {
				throw anonymousRefusal("organizationRequests:getProvisioningState");
			}
			return { refused: true as const };
		}
		// By the permanent ID only.
		const mapping = await lookupOrgMapping(ctx, {
			clerkOrgId: args.clerkOrgId,
		});
		if (mapping === null) return { state: "none" as const };
		return {
			state: mapping.isActive ? ("active" as const) : ("inactive" as const),
		};
	},
});

export const decideOrganizationRequest = mutation({
	args: {
		requestId: v.id("organization_requests"),
		decision: v.union(
			v.object({ status: v.literal("approved"), clerkOrgId: v.string() }),
			v.object({
				status: v.literal("refused"),
				reason: v.optional(v.string()),
			}),
		),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: imperative, never a render -- the operator admin's approve / refuse action. Everyone else, a session with no active organisation included, is refused by raising.
		const door = "organizationRequests:decideOrganizationRequest";
		const caller = await resolveCallerFromClaims(
			await ctx.auth.getUserIdentity(),
			{
				orgLookups: orgByIdLookups(ctx),
				principalLookups: orgByIdPrincipalLookups(ctx),
			},
			{ adminRoles: ORG_ADMIN_ROLES, door },
		);
		if (!caller.ok) {
			if (caller.subject === undefined) throw anonymousRefusal(door);
			throw refusalError(caller.refusal);
		}
		// A request belongs to no organisation: only an admin of the operator
		// organisation, the fleet-scoped one, decides it.
		requireOperatorAdminStanding(caller, {
			adminRoles: ORG_ADMIN_ROLES,
			door,
			toError: refusalError,
		});
		const { subject } = caller;
		const request = await ctx.db.get(args.requestId);
		if (request === null) {
			invalid(
				"INVALID_TARGET",
				door,
				"request-not-found",
				"no such organisation request",
			);
		}
		if (request.status !== "pending") {
			invalid(
				"INVALID_TRANSITION",
				door,
				"already-decided",
				`this request is already ${request.status}`,
			);
		}
		const decidedAt = Date.now();
		const decided = {
			decidedAt,
			decidedBy: subject,
			expiresAt: decidedAt + decidedRetentionMs(),
		};
		const { decision } = args;
		if (decision.status === "refused") {
			const reason = decision.reason?.trim();
			if (reason && reason.length > REASON_MAX) {
				invalid(
					"REASON_TOO_LONG",
					door,
					"reason-too-long",
					`the reason is limited to ${REASON_MAX} characters`,
				);
			}
			await ctx.db.patch(request._id, {
				...decided,
				status: "refused",
				...(reason ? { refusalReason: reason } : {}),
			});
			return null;
		}
		const target = await readOrganisationById(
			decision.clerkOrgId,
			orgByIdLookups(ctx),
		);
		if (target.kind === "unknown" || target.kind === "unreadable") {
			invalid(
				"ORG_MAPPING_NOT_FOUND",
				door,
				"organisation-not-provisioned",
				"no organisation is provisioned with this ID; provision it before approving",
			);
		}
		if (target.kind === "inactive") {
			invalid(
				"ORG_MAPPING_INACTIVE",
				door,
				"organisation-inactive",
				"the organisation with this ID is not active",
			);
		}
		await ctx.db.patch(request._id, {
			...decided,
			status: "approved",
			clerkOrgId: decision.clerkOrgId,
			slug: target.label,
		});
		return null;
	},
});

// The operator admin erases one request on demand (a person's erasure request).
// Same admission as the decide door, checked before the row is read, so a
// caller who is refused learns nothing about whether it exists. The
// organisation an approved request names is not touched.
export const deleteOrganizationRequest = mutation({
	args: { requestId: v.id("organization_requests") },
	returns: v.null(),
	handler: async (ctx, args) => {
		// write-contract: imperative, never a render -- the operator admin's erasure action. Everyone else, a session with no active organisation included, is refused by raising.
		const door = "organizationRequests:deleteOrganizationRequest";
		const caller = await resolveCallerFromClaims(
			await ctx.auth.getUserIdentity(),
			{
				orgLookups: orgByIdLookups(ctx),
				principalLookups: orgByIdPrincipalLookups(ctx),
			},
			{ adminRoles: ORG_ADMIN_ROLES, door },
		);
		if (!caller.ok) {
			if (caller.subject === undefined) throw anonymousRefusal(door);
			throw refusalError(caller.refusal);
		}
		requireOperatorAdminStanding(caller, {
			adminRoles: ORG_ADMIN_ROLES,
			door,
			toError: refusalError,
		});
		const request = await ctx.db.get(args.requestId);
		if (request === null) {
			invalid(
				"INVALID_TARGET",
				door,
				"request-not-found",
				"no such organisation request",
			);
		}
		await ctx.db.delete(request._id);
		return null;
	},
});

// Cron target: deletes the requests past their retention. Bounded; a full batch
// re-schedules itself. Only `organization_requests` rows are removed, never the
// organisation an approved one names.
export const purgeExpiredOrganizationRequests = internalMutation({
	args: {},
	returns: v.object({ deleted: v.number(), rescheduled: v.boolean() }),
	handler: async (ctx): Promise<{ deleted: number; rescheduled: boolean }> => {
		const rows = await ctx.db
			.query("organization_requests")
			.withIndex("by_expiresAt", (q) => q.lt("expiresAt", Date.now()))
			.take(PURGE_BATCH);
		for (const row of rows) await ctx.db.delete(row._id);
		const rescheduled = rows.length === PURGE_BATCH;
		if (rescheduled) {
			await ctx.scheduler.runAfter(
				0,
				internal.organizationRequests.purgeExpiredOrganizationRequests,
				{},
			);
		}
		console.log(
			`[organizationRequests.purgeExpiredOrganizationRequests] deleted ${rows.length} (batch cap ${PURGE_BATCH}, rescheduled ${rescheduled})`,
		);
		return { deleted: rows.length, rescheduled };
	},
});
