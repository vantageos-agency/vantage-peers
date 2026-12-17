// ─────────────────────────────────────────────────────────────────────────────
// repoMappingOrgStamp — stamp the OPERATOR organisation on the repo-mapping rows
// that name no organisation at all.
// (task k1749kj2h8vh5z1zq0rkbkn1jh8m3yxn)
//
// WHY. `githubRepoMapping:add` used to store a master write (the fleet seat)
// unstamped, while `githubRepoMapping:getRoute` reads as a member of the operator
// org (the verified actor's organisation) and does not own an unstamped row to a
// member: the row it had just written answered `absent`. `add` now stamps the
// operator org's permanent ID on a master write; this stamps the rows written
// before that change.
//
// WHAT. Rows with NEITHER `orgId` NOR `clerkOrgId` get `clerkOrgId` = the ID of
// the one active operator organisation (derived from client_org_mapping, never
// typed). `orgId` (the slug) is left unset on purpose: it subjects a row to the
// owner-binding proof (mappingIsProven) that a fleet row is exempt from, so
// writing it would stop a row routing webhooks. A row that names any
// organisation is never read as a candidate, never restamped.
//
// SHAPE. DRY RUN BY DEFAULT (`dryRun` omitted = true): `listed` is the inventory
// of the unstamped rows (_id, repo, orchestrator, reviewer, active), read BEFORE
// any write; `changed` is the rows written (empty on a dry run). Idempotent: a
// second run lists nothing. Refuses (writes nothing) unless exactly one active
// operator organisation with a permanent ID exists, and refuses a table larger
// than the read cap rather than stamping from a truncated read.
//
// BESIDE stampFleetRepoMappings.ts. That one stamps the `orgId` SLUG, which
// subjects the row to the owner-binding proof (`mappingIsProven`: an org-owned row
// routes only while its repo owner has an active binding to that org), so it can
// stop webhook routing for an unbound GitHub owner. This one stamps `clerkOrgId`
// ONLY, the shape of the rows that already route in prod (a fleet row, no `orgId`,
// is exempt from that proof), so no row can lose routing by being stamped here.
//
// REVERSIBLE. `changed` names each row; the prior state is "no stamp", restored by
// clearing `clerkOrgId` on exactly those _ids.
//
// OPERATING (internal — `convex run`, deployment admin credential; not reachable
// from any client, hence no per-caller auth check):
//   migrations/repoMappingOrgStamp:run '{}'                  dry run, lists the rows
//   migrations/repoMappingOrgStamp:run '{"dryRun":false}'    after reading the list
// NOT RUN AGAINST ANY DEPLOYMENT BY ITS AUTHOR.
// ─────────────────────────────────────────────────────────────────────────────

import { ConvexError, v } from "convex/values";
import { internalMutation } from "../_generated/server";
import { findOperatorOrg } from "../lib/operatorOrg";

const READ_CAP = 5000;

// returns-projection: an inventory view of the rows to be stamped, not the stored document
const rowView = v.object({
	_id: v.id("githubRepoMapping"),
	repo: v.string(),
	orchestrator: v.optional(v.string()),
	reviewer: v.optional(v.string()),
	active: v.boolean(),
});

export const run = internalMutation({
	args: { dryRun: v.optional(v.boolean()) },
	returns: v.object({
		dryRun: v.boolean(),
		clerkOrgId: v.string(),
		listed: v.array(rowView),
		changed: v.array(rowView),
	}),
	handler: async (ctx, args) => {
		const dryRun = args.dryRun ?? true;
		const operator = await findOperatorOrg(ctx.db);
		if (operator.kind !== "one" || operator.clerkOrgId === undefined) {
			throw new ConvexError(
				`repoMappingOrgStamp: refused — exactly one active operator organisation with a permanent ID is required, found ${operator.kind}; nothing was written`,
			);
		}
		const clerkOrgId = operator.clerkOrgId;
		// read-bound: the rows naming no `orgId` (by_org equality on undefined, as
		// stampFleetRepoMappings does), capped; a read over the cap is refused, never
		// judged from a truncated read. `clerkOrgId` has no index, so the rows that
		// already carry it are dropped from this bounded set.
		const rows = await ctx.db
			.query("githubRepoMapping")
			.withIndex("by_org", (q) => q.eq("orgId", undefined))
			.take(READ_CAP + 1);
		if (rows.length > READ_CAP) {
			throw new ConvexError(
				`repoMappingOrgStamp: refused — more than ${READ_CAP} githubRepoMapping rows name no orgId; nothing was written`,
			);
		}
		const listed = rows
			.filter((r) => r.clerkOrgId === undefined)
			.map((r) => ({
				_id: r._id,
				repo: r.repo,
				...(r.orchestrator !== undefined ? { orchestrator: r.orchestrator } : {}),
				...(r.reviewer !== undefined ? { reviewer: r.reviewer } : {}),
				active: r.active,
			}));
		if (dryRun) return { dryRun, clerkOrgId, listed, changed: [] };
		for (const row of listed) {
			await ctx.db.patch(row._id, { clerkOrgId });
		}
		return { dryRun, clerkOrgId, listed, changed: listed };
	},
});
