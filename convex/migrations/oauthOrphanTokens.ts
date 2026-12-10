// oauthOrphanTokens -- which clientIds hold tokens but have no oauth_clients row.
// Task k17b8c3xzzhbfd15etjc5tkvzh8e49sd.
//
// Every internal walk of oauth_access_tokens / oauth_refresh_tokens goes through
// by_clientId or by_tokenHash, so a token whose client row is gone is invisible to
// all of them. This door scans both tables (bounded, never collected) and resolves
// each row's clientId against oauth_clients by its by_clientId index, the lookup
// convex/oauth.ts uses.
//
//   migrations/oauthOrphanTokens:inventory   {"cap": <rows per table, default 2000, max 4000>}
//
// state: "clean"            both tables scanned to the end, zero orphans
//        "orphans-found"    at least one orphan (truncated or not)
//        "could-not-measure" a table was cut at the cap and no orphan was seen: NOT clean
//
// Read-only. Internal: reachable only with the deployment admin credential. Returns
// clientIds and counts only, never a token hash or any secret-bearing field.

import { ConvexError, v } from "convex/values";
import { internalQuery, type QueryCtx } from "../_generated/server";

export const DEFAULT_CAP = 2000;
export const MAX_CAP = 4000;

/** The one join: does this clientId have an oauth_clients row (revoked rows still resolve). */
export async function clientResolves(
	db: QueryCtx["db"],
	clientId: string,
): Promise<boolean> {
	const row = await db
		.query("oauth_clients")
		.withIndex("by_clientId", (q) => q.eq("clientId", clientId))
		.first();
	return row !== null;
}

type InventoryState = "clean" | "orphans-found" | "could-not-measure";

const orphanValidator = v.object({
	clientId: v.string(),
	count: v.number(),
	expired: v.number(),
	revoked: v.number(),
});

const tableValidator = v.object({
	scanned: v.number(),
	resolved: v.number(),
	orphans: v.array(orphanValidator),
	truncated: v.boolean(),
});

type TableReport = {
	scanned: number;
	resolved: number;
	orphans: {
		clientId: string;
		count: number;
		expired: number;
		revoked: number;
	}[];
	truncated: boolean;
};

type TokenRow = { clientId: string; expiresAt: number; revokedAt?: number };

async function scan(
	rows: TokenRow[],
	cap: number,
	db: QueryCtx["db"],
	now: number,
): Promise<TableReport> {
	const truncated = rows.length > cap;
	const seen = truncated ? rows.slice(0, cap) : rows;
	const verdict = new Map<string, boolean>();
	const orphans = new Map<
		string,
		{ clientId: string; count: number; expired: number; revoked: number }
	>();
	let resolved = 0;
	for (const row of seen) {
		let ok = verdict.get(row.clientId);
		if (ok === undefined) {
			ok = await clientResolves(db, row.clientId);
			verdict.set(row.clientId, ok);
		}
		if (ok) {
			resolved += 1;
			continue;
		}
		const o = orphans.get(row.clientId) ?? {
			clientId: row.clientId,
			count: 0,
			expired: 0,
			revoked: 0,
		};
		o.count += 1;
		if (row.expiresAt < now) o.expired += 1;
		if (row.revokedAt !== undefined) o.revoked += 1;
		orphans.set(row.clientId, o);
	}
	return {
		scanned: seen.length,
		resolved,
		orphans: [...orphans.values()].sort((a, b) =>
			a.clientId.localeCompare(b.clientId),
		),
		truncated,
	};
}

export const inventory = internalQuery({
	args: { cap: v.optional(v.number()) },
	returns: v.object({
		state: v.union(
			v.literal("clean"),
			v.literal("orphans-found"),
			v.literal("could-not-measure"),
		),
		cap: v.number(),
		oauth_access_tokens: tableValidator,
		oauth_refresh_tokens: tableValidator,
	}),
	handler: async (ctx, args) => {
		const cap = args.cap ?? DEFAULT_CAP;
		if (!Number.isInteger(cap) || cap < 1 || cap > MAX_CAP) {
			throw new ConvexError(
				`INVALID_CAP: cap must be an integer between 1 and ${MAX_CAP}, got ${cap}`,
			);
		}
		const now = Date.now();
		const access = await scan(
			await ctx.db.query("oauth_access_tokens").take(cap + 1),
			cap,
			ctx.db,
			now,
		);
		const refresh = await scan(
			await ctx.db.query("oauth_refresh_tokens").take(cap + 1),
			cap,
			ctx.db,
			now,
		);
		const orphaned = access.orphans.length + refresh.orphans.length > 0;
		const truncated = access.truncated || refresh.truncated;
		const state: InventoryState = orphaned
			? "orphans-found"
			: truncated
				? "could-not-measure"
				: "clean";
		return {
			state,
			cap,
			oauth_access_tokens: access,
			oauth_refresh_tokens: refresh,
		};
	},
});
