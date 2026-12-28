// The memory tenant predicate (module M10a): a memory row belongs to an
// organisation by its permanent Clerk org ID (`memories.clerkOrgId`), judged by
// @vantageos/cloud-identity (`sameOrg`). The namespace `team/<slug>` carries a
// renamable LABEL: it names where a row is filed, never whose it is.
//
//   master                -> every row (the fleet service account / operator admin).
//   org member            -> only rows stamped with the member's own org ID.
//   unstamped row         -> no client org (nothing is guessed; the backfill
//                            migration stamps it).
//   no resolved org       -> nothing.

import { hasFleetRead, sameOrg } from "@vantageos/cloud-identity";
import { ConvexError, v } from "convex/values";
import type {
	DatabaseReader,
	MutationCtx,
	QueryCtx,
} from "../_generated/server";
import type { OrgScope } from "./auth";
import { lookupOrgMapping } from "./authOrgMapping";
import { memberActorOf } from "./humanActor";
import { operatorClerkOrgId } from "./operatorOrg";
import {
	clerkOrgIdForSlug,
	ORG_ID_COLUMNS,
	requireOrgStamp,
} from "./orgClerkId";

/** The org label of a `team/<label>[/...]` namespace, or null for any other namespace. */
export function teamLabelOfNamespace(namespace: string): string | null {
	if (!namespace.startsWith("team/")) return null;
	const label = namespace.slice("team/".length).split("/")[0];
	return label === undefined || label === "" ? null : label;
}

/**
 * The part of a resolved scope a per-row rule reads, as an action hands it to an
 * internal function. Built from the VERIFIED principal only (`rowReaderOf`);
 * no public door declares it.
 */
export const rowReaderValidator = v.object({
	isMaster: v.boolean(),
	fleetWide: v.boolean(),
	masterSource: v.optional(
		v.union(
			v.literal("service-account"),
			v.literal("internal"),
			v.literal("operator-admin"),
		),
	),
	orgClerkId: v.optional(v.string()),
});

export type RowReader = Pick<
	OrgScope,
	"isMaster" | "fleetWide" | "masterSource" | "orgClerkId"
>;

export function rowReaderOf(scope: RowReader): RowReader {
	return {
		isMaster: scope.isMaster,
		fleetWide: scope.fleetWide,
		...(scope.masterSource === undefined
			? {}
			: { masterSource: scope.masterSource }),
		...(scope.orgClerkId === undefined ? {} : { orgClerkId: scope.orgClerkId }),
	};
}

/**
 * May this scope see / act on this memory row? The org compare is the package's
 * `sameOrg`, by org ID only: a label match never grants, and a row or scope
 * without an ID never matches.
 *
 * The fleet pass is the package's `hasFleetRead`.
 */
export function memoryVisibleToScope(
	scope: Pick<
		OrgScope,
		"isMaster" | "fleetWide" | "masterSource" | "orgClerkId"
	>,
	row: { clerkOrgId?: string },
): boolean {
	if (hasFleetRead(scope)) return true;
	return sameOrg({ id: row.clerkOrgId }, { id: scope.orgClerkId });
}

/**
 * The operator organisation's own callers keep their read of a row with no
 * organisation ID, at the search, bundle and profile doors (ruling D3). The
 * operator is decided by ID; a row carrying any ID is left to its table's rule.
 */
export async function operatorReadsRowWithoutOrg(
	db: DatabaseReader,
	reader: RowReader,
): Promise<(row: { clerkOrgId?: string }) => boolean> {
	const isOperator = sameOrg(
		{ id: reader.orgClerkId },
		{ id: await operatorClerkOrgId(db) },
	);
	return (row) => isOperator && row.clerkOrgId === undefined;
}

/**
 * The org ID to stamp on a master-written row (service account, operator
 * admin): the ID of the org a `team/<label>` namespace names. The label is either
 * the org's permanent ID (`team/<orgId>`, the form an organisation owns by ID) or
 * its current slug (the legacy alias); a WRITE-TIME stamp, never a grant.
 * Undefined for a non-team namespace (a fleet row) and for a label no mapping
 * with a filled ID holds.
 */
export async function stampOfNamespace(
	ctx: QueryCtx | MutationCtx,
	namespace: string,
): Promise<string | undefined> {
	const label = teamLabelOfNamespace(namespace);
	if (label === null) return undefined;
	const byId = await lookupOrgMapping(ctx, { clerkOrgId: label });
	if (byId?.clerkOrgId !== undefined) return byId.clerkOrgId;
	return await clerkOrgIdForSlug(ctx, label);
}

/**
 * The tenant stamp of a row a memory-table door is about to write (memories and
 * episodes are the same table, so the same stamp): a member's row carries its
 * own permanent org ID (a member with none could never read the row back and is
 * refused); the master's row carries the ID of the org its team namespace names,
 * and is refused when that organisation has none.
 *
 * The master/member split is the package's `hasFleetRead`.
 */
export async function memoryStampForWrite(
	ctx: QueryCtx | MutationCtx,
	scope: Pick<
		OrgScope,
		"isMaster" | "fleetWide" | "masterSource" | "orgClerkId" | "orgSlug"
	>,
	namespace: string,
	door: string,
): Promise<string | undefined> {
	if (hasFleetRead(scope)) {
		// A team namespace names its org; any other namespace is the fleet's own, and
		// a fleet-master row carries the operator organisation's ID (never unstamped).
		const named = (await stampOfNamespace(ctx, namespace)) || undefined;
		const label = teamLabelOfNamespace(namespace);
		// A known organisation with no ID: the operator's would file its row as the
		// fleet's, so nothing is written (as the ingest and import doors do).
		if (
			named === undefined &&
			label !== null &&
			(await lookupOrgMapping(ctx, label))
		) {
			requireOrgStamp(ORG_ID_COLUMNS, label, undefined, door);
		}
		return named ?? (await operatorClerkOrgId(ctx.db));
	}
	if (scope.orgClerkId === undefined) {
		throw new ConvexError(
			`RBAC_DENIED: caller's organisation has no permanent org ID to stamp a memory with — ${JSON.stringify({ reason: "org-id-missing", door, orgSlug: scope.orgSlug })}`,
		);
	}
	return scope.orgClerkId;
}

/**
 * The author a memory-table door records. `masterSupplies` is true for the caller
 * that authenticates a SEAT and states its label (the MCP-bound service account):
 * it must name one, and none is invented. Every other caller is a person,
 * recorded as its verified subject (`user:<subject>`): it may omit the author (the
 * MCP forwards none for a person) or spell its own, and a claimed other author is
 * refused before anything is written.
 */
export function memoryAuthorOf(
	scope: OrgScope,
	claimed: string | undefined,
	door: string,
	masterSupplies: boolean,
): string {
	if (masterSupplies) {
		if (claimed === undefined) {
			throw new ConvexError(
				`RBAC_DENIED: the service account must name the author of the seat it authenticated — ${JSON.stringify({ reason: "author-required", door, orgSlug: scope.orgSlug })}`,
			);
		}
		return claimed;
	}
	const own = memberActorOf(scope);
	if (claimed !== undefined && claimed !== own) {
		throw new ConvexError(
			`RBAC_DENIED: the author of a memory is the verified caller — ${JSON.stringify({ reason: "author-not-caller", door, orgSlug: scope.orgSlug })}`,
		);
	}
	return own;
}

/**
 * The author BY ID a memory-table door stores beside the `createdBy` label (task
 * k170t9bg650dyw6hxjj627p9fx8hhpeq). Two sources, both verified, never a typed name:
 *   - the agent the transport proved for a seat or a fleet station (`verifiedAgentId`,
 *     already judged by `seatAgentIdOf`), and
 *   - a person: `createdBy` IS the verified subject ("user:<subject>", forced equal to
 *     the verified caller by `memoryAuthorOf`) when the caller is not the label-supplying
 *     service account.
 * A label the service account supplied without a proof is NOT an identity: no ID is stored,
 * and the row is erasable by an organisation admin only.
 */
export function memoryAuthorIdOf(
	createdBy: string,
	verifiedAgentId: string | undefined,
	masterSupplies: boolean,
): string | undefined {
	if (verifiedAgentId !== undefined) return verifiedAgentId;
	return masterSupplies ? undefined : createdBy;
}
