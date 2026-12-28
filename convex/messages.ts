import { filter } from "convex-helpers/server/filter";
import {
	incompleteList,
	rowsWithinScanCap,
	withinScanCap,
} from "./lib/scanCap";
import {
	type FilterBuilder,
	type OrderedQuery,
	type NamedTableInfo,
	type PaginationResult,
	paginationOptsValidator,
} from "convex/server";
import { ConvexError, v } from "convex/values";
// convex-strict-mode-doc-type-import-needed-when-refactoring-list-query-from-early-return-to-accumulator-post-filter
import type { DataModel, Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { mutation, query } from "./lib/functions";
import type { MutationCtx } from "./_generated/server";
import {
	lookupOrgMapping,
	requireAgentCredentialMatch,
	verifiedActorValidator,
	requireResolvedCaller,
	requireScope,
	requireOrchestratorOnRoster,
	requireSenderInstanceOfSender,
	isOrchestratorOnOrgRoster,
	type OrgScope,
	withOrgScope,
	isServiceTransport,
	actingOrgAdmits,
} from "./lib/auth";
import { isFleetSystemCaller } from "./lib/systemCaller";
import {
	isHumanActorName,
	memberActorOf,
	resolveHumanActor,
} from "./lib/humanActor";
import {
	resolveVerifiedPerson,
	verifiedPersonValidator,
} from "./lib/personPrincipal";
import { resolveAgentRef } from "./lib/agentIdentity";
import type { ActingPrincipal } from "@vantageos/cloud-identity";
import {
	addressRecipientById,
	isActiveOperatorMapping,
	principalOfAgentRow,
	recipientScopeOfPrincipal,
	requireTargetOrgOfPrincipal,
	requireVerifiedActorPrincipal,
} from "./lib/actingPrincipal";
import { agentLinkAdmits } from "./lib/agentLinks";
import { requireId } from "./lib/ids";
import { normalizeOrchestratorId } from "./_helpers/normalizeOrchestratorId";
import {
	canonicalProfileId,
	profileIdBackfillComplete,
	profileIdKeys,
} from "./lib/profileIds";
import { creatorValidator } from "./schema";
import {
	afterDeliveryWork,
	claimDeliveryStep,
	deliveryClaimValidator,
} from "./deliveryLedger";
import {
	computePeersStuckOnYou,
	computeStaleInProgress,
	computeStuckInProgress,
} from "./lib/taskClosureGate";
import { computeDeadDependencies } from "./lib/deadDependencies";
import { actorIdResolver, actorOrgFor } from "./lib/actorIds";
import { resolveAgentIdArg } from "./lib/agentIdArgs";
import { recordNameOnlyCall } from "./lib/nameOnlyCalls";
import {
	fleetTenantOrgIds,
	rowInOrg,
	rowInTenantOrgs,
} from "./lib/messageTenant";
import {
	clerkOrgIdForSlug,
	requireOrgStamp,
	TENANT_ID_COLUMNS,
} from "./lib/orgClerkId";
import { fleetOperatorRef, fleetOperatorSlug } from "./lib/operatorOrg";
import {
	agentListedAsCoordinator,
	agentListedOnRoster,
	rosterOf,
} from "./lib/rosterIds";
import {
	fetchUnreadReceipts,
	inboxKey,
	ownsReceipt,
	ownsSentMessage,
	rbacDenied,
	resolveInboxReader,
	taskVisibleTo,
	UNCLAIMED_SERVICE_ACCOUNT_READS_EVERY_TENANT,
} from "./lib/inboxReader";
import {
	resolveVerifiedOrgScope,
	verifiedOrgValidator,
} from "./lib/verifiedOrg";
import {
	refuseClaimlessServiceAccount,
	requireClaimedCaller,
} from "./lib/taskDoorClaim";

// getUnreadCount only needs the count, not the rows; the receipts table per
// recipient is small, so this bound exists to guard against unbounded growth
// rather than reflecting an expected volume.
const UNREAD_RECEIPTS_SCAN_CAP = 500;

// ─────────────────────────────────────────────────────────────────────────────
// Org-scope orchestrator enforcement (same defect class as
// convex/memories.ts's isNamespaceAllowedForScope — see
// .claude/rules/authority-attached-to-anonymous-object.md). markAsRead and
// deleteMessage act on a receipt/message identified by a stored orchestrator
// name (receipt.recipient / message.from). Master scope (no identity with
// legacy opt-in, or the recognized service-account identity) retains
// unrestricted access — preserves internal/MCP-server behaviour unchanged. A
// Clerk-org-scoped caller may only act on an orchestrator listed in its own
// client_org_mapping row's allowedOrchestrators; anything else is denied.
// ─────────────────────────────────────────────────────────────────────────────

function isOrchestratorAllowedForScope(scope: OrgScope, orchestrator: string): boolean {
	if (scope.isMaster) return true;
	if (scope.orgSlug === null) return false;
	return isOrchestratorOnOrgRoster(scope, orchestrator);
}

// Channel membership for a non-master, org-scoped caller: "broadcast" (shared),
// a channel under its own `team/<orgSlug>` prefix, or one of the orchestrators
// in its client_org_mapping roster. Same rule `listByChannel` applies inline.
function isChannelOnScope(scope: OrgScope, channel: string): boolean {
	if (scope.isMaster) return true;
	if (channel === "broadcast") return true;
	if (scope.orgSlug !== null && channel.startsWith(`team/${scope.orgSlug}`)) {
		return true;
	}
	// A channel named for an orchestrator is the normalised label the writers store.
	return isOrchestratorOnOrgRoster(scope, channel);
}

const staleInProgressValidator = v.array(
	v.object({
		taskId: v.id("tasks"),
		title: v.string(),
		age: v.number(),
	}),
);

const cappedStaleInProgressValidator = v.object({
	entries: staleInProgressValidator,
	total: v.number(),
	truncated: v.boolean(),
	// Count of `entries` that have NO open work segment behind their
	// in_progress status and are past the configured stuck-actionable
	// threshold — see isActionableStuck in lib/taskClosureGate.ts. The
	// obligation to act keys on THIS field, not on entries.length: the list
	// itself is non-empty on every cycle where anyone is working (any-age by
	// design), so "list non-empty" is not a usable signal.
	actionableStuckCount: v.number(),
});

// A live task whose dependsOn names a cancelled / failed / deleted task never
// becomes startable (task k174cre4s9jrzyabadtm7t4nax8k7dhr). Additive on the
// envelope: optional, so a running MCP that predates it is never broken.
const deadDependenciesBlockValidator = v.object({
	entries: v.array(
		v.object({
			taskId: v.id("tasks"),
			title: v.string(),
			role: v.union(v.literal("assignee"), v.literal("creator")),
			deadDependencies: v.array(
				v.object({
					taskId: v.id("tasks"),
					status: v.union(
						v.literal("cancelled"),
						v.literal("failed"),
						v.literal("missing"),
					),
				}),
			),
		}),
	),
	total: v.number(),
	truncated: v.boolean(),
});

// ─────────────────────────────────────────────────────────────────────────────
// sendMessage — send a message to one, many, or all orchestrators
// channel: "broadcast" | "tau" | "pi,phi" (comma-separated for multi)
// Creates one message row + one receipt per recipient.
// ─────────────────────────────────────────────────────────────────────────────

// Broadcast resolves dynamically from the profiles table.
// Any orchestrator with a profile receives broadcasts.
// No hardcoded list — new orchestrators are included automatically after calling update_profile.

// ─────────────────────────────────────────────────────────────────────────────
// Person recipients (task k1792yz3em7hyw84d765hq71j98ft5h4, client portal reply
// path). A PERSON is written down as "user:<verified Clerk subject>" (sendAsHuman,
// convex/lib/humanActor.ts), a colon-prefixed value no roster slug can equal. A
// portal request therefore carries a sender an agent can answer, provided the
// reply is addressed to that name. WHO may address a person is decided here and
// nowhere else:
//   - only an agent of the SAME organisation: the person must already have
//     written in the sender's own tenant. The row that proves it was stamped by
//     the verified scope at that time (never a client string), so a person of
//     another org has no such row in this tenant and is refused;
//   - the fleet master (no org) is refused: a fleet orchestrator replying to a
//     client's person is a cross-org message;
//   - a foreign person and an unknown person get ONE refusal (same code, same
//     reason), so the refusal is not an oracle for "this subject exists".
// The bound on the proof scan is stated, not hidden: the 200 most recent rows the
// person wrote. A person whose last 200 messages are all in another org is
// reported as not in this org (fail closed).
// ─────────────────────────────────────────────────────────────────────────────

const PERSON_PROOF_SCAN = 200;

async function requirePersonRecipientInOrg(
	ctx: MutationCtx,
	reach: OrgScope,
	person: string,
): Promise<void> {
	const door = "messages:sendMessage";
	const refuse = (reason: string): never => {
		throw new ConvexError(
			`RBAC_DENIED: "${person}" is not a person of the sender's organisation — ${JSON.stringify({ reason, door, orgSlug: reach.orgSlug })}`,
		);
	};
	if (reach.orgSlug === null) return refuse("person-recipient-needs-org-agent");
	// A-7: the proof is a row stamped with the SENDER'S org ID. A row that names a
	// slug (the label a takeover reassigns) or no org proves nothing.
	const orgId = reach.orgClerkId;
	const written = await ctx.db
		.query("messages")
		.withIndex("by_from", (q) => q.eq("from", person))
		.order("desc")
		.take(PERSON_PROOF_SCAN);
	if (!written.some((m) => rowInOrg(m, orgId))) {
		return refuse("person-recipient-not-in-org");
	}
}

// A person's inbox belongs to that person. The generic reads take a free
// `recipient`; for a person name only the person itself (or the fleet master,
// bound at the MCP layer) may name it. Other orgs are already excluded by the
// tenant filter on the receipts; this closes the same-org colleague.
function assertPersonInboxOwner(
	scope: OrgScope,
	recipient: string,
	door: string,
): void {
	if (!isHumanActorName(recipient)) return;
	if (scope.isMaster && scope.orgSlug === null) return;
	if (scope.userId !== "" && recipient === memberActorOf(scope)) return;
	throw new ConvexError(
		`RBAC_DENIED: a person's inbox may be read only by that person — ${JSON.stringify({ reason: "person-inbox-not-yours", door, orgSlug: scope.orgSlug })}`,
	);
}

// ─────────────────────────────────────────────────────────────────────────────
// sendMessageCore — shared delivery core for both the public `sendMessage`
// and the HMAC-webhook-only `sendMessageInternal`
// (task sigma/tenant-scope-write-symmetry). Performs recipient resolution,
// the zero-recipient bounce, the message insert, and the per-recipient
// receipt insert, given an ALREADY-RESOLVED `scope`. The two wrappers below
// (`sendMessage` public, `sendMessageInternal` HMAC-webhook-only) differ
// ONLY in how they resolve that scope — never duplicate this loop.
// ─────────────────────────────────────────────────────────────────────────────

interface SendMessageArgs {
	from: string;
	fromInstanceId?: string;
	// Exactly one of `channel` (names: fleet routing, broadcast, a person) and
	// `recipientAgentIds` (agent IDs) is present: requireOneRecipientForm, at the
	// public door and again at the top of sendMessageCore. The internal
	// (webhook) doors always pass `channel`.
	channel?: string;
	recipientAgentIds?: string[];
	content: string;
	sessionDay?: number;
	tenantId?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Recipients BY AGENT ID (Cloud, client incident, task
// k1716f01f9g1a0scz7nj30118h8fx32c; operator decision 2026-10-08: an agent is
// addressed by its unique ID, never by its name — no accent fold, no name
// tolerance).
//
// `recipientAgentIds` carries `agents` row IDs (list_peers returns them as
// `agentId`). Each is narrowed with requireId (a name, a malformed string or an
// ID of another table is a typed validation error, never a lookup), read BY ID,
// and admitted only when the row is ACTIVE, belongs to the organisation the
// message is written in, and (for a client-scoped sender) is on that org's own
// roster: never wider than the name path's reach, and narrower (no fleet
// coordinator, no instance, no person). Every other outcome (deleted, inactive,
// another org, off the roster) is ONE refusal with one reason, so the refusal is
// not an oracle for "this ID exists in another organisation".
//
// THE NAME BOUNDARY. `channel` keeps routing by name, exact under
// normalizeOrchestratorId and nothing looser, for what an agent ID cannot name:
// "broadcast", fleet orchestrator roles and their instances ("pi", "eta-vps"),
// the fleet coordinators a client org lists, and a person ("user:<subject>").
// Converting fleet roles and client callers to IDs only is traced as its own
// task (see the PR); nothing here widens or narrows the name path.
// ─────────────────────────────────────────────────────────────────────────────

const SEND_DOOR = "messages:sendMessage";
export const MAX_RECIPIENT_AGENT_IDS = 50;

// ─────────────────────────────────────────────────────────────────────────────
// THE REPLY PATH (task k177h2f3nkgns1f1ncf2v160vh8hd5hy). A client organisation X
// lists the fleet coordinators it may address: by NAME
// (`addressableFleetCoordinators`) and by agent ID (`addressableFleetCoordinatorIds`).
// Inbound (an X agent -> a listed coordinator) was admitted; the reverse was not,
// because an operator agent's reach is its own organisation's roster. A listed
// coordinator may now ANSWER X's ROSTER agents, on both paths, and only them:
//   - never via "*" / "broadcast" (the fan-out stays the sender's own roster);
//   - never for a coordinator X does not list, nor for a client agent that merely
//     bears a listed name (the sender must be an agent of an ACTIVE operator org);
//   - never to an agent of X that is off X's roster, nor to another organisation
//     that does not list the sender;
//   - never mixed with the sender's own roster in one send (two tenants).
// The message is stamped in X's tenant (as the ID path's operator-to-client reply
// already was), and its receipts carry the recipient's agent ID, so X's own inbox
// reads (checkNewMessages*, scoped to the receipt's tenant and keyed by ID) see it.
// ─────────────────────────────────────────────────────────────────────────────

type ReplyScope = Pick<OrgScope, "allowedOrchestrators"> & {
	orgSlug: string;
};

function requireOneRecipientForm(args: {
	channel?: string;
	recipientAgentIds?: string[];
}): void {
	const refuse = (reason: string): never => {
		throw new ConvexError(
			`INVALID_RECIPIENTS: ${SEND_DOOR} takes exactly one of \`channel\` (names: broadcast, a fleet role, an instance, a person) or \`recipientAgentIds\` (1-${MAX_RECIPIENT_AGENT_IDS} agent IDs, as returned by list_peers \`agentId\`) — ${JSON.stringify({ reason, door: SEND_DOOR })}`,
		);
	};
	const hasChannel = args.channel !== undefined;
	const ids = args.recipientAgentIds;
	if (hasChannel && ids !== undefined) refuse("both-channel-and-agent-ids");
	if (!hasChannel && ids === undefined) refuse("no-recipient");
	if (ids !== undefined && ids.length === 0) refuse("empty-agent-ids");
	if (ids !== undefined && ids.length > MAX_RECIPIENT_AGENT_IDS) {
		refuse("too-many-agent-ids");
	}
}

// The label a receipt stores for an agent recipient: the agent's stored label,
// normalised. It names nothing and selects nothing; the receipt is keyed by the
// agent's ID (`recipientId`).
function receiptLabelOf(row: Doc<"agents">): string {
	return normalizeOrchestratorId(row.name);
}

// `sender` is the acting AGENT resolved by ID (a forwarded `verifiedActor`).
// When present, every address decision, same organisation and across
// organisations in both directions, is `assertRecipientAddressable`
// (convex/lib/actingPrincipal.ts addressRecipientById). A cross-org send from
// an operator agent is stamped in the RECIPIENT's organisation (`tenantId` of
// the result), so that organisation's own readers see the reply; a client
// agent's send to a listed operator agent stays in the sender's tenant. Without
// a resolved agent (a member session, a seat with no proven agent) the
// pre-existing roster rule applies unchanged.
async function resolveRecipientAgents(
	ctx: MutationCtx,
	reach: OrgScope,
	derivedTenantId: string | undefined,
	rawIds: readonly string[],
	sender?: ActingPrincipal,
	// The sender's agent ID read from its stored row when no proof was forwarded.
	senderAgentId?: string,
): Promise<{ rows: Doc<"agents">[]; tenantId: string | undefined }> {
	const fleetWide = reach.isMaster && reach.orgSlug === null;
	// The organisation the receipts are stamped with is the one the recipients
	// must belong to: the sender's own org, or (fleet master) the declared
	// tenant, else the operator org.
	const targetOrg = fleetWide
		? (derivedTenantId ?? (await fleetOperatorSlug(ctx.db)))
		: reach.orgSlug;
	const refuse = (raw: string): never => {
		throw new ConvexError(
			`RBAC_DENIED: recipient agent "${raw}" is not an addressable agent of the sender's organisation — ${JSON.stringify({ reason: "recipient-agent-not-addressable", door: SEND_DOOR, recipientAgentId: raw })}`,
		);
	};
	// The sender's roster is stored BY ID under its own organisation; the
	// operator agents it may address directly are stored by ID beside it. Both
	// are judged by @vantageos/cloud-identity `assertPrincipalListed`
	// (convex/lib/rosterIds.ts): byte-equal IDs, the roster's org equal to the
	// recipient's, no wildcard, and a missing roster admits nobody.
	const coordinatorIds =
		sender === undefined && !fleetWide && reach.orgSlug !== null
			? (await lookupOrgMapping(ctx, reach.orgSlug))
					?.addressableFleetCoordinatorIds
			: undefined;
	const rows: Doc<"agents">[] = [];
	const seen = new Set<string>();
	// The organisation an operator agent's reply is stamped in, and whether any
	// recipient stays in the sender's own tenant (the two cannot share a message).
	let replyOrg: string | undefined;
	let staysInSenderTenant = false;
	// The client organisations a no-proof reply addresses (more than one cannot
	// share a tenant).
	const replyOrgs = new Set<string>();
	const refuseSpan = (): never => {
		throw new ConvexError(
			`RBAC_DENIED: the recipients belong to more than one organisation, so no single tenant can carry the message — ${JSON.stringify({ reason: "recipients-span-organisations", door: SEND_DOOR })}`,
		);
	};
	for (const raw of rawIds) {
		const id = requireId(
			ctx,
			"agents",
			raw,
			"recipientAgentIds",
			`${SEND_DOOR} addresses an agent by its ID (list_peers \`agentId\`); a name is never matched here.`,
		);
		if (seen.has(id)) continue;
		seen.add(id);
		const row = await ctx.db.get(id);
		if (row === null || !row.isActive || targetOrg === undefined || targetOrg === null) {
			return refuse(raw);
		}
		// A listed coordinator reaches a client organisation's ROSTER agents, not
		// every active agent stamped with that organisation: is `row` on the stored
		// ID roster (allowedAgentIds) of its OWN organisation? No ID, mapping or
		// roster stored answers false (refused by default); the package judges it.
		const rowOrgMapping =
			row.clerkOrgId === undefined
				? null
				: await lookupOrgMapping(ctx, { clerkOrgId: row.clerkOrgId });
		const onClientRoster =
			rowOrgMapping !== null &&
			(
				await agentListedOnRoster(
					ctx,
					{ agentId: row._id, agentOrgId: row.clerkOrgId ?? "" },
					rosterOf(row.clerkOrgId, rowOrgMapping.allowedAgentIds),
					SEND_DOOR,
				)
			).ok;
		if (fleetWide) {
			if (
				row.orgSlug !== targetOrg ||
				(derivedTenantId !== undefined && row.orgSlug !== derivedTenantId)
			) {
				return refuse(raw);
			}
			rows.push(row);
			continue;
		}
		if (sender !== undefined) {
			const verdict = await addressRecipientById(ctx, sender, row, SEND_DOOR);
			// The ONE other cross-org admission besides an operator agent's reply: an
			// explicit agent link, decided by the package (convex/lib/agentLinks.ts),
			// for exactly this (sender, recipient) pair of agents. Like that reply, the
			// message is stamped in the RECIPIENT's organisation, so the target's own
			// readers see it and no other organisation does. Any other outcome is the
			// same single refusal as before.
			let direction: "linked" | undefined;
			if (!verdict.ok) {
				if (!(await agentLinkAdmits(ctx, sender.principalId, row, SEND_DOOR))) {
					return refuse(raw);
				}
				direction = "linked";
			}
			// A listed coordinator answers the client's ROSTER agents, not every
			// active agent stamped with the client's organisation.
			if (
				direction === undefined &&
				verdict.ok &&
				verdict.direction === "operator-to-client" &&
				!onClientRoster
			) {
				return refuse(raw);
			}
			if (
				direction === "linked" ||
				(verdict.ok && verdict.direction === "operator-to-client")
			) {
				if (replyOrg !== undefined && replyOrg !== row.orgSlug) {
					return refuseSpan();
				}
				replyOrg = row.orgSlug;
				rows.push(row);
				continue;
			}
			if (verdict.ok && verdict.direction === "same-organisation") {
				const listed = await agentListedOnRoster(
					ctx,
					{ agentId: row._id, agentOrgId: row.clerkOrgId ?? "" },
					rosterOf(reach.orgClerkId, reach.allowedAgentIds),
					SEND_DOOR,
				);
				if (
					!listed.ok ||
					(derivedTenantId !== undefined && row.orgSlug !== derivedTenantId)
				) {
					return refuse(raw);
				}
			}
			staysInSenderTenant = true;
			rows.push(row);
			continue;
		}
		const own = await agentListedOnRoster(
			ctx,
			{ agentId: row._id, agentOrgId: row.clerkOrgId ?? "" },
			rosterOf(reach.orgClerkId, reach.allowedAgentIds),
			SEND_DOOR,
		);
		if (
			own.ok &&
			(derivedTenantId === undefined || row.orgSlug === derivedTenantId)
		) {
			staysInSenderTenant = true;
			rows.push(row);
			continue;
		}
		// The ONE cross-org admission: an operator-org agent the sender's own
		// organisation stores as an addressable fleet coordinator. The receipt
		// stays in the sender's tenant and carries this agent's ID.
		const coordinator = await agentListedAsCoordinator(
			ctx,
			row._id,
			coordinatorIds,
			SEND_DOOR,
		);
		if (coordinator.ok) {
			staysInSenderTenant = true;
			rows.push(row);
			continue;
		}
		// The REPLY direction without a forwarded proof (a presented agent
		// credential): the sender's agent ID comes from its stored row, is resolved
		// to a principal of its own org by the package, and the package decides
		// whether the client organisation lists it (`operator-to-client`). Then, as
		// on the proven path, only the client's ROSTER agents are reachable and the
		// message is stamped in the client's tenant.
		const replier =
			senderAgentId !== undefined && reach.orgClerkId !== undefined
				? await principalOfAgentRow(ctx, senderAgentId, reach.orgClerkId, SEND_DOOR)
				: undefined;
		if (replier === undefined) return refuse(raw);
		const verdict = await addressRecipientById(ctx, replier, row, SEND_DOOR);
		if (
			!verdict.ok ||
			verdict.direction !== "operator-to-client" ||
			!onClientRoster
		) {
			return refuse(raw);
		}
		replyOrgs.add(row.orgSlug);
		if (replyOrgs.size > 1) return refuseSpan();
		replyOrg = row.orgSlug;
		rows.push(row);
	}
	if (replyOrg !== undefined && staysInSenderTenant) return refuseSpan();
	return { rows, tenantId: replyOrg };
}

// Counts a `channel` use, the name form of a recipient that `recipientAgentIds`
// now carries by ID. "broadcast" and a person ("user:<subject>") have no ID form
// and are not counted. Once per call. This is an UPPER BOUND: a channel part is
// not resolved here (no name -> ID lookup is added to this door for a
// measurement), so an instance label ("pi-vps") or a role with no agents row is
// counted as well.
async function recordChannelNameCall(
	ctx: MutationCtx,
	channel: string | undefined,
): Promise<void> {
	if (channel === undefined || channel === "broadcast") return;
	const parts = channel
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part !== "" && !isHumanActorName(part));
	if (parts.length > 0) {
		await recordNameOnlyCall(ctx, "messages:sendMessage:channel");
	}
}

async function sendMessageCore(
	ctx: MutationCtx,
	args: SendMessageArgs,
	scope: OrgScope,
	// The recipient scope when it differs from the caller's own: an MCP seat of a
	// client org reaches Convex as the service account (fleet master, no org), so
	// `scope` alone would give it fleet reach. Set only by `sendMessage`, from
	// `resolveSeatRecipientScope`; it narrows recipients and nothing else (the
	// tenant stamp still derives from `scope`).
	recipientScope?: OrgScope,
	// The acting agent resolved BY ID (a forwarded verifiedActor), when there is
	// one: it is the sender's identity and the sender of every address decision.
	senderPrincipal?: ActingPrincipal,
): Promise<Doc<"messages">["_id"]> {
	requireOneRecipientForm(args);
	const reach = recipientScope ?? scope;
	// Tenant-scope write symmetry (task sigma/tenant-scope-write-symmetry):
		// the scoped READS (listMessages/listByChannel/searchMessagesByKeyword)
		// force `.eq("tenantId", scope.orgSlug)` for non-master callers — the
		// write must stamp the SAME derived tenant, never trust the
		// client-supplied args.tenantId, or a non-master send silently
		// produces a row invisible to (or spoofable across) the caller's own
		// scoped reads. `scope` reused from the top of this handler.
		let derivedTenantId: string | undefined;
		if (scope.isMaster && scope.orgSlug === null) {
			// TRUE internal master (service account / Laurent) carve-out —
			// mirrors the broadcast branch's isMaster && orgSlug===null
			// discriminant below: legitimate internal fleet traffic keeps
			// today's behavior when no tenantId is supplied. BUT a master
			// caller supplying a tenantId is no longer written verbatim — a
			// master credential could otherwise stamp ANY string, including
			// a namespace-shaped value no organisation can ever match
			// (production incident: 2 receipts stamped "project/example-client", a
			// namespace where an org SLUG belongs — invisible to every
			// scoped reader and unreachable by the no-tenant backfill).
			// Reuses the SAME client_org_mapping join withOrgScope/
			// requireOrgAdmin already use (lookupOrgMapping) — no new
			// source of truth.
			if (args.tenantId === undefined) {
				// Absent tenant on the master path: unchanged legacy
				// internal-fleet behavior (e.g. the GitHub webhook's
				// sendMessageInternal calls, which never pass tenantId) -- EXCEPT
				// an MCP seat of a client org: its verified org (recipientScope,
				// resolveSeatRecipientScope) is the tenant, so the row and its
				// receipts are visible to that org's own scoped readers (a person
				// reading a reply addressed to it).
				derivedTenantId = recipientScope?.orgSlug ?? undefined;
			} else if (args.tenantId === "") {
				// Empty string is a VALUE the caller explicitly supplied, not
				// an omission — silently treating "" as "absent" would mask
				// a caller bug (e.g. a template that interpolates an unset
				// variable into an empty string) behind today's "legacy
				// internal traffic" carve-out. Refused, same as any other
				// non-matching value.
				throw new ConvexError(
					'TENANT_UNKNOWN: sendMessage tenantId "" is not a valid tenant. Accepted: no tenantId (omit the field entirely), or an active organisation slug registered in client_org_mapping.',
				);
			} else {
				const mapping = await lookupOrgMapping(ctx, args.tenantId);
				if (!mapping || !mapping.isActive) {
					throw new ConvexError(
						`TENANT_UNKNOWN: sendMessage tenantId "${args.tenantId}" is not a known, active organisation slug. Accepted: no tenantId (legacy internal fleet traffic), or an active organisation slug registered in client_org_mapping.`,
					);
				}
				derivedTenantId = args.tenantId;
			}
		} else if (scope.orgSlug !== null) {
			// Any real client org (including a client org whose
			// client_org_mapping row carries the ["*"] read sentinel): the
			// client_org_mapping path always returns isMaster: false
			// unconditionally (lib/auth.ts:~198-210) — this branch selects on
			// orgSlug alone, never on isMaster. The stamped
			// tenant is DERIVED from the verified scope, never the
			// client-supplied args.tenantId. Deriving — not
			// comparing-then-rejecting — makes a foreign-tenant spoof
			// impossible: a supplied foreign tenant is simply overridden by
			// the caller's real org.
			derivedTenantId = scope.orgSlug;
		} else {
			// Anonymous / no-identity, non-master (isMaster===false,
			// orgSlug===null): an absent tenant is an event, never a rest —
			// refuse loudly instead of writing a null-tenant receipt that
			// would be invisible to the caller's own scoped reads (and, for
			// a DM to a known role, would otherwise silently "succeed").
			throw new ConvexError(
				"RBAC_DENIED: sendMessage requires an authenticated org — no tenant could be derived for this write. The caller has no tenantId and is not the authenticated master identity.",
			);
		}

		// R-53: sender and recipients BY ID, resolved within the message's own
		// tenant (the operator org for a fleet message). A name with no agents row
		// in that org stays unset: never guessed, never matched across orgs.
		const resolveActor = actorIdResolver(ctx, derivedTenantId);
		const fromId =
			senderPrincipal !== undefined
				? senderPrincipal.principalId
				: await resolveActor(args.from);

		// Recipients BY ID are resolved before anything is written; the stored
		// channel is their labels, the same string a name send would store.
		let agentRecipients: Doc<"agents">[] | undefined;
		if (args.recipientAgentIds !== undefined) {
			const resolvedRecipients = await resolveRecipientAgents(
				ctx,
				reach,
				derivedTenantId,
				args.recipientAgentIds,
				senderPrincipal,
				fromId,
			);
			// An operator agent replying to a client agent writes in the client's
			// tenant, never in its own (the client's readers are scoped to it).
			if (resolvedRecipients.tenantId !== undefined) {
				derivedTenantId = resolvedRecipients.tenantId;
			}
			agentRecipients = resolvedRecipients.rows.filter(
				(row) => row._id !== fromId,
			);
			if (agentRecipients.length === 0) {
				throw new ConvexError(
					`INVALID_RECIPIENTS: recipient error / message not delivered: recipientAgentIds names no recipient other than the sender — ${JSON.stringify({ reason: "only-self", door: SEND_DOOR })}`,
				);
			}
		}
		// The NAME form of the reply path (see resolveCoordinatorReplyScope): a
		// listed coordinator addressing a client organisation's roster agents by
		// name. The message and its receipts are written in that organisation's
		// tenant, and the recipients resolve to their agent IDs there.
		let replyScope: ReplyScope | undefined;
		let resolveRecipientActor = resolveActor;
		if (
			agentRecipients === undefined &&
			args.channel !== undefined &&
			args.channel !== "broadcast" &&
			!(reach.isMaster && reach.orgSlug === null)
		) {
			// The sender must be an agent row (fromId) of an ACTIVE operator org, by
			// stored kind, and the send must name only parts its own roster does not
			// admit (a person, or a mixed list, keeps the pre-existing judgement).
			const own =
				reach.orgSlug === null || fromId === undefined
					? null
					: reach.orgClerkId !== undefined
						? await lookupOrgMapping(ctx, { clerkOrgId: reach.orgClerkId })
						: await lookupOrgMapping(ctx, reach.orgSlug);
			const parts = args.channel
				.split(",")
				.map((s) => s.trim())
				.filter((s) => s.length > 0);
			if (
				isActiveOperatorMapping(own) &&
				parts.length > 0 &&
				!parts.some((p) => isHumanActorName(p) || isRecipientOnRoster(reach, p))
			) {
				const role = normalizeOrchestratorId(args.from);
				// Index `by_isActive`: the predicate below already discards every
				// inactive row, so reading only the active ones is the same set. It is
				// still a scan of the active organisations (the coordinator list is an
				// array field, which no index can key on), not a per-tenant bound.
				const listing = (
					await ctx.db
						.query("client_org_mapping")
						.withIndex("by_isActive", (q) => q.eq("isActive", true))
						.collect()
				).filter(
					(m) =>
						m.isActive &&
						m._id !== own?._id &&
						m.orgKind !== "operator" &&
						(m.addressableFleetCoordinators ?? []).some(
							(n) => n !== "*" && normalizeOrchestratorId(n) === role,
						) &&
						parts.every((p) => isRecipientOnRoster(m, p)),
				);
				if (listing.length > 1) {
					throw new ConvexError(
						`RBAC_DENIED: "${args.channel}" names agents of more than one organisation that lists "${args.from}" — address them by agent ID (recipientAgentIds, list_peers agentId) — ${JSON.stringify({ reason: "coordinator-reply-ambiguous", door: SEND_DOOR })}`,
					);
				}
				if (listing.length === 1) {
					replyScope = {
						orgSlug: listing[0].clerkOrgSlug,
						allowedOrchestrators: listing[0].allowedOrchestrators,
					};
				}
			}
			if (replyScope !== undefined) {
				derivedTenantId = replyScope.orgSlug;
				resolveRecipientActor = actorIdResolver(ctx, derivedTenantId);
			}
		}
		const channel =
			agentRecipients !== undefined
				? agentRecipients.map(receiptLabelOf).join(",")
				: args.channel;
		if (channel === undefined) {
			// Unreachable: requireOneRecipientForm (top of this core) refused it.
			throw new ConvexError(
				`INVALID_RECIPIENTS: no recipient — ${JSON.stringify({ reason: "no-recipient", door: SEND_DOOR })}`,
			);
		}

		// Permanent Clerk org id of the derived tenant (Pi ruling (d)), read from the
		// tenant's mapping row; the slug above stays the label.
		// A tenant named by slug is written with its permanent ID or not at all.
		const tenantStamp = requireOrgStamp(
			TENANT_ID_COLUMNS,
			derivedTenantId,
			await clerkOrgIdForSlug(ctx, derivedTenantId),
			SEND_DOOR,
		);
		const messageId = await ctx.db.insert("messages", {
			from: args.from,
			...(fromId !== undefined ? { fromId } : {}),
			fromInstanceId: args.fromInstanceId,
			channel,
			content: args.content,
			sessionDay: args.sessionDay,
			...tenantStamp,
			createdAt: Date.now(),
		});

		// Resolve recipients — channel can be a role or instanceId
		// If channel contains "-" (e.g. "pi-vps"), treat as instance-level
		//
		// Bounce contract (task k17dr97dwpe07n9zfgzzypkfm18bv6ws): a channel that
		// resolves to ZERO real recipients — unknown role, non-existent instance,
		// reserved non-target word, empty string, or an unknown comma-list part
		// — is refused with an actionable ConvexError instead of silently
		// succeeding with no receipts written. The recipient set is DERIVED from
		// the org (the `profiles` table), never a hardcoded denylist — mirrors
		// the broadcast branch below.
		if (agentRecipients !== undefined) {
			for (const row of agentRecipients) {
				await ctx.db.insert("messageReceipts", {
					messageId,
					recipient: receiptLabelOf(row),
					recipientId: row._id,
					...tenantStamp,
					readAt: undefined,
				});
			}
			return messageId;
		}

		let recipients: string[];
		if (channel === "broadcast") {
			// Dynamic: the fleet-wide orchestrator list (from profiles) is read only
			// by the internal-master branch below; a client-scoped emitter fans out
			// to its own ID roster and never needs it.

			// Cross-tenant leak fix (mission fix-broadcast-org-scoped-v1, T1):
			// bound the broadcast fan-out to the EMITTER's own tenant, derived
			// from withOrgScope(ctx) — never from the client-supplied
			// args.tenantId (unauthenticated/self-declared, see T0 audit
			// analysis/broadcast-org-scope-audit-t0-day157.md). Resolved
			// FAIL-CLOSED (no allowNoIdentityMaster) — consistent with the
			// Day-156 SEC-AUDIT doctrine. The MCP server forwards its
			// service-account identity, which resolves to master via the
			// stored-service-account resolution (lib/serviceAccount.ts),
			// so legitimate internal broadcasts still resolve to master. An
			// anonymous/no-identity caller resolves to isMaster=false with an
			// empty allowedOrchestrators, so it falls into the client branch
			// below and yields zero recipients — the existing zero-recipient
			// bounce fires (no fail-open path to the internal fleet).
			// `scope` reused from the top of this handler (resolved once, before
			// the [P-T5] ORG BIND lock above) — never re-derived here.

			// convex-reviewer CRITICAL (mission fix-broadcast-org-scoped-v1, T1
			// REVISE): scope.isMaster is OVERLOADED — it is also true for a
			// CLIENT org whose client_org_mapping row carries the ["*"] read
			// sentinel (lib/auth.ts:182: isMaster =
			// allowedOrchestrators.includes("*")). Gating the fleet-wide
			// master branch on isMaster alone would let a client
			// (mis)configured with ["*"] fan out to the entire internal
			// fleet + other tenants. The true internal master (service
			// account / Laurent, lib/auth.ts:77-89 and :123-135) is the ONLY
			// case with orgSlug === null — a client's isMaster=true always
			// carries a set orgSlug (lib/auth.ts:177-183). So the
			// fleet-wide branch is gated on BOTH isMaster AND orgSlug===null;
			// this discriminant is applied locally here, not in lib/auth.ts
			// (shared type, out of scope for this fix).
			if (reach.isMaster && reach.orgSlug === null) {
				// True internal/master emitter: exclude every orchestrator bound
				// to any client tenant — active OR inactive — so an internal
				// broadcast never reaches a client orchestrator, the exact leak
				// reported in the T0 audit. Inactive mappings are included in
				// the exclusion set deliberately: an inactive client_org_mapping
				// row still identifies that orchestratorId as CLIENT-bound, not
				// internal — dropping the isActive filter here would let a
				// merely-disabled client's orchestrator silently rejoin the
				// internal broadcast pool, which is itself a leak class. This
				// is independent of whether that inactive org could ever
				// authenticate (it can't — withOrgScope throws Forbidden on
				// inactive orgs); the exclusion is about the identity of the
				// orchestratorId, not the org's ability to log in.
				// Fleet-wide by definition: the internal master's recipient set IS every
				// profile that is not client-bound, so this read has no tenant bound.
				// JUSTIFIED: reached by the internal master only; no index can express
				// "every profile not bound to a client".
				const profiles = await ctx.db.query("profiles").collect();
				const orchestratorIds = [
					...new Set(profiles.map((p) => p.orchestratorId)),
				];
				// JUSTIFIED: master only; every mapping is needed, inactive ones included,
				// and `allowedOrchestrators` is an array no index can key. One row per
				// organisation.
				const mappings = await ctx.db.query("client_org_mapping").collect();
				const clientBound = new Set<string>();
				for (const mapping of mappings) {
					// A fleet-wide row names the fleet, not a client tenant.
					if (mapping.fleetWide === true) continue;
					for (const orchestratorId of mapping.allowedOrchestrators) {
						clientBound.add(normalizeOrchestratorId(orchestratorId));
					}
				}
				// Compared normalised on both sides: profile ids are stored normalised,
				// roster names are not all so.
				const sender = normalizeOrchestratorId(args.from);
				recipients = orchestratorIds.filter(
					(o) =>
						normalizeOrchestratorId(o) !== sender &&
						!clientBound.has(normalizeOrchestratorId(o)),
				);
			} else {
				// Client-scoped emitter: the fan-out is the emitter's own ID roster
				// (`allowedAgentIds`), each member judged by assertPrincipalListed, so
				// it never reaches another tenant, the internal fleet, or a same-name
				// agent of another org. A roster that is not stored, or lists nobody
				// the emitter does not itself speak as, yields zero recipients and the
				// bounce below fires: fail closed, not a leak. Receipts are written
				// here, by ID, in the emitter's tenant.
				const broadcastRows: Doc<"agents">[] = [];
				for (const rosterId of reach.allowedAgentIds) {
					const rosterAgentId = ctx.db.normalizeId("agents", rosterId);
					if (rosterAgentId === null) continue;
					const row = await ctx.db.get(rosterAgentId);
					if (row === null || !row.isActive || row._id === fromId) continue;
					const listed = await agentListedOnRoster(
						ctx,
						{ agentId: row._id, agentOrgId: row.clerkOrgId ?? "" },
						rosterOf(reach.orgClerkId, reach.allowedAgentIds),
						SEND_DOOR,
					);
					if (listed.ok) broadcastRows.push(row);
				}
				if (broadcastRows.length === 0) {
					throw new ConvexError(
						`INVALID_RECIPIENTS: recipient error / message non livré : "broadcast" ne correspond à aucun destinataire de l'organisation pour cet émetteur. — ${JSON.stringify({ reason: "broadcast-reaches-nobody", door: SEND_DOOR })}`,
					);
				}
				for (const row of broadcastRows) {
					await ctx.db.insert("messageReceipts", {
						messageId,
						recipient: receiptLabelOf(row),
						recipientId: row._id,
						...tenantStamp,
						readAt: undefined,
					});
				}
				return messageId;
			}

			// Zero-recipient bounce contract (task k17dr97dwpe07n9zfgzzypkfm18bv6ws)
			// extends to the tenant-scoped broadcast: an anonymous/no-identity
			// caller resolves to isMaster=false with allowedOrchestrators=[],
			// so it would otherwise silently "succeed" with zero receipts
			// written. Fail-closed here means an explicit refusal, never a
			// fall-through to the internal fleet.
			if (recipients.length === 0) {
				throw new ConvexError(
					`INVALID_RECIPIENTS: recipient error / message non livré : "broadcast" ne correspond à aucun destinataire de l'organisation pour cet émetteur. — ${JSON.stringify({ reason: "broadcast-reaches-nobody", door: SEND_DOOR })}`,
				);
			}
		} else {
			// Profiles are read per named part in the loop below, never as a whole
			// table (task k179vjhm4skpnn21p4sf8mdb758mgcnh): a part is a known role when a profile carries it as `orchestratorId`
			// (index by_orchestrator), a known instance when one carries it as
			// `instanceId` (index by_instance). The instance's owner is the role of
			// the LAST such profile in table order, as the former whole-table map
			// kept (a later row overwrote an earlier one): `order("desc").first()`.
			// Cross-tenant DIRECT-message fix (task
			// k17axar1dx4k6grekykm9tzz098frfm3): `profiles` carries no tenant, so
			// the known roles and instances span every org. Mirror the broadcast branch: only the
			// true internal master (isMaster && orgSlug === null) reaches
			// fleet-wide; any client-scoped caller (including a client org whose
			// roster is the ["*"] read sentinel, which names nobody) may reach only
			// orchestrators on its OWN roster, directly or via one of their
			// instances. Enforced here, in Convex, so no transport can bypass it.
			const fleetWide = reach.isMaster && reach.orgSlug === null;
			// Pi ruling (b): the org's own roster PLUS its explicit allow-list of
			// fleet coordinators (client_org_mapping.addressableFleetCoordinators,
			// empty by default). Never inferred; "*" is never a grant. This is the
			// CURRENT channel-NAME contract and it is unchanged by module M1a, which
			// adds the ID path beside it (`recipientAgentIds`, judged by
			// assertPrincipalListed against `addressableFleetCoordinatorIds`); the
			// name path is removed by M1b.
			let coordinators: string[] = [];
			if (!fleetWide && reach.orgSlug !== null && replyScope === undefined) {
				const orgSlug = reach.orgSlug;
				const mapping = await ctx.db
					.query("client_org_mapping")
					.withIndex("by_clerk_slug", (q) => q.eq("clerkOrgSlug", orgSlug))
					.first();
				coordinators = (mapping?.addressableFleetCoordinators ?? [])
					.filter((n) => n !== "*")
					.map(normalizeOrchestratorId);
			}
			// How a part is admitted: through the sender's own roster (directly, or
			// through the owner of an instance), only through the org's listed fleet
			// coordinators, or not at all. The own roster wins.
			// On the reply path the roster judged is the client organisation's.
			const rosterReach: Pick<OrgScope, "allowedOrchestrators"> =
				replyScope ?? reach;
			const admittedVia = (
				part: string,
				facts: { isRole: boolean; instanceOwner: string | undefined },
			): "roster" | "coordinator" | "none" => {
				if (fleetWide) return "roster";
				let via: "coordinator" | "none" = "none";
				for (const role of [
					facts.isRole ? part : undefined,
					facts.instanceOwner,
				]) {
					if (role === undefined) continue;
					if (isOrchestratorOnOrgRoster(rosterReach, role)) return "roster";
					if (coordinators.includes(normalizeOrchestratorId(role))) {
						via = "coordinator";
					}
				}
				return via;
			};

			const rawParts = channel
				.split(",")
				.map((s) => s.trim())
				.filter((s) => s.length > 0);

			// Two refusals, one text: a channel that names NO recipient at all is an
			// invalid form (INVALID_RECIPIENTS); a name that is unknown, or known
			// but outside the sender's reach, is a refusal of the caller's rights
			// (RBAC_DENIED) - deliberately the same bytes for "unknown" and
			// "not yours", so a refusal does not disclose which roles exist.
			const bounceText = `recipient error / message non livré : "${channel}" ne correspond à aucun destinataire de l'organisation. Formes valides : <role existant> | <instance> | broadcast | liste "eta,pi".`;
			const bounce = (invalidForm?: "no-recipient" | "only-self"): never => {
				if (invalidForm !== undefined) {
					throw new ConvexError(
						`INVALID_RECIPIENTS: ${bounceText} — ${JSON.stringify({ reason: invalidForm, door: SEND_DOOR })}`,
					);
				}
				throw rbacDenied(SEND_DOOR, "recipient-not-addressable", bounceText);
			};

			if (rawParts.length === 0) {
				bounce("no-recipient");
			}
			// Per part: the id its profile is stored under (a person has none). The
			// receipt carries that id.
			const storedIds: Array<string | undefined> = [];
			for (const part of rawParts) {
				const at = storedIds.push(undefined) - 1;
				if (part === args.from) continue; // sender excluding itself never needs to resolve
				if (isHumanActorName(part)) {
					// A PERSON ("user:<subject>"): addressable by an agent of the
					// SAME org only, never by role or profile.
					await requirePersonRecipientInOrg(ctx, reach, part);
					continue;
				}
				let roleRow: Doc<"profiles"> | null = null;
				let instanceRow: Doc<"profiles"> | null = null;
				for (const key of await profileIdKeys(ctx.db, part)) {
					roleRow = await ctx.db
						.query("profiles")
						.withIndex("by_orchestrator", (q) => q.eq("orchestratorId", key))
						.first();
					instanceRow = await ctx.db
						.query("profiles")
						.withIndex("by_instance", (q) => q.eq("instanceId", key))
						.order("desc")
						.first();
					if (roleRow !== null || instanceRow !== null) {
						storedIds[at] = key;
						break;
					}
				}
				const facts = {
					isRole: roleRow !== null,
					isInstance: instanceRow !== null,
					instanceOwner: instanceRow?.orchestratorId,
				};
				const isKnown = facts.isRole || facts.isInstance;
				// One foreign or unknown part refuses the WHOLE send (same bounce).
				const via = isKnown ? admittedVia(part, facts) : "none";
				if (via === "none") {
					bounce();
				}
				// A part admitted ONLY as a listed fleet coordinator is refused by
				// name: a name receipt carries no recipientId, so the coordinator's
				// agent reader (which owns receipts by ID) could never read it and
				// the send would be lost silently. A coordinator is addressed by its
				// agent ID. The fleet master and own-roster names are unaffected.
				if (via === "coordinator") {
					throw new ConvexError(
						`RBAC_DENIED: "${part}" is a fleet coordinator, and a fleet coordinator is addressed by its agent ID — use recipientAgentIds (list_peers agentId); a name would deliver nothing to its inbox — ${JSON.stringify({ reason: "coordinator-by-name-refused", door: SEND_DOOR })}`,
					);
				}
			}

			recipients = rawParts
				.map((s, i) => storedIds[i] ?? s)
				.filter((s) => s !== args.from);
			if (recipients.length === 0) {
				bounce("only-self");
			}
		}

		// One receipt per inbox: the normalised spelling wins where both are named.
		const byInbox = new Map<string, string>();
		for (const recipient of recipients) {
			const key = inboxKey(recipient);
			if (!byInbox.has(key) || recipient === key) byInbox.set(key, recipient);
		}

		for (const recipient of byInbox.values()) {
			// Determine if this is an instance target or role target
			// A person is one inbox, never an instance: its subject is not split.
			const isInstance = !isHumanActorName(recipient) && recipient.includes("-");
			const role = isInstance ? recipient.split("-")[0] : recipient;

			const recipientId = await resolveRecipientActor(role);
			await ctx.db.insert("messageReceipts", {
				messageId,
				recipient: role,
				...(recipientId !== undefined ? { recipientId } : {}),
				recipientInstanceId: isInstance ? recipient : undefined,
				...tenantStamp,
				readAt: undefined,
			});
		}

	return messageId;
}

// ─────────────────────────────────────────────────────────────────────────────
// seatOrgSlug — the verified org of an MCP SEAT of a client organisation, forwarded
// by the MCP server on the service-account path (task
// k174f54w3fv3amnk16v68tb3jh8frxxt). That path resolves as the true fleet master
// (isMaster, orgSlug null), so the #1470 recipient scope never applied to a seat.
// The MCP derives the value from the bearer's verified principal (the token row's
// org / the credential-bound actor org), never from a tool argument; this door
// believes it from the SERVICE ACCOUNT ONLY (same trust rule as `verifiedActor`
// and `verifiedPerson`), refuses it from anyone else, and fails closed unless it
// names an ACTIVE client_org_mapping row. It yields the org's own recipient scope
// (roster + addressableFleetCoordinators, applied by sendMessageCore).
// ─────────────────────────────────────────────────────────────────────────────

async function resolveSeatRecipientScope(
	ctx: MutationCtx,
	transportScope: OrgScope,
	seatOrgSlug: string | undefined,
	tenantId: string | undefined,
	seatOrgClerkId: string | undefined,
): Promise<OrgScope | undefined> {
	if (seatOrgSlug === undefined && seatOrgClerkId === undefined) {
		return undefined;
	}
	const door = "messages:sendMessage";
	const refuse = (reason: string, detail: string): never => {
		throw new ConvexError(
			`RBAC_DENIED: ${detail} — ${JSON.stringify({ reason, door })}`,
		);
	};
	if (!isServiceTransport(transportScope)) {
		return refuse(
			"seat-org-not-trusted",
			"seatOrgSlug is a transport-verified claim and is accepted only from the fleet service account",
		);
	}
	// The permanent ID, when sent, is the ONLY key into client_org_mapping: a
	// label is reusable (a renamed org's old label can be taken by another org),
	// so a seat that carries both is judged by the ID and its label is ignored.
	// The label alone is the legacy path of an MCP that predates the ID.
	const mapping =
		seatOrgClerkId !== undefined
			? seatOrgClerkId === ""
				? null
				: await lookupOrgMapping(ctx, { clerkOrgId: seatOrgClerkId })
			: seatOrgSlug === undefined || seatOrgSlug === ""
				? null
				: await lookupOrgMapping(ctx, seatOrgSlug);
	if (!mapping || !mapping.isActive) {
		return refuse(
			"seat-org-not-active",
			seatOrgClerkId !== undefined
				? `seatOrgClerkId "${seatOrgClerkId}" is not a known, active organisation`
				: `seatOrgSlug "${seatOrgSlug}" is not a known, active organisation`,
		);
	}
	if (!actingOrgAdmits(transportScope, mapping.clerkOrgId)) {
		return refuse(
			"claim-outside-acting-org",
			"seatOrgSlug names another organisation than the one this call acts for",
		);
	}
	// The org's label NOW: a tenantId is a label and is compared to it.
	const seatLabel =
		seatOrgClerkId !== undefined
			? mapping.clerkOrgSlug
			: (seatOrgSlug as string);
	if (tenantId !== undefined && tenantId !== seatLabel) {
		return refuse(
			"seat-org-tenant-mismatch",
			`seat organisation "${seatLabel}" and tenantId "${tenantId}" name different organisations`,
		);
	}
	return {
		userId: transportScope.userId,
		orgSlug: seatLabel,
		// The org's permanent ID, from the mapping row resolved above, so row
		// ownership compares IDs (M4: no label fallback on a row compare).
		...(mapping.clerkOrgId !== undefined ? { orgClerkId: mapping.clerkOrgId } : {}),
		allowedOrchestrators: mapping.allowedOrchestrators,
		allowedAgentIds: mapping.allowedAgentIds ?? [],
		fleetWide: false,
		scopes: mapping.scopes,
		isMaster: false,
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// requireSeatSenderNotForeign — what the service-account + seatOrgSlug path may
// believe about `from`. That path resolves as the fleet master, so the roster
// bind (requireOrchestratorOnRoster) and the credential lock (no org to bind to)
// never judged the sender, and `from` was free text: measured, a seat of one org
// could send as a fleet orchestrator, as another org's orchestrator, or as
// "user:<subject>" (a forged person). The within-org identity of an agent is the
// MCP layer's job (the bearer's fromAllowList / the resolved credential, which
// this door cannot see); what THIS door can refuse, from data, is every identity
// that is not the seat's own:
//   - a person name (a person is never an agent, and is written only from a
//     verified subject);
//   - an identity known anywhere in the system (a profile, an instance, any
//     org's roster) that is not on the seat org's own roster.
// A label no identity owns (the portal's "cgt-alsachimie") is not an
// impersonation of anyone and is left to the MCP allow-list; it is the shape the
// person path replaces.
// ─────────────────────────────────────────────────────────────────────────────

async function requireSeatSenderNotForeign(
	ctx: MutationCtx,
	seat: OrgScope,
	from: string,
): Promise<void> {
	const door = "messages:sendMessage";
	const refuse = (reason: string): never => {
		throw new ConvexError(
			`RBAC_DENIED: sender "${from}" is not an identity of org "${seat.orgSlug}" — ${JSON.stringify({ reason, door, from, orgSlug: seat.orgSlug })}`,
		);
	};
	if (isHumanActorName(from)) return refuse("seat-sender-is-person");
	if (isRecipientOnRoster(seat, from)) return;
	const claimed = normalizeOrchestratorId(from);
	const segments = claimed.split("-");
	const candidates: string[] = [];
	for (let i = segments.length; i >= 1; i--) {
		candidates.push(segments.slice(0, i).join("-"));
	}
	for (const candidate of candidates) {
		if (seat.orgSlug !== null && (await resolveAgentRef(ctx, {
				label: candidate,
				orgSlug: seat.orgSlug,
				orgClerkId: seat.orgClerkId,
				door: "messages:requireSeatSenderNotForeign",
				arg: "from",
				measure: false,
			}))) {
			return;
		}
	}
	const owns = (id: string | undefined): boolean =>
		id !== undefined &&
		(normalizeOrchestratorId(id) === claimed ||
			claimed.startsWith(`${normalizeOrchestratorId(id)}-`));
	if (await profileIdBackfillComplete(ctx.db)) {
		// Every stored profile id is normalised, so `owns` holds exactly for the
		// rows stored under the name or one of its hyphen prefixes.
		const keys = new Set(
			candidates.flatMap((c) => [c, canonicalProfileId(c)]),
		);
		for (const key of keys) {
			const byRole = await ctx.db
				.query("profiles")
				.withIndex("by_orchestrator", (q) => q.eq("orchestratorId", key))
				.first();
			const byInstance = await ctx.db
				.query("profiles")
				.withIndex("by_instance", (q) => q.eq("instanceId", key))
				.first();
			if (byRole !== null || byInstance !== null) {
				return refuse("seat-sender-foreign-identity");
			}
		}
	} else {
		const profiles = await readEveryProfileUntilBackfilled(ctx);
		if (profiles.some((p) => owns(p.orchestratorId) || owns(p.instanceId))) {
			return refuse("seat-sender-foreign-identity");
		}
	}
	// JUSTIFIED: the loop below visits every other organisation anyway
	// (`resolveAgentRef` per org), `allowedOrchestrators` is an array no Convex
	// index can key, and the table holds one row per organisation (22 in prod,
	// measured 2026-12-22). Roster names are not all normalised, so `owns` is.
	const mappings = await ctx.db.query("client_org_mapping").collect();
	if (mappings.some((m) => m.allowedOrchestrators.some(owns))) {
		return refuse("seat-sender-foreign-identity");
	}
	// The `agents` table is the registered-identity table (RULING 4): a name
	// registered there is somebody's identity even with no roster entry and no
	// profile. Candidates are the name and each hyphen-prefix of it, so an
	// instance spelling ("nadia-vps-1") resolves to its agent ("nadia"). The
	// seat org's own rows are accepted; a row of any other org (client,
	// operator or fleet, every org of `client_org_mapping`) is refused. Lookup
	// is `resolveAgentRef` per org (index by_org_normalized_name).
	for (const m of mappings) {
		// The seat's own org is skipped by permanent ID. A seat whose mapping has no
		// ID yet falls back to the label, which `lookupOrgMapping` proved unique (a
		// label held by two rows resolves to no seat at all).
		if (
			seat.orgClerkId !== undefined
				? m.clerkOrgId === seat.orgClerkId
				: m.clerkOrgSlug === seat.orgSlug
		) {
			continue;
		}
		for (const candidate of candidates) {
			if (await resolveAgentRef(ctx, {
				label: candidate,
				orgSlug: m.clerkOrgSlug,
				orgClerkId: m.clerkOrgId,
				door: "messages:requireSeatSenderNotForeign",
				arg: "from",
				measure: false,
			})) {
				return refuse("seat-sender-foreign-identity");
			}
		}
	}
}

// JUSTIFIED: until migrations/profileIdNormalisation:markComplete has run, a
// profile may be stored un-normalised and no index finds it; reading less would
// admit a sender refused today. Removed in a later contract step.
async function readEveryProfileUntilBackfilled(
	ctx: MutationCtx,
): Promise<Doc<"profiles">[]> {
	return await ctx.db.query("profiles").collect();
}

// ─────────────────────────────────────────────────────────────────────────────
// sendAsHuman — the HUMAN path of sendMessage (task
// k17d5k5bw741p3681bc0pq76ah8fk4sn, Admin CRUD B2). A dashboard org member with a
// writer role (data: memberWriterRoles) sends in its OWN name: the sender is
// "user:<Clerk subject>" — a colon-prefixed value no roster slug can equal, so a
// human can never pose as an orchestrator — to a channel made only of its OWN
// org's roster (or "broadcast", which the core already bounds to that roster).
// The tenant is derived from the scope by sendMessageCore, as for any member.
// An agent proof (credential / verifiedActor) or an instance label on this path
// is a contradiction (they assert an agent identity this path does not have):
// refused, not ignored.
// ─────────────────────────────────────────────────────────────────────────────

function isRecipientOnRoster(
	scope: Pick<OrgScope, "allowedOrchestrators">,
	part: string,
): boolean {
	if (isOrchestratorOnOrgRoster(scope, part)) return true;
	// An instance id is "<role>" or "<role>-<suffix>": a roster entry owns it.
	const instance = normalizeOrchestratorId(part);
	return scope.allowedOrchestrators.some(
		(entry) =>
			entry !== "*" &&
			instance.startsWith(`${normalizeOrchestratorId(entry)}-`),
	);
}

async function sendAsHuman(
	ctx: MutationCtx,
	args: {
		fromInstanceId?: string;
		channel?: string;
		recipientAgentIds?: string[];
		content: string;
		sessionDay?: number;
		tenantId?: string;
		verifiedActor?: unknown;
	},
	scope: OrgScope,
): Promise<Doc<"messages">["_id"]> {
	const door = "messages:sendMessage";
	if (
		args.verifiedActor !== undefined ||
		args.fromInstanceId !== undefined
	) {
		throw new ConvexError(
			`RBAC_DENIED: a human sender (no \`from\`) may not present an agent credential, a verified actor or an instance label — ${JSON.stringify({ reason: "agent-proof-on-human-path", door })}`,
		);
	}
	// create mode: no row — the tenant is stamped from the scope by the core.
	const actor = await resolveHumanActor(ctx, scope, { door });
	// Recipients by agent ID are admitted by the core against this same scope's
	// roster (resolveRecipientAgents); only a NAME channel is checked here.
	if (args.channel !== undefined && args.channel !== "broadcast") {
		const parts = args.channel
			.split(",")
			.map((s) => s.trim())
			.filter((s) => s.length > 0);
		if (parts.length === 0 || !parts.every((p) => isRecipientOnRoster(scope, p))) {
			throw new ConvexError(
				`RBAC_DENIED: a human may message only its own organisation's orchestrators — ${JSON.stringify({ reason: "recipient-not-on-roster", door, channel: args.channel, orgSlug: scope.orgSlug })}`,
			);
		}
	}
	return await sendMessageCore(
		ctx,
		{
			from: actor,
			channel: args.channel,
			recipientAgentIds: args.recipientAgentIds,
			content: args.content,
			sessionDay: args.sessionDay,
			tenantId: args.tenantId,
		},
		scope,
	);
}

export const sendMessage = mutation({
	args: {
		// OPTIONAL: omitting `from` is the HUMAN path (a dashboard org member
		// speaking in its own name). The sender is then derived from the verified
		// identity as "user:<Clerk subject>", never taken from the client.
		from: v.optional(creatorValidator),
		// The sender by AGENT ID (`agents` row `_id`, list_peers `agentId`), beside
		// or instead of `from`. Resolved by ID in the organisation the message is
		// written in; given beside `from` it alone decides; on a proven call (verifiedActor, a presented
		// credential) it must be the proven agent. The written `from` is the row's
		// label. A call carrying `from` and no `fromAgentId` is counted
		// (lib/nameOnlyCalls.ts).
		fromAgentId: v.optional(v.string()),
		fromInstanceId: v.optional(v.string()),
		// Recipients by NAME: "broadcast" | a fleet role | an instance | a person
		// | a comma list. Exactly one of `channel` and `recipientAgentIds`.
		channel: v.optional(v.string()),
		// Recipients by AGENT ID (`agents` row `_id`, list_peers `agentId`).
		// Declared v.string() and narrowed with requireId so a name or a foreign
		// table's ID is a typed refusal, never a validator crash.
		recipientAgentIds: v.optional(v.array(v.string())),
		content: v.string(),
		sessionDay: v.optional(v.number()),
		tenantId: v.optional(v.string()),
		// [P-T5] THE LOCK — verifiedActor: the MCP's own header-verification result
		// (no credential travels as an argument). Trusted ONLY from the service
		// account; `args.from` MUST equal the verified agent's label
		// (requireAgentCredentialMatch), else AGENT_IDENTITY_MISMATCH.
		verifiedActor: v.optional(verifiedActorValidator),
		// A person reached through the MCP service account: sends in its own
		// name, scope rebuilt from its token row (convex/lib/personPrincipal.ts).
		verifiedPerson: v.optional(verifiedPersonValidator),
		// The verified org of an MCP seat of a client organisation (see
		// resolveSeatRecipientScope). Service account only; any other caller is
		// refused. Scopes the RECIPIENTS to that org's roster + coordinators.
		seatOrgSlug: v.optional(v.string()),
		// The permanent Clerk org ID of the same seat organisation, forwarded
		// beside seatOrgSlug (slug-takeover class, ledger row A-6). When present
		// it is the only key into client_org_mapping; the label is then ignored.
		seatOrgClerkId: v.optional(v.string()),
	},
	returns: v.id("messages"),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("messages:sendMessage", …) at mcp-server/src/tools.ts:3158, and from vantage-peers-dashboard components/messages/message-compose-dialog.tsx:41 via useMutation(api.messages.sendMessage) (measured: `git grep -nE "api\.messages\.sendMessage\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		// [Pi ruling k1746tn3jy22k0jphbx48vzmvd8d0y50] Resolve scope BEFORE the
		// credential lock so the lock can bind the presented credential's org
		// against the SAME `orgSlug` the rest of this handler already derives
		// (reused below by sendMessageCore — never re-derived).
		requireOneRecipientForm(args);
		const {
			verifiedPerson,
			seatOrgSlug,
			seatOrgClerkId,
			fromAgentId,
			...sendArgs
		} = args;

		// The transport's own scope is bound first (the service account, or the
		// dashboard member); resolveVerifiedPerson returns it unchanged unless a
		// person is carried (convex/lib/personPrincipal.ts).
		const transportScope = await withOrgScope(ctx);
		const scope = await resolveVerifiedPerson(
			ctx,
			transportScope,
			verifiedPerson,
			{
				door: "messages:sendMessage",
				assertedName: args.from,
				agentProof: args.verifiedActor !== undefined,
			},
		);

		// Judged on the TRANSPORT scope: the claim is believed from the service
		// account only, and a person-resolved scope is never that.
		const seatScope = await resolveSeatRecipientScope(
			ctx,
			transportScope,
			seatOrgSlug,
			args.tenantId,
			seatOrgClerkId,
		);

		// R-53: an acting agent forwarded BY ID (`verifiedActor`) is resolved
		// through @vantageos/cloud-identity (convex/lib/actingPrincipal.ts), and
		// every organisation this call names (the seat's verified org, a declared
		// tenantId) is checked against the principal's stored org ID before
		// anything is written. The recipients and the tenant stamp then derive
		// from the principal's own org, never from the service-account transport:
		// a same-named agent of another org can neither act as this org's agent
		// nor reach its recipients.
		let recipientScope = seatScope;
		let senderPrincipal: ActingPrincipal | undefined;
		if (args.verifiedActor !== undefined) {
			const principal = await requireVerifiedActorPrincipal(
				ctx,
				transportScope,
				args.verifiedActor,
				SEND_DOOR,
			);
			if (seatOrgClerkId !== undefined) {
				await requireTargetOrgOfPrincipal(
					ctx,
					principal,
					seatOrgSlug,
					SEND_DOOR,
					seatOrgClerkId,
				);
			} else if (seatOrgSlug !== undefined) {
				await requireTargetOrgOfPrincipal(ctx, principal, seatOrgSlug, SEND_DOOR);
			}
			if (args.tenantId !== undefined) {
				await requireTargetOrgOfPrincipal(ctx, principal, args.tenantId, SEND_DOOR);
			}
			recipientScope = await recipientScopeOfPrincipal(
				ctx,
				transportScope,
				principal,
				SEND_DOOR,
			);
			senderPrincipal = principal;
		}

		// The sender BY ID: resolved in the organisation this message is written in
		// (the proven agent's own org on a proven call), refused when it is not an
		// active agent there, or when a proven call names an agent other than the
		// proven one. A `from` beside it is ignored; the ID's label stands wherever
		// `from` would have.
		let declaredFrom = args.from;
		if (fromAgentId !== undefined) {
			let provenAgentId: string | undefined;
			const senderOrg: string | null | undefined =
				recipientScope?.orgSlug ?? scope.orgSlug ?? args.tenantId;
			// The permanent ID of the org the sender is judged in, when a proof
			// carries it; else the ID `senderOrg` names now.
			let senderOrgClerkId: string | undefined;
			if (senderPrincipal !== undefined) {
				provenAgentId = senderPrincipal.principalId;
				// `senderOrg` is already the principal's org label (recipientScope was
				// built from the principal); the principal's org is its permanent ID.
				senderOrgClerkId = senderPrincipal.orgId;
			}
			const sender = await resolveAgentIdArg(ctx, {
				orgSlug: await actorOrgFor(ctx.db, senderOrg),
				agentId: fromAgentId,
				field: "fromAgentId",
				door: SEND_DOOR,
				...(senderOrgClerkId !== undefined ? { orgClerkId: senderOrgClerkId } : {}),
			});
			if (provenAgentId !== undefined && provenAgentId !== sender._id) {
				throw new ConvexError(
					`AGENT_IDENTITY_MISMATCH: fromAgentId "${fromAgentId}" is not the agent this call is proven as — a proven caller may only send as itself — ${JSON.stringify({ door: SEND_DOOR, fromAgentId, provenAgentId })}`,
				);
			}
			declaredFrom = sender.name;
		}

		// The read-only counter of calls that still name an agent by NAME. A
		// measurement only (lib/nameOnlyCalls.ts); it changes nothing below.
		if (args.from !== undefined && fromAgentId === undefined) {
			await recordNameOnlyCall(ctx, "messages:sendMessage:from");
		}
		await recordChannelNameCall(ctx, args.channel);

		if (declaredFrom === undefined) {
			return await sendAsHuman(ctx, sendArgs, scope);
		}
		const assertedFrom = declaredFrom;

		// The seat path's `from` is judged here, from data (see the function).
		// A sender proven BY ID is judged by its resolved principal: its `from` is
		// compared with that agent's own label by requireAgentCredentialMatch just
		// below, so a name screening adds nothing. The name guard stays for the seat
		// sends that carry no proof.
		if (recipientScope !== undefined && senderPrincipal === undefined) {
			await requireSeatSenderNotForeign(ctx, recipientScope, assertedFrom);
		}

		const provenLabel = await requireAgentCredentialMatch(
			ctx,
			assertedFrom,
			scope.orgSlug,
			{ scope, verifiedActor: args.verifiedActor, declaredOrgSlug: args.tenantId },
		);
		// A sender proven BY ID speaks under its row's own label; the asserted
		// string was only compared with it above. An unproven sender keeps the
		// asserted string unchanged.
		const from = provenLabel ?? assertedFrom;

		// The sender derives from the verified caller: a member of an org may
		// only speak as an orchestrator on its own roster (see
		// requireOrchestratorOnRoster). Master/service account is unchanged here.
		requireOrchestratorOnRoster(scope, from, "messages:sendMessage");
		// ...and may only label the message with an instance of that sender.
		// The stored label is the NORMALISED form that was checked.
		const fromInstanceId = requireSenderInstanceOfSender(
			scope,
			from,
			args.fromInstanceId,
			"messages:sendMessage",
		);

		return await sendMessageCore(
			ctx,
			{ ...sendArgs, from, fromInstanceId },
			scope,
			recipientScope,
			senderPrincipal,
		);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// sendMessageInternal — HMAC-webhook-only. Called EXCLUSIVELY from
// convex/http.ts's GitHub-webhook `httpAction` (authed by
// GITHUB_WEBHOOK_SECRET/HMAC, never a Clerk identity by construction — there
// is no ctx.auth identity for withOrgScope to resolve). Mirrors
// internal.tasks.createForWebhook's shape/convention: an internalMutation is
// structurally unreachable from api.* / the public MCP surface (see
// convex/_generated/api.d.ts — it is registered only under the `internal`
// tree), so this bypass cannot be invoked by any client. Scope is resolved
// via withOrgScope(ctx, { allowNoIdentityMaster: true }), which takes the
// TRUE-internal-master carve-out (isMaster=true, orgSlug=null) — internal
// fleet notifications are master/null-tenant traffic, exactly like
// createForWebhook's task writes. The public `sendMessage` above keeps its
// strict withOrgScope(ctx) + anonymous-refuse UNCHANGED; this wrapper never
// relaxes that refusal, it only gives the webhook a distinct, provably
// unreachable-by-clients path to the SAME delivery core.
// ─────────────────────────────────────────────────────────────────────────────

export const sendMessageInternal = internalMutation({
	args: {
		from: creatorValidator,
		fromInstanceId: v.optional(v.string()),
		channel: v.string(),
		content: v.string(),
		sessionDay: v.optional(v.number()),
		tenantId: v.optional(v.string()),
	},
	returns: v.id("messages"),
	handler: async (ctx, args) => {
		const scope = await withOrgScope(ctx, { allowNoIdentityMaster: true });
		return await sendMessageCore(ctx, args, scope);
	},
});

// `sendMessageInternal` for a delivery-keyed GitHub webhook call: the delivery
// claim is the FIRST write of this transaction and the message is sent by a
// NESTED mutation in the same transaction, so claim and message commit together
// or not at all. null = this delivery step was already claimed (a redelivery).
export const sendMessageDelivery = internalMutation({
	args: {
		delivery: deliveryClaimValidator,
		from: creatorValidator,
		fromInstanceId: v.optional(v.string()),
		channel: v.string(),
		content: v.string(),
		sessionDay: v.optional(v.number()),
		tenantId: v.optional(v.string()),
	},
	returns: v.union(v.id("messages"), v.null()),
	handler: async (ctx, rawArgs): Promise<Id<"messages"> | null> => {
		const { delivery, ...args } = rawArgs;
		if (!(await claimDeliveryStep(ctx, delivery))) return null;
		const id = await ctx.runMutation(
			internal.messages.sendMessageInternal,
			args,
		);
		afterDeliveryWork(delivery.deliveryId);
		return id;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// checkNewMessages — get unread messages for a recipient
// Returns messages with their receipt IDs (for marking as read).
// ─────────────────────────────────────────────────────────────────────────────

export const checkNewMessages = query({
	args: {
		// Optional: an agent presenting a verified identity (`verifiedActor` /
		// `verifiedOrg`) is identified by it, and a name may only narrow it.
		recipient: v.optional(creatorValidator),
		recipientInstanceId: v.optional(v.string()),
		tenantId: v.optional(v.string()),
		since: v.optional(v.number()), // Unix ms — only return receipts with _creationTime > since
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.array(
		v.object({
			receiptId: v.id("messageReceipts"),
			messageId: v.id("messages"),
			from: creatorValidator,
			fromInstanceId: v.optional(v.string()),
			fromId: v.optional(v.string()),
			channel: v.optional(v.string()),
			content: v.string(),
			createdAt: v.number(),
		}),
	),
	// FROZEN CONTRACT — do not change this return shape. checkNewMessages is
	// intentionally left as a bare array for vp-mcp <2.12.0 callers ("no
	// break" — see mcp-server/CHANGELOG.md:40). The MCP server only calls
	// checkNewMessagesEnvelope in practice (mcp-server/src/tools.ts:2776);
	// staleInProgress (Day 130) is delivered there, not here. Protected by
	// convex/__tests__/staleInProgress.test.ts
	// "checkNewMessages frozen contract — returns a bare array".
	//
	// Read-half tenant identity (task sigma/read-half-tenant-identity — the
	// READ half of the tenant-isolation defect; T1 fixed the WRITE half in
	// sendMessageCore above). `args.tenantId` is no longer trusted verbatim:
	// the EFFECTIVE tenant is derived from `withOrgScope(ctx)`, mirroring the
	// sibling reads (listMessages / listByChannel / searchMessagesByKeyword).
	// A TRUE master identity (isMaster && orgSlug===null) keeps today's
	// admin/legacy all-tenants behavior when args.tenantId is omitted — that
	// is now gated on a VERIFIED master principal, not on arg-omission alone.
	// A non-master caller (orgSlug !== null) always reads its OWN derived
	// tenant; args.tenantId is ignored for widening. An anonymous caller
	// (!isMaster && orgSlug===null) sees nothing, mirroring the sibling
	// reads' `!isMaster && orgSlug===null → []` guard.
	handler: async (ctx, args) => {
		// R-50: reactively-subscribed public query — refuseWithoutThrow narrows
		// the signed-in-no-org branch to a typed-empty result instead of a throw.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });

		// STOP-CLAUSE SITE (task k1749w7ecx2yffr1hbhjpk8v858fbrf1). This is the ONE
		// of the six pre-organisation sites that keeps the bare `[]`, and it is a
		// measured decision, not an inheritance. The refusal shape cannot be
		// raised (a dashboard `useQuery` subscribes) and cannot be the envelope
		// either: vantage-peers-dashboard
		// `components/messages/message-timeline.tsx:69` subscribes to this read and
		// casts the RAW result to an array and calls `.map()` on it (lines 78-83
		// and 89-93, no `.items` normalisation). `{ refused: true, items: [] }` is
		// truthy, so `.map` would throw "map is not a function" inside a render.
		// The return is also a frozen bare-array contract for vp-mcp <2.12.0
		// (convex/__tests__/staleInProgress.test.ts). To close this site the
		// dashboard must first read `.items`; until then a pre-org caller here is
		// answered with bytes identical to an absence, and that is REPORTED, not
		// silent. The bare `[]` this line returns is pinned as an ARRAY by
		// convex/__tests__/preOrgRefusalCarriesItsMarker.test.ts.
		if (!scope.isMaster && scope.orgSlug === null) return [];
		if (args.recipient !== undefined) {
			assertPersonInboxOwner(scope, args.recipient, "messages:checkNewMessages");
		}

		// WHO is reading, decided once (convex/lib/inboxReader.ts): the verified
		// agent BY ID, or a tenant-confined name reader. Never a free-text name
		// across tenants.
		const reader = await resolveInboxReader(
			ctx,
			scope,
			{
				recipient: args.recipient,
				tenantId: args.tenantId,
				verifiedActor: args.verifiedActor,
				verifiedOrg: args.verifiedOrg,
			},
			"messages:checkNewMessages",
		);
		const receipts = await fetchUnreadReceipts(ctx, reader, {
			recipientInstanceId: args.recipientInstanceId,
			since: args.since,
			take: 100,
		});

		const results = [];
		for (const receipt of receipts) {
			const message = await ctx.db.get(receipt.messageId);
			if (message !== null) {
				results.push({
					receiptId: receipt._id,
					messageId: receipt.messageId,
					from: message.from,
					fromInstanceId: message.fromInstanceId,
					...(message.fromId !== undefined ? { fromId: message.fromId } : {}),
					channel: message.channel,
					content: message.content,
					createdAt: message.createdAt,
				});
			}
		}

		return results;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// checkNewMessagesEnvelope — envelope-guarded variant of checkNewMessages.
//
// Day 102 — Pi BLOCKER task k1702xaahb: 36 unread messages = 53 KB of content
// exceeded the Claude Code tool-response cap and crashed the cron. This variant
// adds (a) a `limit` arg (default 20, clamp [1,50]), (b) a `maxBytes` arg
// (default 40_000, clamp [1_000, 60_000]) summing JSON.stringify(projected)
// per included row, (c) returns `{messages, truncated, nextSince}` so callers
// can resume via `since=nextSince` on the next tick.
//
// The legacy `checkNewMessages` is intentionally left intact for vp-mcp
// <2.12.0 consumers. New mcp-server >=2.12.0 calls THIS variant.
// ─────────────────────────────────────────────────────────────────────────────

export const checkNewMessagesEnvelope = query({
	args: {
		recipient: v.optional(creatorValidator),
		recipientInstanceId: v.optional(v.string()),
		tenantId: v.optional(v.string()),
		since: v.optional(v.number()),
		limit: v.optional(v.number()),
		maxBytes: v.optional(v.number()),
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({
		messages: v.array(
			v.object({
				receiptId: v.id("messageReceipts"),
				messageId: v.id("messages"),
				from: creatorValidator,
				fromInstanceId: v.optional(v.string()),
				fromId: v.optional(v.string()),
				channel: v.optional(v.string()),
				content: v.string(),
				createdAt: v.number(),
			}),
		),
		truncated: v.boolean(),
		nextSince: v.union(v.number(), v.null()),
		staleInProgress: staleInProgressValidator,
		stuckInProgress: cappedStaleInProgressValidator,
		peersStuckOnYou: cappedStaleInProgressValidator,
		deadDependencies: v.optional(deadDependenciesBlockValidator),
	}),
	handler: async (ctx, args) => {
		const limit = Math.min(Math.max(args.limit ?? 20, 1), 50);
		const maxBytes = Math.min(Math.max(args.maxBytes ?? 40_000, 1_000), 60_000);
		const takeBudget = limit + 1;

		// Read-half tenant identity (task sigma/read-half-tenant-identity) —
		// see the identical derivation + comment on checkNewMessages above,
		// which this envelope variant mirrors exactly. R-50: reactively-
		// subscribed public query — refuseWithoutThrow narrows the
		// signed-in-no-org branch to a typed-empty result instead of a throw.
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });

		if (!scope.isMaster && scope.orgSlug === null) {
			return {
				messages: [],
				truncated: false,
				nextSince: null,
				staleInProgress: [],
				stuckInProgress: {
					entries: [],
					total: 0,
					truncated: false,
					actionableStuckCount: 0,
				},
				peersStuckOnYou: {
					entries: [],
					total: 0,
					truncated: false,
					actionableStuckCount: 0,
				},
				deadDependencies: { entries: [], total: 0, truncated: false },
			};
		}

		if (args.recipient !== undefined) {
			assertPersonInboxOwner(
				scope,
				args.recipient,
				"messages:checkNewMessagesEnvelope",
			);
		}

		// WHO is reading, decided once (convex/lib/inboxReader.ts); see
		// checkNewMessages above.
		const reader = await resolveInboxReader(
			ctx,
			scope,
			{
				recipient: args.recipient,
				tenantId: args.tenantId,
				verifiedActor: args.verifiedActor,
				verifiedOrg: args.verifiedOrg,
			},
			"messages:checkNewMessagesEnvelope",
		);
		const receipts = await fetchUnreadReceipts(ctx, reader, {
			recipientInstanceId: args.recipientInstanceId,
			since: args.since,
			take: takeBudget,
		});

		const messages: Array<{
			receiptId: Doc<"messageReceipts">["_id"];
			messageId: Doc<"messages">["_id"];
			from: Doc<"messages">["from"];
			fromInstanceId?: string;
			fromId?: string;
			channel?: string;
			content: string;
			createdAt: number;
		}> = [];
		let bytes = 0;
		let truncated = false;
		let lastIncludedReceiptCreationTime: number | null = null;

		for (const receipt of receipts) {
			if (messages.length >= limit) {
				truncated = true;
				break;
			}
			const message = await ctx.db.get(receipt.messageId);
			if (message === null) continue;
			const projected = {
				receiptId: receipt._id,
				messageId: receipt.messageId,
				from: message.from,
				fromInstanceId: message.fromInstanceId,
				...(message.fromId !== undefined ? { fromId: message.fromId } : {}),
				channel: message.channel,
				content: message.content,
				createdAt: message.createdAt,
			};
			const projectedBytes = JSON.stringify(projected).length;
			if (messages.length > 0 && bytes + projectedBytes > maxBytes) {
				truncated = true;
				break;
			}
			messages.push(projected);
			bytes += projectedBytes;
			lastIncludedReceiptCreationTime = receipt._creationTime;
		}

		const nextSince = truncated ? lastIncludedReceiptCreationTime : null;

		// Day 130 closure gate — surface the recipient's own overdue
		// in_progress work on every check_messages call, no extra cron. This
		// is the ONLY path staleInProgress is delivered on: mcp-server calls
		// exclusively checkNewMessagesEnvelope (tools.ts:2776); the legacy
		// checkNewMessages array contract stays frozen (see its own comment).
		const now = Date.now();
		const operatorRef = await fleetOperatorRef(ctx.db);
		const [staleInProgress, stuckInProgress, peersStuckOnYou, deadDependencies] =
			await Promise.all([
				computeStaleInProgress(ctx, reader.label, now, (task) =>
					taskVisibleTo(reader, task, "assignee", operatorRef),
				),
				computeStuckInProgress(ctx, reader.label, now, (task) =>
					taskVisibleTo(reader, task, "assignee", operatorRef),
				),
				computePeersStuckOnYou(ctx, reader.label, now, (task) =>
					taskVisibleTo(reader, task, "creator", operatorRef),
				),
				computeDeadDependencies(ctx, reader, (task, role) =>
					taskVisibleTo(reader, task, role, operatorRef),
				),
			]);

		return {
			messages,
			truncated,
			nextSince,
			staleInProgress,
			stuckInProgress,
			peersStuckOnYou,
			deadDependencies,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listMyInbox — the unread messages addressed to the CALLING PERSON.
//
// The recipient is never an argument: it is "user:<verified subject>", derived
// from the caller's own scope (a Clerk member), or from the token row behind a
// `verifiedPerson` carried by the MCP service account. Four callers, each told in
// the shape it can survive (.claude/rules/refusal-is-distinguishable-from-absence.md):
//   anonymous                     RAISES RBAC_DENIED
//   signed in, no organisation    { refused: true, items: [] } (a mounted render)
//   the bare service account /
//   a master with no org          RAISES RBAC_DENIED (it is not a person)
//   a person                      { items } -- a real absence is { items: [] }
// ─────────────────────────────────────────────────────────────────────────────

export const listMyInbox = query({
	args: {
		verifiedPerson: v.optional(verifiedPersonValidator),
		since: v.optional(v.number()),
		limit: v.optional(v.number()),
	},
	returns: v.object({
		refused: v.optional(v.literal(true)),
		items: v.array(
			v.object({
				receiptId: v.id("messageReceipts"),
				messageId: v.id("messages"),
				from: creatorValidator,
				fromInstanceId: v.optional(v.string()),
				fromId: v.optional(v.string()),
				channel: v.optional(v.string()),
				content: v.string(),
				createdAt: v.number(),
			}),
		),
	}),
	handler: async (ctx, args) => {
		const door = "messages:listMyInbox";
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		requireResolvedCaller(transportScope, door);
		// R-54: the verified person is this door's only claim.
		if (args.verifiedPerson === undefined) {
			refuseClaimlessServiceAccount(transportScope, {}, door);
		}
		if (transportScope.refused) return { refused: true as const, items: [] };
		const scope = await resolveVerifiedPerson(
			ctx,
			transportScope,
			args.verifiedPerson,
			{ door },
		);
		if (scope.orgSlug === null || scope.userId === "") {
			throw new ConvexError(
				`RBAC_DENIED: "${door}" reads a person's inbox and the caller is not a person — ${JSON.stringify({ reason: "not-a-person", door, orgSlug: scope.orgSlug })}`,
			);
		}
		// A-8: the person's receipts are located by the org's permanent ID
		// (`tenantOrgId`), never by the slug label: a person's subject is the same in
		// every org, so a label key hands the new holder of a slug the receipts the
		// same person received in the former holder's tenant. No ID, no receipts.
		const orgId = scope.orgClerkId;
		const recipient = memberActorOf(scope);
		const limit = Math.min(Math.max(args.limit ?? 20, 1), 50);
		const since = args.since;
		const receipts =
			orgId === undefined
				? []
				: await ctx.db
						.query("messageReceipts")
						.withIndex("by_tenant_recipient_unread_clerk_id", (q) =>
							q
								.eq("tenantOrgId", orgId)
								.eq("recipient", recipient)
								.eq("readAt", undefined),
						)
						.filter((q) =>
							since !== undefined ? q.gt(q.field("_creationTime"), since) : true,
						)
						.take(limit);
		const items = [];
		for (const receipt of receipts) {
			const message = await ctx.db.get(receipt.messageId);
			if (message === null) continue;
			items.push({
				receiptId: receipt._id,
				messageId: receipt.messageId,
				from: message.from,
				fromInstanceId: message.fromInstanceId,
				...(message.fromId !== undefined ? { fromId: message.fromId } : {}),
				channel: message.channel,
				content: message.content,
				createdAt: message.createdAt,
			});
		}
		return { items };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// markAsRead — mark one or more receipts as read
// ─────────────────────────────────────────────────────────────────────────────

export const markAsRead = mutation({
	args: {
		// Accept raw strings (not v.id("messageReceipts")) so we can normalize
		// each element ourselves and throw an actionable ConvexError instead of
		// letting the v.id() validator reject before the handler runs. Convex
		// prod REDACTS non-ConvexError validator messages before they reach the
		// client (issue #1064) — only an explicitly-thrown ConvexError's .data
		// payload survives the wire.
		receiptIds: v.array(v.string()),
		// k179nrp3apj700pm0h1ckewm2h8b3nz7 — ownership gate. When provided, every
		// resolved receipt MUST belong to this recipient or the whole call is
		// rejected (RBAC_DENIED). Optional only to stay behavior-preserving for
		// legacy/system callers that predate the MCP-layer guard (mirrors the
		// deleteMessage callerOrchestrator pattern above); the MCP tool now
		// ALWAYS passes it (tools.ts mark_as_read), closing the cross-owner hole
		// where any caller could mark another orchestrator's mail read.
		callerOrchestrator: v.optional(creatorValidator),
		// A person reached through the MCP service account acknowledges its OWN
		// receipts (convex/lib/personPrincipal.ts); scope rebuilt from its token.
		verifiedPerson: v.optional(verifiedPersonValidator),
		// The acting agent, by ID, forwarded by the MCP transport (believed from the
		// service account only): the receipts it may mark are its own.
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.number(),
	handler: async (ctx, args) => {
		// write-contract: two imperative callers — MCP: mcp-server client.mutation("messages:markAsRead", …) at mcp-server/src/tools.ts:3423; dashboard: components/messages/message-timeline.tsx:75 useMutation(api.messages.markAsRead) (dashboard origin/main 00a43cf, an event-handler call, never a subscription; measured 2026-10-03 with `grep -rn "messages:markAsRead" mcp-server/src` and `git -C <dashboard> grep -n "api.messages.markAsRead" origin/main -- app components hooks lib contexts providers`). The org/RBAC-keyed throw is an R-16 refusal at an imperative call that the caller catches, not an uncaught Server Error.
		//
		// Fail-closed multi-tenant fix (defect class: authority attached to an
		// anonymously-registered object — see
		// .claude/rules/authority-attached-to-anonymous-object.md). markAsRead
		// used to authorize solely on the client-supplied callerOrchestrator
		// argument: an anonymous caller (or a caller from a DIFFERENT org)
		// could pass ANY orchestrator name and mark that org's receipts read.
		// withOrgScope is called WITHOUT allowNoIdentityMaster — the MCP
		// server always presents a real Clerk identity (the caller's own org
		// JWT or its service-account token; see
		// mcp-server/src/authenticatedConvexClient.ts), so the fail-closed
		// default here never breaks that live path.
		const transportScope = await withOrgScope(ctx);
		const scope = await resolveVerifiedPerson(
			ctx,
			transportScope,
			args.verifiedPerson,
			{
				door: "messages:markAsRead",
				assertedName: args.callerOrchestrator,
			},
		);

		const normalizedIds = args.receiptIds.map((raw, index) =>
			requireId(
				ctx,
				"messageReceipts",
				raw,
				`receiptIds[${index}]`,
				"Use the full 32-char receiptId returned by check_messages.",
			),
		);

		// WHO is marking. A verified agent (or verified org), and the fleet service
		// account, are decided by the inbox reader: a receipt is marked only when
		// it is THIS reader's (ID, tenant, and for a legacy receipt the exact name).
		// The service account asserting a bare name is no longer a licence over every
		// org's namesake. A Clerk member keeps the roster + tenant gates below.
		// A CLAIMLESS master that names no owner (the check-messages skill calls
		// mark_as_read with only receiptIds) marks the receipts it lists:
		//  - EXPAND (inboxReader.ts UNCLAIMED_SERVICE_ACCOUNT_READS_EVERY_TENANT
		//    `true`): any tenant, exactly as production served it.
		//  - CONTRACT (flag `false`): the fleet service account marks ONLY the
		//    fleet's tenants, the set the fleet reader uses ([unstamped, operator
		//    slug]); a receipt of any other tenant is refused whole with
		//    RBAC_DENIED (tenant-receipt-needs-verified-reader), a client
		//    tenant's receipt being marked through its verified reader.
		//  - A master of masterSource "operator-admin" is unchanged: that grant is
		//    made only in a read-only ctx (auth.ts withOrgScope, isReadOnlyCtx), so
		//    a mutation never resolves it and it cannot reach this door claimless.
		// A claim (verifiedActor / verifiedOrg) or a named owner goes to the
		// inbox reader as before.
		const claimed =
			args.verifiedActor !== undefined || args.verifiedOrg !== undefined;
		const masterNamesNoOwner =
			!claimed && scope.isMaster && args.callerOrchestrator === undefined;
		const unclaimedMasterNamesNoOwner =
			masterNamesNoOwner && UNCLAIMED_SERVICE_ACCOUNT_READS_EVERY_TENANT;
		// CONTRACT: the tenants a claimless, ownerless service account may mark, by
		// permanent org ID (the unstamped fleet shape, and the operator org's ID).
		let fleetTenants: ReadonlyArray<string | undefined> | undefined;
		if (masterNamesNoOwner && !UNCLAIMED_SERVICE_ACCOUNT_READS_EVERY_TENANT) {
			fleetTenants = await fleetTenantOrgIds(ctx.db);
		}
		// A claimed caller never takes the claimless master path: the ONLY way past
		// the inbox reader is a claimless master naming no owner, which `!claimed`
		// guards (a seat omits callerOrchestrator, so without it a claim would mark
		// across tenants). A Clerk member without a claim keeps the roster + tenant
		// gates.
		const reader =
			!unclaimedMasterNamesNoOwner &&
			fleetTenants === undefined &&
			(claimed || scope.isMaster)
				? await resolveInboxReader(
						ctx,
						transportScope,
						{
							recipient: args.callerOrchestrator,
							verifiedActor: args.verifiedActor,
							verifiedOrg: args.verifiedOrg,
						},
						"messages:markAsRead",
					)
				: undefined;

		const now = Date.now();
		let count = 0;
		for (const receiptId of normalizedIds) {
			const receipt = await ctx.db.get(receiptId);
			if (receipt === null) continue;
			if (
				fleetTenants !== undefined &&
				!rowInTenantOrgs(receipt, fleetTenants)
			) {
				throw new ConvexError(
					`RBAC_DENIED: receipt ${receiptId} belongs to a client organisation; it is marked through that organisation's verified reader, never by the fleet service account — ${JSON.stringify({ reason: "tenant-receipt-needs-verified-reader", door: "messages:markAsRead" })}`,
				);
			}
			if (reader !== undefined) {
				if (!ownsReceipt(reader, receipt)) {
					throw new ConvexError(
						`RBAC_DENIED: receipt ${receiptId} is not the verified reader's — ${JSON.stringify({ reason: "receipt-not-yours", door: "messages:markAsRead", kind: reader.kind })}`,
					);
				}
				if (receipt.readAt === undefined) {
					await ctx.db.patch(receiptId, { readAt: now });
					count++;
				}
				continue;
			}
			// A person's own receipt ("user:<subject>", written by a reply addressed
			// to it) is acknowledged by that person and by nobody else; the tenant
			// gate below still applies.
			const ownPersonReceipt =
				scope.orgSlug !== null &&
				scope.userId !== "" &&
				isHumanActorName(receipt.recipient) &&
				receipt.recipient === memberActorOf(scope);
			if (
				!ownPersonReceipt &&
				!isOrchestratorAllowedForScope(scope, receipt.recipient)
			) {
				throw new ConvexError(
					`RBAC_DENIED: caller may not mark receipt ${receiptId} (recipient "${receipt.recipient}") as read — ${JSON.stringify({ orgSlug: scope.orgSlug })}`,
				);
			}
			// TENANT GATE. The roster above is a string membership, not a tenant
			// boundary: two orgs may both name "seat-x". A non-master caller may
			// only touch a receipt STAMPED with its own org; an absent tenantId
			// asserts nothing and grants nothing (same stance as filterByOrgScope).
			// A-9: the receipt's org is its permanent ID, never its slug label.
			if (!scope.isMaster && !rowInOrg(receipt, scope.orgClerkId)) {
				throw new ConvexError(
					`RBAC_DENIED: caller may not mark receipt ${receiptId} as read — it does not belong to the caller's organisation — ${JSON.stringify({ registration: "messages:markAsRead", orgSlug: scope.orgSlug, reason: "receipt-tenant-mismatch" })}`,
				);
			}
			if (
				args.callerOrchestrator !== undefined &&
				inboxKey(receipt.recipient) !== inboxKey(args.callerOrchestrator)
			) {
				throw new ConvexError(
					`RBAC_DENIED: ${args.callerOrchestrator} is not the recipient of receipt ${receiptId} — mark_as_read denied`,
				);
			}
			if (receipt.readAt === undefined) {
				await ctx.db.patch(receiptId, { readAt: now });
				count++;
			}
		}
		return count;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// deleteMessage — delete a message and cascade-delete its receipts
// RBAC: only the sender or "system" may delete. Pass callerOrchestrator=undefined
// to bypass the check (server-to-server / admin use).
// ─────────────────────────────────────────────────────────────────────────────

// cascadeDeleteMessage — the ONE receipt cascade shared by the agent and the
// human branch of deleteMessage: delete every receipt of the message, then the
// message; returns how many receipts went.
async function cascadeDeleteMessage(
	ctx: MutationCtx,
	messageId: Doc<"messages">["_id"],
): Promise<number> {
	const receipts = await ctx.db
		.query("messageReceipts")
		.withIndex("by_message", (q) => q.eq("messageId", messageId))
		.collect();
	for (const receipt of receipts) {
		await ctx.db.delete(receipt._id);
	}
	await ctx.db.delete(messageId);
	return receipts.length;
}

export const deleteMessage = mutation({
	args: {
		messageId: v.id("messages"),
		callerOrchestrator: v.optional(creatorValidator),
		// The acting agent, by ID (believed from the service account only): it may
		// delete only a message it SENT.
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({ deleted: v.boolean(), receiptsDeleted: v.number() }),
	handler: async (ctx, args) => {
		// write-contract: imperative at both transports, never a render — issued via mcp-server client.mutation("messages:deleteMessage", …) at mcp-server/src/tools.ts:3460, and from vantage-peers-dashboard components/messages/message-delete-button.tsx:23 via useMutation(api.messages.deleteMessage) (measured: `git grep -nE "api\.messages\.deleteMessage\b" origin/main -- app components hooks lib contexts providers` at dashboard origin/main 7bdae4b, 2026-12-18; 1 hit(s)). A signed-in session with no organisation never mounts that component: every protected dashboard page is gated server-side on orgRoster:getMyOrgRoster (lib/auth/dashboardGate.ts) and refused before any page renders. The refusal below is a coded throw at an imperative call, never at a render.
		// Fail-closed multi-tenant fix (same defect class as markAsRead
		// above) — deleteMessage used to authorize solely on the
		// client-supplied callerOrchestrator argument: an anonymous caller
		// (or a caller from a DIFFERENT org) could pass "system" or the
		// sender's own name and delete any org's message. withOrgScope is
		// called WITHOUT allowNoIdentityMaster for the same reason as
		// markAsRead: the MCP server always presents a real Clerk identity
		// on this path.
		//
		// Resolved BEFORE ctx.db.get(args.messageId) (convex-reviewer REVISE
		// on PR #1313): an anonymous caller must get RBAC_DENIED, never
		// "Message not found" — a get-then-scope order lets messageId
		// existence act as an unauthenticated existence oracle.
		const scope = await withOrgScope(ctx);

		// Anonymous/no-identity, non-master (isMaster===false, orgSlug===null)
		// can never pass isOrchestratorAllowedForScope for ANY message.from —
		// refuse here, before ctx.db.get, so a non-existent messageId cannot
		// be distinguished from an existing-but-foreign one by an
		// unauthenticated caller (mirrors checkNewMessages'/listMessages'
		// `!isMaster && orgSlug===null` guard above).
		if (!scope.isMaster && scope.orgSlug === null) {
			throw new ConvexError(
				`RBAC_DENIED: caller may not delete message ${args.messageId} — ${JSON.stringify({ orgSlug: null })}`,
			);
		}

		const message = await ctx.db.get(args.messageId);
		if (!message) {
			throw new ConvexError(
				`MESSAGE_NOT_FOUND: Message not found — ${JSON.stringify({ door: "messages" })}`,
			);
		}

		// A verified agent (or org), or the service account naming a sender: the
		// sender is decided by the inbox reader, BY ID, in the reader's tenant. A
		// bare name asserted by the service account no longer reaches a namesake's
		// message in another org. The fleet "system" word keeps its reach.
		if (
			args.verifiedActor !== undefined ||
			args.verifiedOrg !== undefined ||
			(scope.isMaster &&
				args.callerOrchestrator !== undefined &&
				!isFleetSystemCaller(scope, args.callerOrchestrator))
		) {
			const reader = await resolveInboxReader(
				ctx,
				scope,
				{
					recipient: args.callerOrchestrator,
					verifiedActor: args.verifiedActor,
					verifiedOrg: args.verifiedOrg,
				},
				"messages:deleteMessage",
			);
			if (!ownsSentMessage(reader, message)) {
				throw new ConvexError(
					`RBAC_DENIED: message ${args.messageId} was not sent by the verified reader — ${JSON.stringify({ reason: "not-sender", door: "messages:deleteMessage", kind: reader.kind })}`,
				);
			}
			return { deleted: true, receiptsDeleted: await cascadeDeleteMessage(ctx, args.messageId) };
		}

		if (args.callerOrchestrator === undefined && !scope.isMaster) {
			// HUMAN path (task k17d5k5bw741p3681bc0pq76ah8fk4sn): a dashboard
			// org:admin deletes a message of its OWN organisation (the row's
			// tenantId stamp equals the verified org; an unstamped row is refused)
			// whatever its sender — an agent's or a human's. Destructive: admin only.
			await resolveHumanActor(ctx, scope, {
				door: "messages:deleteMessage",
				adminOnly: true,
			});
			// A-9: the message's org is its permanent ID, never its slug label (the
			// tenant compare resolveHumanActor offers is a slug compare).
			if (!rowInOrg(message, scope.orgClerkId)) {
				throw new ConvexError(
					`RBAC_DENIED: message ${args.messageId} is outside the caller's organisation (tenant boundary) — ${JSON.stringify({ rowId: args.messageId, kind: "message", callerOrg: scope.orgSlug })}`,
				);
			}
			return { deleted: true, receiptsDeleted: await cascadeDeleteMessage(ctx, args.messageId) };
		}

		if (!isOrchestratorAllowedForScope(scope, message.from)) {
			throw new ConvexError(
				`RBAC_DENIED: caller may not delete message ${args.messageId} (sender "${message.from}") — ${JSON.stringify({ orgSlug: scope.orgSlug })}`,
			);
		}

		// TENANT GATE (same as markAsRead): the roster check above is a name
		// match, not a tenant boundary, and this mutation cascade-deletes the
		// message's receipts. A non-master caller may only delete a message
		// stamped with its own org.
		if (!scope.isMaster && !rowInOrg(message, scope.orgClerkId)) {
			throw new ConvexError(
				`RBAC_DENIED: caller may not delete message ${args.messageId} — it does not belong to the caller's organisation — ${JSON.stringify({ registration: "messages:deleteMessage", orgSlug: scope.orgSlug, reason: "message-tenant-mismatch" })}`,
			);
		}

		// RBAC: callerOrchestrator is required and must match message.from
		if (args.callerOrchestrator === undefined) {
			throw new ConvexError(
				`RBAC_DENIED: callerOrchestrator is required to delete a message — omitting it is refused, not exempted — ${JSON.stringify({ registration: "messages:deleteMessage", orgSlug: scope.orgSlug, reason: "caller-orchestrator-required" })}`,
			);
		}
		if (
			!isFleetSystemCaller(scope, args.callerOrchestrator) &&
			message.from !== args.callerOrchestrator
		) {
			throw new ConvexError(
				`RBAC_DENIED: only ${message.from} (sender) or system can delete this message — ${JSON.stringify({ registration: "messages:deleteMessage", orgSlug: scope.orgSlug, reason: "not-sender" })}`,
			);
		}

		// Cascade: delete all receipts for this message, then the message.
		return { deleted: true, receiptsDeleted: await cascadeDeleteMessage(ctx, args.messageId) };
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listMessages — get messages for a day or from a sender (history/replay)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The sender narrowing of a `listMessages` read, applied as a query filter on an
 * index range BEFORE the take. One site for the master and the organisation
 * paths alike: a sender (when given) is matched here and nowhere else.
 */
function senderFilter(
	q: FilterBuilder<NamedTableInfo<DataModel, "messages">>,
	from: string | undefined,
) {
	return from !== undefined ? q.eq(q.field("from"), from) : true;
}

export const listMessages = query({
	args: {
		fields: v.optional(v.union(v.literal("lite"), v.literal("full"))), // v2.4.12 accept (no-op for now) — closes ArgumentValidationError from MCP wrappers passing fields
		sessionDay: v.optional(v.number()),
		from: v.optional(creatorValidator),
		limit: v.optional(v.number()),
		// S3.3 B8 follow-up batch 2 — cursor paging anchor (newest-first).
		createdBefore: v.optional(v.number()),
		// The organisation the MCP transport VERIFIED for a bearer that reaches
		// Convex as the fleet service account. Believed from the service account
		// only; the read then runs under that org's member scope, so the tenant
		// index range below is the read itself (convex/lib/verifiedOrg.ts).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.array(
		v.object({
			_id: v.id("messages"),
			_creationTime: v.number(),
			from: creatorValidator,
			fromInstanceId: v.optional(v.string()),
			fromId: v.optional(v.string()),
			channel: v.optional(v.string()),
			to: v.optional(creatorValidator),
			content: v.string(),
			sessionDay: v.optional(v.number()),
			createdAt: v.number(),
			// Day 98 Cat A k17e611z4 fix — issues #655, #644, #643. Multi-tenant
			// rows carry tenantId; returns shape must declare it or Convex
			// emits ReturnsValidationError "extra field tenantId".
			tenantId: v.optional(v.string()),
			tenantOrgId: v.optional(v.string()),
		}),
	),
	handler: async (ctx, args) => {
		// ── Identity-derived tenant scope ────────────────────────────────────────
		// m977mqck: no-identity callers (MCP server / CLI) → isMaster=true, all rows.
		// m9748paff: Clerk callers are fail-CLOSED — scoped to their own tenantId.
		// k179fk0c: same per-tool tenancy doctrine as tasks.list.
		// isolation-contract: NO reactive subscriber. Re-decided (task
		// k1749w7ecx2yffr1hbhjpk8v858fbrf1), not inherited from R-50. Measured by
		// command: `grep -rn "api\.messages\.listMessages" --include=*.ts
		// --include=*.tsx` in vantage-peers-dashboard (origin/main) finds ZERO
		// call sites; the only consumers are one-shot reads — mcp-server
		// `list_messages` (tools.ts, `convex.query`) and the `messages-feed` UI
		// primitive (`fetchConvex`, which renders a thrown error as an error
		// div). A signed-in caller with no organisation therefore has no render
		// for a throw to crash, and a bare `[]` would be byte-identical to "no
		// messages exist". So `alsoRefusePreOrg` raises `RBAC_DENIED` at it. The
		// helper also runs BEFORE requireScope, which would otherwise raise for
		// that caller with a different, un-coded message.
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		requireResolvedCaller(transportScope, "messages:listMessages", {
			alsoRefusePreOrg: true,
		});
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"messages:listMessages",
		);
		requireScope(scope, "view-own-tasks");

		const limit = args.limit ?? 100;
		const before = args.createdBefore;
		// Indexes ending in `createdAt` cannot carry a range on creation time: the
		// cursor anchor is applied by the read, ahead of the take.
		const olderThanAnchor = <Q extends OrderedQuery<DataModel["messages"]>>(
			source: Q,
		): Q =>
			before === undefined
				? source
				: filter(
						source,
						withinScanCap(
							"messages:listMessages",
							(r: Doc<"messages">) => r._creationTime < before,
						),
					);

		let rows: Doc<"messages">[];

		if (!scope.isMaster && scope.orgSlug !== null) {
			// ── Clerk (non-master) path — tenant-scoped index ─────────────────────
			// Push tenantId equality BEFORE .take(limit) using by_tenant_created so
			// fleet (null-tenant) traffic cannot crowd out tenant rows in the window.
			// With a day, the read opens `by_day` (below); without one, the tenant-scoped
			// index is used and `from` is a .filter() on that range before the take.
			// (task k176wgsrhha0fr0dxxahctvhw588q5a1, Eta completeness edge from PR #775
			// verdict jn7563v34)
			// The org's rows are selected by its permanent ID (`tenantOrgId`), never by
			// the slug: a slug is a label a takeover hands to another org (sweep site
			// A-10). A caller whose mapping carries no ID reads nothing; a row with no
			// ID (noSlug, absentSlug) belongs to no org.
			const callerOrgClerkId = scope.orgClerkId;
			if (callerOrgClerkId === undefined) {
				rows = [];
			} else if (args.sessionDay !== undefined) {
				// A day is an index range of its own (`by_day`), with the
				// `createdBefore` anchor inside it. The organisation and the sender
				// are narrowed by a filter on that range BEFORE the take: the range
				// is one day's volume, never the organisation's whole history (a
				// busy organisation's old day read past the per-function read limit).
				const sessionDay = args.sessionDay;
				rows = await ctx.db
					.query("messages")
					.withIndex("by_day", (q) => {
						const base = q.eq("sessionDay", sessionDay);
						return before !== undefined ? base.lt("_creationTime", before) : base;
					})
					.order("desc")
					.filter((q) =>
						q.and(
							q.eq(q.field("tenantOrgId"), callerOrgClerkId),
							senderFilter(q, args.from),
						),
					)
					.take(limit);
			} else {
				rows = await olderThanAnchor(
					ctx.db
						.query("messages")
						.withIndex("by_tenant_created_clerk_id", (q) =>
							q.eq("tenantOrgId", callerOrgClerkId),
						)
						.order("desc")
						// The sender narrows the organisation's range BEFORE the take.
						.filter((q) => senderFilter(q, args.from)),
				).take(limit);
			}
		} else {
			// ── Master path ────────────────────────────────────────────────────────
			// Every caller filter is applied by the READ, newest first (the cursor
			// contract runs downward), never after the take. A day is an index range
			// (`by_day`), with the `createdBefore` anchor inside it (`_creationTime`
			// is the index's implicit last field); a sender, when one is also given,
			// narrows THAT range by a filter before the take. The day's volume is
			// bounded, the busiest sender's history is not: reading the sender's
			// range and filtering the day inside it walked every message the sender
			// ever wrote for an old day or a large page (prod "Server Error" at
			// 44b78b46). A sender alone is the sender's index range. There is no
			// (sender, day) index on purpose: a second index keyed by the sender's
			// NAME is one more R-53 site, and the day's range is already small.
			if (args.sessionDay !== undefined) {
				const sessionDay = args.sessionDay;
				const byDay = ctx.db
					.query("messages")
					.withIndex("by_day", (q) => {
						const base = q.eq("sessionDay", sessionDay);
						return before !== undefined ? base.lt("_creationTime", before) : base;
					})
					.order("desc");
				rows = await byDay
					.filter((q) => senderFilter(q, args.from))
					.take(limit);
			} else if (args.from !== undefined) {
				const from = args.from;
				rows = await olderThanAnchor(
					ctx.db
						.query("messages")
						.withIndex("by_from", (q) => q.eq("from", from))
						.order("desc"),
				).take(limit);
			} else {
				rows = await ctx.db
					.query("messages")
					.withIndex("by_creation_time", (q) =>
						q.lt("_creationTime", before ?? Number.MAX_VALUE),
					)
					.order("desc")
					.take(limit);
			}
		}

		return rows.slice(0, limit);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// getUnreadCount — count unread receipts for a recipient role
// ─────────────────────────────────────────────────────────────────────────────

export const getUnreadCount = query({
	args: {
		// Optional: an agent presenting a verified identity is identified by it.
		orchestratorId: v.optional(creatorValidator),
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	// A served caller gets the bare number; a signed-in caller with no
	// organisation gets the typed envelope (a zero would be a false figure).
	returns: v.union(
		v.number(),
		v.object({ refused: v.literal(true), count: v.number() }),
	),
	handler: async (ctx, args) => {
		const door = "messages:getUnreadCount";
		// GATE — this read took NO identity check: it counted the unread receipts
		// of ANY recipient name for ANY caller, including one presenting no
		// credential at all. `messageReceipts` carries `tenantId`, so a non-master
		// caller is served only its OWN organisation's receipts, pushed into the
		// index (`by_tenant_recipient_unread`) before the scan cap, never a filter
		// after the read.
		//
		// CALLERS (measured): MCP — none (grep getUnreadCount mcp-server/src -> 0);
		// dashboard — app-sidebar.tsx:289 and message-timeline.tsx:66, both
		// `useQuery`, both in a mounted shell behind clerkMiddleware.
		//   anonymous            -> RAISES RBAC_DENIED (no mounted render exists).
		//   signed in, no org    -> `{ refused: true, count: 0 }`: a mounted render
		//                           (the sidebar badge) cannot take a throw, and a
		//                           bare 0 is byte-identical to "nothing unread". The
		//                           dashboard reads both shapes (readUnreadCount,
		//                           vantage-peers-dashboard PR #60).
		//   member, off-roster   -> `{ refused: true, count: 0 }` (same envelope).
		//   member, own roster   -> the unread count of its own tenant.
		//   fleet master         -> unchanged (all tenants, by recipient).
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		requireResolvedCaller(scope, door);

		// A verified identity, or a master: the reader is decided by
		// convex/lib/inboxReader.ts (the agent BY ID; the fleet service account
		// by name in the FLEET's tenant only; the operator admin cross-tenant).
		if (
			args.verifiedActor !== undefined ||
			args.verifiedOrg !== undefined ||
			scope.isMaster
		) {
			const reader = await resolveInboxReader(
				ctx,
				scope,
				{
					recipient: args.orchestratorId,
					verifiedActor: args.verifiedActor,
					verifiedOrg: args.verifiedOrg,
				},
				door,
			);
			const receipts = await fetchUnreadReceipts(ctx, reader, {
				take: UNREAD_RECEIPTS_SCAN_CAP,
			});
			return receipts.length;
		}
		if (scope.orgSlug === null) {
			return { refused: true as const, count: 0 };
		}
		const orchestratorId = args.orchestratorId;
		if (orchestratorId === undefined) {
			throw new ConvexError(
				`RBAC_DENIED: a member counts the unread mail of a named orchestrator and none was named — ${JSON.stringify({ reason: "recipient-required", door })}`,
			);
		}
		// A member counts only the mailbox of an orchestrator on ITS OWN roster
		// (the free `orchestratorId` argument is not a licence to probe another
		// recipient's mailbox inside the tenant). Off-roster is the SAME typed
		// envelope as pre-org, never a bare 0 (the bytes of an absence) and never
		// a throw (the sidebar badge is a mounted useQuery). Bound on the
		// normalised name (NFC + lowercase + trim) on both sides; "*" names nobody.
		// isolation-contract: subscribers enumerated with
		// grep -rn "api.messages.getUnreadCount" in vantage-peers-dashboard
		// (app-sidebar.tsx, message-timeline.tsx), both read the envelope (PR #60).
		if (!isOrchestratorOnOrgRoster(scope, orchestratorId)) {
			return { refused: true as const, count: 0 };
		}
		// STORED-FORM LOOKUP. `messageReceipts.recipient` is written verbatim by
		// the delivery core: a broadcast stores the roster entry as the roster
		// spells it, a direct send stores the trimmed profile id. Neither path
		// normalises, so a roster entry "Eta" has receipts stored as "Eta".
		// Looking up only normalizeOrchestratorId(name) would MISS those rows and
		// under-count, so the index is probed with every stored form that the
		// normalised name can denote: the normalised form, the argument as sent,
		// and each roster spelling that normalises to it (distinct keys, so no
		// receipt is counted twice).
		const wanted = normalizeOrchestratorId(orchestratorId);
		const storedForms = new Set<string>([wanted, orchestratorId.trim()]);
		for (const entry of scope.allowedOrchestrators) {
			if (entry !== "*" && normalizeOrchestratorId(entry) === wanted) {
				storedForms.add(entry);
			}
		}
		// A-11: a member's receipts are counted by its org's permanent ID, never by
		// the slug label; a member whose mapping carries no ID counts none.
		const orgId = scope.orgClerkId;
		let unread = 0;
		for (const recipient of storedForms) {
			if (orgId === undefined) break;
			const receipts = await ctx.db
				.query("messageReceipts")
				.withIndex("by_tenant_recipient_unread_clerk_id", (q) =>
					q
						.eq("tenantOrgId", orgId)
						.eq("recipient", recipient)
						.eq("readAt", undefined),
				)
				.take(UNREAD_RECEIPTS_SCAN_CAP);
			unread += receipts.length;
		}
		return unread;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listBroadcastStatus — show who read a broadcast message and who didn't
// ─────────────────────────────────────────────────────────────────────────────

export const listBroadcastStatus = query({
	args: {
		fields: v.optional(v.union(v.literal("lite"), v.literal("full"))), // v2.4.12 accept (no-op for now) — closes ArgumentValidationError from MCP wrappers passing fields
		messageId: v.id("messages"),
		// Fix for the "list_broadcast_status returns Server Error" incident: the
		// MCP wrapper (mcp-server/src/tools.ts) always sent `limit` even when the
		// caller omitted it, but this arg list previously did not declare it,
		// so Convex rejected EVERY call with ArgumentValidationError. `limit` is
		// now declared AND applied (see `truncated` below — a capped list never
		// looks complete).
		limit: v.optional(v.number()),
		// Transport-verified org of a service-account bearer (see listMessages).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({
		messageId: v.id("messages"),
		from: creatorValidator,
		channel: v.optional(v.string()),
		createdAt: v.number(),
		receipts: v.array(
			v.object({
				recipient: v.string(),
				recipientInstanceId: v.optional(v.string()),
				read: v.boolean(),
				readAt: v.optional(v.number()),
			}),
		),
		// True when `limit` truncated the receipts list — "I showed you N of M"
		// must never render identically to "there are N".
		truncated: v.boolean(),
	}),
	handler: async (ctx, { messageId, limit, verifiedOrg }) => {
		// GATE — membership of the message's OWN channel, resolved BEFORE the
		// receipts are read. Measured against the serving deployment: this query
		// answered a caller with NO CREDENTIAL AT ALL with the message's sender,
		// channel, timestamp and every recipient's read state. Read receipts are a
		// fact about OTHER PARTIES, so "some authenticated caller" is not entitled
		// (coordinator ruling). A non-master caller must (1) be a resolved member
		// of an active org holding `view-own-tasks` (the same scope
		// `listMessages` demands), (2) belong to the org that SENT the message
		// (`message.tenantId`), and (3) be on its channel under the same rule
		// `listByChannel` already applies (`isChannelOnScope`). Master passes.
		// Predicate lives inside the query, before any receipt row is read.
		//
		// REFUSAL SHAPE — a RAISE. isolation-contract: no reactive subscriber.
		// Enumerated by command against vantage-peers-dashboard:
		//   grep -rn "api\.issues\.\|api\.messages\." --include=*.tsx --include=*.ts \
		//     app components hooks lib contexts providers | grep "listBroadcastStatus"  -> 0 hits
		// Its only consumer is the MCP `list_broadcast_status` tool (one-shot
		// `convex.query`). So `alsoRefusePreOrg` is safe and a throw crashes no
		// render. See .claude/rules/refusal-is-distinguishable-from-absence.md.
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		requireResolvedCaller(transportScope, "messages:listBroadcastStatus", {
			alsoRefusePreOrg: true,
		});
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			verifiedOrg,
			"messages:listBroadcastStatus",
		);
		requireScope(scope, "view-own-tasks");

		const message = await ctx.db.get(messageId);
		if (!message) {
			throw new ConvexError(
				`MESSAGE_NOT_FOUND: Message not found — ${JSON.stringify({ door: "messages" })}`,
			);
		}

		if (!scope.isMaster) {
			// A-12: the sending org is the row's permanent ID, never its slug label.
			if (!rowInOrg(message, scope.orgClerkId)) {
				throw new ConvexError(
					`RBAC_DENIED: "messages:listBroadcastStatus" refuses a caller outside the organisation that sent message ${messageId} — ${JSON.stringify(
						{
							registration: "messages:listBroadcastStatus",
							orgSlug: scope.orgSlug,
							reason: "cross-tenant",
						},
					)}`,
				);
			}
			if (!isChannelOnScope(scope, message.channel)) {
				throw new ConvexError(
					`RBAC_DENIED: "messages:listBroadcastStatus" refuses a caller who is not on channel "${message.channel}" of message ${messageId} — ${JSON.stringify(
						{
							registration: "messages:listBroadcastStatus",
							orgSlug: scope.orgSlug,
							reason: "not-on-channel",
						},
					)}`,
				);
			}
		}

		// Deterministic order from the `by_message` index — no Date.now() here,
		// queries must stay reproducible for reactivity.
		const receipts = await ctx.db
			.query("messageReceipts")
			.withIndex("by_message", (q) => q.eq("messageId", messageId))
			.collect();

		const mapped = receipts.map((r) => ({
			recipient: r.recipient,
			recipientInstanceId: r.recipientInstanceId,
			read: r.readAt !== undefined,
			readAt: r.readAt,
		}));

		const truncated = limit !== undefined && mapped.length > limit;
		const page = limit !== undefined ? mapped.slice(0, limit) : mapped;

		return {
			messageId,
			from: message.from,
			channel: message.channel,
			createdAt: message.createdAt,
			receipts: page,
			truncated,
		};
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listByChannel — list recent messages for a channel (or all if unspecified)
// ─────────────────────────────────────────────────────────────────────────────

const listByChannelRow = v.object({
	_id: v.id("messages"),
	_creationTime: v.number(),
	from: creatorValidator,
	fromInstanceId: v.optional(v.string()),
	fromId: v.optional(v.string()),
	tenantId: v.optional(v.string()),
	tenantOrgId: v.optional(v.string()),
	channel: v.string(),
	content: v.string(),
	sessionDay: v.optional(v.number()),
	createdAt: v.number(),
});

export const listByChannel = query({
	args: {
		channel: v.optional(v.string()),
		limit: v.optional(v.number()),
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	// A bare array is a served result (rows, or a genuine absence). The
	// envelope is the refusal, said to a caller whose render is subscribed, or
	// (`truncated`) a list that stopped at the scan cap.
	returns: v.union(
		v.array(listByChannelRow),
		v.object({
			refused: v.literal(true),
			items: v.array(listByChannelRow),
			truncated: v.optional(v.literal(true)),
			code: v.optional(v.literal("SCAN_CAP_EXCEEDED")),
		}),
		v.object({
			items: v.array(listByChannelRow),
			truncated: v.literal(true),
			code: v.literal("SCAN_CAP_EXCEEDED"),
		}),
	),
	handler: async (ctx, args) => {
		const { channel, limit } = args;
		const take = limit ?? 100;
		// R-50: reactively-subscribed public query — refuseWithoutThrow narrows
		// the signed-in-no-org branch to a typed-empty scope (isChannelAllowed
		// below already renders that scope as "broadcast only", never a throw).
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		// R-54: the service account is admitted on a verified claim only: an
		// operator-organisation agent, or the organisation it is served as.
		await requireClaimedCaller(
			ctx,
			transportScope,
			{ verifiedActor: args.verifiedActor, verifiedOrg: args.verifiedOrg },
			"messages:listByChannel",
		);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"messages:listByChannel",
		);

		// THE FAIL-OPEN POLE, CLOSED. This registration is the ONE of the fourteen
		// measured leaks that was NOT unguarded — it resolves a scope on the line
		// above and then DISCARDS it for one channel. `isChannelAllowed` below
		// returns true for `ch === "broadcast"` unconditionally, so at commit
		// bd8c60e9 a caller presenting NO CREDENTIAL AT ALL was served broadcast
		// message content straight off the public deployment URL (1 row, measured).
		// A HARDCODED LITERAL IS NOT AN AUTHORISATION — the same defect class as a
		// constant namespace standing in for a resolved one
		// (.claude/rules/authority-attached-to-anonymous-object.md).
		//
		// This is also why an instrument that only asks "does it resolve an
		// identity" cannot see this site, and why R-50/R-51 could not either: the
		// refusal SHAPE here was already correct, there simply was no refusal on
		// the anonymous pole at all.
		//
		// withOrgScope returns the IDENTICAL empty shape (orgSlug null, not master)
		// for both the anonymous branch and the signed-in-no-org `refused` branch,
		// so this ONE check closes both. Everything below is unchanged: an ordinary
		// member of an ACTIVE org still reads broadcast and still reads its own
		// roster's channels (both pinned as ALLOW poles in
		// publicRegistrationResolvesCaller.test.ts — a withheld grant here would be
		// as much a defect as the leak).
		// REFUSAL SHAPE — typed empty, never a throw: reactively-subscribed public
		// READ (R-50/R-51).
		//
		// REFUSAL SHAPE, CORRECTED (task k177hpz3cx9bb842tc9201wf118f94sa). The two
		// lines above reasoned correctly about R-50 and then drew the wrong
		// conclusion for the ANONYMOUS pole. A caller with no credential at all has
		// no mounted render for a throw to crash: the only subscribing consumer of
		// this backend is the vantage-peers-dashboard Next.js app, every route of
		// which sits behind `clerkMiddleware`, so no `useQuery` subscription is ever
		// established without a Clerk session. Returning an empty SUCCESS to that
		// caller is the defect — "you may not" and "there is nothing" come out as
		// identical bytes. `missions:list` has raised RBAC_DENIED at this same pole
		// in production all along while being reactively subscribed
		// (components/missions/mission-board.tsx:25).
		//
		// A dashboard `useQuery` DOES subscribe to this read
		// (components/messages/message-timeline.tsx:51,
		// components/messages/message-history-table.tsx:85,
		// components/activity/unified-activity-feed.tsx:153 — measured by grep in
		// vantage-peers-dashboard, origin/main), so `alsoRefusePreOrg` is NOT
		// passed: a throw would crash the pre-organisation caller's mounted render.
		//
		// RE-DECIDED (task k1749w7ecx2yffr1hbhjpk8v858fbrf1), not inherited: R-50's
		// reasoning (never throw at a mounted render) holds, but it justified a
		// bare `[]`, which is byte-identical to "no messages exist". Both
		// value-reading consumers already normalise the envelope
		// (message-timeline.tsx:55-59, unified-activity-feed.tsx normaliseList:
		// `Array.isArray(r) ? r : (r.items ?? [])`), so `{ refused: true, items: [] }`
		// renders as empty AND says it was refused.
		// See `.claude/rules/refusal-is-distinguishable-from-absence.md`.
		requireResolvedCaller(scope, "messages:listByChannel");
		if (!scope.isMaster && scope.orgSlug === null) {
			return { refused: true as const, items: [] };
		}

		// Fail-closed channel scoping. Messages DO carry `tenantId` (schema.ts, set
		// by sendMessage from the verified sender's org — never a client argument),
		// and a client's "broadcast" is tenant-scoped at write time. So the
		// "broadcast" channel is NOT universally shared: a hardcoded
		// `ch === "broadcast"` grant served every org's broadcast rows to every
		// resolved member (cross-tenant read). A non-master caller reads only rows
		// of its OWN tenant, pushed into the index predicate, and within that
		// tenant only channels `isChannelOnScope` admits. The master reads all.
		if (scope.isMaster) {
			if (channel !== undefined) {
				return await ctx.db
					.query("messages")
					.withIndex("by_channel", (q) => q.eq("channel", channel))
					.order("desc")
					.take(take);
			}
			return await ctx.db.query("messages").order("desc").take(take);
		}

		if (scope.orgSlug === null) return { refused: true as const, items: [] };
		// A-13: rows are selected by the org's permanent ID (`tenantOrgId`), never by
		// the slug label. A caller whose mapping carries no ID is served an absence.
		// The `team/<slug>` prefix inside `isChannelOnScope` only NARROWS the channel
		// names within the org's own rows; it selects no row.
		const orgId = scope.orgClerkId;
		if (orgId === undefined) return [];

		if (channel !== undefined) {
			if (!isChannelOnScope(scope, channel)) return [];
			return await ctx.db
				.query("messages")
				.withIndex("by_tenant_channel_clerk_id", (q) =>
					q.eq("tenantOrgId", orgId).eq("channel", channel),
				)
				.order("desc")
				.take(take);
		}

		// The channel roster is applied by the read, ahead of the take.
		const read = await rowsWithinScanCap(
			(r: Doc<"messages">) => isChannelOnScope(scope, r.channel),
			(predicate) =>
				filter(
					ctx.db
						.query("messages")
						.withIndex("by_tenant_created_clerk_id", (q) =>
							q.eq("tenantOrgId", orgId),
						)
						.order("desc"),
					predicate,
				).take(take),
		);
		return read.truncated ? incompleteList(read.rows) : read.rows;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// listByChannelPaginated — the dashboard message-history table's own read.
//
// `components/messages/message-history-table.tsx:85` (vantage-peers-dashboard
// origin/main e2dc58f) calls `usePaginatedQuery(api.messages.listByChannel,
// { from?, since?, until? })`. usePaginatedQuery injects `paginationOpts`, and
// `listByChannel` (args: channel, limit) rejects it BEFORE its handler runs
// ("Unexpected field `paginationOpts` in object" — reproduced in
// convex/__tests__/operatorListByChannel.test.ts), which prod shows as
// `Server Error` for EVERY caller, org or no org. Same cure as
// `tasks.listPaginated`: a dedicated paginated read, same scope rules as
// `listByChannel`, the tenant predicate inside the index range.
//
// Index per branch (never `.filter()`): master -> by_channel / by_from /
// by_createdAt; a non-master -> by_tenant_channel / by_tenant_created. `from`
// is index-backed for the master when no channel is named; in every other
// branch it narrows the already index-bounded page in memory (a page may be
// short, `isDone`/`continueCursor` stay correct). The roster rule
// (`isChannelOnScope`) is applied the same way.
//
// REFUSAL SHAPE (.claude/rules/refusal-is-distinguishable-from-absence.md): a
// caller with no credential is RAISED at; a signed-in caller with no
// organisation gets an empty page carrying `refused: true` (a mounted render
// must not throw, and the bytes must not be those of an absence).
// ─────────────────────────────────────────────────────────────────────────────

// The return validator is exact: PaginationResult also carries optional
// `pageStatus`/`splitCursor`, which would fail it, so project the three fields.
function toHistoryPage(
	result: { isDone: boolean; continueCursor: string },
	page: Doc<"messages">[],
) {
	return {
		page,
		isDone: result.isDone,
		continueCursor: result.continueCursor,
	};
}

export const listByChannelPaginated = query({
	args: {
		paginationOpts: paginationOptsValidator,
		channel: v.optional(v.string()),
		from: v.optional(creatorValidator),
		since: v.optional(v.number()),
		until: v.optional(v.number()),
		verifiedActor: v.optional(verifiedActorValidator),
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({
		page: v.array(listByChannelRow),
		isDone: v.boolean(),
		continueCursor: v.string(),
		refused: v.optional(v.literal(true)),
	}),
	handler: async (ctx, args) => {
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		// R-54: the service account is admitted on a verified claim only: an
		// operator-organisation agent, or the organisation it is served as.
		await requireClaimedCaller(
			ctx,
			transportScope,
			{ verifiedActor: args.verifiedActor, verifiedOrg: args.verifiedOrg },
			"messages:listByChannelPaginated",
		);
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"messages:listByChannelPaginated",
		);
		requireResolvedCaller(scope, "messages:listByChannelPaginated");
		if (!scope.isMaster && scope.orgSlug === null) {
			return {
				page: [],
				isDone: true,
				continueCursor: "",
				refused: true as const,
			};
		}

		const { channel, from, since, until, paginationOpts } = args;

		// `from` is applied by the read, ahead of the page, wherever the index does
		// not carry it.
		const bySender = <Q extends OrderedQuery<DataModel["messages"]>>(source: Q): Q =>
			from === undefined
				? source
				: (source.filter((q) => senderFilter(q, from)) as Q);

		let result: PaginationResult<Doc<"messages">>;
		if (scope.isMaster) {
			if (channel !== undefined) {
				result = await bySender(
					ctx.db
						.query("messages")
					.withIndex("by_channel", (q) => {
						const base = q.eq("channel", channel);
						if (since !== undefined && until !== undefined)
							return base.gte("createdAt", since).lt("createdAt", until);
						if (since !== undefined) return base.gte("createdAt", since);
						if (until !== undefined) return base.lt("createdAt", until);
						return base;
					})
					.order("desc"),
				).paginate(paginationOpts);
			} else if (from !== undefined) {
				result = await ctx.db
					.query("messages")
					.withIndex("by_from", (q) => {
						const base = q.eq("from", from);
						if (since !== undefined && until !== undefined)
							return base.gte("createdAt", since).lt("createdAt", until);
						if (since !== undefined) return base.gte("createdAt", since);
						if (until !== undefined) return base.lt("createdAt", until);
						return base;
					})
					.order("desc")
					.paginate(paginationOpts);
			} else {
				result = await ctx.db
					.query("messages")
					.withIndex("by_createdAt", (q) => {
						if (since !== undefined && until !== undefined)
							return q.gte("createdAt", since).lt("createdAt", until);
						if (since !== undefined) return q.gte("createdAt", since);
						if (until !== undefined) return q.lt("createdAt", until);
						return q;
					})
					.order("desc")
					.paginate(paginationOpts);
			}
			return toHistoryPage(result, result.page);
		}

		if (scope.orgSlug === null) {
			return {
				page: [],
				isDone: true,
				continueCursor: "",
				refused: true as const,
			};
		}
		// A-14: rows are selected by the org's permanent ID, never by the slug label;
		// a caller whose mapping carries no ID is served an empty page (an absence).
		const orgId = scope.orgClerkId;
		if (orgId === undefined) {
			return { page: [], isDone: true, continueCursor: "" };
		}
		if (channel !== undefined && !isChannelOnScope(scope, channel)) {
			// A channel this caller may not read is an absence of ROWS for it, as in
			// `listByChannel` (the tenant predicate would match nothing anyway).
			return { page: [], isDone: true, continueCursor: "" };
		}

		result =
			channel !== undefined
				? await bySender(
						ctx.db
							.query("messages")
						.withIndex("by_tenant_channel_clerk_id", (q) => {
							const base = q.eq("tenantOrgId", orgId).eq("channel", channel);
							if (since !== undefined && until !== undefined)
								return base.gte("createdAt", since).lt("createdAt", until);
							if (since !== undefined) return base.gte("createdAt", since);
							if (until !== undefined) return base.lt("createdAt", until);
							return base;
						})
						.order("desc"),
					).paginate(paginationOpts)
				: await bySender(
						ctx.db
							.query("messages")
						.withIndex("by_tenant_created_clerk_id", (q) => {
							const base = q.eq("tenantOrgId", orgId);
							if (since !== undefined && until !== undefined)
								return base.gte("createdAt", since).lt("createdAt", until);
							if (since !== undefined) return base.gte("createdAt", since);
							if (until !== undefined) return base.lt("createdAt", until);
							return base;
						})
						.order("desc"),
					).paginate(paginationOpts);
		// A named channel was admitted above. With none, the roster's labels are
		// compared normalised, which no index or filter expression can say: a page
		// may hold fewer rows, and `continueCursor` still reaches every one.
		return toHistoryPage(
			result,
			channel !== undefined
				? result.page
				: result.page.filter((r) => isChannelOnScope(scope, r.channel)),
		);
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Day 100 — Phase 2 get_by_id surface fix (task k172735brsw6bc3j2dkkkfxqrx88kkjq)
// Single-row read by Convex doc ID. Returns null on miss (MCP layer reshapes
// to scope-aware "not found"). No validator on returns — schema for messages
// rows varies by send variant; raw row is fine for read-by-id.
// ─────────────────────────────────────────────────────────────────────────────

export const getById = query({
	// A wrong-table but well-formed 32-char id passes the `v.id("messages")`
	// validator's format check yet fails table membership, and that rejection
	// happens BEFORE the handler, so a wrong-table ID is rejected with a message
	// Convex redacts in prod (`Server Error`, `error.data` undefined — measured).
	// Narrowing inside the handler via requireId() throws a ConvexError whose
	// payload survives redaction. Same contract as PR #1069 (markAsRead) and
	// #1072 (tasks:getById), on a read.
	args: {
		messageId: v.string(),
		// Transport-verified org of a service-account bearer (see listMessages).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	handler: async (ctx, args) => {
		// GATE — this read returned ANY message row to ANY caller by id, including
		// one with no credential. A non-master caller must be a resolved member of
		// an active org, belong to the org that SENT the row (`tenantId`), and be
		// on its channel (`isChannelOnScope`) — the exact rule
		// `listBroadcastStatus` applies. Master passes.
		// REFUSAL SHAPE — a RAISE. isolation-contract: no reactive subscriber.
		//   grep -rn "messages\.getById" app components hooks lib  (dashboard) -> 0
		// Its only consumer is the MCP `get_message` tool (one-shot
		// `convex.query`, tools.ts). See
		// .claude/rules/refusal-is-distinguishable-from-absence.md.
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		requireResolvedCaller(transportScope, "messages:getById", {
			alsoRefusePreOrg: true,
		});
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"messages:getById",
		);

		const messageId = requireId(
			ctx,
			"messages",
			args.messageId,
			"messageId",
			"Use the full 32-char messageId returned by list_messages or checkNewMessages.",
		);
		const row = await ctx.db.get(messageId);
		if (row === null || scope.isMaster) return row;

		// A-15: the sending org is the row's permanent ID, never its slug label.
		if (!rowInOrg(row, scope.orgClerkId)) {
			throw new ConvexError(
				`RBAC_DENIED: "messages:getById" refuses a caller outside the organisation that sent message ${messageId} — ${JSON.stringify(
					{
						registration: "messages:getById",
						orgSlug: scope.orgSlug,
						reason: "cross-tenant",
					},
				)}`,
			);
		}
		if (!isChannelOnScope(scope, row.channel)) {
			throw new ConvexError(
				`RBAC_DENIED: "messages:getById" refuses a caller who is not on channel "${row.channel}" of message ${messageId} — ${JSON.stringify(
					{
						registration: "messages:getById",
						orgSlug: scope.orgSlug,
						reason: "not-on-channel",
					},
				)}`,
			);
		}
		return row;
	},
});

// ─────────────────────────────────────────────────────────────────────────────
// Day 102 v2.11.0 — CRUD baseline PR-C-bis option B (mission k575kc1r).
// BM25 keyword search over message content via Convex native .searchIndex().
//
// Backed by the `search_content` searchIndex declared in schema.ts.
// Filter axes: from, channel, sessionDay, tenantId (matches messages.list()).
// ─────────────────────────────────────────────────────────────────────────────

export const searchMessagesByKeyword = query({
	args: {
		query: v.string(),
		from: v.optional(creatorValidator),
		channel: v.optional(v.string()),
		sessionDay: v.optional(v.number()),
		tenantId: v.optional(v.string()),
		limit: v.optional(v.number()),
		fields: v.optional(v.union(v.literal("lite"), v.literal("full"))),
		// Transport-verified org of a service-account bearer (see listMessages).
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	handler: async (ctx, args) => {
		// ── Identity-derived tenant scope ────────────────────────────────────────
		// m977mqck: no-identity callers (MCP server / CLI) → isMaster=true, all rows.
		// m9748paff: Clerk callers are fail-CLOSED — scoped to their own tenantId.
		// k179fk0c: same per-tool tenancy doctrine as tasks.searchTasksByKeyword.
		// isolation-contract: NO reactive subscriber. Re-decided (task
		// k1749w7ecx2yffr1hbhjpk8v858fbrf1), not inherited from R-50. Measured by
		// command: `grep -rn "searchMessagesByKeyword" --include=*.ts
		// --include=*.tsx` in vantage-peers-dashboard (origin/main) finds ZERO
		// call sites; the only consumer is mcp-server `search_messages_by_keyword`
		// (tools.ts, one-shot `convex.query`). No render exists for a throw to
		// crash, and a bare `[]` would say "no matches" to a caller that was
		// refused. So `alsoRefusePreOrg` raises `RBAC_DENIED` at the pre-org
		// caller; the helper runs before requireScope for the same reason as in
		// listMessages.
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		requireResolvedCaller(transportScope, "messages:searchMessagesByKeyword", {
			alsoRefusePreOrg: true,
		});
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"messages:searchMessagesByKeyword",
		);
		requireScope(scope, "view-own-tasks");

		const limit = Math.min(Math.max(args.limit ?? 20, 1), 200);
		const lite = args.fields === "lite";

		const results = await ctx.db
			.query("messages")
			.withSearchIndex("search_content", (q) => {
				let qb = q.search("content", args.query);
				if (args.from !== undefined) qb = qb.eq("from", args.from);
				if (args.channel !== undefined) qb = qb.eq("channel", args.channel);
				if (args.sessionDay !== undefined)
					qb = qb.eq("sessionDay", args.sessionDay);
				// For Clerk callers: push scope.orgSlug into the search index filter
				// (primary isolation). For master callers: use caller-supplied tenantId
				// if provided (backward-compatible narrow by tenant for admin queries).
				if (!scope.isMaster && scope.orgSlug !== null) {
					// A-16: the org's permanent ID, never its slug label. A caller whose
					// mapping carries no ID searches the sentinel "" and matches nothing.
					qb = qb.eq("tenantOrgId", scope.orgClerkId ?? "");
				} else if (args.tenantId !== undefined) {
					qb = qb.eq("tenantId", args.tenantId);
				}
				return qb;
			})
			.take(limit);

		if (!lite) return results;
		return results.map((m) => ({
			_id: m._id,
			from: m.from,
			channel: m.channel,
			content: m.content,
			sessionDay: m.sessionDay,
			createdAt: m.createdAt,
		}));
	},
});
