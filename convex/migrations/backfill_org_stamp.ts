// CANONICAL FLEET STAMP (RULING 4, task k174d95s5qqy8t2r5rdrz3pr3d8fqv82): the
// OPERATOR ORG, i.e. the `clerkOrgSlug` of the single ACTIVE client_org_mapping
// row with orgKind "operator", derived at run time (convex/lib/operatorOrg.ts),
// never a typed slug. FLEET_SCOPE_ORG_ID is retired. convex/migrations/
// fleetOrgStamp.ts stamps the same value by the same derivation: it is NOT
// superseded, it is consistent with this migration.
// backfill_org_stamp — stamp every row that has no tenant with its real org, or
// with the operator org when the row is fleet-owned, so the
// @vantageos/cloud-identity primitive (which refuses an unstamped target to
// everyone) can be switched on door by door.
//
// REPRESENTATION. The stamp is the org SLUG (`client_org_mapping.clerkOrgSlug`,
// the same string `withOrgScope` puts in `scope.orgSlug` and the doors compare
// with `record.orgId === scope.orgSlug`), never the mapping row's `_id`. The
// fleet stamp is the operator org's slug. Slug stamps are LABELS; moving stamps
// to stored org ids is the R-53 identity-by-ID lane, out of scope here.
// ZERO or 2+ active operator orgs: the run is REFUSED (ConvexError, fail closed).
//
// THE RULES (an org is decided ONLY from ID-linked data; a name is a label):
//   tasks            1. its mission (`missionId`): the mission's stamp, or, if
//                       the mission has none yet, rule A applied to the mission;
//                       a mission that is itself undecidable makes the task
//                       undecidable (parentUnstamped), never guessed from the
//                       task's own name;
//                    2. no mission / dangling mission -> rule A on the task.
//   messageReceipts  its message (`messageId`): the message's `tenantId`, or
//                    rule A on the message; undecidable message -> undecidable.
//   missions, messages, briefingNotes, recurringTasks
//                    rule A.
//   diary            rule A on its `orchestrator` (the owner key). R-52 stamp.
//   businessUnits    rule A on its `orchestratorId` (the owner key). R-52 stamp.
//   RULE A: the `createdBy` / `from` label resolves, under
//     normalizeOrchestratorId, to EXACTLY ONE `agents` row across ALL
//     organisations (any isActive state). That row's `orgSlug` is looked up in
//     `client_org_mapping`: an active mapping with orgKind "operator" -> the
//     operator org stamp; an active mapping otherwise -> that slug; no/inactive mapping ->
//     undecidable. Zero or 2+ agent rows -> undecidable (unknown / ambiguous).
//   Undecidable rows are LEFT UNSTAMPED and counted. Nothing else stamps them.
//
// SHAPE. Caller-walked, cursor-paginated, one page of one table per execution
// (R-31: bounded reads AND writes). Walk TABLE_ORDER. DRY RUN BY DEFAULT;
// children read their parent's rule, not its stamp, so dry run == real run.
// Idempotent: a row that already has a tenant is counted `alreadyStamped` and is
// never written.
//
//   npx convex run migrations/backfill_org_stamp:run '{"table":"missions"}'
//   -> repeat with {"cursor": <nextCursor>} until isDone, then continue with
//      `nextTable`, until nextTable is null. Pass "dryRun": false to write.
//
// Internal: reachable only with the deployment admin credential, so no
// per-caller auth check exists here by design.

import { ConvexError, getDocumentSize, type Infer, v } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { internalAction, internalMutation } from "../_generated/server";
import { normalizeOrchestratorId } from "../_helpers/normalizeOrchestratorId";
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
import { findOperatorOrg } from "../lib/operatorOrg";
import { clerkOrgIdForSlug } from "../lib/orgClerkId";

export const TABLE_ORDER = [
	"missions",
	"messages",
	"tasks",
	"messageReceipts",
	"briefingNotes",
	"recurringTasks",
	"diary",
	"businessUnits",
] as const;
export type StampTable = (typeof TABLE_ORDER)[number];

const tableValidator = v.union(
	v.literal("missions"),
	v.literal("messages"),
	v.literal("tasks"),
	v.literal("messageReceipts"),
	v.literal("briefingNotes"),
	v.literal("recurringTasks"),
	v.literal("diary"),
	v.literal("businessUnits"),
);

const DEFAULT_PAGE_SIZE: Record<StampTable, number> = {
	missions: 50,
	messages: 50,
	tasks: 50,
	messageReceipts: 100,
	briefingNotes: 20,
	recurringTasks: 100,
	diary: 100,
	businessUnits: 100,
};
const MAX_PAGE_SIZE = 500;
// Per-execution limits are 16 MiB read and 16 MiB written, and one document may
// not exceed 1 MiB. A page stops once it has read PAGE_BYTES_BUDGET (the row that
// crosses it is still examined; its cursor is the page's cursor, so no row is
// skipped), leaving the rest of the execution for the resolver, parent reads and
// the patches (which write whole documents, so written bytes <= read bytes).
const PAGE_BYTES_BUDGET = 8 * 1024 * 1024;
// A row whose estimated size after the stamp exceeds DOC_LIMIT - DOC_SAFETY_MARGIN
// is EXEMPTED and LISTED, never trimmed (Pi ruling: client content is the
// operator's call). The estimate is the UTF-8 length of JSON.stringify(row) plus
// the added fields; Convex counts a document differently (field names, ids,
// numbers), so the 64 KiB margin absorbs that difference. Dry run uses the same
// estimate, so the inventory lists these rows before any write.
// The estimate OVER-COUNTS: JSON escapes (a quote becomes two bytes, a newline
// two, a control character six) that Convex does not store (a Convex string is
// its raw UTF-8 + 2 bytes, see getDocumentSize). Such a row is listed here but
// is not necessarily over the platform limit: the per-id door `stampOne` (end of
// file) stamps it, org fields only, and lets the platform refuse if it really is
// too large.
const DOC_LIMIT_BYTES = 1024 * 1024;
const DOC_SAFETY_MARGIN_BYTES = 64 * 1024;
const STAMP_FIELDS_BYTES = 256; // orgId/tenantId + clerk org id + keys, rounded up
const utf8 = new TextEncoder();
const MAPPING_READ_CAP = 1000;
const AGENT_READ_CAP = 5000;

type Reason =
	| "unknownAgent"
	| "ambiguousAgent"
	| "orgUnmapped"
	| "parentUnstamped"
	| "noCreator";

type Verdict =
	| { kind: "org"; orgId: string }
	| { kind: "fleet" }
	| { kind: "undecidable"; reason: Reason };

type Resolver = {
	// The slug of the ONE active orgKind "operator" mapping row: the fleet stamp.
	operatorSlug: string;
	// clerkOrgSlug -> "operator" | "client", ACTIVE mappings only
	kindBySlug: Map<string, "operator" | "client">;
	// normalized name -> orgSlug of every agents row carrying it
	agentOrgsByName: Map<string, string[]>;
};

export async function loadResolver(db: DatabaseReader): Promise<Resolver> {
	const mappings = await db
		.query("client_org_mapping")
		.take(MAPPING_READ_CAP + 1);
	if (mappings.length > MAPPING_READ_CAP) {
		throw new ConvexError(
			`backfill_org_stamp: client_org_mapping holds more than ${MAPPING_READ_CAP} rows; refusing to decide from a truncated read.`,
		);
	}
	const operator = await findOperatorOrg(db);
	if (operator.kind !== "one") {
		throw new ConvexError(
			operator.kind === "overCap"
				? "backfill_org_stamp: active client_org_mapping rows exceed the read cap; refusing to derive the operator org from a truncated read."
				: operator.kind === "unreadable"
					? "backfill_org_stamp: the active client_org_mapping rows could not be read or are malformed; refusing to derive the operator org."
					: `backfill_org_stamp: expected exactly one active operator organisation (orgKind "operator"), found ${operator.kind === "none" ? 0 : operator.count}; refusing the run.`,
		);
	}
	const kindBySlug = new Map<string, "operator" | "client">();
	for (const m of mappings) {
		if (m.isActive) {
			kindBySlug.set(
				m.clerkOrgSlug,
				m.orgKind === "operator" ? "operator" : "client",
			);
		}
	}
	const agents = await db.query("agents").take(AGENT_READ_CAP + 1);
	if (agents.length > AGENT_READ_CAP) {
		throw new ConvexError(
			`backfill_org_stamp: agents holds more than ${AGENT_READ_CAP} rows; refusing to decide from a truncated read.`,
		);
	}
	const agentOrgsByName = new Map<string, string[]>();
	for (const a of agents) {
		const key = a.normalizedName ?? normalizeOrchestratorId(a.name);
		const list = agentOrgsByName.get(key) ?? [];
		list.push(a.orgSlug);
		agentOrgsByName.set(key, list);
	}
	return { operatorSlug: operator.slug, kindBySlug, agentOrgsByName };
}

// RULE A.
export function byAgent(r: Resolver, label: string | undefined): Verdict {
	if (label === undefined || label.trim() === "") {
		return { kind: "undecidable", reason: "noCreator" };
	}
	const orgs = r.agentOrgsByName.get(normalizeOrchestratorId(label));
	if (orgs === undefined || orgs.length === 0) {
		return { kind: "undecidable", reason: "unknownAgent" };
	}
	if (orgs.length > 1) {
		return { kind: "undecidable", reason: "ambiguousAgent" };
	}
	const kind = r.kindBySlug.get(orgs[0]);
	if (kind === undefined) {
		return { kind: "undecidable", reason: "orgUnmapped" };
	}
	return kind === "operator"
		? { kind: "fleet" }
		: { kind: "org", orgId: orgs[0] };
}

// A parent's existing stamp is inherited verbatim. A parent with no stamp yet is
// decided by its OWN rule (rule A), so a dry run and a real run agree whatever
// order the tables were walked in; a parent that is itself undecidable makes the
// child undecidable (parentUnstamped).
function byParent(
	r: Resolver,
	stamp: string | undefined,
	parentOwn: Verdict,
): Verdict {
	if (stamp !== undefined) {
		// allow-local-identity: offline backfill compares stored data against data; there is no caller
		return stamp === r.operatorSlug
			? { kind: "fleet" }
			: { kind: "org", orgId: stamp };
	}
	return parentOwn.kind === "undecidable"
		? { kind: "undecidable", reason: "parentUnstamped" }
		: parentOwn;
}

export const stampOf = (r: Resolver, verdict: Verdict): string | null =>
	verdict.kind === "org"
		? verdict.orgId
		: verdict.kind === "fleet"
			? r.operatorSlug
			: null;

const reasonCountsValidator = v.object({
	unknownAgent: v.number(),
	ambiguousAgent: v.number(),
	orgUnmapped: v.number(),
	parentUnstamped: v.number(),
	noCreator: v.number(),
});

const resultValidator = v.object({
	// Present only on a TRACKED call (`tracked` argument of `run`): what the page did to
	// the run row. Absent on every caller-walked call, so that shape is unchanged.
	tracked: v.optional(pageResultValidator),
	table: tableValidator,
	dryRun: v.boolean(),
	examined: v.number(),
	alreadyStamped: v.number(),
	toStampOrg: v.number(),
	toStampFleet: v.number(),
	undecidable: v.number(),
	undecidableByReason: reasonCountsValidator,
	// Row ids left unstamped on this page (bounded by pageSize).
	undecidableIds: v.array(v.string()),
	// Rows skipped because the stamp would push them past the document size
	// limit (estimate, see DOC_SAFETY_MARGIN_BYTES). Left unstamped, never trimmed.
	oversize: v.number(),
	oversizeIds: v.array(v.string()),
	// Rows left unstamped because the decided org's mapping has no permanent ID.
	skippedNoOrgId: v.number(),
	stamped: v.number(),
	isDone: v.boolean(),
	nextCursor: v.union(v.string(), v.null()),
	// The table to walk next (the same table while not done), or null after the last one.
	nextTable: v.union(tableValidator, v.null()),
});

type Tally = {
	examined: number;
	alreadyStamped: number;
	toStampOrg: number;
	toStampFleet: number;
	stamped: number;
	skippedNoOrgId: number;
	undecidableByReason: Record<Reason, number>;
	undecidableIds: string[];
	oversizeIds: string[];
};

function exceedsStampBudget(row: unknown): boolean {
	const bytes = utf8.encode(JSON.stringify(row)).length + STAMP_FIELDS_BYTES;
	return bytes > DOC_LIMIT_BYTES - DOC_SAFETY_MARGIN_BYTES;
}

// The ONE decision point. A row that already carries a tenant yields null and is
// therefore never written.
function settle(
	resolver: Resolver,
	tally: Tally,
	id: string,
	current: string | undefined,
	verdict: Verdict,
	row: unknown,
): string | null {
	tally.examined++;
	if (current !== undefined) {
		tally.alreadyStamped++;
		return null;
	}
	if (verdict.kind === "undecidable") {
		tally.undecidableByReason[verdict.reason]++;
		tally.undecidableIds.push(id);
		return null;
	}
	if (exceedsStampBudget(row)) {
		tally.oversizeIds.push(id);
		return null;
	}
	if (verdict.kind === "fleet") tally.toStampFleet++;
	else tally.toStampOrg++;
	return stampOf(resolver, verdict);
}

type PageEnd = { isDone: boolean; nextCursor: string | null };

async function walk(
	ctx: MutationCtx,
	table: StampTable,
	cursor: string | null,
	pageSize: number,
	dryRun: boolean,
	resolver: Resolver,
	tally: Tally,
): Promise<PageEnd> {
	const opts = {
		cursor,
		numItems: pageSize,
		maximumBytesRead: PAGE_BYTES_BUDGET,
	};
	// slug -> permanent Clerk org id, read once per execution, not once per row.
	const clerkIdBySlug = new Map<string, string | undefined>();
	const commit = async <T extends StampTable>(
		t: T,
		id: Id<T>,
		field: "orgId" | "tenantId",
		stamp: string | null,
	): Promise<void> => {
		if (stamp === null) return;
		// A slug is written only with its permanent ID; a row whose org has none
		// is skipped and counted.
		if (!clerkIdBySlug.has(stamp)) {
			clerkIdBySlug.set(stamp, await clerkOrgIdForSlug(ctx, stamp));
		}
		const clerkOrgId = clerkIdBySlug.get(stamp);
		if (clerkOrgId === undefined) {
			tally.skippedNoOrgId++;
			return;
		}
		if (dryRun) return;
		const columns =
			field === "orgId"
				? { orgId: stamp, clerkOrgId }
				: { tenantId: stamp, tenantOrgId: clerkOrgId };
		await ctx.db.patch(t, id, columns as never);
		tally.stamped++;
	};

	if (table === "missions") {
		const page = await ctx.db.query("missions").paginate(opts);
		for (const row of page.page) {
			const s = settle(
				resolver,
				tally,
				row._id,
				row.orgId,
				byAgent(resolver, row.createdBy),
				row,
			);
			await commit("missions", row._id, "orgId", s);
		}
		return { isDone: page.isDone, nextCursor: page.continueCursor };
	}
	if (table === "messages") {
		const page = await ctx.db.query("messages").paginate(opts);
		for (const row of page.page) {
			const s = settle(
				resolver,
				tally,
				row._id,
				row.tenantId,
				byAgent(resolver, row.from),
				row,
			);
			await commit("messages", row._id, "tenantId", s);
		}
		return { isDone: page.isDone, nextCursor: page.continueCursor };
	}
	if (table === "tasks") {
		const page = await ctx.db.query("tasks").paginate(opts);
		for (const row of page.page) {
			const parent =
				row.missionId === undefined ? null : await ctx.db.get(row.missionId);
			const verdict =
				parent === null
					? byAgent(resolver, row.createdBy)
					: byParent(
							resolver,
							parent.orgId,
							byAgent(resolver, parent.createdBy),
						);
			const s = settle(resolver, tally, row._id, row.orgId, verdict, row);
			await commit("tasks", row._id, "orgId", s);
		}
		return { isDone: page.isDone, nextCursor: page.continueCursor };
	}
	if (table === "messageReceipts") {
		const page = await ctx.db.query("messageReceipts").paginate(opts);
		for (const row of page.page) {
			const parent = await ctx.db.get(row.messageId);
			const verdict: Verdict =
				parent === null
					? { kind: "undecidable", reason: "parentUnstamped" }
					: byParent(resolver, parent.tenantId, byAgent(resolver, parent.from));
			const s = settle(resolver, tally, row._id, row.tenantId, verdict, row);
			await commit("messageReceipts", row._id, "tenantId", s);
		}
		return { isDone: page.isDone, nextCursor: page.continueCursor };
	}
	if (table === "briefingNotes") {
		const page = await ctx.db.query("briefingNotes").paginate(opts);
		for (const row of page.page) {
			const s = settle(
				resolver,
				tally,
				row._id,
				row.orgId,
				byAgent(resolver, row.createdBy),
				row,
			);
			await commit("briefingNotes", row._id, "orgId", s);
		}
		return { isDone: page.isDone, nextCursor: page.continueCursor };
	}
	if (table === "diary") {
		const page = await ctx.db.query("diary").paginate(opts);
		for (const row of page.page) {
			const s = settle(
				resolver,
				tally,
				row._id,
				row.orgId,
				byAgent(resolver, row.orchestrator),
				row,
			);
			await commit("diary", row._id, "orgId", s);
		}
		return { isDone: page.isDone, nextCursor: page.continueCursor };
	}
	if (table === "businessUnits") {
		const page = await ctx.db.query("businessUnits").paginate(opts);
		for (const row of page.page) {
			const s = settle(
				resolver,
				tally,
				row._id,
				row.orgId,
				byAgent(resolver, row.orchestratorId),
				row,
			);
			await commit("businessUnits", row._id, "orgId", s);
		}
		return { isDone: page.isDone, nextCursor: page.continueCursor };
	}
	const page = await ctx.db.query("recurringTasks").paginate(opts);
	for (const row of page.page) {
		const s = settle(
			resolver,
			tally,
			row._id,
			row.orgId,
			byAgent(resolver, row.createdBy),
			row,
		);
		await commit("recurringTasks", row._id, "orgId", s);
	}
	return { isDone: page.isDone, nextCursor: page.continueCursor };
}

type PageResult = Infer<typeof resultValidator>;

// ONE registered door for both walks (the identity work stays in this one handler, as it
// always was): with no `tracked` argument it is the caller-walked page, byte-for-byte as
// before; with `tracked` it is one page of a tracked run (see below), whose table, cursor,
// dryRun and pageSize come from the run row and whose counters are written in this same
// transaction, after the page's stamps.
export const run = internalMutation({
	args: {
		table: v.optional(tableValidator),
		dryRun: v.optional(v.boolean()),
		cursor: v.optional(v.union(v.string(), v.null())),
		pageSize: v.optional(v.number()),
		tracked: v.optional(v.object({ runId: v.string(), epoch: v.number() })),
	},
	returns: resultValidator,
	handler: async (ctx, args): Promise<PageResult> => {
		const begun =
			args.tracked === undefined
				? null
				: await beginPage(ctx, { migration: MIGRATION, ...args.tracked });
		if (begun !== null && begun.kind !== "page") {
			return {
				...EMPTY_RESULT,
				tracked: { state: begun.kind, table: null, examined: 0 },
			};
		}
		const ticket = begun === null ? null : begun.ticket;
		const table = ticket === null ? args.table : (ticket.table as StampTable);
		if (table === undefined) {
			throw new ConvexError(
				"backfill_org_stamp: `table` is required unless `tracked` is given.",
			);
		}
		const dryRun = ticket === null ? args.dryRun !== false : ticket.run.dryRun;
		const pageSize =
			(ticket === null ? args.pageSize : ticket.pageSize) ??
			DEFAULT_PAGE_SIZE[table];
		if (
			!Number.isInteger(pageSize) ||
			pageSize < 1 ||
			pageSize > MAX_PAGE_SIZE
		) {
			throw new ConvexError(
				`backfill_org_stamp: pageSize = ${pageSize} is out of expected range 1-${MAX_PAGE_SIZE}.`,
			);
		}
		const resolver = await loadResolver(ctx.db);
		const tally: Tally = {
			examined: 0,
			alreadyStamped: 0,
			toStampOrg: 0,
			toStampFleet: 0,
			stamped: 0,
			skippedNoOrgId: 0,
			undecidableByReason: {
				unknownAgent: 0,
				ambiguousAgent: 0,
				orgUnmapped: 0,
				parentUnstamped: 0,
				noCreator: 0,
			},
			undecidableIds: [],
			oversizeIds: [],
		};
		const { isDone, nextCursor } = await walk(
			ctx,
			table,
			ticket === null ? (args.cursor ?? null) : ticket.cursor,
			pageSize,
			dryRun,
			resolver,
			tally,
		);
		const idx = TABLE_ORDER.indexOf(table);
		const result: PageResult = {
			table,
			dryRun,
			examined: tally.examined,
			alreadyStamped: tally.alreadyStamped,
			toStampOrg: tally.toStampOrg,
			toStampFleet: tally.toStampFleet,
			undecidable: tally.undecidableIds.length,
			undecidableByReason: tally.undecidableByReason,
			undecidableIds: tally.undecidableIds,
			oversize: tally.oversizeIds.length,
			oversizeIds: tally.oversizeIds,
			skippedNoOrgId: tally.skippedNoOrgId,
			stamped: tally.stamped,
			isDone,
			nextCursor: isDone ? null : nextCursor,
			nextTable: isDone ? (TABLE_ORDER[idx + 1] ?? null) : table,
		};
		if (ticket === null) return result;
		const state = await recordPage(
			ctx,
			ticket,
			{
				examined: result.examined,
				toWrite: result.toStampOrg + result.toStampFleet,
				written: result.stamped,
				alreadyDone: result.alreadyStamped,
				undecidable: result.undecidable,
				skipped: result.oversize + result.skippedNoOrgId,
			},
			{ isDone: result.isDone, nextCursor: result.nextCursor },
		);
		return { ...result, tracked: { state, table, examined: result.examined } };
	},
});

// What a superseded or finished tracked page reports: it examined nothing.
const EMPTY_RESULT: PageResult = {
	table: TABLE_ORDER[0],
	dryRun: true,
	examined: 0,
	alreadyStamped: 0,
	toStampOrg: 0,
	toStampFleet: 0,
	undecidable: 0,
	undecidableByReason: {
		unknownAgent: 0,
		ambiguousAgent: 0,
		orgUnmapped: 0,
		parentUnstamped: 0,
		noCreator: 0,
	},
	undecidableIds: [],
	oversize: 0,
	oversizeIds: [],
	skippedNoOrgId: 0,
	stamped: 0,
	isDone: false,
	nextCursor: null,
	nextTable: null,
};

// ── TRACKED RUN (convex/lib/migrationRun.ts) ────────────────────────────────────────
// The same walk, observable and resumable: the run row (table `migrationRuns`) carries
// each table's counters and cursor, written in the SAME mutation as the page's stamps.
// Self-driving: `start` schedules `drive`, which pages until done.
//
//   npx convex run migrations/backfill_org_stamp:start '{"pageSize":50}'     (dry run)
//   npx convex run migrations/backfill_org_stamp:start '{"dryRun":false}'
//   npx convex run migrations/migrationRuns:status '{"runId":"<runId>"}'
//   npx convex run migrations/backfill_org_stamp:start '{"resumeRunId":"<runId>"}'
//
// A page that throws is rolled back and the run is marked failed with the error; a
// resume continues from the stored cursors and never re-examines a finished page.
const MIGRATION = "backfill_org_stamp";

export const start = internalMutation({
	args: {
		...startArgs,
		tables: v.optional(v.array(tableValidator)),
	},
	returns: startResultValidator,
	handler: async (ctx, args) => {
		const started = await startOrResume(ctx, {
			migration: MIGRATION,
			tables: args.tables ?? TABLE_ORDER,
			maxPageSize: MAX_PAGE_SIZE,
			args,
		});
		if (args.autoDrive !== false) {
			await ctx.scheduler.runAfter(
				0,
				internal.migrations.backfill_org_stamp.drive,
				{
					runId: started.runId,
					epoch: started.epoch,
				},
			);
		}
		return started;
	},
});

export const drive = internalAction({
	args: { runId: v.string(), epoch: v.number() },
	returns: v.null(),
	handler: async (ctx, args): Promise<null> =>
		await driveRun({
			step: async (): Promise<{ state: PageState }> => {
				const r: PageResult = await ctx.runMutation(
					internal.migrations.backfill_org_stamp.run,
					{ tracked: args },
				);
				return { state: r.tracked?.state ?? "superseded" };
			},
			fail: async (error: string): Promise<void> => {
				await ctx.runMutation(internal.migrations.migrationRuns.fail, {
					...args,
					error,
				});
			},
			reschedule: async (): Promise<void> => {
				await ctx.scheduler.runAfter(
					0,
					internal.migrations.backfill_org_stamp.drive,
					args,
				);
			},
		}),
});

const stampOneResultValidator = v.object({
	id: v.string(),
	decided: v.union(
		v.literal("org"),
		v.literal("fleet"),
		v.literal("undecidable"),
		v.literal("alreadyStamped"),
		// The org was decided but its mapping has no permanent ID: nothing written.
		v.literal("skippedNoOrgId"),
	),
	// The slug written (or that a real run would write); null when nothing is written.
	stampedTo: v.union(v.string(), v.null()),
	dryRun: v.boolean(),
	// Convex's own measure of the document read (getDocumentSize), not the JSON estimate.
	approxBytes: v.number(),
});

// The per-id door for rows the page path lists as oversize. It reads ONE row,
// decides its org with the SAME resolver and rule A the page path uses, and
// patches only the org columns (slug + Clerk org id) the page path writes. It
// never rewrites content. A patch the platform refuses for size is NOT caught: the
// transaction fails and the platform's error is the report.
//
//   npx convex run migrations/backfill_org_stamp:stampOne \
//     '{"table":"briefingNotes","id":"<id>","dryRun":false}'
export const stampOne = internalMutation({
	args: {
		table: v.literal("briefingNotes"),
		id: v.string(),
		dryRun: v.optional(v.boolean()),
	},
	returns: stampOneResultValidator,
	handler: async (ctx, args) => {
		const dryRun = args.dryRun !== false;
		const id = ctx.db.normalizeId("briefingNotes", args.id);
		if (id === null) {
			throw new ConvexError(
				`backfill_org_stamp:stampOne: ${args.id} is not a briefingNotes id; refusing.`,
			);
		}
		const row = await ctx.db.get(id);
		if (row === null) {
			throw new ConvexError(
				`backfill_org_stamp:stampOne: briefingNotes ${id} not found.`,
			);
		}
		const approxBytes = getDocumentSize(row);
		if (row.orgId !== undefined) {
			return {
				id,
				decided: "alreadyStamped" as const,
				stampedTo: null,
				dryRun,
				approxBytes,
			};
		}
		const resolver = await loadResolver(ctx.db);
		const verdict = byAgent(resolver, row.createdBy);
		const stamp = stampOf(resolver, verdict);
		if (stamp === null) {
			return {
				id,
				decided: "undecidable" as const,
				stampedTo: null,
				dryRun,
				approxBytes,
			};
		}
		const clerkOrgId = await clerkOrgIdForSlug(ctx, stamp);
		if (clerkOrgId === undefined) {
			return {
				id,
				decided: "skippedNoOrgId" as const,
				stampedTo: null,
				dryRun,
				approxBytes,
			};
		}
		if (!dryRun) {
			await ctx.db.patch("briefingNotes", id, { orgId: stamp, clerkOrgId });
		}
		return {
			id,
			decided: verdict.kind === "fleet" ? ("fleet" as const) : ("org" as const),
			stampedTo: stamp,
			dryRun,
			approxBytes,
		};
	},
});
