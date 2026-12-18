// clerkOrgIdCoverage — COUNT and BACKFILL of the permanent org ID (`clerkOrgId`) on the
// two tables the slug-class refusal makes load-bearing: oauth_scope_profiles (a mint from
// a profile without an ID is refused) and tasks (a task without an ID is refused at the
// verified-org gate). Task k1783fk8r6p795x9fxrzyt9evd8hcxm7. Run, deployed and read back
// BEFORE the refusal ships, so the refusal does not lock out rows that only lack a
// backfill.
//
// Two internal functions, both caller-walked and cursor-paginated (one page per call,
// bounded reads AND writes), reachable only with the deployment admin credential, so no
// per-caller auth check exists here by design:
//
//   count     read-only. Per page: { table, examined, withId, withoutId, done, cursor }.
//             COUNTS ONLY: no row content, no label, no id leaves it.
//   backfill  DRY RUN BY DEFAULT. For each row without clerkOrgId, the org's slug is
//             looked up in client_org_mapping (backfill_org_clerk_id's `resolveSlug`, the
//             package's backfill-only resolver); the row is filled ONLY when the slug names
//             EXACTLY ONE mapping row, that row is ACTIVE, and it carries a clerkOrgId.
//             Anything else is never guessed: the row is left untouched and reported by
//             `_id` only, with a reason count:
//               absentSlug           no mapping row carries the slug;
//               ambiguousSlug        more than one mapping row carries it;
//               inactiveMapping      the one mapping row is inactive;
//               mappingHasNoClerkId  the one mapping row has no clerkOrgId yet;
//               mappingRecordInvalid the one mapping row is not well formed;
//               mappingNewerThanRow  the one mapping row was created AFTER the row (by
//                                    `_creationTime`): the slug changed hands, and the
//                                    current holder is not the org that stamped the row.
//             A row with NO slug is counted `noSlug` and left alone (nothing to resolve
//             from; an org is never invented). A row that already has a clerkOrgId is
//             counted `alreadyFilled` and is never written, even when its ID disagrees
//             with its slug. Idempotent: a second run fills 0.
//
// `unresolvedIds` is capped PER PAGE (`unresolvedIdCap`, default 50); `unresolved` and
// `unresolvedByReason` are never capped.
//
//   count:    bash .claude/scripts/convex-prod.sh run migrations/clerkOrgIdCoverage:count '{"table":"tasks"}'
//             -> repeat with {"cursor": <cursor>} until done is true; sum the pages.
//   backfill: same walk with migrations/clerkOrgIdCoverage:backfill; pass "dryRun": false to write.

import { ConvexError, type Infer, v } from "convex/values";
import { internal } from "../_generated/api";
import {
	internalAction,
	internalMutation,
	internalQuery,
	type MutationCtx,
} from "../_generated/server";
import {
	beginPage,
	driveRun,
	type PageState,
	pageResultValidator,
	recordPage,
	startArgs,
	startOrResume,
	startResultValidator,
} from "../lib/migrationRun";
import {
	indexBySlug,
	loadMappingRows,
	resolveSlugForRow,
} from "./backfill_org_clerk_id";

const tableValidator = v.union(
	v.literal("oauth_scope_profiles"),
	v.literal("tasks"),
);
type CoverageTable = "oauth_scope_profiles" | "tasks";

// table -> the slug column it stores (the id column is `clerkOrgId` on both).
const SLUG_FIELD: Record<CoverageTable, "clerkOrgSlug" | "orgId"> = {
	oauth_scope_profiles: "clerkOrgSlug",
	tasks: "orgId",
};

const DEFAULT_PAGE_SIZE: Record<CoverageTable, number> = {
	oauth_scope_profiles: 100,
	tasks: 50,
};
const MAX_PAGE_SIZE = 200;
const DEFAULT_UNRESOLVED_ID_CAP = 50;
const MAX_UNRESOLVED_ID_CAP = 500;

type PageRow = {
	_id: string;
	clerkOrgId?: string;
	clerkOrgSlug?: string;
	orgId?: string;
	_creationTime: number;
};

function assertPageSize(fn: string, pageSize: number): void {
	if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
		throw new ConvexError(
			`${fn}: pageSize = ${pageSize} is out of expected range 1-${MAX_PAGE_SIZE}.`,
		);
	}
}

const hasId = (row: PageRow): boolean =>
	typeof row.clerkOrgId === "string" && row.clerkOrgId !== "";

export const count = internalQuery({
	args: {
		table: tableValidator,
		cursor: v.optional(v.union(v.string(), v.null())),
		pageSize: v.optional(v.number()),
	},
	returns: v.object({
		table: tableValidator,
		examined: v.number(),
		withId: v.number(),
		withoutId: v.number(),
		done: v.boolean(),
		cursor: v.union(v.string(), v.null()),
	}),
	handler: async (ctx, args) => {
		const pageSize = args.pageSize ?? DEFAULT_PAGE_SIZE[args.table];
		assertPageSize("clerkOrgIdCoverage:count", pageSize);
		const page = await ctx.db
			.query(args.table)
			.paginate({ cursor: args.cursor ?? null, numItems: pageSize });
		let withId = 0;
		let withoutId = 0;
		for (const row of page.page as PageRow[]) {
			if (hasId(row)) withId++;
			else withoutId++;
		}
		return {
			table: args.table,
			examined: withId + withoutId,
			withId,
			withoutId,
			done: page.isDone,
			cursor: page.isDone ? null : page.continueCursor,
		};
	},
});

type Unresolved =
	| "absentSlug"
	| "ambiguousSlug"
	| "inactiveMapping"
	| "mappingHasNoClerkId"
	| "mappingRecordInvalid"
	| "mappingNewerThanRow";
const REASON_NAME = {
	orgUnmapped: "absentSlug",
	ambiguousMapping: "ambiguousSlug",
	mappingHasNoClerkId: "mappingHasNoClerkId",
	mappingRecordInvalid: "mappingRecordInvalid",
	inactiveMapping: "inactiveMapping",
	mappingNewerThanRow: "mappingNewerThanRow",
} as const satisfies Record<string, Unresolved>;
type Resolution =
	| { kind: "id"; clerkOrgId: string }
	| { kind: "unresolved"; reason: Unresolved };

const backfillResultValidator = v.object({
	table: tableValidator,
	dryRun: v.boolean(),
	examined: v.number(),
	alreadyFilled: v.number(),
	noSlug: v.number(),
	toFill: v.number(),
	filled: v.number(),
	unresolved: v.number(),
	unresolvedByReason: v.object({
		absentSlug: v.number(),
		ambiguousSlug: v.number(),
		inactiveMapping: v.number(),
		mappingHasNoClerkId: v.number(),
		mappingRecordInvalid: v.number(),
		mappingNewerThanRow: v.number(),
	}),
	unresolvedIds: v.array(v.string()),
	done: v.boolean(),
	cursor: v.union(v.string(), v.null()),
});
type BackfillResult = Infer<typeof backfillResultValidator>;

// One page of one table: the whole of what `backfill` does. Shared by the caller-walked
// `backfill` and the tracked `page`, so the two cannot decide differently.
async function backfillPage(
	ctx: MutationCtx,
	args: {
		table: CoverageTable;
		dryRun: boolean;
		cursor: string | null;
		pageSize: number;
		unresolvedIdCap: number;
	},
): Promise<BackfillResult> {
	const { dryRun, pageSize } = args;
	assertPageSize("clerkOrgIdCoverage:backfill", pageSize);
	const cap = args.unresolvedIdCap;
	if (!Number.isInteger(cap) || cap < 0 || cap > MAX_UNRESOLVED_ID_CAP) {
		throw new ConvexError(
			`clerkOrgIdCoverage:backfill: unresolvedIdCap = ${cap} is out of expected range 0-${MAX_UNRESOLVED_ID_CAP}.`,
		);
	}
	const slugField = SLUG_FIELD[args.table];

	const page = await ctx.db
		.query(args.table)
		.paginate({ cursor: args.cursor, numItems: pageSize });

	// The mapping rows are read once per call; the slug -> ID derivation is the
	// package's backfill-only resolver, reached through backfill_org_clerk_id's
	// `resolveSlugForRow` (the guarded resolve: active requirement + AGE CHECK,
	// shared with backfill_org_clerk_id:run). This module adds only reason names.
	const mappings = indexBySlug(await loadMappingRows(ctx.db));
	const resolve = async (
		slug: string,
		rowCreationTime: number,
	): Promise<Resolution> => {
		const resolved = await resolveSlugForRow(mappings, slug, rowCreationTime);
		if (resolved.kind === "id") return resolved;
		return { kind: "unresolved", reason: REASON_NAME[resolved.reason] };
	};

	let examined = 0;
	let alreadyFilled = 0;
	let noSlug = 0;
	let toFill = 0;
	let filled = 0;
	let unresolved = 0;
	const byReason: Record<Unresolved, number> = {
		absentSlug: 0,
		ambiguousSlug: 0,
		inactiveMapping: 0,
		mappingHasNoClerkId: 0,
		mappingRecordInvalid: 0,
		mappingNewerThanRow: 0,
	};
	const unresolvedIds: string[] = [];

	for (const row of page.page as PageRow[]) {
		examined++;
		if (hasId(row)) {
			alreadyFilled++;
			continue;
		}
		const slug = row[slugField];
		if (typeof slug !== "string" || slug === "") {
			noSlug++;
			continue;
		}
		const resolution = await resolve(slug, row._creationTime);
		if (resolution.kind === "unresolved") {
			unresolved++;
			byReason[resolution.reason]++;
			if (unresolvedIds.length < cap) unresolvedIds.push(row._id);
			continue;
		}
		toFill++;
		if (!dryRun) {
			await ctx.db.patch(
				args.table,
				row._id as never,
				{
					clerkOrgId: resolution.clerkOrgId,
				} as never,
			);
			filled++;
		}
	}

	return {
		table: args.table,
		dryRun,
		examined,
		alreadyFilled,
		noSlug,
		toFill,
		filled,
		unresolved,
		unresolvedByReason: byReason,
		unresolvedIds,
		done: page.isDone,
		cursor: page.isDone ? null : page.continueCursor,
	};
}

export const backfill = internalMutation({
	args: {
		table: tableValidator,
		dryRun: v.optional(v.boolean()),
		cursor: v.optional(v.union(v.string(), v.null())),
		pageSize: v.optional(v.number()),
		unresolvedIdCap: v.optional(v.number()),
	},
	returns: backfillResultValidator,
	handler: async (ctx, args) =>
		await backfillPage(ctx, {
			table: args.table,
			dryRun: args.dryRun !== false,
			cursor: args.cursor ?? null,
			pageSize: args.pageSize ?? DEFAULT_PAGE_SIZE[args.table],
			unresolvedIdCap: args.unresolvedIdCap ?? DEFAULT_UNRESOLVED_ID_CAP,
		}),
});

// ── TRACKED RUN (convex/lib/migrationRun.ts) ────────────────────────────────────────
// The same walk, observable and resumable: the run row (table `migrationRuns`) carries
// each table's counters and cursor, written in the SAME mutation as the page's fills.
// Self-driving: `start` schedules `drive`, which pages until done.
//
//   npx convex run migrations/clerkOrgIdCoverage:start '{}'                  (dry run)
//   npx convex run migrations/clerkOrgIdCoverage:start '{"dryRun":false}'
//   npx convex run migrations/migrationRuns:status '{"runId":"<runId>"}'
//   npx convex run migrations/clerkOrgIdCoverage:start '{"resumeRunId":"<runId>"}'
//
// Counter mapping: alreadyFilled -> alreadyDone, toFill -> toWrite, filled -> written,
// unresolved -> undecidable, noSlug -> skipped.
const MIGRATION = "clerkOrgIdCoverage:backfill";
const TRACKED_TABLES = ["oauth_scope_profiles", "tasks"] as const;

export const start = internalMutation({
	args: {
		...startArgs,
		tables: v.optional(v.array(tableValidator)),
	},
	returns: startResultValidator,
	handler: async (ctx, args) => {
		const started = await startOrResume(ctx, {
			migration: MIGRATION,
			tables: args.tables ?? TRACKED_TABLES,
			maxPageSize: MAX_PAGE_SIZE,
			args,
		});
		if (args.autoDrive !== false) {
			await ctx.scheduler.runAfter(
				0,
				internal.migrations.clerkOrgIdCoverage.drive,
				{ runId: started.runId, epoch: started.epoch },
			);
		}
		return started;
	},
});

export const page = internalMutation({
	args: { runId: v.string(), epoch: v.number() },
	returns: pageResultValidator,
	handler: async (ctx, args) => {
		const begun = await beginPage(ctx, { migration: MIGRATION, ...args });
		if (begun.kind !== "page") {
			return { state: begun.kind, table: null, examined: 0 };
		}
		const { ticket } = begun;
		const table = ticket.table as CoverageTable;
		const r = await backfillPage(ctx, {
			table,
			dryRun: ticket.run.dryRun,
			cursor: ticket.cursor,
			pageSize: ticket.pageSize ?? DEFAULT_PAGE_SIZE[table],
			unresolvedIdCap: 0,
		});
		const state = await recordPage(
			ctx,
			ticket,
			{
				examined: r.examined,
				toWrite: r.toFill,
				written: r.filled,
				alreadyDone: r.alreadyFilled,
				undecidable: r.unresolved,
				skipped: r.noSlug,
			},
			{ isDone: r.done, nextCursor: r.cursor },
		);
		return { state, table, examined: r.examined };
	},
});

export const drive = internalAction({
	args: { runId: v.string(), epoch: v.number() },
	returns: v.null(),
	handler: async (ctx, args): Promise<null> =>
		await driveRun({
			step: async (): Promise<{ state: PageState }> =>
				await ctx.runMutation(
					internal.migrations.clerkOrgIdCoverage.page,
					args,
				),
			fail: async (error: string): Promise<void> => {
				await ctx.runMutation(internal.migrations.migrationRuns.fail, {
					...args,
					error,
				});
			},
			reschedule: async (): Promise<void> => {
				await ctx.scheduler.runAfter(
					0,
					internal.migrations.clerkOrgIdCoverage.drive,
					args,
				);
			},
		}),
});
