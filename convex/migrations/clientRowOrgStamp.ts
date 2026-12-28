// clientRowOrgStamp -- gives a stored CLIENT row with neither an organisation name nor a
// permanent ID the organisation an ID proves. Task k1768vhaqbsf7kvtb4z8xhx6818hg19t.
//
// THE RULE. The organisation comes from an ID on the row or on its parent, NEVER from a
// name: an agent label is no evidence, even when one agent alone carries it.
//   - an agent ID (`createdById`, `fromId`, an `orchestrator/<agent ID>` namespace
//     segment) -> that agents row's `clerkOrgId`;
//   - a permanent org ID as the segment of a `team/` or `project/` namespace;
//   - a receipt: its message (the message's ID stamp, else the verdict on the message).
//     Its recipient never gives the organisation.
// VERDICTS (`buckets`), one per row:
//   hasOrg             already has a name or an ID: never touched;
//   stamp              one active client organisation is proven;
//   fleet              the ID names the operator organisation: never stamped here;
//   conflict           two IDs name different organisations (for a receipt, also a
//                      recipient agent of a third organisation);
//   parentNameOnly     a receipt whose message has a name and no ID: left as it is, a
//                      name is never read as evidence, for or against;
//   orgInactive        no active mapping carries the named ID;
//   personOnly         only a person is named. A membership does not prove where an old
//                      row was written, so these are counted and never written;
//   noEvidence         no ID names an organisation (a name, nothing, a dangling ID);
//   diaryClash         the organisation already has an entry that day. A diary entry has
//                      no orchestrator ID, so whether it is the same orchestrator's (a
//                      second one would shadow it on `diary:get` / `diary:write`) is not
//                      decided by name: the row is left.
// COLUMNS WRITTEN (the ones the readers compare): memories `clerkOrgId`; messages and
// messageReceipts `tenantOrgId` + `tenantId`; diary `clerkOrgId` + `orgId`. The name is
// read from the ID through the mapping, whose rows are read once per call; two active
// mappings carrying one ID refuse the run.
//
// EFFECT ON READERS. A stamped row leaves the fleet's unstamped range and enters its
// organisation's.
//
// SHAPE. Internal (deployment admin only; no per-caller check by design), caller-walked,
// one page of one table per call. DRY RUN BY DEFAULT (`dryRun: false` writes). Output:
// counts, organisation IDs and names, row IDs. No content, no author, nothing logged.
// `revert` clears the stamp only from a row still carrying exactly what `run` gives it.
//
//   bash .claude/scripts/convex-prod.sh run migrations/clientRowOrgStamp:run '{"table":"memories"}'
//   -> repeat with {"cursor": <nextCursor>} until isDone; add "dryRun": false to write.
//   bash .claude/scripts/convex-prod.sh run migrations/clientRowOrgStamp:revert '{"table":"memories","ids":[...],"dryRun":false}'

import { sameOrg } from "@vantageos/cloud-identity";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { requireOperatorOrgId } from "../lib/operatorOrg";
import { CLERK_ORG_ID_PATTERN } from "../lib/orgClerkId";
import { loadMappingRows } from "./backfill_org_clerk_id";
import { pageSizeOf } from "./fleetWriteStamp";
import { isPersonSubject } from "./tenantOrgIdInvariant";

const tableValidator = v.union(
	v.literal("memories"),
	v.literal("messages"),
	v.literal("messageReceipts"),
	v.literal("diary"),
);
export type StampTable = "memories" | "messages" | "messageReceipts" | "diary";
type Table = StampTable;

export const isStampTable = (table: string): table is StampTable =>
	table === "memories" ||
	table === "messages" ||
	table === "messageReceipts" ||
	table === "diary";

const MAX_REVERT_IDS = 200;
const DIARY_DAY_READ_CAP = 500;

type Skip =
	| "fleet"
	| "conflict"
	| "parentNameOnly"
	| "orgInactive"
	| "personOnly"
	| "noEvidence"
	| "diaryClash";

type Stamp = { orgId: string; orgSlug: string };
export type Verdict = ({ kind: "stamp" } & Stamp) | { kind: Skip };

const bucketsValidator = v.object({
	hasOrg: v.number(),
	stamp: v.number(),
	fleet: v.number(),
	conflict: v.number(),
	orgInactive: v.number(),
	parentNameOnly: v.number(),
	personOnly: v.number(),
	noEvidence: v.number(),
	diaryClash: v.number(),
});

type Row =
	| Doc<"memories">
	| Doc<"messages">
	| Doc<"messageReceipts">
	| Doc<"diary">;

/** What the row itself holds in its organisation columns (an ID, a name). */
function orgColumnsOf(
	table: Table,
	row: Row,
): { id: string | undefined; name: string | undefined } {
	const r = row as {
		clerkOrgId?: string;
		orgId?: string;
		tenantOrgId?: string;
		tenantId?: string;
	};
	switch (table) {
		case "memories":
			return { id: r.clerkOrgId, name: undefined };
		case "diary":
			return { id: r.clerkOrgId, name: r.orgId };
		default:
			return { id: r.tenantOrgId, name: r.tenantId };
	}
}

/** The IDs a row carries: the organisations they name, and whether one is a person. */
type Evidence = { orgs: Set<string>; person: boolean };
const noIds = (): Evidence => ({ orgs: new Set(), person: false });

type Reader = {
	db: DatabaseReader;
	/** Read on first need: a page where no ID names an organisation asks for none. */
	operatorOrgId: () => Promise<string>;
	agentOrgs: Map<string, string | undefined>;
	/** permanent org ID -> the current name and state of its mapping */
	mappings: Map<string, { slug: string; isActive: boolean }>;
};

async function mappingsById(
	db: DatabaseReader,
	door: string,
): Promise<Reader["mappings"]> {
	const byId: Reader["mappings"] = new Map();
	for (const row of await loadMappingRows(db)) {
		if (row.clerkOrgId === undefined) continue;
		const known = byId.get(row.clerkOrgId);
		if (known?.isActive && row.isActive) {
			throw new ConvexError(
				`DUPLICATE_ACTIVE_ORG_ID: ${door}: two active mappings carry the organisation ID ${row.clerkOrgId}. Refusing the run.`,
			);
		}
		if (known?.isActive) continue;
		byId.set(row.clerkOrgId, {
			slug: row.clerkOrgSlug,
			isActive: row.isActive,
		});
	}
	return byId;
}

export async function readerOf(
	db: DatabaseReader,
	door: string,
	lookUpOperator: () => Promise<string> = () => requireOperatorOrgId(db, door),
): Promise<Reader> {
	let operator: Promise<string> | undefined;
	return {
		db,
		operatorOrgId: () => {
			operator ??= lookUpOperator();
			return operator;
		},
		agentOrgs: new Map(),
		mappings: await mappingsById(db, door),
	};
}

/** The permanent org ID of the agents row `value` is the ID of, if it is one. */
async function orgOfAgent(
	r: Reader,
	value: string | undefined,
): Promise<string | undefined> {
	if (value === undefined) return undefined;
	const id = r.db.normalizeId("agents", value);
	if (id === null) return undefined;
	if (!r.agentOrgs.has(id)) {
		r.agentOrgs.set(id, (await r.db.get(id))?.clerkOrgId || undefined);
	}
	return r.agentOrgs.get(id);
}

/** A label field is read only when it IS an ID (a person subject), never as a name. */
function addPerson(e: Evidence, value: string | undefined): void {
	if (value !== undefined && isPersonSubject(value)) e.person = true;
}

/** An ID field: a person subject, or an agents row ID. */
async function addId(
	r: Reader,
	e: Evidence,
	value: string | undefined,
): Promise<void> {
	addPerson(e, value);
	const org = await orgOfAgent(r, value);
	if (org !== undefined) e.orgs.add(org);
}

async function addNamespace(
	r: Reader,
	e: Evidence,
	namespace: string,
): Promise<void> {
	const [root, segment] = (namespace ?? "").split("/");
	if (segment === undefined || segment === "") return;
	if (root === "orchestrator") {
		const org = await orgOfAgent(r, segment);
		if (org !== undefined) e.orgs.add(org);
	}
	if (root === "team" || root === "project") {
		// An org ID by its shape, or because a mapping holds it; a slug is a name.
		if (CLERK_ORG_ID_PATTERN.test(segment) || r.mappings.has(segment)) {
			e.orgs.add(segment);
		}
	}
}

async function decide(r: Reader, e: Evidence): Promise<Verdict> {
	if (e.orgs.size > 1) return { kind: "conflict" };
	const [orgId] = e.orgs;
	if (orgId === undefined) {
		return { kind: e.person ? "personOnly" : "noEvidence" };
	}
	const operatorId = await r.operatorOrgId();
	if (sameOrg({ id: orgId }, { id: operatorId })) return { kind: "fleet" };
	const mapping = r.mappings.get(orgId);
	return mapping?.isActive
		? { kind: "stamp", orgId, orgSlug: mapping.slug }
		: { kind: "orgInactive" };
}

/** The verdict of one author ID alone (an agents row ID), on any table. */
export async function verdictOfAuthorId(
	r: Reader,
	authorId: string,
): Promise<Verdict> {
	const e = noIds();
	await addId(r, e, authorId);
	return await decide(r, e);
}

async function messageEvidence(
	r: Reader,
	message: Doc<"messages">,
): Promise<Evidence> {
	const e = noIds();
	await addId(r, e, message.fromId);
	addPerson(e, message.from);
	return e;
}

async function receiptVerdict(
	r: Reader,
	receipt: Doc<"messageReceipts">,
): Promise<Verdict> {
	const message = receipt.messageId ? await r.db.get(receipt.messageId) : null;
	if (message === null) return { kind: "noEvidence" };
	const { id, name } = orgColumnsOf("messages", message);
	if (id === undefined && name !== undefined) return { kind: "parentNameOnly" };
	const verdict = await decide(
		r,
		id !== undefined
			? { orgs: new Set([id]), person: false }
			: await messageEvidence(r, message),
	);
	if (verdict.kind !== "stamp") return verdict;
	return (await isThirdOrgRecipient(r, receipt, verdict.orgId))
		? { kind: "conflict" }
		: verdict;
}

/** Is the receipt's recipient an agent of neither this organisation nor the operator's? */
export async function isThirdOrgRecipient(
	r: Reader,
	receipt: Doc<"messageReceipts">,
	orgId: string,
): Promise<boolean> {
	const recipientOrg = await orgOfAgent(r, receipt.recipientId);
	return (
		recipientOrg !== undefined &&
		!sameOrg({ id: recipientOrg }, { id: orgId }) &&
		!sameOrg({ id: recipientOrg }, { id: await r.operatorOrgId() })
	);
}

/** The one decision, on a row taken as unstamped. Shared by `run` and `revert`. */
async function proofOf(r: Reader, table: Table, row: Row): Promise<Verdict> {
	switch (table) {
		case "memories": {
			const m = row as Doc<"memories">;
			const e = noIds();
			await addId(r, e, m.createdById);
			addPerson(e, m.createdBy);
			await addNamespace(r, e, m.namespace);
			return await decide(r, e);
		}
		case "messages":
			return await decide(r, await messageEvidence(r, row as Doc<"messages">));
		case "messageReceipts":
			return await receiptVerdict(r, row as Doc<"messageReceipts">);
		case "diary": {
			const d = row as Doc<"diary">;
			const e = noIds();
			await addId(r, e, d.createdById);
			addPerson(e, d.createdBy);
			return await decide(r, e);
		}
	}
}

/** Does the organisation already hold an entry that day? An unstamped row is in none. */
async function diaryDayTaken(
	db: DatabaseReader,
	date: string,
	orgId: string,
): Promise<boolean> {
	const rows = await db
		.query("diary")
		.withIndex("by_date", (q) => q.eq("date", date))
		.take(DIARY_DAY_READ_CAP + 1);
	if (rows.length > DIARY_DAY_READ_CAP) {
		throw new ConvexError(
			`SCAN_CAP_EXCEEDED: clientRowOrgStamp: diary holds more than ${DIARY_DAY_READ_CAP} entries on ${date}; refusing to decide from a truncated read.`,
		);
	}
	return rows.some((row) => sameOrg({ id: row.clerkOrgId }, { id: orgId }));
}

/**
 * The verdict on a row taken as unstamped, the day clash of a diary entry included.
 * The one function `run` writes from and tenantOrgIdInvariant:count counts with.
 * `taken` holds the (organisation, day) pairs the calling page already fills.
 */
export async function verdictOfUnstamped(
	r: Reader,
	table: StampTable,
	row: Row,
	taken: Set<string>,
): Promise<Verdict> {
	const verdict = await proofOf(r, table, row);
	if (verdict.kind !== "stamp" || table !== "diary") return verdict;
	const { date } = row as Doc<"diary">;
	return (await claimDiaryDay(r.db, date, verdict.orgId, taken))
		? verdict
		: { kind: "diaryClash" };
}

/** Takes the organisation's day for this page. False: it already has an entry. */
export async function claimDiaryDay(
	db: DatabaseReader,
	date: string,
	orgId: string,
	taken: Set<string>,
): Promise<boolean> {
	const slot = JSON.stringify([orgId, date]);
	if (taken.has(slot) || (await diaryDayTaken(db, date, orgId))) return false;
	taken.add(slot);
	return true;
}

async function writeStamp(
	ctx: MutationCtx,
	table: Table,
	id: string,
	{ orgId, orgSlug }: Stamp,
): Promise<void> {
	switch (table) {
		case "memories":
			await ctx.db.patch(id as Id<"memories">, { clerkOrgId: orgId });
			return;
		case "messages":
			await ctx.db.patch(id as Id<"messages">, {
				tenantId: orgSlug,
				tenantOrgId: orgId,
			});
			return;
		case "messageReceipts":
			await ctx.db.patch(id as Id<"messageReceipts">, {
				tenantId: orgSlug,
				tenantOrgId: orgId,
			});
			return;
		case "diary":
			await ctx.db.patch(id as Id<"diary">, {
				orgId: orgSlug,
				clerkOrgId: orgId,
			});
	}
}

async function clearStamp(
	ctx: MutationCtx,
	table: Table,
	id: string,
): Promise<void> {
	switch (table) {
		case "memories":
			await ctx.db.patch(id as Id<"memories">, { clerkOrgId: undefined });
			return;
		case "messages":
			await ctx.db.patch(id as Id<"messages">, {
				tenantId: undefined,
				tenantOrgId: undefined,
			});
			return;
		case "messageReceipts":
			await ctx.db.patch(id as Id<"messageReceipts">, {
				tenantId: undefined,
				tenantOrgId: undefined,
			});
			return;
		case "diary":
			await ctx.db.patch(id as Id<"diary">, {
				orgId: undefined,
				clerkOrgId: undefined,
			});
	}
}

// memories and messages carry whole bodies: a smaller default keeps a page inside the
// read budget.
const defaultPageSize = (table: Table) =>
	table === "memories" || table === "messages" ? 50 : 100;

export const run = internalMutation({
	args: {
		table: tableValidator,
		cursor: v.optional(v.union(v.string(), v.null())),
		pageSize: v.optional(v.number()),
		dryRun: v.optional(v.boolean()),
	},
	returns: v.object({
		table: tableValidator,
		dryRun: v.boolean(),
		examined: v.number(),
		buckets: bucketsValidator,
		written: v.number(),
		/** per organisation, the rows of this page that become its own */
		perOrg: v.array(
			v.object({ orgId: v.string(), orgSlug: v.string(), rows: v.number() }),
		),
		/** the rows stamped (or, on a dry run, that would be): `revert` takes them */
		ids: v.array(v.string()),
		isDone: v.boolean(),
		nextCursor: v.union(v.string(), v.null()),
	}),
	handler: async (ctx, args) => {
		const dryRun = args.dryRun !== false;
		const reader = await readerOf(ctx.db, "migrations/clientRowOrgStamp:run");
		// A writing door refuses an unclear operator org before it reads a row.
		await reader.operatorOrgId();
		const page = await ctx.db.query(args.table).paginate({
			numItems: pageSizeOf(args.pageSize ?? defaultPageSize(args.table)),
			cursor: args.cursor ?? null,
		});
		const buckets = {
			hasOrg: 0,
			stamp: 0,
			fleet: 0,
			conflict: 0,
			orgInactive: 0,
			parentNameOnly: 0,
			personOnly: 0,
			noEvidence: 0,
			diaryClash: 0,
		};
		const perOrg = new Map<string, Stamp & { rows: number }>();
		const ids: string[] = [];
		// (organisation, day) pairs this page fills, so a dry run counts as a real run.
		const taken = new Set<string>();
		let written = 0;
		for (const row of page.page as Row[]) {
			const has = orgColumnsOf(args.table, row);
			const verdict: Verdict | { kind: "hasOrg" } =
				has.id !== undefined || has.name !== undefined
					? { kind: "hasOrg" }
					: await verdictOfUnstamped(reader, args.table, row, taken);
			buckets[verdict.kind] += 1;
			if (verdict.kind !== "stamp") continue;
			const { orgId, orgSlug } = verdict;
			const entry = perOrg.get(orgId) ?? { orgId, orgSlug, rows: 0 };
			entry.rows += 1;
			perOrg.set(orgId, entry);
			ids.push(row._id);
			if (!dryRun) {
				await writeStamp(ctx, args.table, row._id, { orgId, orgSlug });
				written += 1;
			}
		}
		return {
			table: args.table,
			dryRun,
			examined: page.page.length,
			buckets,
			written,
			perOrg: [...perOrg.values()],
			ids,
			isDone: page.isDone,
			nextCursor: page.isDone ? null : page.continueCursor,
		};
	},
});

export const revert = internalMutation({
	args: {
		table: tableValidator,
		ids: v.array(v.string()),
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
		const dryRun = args.dryRun !== false;
		if (args.ids.length > MAX_REVERT_IDS) {
			throw new ConvexError(
				`migrations/clientRowOrgStamp:revert: at most ${MAX_REVERT_IDS} ids per call (got ${args.ids.length}).`,
			);
		}
		const reader = await readerOf(
			ctx.db,
			"migrations/clientRowOrgStamp:revert",
		);
		await reader.operatorOrgId();
		let revertible = 0;
		let reverted = 0;
		let changedSince = 0;
		let missing = 0;
		for (const raw of new Set(args.ids)) {
			const id = ctx.db.normalizeId(args.table, raw);
			const row = id === null ? null : ((await ctx.db.get(id)) as Row | null);
			if (row === null) {
				missing += 1;
				continue;
			}
			const has = orgColumnsOf(args.table, row);
			const verdict = await proofOf(reader, args.table, row);
			if (
				verdict.kind !== "stamp" ||
				has.id !== verdict.orgId ||
				has.name !== (args.table === "memories" ? undefined : verdict.orgSlug)
			) {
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
			requested: args.ids.length,
			revertible,
			reverted,
			changedSince,
			missing,
		};
	},
});
