// orphanOrgStamp -- the rows of tasks, messages, messageReceipts, missions,
// briefingNotes and diary that carry no permanent organisation ID: counted per table,
// stamped where the AUTHOR proves one organisation, listed and left otherwise. Task
// k1750je84hrvezsfesyg4h9xz18mwkzv, line k17bxddj6c03z70ssfxtw093dx8fv1gy.
//
// NO RULE IS WRITTEN TWICE. An author ID is judged by clientRowOrgStamp
// (`verdictOfAuthorId`, `verdictOfUnstamped`, `claimDiaryDay`), a bare label by
// fleetWriteStamp (`fleetLabelStanding`), a slug by backfill_org_clerk_id
// (`resolveSlugForRow`, only to say why it is not stamped here).
//
// VERDICT, one per row without the ID column:
//   - a slug and no ID: `slugOnly`, never stamped here (backfill_org_clerk_id:run is
//     the writer of a `backfillable` one);
//   - an author ID (`fromId` / `createdById`) decides ALONE: the fleet, one active
//     client organisation, or unresolved, whatever the label says;
//   - no author ID: a label is evidence for the FLEET only (one agents row in the whole
//     deployment, the operator's). One client agent's label is `clientLabelOnly`;
//   - a person never proves an organisation;
//   - a "system" message with no author ID takes the organisation of the task it speaks
//     of: its content ends with the notice JSON ({"taskId": ...}), and that task's
//     `clerkOrgId` is the fleet's or one active client's (`bySystemNoticeTask`).
//     Otherwise (no such JSON, no task, no organisation on it, an inactive or unknown
//     one) it is `systemNoAuthor`;
//   - a receipt takes its message's organisation: the message's ID stamp, else the
//     verdict on the message. The recipient never gives it; a recipient agent of a
//     THIRD organisation under a client message is a `conflict` (clientRowOrgStamp);
//   - diary: an organisation that already has an entry that day is left (`diaryClash`),
//     for the fleet as for a client. Two unstamped entries of one day on two pages both
//     count on a dry run; a real run stamps the first only.
//
// LABEL RULINGS (`labelRulings`, optional, on `inventory` and `run`): a decision the
// caller gives as data, no label is written here. It applies only to a row that would
// end `labelNoAgent` (no author ID, a label naming no agent at all); it never moves a row
// with an author ID, a client agent's label, a slug, a person or a system notice. Exact,
// case-sensitive label. `operator`: the operator organisation takes the row.
// `orchestratorField` (diary only): the row's `orchestrator` is judged by the same label
// resolver, and only an operator agent's name takes it; `diaryClash` still applies. An
// empty label or reason, or a label twice, refuses the call. `byRuling` counts per label.
// Receipts follow their message, so `messageReceipts` needs the argument too. Example:
//   {"table":"diary","labelRulings":[
//     {"label":"relay-hub","judge":"operator","reason":"relay of the operator"},
//     {"label":"transport-hub","judge":"orchestratorField","reason":"transport label"}]}
//
// COLUMNS WRITTEN. messages, messageReceipts: `tenantOrgId` + `tenantId`. tasks,
// missions, briefingNotes, diary: `clerkOrgId`, plus `orgId` for a client organisation
// (the fleet's rows carry no slug, as in fleetWriteStamp). Nothing else; `updatedAt`
// is not touched.
//
// EFFECT ON READERS.
//   Fleet rows: none is lost. The fleet's inbox reads {unstamped, operator ID}
//   (lib/messageTenant.fleetTenantOrgIds), an agent reads its receipts by
//   `recipientId`, the fleet master reads every message. Organisation-scoped readers
//   OF THE OPERATOR ORG (its members, its seats) gain the stamped rows.
//   Client rows: they leave the fleet's unstamped range. An unread client receipt with
//   no `recipientId`, served today to a fleet inbox BY NAME, stops being served there:
//   `inventory` counts them as `unreadNameOnlyClient`. Read it before `run`.
//
// SHAPE. Internal (deployment admin only; no per-caller check by design), caller-walked,
// one page of one table per call. DRY RUN BY DEFAULT. briefingNotes and tasks carry
// large bodies: on a read-limit error, halve `pageSize` and retry from the same cursor.
// Output: counts, dates, organisation IDs and row IDs. No content, person or row label;
// `byRuling` echoes the labels the caller gave.
//
//   bash .claude/scripts/convex-prod.sh run migrations/orphanOrgStamp:inventory '{"table":"tasks"}'
//   bash .claude/scripts/convex-prod.sh run migrations/orphanOrgStamp:run '{"table":"tasks"}'
//   -> repeat with {"cursor": <nextCursor>} until isDone; add "dryRun": false to write.
//   bash .claude/scripts/convex-prod.sh run migrations/orphanOrgStamp:revert \
//     '{"table":"tasks","rows":<the `stamped` array of run>,"dryRun":false}'
// Run `messages` before `messageReceipts` (either order gives the same verdicts).

import { sameOrg } from "@vantageos/cloud-identity";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { isHumanActorName } from "../lib/humanActor";
import {
	indexBySlug,
	loadMappingRows,
	type Reason as SlugReason,
	resolveSlugForRow,
} from "./backfill_org_clerk_id";
import {
	claimDiaryDay,
	isThirdOrgRecipient,
	readerOf,
	verdictOfAuthorId,
	verdictOfUnstamped,
} from "./clientRowOrgStamp";
import {
	fleetLabelStanding,
	loadResolver,
	pageSizeOf,
	type Resolver,
} from "./fleetWriteStamp";
import { isPersonSubject } from "./tenantOrgIdInvariant";

const tableValidator = v.union(
	v.literal("tasks"),
	v.literal("messages"),
	v.literal("messageReceipts"),
	v.literal("missions"),
	v.literal("briefingNotes"),
	v.literal("diary"),
);
type Table =
	| "tasks"
	| "messages"
	| "messageReceipts"
	| "missions"
	| "briefingNotes"
	| "diary";

type Row = Doc<Table>;

const MAX_REVERT_ROWS = 500;

// briefingNotes, tasks, missions and messages carry whole bodies.
const DEFAULT_PAGE_SIZE: Record<Table, number> = {
	tasks: 50,
	messages: 50,
	messageReceipts: 100,
	missions: 50,
	briefingNotes: 20,
	diary: 50,
};

type Unresolved =
	| "noAuthor"
	| "systemNoAuthor"
	| "personOnly"
	| "danglingId"
	| "labelNoAgent"
	| "labelSeveralAgents"
	| "clientLabelOnly"
	| "conflict"
	| "orgInactive"
	| "diaryClash"
	| "missingMessage"
	| "messageSlugOnly";

type Evidence =
	| "byAuthorId"
	| "byLabel"
	| "byMessageStamp"
	| "bySystemNoticeTask"
	| "byRuling";

type Stamp = {
	kind: "stamp";
	owner: "fleet" | "client";
	evidence: Evidence;
	orgId: string;
	orgSlug: string;
	ruledLabel?: string;
};
type Verdict =
	| Stamp
	| { kind: "unresolved"; reason: Unresolved }
	| { kind: "slugOnly"; reason: "backfillable" | SlugReason };

const unresolved = (reason: Unresolved): Verdict => ({
	kind: "unresolved",
	reason,
});

const rulingValidator = v.object({
	label: v.string(),
	judge: v.union(v.literal("operator"), v.literal("orchestratorField")),
	reason: v.string(),
});
type Ruling = typeof rulingValidator.type;

const byRulingValidator = v.array(
	v.object({ label: v.string(), count: v.number() }),
);

/** The caller's rulings by exact label, or a refusal of the whole call. */
function rulingsOf(
	door: string,
	table: Table,
	rulings: Ruling[] = [],
): Map<string, Ruling> {
	const byLabel = new Map<string, Ruling>();
	const refuse = (why: string): never => {
		throw new ConvexError(`LABEL_RULING_REFUSED: ${door}: ${why}.`);
	};
	for (const ruling of rulings) {
		if (ruling.label.trim() === "") refuse("a ruling has an empty label");
		if (ruling.reason.trim() === "") refuse("a ruling has an empty reason");
		if (byLabel.has(ruling.label)) refuse("a label is ruled twice");
		if (ruling.judge === "orchestratorField" && table !== "diary") {
			refuse("orchestratorField applies to the diary only");
		}
		byLabel.set(ruling.label, ruling);
	}
	return byLabel;
}

/** How many stamps each ruled label gave. */
function countRuled(counts: Map<string, number>, verdict: Stamp): void {
	const label = verdict.ruledLabel;
	if (label !== undefined) counts.set(label, (counts.get(label) ?? 0) + 1);
}

const byRulingOf = (counts: Map<string, number>) =>
	[...counts].map(([label, count]) => ({ label, count }));

type Call = {
	ctx: QueryCtx;
	reader: Awaited<ReturnType<typeof readerOf>>;
	resolver: Resolver;
	bySlug: ReturnType<typeof indexBySlug>;
	/** (organisation, day) pairs this page already fills */
	taken: Set<string>;
	rulings: Map<string, Ruling>;
};

async function callOf(
	ctx: QueryCtx,
	door: string,
	rulings: Map<string, Ruling> = new Map(),
): Promise<Call> {
	const resolver = await loadResolver(ctx.db, door);
	return {
		ctx,
		resolver,
		reader: await readerOf(ctx.db, door, async () => resolver.operatorOrgId),
		bySlug: indexBySlug(await loadMappingRows(ctx.db)),
		taken: new Set(),
		rulings,
	};
}

const isMessageTable = (table: Table) =>
	table === "messages" || table === "messageReceipts";

/** The row's permanent ID and slug columns, whatever their names on this table. */
function orgColumnsOf(table: Table, row: Row) {
	const r = row as {
		clerkOrgId?: string;
		orgId?: string;
		tenantOrgId?: string;
		tenantId?: string;
	};
	return isMessageTable(table)
		? { id: r.tenantOrgId, slug: r.tenantId }
		: { id: r.clerkOrgId, slug: r.orgId };
}

function fleetStamp(c: Call, evidence: Evidence): Verdict {
	const orgId = c.resolver.operatorOrgId;
	const orgSlug = c.reader.mappings.get(orgId)?.slug;
	return orgSlug === undefined
		? unresolved("orgInactive")
		: { kind: "stamp", owner: "fleet", evidence, orgId, orgSlug };
}

/**
 * Was the server's own sender written on this message? A row selection on the
 * sender index, as in the backfill_*_origin migrations: the word grants nothing
 * here, it only names why the row stays unresolved (lib/systemCaller.ts is the
 * one place a caller's use of it is judged).
 */
async function isSystemWritten(c: Call, m: Doc<"messages">): Promise<boolean> {
	const found = await c.ctx.db
		.query("messages")
		.withIndex("by_from", (q) =>
			q.eq("from", "system").eq("createdAt", m.createdAt),
		)
		.filter((q) => q.eq(q.field("_id"), m._id))
		.first();
	return found !== null;
}

// The notices end with ` — ${JSON.stringify({ taskId, ... })}` (tasks.unblockWaitersOn).
const NOTICE_TAIL = ' — {"taskId":';

/** The `taskId` of the JSON a notice ENDS with. Prose that mentions one is not read. */
function noticeTaskId(content: string): string | undefined {
	const at = content.lastIndexOf(NOTICE_TAIL);
	if (at === -1) return undefined;
	try {
		const tail: unknown = JSON.parse(content.slice(at + " — ".length));
		const taskId = (tail as { taskId?: unknown }).taskId;
		return typeof taskId === "string" ? taskId : undefined;
	} catch {
		return undefined;
	}
}

/** A system notice's organisation is that of the task it speaks of. */
async function systemNoticeVerdict(
	c: Call,
	message: Doc<"messages">,
): Promise<Verdict> {
	const none = unresolved("systemNoAuthor");
	const taskId = noticeTaskId(message.content);
	const id =
		taskId === undefined ? null : c.ctx.db.normalizeId("tasks", taskId);
	const orgId = id === null ? undefined : (await c.ctx.db.get(id))?.clerkOrgId;
	if (orgId === undefined) return none;
	const mapping = c.reader.mappings.get(orgId);
	if (!mapping?.isActive) return none;
	if (sameOrg({ id: orgId }, { id: c.resolver.operatorOrgId })) {
		return fleetStamp(c, "bySystemNoticeTask");
	}
	return {
		kind: "stamp",
		owner: "client",
		evidence: "bySystemNoticeTask",
		orgId,
		orgSlug: mapping.slug,
	};
}

/** A ruled label that names no agent; anything it cannot prove stays listed. */
function ruledVerdict(
	c: Call,
	label: string,
	orchestrator: string | undefined,
): Verdict {
	const ruling = c.rulings.get(label);
	const proven =
		ruling?.judge === "operator" ||
		(ruling?.judge === "orchestratorField" &&
			orchestrator !== undefined &&
			fleetLabelStanding(c.resolver, orchestrator) === "fleet");
	if (!proven) return unresolved("labelNoAgent");
	const verdict = fleetStamp(c, "byRuling");
	return verdict.kind === "stamp" ? { ...verdict, ruledLabel: label } : verdict;
}

/** The verdict of a row's author: its ID alone when present, else its label. */
async function authorVerdict(
	c: Call,
	authorId: string | undefined,
	label: string | undefined,
	message?: Doc<"messages">,
	/** a diary entry's `orchestrator` field */
	orchestrator?: string,
): Promise<Verdict> {
	if (authorId) {
		if (isPersonSubject(authorId)) return unresolved("personOnly");
		const byId = await verdictOfAuthorId(c.reader, authorId);
		if (byId.kind === "fleet") return fleetStamp(c, "byAuthorId");
		if (byId.kind === "stamp") {
			return { ...byId, owner: "client", evidence: "byAuthorId" };
		}
		return unresolved(
			byId.kind === "orgInactive" ? "orgInactive" : "danglingId",
		);
	}
	if (!label) return unresolved("noAuthor");
	if (message !== undefined && (await isSystemWritten(c, message))) {
		return await systemNoticeVerdict(c, message);
	}
	if (isPersonSubject(label) || isHumanActorName(label)) {
		return unresolved("personOnly");
	}
	switch (fleetLabelStanding(c.resolver, label)) {
		case "fleet":
			return fleetStamp(c, "byLabel");
		case "otherOrg":
			return unresolved("clientLabelOnly");
		case "severalAgents":
			return unresolved("labelSeveralAgents");
		case "noAgent":
			return ruledVerdict(c, label, orchestrator);
		default:
			return unresolved("labelNoAgent");
	}
}

const messageAuthorVerdict = (c: Call, m: Doc<"messages">) =>
	authorVerdict(c, m.fromId, m.from, m);

async function receiptVerdict(
	c: Call,
	receipt: Doc<"messageReceipts">,
): Promise<Verdict> {
	const message = await c.ctx.db.get(receipt.messageId);
	if (message === null) return unresolved("missingMessage");
	const stamp = message.tenantOrgId;
	if (stamp !== undefined) {
		if (sameOrg({ id: stamp }, { id: c.resolver.operatorOrgId })) {
			return fleetStamp(c, "byMessageStamp");
		}
	} else if (message.tenantId !== undefined) {
		return unresolved("messageSlugOnly");
	}
	let evidence: Evidence = "byMessageStamp";
	if (stamp === undefined) {
		const verdict = await messageAuthorVerdict(c, message);
		if (verdict.kind !== "stamp" || verdict.owner === "fleet") return verdict;
		evidence = verdict.evidence;
		// A notice's message has no author ID for clientRowOrgStamp to read: the task
		// proves the organisation, and the third-org veto is the same.
		if (evidence === "bySystemNoticeTask") {
			return (await isThirdOrgRecipient(c.reader, receipt, verdict.orgId))
				? unresolved("conflict")
				: verdict;
		}
	}
	// A client message: clientRowOrgStamp's receipt rule, third-org veto included.
	const client = await verdictOfUnstamped(
		c.reader,
		"messageReceipts",
		receipt,
		c.taken,
	);
	if (client.kind === "stamp") return { ...client, owner: "client", evidence };
	return unresolved(client.kind === "conflict" ? "conflict" : "orgInactive");
}

/** The one decision, shared by `inventory` and `run`, on a row with no ID. */
async function verdictOf(c: Call, table: Table, row: Row): Promise<Verdict> {
	const { slug } = orgColumnsOf(table, row);
	if (slug !== undefined) {
		const resolution = await resolveSlugForRow(
			c.bySlug,
			slug,
			row._creationTime,
		);
		return {
			kind: "slugOnly",
			reason: resolution.kind === "id" ? "backfillable" : resolution.reason,
		};
	}
	switch (table) {
		case "messages":
			return await messageAuthorVerdict(c, row as Doc<"messages">);
		case "messageReceipts":
			return await receiptVerdict(c, row as Doc<"messageReceipts">);
		default: {
			const r = row as Doc<"tasks"> | Doc<"diary">;
			const verdict = await authorVerdict(
				c,
				r.createdById,
				r.createdBy,
				undefined,
				table === "diary" ? (row as Doc<"diary">).orchestrator : undefined,
			);
			if (table !== "diary" || verdict.kind !== "stamp") return verdict;
			const { date } = row as Doc<"diary">;
			return (await claimDiaryDay(c.ctx.db, date, verdict.orgId, c.taken))
				? verdict
				: unresolved("diaryClash");
		}
	}
}

async function pageOf(
	ctx: QueryCtx,
	table: Table,
	cursor: string | null | undefined,
	pageSize: number | undefined,
) {
	return await ctx.db.query(table).paginate({
		numItems: pageSizeOf(pageSize ?? DEFAULT_PAGE_SIZE[table]),
		cursor: cursor ?? null,
	});
}

const pageArgs = {
	table: tableValidator,
	cursor: v.optional(v.union(v.string(), v.null())),
	pageSize: v.optional(v.number()),
	labelRulings: v.optional(v.array(rulingValidator)),
};

const byEvidence = v.object({
	byAuthorId: v.number(),
	byLabel: v.number(),
	byMessageStamp: v.number(),
	bySystemNoticeTask: v.number(),
	byRuling: v.number(),
});
const datesValidator = v.union(
	v.object({ oldest: v.number(), newest: v.number() }),
	v.null(),
);
type Dates = { oldest: number; newest: number } | null;

const widen = (dates: Dates, at: number): Dates => ({
	oldest: Math.min(dates?.oldest ?? at, at),
	newest: Math.max(dates?.newest ?? at, at),
});

export const inventory = internalQuery({
	args: pageArgs,
	returns: v.object({
		table: tableValidator,
		examined: v.number(),
		hasOrgId: v.number(),
		resolvable: v.object({ fleet: byEvidence, client: byEvidence }),
		unresolved: v.object({
			noAuthor: v.number(),
			systemNoAuthor: v.number(),
			personOnly: v.number(),
			danglingId: v.number(),
			labelNoAgent: v.number(),
			labelSeveralAgents: v.number(),
			clientLabelOnly: v.number(),
			conflict: v.number(),
			orgInactive: v.number(),
			diaryClash: v.number(),
			missingMessage: v.number(),
			messageSlugOnly: v.number(),
		}),
		slugOnly: v.object({
			backfillable: v.number(),
			orgUnmapped: v.number(),
			ambiguousMapping: v.number(),
			mappingHasNoClerkId: v.number(),
			mappingRecordInvalid: v.number(),
			inactiveMapping: v.number(),
			mappingNewerThanRow: v.number(),
		}),
		resolvableDates: datesValidator,
		unresolvedDates: datesValidator,
		/** slug-only rows included */
		unresolvedIds: v.array(v.string()),
		/** receipts only: unread, client, no recipientId (see the header) */
		unreadNameOnlyClient: v.number(),
		byRuling: byRulingValidator,
		isDone: v.boolean(),
		nextCursor: v.union(v.string(), v.null()),
	}),
	handler: async (ctx, args) => {
		const door = "migrations/orphanOrgStamp:inventory";
		const rulings = rulingsOf(door, args.table, args.labelRulings);
		const c = await callOf(ctx, door, rulings);
		const ruled = new Map<string, number>();
		const page = await pageOf(ctx, args.table, args.cursor, args.pageSize);
		const none = () => ({
			byAuthorId: 0,
			byLabel: 0,
			byMessageStamp: 0,
			bySystemNoticeTask: 0,
			byRuling: 0,
		});
		const resolvable = { fleet: none(), client: none() };
		const reasons: Record<Unresolved, number> = {
			noAuthor: 0,
			systemNoAuthor: 0,
			personOnly: 0,
			danglingId: 0,
			labelNoAgent: 0,
			labelSeveralAgents: 0,
			clientLabelOnly: 0,
			conflict: 0,
			orgInactive: 0,
			diaryClash: 0,
			missingMessage: 0,
			messageSlugOnly: 0,
		};
		const slugOnly: Record<"backfillable" | SlugReason, number> = {
			backfillable: 0,
			orgUnmapped: 0,
			ambiguousMapping: 0,
			mappingHasNoClerkId: 0,
			mappingRecordInvalid: 0,
			inactiveMapping: 0,
			mappingNewerThanRow: 0,
		};
		let hasOrgId = 0;
		let resolvableDates: Dates = null;
		let unresolvedDates: Dates = null;
		const unresolvedIds: string[] = [];
		let unreadNameOnlyClient = 0;
		for (const row of page.page as Row[]) {
			if (orgColumnsOf(args.table, row).id !== undefined) {
				hasOrgId += 1;
				continue;
			}
			const verdict = await verdictOf(c, args.table, row);
			if (verdict.kind === "stamp") {
				resolvable[verdict.owner][verdict.evidence] += 1;
				countRuled(ruled, verdict);
				resolvableDates = widen(resolvableDates, row._creationTime);
				if (args.table === "messageReceipts" && verdict.owner === "client") {
					const receipt = row as Doc<"messageReceipts">;
					if (
						receipt.readAt === undefined &&
						receipt.recipientId === undefined
					) {
						unreadNameOnlyClient += 1;
					}
				}
				continue;
			}
			if (verdict.kind === "slugOnly") slugOnly[verdict.reason] += 1;
			else reasons[verdict.reason] += 1;
			unresolvedDates = widen(unresolvedDates, row._creationTime);
			unresolvedIds.push(row._id);
		}
		return {
			table: args.table,
			examined: page.page.length,
			hasOrgId,
			resolvable,
			unresolved: reasons,
			slugOnly,
			resolvableDates,
			unresolvedDates,
			unresolvedIds,
			unreadNameOnlyClient,
			byRuling: byRulingOf(ruled),
			isDone: page.isDone,
			nextCursor: page.isDone ? null : page.continueCursor,
		};
	},
});

async function writeStamp(
	ctx: MutationCtx,
	table: Table,
	id: string,
	{ owner, orgId, orgSlug }: Stamp,
): Promise<void> {
	const tenant = { tenantId: orgSlug, tenantOrgId: orgId };
	// The fleet's rows carry the ID alone on these tables (fleetWriteStamp).
	const org =
		owner === "fleet"
			? { clerkOrgId: orgId }
			: { clerkOrgId: orgId, orgId: orgSlug };
	switch (table) {
		case "messages":
			await ctx.db.patch(id as Id<"messages">, tenant);
			return;
		case "messageReceipts":
			await ctx.db.patch(id as Id<"messageReceipts">, tenant);
			return;
		case "tasks":
			await ctx.db.patch(id as Id<"tasks">, org);
			return;
		case "missions":
			await ctx.db.patch(id as Id<"missions">, org);
			return;
		case "briefingNotes":
			await ctx.db.patch(id as Id<"briefingNotes">, org);
			return;
		case "diary":
			await ctx.db.patch(id as Id<"diary">, org);
	}
}

async function clearStamp(
	ctx: MutationCtx,
	table: Table,
	id: string,
): Promise<void> {
	const tenant = { tenantId: undefined, tenantOrgId: undefined };
	// A fleet row has no slug (`revert` checked it): clearing both is exact.
	const org = { clerkOrgId: undefined, orgId: undefined };
	switch (table) {
		case "messages":
			await ctx.db.patch(id as Id<"messages">, tenant);
			return;
		case "messageReceipts":
			await ctx.db.patch(id as Id<"messageReceipts">, tenant);
			return;
		case "tasks":
			await ctx.db.patch(id as Id<"tasks">, org);
			return;
		case "missions":
			await ctx.db.patch(id as Id<"missions">, org);
			return;
		case "briefingNotes":
			await ctx.db.patch(id as Id<"briefingNotes">, org);
			return;
		case "diary":
			await ctx.db.patch(id as Id<"diary">, org);
	}
}

const stampedValidator = v.array(v.object({ id: v.string(), orgId: v.string() }));

export const run = internalMutation({
	args: { ...pageArgs, dryRun: v.optional(v.boolean()) },
	returns: v.object({
		table: tableValidator,
		dryRun: v.boolean(),
		examined: v.number(),
		written: v.number(),
		/** the rows stamped (or, on a dry run, that would be): `revert` takes them */
		stamped: stampedValidator,
		byRuling: byRulingValidator,
		isDone: v.boolean(),
		nextCursor: v.union(v.string(), v.null()),
	}),
	handler: async (ctx, args) => {
		const dryRun = args.dryRun !== false;
		const door = "migrations/orphanOrgStamp:run";
		const rulings = rulingsOf(door, args.table, args.labelRulings);
		const c = await callOf(ctx, door, rulings);
		const ruled = new Map<string, number>();
		const page = await pageOf(ctx, args.table, args.cursor, args.pageSize);
		const stamped: { id: string; orgId: string }[] = [];
		let written = 0;
		for (const row of page.page as Row[]) {
			if (orgColumnsOf(args.table, row).id !== undefined) continue;
			const verdict = await verdictOf(c, args.table, row);
			if (verdict.kind !== "stamp") continue;
			stamped.push({ id: row._id, orgId: verdict.orgId });
			countRuled(ruled, verdict);
			if (!dryRun) {
				await writeStamp(ctx, args.table, row._id, verdict);
				written += 1;
			}
		}
		return {
			table: args.table,
			dryRun,
			examined: page.page.length,
			written,
			stamped,
			byRuling: byRulingOf(ruled),
			isDone: page.isDone,
			nextCursor: page.isDone ? null : page.continueCursor,
		};
	},
});

export const revert = internalMutation({
	args: {
		table: tableValidator,
		rows: stampedValidator,
		dryRun: v.optional(v.boolean()),
	},
	returns: v.object({
		table: tableValidator,
		dryRun: v.boolean(),
		requested: v.number(),
		revertible: v.number(),
		reverted: v.number(),
		changedSince: v.number(),
		missing: v.number(),
	}),
	handler: async (ctx, args) => {
		const door = "migrations/orphanOrgStamp:revert";
		const dryRun = args.dryRun !== false;
		if (args.rows.length > MAX_REVERT_ROWS) {
			throw new ConvexError(
				`${door}: at most ${MAX_REVERT_ROWS} rows per call (got ${args.rows.length}).`,
			);
		}
		const c = await callOf(ctx, door);
		let revertible = 0;
		let reverted = 0;
		let changedSince = 0;
		let missing = 0;
		for (const { id: raw, orgId } of args.rows) {
			const id = ctx.db.normalizeId(args.table, raw);
			const row = id === null ? null : ((await ctx.db.get(id)) as Row | null);
			if (row === null) {
				missing += 1;
				continue;
			}
			const has = orgColumnsOf(args.table, row);
			const fleet = sameOrg({ id: orgId }, { id: c.resolver.operatorOrgId });
			const slug =
				fleet && !isMessageTable(args.table)
					? undefined
					: c.reader.mappings.get(orgId)?.slug;
			if (has.id !== orgId || has.slug !== slug) {
				changedSince += 1;
				continue;
			}
			revertible += 1;
			if (!dryRun) {
				await clearStamp(ctx, args.table, row._id);
				reverted += 1;
			}
		}
		return {
			table: args.table,
			dryRun,
			requested: args.rows.length,
			revertible,
			reverted,
			changedSince,
			missing,
		};
	},
});
