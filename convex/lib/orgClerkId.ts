// The permanent Clerk org id (org_...) to stamp on a NEW row next to the slug
// the write already derived. Pi ruling (d), task k174d95s5qqy8t2r5rdrz3pr3d8fqv82:
// an organisation is identified by its permanent Clerk org id, never by its slug
// (a label that can be renamed). The slug stays display-only.
//
// This is a WRITE-TIME STAMP, not an authorization: the caller was already
// resolved BY ID (withOrgScope reads the verified `org_id` claim and refuses on
// a miss, with no label fallback), and the slug passed here is that resolved
// org's CURRENT label, or the slug of a row the write already owns. It reads the
// same mapping row the caller was resolved through, so it answers that org's ID.
//
// It does NOT call the package's `resolveOrgIdForLabelBackfillOnly`: that
// derivation is reserved to the one-off backfill (M4 ruling 3). Stamping every
// write from the scope's own `orgClerkId` instead of a slug read is the
// follow-up that retires this helper.
//
// A row that carries an organisation's slug or label also carries its permanent
// ID, or the write is refused (task k1768vhaqbsf7kvtb4z8xhx6818hg19t). The ID is
// resolved by the caller (its scope, its parent row, or `clerkOrgIdForSlug`);
// `requireOrgStamp` and `orgStampOrNull` only pair the two, and read nothing:
// both columns, neither slug, or a refusal (null for a cron, a walk or a
// migration, which skip the row). A row with neither is a fleet row and stays
// allowed. An absent id is never invented.
//
// `clerkOrgIdForSlug` is the bare lookup: it answers `undefined` for an
// organisation with no known permanent ID, so it is never written beside a slug
// without one of the two helpers.

import { ConvexError } from "convex/values";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { lookupOrgMapping } from "./authOrgMapping";

export const CLERK_ORG_ID_PATTERN = /^org_[A-Za-z0-9]+$/;

export async function clerkOrgIdForSlug(
	ctx: QueryCtx | MutationCtx,
	slug: string | null | undefined,
): Promise<string | undefined> {
	if (slug === null || slug === undefined || slug === "") return undefined;
	const mapping = await lookupOrgMapping(ctx, slug);
	return mapping?.clerkOrgId ?? undefined;
}

/** The (slug column, permanent ID column) pairs tenant tables use. */
export const ORG_ID_COLUMNS = { slug: "orgId", id: "clerkOrgId" } as const;
export const TENANT_ID_COLUMNS = {
	slug: "tenantId",
	id: "tenantOrgId",
} as const;
export const CLERK_SLUG_COLUMNS = {
	slug: "clerkOrgSlug",
	id: "clerkOrgId",
} as const;
export const ORG_SLUG_COLUMNS = { slug: "orgSlug", id: "clerkOrgId" } as const;

type Columns<S extends string, I extends string> = { slug: S; id: I };

/** Both columns. */
export type FullOrgStamp<S extends string, I extends string> = Record<
	S,
	string
> &
	Record<I, string>;

/**
 * Both columns, or no slug at all (the ID alone when it was already known, else
 * neither key, so a patch never clears a stored stamp).
 */
export type OrgStamp<S extends string, I extends string> =
	| FullOrgStamp<S, I>
	| (Partial<Record<S, undefined>> & Partial<Record<I, string>>);

/** The stamp, or null when the slug has no known permanent ID. */
export function orgStampOrNull<S extends string, I extends string>(
	cols: Columns<S, I>,
	slug: string | null | undefined,
	id: string | undefined,
): OrgStamp<S, I> | null {
	if (slug === null || slug === undefined) {
		const idOnly = id === undefined ? {} : { [cols.id]: id };
		return idOnly as OrgStamp<S, I>;
	}
	if (id === undefined) return null;
	return { [cols.slug]: slug, [cols.id]: id } as FullOrgStamp<S, I>;
}

/**
 * The stamp, or `ORG_MAPPING_NOT_FOUND` naming the door: no permanent ID is known
 * for this organisation (no mapping holds the slug, or its mapping has no ID).
 */
export function requireOrgStamp<S extends string, I extends string>(
	cols: Columns<S, I>,
	slug: string,
	id: string | undefined,
	door: string,
): FullOrgStamp<S, I>;
export function requireOrgStamp<S extends string, I extends string>(
	cols: Columns<S, I>,
	slug: string | null | undefined,
	id: string | undefined,
	door: string,
): OrgStamp<S, I>;
export function requireOrgStamp<S extends string, I extends string>(
	cols: Columns<S, I>,
	slug: string | null | undefined,
	id: string | undefined,
	door: string,
): OrgStamp<S, I> {
	const stamp = orgStampOrNull(cols, slug, id);
	if (stamp !== null) return stamp;
	throw new ConvexError(
		`ORG_MAPPING_NOT_FOUND: no permanent ID is known for organisation "${slug}", so no row naming it is written — ${JSON.stringify({ orgSlug: slug, door })}`,
	);
}

/**
 * The stamp of an imported row whose `orgId` is its namespace's segment, decided
 * from what the import door read. A known organisation gets both columns, or is
 * refused without an ID. A segment naming none is written as the name alone ONLY
 * where no operator organisation exists (self-host); otherwise `ORG_NOT_FOUND`.
 */
export function namespaceOrgStamp(
	segment: string | undefined,
	read: { id: string | undefined; known: boolean; selfHost: boolean },
	door: string,
):
	| FullOrgStamp<"orgId", "clerkOrgId">
	| { orgId?: string; clerkOrgId?: undefined } {
	if (segment === undefined) return {};
	if (read.id === undefined && !read.known) {
		if (read.selfHost) return { orgId: segment };
		throw new ConvexError(
			`ORG_NOT_FOUND: namespace segment "${segment}" names no organisation — ${JSON.stringify({ orgSlug: segment, door })}`,
		);
	}
	return requireOrgStamp(ORG_ID_COLUMNS, segment, read.id, door);
}
