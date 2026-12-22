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
//                      recipient agent of a third organisation, or a message whose name
//                      disagrees with its author's organisation);
//   orgInactive        no active mapping carries the named ID;
//   personOneOrg / personSeveralOrgs / personNoOrg
//                      only a person is named. A present membership does not prove where
//                      an old row was written, so these are counted and never written;
//   noEvidence         no ID names an organisation (a name, nothing, a dangling ID);
//   diaryClash         the organisation already has an entry for that orchestrator and
//                      day; a second one would shadow it on `diary:get` / `diary:write`.
// COLUMNS WRITTEN (the ones the readers compare): memories `clerkOrgId`; messages and
// messageReceipts `tenantOrgId` + `tenantId`; diary `clerkOrgId` + `orgId`. The name is
// read from the ID through the mapping.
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
import { lookupOrgMapping } from "../lib/authOrgMapping";
import { requireOperatorOrgId } from "../lib/operatorOrg";
import { CLERK_ORG_ID_PATTERN } from "../lib/orgClerkId";
import { pageSizeOf } from "./fleetWriteStamp";
import { isPersonSubject } from "./tenantOrgIdInvariant";

const tableValidator = v.union(
	v.literal("memories"),
	v.literal("messages"),
	v.literal("messageReceipts"),
	v.literal("diary"),
);
type Table = "memories" | "messages" | "messageReceipts" | "diary";

const MAX_REVERT_IDS = 200;
const MEMBERSHIP_READ_CAP = 20;

type Skip =
	| "hasOrg"
	| "fleet"
	| "conflict"
	| "orgInactive"
	| "personOneOrg"
	| "personSeveralOrgs"
	| "personNoOrg"
	| "noEvidence"
	| "diaryClash";

type Stamp = { orgId: string; orgSlug: string };
type Verdict = ({ kind: "stamp" } & Stamp) | { kind: Skip };

const bucketsValidator = v.object({
	hasOrg: v.number(),
	stamp: v.number(),
	fleet: v.number(),
	conflict: v.number(),
	orgInactive: v.number(),
	personOneOrg: v.number(),
	personSeveralOrgs: v.number(),
	personNoOrg: v.number(),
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

/** The IDs a row carries: the organisations they name, and the persons. */
type Evidence = { orgs: Set<string>; persons: Set<string> };
const noIds = (): Evidence => ({ orgs: new Set(), persons: new Set() });

type Reader = {
	db: DatabaseReader;
	operatorOrgId: string;
	agentOrgs: Map<string, string | undefined>;
	mappings: Map<string, Stamp | null>;
};

async function readerOf(db: DatabaseReader, door: string): Promise<Reader> {
	return {
		db,
		operatorOrgId: await requireOperatorOrgId(db, door),
		agentOrgs: new Map(),
		mappings: new Map(),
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
	if (value !== undefined && isPersonSubject(value)) {
		e.persons.add(value.replace(/^user:/, ""));
	}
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
	const [root, segment] = namespace.split("/");
	if (segment === undefined || segment === "") return;
	if (root === "orchestrator") {
		const org = await orgOfAgent(r, segment);
		if (org !== undefined) e.orgs.add(org);
	}
	if (root === "team" || root === "project") {
		// An org ID by its shape, or because a mapping holds it; a slug is a name.
		if (
			CLERK_ORG_ID_PATTERN.test(segment) ||
			(await lookupOrgMapping(r, { clerkOrgId: segment })) !== null
		) {
			e.orgs.add(segment);
		}
	}
}

async function activeStampOf(r: Reader, orgId: string): Promise<Stamp | null> {
	let known = r.mappings.get(orgId);
	if (known === undefined) {
		const row = await lookupOrgMapping(r, { clerkOrgId: orgId });
		known = row?.isActive ? { orgId, orgSlug: row.clerkOrgSlug } : null;
		r.mappings.set(orgId, known);
	}
	return known;
}

async function personVerdict(
	r: Reader,
	persons: Set<string>,
): Promise<Verdict> {
	const orgs = new Set<string>();
	for (const clerkUserId of persons) {
		const rows = await r.db
			.query("orgMembership")
			.withIndex("by_user", (q) => q.eq("clerkUserId", clerkUserId))
			.take(MEMBERSHIP_READ_CAP);
		for (const m of rows) {
			if (m.deletedAt === undefined && m.clerkOrgId !== undefined) {
				orgs.add(m.clerkOrgId);
			}
		}
	}
	if (orgs.size === 0) return { kind: "personNoOrg" };
	return { kind: orgs.size === 1 ? "personOneOrg" : "personSeveralOrgs" };
}

async function decide(r: Reader, e: Evidence): Promise<Verdict> {
	if (e.orgs.size > 1) return { kind: "conflict" };
	const [orgId] = e.orgs;
	if (orgId === undefined) {
		return e.persons.size > 0
			? await personVerdict(r, e.persons)
			: { kind: "noEvidence" };
	}
	if (sameOrg({ id: orgId }, { id: r.operatorOrgId })) return { kind: "fleet" };
	const stamp = await activeStampOf(r, orgId);
	return stamp === null ? { kind: "orgInactive" } : { kind: "stamp", ...stamp };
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
	const message = await r.db.get(receipt.messageId);
	if (message === null) return { kind: "noEvidence" };
	const verdict = await decide(
		r,
		message.tenantOrgId !== undefined
			? { orgs: new Set([message.tenantOrgId]), persons: new Set() }
			: await messageEvidence(r, message),
	);
	if (verdict.kind !== "stamp") return verdict;
	// A message that only names an organisation must name the proven one.
	if (
		message.tenantOrgId === undefined &&
		message.tenantId !== undefined &&
		message.tenantId !== verdict.orgSlug
	) {
		return { kind: "conflict" };
	}
	const recipientOrg = await orgOfAgent(r, receipt.recipientId);
	if (
		recipientOrg !== undefined &&
		!sameOrg({ id: recipientOrg }, { id: verdict.orgId }) &&
		!sameOrg({ id: recipientOrg }, { id: r.operatorOrgId })
	) {
		return { kind: "conflict" };
	}
	return verdict;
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

/** Does the organisation already hold another entry for this orchestrator and day? */
async function diaryTaken(
	db: DatabaseReader,
	row: Doc<"diary">,
	orgId: string,
): Promise<boolean> {
	const rows = await db
		.query("diary")
		.withIndex("by_org_orchestrator_date_clerk_id", (q) =>
			q
				.eq("clerkOrgId", orgId)
				.eq("orchestrator", row.orchestrator)
				.eq("date", row.date),
		)
		.take(2);
	return rows.some((other) => other._id !== row._id);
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
			personOneOrg: 0,
			personSeveralOrgs: 0,
			personNoOrg: 0,
			noEvidence: 0,
			diaryClash: 0,
		};
		const perOrg = new Map<string, Stamp & { rows: number }>();
		const ids: string[] = [];
		// Diary slots this page fills, so a dry run counts what a real run would.
		const taken = new Set<string>();
		let written = 0;
		for (const row of page.page as Row[]) {
			const has = orgColumnsOf(args.table, row);
			let verdict: Verdict =
				has.id !== undefined || has.name !== undefined
					? { kind: "hasOrg" }
					: await proofOf(reader, args.table, row);
			if (verdict.kind === "stamp" && args.table === "diary") {
				const d = row as Doc<"diary">;
				const slot = JSON.stringify([verdict.orgId, d.orchestrator, d.date]);
				if (taken.has(slot) || (await diaryTaken(ctx.db, d, verdict.orgId))) {
					verdict = { kind: "diaryClash" };
				} else {
					taken.add(slot);
				}
			}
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
