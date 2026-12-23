// eraseRow — the ONE erase mechanism of the tenant tables. Task
// k170t9bg650dyw6hxjj627p9fx8hhpeq (Pi 2026-11-03).
//
// THE RULE. An organisation admin erases any row of its organisation; any author erases the
// rows it wrote — a person by its verified subject ("user:<subject>"), an AGENT by its
// agents-row ID (the agent the transport verified for the seat, never a name the caller
// typed); another organisation and a same-organisation non-author are refused, typed
// (`RBAC_DENIED`), row unchanged. A real erase: the row and the rows that only exist for it
// are DELETED (and a memory's search entry is purged); nothing is flagged.
//
// ORDER of the decision (performErase): the row's STORED org ID against the caller's org ID
// (by ID, never by slug label) -> admin, or author by stored ID -> the per-table erase. Every
// comparison is made by @vantageos/cloud-identity (assertTargetBelongsTo, assertOrgAdmin) on IDs.
// A row with no stored author ID (written before the column, or by a seat that presented no
// agent proof) is erasable by an organisation admin only.
//
// SCOPE. `ERASE_COVERED` and `ERASE_SKIPPED` partition the tenant tables DERIVED from
// convex/schema.ts (convex/migrations/tenantOrgIdInvariant.ts `deriveTenantTables`); the test
// convex/__tests__/tenantEraseCoverage.test.ts fails when a tenant table is in neither, so a
// new tenant table cannot ship without a written decision. A table is SKIPPED only with a
// reason: its deletion is a revocation (credentials, sessions, identity), it is derived
// from another row, it is a system log, or it is configuration with its own remove door.
//
// WHO IS THE CALLER (resolveEraseCaller) — three transports, one outcome:
//   session  the caller's own Clerk session (dashboard, or the MCP forwarding a Clerk-JWT
//            bearer's own JWT): org, role and subject from the verified claims.
//   person   a person signed in through the MCP OAuth flow: the fleet service account is the
//            transport and the bearer hash (`verifiedPerson`) is re-read to a token row.
//   agent    a seat: the service account acting for its organisation plus the agent the
//            transport verified (`verifiedActor`); judged by the one agent-proof check.
// The fleet service account WITHOUT either proof is refused; the operator reaches every org
// through the internal fleet door only.

import {
	type ActingPrincipal,
	assertOrgAdmin,
	assertTargetBelongsTo,
	isPersonActorName,
	personActorName,
	requireServiceAccountStanding,
	resolveActingPrincipal,
} from "@vantageos/cloud-identity";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { deleteBodyChunks } from "../briefingNoteBodies";
import { internal } from "../_generated/api";
import { unblockWaitersOn } from "../tasks";
import {
	ORG_ADMIN_ROLES,
	type OrgScope,
	type VerifiedActor,
	refusalError,
} from "./auth";
import { removeEdgesOfChild, syncEdgesOfChild } from "./dependencyEdges";
import { wireIdentityRefusal } from "./identityRefusalWire";
import { orgByIdPrincipalLookups } from "./orgIdLookups";
import { personPrincipalLookups, requireVerifiedActorPrincipal } from "./actingPrincipal";
import { resolveVerifiedPerson, type VerifiedPerson } from "./personPrincipal";

// ── the policy table ─────────────────────────────────────────────────────────────────
export const ERASE_TABLES = [
	"memories",
	"messages",
	"missions",
	"tasks",
	"recurringTasks",
	"briefingNotes",
	"diary",
	"debateRooms",
	"issues",
	"businessUnits",
	"debateTemplates",
] as const;
export type EraseTable = (typeof ERASE_TABLES)[number];

export type ErasePolicy = {
	/** the row's tenant column holding the permanent Clerk org ID */
	orgField: "clerkOrgId" | "tenantOrgId";
	/** the column holding the author BY ID, or null when no author exists by design */
	authorField: string | null;
	/**
	 * the display-label column of the author. It is read for ONE purpose: a row written before
	 * `authorField` existed whose label is a PERSON actor name ("user:<subject>") names its
	 * author, because that spelling is reserved (no agent can be registered under it) and the
	 * write path forces it equal to the verified subject. An agent label is never an author.
	 */
	labelField: string | null;
	/** why the table has no author (written; required when authorField is null) */
	authorlessReason?: string;
};

export const ERASE_COVERED: Record<EraseTable, ErasePolicy> = {
	memories: { orgField: "clerkOrgId", authorField: "createdById", labelField: "createdBy" },
	messages: { orgField: "tenantOrgId", authorField: "fromId", labelField: "from" },
	missions: { orgField: "clerkOrgId", authorField: "createdById", labelField: "createdBy" },
	tasks: { orgField: "clerkOrgId", authorField: "createdById", labelField: "createdBy" },
	recurringTasks: { orgField: "clerkOrgId", authorField: "createdById", labelField: "createdBy" },
	briefingNotes: { orgField: "clerkOrgId", authorField: "createdById", labelField: "createdBy" },
	diary: { orgField: "clerkOrgId", authorField: "createdById", labelField: "createdBy" },
	debateRooms: { orgField: "tenantOrgId", authorField: "createdById", labelField: "createdBy" },
	issues: {
		orgField: "clerkOrgId",
		authorField: null,
		labelField: null,
		authorlessReason:
			"an issue row mirrors a GitHub issue written by the webhook, so no person or agent of the organisation authored it; only an organisation admin may erase it",
	},
	businessUnits: {
		orgField: "clerkOrgId",
		authorField: null,
		labelField: null,
		authorlessReason:
			"a business unit is organisation structure kept by its admins (ownerId names the unit's owner, not an author of the row); only an organisation admin may erase it",
	},
	debateTemplates: {
		orgField: "tenantOrgId",
		authorField: null,
		labelField: null,
		authorlessReason:
			"a debate template is organisation configuration upserted by its admins (updatedBy is the last editor, not the creator); only an organisation admin may erase it",
	},
};

const REVOCATION =
	"deleting this row is a revocation or an identity change handled by its own door (a revoke / remove / unlink), not an erase of authored content";
const DERIVED =
	"the row exists only for another row and is deleted with it by that table's erase";
const SYSTEM_LOG =
	"the row is a system-written record (telemetry, audit, staging) with no authored content and no author";

export const ERASE_SKIPPED: Record<string, string> = {
	messageReceipts: `${DERIVED}: the receipts of a message go with the message (messages cascade)`,
	bulk_complete_runs: `${SYSTEM_LOG}: an audit record of one bulk-complete operation`,
	tool_usage: `${SYSTEM_LOG}: one telemetry row per tool call`,
	githubRepoMapping: `configuration with its own org-scoped remove door (githubRepoMapping:remove): it maps a repository to an orchestrator and holds no authored content`,
	githubOwnerBindings: `${REVOCATION}: a GitHub owner binding is revoked through its binding door`,
	kbUploads: `${SYSTEM_LOG}: upload staging for the knowledge-base pipeline`,
	uploadTickets: `${SYSTEM_LOG}: a short-lived upload ticket`,
	oauth_person_codes: `${REVOCATION}: an OAuth authorisation code is a credential`,
	oauth_access_tokens: `${REVOCATION}: an access token is a credential, revoked through the OAuth revoke door`,
	oauth_refresh_tokens: `${REVOCATION}: a refresh token is a credential, revoked through the OAuth revoke door`,
	oauth_scope_profiles: `${REVOCATION}: a scope profile is the rights definition of a class of connections (rights-change rule)`,
	iframeEmbedSessions: `${REVOCATION}: an embed session is a credential, expired or revoked through its own door`,
	memberWriterRoles: `${REVOCATION}: a writer role is a person's authority in the organisation, changed through the roles door`,
	client_org_mapping: `${REVOCATION}: the organisation mapping is the fleet-owned definition of the tenant itself`,
	orgMembership: `${REVOCATION}: a membership row mirrors Clerk and is changed by the Clerk membership webhook`,
	okfDurableExportProgress: `${SYSTEM_LOG}: export job progress`,
	okfDurableExportEntries: `${SYSTEM_LOG}: export job staging entries`,
	agents: `${REVOCATION}: an agent is an identity; it is deactivated through the agent registry door`,
	agent_relations: `${REVOCATION}: a parent-child agent relation is identity structure changed through the agent registry`,
	agentLinks: `${REVOCATION}: a link between two agents is a grant, revoked through the agent-link door`,
	agent_credentials: `${REVOCATION}: an agent credential is revoked through the agent credential door`,
	queue_coordinators: `${REVOCATION}: a queue coordinator row is a grant of authority over the organisation task queues, changed only through its set door (clientOrgMapping:setQueueCoordinators)`,
	organization_requests: `the operator's decision record about a person who asked for an organisation: it is not content of the organisation it names, and its admin does not erase it; the operator admin deletes one through organizationRequests:deleteOrganizationRequest, and the retention purge deletes it at its date`,
	debateSettings: `configuration singleton per organisation (limits), reset through its upsert door; it holds no authored content`,
};

export type EraseInventory = {
	covered: { table: string; orgField: string; authorField: string | null }[];
	skipped: { table: string; reason: string }[];
	uncovered: string[];
};

/** The partition of the derived tenant tables; `uncovered` must be empty. */
export function eraseInventory(derived: { table: string }[]): EraseInventory {
	const covered: EraseInventory["covered"] = [];
	const skipped: EraseInventory["skipped"] = [];
	const uncovered: string[] = [];
	for (const { table } of derived) {
		const policy = (ERASE_COVERED as Record<string, ErasePolicy | undefined>)[table];
		if (policy !== undefined) {
			covered.push({
				table,
				orgField: policy.orgField,
				authorField: policy.authorField,
			});
		} else if (ERASE_SKIPPED[table] !== undefined) {
			skipped.push({ table, reason: ERASE_SKIPPED[table] });
		} else {
			uncovered.push(table);
		}
	}
	return { covered, skipped, uncovered };
}

// ── who is the caller ────────────────────────────────────────────────────────────────
export type EraseCaller =
	| { kind: "fleet" }
	| {
			kind: "principal";
			/** the acting principal the identity package resolved BY ID (person or agent) */
			principal: ActingPrincipal;
			via: "session" | "person" | "agent";
	  };

/** The fleet SERVICE ACCOUNT as transport (plain, or acting for an organisation). */
export function requireServiceAccount(transport: OrgScope, door: string): void {
	if (transport.serviceTransport === true) return;
	try {
		requireServiceAccountStanding(transport, door);
	} catch (err: unknown) {
		throw wireIdentityRefusal(err);
	}
}

export async function resolveEraseCaller(
	ctx: MutationCtx,
	/** the scope the door already resolved (and refused on) with `withOrgScope` */
	scope: OrgScope,
	args: {
		door: string;
		verifiedPerson?: VerifiedPerson;
		verifiedActor?: VerifiedActor;
	},
): Promise<EraseCaller> {
	const { door } = args;

	// PERSON bearer: the service account carries the bearer hash; the person is rebuilt from
	// its token row and proven in its org by ID.
	if (args.verifiedPerson !== undefined) {
		requireServiceAccount(scope, door);
		const person = await resolveVerifiedPerson(ctx, scope, args.verifiedPerson, {
			door,
		});
		const acting = await resolveActingPrincipal(
			{
				kind: "person",
				personId: person.userId ?? "",
				verifiedOrgId: person.orgClerkId ?? "",
				verifiedOrgRole: person.orgRole,
			},
			personPrincipalLookups(ctx, person.userId),
			door,
		);
		if (!acting.ok) throw refusalError(acting.refusal);
		return { kind: "principal", principal: acting.principal, via: "person" };
	}

	// AGENT (a seat): the agent the transport verified, resolved BY ID through the package
	// (active agent row of the acting org, believed from the service account only). An agent is
	// never an organisation admin.
	if (args.verifiedActor !== undefined) {
		const principal = await requireVerifiedActorPrincipal(
			ctx,
			scope,
			args.verifiedActor,
			door,
		);
		return { kind: "principal", principal, via: "agent" };
	}

	// SESSION: the caller's own verified Clerk claims, as `withOrgScope` resolved them (org
	// by permanent ID, subject, role claim). The service account carries no member role and
	// no person row, so with no proof it resolves to no principal and is refused by the
	// package; a seat acting for an org without an agent proof is refused the same way.
	const acting = await resolveActingPrincipal(
		{
			kind: "person",
			personId: scope.userId,
			verifiedOrgId: scope.orgClerkId ?? "",
			verifiedOrgRole: scope.orgRole,
		},
		personPrincipalLookups(ctx, scope.userId),
		door,
	);
	if (!acting.ok) throw refusalError(acting.refusal);
	return { kind: "principal", principal: acting.principal, via: "session" };
}

/**
 * The stored author of a row, in the principal's ID space: the stored author ID, else (a
 * legacy row) a PERSON-spelled label; then an agent's stored ID is its agents-row `_id` (the
 * principal's `principalId`) while a person's stored author is the reserved actor name
 * "user:<subject>" and the person principal's ID is the bare verified subject.
 */
function authorInPrincipalSpace(
	row: Record<string, unknown>,
	policy: Pick<ErasePolicy, "authorField" | "labelField">,
): string | null {
	const byId = policy.authorField === null ? undefined : row[policy.authorField];
	if (typeof byId === "string" && byId !== "") {
		return isPersonActorName(byId) ? byId.slice(personActorName("").length) : byId;
	}
	const label = policy.labelField === null ? undefined : row[policy.labelField];
	return typeof label === "string" && isPersonActorName(label)
		? label.slice(personActorName("").length)
		: null;
}

/**
 * The decision, shared by every table and by the memory redact door, taken by the identity
 * package on STORED IDs only: the row's org ID against the principal's (a missing row has no
 * org and is refused like another org's, so there is no existence oracle), then an
 * organisation admin of that org, else the row's stored author (`ownerOnly`). A row with no
 * stored author is therefore an admin's alone. Throws the package's typed `RBAC_DENIED`.
 */
export async function assertMayErase(
	ctx: MutationCtx,
	caller: EraseCaller,
	row: Record<string, unknown> | null,
	policy: Pick<ErasePolicy, "orgField" | "authorField" | "labelField">,
	door: string,
): Promise<void> {
	if (caller.kind === "fleet") return;
	const lookups = orgByIdPrincipalLookups(ctx);
	const rowOrg = row === null ? undefined : row[policy.orgField];
	const orgId = typeof rowOrg === "string" ? rowOrg : null;
	const inOrg = await assertTargetBelongsTo(caller.principal, { orgId }, lookups, {
		door,
	});
	if (!inOrg.ok) throw refusalError(inOrg.refusal);
	const admin = assertOrgAdmin(caller.principal, orgId, {
		adminRoles: ORG_ADMIN_ROLES,
		door,
	});
	if (admin.ok) return;
	const authored = await assertTargetBelongsTo(
		caller.principal,
		{
			orgId,
			ownerId: row === null ? null : authorInPrincipalSpace(row, policy),
		},
		lookups,
		{ door, ownerOnly: true },
	);
	if (!authored.ok) throw refusalError(authored.refusal);
}

// ── the erase itself ─────────────────────────────────────────────────────────────────
export type EraseOutcome = {
	table: EraseTable;
	rowId: string;
	erased: true;
	cascaded: Record<string, number>;
};

/**
 * Applies the rule and the table's erase. `rowId` is whatever the caller sent: an id of
 * another table, or one that does not exist, is refused like a row of another org.
 */
export type EraseDecision = {
	outcome: EraseOutcome;
	/**
	 * The rows the DOOR deletes, in its own handler body, after every cascade here has run:
	 * the target, and for a memory every version of its chain. This function removes the
	 * children and releases the references and never deletes these.
	 */
	targets: string[];
};

export async function performErase(
	ctx: MutationCtx,
	args: { table: EraseTable; rowId: string; caller: EraseCaller; door: string },
): Promise<EraseDecision> {
	const { table, caller, door } = args;
	const policy = ERASE_COVERED[table];
	const id = ctx.db.normalizeId(table, args.rowId) as string | null;
	const row =
		id === null
			? null
			: ((await ctx.db.get(id as never)) as Record<string, unknown> | null);
	await assertMayErase(ctx, caller, row, policy, door);
	if (id === null || row === null) {
		throw new ConvexError(
			`ERASE_ROW_NOT_FOUND: ${table} row ${args.rowId} does not exist — ${JSON.stringify({ table, door })}`,
		);
	}
	if (table === "memories") {
		// A memory is erased with EVERY version of its "updates" chain, or not at all.
		const chain = await memoryChainMayErase(ctx, caller, row as Doc<"memories">, door);
		let searchEntries = 0;
		for (const version of chain) {
			const c = await eraseTableRow(
				ctx,
				table,
				version._id,
				version as unknown as Record<string, unknown>,
			);
			searchEntries += c.searchEntry ?? 0;
		}
		return {
			outcome: {
				table,
				rowId: id,
				erased: true,
				cascaded: { searchEntry: searchEntries, memoryVersions: chain.length },
			},
			targets: chain.map((version) => version._id as string),
		};
	}
	const cascaded = await eraseTableRow(ctx, table, id, row);
	return { outcome: { table, rowId: id, erased: true, cascaded }, targets: [id] };
}

// ── the "updates" chain of a memory ──────────────────────────────────────────────────
// storeMemory with an "updates" relation writes a NEW row holding `relations: [{ type:
// "updates", targetId: <older> }]` and flips the older to isLatest=false; the older row keeps
// its content and holds NO pointer to the newer one. So the older versions are read by
// following `relations`, and the newer ones can only be found by reading the rows that name
// the version as a target. No index holds that edge (an array of objects is not indexable);
// the newer rows are therefore read from the namespace of each version of the chain through
// `by_namespace` (both isLatest values), bounded by CHAIN_SCAN_CAP per read and REFUSED, never
// truncated, when a namespace is larger than the bound.
// Declared limit: a newer version written into a DIFFERENT namespace than every version of
// the chain it supersedes is not reachable by this read (storeMemory permits it when the
// caller may write both namespaces).
// The namespace is read ONLY from a version with isLatest=false: a latest row has no newer
// version, so an unedited latest memory triggers no scan and is erasable in any namespace.
export const CHAIN_SCAN_CAP = 2000;

/** Statuses of a task that can still be handed out or started: the only ones whose dependsOn is read. */
const LIVE_TASK_STATUSES = ["todo", "in_progress", "review", "blocked", "parked"] as const;

/** Every row of the "updates" chain `root` belongs to (both directions), root first. */
export async function collectMemoryChain(
	ctx: MutationCtx,
	root: Doc<"memories">,
): Promise<Doc<"memories">[]> {
	const found = new Map<string, Doc<"memories">>([[root._id, root]]);
	const queue: Doc<"memories">[] = [root];
	const namespaceRows = new Map<string, Doc<"memories">[]>();
	const rowsOfNamespace = async (namespace: string): Promise<Doc<"memories">[]> => {
		const cached = namespaceRows.get(namespace);
		if (cached !== undefined) return cached;
		const rows: Doc<"memories">[] = [];
		for (const isLatest of [true, false]) {
			const page = await ctx.db
				.query("memories")
				.withIndex("by_namespace", (q) =>
					q.eq("namespace", namespace).eq("isLatest", isLatest),
				)
				.take(CHAIN_SCAN_CAP + 1);
			if (page.length > CHAIN_SCAN_CAP) {
				throw new ConvexError(
					`ERASE_CHAIN_SCAN_TOO_LARGE: the namespace holds more than ${CHAIN_SCAN_CAP} memories of one state, so the versions of this memory cannot all be found; nothing was erased — ${JSON.stringify({ cap: CHAIN_SCAN_CAP })}`,
				);
			}
			rows.push(...page);
		}
		namespaceRows.set(namespace, rows);
		return rows;
	};
	while (queue.length > 0) {
		const row = queue.shift() as Doc<"memories">;
		const neighbours: Doc<"memories">[] = [];
		for (const relation of row.relations) {
			if (relation.type !== "updates") continue;
			const older = await ctx.db.get(relation.targetId);
			if (older !== null) neighbours.push(older);
		}
		// A LATEST row has no newer version (storeMemory flips a target to isLatest=false when
		// it is superseded), so only a non-latest row reads its namespace for newer versions.
		if (!row.isLatest) {
			for (const candidate of await rowsOfNamespace(row.namespace)) {
				if (candidate.relations.some((r) => r.type === "updates" && r.targetId === row._id)) {
					neighbours.push(candidate);
				}
			}
		}
		for (const next of neighbours) {
			if (found.has(next._id)) continue;
			found.set(next._id, next);
			queue.push(next);
		}
	}
	return [...found.values()];
}

/**
 * The chain of `row` once the SAME decision (`assertMayErase`) has been taken on every
 * version. `row` itself was judged by the caller of this function. One version the caller may
 * not erase refuses the whole chain, typed (`ERASE_CHAIN_REFUSED`, the per-version refusals being the package's `RBAC_DENIED`), naming only the COUNT of such
 * versions, never their ids, authors or content.
 */
export async function memoryChainMayErase(
	ctx: MutationCtx,
	caller: EraseCaller,
	row: Doc<"memories">,
	door: string,
): Promise<Doc<"memories">[]> {
	const chain = await collectMemoryChain(ctx, row);
	let unerasable = 0;
	for (const version of chain) {
		if (version._id === row._id) continue;
		try {
			await assertMayErase(
				ctx,
				caller,
				version as unknown as Record<string, unknown>,
				ERASE_COVERED.memories,
				door,
			);
		} catch (err: unknown) {
			if (!(err instanceof ConvexError)) throw err;
			unerasable += 1;
		}
	}
	if (unerasable > 0) {
		throw new ConvexError(
			`ERASE_CHAIN_REFUSED: this memory has older or newer versions the caller may not erase, so nothing was erased — ${JSON.stringify({ door, reason: "memory-chain-has-unerasable-versions", unerasableVersions: unerasable })}`,
		);
	}
	return chain;
}

async function eraseTableRow(
	ctx: MutationCtx,
	table: EraseTable,
	id: string,
	row: Record<string, unknown>,
): Promise<Record<string, number>> {
	const cascaded: Record<string, number> = {};
	switch (table) {
		case "memories": {
			// The body and the search index both go: a purge of every version of the entry
			// (the door deletes the version row itself).
			await ctx.scheduler.runAfter(0, internal.ragSync.removeRagEntry, {
				memoryId: id as Id<"memories">,
				namespace: String(row.namespace),
			});
			cascaded.searchEntry = 1;
			return cascaded;
		}
		case "messages": {
			const receipts = await ctx.db
				.query("messageReceipts")
				.withIndex("by_message", (q) => q.eq("messageId", id as Id<"messages">))
				.collect();
			for (const receipt of receipts) await ctx.db.delete(receipt._id);
			cascaded.messageReceipts = receipts.length;
			return cascaded;
		}
		case "briefingNotes": {
			const noteId = id as Id<"briefingNotes">;
			await deleteBodyChunks(ctx.db, noteId);
			const participants = await ctx.db
				.query("briefingNoteParticipants")
				.withIndex("by_note", (q) => q.eq("noteId", noteId))
				.collect();
			for (const row of participants) await ctx.db.delete(row._id);
			cascaded.briefingNoteParticipants = participants.length;
			return cascaded;
		}
		case "debateRooms": {
			const roomId = id as Id<"debateRooms">;
			const turns = await ctx.db
				.query("debateTurns")
				.withIndex("by_room_seq", (q) => q.eq("roomId", roomId))
				.collect();
			for (const turn of turns) await ctx.db.delete(turn._id);
			cascaded.debateTurns = turns.length;
			return cascaded;
		}
		case "missions":
			return cascaded;
		case "tasks": {
			// What happens to everything that points at, or hangs off, a task. Each decision:
			//  - work segments, the mission link, deliverable and queue fields are FIELDS of
			//    the row: they go with it.
			//  - messages and receipts that mention the task id are KEPT. They belong to their
			//    sender and recipients, not to the task; erasing them would erase another
			//    party's record.
			//  - `dependsOn` of other tasks: the erased id is REMOVED from every task of the
			//    SAME organisation that lists it. Left in place, next_task skips the dependent
			//    forever (a dependency that does not exist is not done) while tasks:start lets
			//    it start. Only a LIVE task (todo, in_progress, review, blocked, parked) is
			//    read: a closed task (done, cancelled, failed) is never handed out or started
			//    again, and its status index can hold thousands of rows, so its dangling id is
			//    left and not counted. A live status holding more than CHAIN_SCAN_CAP rows
			//    REFUSES the erase, nothing erased, like the memory chain.
			//  - `blockedOnTaskId` of other tasks: every waiter of the SAME organisation is
			//    released through the helper the completion path uses (unblockWaitersOn,
			//    outcome "erased"): status "todo", pointer cleared, one notice. A waiter of
			//    another organisation is never touched (a cross-tenant reference cannot be
			//    created by the same-tenant rules; if one exists it is left and not reported).
			const taskId = id as Id<"tasks">;
			// dependency edges: the erased task's own dependsOn goes with the row
			await removeEdgesOfChild(ctx, taskId);
			const orgId = typeof row.clerkOrgId === "string" ? row.clerkOrgId : undefined;
			if (orgId !== undefined) {
				const dependents: Doc<"tasks">[] = [];
				for (const status of LIVE_TASK_STATUSES) {
					const page = await ctx.db
						.query("tasks")
						.withIndex("by_orgId_status_clerk_id", (q) =>
							q.eq("clerkOrgId", orgId).eq("status", status),
						)
						.take(CHAIN_SCAN_CAP + 1);
					if (page.length > CHAIN_SCAN_CAP) {
						throw new ConvexError(
							`ERASE_TASK_SCAN_TOO_LARGE: the organisation holds more than ${CHAIN_SCAN_CAP} "${status}" tasks, so the tasks that depend on this one cannot all be found; nothing was erased — ${JSON.stringify({ cap: CHAIN_SCAN_CAP, status })}`,
						);
					}
					for (const task of page) {
						if (task.dependsOn?.includes(taskId)) dependents.push(task);
					}
				}
				const now = Date.now();
				for (const task of dependents) {
					const remaining = (task.dependsOn ?? []).filter((dep) => dep !== taskId);
					await ctx.db.patch(task._id, { dependsOn: remaining, updatedAt: now });
					await syncEdgesOfChild(ctx, task._id, remaining);
				}
				cascaded.dependentsUnlinked = dependents.length;
				// before the door deletes the row: the helper reads the row it is releasing waiters of
				cascaded.blockedReleased = await unblockWaitersOn(ctx, taskId, now, "erased", orgId);
			}
			return cascaded;
		}
		case "recurringTasks":
			// Nothing references a recurring task id: no other table stores a
			// v.id("recurringTasks"), and the tasks it spawned carry no back-link to it
			// (measured: grep of v.id("recurringTasks") over convex/ finds only the
			// recurringTasks.ts arguments and returns). The row goes alone.
			return cascaded;
		case "diary":
			return cascaded;
		case "issues":
			return cascaded;
		case "businessUnits":
			return cascaded;
		case "debateTemplates":
			return cascaded;
	}
}
