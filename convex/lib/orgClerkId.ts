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
// ID, or the write is refused (task k1768vhaqbsf7kvtb4z8xhx6818hg19t):
// `requireOrgStamp` answers both columns or throws a typed code, `orgStampOrNull`
// answers both columns or null (a cron or a migration skips the row). A row with
// neither is a fleet row and stays allowed. An absent id is never invented.
//
// `clerkOrgIdForSlug` is the bare lookup: it answers `undefined` for a mapping
// with no `clerkOrgId`, so it is never the value written beside a slug.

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

async function readStamp<S extends string, I extends string>(
	ctx: QueryCtx | MutationCtx,
	cols: Columns<S, I>,
	slug: string | null | undefined,
	known: string | undefined,
): Promise<
	| { stamp: OrgStamp<S, I>; refusal?: undefined }
	| { stamp?: undefined; refusal: "unmapped" | "no-id" }
> {
	if (slug === null || slug === undefined) {
		const idOnly = known === undefined ? {} : { [cols.id]: known };
		return { stamp: idOnly as OrgStamp<S, I> };
	}
	let id = known;
	if (id === undefined) {
		const mapping = await lookupOrgMapping(ctx, slug);
		if (mapping === null || mapping === undefined) {
			return { refusal: "unmapped" };
		}
		id = mapping.clerkOrgId;
	}
	if (id === undefined) return { refusal: "no-id" };
	return {
		stamp: { [cols.slug]: slug, [cols.id]: id } as FullOrgStamp<S, I>,
	};
}

/** The stamp, or null when the slug cannot be written with its ID. */
export async function orgStampOrNull<S extends string, I extends string>(
	ctx: QueryCtx | MutationCtx,
	cols: Columns<S, I>,
	slug: string | null | undefined,
	known?: string,
): Promise<OrgStamp<S, I> | null> {
	return (await readStamp(ctx, cols, slug, known)).stamp ?? null;
}

/**
 * The stamp, or a typed refusal naming the door: `ORG_NOT_FOUND` when no mapping
 * holds the slug, `ORG_MAPPING_NOT_FOUND` when the mapping has no permanent ID.
 */
export function requireOrgStamp<S extends string, I extends string>(
	ctx: QueryCtx | MutationCtx,
	cols: Columns<S, I>,
	slug: string,
	door: string,
	known?: string,
): Promise<FullOrgStamp<S, I>>;
export function requireOrgStamp<S extends string, I extends string>(
	ctx: QueryCtx | MutationCtx,
	cols: Columns<S, I>,
	slug: string | null | undefined,
	door: string,
	known?: string,
): Promise<OrgStamp<S, I>>;
export async function requireOrgStamp<S extends string, I extends string>(
	ctx: QueryCtx | MutationCtx,
	cols: Columns<S, I>,
	slug: string | null | undefined,
	door: string,
	known?: string,
): Promise<OrgStamp<S, I>> {
	const read = await readStamp(ctx, cols, slug, known);
	if (read.stamp !== undefined) return read.stamp;
	const code =
		read.refusal === "unmapped" ? "ORG_NOT_FOUND" : "ORG_MAPPING_NOT_FOUND";
	throw new ConvexError(
		`${code}: a row naming organisation "${slug}" needs its permanent org ID — ${JSON.stringify({ orgSlug: slug, door, reason: read.refusal })}`,
	);
}

/**
 * For a row with no slug column (a memory): refuse when the namespace's team
 * label is the slug of an organisation whose mapping has no permanent ID, as
 * that row would belong to it and carry nothing to be read back by.
 */
export async function refuseUnstampableTeamLabel(
	ctx: QueryCtx | MutationCtx,
	label: string | null,
	door: string,
): Promise<void> {
	if (label === null) return;
	const byId = await lookupOrgMapping(ctx, { clerkOrgId: label });
	if (byId?.clerkOrgId !== undefined) return;
	if (!(await lookupOrgMapping(ctx, label))) return;
	await requireOrgStamp(ctx, ORG_ID_COLUMNS, label, door);
}

/** A namespace segment that names no organisation this deployment knows. */
export type NamespaceLabel = string & { readonly __notAnOrg: true };

/**
 * The stamp of an imported row whose `orgId` is its namespace's segment. The
 * segment is an organisation's ID, its slug (stamped or refused), or names no
 * organisation at all (`project/<name>`), which is written as it is. A `team/`
 * namespace always names an organisation.
 */
export async function requireNamespaceOrgStamp(
	ctx: QueryCtx | MutationCtx,
	namespace: string,
	segment: string | undefined,
	door: string,
): Promise<
	| FullOrgStamp<"orgId", "clerkOrgId">
	| { orgId?: NamespaceLabel; clerkOrgId?: undefined }
> {
	if (segment === undefined) return {};
	const byId = await lookupOrgMapping(ctx, { clerkOrgId: segment });
	if (byId?.clerkOrgId !== undefined) {
		return { orgId: segment, clerkOrgId: byId.clerkOrgId };
	}
	const bySlug = await lookupOrgMapping(ctx, segment);
	if (!bySlug && !namespace.startsWith("team/")) {
		return { orgId: segment as NamespaceLabel };
	}
	return await requireOrgStamp(ctx, ORG_ID_COLUMNS, segment, door);
}
