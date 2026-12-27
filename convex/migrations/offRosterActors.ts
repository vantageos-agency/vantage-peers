// offRosterActors -- READ-ONLY list of the actors that missions and briefing notes name
// who are off their organisation's roster. Task k17by9rqza43p7x8bsx33k4p4h8m92s4.
//
//   migrations/offRosterActors:inventory   (read-only, one page of ONE table per call)
//       Convex allows one `paginate` per query: call it for "missions" and for
//       "briefingNotes", passing {"cursor": <continueCursor>} until isDone, and sum the
//       pages. Internal: reachable only with the deployment admin credential. Nothing is
//       written. IDs and, for "label-without-id" only, the stored label; no name is matched
//       and no body is returned.
//
//   bash .claude/scripts/convex-prod.sh run migrations/offRosterActors:inventory '{"table":"missions"}'
//
// Columns read: missions `pilotId`, `agentIds`, `createdById`; briefingNotes
// `participantIds`, `createdById`. A person ("user:<subject>") is its own ID and is never
// listed. One entry per (row, column, ID or label); `offRoster` counts the entries of the page.
//
// REASONS
//   org-unmapped         the row's permanent org ID has no single mapping row, or the row
//                        has none. One entry for the row (column "clerkOrgId"), whatever its
//                        actor columns hold.
//   agent-not-in-org     the ID names no agent row of the row's own organisation.
//   agent-not-on-roster  an agent of the org absent from the mapping's `allowedAgentIds`
//                        (no stored roster lists nobody). An open-wildcard mapping
//                        (`fleetWide`, or the legacy "*" entry) has no off-roster agent.
//                        Membership only: an inactive agent still listed is not reported.
//   label-without-id     a label whose ID column is unset. An ID array that is set but
//                        shorter than its labels is not reported: pairing them would mean
//                        matching names.

import { assertPrincipalListed, sameOrg } from "@vantageos/cloud-identity";
import { ConvexError, v } from "convex/values";
import { internalQuery } from "../_generated/server";
import { principalLookups } from "../lib/actingPrincipal";
import { lookupOrgMapping, type OrgMappingView } from "../lib/authOrgMapping";
import { isHumanActorName } from "../lib/humanActor";
import { rosterOf } from "../lib/rosterIds";

const DOOR = "migrations/offRosterActors:inventory";

const DEFAULT_PAGE_SIZE = 100;
// A briefing note carries its body (up to the 1 MiB document limit).
const BRIEFING_PAGE_SIZE = 10;
const MAX_PAGE_SIZE = 500;

const tableValidator = v.union(v.literal("missions"), v.literal("briefingNotes"));

const columnValidator = v.union(
	v.literal("clerkOrgId"),
	v.literal("pilotId"),
	v.literal("agentIds"),
	v.literal("participantIds"),
	v.literal("createdById"),
);

const reasonValidator = v.union(
	v.literal("agent-not-in-org"),
	v.literal("agent-not-on-roster"),
	v.literal("label-without-id"),
	v.literal("org-unmapped"),
);

const entryValidator = v.object({
	id: v.union(v.id("missions"), v.id("briefingNotes")),
	clerkOrgId: v.union(v.string(), v.null()),
	column: columnValidator,
	agentId: v.optional(v.string()),
	label: v.optional(v.string()),
	reason: reasonValidator,
});

type Entry = typeof entryValidator.type;

/** One actor column of one row: its stored IDs, or (unset) the labels it should carry. */
type Actor = {
	column: "pilotId" | "agentIds" | "participantIds" | "createdById";
	ids: readonly string[] | undefined;
	labels: readonly string[];
};

const one = (value: string | undefined): string[] | undefined =>
	value === undefined ? undefined : [value];

export const inventory = internalQuery({
	args: {
		table: tableValidator,
		cursor: v.optional(v.union(v.string(), v.null())),
		limit: v.optional(v.number()),
	},
	returns: v.object({
		table: tableValidator,
		examined: v.number(),
		offRoster: v.number(),
		rows: v.array(entryValidator),
		isDone: v.boolean(),
		continueCursor: v.string(),
	}),
	handler: async (ctx, args) => {
		const limit =
			args.limit ??
			(args.table === "briefingNotes" ? BRIEFING_PAGE_SIZE : DEFAULT_PAGE_SIZE);
		if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
			throw new ConvexError(
				`BAD_ARGS: offRosterActors:inventory: limit = ${limit} is out of expected range 1-${MAX_PAGE_SIZE}.`,
			);
		}
		const opts = { numItems: limit, cursor: args.cursor ?? null };

		const { agentById } = principalLookups(ctx);
		if (agentById === undefined) {
			throw new ConvexError("NO_AGENT_READER: offRosterActors:inventory cannot read agents.");
		}
		const mappings = new Map<string, OrgMappingView | null>();
		const mappingOf = async (orgId: string) => {
			let mapping = mappings.get(orgId);
			if (mapping === undefined) {
				mapping = await lookupOrgMapping(ctx, { clerkOrgId: orgId });
				mappings.set(orgId, mapping);
			}
			return mapping;
		};

		const rows: Entry[] = [];
		const judge = async (
			id: Entry["id"],
			orgId: string | undefined,
			actors: readonly Actor[],
		) => {
			const base = { id, clerkOrgId: orgId ?? null };
			const mapping = orgId === undefined ? null : await mappingOf(orgId);
			if (orgId === undefined || mapping === null) {
				rows.push({ ...base, column: "clerkOrgId", reason: "org-unmapped" });
				return;
			}
			const open =
				mapping.fleetWide === true || mapping.allowedOrchestrators.includes("*");
			const roster = rosterOf(orgId, mapping.allowedAgentIds);
			for (const { column, ids, labels } of actors) {
				if (ids === undefined) {
					for (const label of new Set(labels)) {
						if (isHumanActorName(label)) continue;
						rows.push({ ...base, column, label, reason: "label-without-id" });
					}
					continue;
				}
				for (const agentId of new Set(ids)) {
					if (isHumanActorName(agentId)) continue;
					const agent = await agentById(agentId);
					if (agent === null || !sameOrg({ id: agent.orgId ?? undefined }, { id: orgId })) {
						rows.push({ ...base, column, agentId, reason: "agent-not-in-org" });
						continue;
					}
					if (open) continue;
					// The package decides membership. Not resolveActingPrincipal: it would
					// also refuse an inactive agent or organisation, which is not "off roster".
					const listed = assertPrincipalListed(
						{ kind: "agent", principalId: agent.id, orgId },
						roster,
						{ door: DOOR },
					);
					if (!listed.ok) {
						rows.push({ ...base, column, agentId, reason: "agent-not-on-roster" });
					}
				}
			}
		};

		let page: { isDone: boolean; continueCursor: string };
		let examined: number;
		if (args.table === "missions") {
			const result = await ctx.db.query("missions").paginate(opts);
			for (const row of result.page) {
				await judge(row._id, row.clerkOrgId, [
					{ column: "pilotId", ids: one(row.pilotId), labels: [row.pilot] },
					{ column: "agentIds", ids: row.agentIds, labels: row.agents },
					{ column: "createdById", ids: one(row.createdById), labels: [row.createdBy] },
				]);
			}
			page = result;
			examined = result.page.length;
		} else {
			const result = await ctx.db.query("briefingNotes").paginate(opts);
			for (const row of result.page) {
				await judge(row._id, row.clerkOrgId, [
					{ column: "participantIds", ids: row.participantIds, labels: row.participants },
					{ column: "createdById", ids: one(row.createdById), labels: [row.createdBy] },
				]);
			}
			page = result;
			examined = result.page.length;
		}

		return {
			table: args.table,
			examined,
			offRoster: rows.length,
			rows,
			isDone: page.isDone,
			continueCursor: page.continueCursor,
		};
	},
});
