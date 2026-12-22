// profileIdNormalisation — rewrites `profiles.orchestratorId` / `instanceId`
// stored before every writer normalised them (task k172nktkz9mfexgjs6h1xqp4yx8mkksp).
//
// Deploy order:
//   1. deploy the schema and the code. Every profiles write now stores the
//      normalised form. Readers try the typed value too and the seat-sender check
//      still reads the whole table, because the marker below is absent.
//   2. migrations/profileIdNormalisation:inventory {}   read-only.
//   3. migrations/profileIdNormalisation:backfill {}    DRY RUN (the default).
//   4. migrations/profileIdNormalisation:backfill {"dryRun": false}
//      one page per call; pass {"cursor": <continueCursor>} until isDone.
//   5. inventory again: both un-normalised counts must be 0.
//   6. migrations/profileIdNormalisation:markComplete {}  writes the marker; it
//      refuses while the inventory is not zero.
//   ROLLBACK  migrations/profileIdNormalisation:revert {} removes the marker
//      FIRST, then restores the recorded originals, `numItems` per call until
//      isDone. Run it before rolling the code back to a version that predates the
//      marker.
//
// No profile row is ever merged or deleted. Internal: reachable only with the
// deployment admin credential. Ids and counts only (plus the normalised value of
// a collision).

import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import {
	type DatabaseReader,
	internalMutation,
	internalQuery,
} from "../_generated/server";
import { canonicalProfileId } from "../lib/profileIds";

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;
/** The most profiles the whole-table inventory reads; above it, it refuses to judge. */
const INVENTORY_CAP = 4000;
const COLUMNS = ["orchestratorId", "instanceId"] as const;
type Column = (typeof COLUMNS)[number];

const columnValidator = v.union(
	v.literal("orchestratorId"),
	v.literal("instanceId"),
);

function pageSize(raw: number | undefined): number {
	const numItems = raw ?? DEFAULT_PAGE_SIZE;
	if (!Number.isInteger(numItems) || numItems < 1 || numItems > MAX_PAGE_SIZE) {
		throw new ConvexError(
			`BAD_ARGS: numItems = ${numItems} is out of expected range 1-${MAX_PAGE_SIZE}.`,
		);
	}
	return numItems;
}

/** The columns of a row whose stored value is not the normalised one. */
function changesOf(row: Doc<"profiles">): Partial<Record<Column, string>> {
	const changes: Partial<Record<Column, string>> = {};
	for (const column of COLUMNS) {
		const value = row[column];
		if (value === undefined) continue;
		const canonical = canonicalProfileId(value);
		if (canonical !== value) changes[column] = canonical;
	}
	return changes;
}

async function scanProfiles(db: DatabaseReader) {
	const rows = await db.query("profiles").take(INVENTORY_CAP + 1);
	if (rows.length > INVENTORY_CAP) {
		throw new ConvexError(
			`COULD_NOT_JUDGE: more than ${INVENTORY_CAP} profiles; the inventory reads them in one call.`,
		);
	}
	const counts: Record<Column, number> = { orchestratorId: 0, instanceId: 0 };
	const unnormalisedIds: Id<"profiles">[] = [];
	for (const row of rows) {
		const changed = Object.keys(changesOf(row)) as Column[];
		for (const column of changed) counts[column]++;
		if (changed.length > 0) unnormalisedIds.push(row._id);
	}
	// Rows that BECOME equal: one normalised value held under 2+ stored spellings.
	const collisions: Array<{
		column: Column;
		value: string;
		profileIds: Id<"profiles">[];
	}> = [];
	for (const column of COLUMNS) {
		const groups = new Map<
			string,
			{ spellings: Set<string>; profileIds: Id<"profiles">[] }
		>();
		for (const row of rows) {
			const value = row[column];
			if (value === undefined) continue;
			const key = canonicalProfileId(value);
			const group = groups.get(key) ?? {
				spellings: new Set<string>(),
				profileIds: [],
			};
			group.spellings.add(value);
			group.profileIds.push(row._id);
			groups.set(key, group);
		}
		for (const [value, group] of groups) {
			if (group.spellings.size > 1) {
				collisions.push({ column, value, profileIds: group.profileIds });
			}
		}
	}
	return { total: rows.length, counts, unnormalisedIds, collisions };
}

export const inventory = internalQuery({
	args: {},
	returns: v.object({
		total: v.number(),
		unnormalisedOrchestratorId: v.number(),
		unnormalisedInstanceId: v.number(),
		unnormalisedIds: v.array(v.id("profiles")),
		collisions: v.array(
			v.object({
				column: columnValidator,
				value: v.string(),
				profileIds: v.array(v.id("profiles")),
			}),
		),
	}),
	handler: async (ctx) => {
		const scan = await scanProfiles(ctx.db);
		return {
			total: scan.total,
			unnormalisedOrchestratorId: scan.counts.orchestratorId,
			unnormalisedInstanceId: scan.counts.instanceId,
			unnormalisedIds: scan.unnormalisedIds,
			collisions: scan.collisions,
		};
	},
});

export const backfill = internalMutation({
	args: {
		cursor: v.optional(v.union(v.string(), v.null())),
		numItems: v.optional(v.number()),
		dryRun: v.optional(v.boolean()),
	},
	returns: v.object({
		dryRun: v.boolean(),
		examined: v.number(),
		alreadyDone: v.number(),
		toWrite: v.number(),
		written: v.number(),
		ids: v.array(v.id("profiles")),
		isDone: v.boolean(),
		continueCursor: v.string(),
	}),
	handler: async (ctx, args) => {
		const dryRun = args.dryRun !== false;
		const page = await ctx.db.query("profiles").paginate({
			numItems: pageSize(args.numItems),
			cursor: args.cursor ?? null,
		});
		const ids: Id<"profiles">[] = [];
		let written = 0;
		for (const row of page.page) {
			const changes = changesOf(row);
			if (Object.keys(changes).length === 0) continue;
			ids.push(row._id);
			if (dryRun) continue;
			const record = await ctx.db
				.query("profile_id_normalisation_originals")
				.withIndex("by_profile", (q) => q.eq("profileId", row._id))
				.first();
			// The FIRST original recorded for a column is the one a revert restores.
			const recorded = {
				...(changes.orchestratorId !== undefined
					? {
							orchestratorIdBefore:
								record?.orchestratorIdBefore ?? row.orchestratorId,
							orchestratorIdAfter: changes.orchestratorId,
						}
					: {}),
				...(changes.instanceId !== undefined
					? {
							instanceIdBefore: record?.instanceIdBefore ?? row.instanceId,
							instanceIdAfter: changes.instanceId,
						}
					: {}),
			};
			if (record === null) {
				await ctx.db.insert("profile_id_normalisation_originals", {
					profileId: row._id,
					...recorded,
				});
			} else {
				await ctx.db.patch(
					"profile_id_normalisation_originals",
					record._id,
					recorded,
				);
			}
			await ctx.db.patch("profiles", row._id, changes);
			written++;
		}
		return {
			dryRun,
			examined: page.page.length,
			alreadyDone: page.page.length - ids.length,
			toWrite: ids.length,
			written,
			ids,
			isDone: page.isDone,
			continueCursor: page.continueCursor,
		};
	},
});

export const markComplete = internalMutation({
	args: {},
	returns: v.object({ marked: v.boolean() }),
	handler: async (ctx) => {
		const scan = await scanProfiles(ctx.db);
		if (scan.unnormalisedIds.length > 0) {
			throw new ConvexError(
				`NOT_NORMALISED: ${scan.unnormalisedIds.length} profile row(s) still hold an un-normalised id; run backfill with {"dryRun": false} first.`,
			);
		}
		const existing = await ctx.db
			.query("profile_id_normalisation_marker")
			.first();
		if (existing !== null) return { marked: false };
		await ctx.db.insert("profile_id_normalisation_marker", {
			completedAt: Date.now(),
		});
		return { marked: true };
	},
});

export const revert = internalMutation({
	args: { numItems: v.optional(v.number()) },
	returns: v.object({
		markerRemoved: v.boolean(),
		restored: v.number(),
		// Rows holding a value written after the backfill: that column is left.
		skippedIds: v.array(v.id("profiles")),
		isDone: v.boolean(),
	}),
	handler: async (ctx, args) => {
		const limit = pageSize(args.numItems);
		let markerRemoved = false;
		for (const marker of await ctx.db
			.query("profile_id_normalisation_marker")
			.take(10)) {
			await ctx.db.delete("profile_id_normalisation_marker", marker._id);
			markerRemoved = true;
		}
		const records = await ctx.db
			.query("profile_id_normalisation_originals")
			.take(limit);
		let restored = 0;
		const skippedIds: Id<"profiles">[] = [];
		for (const record of records) {
			const row = await ctx.db.get("profiles", record.profileId);
			const patch: Partial<Record<Column, string>> = {};
			let skipped = row === null;
			for (const column of COLUMNS) {
				const before = record[`${column}Before`];
				if (before === undefined || row === null) continue;
				if (row[column] === record[`${column}After`]) patch[column] = before;
				else skipped = true;
			}
			if (Object.keys(patch).length > 0) {
				await ctx.db.patch("profiles", record.profileId, patch);
				restored++;
			}
			if (skipped) skippedIds.push(record.profileId);
			await ctx.db.delete("profile_id_normalisation_originals", record._id);
		}
		return {
			markerRemoved,
			restored,
			skippedIds,
			isDone: records.length < limit,
		};
	},
});
