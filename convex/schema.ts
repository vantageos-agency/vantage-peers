import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
	debateRoomFields,
	debateSettingsValidator,
	debateTemplateFields,
	debateTurnFields,
} from "./lib/debateTemplate";
import { deliverableStateValidator, deliverableValidator } from "./lib/taskDeliverable";

// ─────────────────────────────────────────────────────────────────────────────
// Shared validators (reused across tables)
// ─────────────────────────────────────────────────────────────────────────────

export const memoryTypeValidator = v.union(
	v.literal("user"),
	v.literal("feedback"),
	v.literal("project"),
	v.literal("reference"),
	v.literal("episode"),
);

// Open validator — any orchestrator name is accepted.
// Known defaults: pi, tau, phi, sigma, omega, zeta, eta, kappa, alpha, lambda,
// proxima, theta, xi, epsilon, omicron, upsilon, system.
// New orchestrators can be added without schema changes (see issue #132).
export const creatorValidator = v.string();

// Day 130 follow-up #2 (Eta REVISE, PR #1089) — inforgeable automation
// signal. `createdBy` is a caller-supplied string on the PUBLIC
// `tasks.create` mutation, so it can be forged (e.g. `createdBy: "system"`)
// to escape the billing closure gate. `origin` is NOT accepted as an
// argument on any public mutation — only the internal webhook path
// (createOrUpdateReviewTask) writes it. The closure gate reads `origin`,
// never `createdBy`, to decide whether a task is automation-created.
// "automation": the PR-sync review tasks (createOrUpdateReviewTask).
// "automation-webhook": every other task the GitHub webhook mints through
// createForWebhook (incident chain T0..TN, Bridge, mention/assignment tasks).
// Kept a SEPARATE literal so the billing closure gate (which reads exactly
// "automation") is not widened to real chain work.
export const taskOriginValidator = v.union(
	v.literal("automation"),
	v.literal("automation-webhook"),
);

export const relationTypeValidator = v.union(
	v.literal("updates"),
	v.literal("extends"),
	v.literal("derives"),
);

export const severityValidator = v.union(
	v.literal("critical"),
	v.literal("major"),
	v.literal("minor"),
);

// ─────────────────────────────────────────────────────────────────────────────
// Schema
// ─────────────────────────────────────────────────────────────────────────────

export default defineSchema({
	// ── memories ────────────────────────────────────────────────────────────────
	// Core memory store. Each row is one typed memory entry.
	// Supermemory pattern: updates/extends/derives relations + isLatest flag.
	// Mem0 pattern: typed memory (user/feedback/project/reference/episode).
	// Episodic type includes structured episode metadata.
	//
	// Embedding + search is handled by @convex-dev/rag (component-owned schema).
	// RAG entry key = memoryId string. Filters: namespace, type, isLatest.
	memories: defineTable({
		// Namespace: "global" | "orchestrator/pi" | "project/vantage-starter"
		namespace: v.string(),

		// Memory classification — drives retrieval strategy
		type: memoryTypeValidator,

		// Human-readable content (what the memory says)
		content: v.string(),

		// Which orchestrator (or system) created this memory
		createdBy: creatorValidator,
		// The author BY ID (task k170t9bg650dyw6hxjj627p9fx8hhpeq): the agents-row `_id` of the
		// agent the transport verified, or the person principal "user:<verified subject>".
		// `createdBy` stays the display LABEL. Optional: a row written before this column, or by
		// a seat that presented no agent proof, has none and is erasable by an org admin only.
		createdById: v.optional(v.string()),
		instanceId: v.optional(v.string()), // which instance wrote this

		// Graph relations to other memories (Supermemory pattern)
		// "updates" supersedes target (sets target.isLatest = false)
		// "extends" adds detail to target (both remain latest)
		// "derives" is an inference drawn from target
		relations: v.array(
			v.object({
				targetId: v.id("memories"),
				type: relationTypeValidator,
			}),
		),

		// True = this is the current authoritative version.
		// False = superseded by a newer "updates" relation.
		// Search always filters isLatest=true by default.
		isLatest: v.boolean(),

		// Optional TTL hint (ISO string). Cron job handles actual expiry.
		// Example: "2026-06-01T00:00:00Z"
		ttl: v.optional(v.string()),

		// Episodic memory payload — only present when type="episode"
		episode: v.optional(
			v.object({
				context: v.string(), // Situation that triggered this episode
				goal: v.string(), // What was being attempted
				action: v.string(), // What was actually done
				outcome: v.string(), // What happened
				insight: v.string(), // The lesson extracted (procedural memory)
				severity: severityValidator,
			}),
		),

		// Timestamp (ms since epoch)
		createdAt: v.number(),
		updatedAt: v.number(),

		// R-18 idempotency key for retriable import inserts (OKF bundle import).
		// sha256(content) computed once by the importer (convex/okfBundleNode.ts);
		// the atomic findOrCreate in convex/okfBundle.ts `_insertImportedMemory`
		// reads it via `by_namespace_contentHash` before insert, so a replayed
		// delivery returns the existing row instead of writing a duplicate.
		// OPTIONAL because every non-import write path (memories.create, the
		// supermemory chain) predates it and never sets it — a required field
		// would fail schema validation on every existing row and every legacy
		// insert site. The dedup index below never matches an undefined value
		// against a real hash, so unset rows never collide.
		contentHash: v.optional(v.string()),

		// The permanent Clerk org ID of the organisation that owns this row (module
		// M10a). The namespace `team/<slug>` carries a renamable LABEL; a read or
		// write decides on this ID through @vantageos/cloud-identity `sameOrg`.
		// OPTIONAL: rows written before M10a (and fleet rows in non-team namespaces)
		// carry none; an unstamped row is served to no client org until
		// migrations/backfill_memories_org_clerk_id fills it. Never invented.
		clerkOrgId: v.optional(v.string()),
	})
		// Primary query patterns — all filtered to isLatest for active memory reads
		.index("by_namespace", ["namespace", "isLatest"])
		.index("by_type", ["type", "isLatest"])
		.index("by_creator", ["createdBy", "isLatest"])
		.index("by_namespace_type", ["namespace", "type", "isLatest"])
		// memories:listMemories for a member: the permanent org ID leads.
		.index("by_clerkOrgId_namespace", ["clerkOrgId", "namespace", "isLatest"])
		.index("by_clerkOrgId_namespace_type", [
			"clerkOrgId",
			"namespace",
			"type",
			"isLatest",
		])
		// R-18 import idempotency lookup — (namespace, isLatest, contentHash) findOrCreate,
		// scoped to the LIVE row so a re-import over a superseded memory inserts fresh (Eta #1253).
		.index("by_namespace_contentHash", [
			"namespace",
			"isLatest",
			"contentHash",
			"clerkOrgId",
		]),

	// ── profiles ────────────────────────────────────────────────────────────────
	// One row per INSTANCE. orchestratorId = role (pi/tau/phi).
	// instanceId = unique running copy (pi-chromebook, pi-vps, tau-client-acme).
	// Multiple instances can share the same role.
	// static  = stable identity facts (role, workspace, capabilities)
	// dynamic = mutable session state (current task, last seen, session count)
	profiles: defineTable({
		// Role: "pi" | "tau" | "phi"
		orchestratorId: v.string(),

		// Unique instance identifier: "pi-chromebook" | "pi-vps" | "tau-vps-1"
		instanceId: v.optional(v.string()),

		name: v.string(),

		// The AGENT this profile belongs to: an `agents` row `_id`. A profile is
		// owned, read and written by this ID, never by `orchestratorId` (a label that
		// two organisations may both carry). The profile's organisation is the
		// organisation of that agent row. Optional ONLY for the rollout: rows written
		// before it existed are filled by migrations/backfill_profile_agent_ids, and a
		// row without it is served to no member (an unstamped target belongs to nobody).
		agentId: v.optional(v.id("agents")),

		// Static profile — stable facts, infrequently updated
		static: v.object({
			role: v.string(),
			workspace: v.string(),
			capabilities: v.array(v.string()),
		}),

		// Dynamic profile — updated each session
		dynamic: v.object({
			currentTask: v.optional(v.string()),
			// Durable end-of-day index (close-day step 9) — distinct from
			// `currentTask` (live session summary) so a next-morning
			// daily-start write does not clobber it. mission k574p02m DEFECT 1.
			endOfDayIndex: v.optional(v.string()),
			lastSeen: v.number(), // ms since epoch
			sessionCount: v.number(),
		}),
	})
		.index("by_orchestrator", ["orchestratorId"])
		.index("by_instance", ["instanceId"])
		.index("by_agent", ["agentId"]),

	// ── messages ──────────────────────────────────────────────────────────────
	// Inter-orchestrator messaging. VantagePeers native (supersedes pre-VP legacy).
	// One message row per send. Recipients tracked via messageReceipts table.
	// channel: "broadcast" | "pi" | "tau" | "phi" | "pi,tau"
	messages: defineTable({
		from: creatorValidator,
		// R-53 identity-by-ID (Pi ruling (b)/(f), task k174d95s5qqy8t2r5rdrz3pr3d8fqv82):
		// the sender BY ID. For an agent the `agents` row `_id` (as a string), for a
		// person the stable principal "user:<subject>". `from` stays the display
		// LABEL. Optional: expand phase, rows written before it are filled by
		// migrations/backfill_actor_ids and undecidable ones stay unset.
		fromId: v.optional(v.string()),
		fromInstanceId: v.optional(v.string()), // "pi-chromebook", "tau-vps-1"
		tenantId: v.optional(v.string()),
		// Permanent Clerk org id (org_...) of the same organisation as `tenantId`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		tenantOrgId: v.optional(v.string()),
		channel: v.string(),
		content: v.string(),
		sessionDay: v.optional(v.number()),
		createdAt: v.number(),
	})
		.index("by_day", ["sessionDay"])
		.index("by_from", ["from", "createdAt"])
		.index("by_fromId", ["fromId", "createdAt"])
		.index("by_channel", ["channel", "createdAt"])
		.index("by_tenant_channel", ["tenantId", "channel", "createdAt"])
		.index("by_tenant_channel_clerk_id", [
			"tenantOrgId",
			"channel",
			"createdAt",
		])
		// Day 103 — tenant-scoped listing for Clerk callers (task k176wgsrhha0fr0dxxahctvhw588q5a1).
		// by_tenant_created lets listMessages push tenantId BEFORE .take(limit) for
		// non-master callers, preventing under-fill when fleet (null-tenant) traffic
		// dominates the recent window. by_tenant_channel cannot be reused here because
		// channel is a required equality field in that compound (can't skip to createdAt).
		.index("by_tenant_created", ["tenantId", "createdAt"])
		.index("by_tenant_created_clerk_id", ["tenantOrgId", "createdAt"])
		// messages.listByChannelPaginated (master, no channel / sender named):
		// the dashboard history table's `since`/`until` day window must live in the
		// index range, not in a post-fetch filter.
		.index("by_createdAt", ["createdAt"])
		// Day 102 v2.11.0 — CRUD baseline PR-C-bis option B (mission k575kc1r):
		// Convex native BM25 search on message body, with filterFields for the
		// common audit narrowing axes (from, channel, sessionDay).
		.searchIndex("search_content", {
			searchField: "content",
			// `tenantOrgId` is the org filter the non-master search reads (the
			// permanent ID); `tenantId` stays for the master's narrowing by label.
			filterFields: ["from", "channel", "sessionDay", "tenantId", "tenantOrgId"],
		}),

	// ── messageReceipts ──────────────────────────────────────────────────────
	// One row per recipient per message. Tracks read status.
	// check_new_messages = query receipts where recipient=X AND readAt=undefined
	messageReceipts: defineTable({
		messageId: v.id("messages"),
		recipient: creatorValidator, // role-level: "pi" | "tau" | "phi"
		// The recipient BY ID: the `agents` row `_id` for an agent, "user:<subject>"
		// for a person (R-53; see messages.fromId). `recipient` stays the label.
		recipientId: v.optional(v.string()),
		recipientInstanceId: v.optional(v.string()), // instance-level: "pi-vps"
		tenantId: v.optional(v.string()),
		// Permanent Clerk org id (org_...) of the same organisation as `tenantId`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		tenantOrgId: v.optional(v.string()),
		readAt: v.optional(v.number()), // undefined = unread, ms epoch = read
	})
		.index("by_recipient_unread", ["recipient", "readAt"])
		.index("by_recipientId_unread", ["recipientId", "readAt"])
		.index("by_instance_unread", ["recipientInstanceId", "readAt"])
		.index("by_message", ["messageId"])
		.index("by_tenant_recipient_unread", ["tenantId", "recipient", "readAt"])
		.index("by_tenant_recipient_unread_clerk_id", [
			"tenantOrgId",
			"recipient",
			"readAt",
		])
		// R-11 fix (task k171ev3awqn4n2r9hfhbv2n1jx8df4tt) — mirrors
		// by_tenant_recipient_unread's shape for the instance-targeted branch of
		// checkNewMessages/checkNewMessagesEnvelope, so tenantId can be pushed
		// INTO the query as an index predicate instead of a post-query-only filter.
		.index("by_tenant_instance_unread", [
			"tenantId",
			"recipientInstanceId",
			"readAt",
		])
		.index("by_tenant_instance_unread_clerk_id", [
			"tenantOrgId",
			"recipientInstanceId",
			"readAt",
		])
		// #1259 fix — a plain tenant-only index for reads that want EVERY
		// receipt in a tenant (read + unread alike), never just the unread
		// slice. Reusing by_tenant_recipient_unread and binding only
		// tenantId left recipient/readAt unbound in the index range (an
		// unbounded per-tenant scan flagged by the *_unread scan-bound
		// class check in checkNewMessagesEnvelope-scan-bound.test.ts,
		// which requires ALL fields of a "*_unread" index to be bound).
		// This index carries no readAt field, so it is outside that
		// check's tracked set by construction, not by evasion.
		.index("by_tenant", ["tenantId"])
		.index("by_tenant_clerk_id", ["tenantOrgId"]),

	// ── missions ──────────────────────────────────────────────────────────────
	missions: defineTable({
		name: v.string(),
		description: v.optional(v.string()),
		project: v.string(),
		status: v.union(
			v.literal("brainstorm"),
			v.literal("plan"),
			v.literal("execute"),
			v.literal("validate"),
			v.literal("complete"),
			v.literal("cancelled"),
		),
		priority: v.union(
			v.literal("urgent"),
			v.literal("high"),
			v.literal("medium"),
			v.literal("low"),
		),
		pilot: creatorValidator,
		agents: v.array(v.string()),
		brief: v.optional(v.string()),
		startDate: v.optional(v.number()),
		targetDate: v.optional(v.number()),
		progress: v.optional(v.number()),
		createdBy: creatorValidator,
		createdAt: v.number(),
		updatedAt: v.number(),
		// Beta multi-tenant scope. null/undefined = master (internal Alpha).
		// Set to Clerk org slug (e.g. "acme-hr") for client-scoped rows.
		orgId: v.optional(v.string()),
		// Permanent Clerk org id (org_...) of the same organisation as `orgId`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		clerkOrgId: v.optional(v.string()),
		// Terminal cancelled status (Day 157) — creator-only, mandatory reason.
		// Never counted as done/complete; excluded from open/active aliases.
		cancelledBy: v.optional(creatorValidator),
		cancelReason: v.optional(v.string()),
		// lastActedBy -- the HUMAN who last created / edited / cancelled this
		// mission through the member-acting path (Admin CRUD B2, task
		// k17d5k5bw741p3681bc0pq76ah8fk4sn). "user:<Clerk subject>" in a field of
		// its own so it is never mistaken for an orchestrator name (pilot /
		// createdBy / cancelledBy stay agent-only on the agent path). Written only
		// when no createdBy / callerOrchestrator was supplied; derived from the
		// verified identity (memberActorOf), never from an argument.
		lastActedBy: v.optional(v.string()),
		// ACTOR IDs (module M10e, expand phase). `pilot`, `agents`, `createdBy` and
		// `cancelledBy` stay the display LABELS; the doors decide on these ID columns,
		// each an `agents` row `_id` of the mission's own organisation (a person is
		// "user:<verified subject>", its own stable ID). Optional until
		// migrations/backfill_mission_actor_ids has filled the rows written before
		// them; a row without them names nobody.
		pilotId: v.optional(v.string()),
		agentIds: v.optional(v.array(v.string())),
		createdById: v.optional(v.string()),
		cancelledById: v.optional(v.string()),
	})
		.index("by_project", ["project", "status"])
		.index("by_pilot", ["pilot", "status"])
		// Reads by pilot ID (missions:list): master through the first, an org member
		// through the org-leading second so a page is the caller's own rows.
		.index("by_pilotId_status", ["pilotId", "status"])
		.index("by_orgId_pilotId_status", ["orgId", "pilotId", "status"])
		.index("by_status", ["status", "createdAt"])
		.index("by_priority", ["priority", "status"])
		.index("by_orgId", ["orgId"])
		.index("by_orgId_clerk_id", ["clerkOrgId"])
		// Org-keyed list reads (missions.list for non-master callers): the tenant
		// predicate lives INSIDE the index range so `take(limit)` pages the
		// caller's own rows, never the fleet's. `_creationTime` is the implicit
		// trailing field, so each index is newest-first under `.order("desc")`.
		.index("by_orgId_status", ["orgId", "status"])
		.index("by_orgId_status_clerk_id", ["clerkOrgId", "status"])
		.index("by_orgId_project_status", ["orgId", "project", "status"])
		.index("by_orgId_project_status_clerk_id", [
			"clerkOrgId",
			"project",
			"status",
		])
		.index("by_orgId_pilot_status", ["orgId", "pilot", "status"])
		.index("by_orgId_pilot_status_clerk_id", ["clerkOrgId", "pilot", "status"]),

	// ── task_dependency_edges ──────────────────────────────────────────────────
	// One row per (parent, child) pair of a task's `dependsOn` array: `childId` lists
	// `parentId` in its dependsOn. The dependents of a closing task are read here
	// (by_parent) instead of by scanning the organisation's live rows, so the cost is
	// the fan-out of ONE task, never the size of the organisation. It carries no tenant
	// stamp of its own: the tenant is read from the two task rows it joins. Kept equal
	// to dependsOn by every writer (lib/dependencyEdges.ts); a parent that was deleted
	// keeps its edges while a child still lists it, exactly as dependsOn does.
	// Built for rows that predate it by migrations/dependencyEdges.
	task_dependency_edges: defineTable({
		parentId: v.id("tasks"),
		childId: v.id("tasks"),
	})
		.index("by_parent", ["parentId", "childId"])
		.index("by_child", ["childId", "parentId"]),

	// ── task_dependency_edge_backfill ──────────────────────────────────────────
	// The marker that migrations/dependencyEdges:markComplete writes once every
	// existing dependsOn has its edges. While it is absent the dependents lookup falls
	// back to the organisation scan, so a dependent is never silently missed.
	task_dependency_edge_backfill: defineTable({
		completedAt: v.number(),
	}),

	// ── profile_id_normalisation_marker ────────────────────────────────────────
	// The marker that migrations/profileIdNormalisation:markComplete writes once no
	// profile holds an un-normalised orchestratorId / instanceId. While it is absent
	// the seat-sender check reads every profile and lookups also try the typed value.
	profile_id_normalisation_marker: defineTable({
		completedAt: v.number(),
	}),

	// ── profile_id_normalisation_originals ─────────────────────────────────────
	// One row per profile the backfill rewrote: the stored values before and after,
	// which migrations/profileIdNormalisation:revert restores from.
	profile_id_normalisation_originals: defineTable({
		profileId: v.id("profiles"),
		orchestratorIdBefore: v.optional(v.string()),
		orchestratorIdAfter: v.optional(v.string()),
		instanceIdBefore: v.optional(v.string()),
		instanceIdAfter: v.optional(v.string()),
	}).index("by_profile", ["profileId"]),

	// ── bulk_complete_runs ─────────────────────────────────────────────────────
	// One row per LIVE tasks:bulkComplete run, keyed by the bulkRunId the first
	// call returns. bulkComplete closes its first batch in the call and drains
	// the rest through a scheduled continuation; this row is where a client
	// reads how that went (running / complete / failed + the reason), because a
	// scheduled function has no caller to throw at. `orgId` is the caller's
	// verified org at the time of the run (absent for a fleet-master run);
	// tasks:getBulkCompleteRun serves the run's own org and the master only.
	bulk_complete_runs: defineTable({
		bulkRunId: v.string(),
		orgId: v.optional(v.string()),
		// Permanent Clerk org id (org_...) of the same organisation as `orgId`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		clerkOrgId: v.optional(v.string()),
		createdBy: v.string(), // the callerOrchestrator of the run
		status: v.union(
			v.literal("running"),
			v.literal("complete"),
			v.literal("failed"),
		),
		closed: v.number(), // tasks closed so far, across batches
		remaining: v.boolean(), // true while (or because) rows beyond the closed ones matched
		failureReason: v.optional(v.string()),
		startedAt: v.number(),
		updatedAt: v.number(),
	}).index("by_bulkRunId", ["bulkRunId"]),

	// ── migrationRuns ──────────────────────────────────────────────────────────
	// One row per tracked prod migration run (convex/lib/migrationRun.ts). The
	// counters and the cursor of a page are written in the SAME mutation as that
	// page's data writes, so this row can never run ahead of the data; a resume
	// starts every table from its stored cursor. FLEET-INTERNAL operator table:
	// internal functions only (migrations/migrationRuns:status, the per-migration
	// start/page/drive), no public door, no tenant column by design.
	migrationRuns: defineTable({
		runId: v.string(),
		migration: v.string(), // e.g. "backfill_org_stamp"
		dryRun: v.boolean(),
		status: v.union(
			v.literal("running"),
			v.literal("done"),
			v.literal("failed"),
		),
		// Bumped by every start/resume: a page or driver holding an older epoch is
		// superseded and does nothing, so two drivers never walk one run.
		epoch: v.number(),
		pageSize: v.optional(v.number()),
		tables: v.array(
			v.object({
				table: v.string(),
				examined: v.number(),
				toWrite: v.number(), // rows the migration decided to write
				written: v.number(), // rows actually written (0 in a dry run)
				alreadyDone: v.number(), // rows that already carried the value
				undecidable: v.number(), // rows left alone, reported
				skipped: v.number(), // other rows left alone (oversize, no slug)
				cursor: v.union(v.string(), v.null()),
				done: v.boolean(),
				total: v.optional(v.number()), // operator-supplied row count, if known
				activeMs: v.number(), // time spent paging, crash gaps excluded
			}),
		),
		startedAt: v.number(),
		updatedAt: v.number(),
		lastPageAt: v.number(), // baseline for the next page's activeMs
		error: v.optional(v.string()),
	})
		.index("by_runId", ["runId"])
		.index("by_migration_and_startedAt", ["migration", "startedAt"]),

	// ── tasks ──────────────────────────────────────────────────────────────────
	tasks: defineTable({
		title: v.string(),
		description: v.optional(v.string()),
		project: v.optional(v.string()), // "vantage-starter", "perfect-ai-agent", etc.
		tags: v.optional(v.array(v.string())),
		// Orchestrator or person assigned — open string (issue #132)
		assignedTo: v.string(),
		// R-53 identity-by-ID (Pi ruling (b)/(f)): the actors BY ID. The `agents` row
		// `_id` (string) for an agent, "user:<subject>" for a person. The name columns
		// (assignedTo / createdBy / lastAssignedTo) stay the display LABELS and the
		// authorisation compare until the door lanes move to the IDs. Optional:
		// expand phase; filled by migrations/backfill_actor_ids, undecidable stays unset.
		assignedToId: v.optional(v.string()),
		createdById: v.optional(v.string()),
		lastAssignedToId: v.optional(v.string()),
		cancelledById: v.optional(v.string()),
		reviewArtifactAttachedById: v.optional(v.string()),
		// Explicit position in the assignee's work queue (1 = next). Written only by
		// tasks:reorderQueue and cleared when the task leaves the queue (reassign,
		// complete, fail, cancel, delete, bulkComplete). Absent = unranked: such a
		// task keeps today's order (priority, then age). Additive: no row changes.
		queueRank: v.optional(v.number()),
		// Why a queue coordinator started this task out of its assignee's queue order
		// (tasks:start `outOfOrderReason`, 10+ chars). Absent for an in-order start.
		outOfOrderReason: v.optional(v.string()),
		// The repository ("owner/name") this task is about, stored at create (tasks:create).
		// Absent on a row from before it was stored. An adopted org's reassignment is
		// judged against this repo's route, read live (lib/taskRouting.ts).
		repo: v.optional(v.string()),
		// Why the task was assigned against the repo's route (10+ chars), when it was.
		routeOverrideReason: v.optional(v.string()),
		priority: v.union(
			v.literal("urgent"),
			v.literal("high"),
			v.literal("medium"),
			v.literal("low"),
		),
		status: v.union(
			v.literal("todo"),
			v.literal("in_progress"),
			v.literal("review"),
			v.literal("blocked"),
			v.literal("done"),
			v.literal("cancelled"),
			// T1 third state (PRD-evevantage-v1 §7.1) — a task whose work ended
			// in FAILURE, distinct from "done" (succeeded) and "cancelled"
			// (retired before/without attempting the work, by creator, assignee or a
			// listed task coordinator, mandatory cancelReason). See tasks.completionOutcome below and
			// deriveTerminalStatus (convex/tasks.ts) for the derivation.
			v.literal("failed"),
			// A task that must not be worked now (a backlog line, "do NOT execute
			// now"). Never handed out by next_task, never counted by the station
			// waker (it counts status "todo"), never touched by the unblock sweep.
			// Leaves ONLY through tasks:unpark, which records unparkedAt/unparkedBy.
			v.literal("parked"),
		),
		unparkedAt: v.optional(v.number()), // when the explicit unpark happened
		unparkedBy: v.optional(v.string()), // the verified actor label that unparked it
		unparkedById: v.optional(v.string()), // the same actor BY ID (agent id, or "user:<subject>")
		completionNote: v.optional(v.string()), // what was actually done — written on complete/review
		assignedToInstance: v.optional(v.string()), // instance-level assignment: "pi-vps", "tau-chromebook"
		claimedByInstance: v.optional(v.string()), // which instance is working on this
		dependsOn: v.optional(v.array(v.id("tasks"))), // tasks that must be done first
		missionId: v.optional(v.id("missions")),
		estimatedMinutes: v.optional(v.number()),
		actualMinutes: v.optional(v.number()),
		startedAt: v.optional(v.number()),
		completedAt: v.optional(v.number()),
		dueDate: v.optional(v.number()),
		createdBy: creatorValidator,
		createdAt: v.number(),
		updatedAt: v.number(),
		// Beta multi-tenant scope. null/undefined = master (internal Alpha).
		// Set to Clerk org slug (e.g. "acme-hr") for client-scoped rows.
		orgId: v.optional(v.string()),
		// Permanent Clerk org id (org_...) of the same organisation as `orgId`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		clerkOrgId: v.optional(v.string()),
		// Day 130 follow-up #2 — inforgeable automation signal. ONLY the
		// internal webhook mutation (createOrUpdateReviewTask) writes this;
		// the public `tasks.create` mutation does not accept it as an arg.
		// The billing closure gate reads this field, never `createdBy`
		// (which is a caller-supplied, forgeable string on a public mutation).
		origin: v.optional(taskOriginValidator),
		// Terminal cancelled status (Day 157) — creator, assignee or a listed task
		// coordinator (tasks:update), mandatory reason.
		// Never counted as done/complete; excluded from open/active aliases.
		cancelledBy: v.optional(creatorValidator),
		cancelReason: v.optional(v.string()),
		// Day 159 — a block that names a commitment, not just a journal entry.
		// blockedOnTaskId: the live task (assigned to someone else) this task
		// waits on. blockTask validates existence/openness/other-assignee at
		// call time; when the cited task reaches "done" every waiter here is
		// swept back to "todo" (convex/tasks.ts unblockWaitersOn). Mutually
		// exclusive with blockedOnNobodyReason in practice (blockTask sets
		// exactly one), both kept optional so pre-existing "blocked" rows with
		// neither field are valid (see migration list query
		// convex/tasks.ts:listUnlinkedBlocked).
		blockedOnTaskId: v.optional(v.id("tasks")),
		// Explicit "# blocked-on-nobody: <reason>" marker text — required to
		// block WITHOUT a blockedOnTaskId (nobody in the fleet owns the
		// obstacle: operator decision, third-party outage). Forbids ANONYMOUS
		// blocking without forbidding blocking itself.
		blockedOnNobodyReason: v.optional(v.string()),
		// T1 (PRD-evevantage-v1 §7.1, FR-10/FR-12) — a structured discriminator
		// of WHAT the block is waiting on. NOT a caller-written presentation
		// state ("awaiting_human" / "awaiting_authorisation") — that field was
		// rejected as the exact defect being removed (a status a caller types
		// beside a free-text reason). blockedCause is orthogonal input data:
		// blockedOnTaskId alone cannot tell a plain dependency ("peer_task")
		// from a review/merge gate ("authorisation"), and blockedOnNobodyReason
		// is free text no parser can safely classify as human vs authorisation
		// vs other. The exposed waiting-on label is DERIVED from this field by
		// deriveBlockedWaitingOn (convex/tasks.ts) — a pure function of
		// {status, blockedCause}, never written directly by a caller. Optional
		// and defaulted to "other" in blockTask when omitted, so existing MCP
		// callers (which redeploy independently of Convex — see
		// .claude/rules/railway-mcp-redeploy.md) do not break on this Convex
		// deploy; pre-existing "blocked" rows carry neither this nor the two
		// fields above (see convex/tasks.ts:listUnlinkedBlocked).
		blockedCause: v.optional(
			v.union(
				v.literal("peer_task"),
				v.literal("human"),
				v.literal("authorisation"),
				v.literal("other"),
			),
		),
		// T1 terminal-side mirror of blockedCause. Pure derivation from EXISTING
		// signals was tried and found impossible: `complete`'s only ending
		// signal is free-text `completionNote` (the terminal analogue of
		// `blockedOnNobodyReason`) — no parser can safely classify prose as
		// "the work succeeded" vs "the work failed". This structured field is
		// the sanctioned fallback, but — unlike blockedCause — it is NEVER a
		// raw arg a caller can set on a public mutation: `complete` hardcodes
		// "succeeded", the new `failTask` mutation hardcodes "failed". There
		// is no field for a closer to pick between two plausible values
		// beside a free-text note (Pi's exact warning) — the choice is which
		// NAMED VERB to call, same discipline as blockTask vs update's
		// BLOCK_VIA_UPDATE_REFUSED gate. `status` is DERIVED from this field
		// via deriveTerminalStatus (convex/tasks.ts), never written directly
		// by a caller-supplied status string for either terminal value —
		// `update` refuses status="failed" (FAILED_VIA_UPDATE_REFUSED) the
		// same way it refuses status="blocked".
		completionOutcome: v.optional(
			v.union(v.literal("succeeded"), v.literal("failed")),
		),
		// Task k1798y530ytkgsd7259nj2heb58cszv4 — a narrow, non-owner write:
		// the AUTHOR of an artifact (e.g. a PR) attaches that artifact's
		// reference to a review task it neither created nor owns, without
		// gaining any other write on the task. Both fields are written ONLY
		// by attachReviewArtifact (convex/tasks.ts), never by `update` (which
		// still routes every other field through assertTaskCallerAuthorized
		// unchanged). reviewArtifactAttachedBy is the first-writer identity —
		// attachReviewArtifact refuses a different orchestrator overwriting
		// an already-attached ref (REVIEW_ARTIFACT_ALREADY_ATTACHED).
		reviewArtifactRef: v.optional(v.string()),
		reviewArtifactAttachedBy: v.optional(creatorValidator),
		// lastAssignedTo -- reviewer-reclaim doctrine (task
		// k17e1ar4s7pspb0rs74ms25hmd8dhv01). The no-blocked-limbo doctrine
		// hands a REVIEW task back to the AUTHOR (assignedTo change) and
		// expects the REVIEWER to reclaim it once the fix lands, but
		// assertTaskCallerAuthorized only permits the CREATOR or CURRENT
		// assignee -- the reviewer who just handed the task away is neither
		// and was refused RBAC_DENIED. This field captures the immediately
		// PRIOR assignedTo value (written by `update` whenever assignedTo
		// changes) so a narrow, review-tasks-only reclaim branch can be
		// decided from a FIELD, never from history. Optional so existing
		// rows validate; undefined until the first reassignment.
		lastAssignedTo: v.optional(v.string()),
		// lastActedBy -- the HUMAN who last started / completed / blocked this task
		// through the member-acting path (Pi ruling (B), task
		// k170mdh8em4vdt2fztcejhz2618fkpm0). Stored as "user:<Clerk subject>" in a
		// field of its own so it can never be mistaken for an orchestrator name
		// (assignedTo / createdBy / lastAssignedTo stay agent-only). Written only
		// by tasks.start / complete / blockTask when no callerOrchestrator was
		// supplied; never on the agent path. Derived from the verified identity.
		lastActedBy: v.optional(v.string()),
		isReviewTask: v.optional(v.boolean()), // create-time review-ness, immutable (Eta REVISE #1254)
		// Worked-time segments. When present, billable duration is their sum,
		// not completedAt - startedAt. startedAt stays the first start.
		workSegments: v.optional(
			v.array(
				v.object({
					start: v.number(),
					end: v.optional(v.number()), // undefined = the open segment
					// Segment-correction route -- the original machine-recorded span
					// is NEVER overwritten in place; this carries the pre-correction
					// boundaries plus who/why/when. Present only on a segment that
					// has been corrected via tasks.correctSegment.
					correction: v.optional(
						v.object({
							originalStart: v.number(),
							// undefined = the original segment was still open when corrected.
							originalEnd: v.optional(v.number()),
							reason: v.string(),
							by: v.string(),
							at: v.number(),
						}),
					),
				}),
			),
		),
		// Set by pause, cleared by resume. Paused is not blocked: blocked waits
		// on someone, paused means nobody is working on it.
		pausedAt: v.optional(v.number()),
		// How actualMinutes was obtained: summed from segments, or inferred from
		// the old two-date difference. An invoice needs to tell them apart.
		durationSource: v.optional(
			v.union(v.literal("segments"), v.literal("legacy")),
		),
		// R-18 idempotency key for retriable OKF bundle import inserts.
		// sha256(title + "\n" + (description ?? "")) computed once by the
		// importer (convex/okfBundleNode.ts); the atomic findOrCreate in
		// convex/okfBundle.ts `_insertImportedTask` reads it via
		// `by_orgId_contentHash` before insert so a replay returns the existing
		// row. OPTIONAL: `tasks.create` and every webhook/derivation insert
		// predate it and never set it (a required field would fail validation
		// on every existing row). The dedup index below never matches an
		// undefined value against a real hash.
		contentHash: v.optional(v.string()),
		// Bound key for the (repoFullName, prNumber) review-task dedup lookup
		// (issue #1293). Stamped ONLY by createOrUpdateReviewTask, directly from
		// its own args -- the same values already embedded in the "[Review]
		// <repoFullName> PR #<prNumber>: ..." title, kept here as real columns so
		// findOpenReviewTasks/closeReviewTasksForPr can look them up through
		// `by_review_pr` instead of scanning every open-status row and parsing
		// the title of each one. Optional: rows inserted before this field
		// existed have neither value set; see migrations.ts
		// backfillReviewPrLinkFields for the one-time backfill of those rows.
		reviewPrRepoFullName: v.optional(v.string()),
		reviewPrNumber: v.optional(v.number()),
		// The artifact this task claims to deliver (an npm export today; extensible
		// to { repo, pr }). Optional and additive. Set through create/update, which
		// also schedule its resolution (convex/taskDeliverable.ts).
		deliverable: v.optional(deliverableValidator),
		// The last machine reading of `deliverable`. Written ONLY by the internal
		// resolver mutation, never by a public argument, and never read as status:
		// readers derive `deliverableDivergence` from it beside the typed status.
		deliverableState: v.optional(deliverableStateValidator),
	})
		.index("by_assignee", ["assignedTo", "status"])
		// Assignee BY ID (M7). An agents-row ID belongs to exactly one org, so the ID
		// itself narrows the read to one tenant inside the query: no org-prefixed twin
		// is needed, and none is added (tasks is limited to 32 indexes, pinned by
		// convex/__tests__/schemaIndexBudget.test.ts). by_assigneeId_status is
		// creation-ordered (the cursor is in its range); by_assigneeId_status_updatedAt
		// is updatedAt-ordered (the updatedSince window), so the two are not
		// interchangeable.
		.index("by_assigneeId_status", ["assignedToId", "status"])
		.index("by_assigneeId_project_status", [
			"assignedToId",
			"project",
			"status",
		])
		.index("by_assigneeId_status_updatedAt", [
			"assignedToId",
			"status",
			"updatedAt",
		])
		.index("by_project", ["project", "status"])
		.index("by_status", ["status", "createdAt"])
		.index("by_mission", ["missionId", "status"])
		.index("by_instance", ["assignedToInstance", "status"])
		.index("by_orgId", ["orgId"])
		// One organisation's rows by permanent ID, newest-created first (the
		// unfiltered and paginated member reads, stats, bundles).
		.index("by_orgId_clerk_id", ["clerkOrgId"])
		// Org-keyed list reads (tasks.list for non-master callers): the tenant
		// predicate is the LEADING equality of every index, so a member's
		// `take(limit)` pages its OWN org's rows and the scan cap bounds the
		// org, never the fleet. Every index ends in `status` then the implicit
		// `_creationTime`, so a pinned status allows `.lt("_creationTime", …)`
		// and each status bucket is newest-first. Additive: no existing index
		// or field changes.
		.index("by_orgId_status", ["orgId", "status"])
		.index("by_orgId_status_clerk_id", ["clerkOrgId", "status"])
		.index("by_orgId_project_status", ["orgId", "project", "status"])
		.index("by_orgId_project_status_clerk_id", [
			"clerkOrgId",
			"project",
			"status",
		])
		.index("by_orgId_instance_status", [
			"orgId",
			"assignedToInstance",
			"status",
		])
		.index("by_orgId_instance_status_clerk_id", [
			"clerkOrgId",
			"assignedToInstance",
			"status",
		])
		.index("by_orgId_instance_project_status", [
			"orgId",
			"assignedToInstance",
			"project",
			"status",
		])
		.index("by_orgId_instance_project_status_clerk_id", [
			"clerkOrgId",
			"assignedToInstance",
			"project",
			"status",
		])
		// tasks.listByMission for non-master callers: the tenant is the leading
		// equality, so a member's mission read never touches another org's rows
		// and the scan cap bounds the member's own mission. Additive.
		.index("by_orgId_mission_status_clerk_id", [
			"clerkOrgId",
			"missionId",
			"status",
		])
		// A caller giving assignedTo TOGETHER with project is served by
		// by_assigneeId_project_status (above), never one filter with the other dropped.
		.index("by_instance_project", ["assignedToInstance", "project", "status"])
		// billingSummaryByProject (convex/tasks.ts) — the period MUST bound the
		// query itself, not a post-hoc in-memory filter over a fixed-size scan
		// (Day-131 live-defect fix: recent, billable work was silently invisible
		// because the old handler capped the by_status(status, createdAt) scan
		// BEFORE ever comparing completedAt against the requested window).
		.index("by_status_completedAt", ["status", "completedAt"])
		// Same fix, pushed one level further: when the caller also supplies a
		// project filter, apply BOTH status+project+completedAt at the index
		// level so a single-project billing query is never a post-hoc filter
		// over a truncated cross-project scan (same disease, same fix).
		.index("by_status_project_completedAt", [
			"status",
			"project",
			"completedAt",
		])
		// Date bounds served by an index RANGE (task k171t66wdznjztdpb8dby6f86h8hsx61):
		// `updatedSince` on tasks.list is `.gte("updatedAt", since)` after the tenant
		// (or status) equality, and a creator's rows are read through an index that
		// ends in `_creationTime` so the createdBefore cursor stays in the range.
		// Prod measured 2026-11-07: a bucket above the 2000-row scan cap made
		// list_tasks {status:[done], updatedSince} unanswerable. The superseded
		// label-keyed indexes (by_assignee_updatedAt, by_assignee_status_updatedAt,
		// by_assignee_project, by_orgId_assignee_status[_clerk_id],
		// by_orgId_assignee_project_status[_clerk_id]) had no reader since the
		// assignee moved to its agents-row ID (M7) and were dropped to make room.
		.index("by_orgId_status_updatedAt_clerk_id", [
			"clerkOrgId",
			"status",
			"updatedAt",
		])
		.index("by_orgId_createdBy_status_clerk_id", [
			"clerkOrgId",
			"createdBy",
			"status",
		])
		.index("by_status_updatedAt", ["status", "updatedAt"])
		.index("by_createdBy_status", ["createdBy", "status"])
		// by_status ends in createdAt, not the implicit _creationTime the list cursor
		// pages on; this one is pinned by status alone so `.lt("_creationTime", …)` is
		// a valid range clause.
		.index("by_status_creation", ["status"])
		// Day 159 — reciprocal unblock: find every task waiting on a given
		// task so it can be swept back to "todo" the moment that task closes.
		.index("by_blockedOnTaskId", ["blockedOnTaskId"])
		// R-18 import idempotency lookup — (orgId, contentHash) findOrCreate for
		// OKF bundle task imports. Tasks scope by orgId (no namespace field),
		// mirroring the by_orgId dedup key in _findTaskByTitleAndDescription.
		.index("by_orgId_contentHash", ["orgId", "contentHash"])
		.index("by_orgId_contentHash_clerk_id", ["clerkOrgId", "contentHash"])
		// Issue #1293 — the (repoFullName, prNumber, status) lookup key for
		// findOpenReviewTasks/closeReviewTasksForPr, replacing the by_status
		// scan-then-parse-the-title pattern that timed out in production once
		// reviewBacklogSweep started calling closeReviewTasksForPr once per
		// backlog row (multiplying the unbounded scan N times per sweep run).
		.index("by_review_pr", ["reviewPrRepoFullName", "reviewPrNumber", "status"])
		// Tenant-first twin of by_review_pr for the tasks:create duplicate check (R-11:
		// tenant isolation is an index-range predicate, not a post-query filter).
		.index("by_org_review_pr_clerk_id", [
			"clerkOrgId",
			"reviewPrRepoFullName",
			"reviewPrNumber",
			"status",
		])
		// Day 102 v2.11.0 — CRUD baseline PR-C-bis option B (mission k575kc1r):
		// Convex native BM25 search on task title, with filterFields for the
		// common targeting axes (assignedTo, status, project, missionId).
		.searchIndex("search_title", {
			searchField: "title",
			filterFields: ["assignedTo", "status", "project", "missionId", "clerkOrgId"],
		}),

	// ── diary ──────────────────────────────────────────────────────────────────
	diary: defineTable({
		date: v.string(), // "2026-03-25" ISO date
		orchestrator: creatorValidator,
		instanceId: v.optional(v.string()), // which instance wrote this
		content: v.string(), // Full diary entry
		highlights: v.optional(v.array(v.string())),
		blockers: v.optional(v.array(v.string())),
		// v2.4.8: auth-derived author captured at write time from oauthCtx.userId.
		// Distinct from `orchestrator` (writer-intent label, client-supplied).
		// Pre-v2.4.8 entries are backfilled with orchestrator as best-guess via
		// migrations/diary_backfill_createdBy — NOT auth-verified.
		createdBy: v.optional(creatorValidator),
		// The author BY ID (task k170t9bg650dyw6hxjj627p9fx8hhpeq): the verified agent's agents-row
		// `_id`, or "user:<verified subject>". Absent on a legacy row or an unproven seat's write.
		createdById: v.optional(v.string()),
		createdAt: v.number(),
		// R-52 tenant stamp: the org slug of the org-scoped caller that created the
		// row (server-derived from withOrgScope, never an argument). Absent =
		// fleet-owned (master-written) or not yet backfilled; an org caller is
		// refused an unstamped row.
		orgId: v.optional(v.string()),
		// Permanent Clerk org id (org_...) of the same organisation as `orgId`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		clerkOrgId: v.optional(v.string()),
	})
		.index("by_orchestrator_date", ["orchestrator", "date"])
		// R-11/R-52: the tenant is an index predicate. An undefined orgId (fleet) is
		// matched by `.eq("orgId", undefined)`.
		.index("by_org_orchestrator_date", ["orgId", "orchestrator", "date"])
		.index("by_org_orchestrator_date_clerk_id", [
			"clerkOrgId",
			"orchestrator",
			"date",
		])
		.index("by_date", ["date"]),
	// by_createdBy_date intentionally omitted: createdBy filtering is handled
	// as a universal post-take in-memory filter (mirrors tasks.ts:371-373 pattern).
	// Adding an index pushdown optimization is deferred to a separate PR.

	// ── briefingNotes ──────────────────────────────────────────────────────────
	briefingNotes: defineTable({
		title: v.string(),
		topic: v.string(),
		participants: v.array(v.string()), // ["pi", "laurent", "tau"]
		content: v.string(), // Full briefing content
		decisions: v.optional(v.array(v.string())),
		linkedMemoryIds: v.optional(v.array(v.id("memories"))),
		createdBy: creatorValidator,
		createdAt: v.number(),
		updatedAt: v.optional(v.number()), // set on first update
		updatedBy: v.optional(creatorValidator), // orchestrator that last updated
		// Beta multi-tenant scope. null/undefined = master (internal Alpha).
		// Set to Clerk org slug (e.g. "acme-hr") for client-scoped rows.
		orgId: v.optional(v.string()),
		// Permanent Clerk org id (org_...) of the same organisation as `orgId`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		clerkOrgId: v.optional(v.string()),
		// M10c: the ID of the note's author, beside the `createdBy` display label.
		// An agents-row `_id` (resolved in the note's own org) or the person actor
		// "user:<verified subject>". Filled on every write; a row written before
		// M10c has none and its creator is resolved from the label in the row's
		// OWN org on read (convex/briefingNotes.ts). Authority compares this, never
		// the label.
		createdById: v.optional(v.string()),
		// M10c: the participants that name an agent (or a person) of the note's org,
		// as IDs, beside the `participants` display labels. A label that names no
		// agent (e.g. a human first name) has no entry.
		participantIds: v.optional(v.array(v.string())),
		// R-18 idempotency key for retriable OKF bundle import inserts.
		// sha256(title + "\n" + content) computed once by the importer
		// (convex/okfBundleNode.ts); the atomic findOrCreate in
		// convex/okfBundle.ts `_insertImportedBriefing` reads it via
		// `by_orgId_contentHash` before insert so a replay returns the existing
		// row. OPTIONAL: every non-import briefing insert predates it (a
		// required field would fail validation on existing rows). The dedup
		// index below never matches an undefined value against a real hash.
		contentHash: v.optional(v.string()),
		// OFFLOADED BODY (tasks k17d10f1j2k2crgx9cw9bvw1vs8h7fda / k173kn4xsqmw3s5zx6522weqk18fttvs).
		// A note whose body sits at Convex's 1 MiB document limit cannot take the org stamp.
		// Its body lives in `briefingNoteBodyChunks` rows (a query can read rows; it cannot
		// read a file-storage blob), `content` keeps only a PREVIEW (the first characters,
		// which the `search_content` index still covers), and this field names the stored
		// body: how many chunks, its UTF-8 byte length and the sha256 of the whole body.
		// Present = `content` is a preview, never the body. Every read door hydrates it
		// (convex/briefingNoteBodies.ts); a read that cannot says so (`contentTruncated`).
		// Optional: only an offloaded note carries it (migrations/offloadNoteBody:offloadOne).
		bodyRef: v.optional(
			v.object({
				chunks: v.number(),
				bytes: v.number(),
				sha256: v.string(),
			}),
		),
	})
		.index("by_topic", ["topic"])
		.index("by_creator", ["createdBy", "createdAt"])
		.index("by_orgId", ["orgId"])
		.index("by_orgId_clerk_id", ["clerkOrgId"])
		// R-18 import idempotency lookup — (orgId, contentHash) findOrCreate for
		// OKF bundle briefing imports (briefingNotes scope by orgId, mirroring
		// the by_orgId dedup key in _findBriefingByTitleAndContent).
		.index("by_orgId_contentHash", ["orgId", "contentHash"])
		.index("by_orgId_contentHash_clerk_id", ["clerkOrgId", "contentHash"])
		// Issue #1260 live-defect fix: `briefingNotes.list`'s `updatedSince`
		// branch widened to a fixed-size `.take(BRIEFING_NOTES_LIST_SCAN_CAP + 1)`
		// scan and filtered `updatedAt` IN-MEMORY afterward. The row-count guard
		// (BRIEFING_NOTES_LIST_SCAN_CAP) is blind to the quantity that actually
		// breaks in production: `content` holds full briefing bodies, so the
		// platform's 16MB-per-execution byte ceiling was hit reading the widened
		// page, before the row guard could ever run. These two indexes end in
		// `updatedAt` so the bound lives in the query itself (mirrors
		// `tasks.by_assignee_updatedAt` / `by_assignee_status_updatedAt`, Day-132):
		// narrowing the window now genuinely reduces the bytes read, not just the
		// rows counted.
		.index("by_updatedAt", ["updatedAt"])
		.index("by_topic_updatedAt", ["topic", "updatedAt"])
		// PR #1261 REVISE fix — `updatedAt` is OPTIONAL ("set on first update",
		// see the field comment above); a row that was created and never
		// edited has `updatedAt === undefined` and can NEVER satisfy
		// `.gte("updatedAt", since)` on the two indexes above, no matter how
		// early it was created. That's not an edge case, it's this table's
		// DEFAULT state — `create` (this file) and `_insertImportedBriefing`
		// (convex/okfBundle.ts) never set `updatedAt`. The `list` handler
		// below closes the gap as the UNION of two independently indexed,
		// independently byte-bounded scans: the edited population (by_updatedAt
		// / by_topic_updatedAt, above) and the never-edited population (these
		// two indexes), which range on `createdAt` (a real, always-present
		// column — never `_creationTime`) but ONLY within the equality
		// prefix `updatedAt === undefined`. That equality prefix is load-
		// bearing for the byte ceiling, not just correctness: Convex treats
		// `q.eq("updatedAt", undefined)` as "field is absent" (same pattern
		// already relied on for `by_orgId` in convex/okfBundle.ts), so the
		// index narrows to ONLY never-edited rows before the `createdAt`
		// range ever applies — a bare `by_createdAt` index without this
		// prefix would let a large-content, updatedAt-set, stale row's
		// `createdAt` alone pull it into the scan and re-open the exact
		// 16MB-per-execution defect issue #1260 fixed (see
		// convex/__tests__/briefing-notes-updatedsince-bytes.test.ts, whose
		// stale fixture rows all have `updatedAt` SET — they must read zero
		// bytes through this branch).
		.index("by_updatedAt_createdAt", ["updatedAt", "createdAt"])
		.index("by_topic_updatedAt_createdAt", ["topic", "updatedAt", "createdAt"])
		// Issue #1294 fix — `list`'s topic-filtered branch used `by_topic`
		// alone for EVERY caller, including a non-master (org-scoped) one.
		// `by_topic` has no orgId prefix, so a topic shared across tenants let
		// the widened `.take(BRIEFING_NOTES_LIST_SCAN_CAP + 1)` read every
		// OTHER org's full-content rows before the orgId filter (in the
		// `list` handler, after the fetch) ever ran — growth tracked the
		// GLOBAL cross-tenant corpus, not the caller's own org, and could trip
		// the platform's 16MB read ceiling on data the caller could never see
		// anyway. This index puts orgId as the leading equality prefix so a
		// non-master caller's topic-filtered scan is bounded by ITS OWN org's
		// row count from the index itself, never the platform-wide corpus.
		.index("by_orgId_topic", ["orgId", "topic"])
		.index("by_orgId_topic_clerk_id", ["clerkOrgId", "topic"])
		// Day 102 v2.11.0 — CRUD baseline PR-C-bis option B (mission k575kc1r):
		// Convex native BM25 search on briefing body, with filterFields for the
		// common narrowing axes (topic, createdBy).
		.searchIndex("search_content", {
			searchField: "content",
			// clerkOrgId (M10c): the tenant filter of a member's search is the org's
			// permanent ID, never the renamable slug in `orgId`.
			filterFields: ["topic", "createdBy", "orgId", "clerkOrgId"],
		}),

	// ── briefingNoteBodyChunks ─────────────────────────────────────────────────
	// The body of an offloaded briefing note (see `briefingNotes.bodyRef`), in order.
	// Concatenating the `text` of idx 0..chunks-1 yields the original string
	// byte-for-byte. Internal storage: no public function reads or writes this table;
	// the only readers are the briefingNotes read doors, AFTER they have decided the
	// caller may see the note (convex/briefingNoteBodies.ts), so the table carries no
	// tenant column of its own: its tenant is the note it belongs to.
	// JUSTIFIED: the backend-doctor loader skips every __tests__ directory, so R-45
	// cannot see the bracketing test. It is convex/__tests__/judgement.twoPoles.test.ts
	// ("chunks"): a briefingNotes row built by direct ctx.db.insert has no chunk
	// rows, migrations/offloadNoteBody:offloadOne writes them, and a second run
	// rewrites nothing.
	briefingNoteBodyChunks: defineTable({
		noteId: v.id("briefingNotes"),
		idx: v.number(),
		text: v.string(),
	}).index("by_note_idx", ["noteId", "idx"]),

	// ── briefingNoteParticipants ──────────────────────────────────────────────
	// Day 165 fix (task k175ga65p654z200ydj7s8qv5s8cnxfc): junction table so
	// "is `identity` a participant on `noteId`" is an INDEX-RANGE predicate
	// inside the get/list/search queries, never a post-query handler filter
	// (R-11) and never an in-memory scan of `briefingNotes.participants`
	// (Convex indexes can't range-query inside an array field's elements).
	// One row per (noteId, participant) pair; kept in sync by create/update.
	// JUSTIFIED: the backend-doctor loader skips every __tests__ directory, so R-45
	// cannot see the bracketing test. It is convex/__tests__/judgement.twoPoles.test.ts
	// ("participants"): a briefingNotes row built by direct ctx.db.insert has no
	// junction rows, migrations:backfillBriefingNoteParticipants writes them, and a
	// second run leaves the same rows.
	briefingNoteParticipants: defineTable({
		noteId: v.id("briefingNotes"),
		participant: v.string(),
		// M10c: the ID the label names in the note's own org (agents-row `_id` or
		// "user:<subject>"); absent when the label names no agent there.
		participantId: v.optional(v.string()),
	})
		.index("by_participant_note", ["participant", "noteId"])
		.index("by_participantId_note", ["participantId", "noteId"])
		.index("by_note", ["noteId"]),

	// ── mandates ──────────────────────────────────────────────────────────────
	// Cross-orchestrator service requests. One orchestrator requests a service from another.
	// Budget (token allocation) is agreed upfront; cost is recorded on settle.
	mandates: defineTable({
		requestedBy: creatorValidator, // who needs the service
		fulfilledBy: creatorValidator, // who will provide the service
		// The two parties as agents-row IDs of the operator org (M11). The labels above
		// are display text; the doors compare the acting agent's verified ID with
		// these. Optional: a row written before M11 carries labels only and its party
		// is resolved once in the operator org (lib/fleetActors.ts fleetPartyId).
		requestedById: v.optional(v.string()),
		fulfilledById: v.optional(v.string()),
		service: v.string(), // description of what is needed
		budget: v.number(), // token budget allocated
		status: v.union(
			v.literal("requested"),
			v.literal("accepted"),
			v.literal("in_progress"),
			v.literal("delivered"),
			v.literal("settled"),
		),
		linkedTaskIds: v.optional(v.array(v.id("tasks"))), // tasks created to fulfill this mandate
		tokensCost: v.optional(v.number()), // actual tokens consumed
		createdAt: v.number(),
		updatedAt: v.number(),
		completedAt: v.optional(v.number()),
		// AP2 authorization fields
		spendingLimits: v.optional(
			v.object({
				maxPerTransaction: v.number(),
				maxPerPeriod: v.number(),
				periodDays: v.optional(v.number()), // default 30
			}),
		),
		approvedCategories: v.optional(v.array(v.string())), // e.g. ["seo", "content", "development"]
		mandateDocument: v.optional(v.string()), // signed authorization text or reference
	})
		.index("by_requestedBy", ["requestedBy", "status"])
		.index("by_fulfilledBy", ["fulfilledBy", "status"])
		.index("by_status", ["status", "createdAt"]),

	// ── nameOnlyCalls ─────────────────────────────────────────────────────────
	// Identity-zero slice 2b: a read-only MEASUREMENT of calls that name an agent by
	// NAME where an agent ID is now accepted. It decides slice 2c (refuse names) and
	// gates nothing. One row per (door, UTC day, shard); a call increments one
	// randomly chosen shard so concurrent sends do not contend on a single row.
	// Stores no secret, no message body, no agent name and no organisation: the
	// door's identifier, the day, the shard and the count.
	nameOnlyCalls: defineTable({
		door: v.string(), // "<module>:<function>:<argument>", see convex/lib/nameOnlyCalls.ts
		day: v.string(), // UTC day, "YYYY-MM-DD"
		shard: v.number(),
		count: v.number(),
	})
		.index("by_door_day_shard", ["door", "day", "shard"])
		.index("by_day", ["day"]),

	// ── tool_usage ────────────────────────────────────────────────────────────
	// Which MCP tools a caller has called, per organisation (task
	// k17cbr6y6da096t5e1k869kgb18hd0ht). One row per (organisation, caller, tool),
	// patched on every call: contention is only between two simultaneous calls of
	// the SAME caller to the SAME tool, which Convex retries. Stores no argument,
	// no content and no secret: the tool name, a caller key ("user:<Clerk subject>"
	// or "agent:<agents row id>", derived from the verified identity), the first and
	// last call time and the count. `clerkOrgId` is the organisation's permanent ID.
	tool_usage: defineTable({
		orgSlug: v.string(), // the organisation's label at write time (tenant stamp, display only)
		clerkOrgId: v.string(),
		callerKey: v.string(),
		tool: v.string(),
		firstAt: v.number(),
		lastAt: v.number(),
		count: v.number(),
	})
		.index("by_org_caller_tool", ["clerkOrgId", "callerKey", "tool"])
		.index("by_org_caller", ["clerkOrgId", "callerKey"]),

	// ── issues ────────────────────────────────────────────────────────────────
	// GitHub issues tracked in VantagePeers. Synced via webhook.
	issues: defineTable({
		repo: v.string(), // "myreeldream-ai/MyShortReel-beta"
		issueNumber: v.number(),
		title: v.string(),
		body: v.string(), // truncated to 2000 chars
		htmlUrl: v.string(),
		labels: v.array(v.string()),
		status: v.union(
			v.literal("open"),
			v.literal("in_progress"),
			v.literal("fixed"),
			v.literal("verified"),
			v.literal("closed"),
		),
		priority: v.union(
			v.literal("urgent"),
			v.literal("high"),
			v.literal("medium"),
			v.literal("low"),
		),
		assignedOrchestrator: v.string(),
		project: v.string(),
		fixCommits: v.optional(v.array(v.string())),
		fixedBy: v.optional(v.string()),
		fixedAt: v.optional(v.number()),
		verifiedBy: v.optional(v.string()),
		verifiedAt: v.optional(v.number()),
		linkedTaskIds: v.optional(v.array(v.string())),
		githubCreatedAt: v.number(),
		githubUpdatedAt: v.number(),
		// External repo tracking (for Zeta contributions to third-party repos)
		externalRepo: v.optional(v.string()), // "get-convex/better-auth"
		externalIssueNumber: v.optional(v.number()),
		externalIssueUrl: v.optional(v.string()),
		prUrl: v.optional(v.string()),
		prStatus: v.optional(
			v.union(
				v.literal("draft"),
				v.literal("open"),
				v.literal("merged"),
				v.literal("closed"),
			),
		),
		forkRepo: v.optional(v.string()), // "elpiarthera/better-auth"
		// TENANT, copied by the server from the repo's githubRepoMapping row when
		// the webhook upserts the issue. Absent = fleet issue.
		orgId: v.optional(v.string()),
		// The owning org's permanent Clerk org id, copied with `orgId`. Tenant
		// equality is decided by this id; `orgId` (a renamable slug) is compared
		// only while either side has no id (until backfill_org_clerk_id reports 0).
		clerkOrgId: v.optional(v.string()),
	})
		.index("by_repo_number", ["repo", "issueNumber"])
		.index("by_status", ["status"])
		.index("by_project", ["project"])
		// listByProject with a status: both equalities in the range, so the status
		// is applied by the read rather than after the take.
		.index("by_project_status", ["project", "status"])
		.index("by_assigned", ["assignedOrchestrator", "status"])
		.index("by_external_repo", ["externalRepo", "prStatus"]),

	// ── githubRepoMapping ─────────────────────────────────────────────────────
	// Maps GitHub repos to orchestrators. Used by webhook handler to route events.
	//
	// Day 98 (k173yr5n1) — auto-IRP cascade overhaul Mechanism (a):
	//   lastDeployedSHA + lastDeployedAt track the most recent successful Convex
	//   deploy of the repo. createDeployTaskWithDedup compares pr.mergedAt vs
	//   lastDeployedAt — if a deploy completed AFTER the PR merged, the PR is
	//   already shipped via a bundled chain and no per-PR Deploy task is spawned.
	//   Recorded via githubRepoMapping.recordDeployment mutation after each
	//   successful `npx convex deploy --yes`.
	githubRepoMapping: defineTable({
		repo: v.string(), // "myreeldream-ai/MyShortReel-beta"
		// "omega", "tau", "sigma", etc. Absent ONLY on an out-of-scope row (below): a row
		// is either routed (it names an orchestrator) or out of scope, never both.
		orchestrator: v.optional(v.string()),
		// A repo no station owns, recorded on its own row (no second data file): `reason`
		// is the operator's trimmed statement (>= 10 characters). An out-of-scope row carries
		// no orchestrator, no reviewer and no agent IDs (githubRepoMapping:add refuses the mix).
		outOfScope: v.optional(v.object({ reason: v.string() })),
		project: v.string(), // "myreeldream", "vantage-starter", etc.
		active: v.boolean(),
		lastDeployedSHA: v.optional(v.string()), // Day 98 — most recent prod-deployed commit OID
		lastDeployedAt: v.optional(v.number()), // Day 98 — Unix ms timestamp of that deploy
		// Review routing (k17b5btg6cr9t9824tndte3w2s8fmzx1) — who reviews this
		// repo's PRs, as DATA. Both optional; absent = the fleet default in
		// taskClosureConfig ("reviewerDefault"/"reviewerFallback"). See
		// convex/lib/reviewRouting.ts.
		reviewer: v.optional(v.string()),
		fallbackReviewer: v.optional(v.string()),
		// The agents the three labels above name, by agents-row ID (added by
		// githubRepoMapping:add / migrations/stampRepoMappingAgentIds). An org that
		// adopted explicit review routing compares a task's assignee with THESE, never
		// with a label (convex/lib/taskRouting.ts). Absent = labels only (a legacy row).
		orchestratorAgentId: v.optional(v.id("agents")),
		reviewerAgentId: v.optional(v.id("agents")),
		fallbackReviewerAgentId: v.optional(v.id("agents")),
		// TENANT. Absent = a FLEET row (the operator's own repositories, the
		// historical meaning of every existing row — no backfill). Present = the
		// client org that owns the repo. Written ONLY by the server from the
		// caller's verified scope (convex/githubRepoMapping.ts `add`); there is
		// no argument for it anywhere.
		orgId: v.optional(v.string()),
		// The owning org's permanent Clerk org id, stamped with `orgId` from the
		// same verified scope. Tenant equality is decided by this id; the slug is
		// compared only while either side has no id (until backfill_org_clerk_id
		// reports 0 remaining).
		clerkOrgId: v.optional(v.string()),
	})
		.index("by_repo", ["repo"])
		.index("by_org", ["orgId"])
		// Tenant reads by the permanent org id (task k179y0wpsd6fv7055f4p2w6b358hdrxe):
		// githubOwnerBinding:listUnprovenMappings narrows a verified org's scan here.
		.index("by_clerk_org_id", ["clerkOrgId"])
		// Issue #1276 fix — `resolveStaleDeployTasks` (convex/tasks.ts) used to
		// open with an unbounded `ctx.db.query("githubRepoMapping").collect()`
		// of the WHOLE table every single cron tick (every 6 hours), the one
		// read in that function with no cap and no index bound at all — every
		// OTHER read in the same function was already capped by
		// RESOLVE_STALE_DEPLOY_TASKS_SCAN_CAP, yet the timeout kept recurring.
		// This is the corpus that actually grows unboundedly over the fleet's
		// lifetime (every repo ever onboarded, never pruned). The fix replaces
		// the upfront whole-table `.collect()` with a per-project, on-demand,
		// index-bound lookup (`by_project`) reached only for the handful of
		// DISTINCT projects referenced by this tick's already-capped Deploy-
		// task batch — bounded by that batch's distinct-project count, never
		// by the total onboarded-repo corpus.
		.index("by_project", ["project"]),

	// ── githubOwnerBindings ───────────────────────────────────────────────────
	// PROOF that a GitHub account (the `owner` of "owner/name") belongs to one
	// client org. A repo is routed to an org only when its owner is bound here.
	// Written only by githubOwnerBinding:bindOperatorOwner (internal, the
	// OPERATOR's owners, proven with the backend's own GitHub token), never from a
	// client argument. `active:false` after unbindOperatorOwner, or after a
	// GitHub App installation is deleted/suspended (`installation` webhook).
	githubOwnerBindings: defineTable({
		owner: v.string(), // lowercase GitHub login (user or organisation)
		orgId: v.string(), // client_org_mapping.clerkOrgSlug (a renamable LABEL)
		// The owning org's permanent Clerk org id: the identity a member read and
		// the unproven-mapping report compare (task k179y0wpsd6fv7055f4p2w6b358hdrxe).
		// Optional during the expand phase; a binding without it matches no member.
		clerkOrgId: v.optional(v.string()),
		// The GitHub App installation that proved it; absent for a token proof.
		installationId: v.optional(v.number()),
		// How it was proven when there is no installation.
		proof: v.optional(v.literal("github-token-admin")),
		accountType: v.string(), // "User" | "Organization" as reported by GitHub
		githubUserLogin: v.string(), // the GitHub user who authorised the proof
		boundBy: v.optional(v.string()), // Clerk subject of the binder, when a person
		boundAt: v.number(),
		active: v.boolean(),
		deactivatedAt: v.optional(v.number()),
	})
		.index("by_owner", ["owner"])
		.index("by_org", ["orgId"])
		.index("by_clerk_org_id", ["clerkOrgId"])
		.index("by_clerk_org_id_installation", ["clerkOrgId", "installationId"])
		.index("by_installation", ["installationId"]),

	// ── businessUnits ─────────────────────────────────────────────────────────
	// One row per ElPi Corp business unit. Tracks strategy, structure, and KPIs.
	// managementFee: ElPi Corp takes this percentage of revenue (default 10%).
	businessUnits: defineTable({
		name: v.string(), // e.g. "VantagePeers", "VantageRegistry"
		description: v.string(),
		purpose: v.string(),
		domain: v.optional(v.string()), // e.g. "vantagepeers.com"
		orchestratorId: v.string(), // lead orchestrator — e.g. "sigma"
		status: v.union(
			v.literal("idea"),
			v.literal("building"),
			v.literal("live"),
			v.literal("revenue"),
		),
		businessModel: v.string(), // how it makes money
		targetCustomers: v.string(),
		services: v.array(v.string()), // what it offers
		pricing: v.string(),
		revenueProjections: v.object({
			y1: v.number(),
			y2: v.number(),
			y3: v.number(),
		}),
		coreTeam: v.object({
			agents: v.array(v.string()),
			skills: v.array(v.string()),
			hooks: v.array(v.string()),
			plugins: v.array(v.string()),
		}),
		coreProcesses: v.array(v.string()),
		dependencies: v.array(v.string()), // which BUs it consumes
		kpis: v.array(v.string()),
		managementFee: v.number(), // ElPi Corp % cut (default 10)
		createdAt: v.number(),
		updatedAt: v.number(),
		// R-52 tenant stamp: see diary.orgId. Server-derived from withOrgScope.
		orgId: v.optional(v.string()),
		// Permanent Clerk org id (org_...) of the same organisation as `orgId`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		clerkOrgId: v.optional(v.string()),
		// M10f: the unit's lead orchestrator BY ID -- the `agents` row `_id` of
		// `orchestratorId` in the unit's own organisation (the operator org for a
		// fleet-owned unit). `orchestratorId` stays the display LABEL; the doors
		// decide on this column. Optional only for the rollout: rows written before
		// it are filled by migrations/backfill_business_unit_owner_ids, and a row
		// without it names nobody (an org member does not read it).
		ownerId: v.optional(v.string()),
	})
		// Expand phase: the two NAME indexes below are no longer read by any door
		// (the doors read the ID indexes under them); the contract step drops them.
		.index("by_orchestrator", ["orchestratorId"])
		.index("by_orchestrator_status", ["orchestratorId", "status"])
		// R-11: the owner+status read of `businessUnits:list` is one index range.
		// The fleet master reads by owner ID; an org member reads through the
		// org-leading second one, so a page is the caller's own units (the tenant
		// and the roster entry are inside the range, never a filter after the read).
		.index("by_ownerId_status", ["ownerId", "status"])
		.index("by_clerkOrgId_ownerId_status", ["clerkOrgId", "ownerId", "status"])
		.index("by_status", ["status"])
		.index("by_name", ["name"]),

	// ── recurringTasks ────────────────────────────────────────────────────────
	// Templates for tasks that auto-create on a schedule (daily standup, weekly scan, etc.)
	// Convex cron checks every 15 min and creates tasks when nextRunAt <= now.
	recurringTasks: defineTable({
		title: v.string(),
		description: v.optional(v.string()),
		// Orchestrator or person assigned — open string (issue #132)
		assignedTo: v.string(),
		priority: v.union(
			v.literal("urgent"),
			v.literal("high"),
			v.literal("medium"),
			v.literal("low"),
		),
		project: v.optional(v.string()),
		tags: v.optional(v.array(v.string())),
		cronExpression: v.string(), // "0 9 * * *" = daily 9am, "0 9 * * 1" = Monday 9am
		lastCreatedAt: v.optional(v.number()),
		nextRunAt: v.number(),
		active: v.boolean(),
		createdBy: creatorValidator,
		// M10h: the same two principals BY ID (agents-row `_id`, or "user:<subject>" for
		// a person), resolved within the schedule's own org when it is written. The
		// doors decide on these; the name columns above are labels. Optional during
		// the expand phase: filled by migrations/backfill_recurring_task_actor_ids.
		assignedToId: v.optional(v.string()),
		createdById: v.optional(v.string()),
		// TENANT of the SCHEDULE, stamped from the verified scope at creation.
		// This column exists so that `processDueTasks` — a cron with no caller
		// and therefore no scope of its own — can stamp the tasks it generates
		// with the tenant that actually owns the schedule. Without it the cron
		// could only ever emit untenanted rows, which (now that absence grants
		// nothing) would be invisible to the very org that registered the
		// schedule: a withheld grant manufactured by a missing column.
		// `undefined` = fleet/master-owned schedule.
		orgId: v.optional(v.string()),
		// Permanent Clerk org id (org_...) of the same organisation as `orgId`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		clerkOrgId: v.optional(v.string()),
		// One open instance per routine (task k1770awc8jq7bqa6w78jbz5gqx8cdvxj).
		// `lastTaskId` is the task the last created run produced; `processDueTasks`
		// reads it to see whether that instance is still open. The three skip
		// fields make a skipped tick VISIBLE on the schedule: `skippedRuns` counts
		// consecutive skips since the last created instance (0 once one is
		// created), `lastSkippedAt` is when the latest skip happened, and
		// `lastSkipReason` names the open task that caused it. All optional
		// (additive): rows written before this existed carry none of them.
		lastTaskId: v.optional(v.id("tasks")),
		lastSkippedAt: v.optional(v.number()),
		skippedRuns: v.optional(v.number()),
		lastSkipReason: v.optional(v.string()),
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		.index("by_active", ["active", "nextRunAt"])
		.index("by_assignee", ["assignedTo"])
		// M10h: the assignee BY ID (master read), and the tenant as the leading
		// equality for a member's read, so the caller's org is the read itself.
		.index("by_assigneeId", ["assignedToId"])
		.index("by_orgId", ["orgId"])
		.index("by_orgId_active", ["orgId", "active"])
		.index("by_orgId_assigneeId", ["orgId", "assignedToId"])
		// recurringTasks:list for a member: the permanent org ID leads.
		.index("by_clerkOrgId", ["clerkOrgId"])
		.index("by_clerkOrgId_active", ["clerkOrgId", "active"])
		.index("by_clerkOrgId_assigneeId", ["clerkOrgId", "assignedToId"]),

	// ── fixPatterns ──────────────────────────────────────────────────────────────
	// Knowledge base of fix patterns. Documents bugs, root causes, fix attempts
	// (including failures), and validated fixes. Agents search this BEFORE fixing
	// to avoid repeating mistakes. Semantic search via RAG on symptom + rootCause.
	fixPatterns: defineTable({
		symptom: v.string(), // What the bug looks like (searchable via RAG)
		rootCause: v.string(), // Why it happens
		validatedFix: v.optional(v.string()), // The fix that actually worked
		files: v.optional(v.array(v.string())), // Files involved
		tags: v.array(v.string()), // e.g. "react-hydration", "convex-subscription"
		stack: v.array(v.string()), // e.g. "next.js", "convex", "clerk"
		sourceProject: v.string(), // Origin project
		linkedIssueIds: v.optional(v.array(v.string())), // VantagePeers issue IDs
		createdBy: creatorValidator,
		severity: severityValidator,
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		.index("by_project", ["sourceProject"])
		.index("by_severity", ["severity"])
		.index("by_creator", ["createdBy"]),

	// ── fixAttempts ──────────────────────────────────────────────────────────────
	// Individual fix attempts for a pattern. Separate table to avoid unbounded
	// array growth in fixPatterns documents (per Convex guidelines).
	fixAttempts: defineTable({
		patternId: v.id("fixPatterns"),
		description: v.string(), // What was tried
		commit: v.optional(v.string()), // Commit hash
		worked: v.boolean(), // Did it fix the issue?
		why: v.string(), // Why it worked or didn't
		createdBy: creatorValidator,
		createdAt: v.number(),
	})
		.index("by_pattern", ["patternId"])
		.index("by_worked", ["patternId", "worked"]),

	// ── missionTemplates ──────────────────────────────────────────────────────
	// Reusable mission templates. Each template contains an ordered list of
	// steps that get instantiated as tasks when a triggering event occurs.
	// The "issue-resolution-v2" template drives the IRP (Issue Resolution Protocol).
	missionTemplates: defineTable({
		name: v.string(),
		description: v.optional(v.string()),
		brief: v.optional(v.string()), // Reused as the mission's brief on instantiation when the caller supplies none.
		steps: v.array(
			v.object({
				title: v.string(),
				description: v.string(),
				tags: v.optional(v.array(v.string())),
				assignedTo: v.optional(v.string()), // orchestrator role, e.g. "proxima"
				assignedToInstance: v.optional(v.string()), // instance, e.g. "proxima-vps"
				dependsOn: v.optional(v.array(v.number())), // indexes of required steps (0-based)
			}),
		),
		isDefault: v.boolean(),
		createdBy: creatorValidator,
		createdAt: v.number(),
		updatedAt: v.number(),
		// Soft-delete marker — mirrors memories.softDeleteMemory's audit-preserving
		// PATCH-a-flag motif. Chose a timestamp (not a boolean like memories'
		// `isLatest`) because it also records *when* the template was retired,
		// which the memories table gets for free via `updatedAt` alongside the
		// flag — a lone boolean here would lose that provenance. undefined = active.
		deletedAt: v.optional(v.number()),
	})
		.index("by_name", ["name"])
		.index("by_default", ["isDefault"]),

	// ── monitoredDeployments ─────────────────────────────────────────────────
	// Registry of Convex deployments to poll for errors.
	// deployKeyEnvVar: name of the env var holding the admin deploy key.
	monitoredDeployments: defineTable({
		name: v.string(),
		deploymentUrl: v.string(),
		deployKeyEnvVar: v.string(),
		githubRepo: v.string(),
		orchestrator: v.string(),
		active: v.boolean(),
		lastCursor: v.optional(v.number()),
		createdAt: v.number(),
	})
		.index("by_active", ["active"])
		.index("by_name", ["name"]),

	// ── issueStats ───────────────────────────────────────────────────────────
	// Daily issue resolution metrics per repo.
	issueStats: defineTable({
		repo: v.string(),
		date: v.string(), // YYYY-MM-DD
		totalIssues: v.number(),
		resolvedIssues: v.number(),
		medianTimeToFirstResponse: v.optional(v.number()), // minutes
		medianTimeToFix: v.optional(v.number()), // minutes
		fastestResolution: v.optional(v.number()), // minutes
		slowestResolution: v.optional(v.number()), // minutes
		avgTimeToFix: v.optional(v.number()), // minutes
		// Before/after VantageOS Team (pivot: 2026-04-01)
		beforeVantageOS: v.optional(
			v.object({
				totalIssues: v.number(),
				resolvedIssues: v.number(),
				medianTimeToFix: v.optional(v.number()),
				avgTimeToFix: v.optional(v.number()),
			}),
		),
		afterVantageOS: v.optional(
			v.object({
				totalIssues: v.number(),
				resolvedIssues: v.number(),
				medianTimeToFix: v.optional(v.number()),
				avgTimeToFix: v.optional(v.number()),
			}),
		),
		issueDetails: v.optional(
			v.array(
				v.object({
					number: v.number(),
					title: v.string(),
					timeToFirstResponse: v.optional(v.number()),
					timeToFix: v.optional(v.number()),
					status: v.string(),
				}),
			),
		),
		calculatedAt: v.number(),
	})
		.index("by_repo_date", ["repo", "date"])
		.index("by_date", ["date"]),

	// ── kbUploads ─────────────────────────────────────────────────────────────
	// Storage ownership binding table.
	// Created by B5 M1 storageId org-binding defense-in-depth (mission k5779q).
	//
	// Rows are written by claimUpload (upload ticket claim) and by the OKF
	// export path. storeDocumentChunked only ASSERTS the claim (it refuses a
	// storageId not claimed by the caller's org) and never writes a row. A
	// storageId bound to one org is rejected for a DIFFERENT orgId with
	// AUTH_STORAGE_NOT_OWNED to close the cross-tenant attack vector identified
	// by Eta iter-2 post-merge follow-up (PR #992, commit 16bb32d).
	//
	// Index: by_storageId — O(1) ownership lookup before ctx.storage.get().
	kbUploads: defineTable({
		storageId: v.id("_storage"),
		orgId: v.string(), // the organisation's name, display only
		// Permanent Clerk org ID: the owner. Absent on rows written before it.
		clerkOrgId: v.optional(v.string()),
		createdAt: v.number(),
	}).index("by_storageId", ["storageId"]),

	// ── uploadTickets ─────────────────────────────────────────────────────────
	// Single-use upload tickets: how a client's own upload becomes its blob
	// without first-claim. generate_upload_url
	// (kbMutations:generateUploadUrlWithTicket) issues one per upload URL, bound
	// to the caller's verified org; only its sha256 is stored. After the upload,
	// kbMutations:claimUpload(storageId, ticket) binds the storageId to that org
	// in kbUploads, only for a valid, unused, unexpired ticket of the caller's
	// own org and a blob created after issuance, and consumes the ticket.
	//
	// Index: by_ticketHash — O(1) lookup of a presented ticket.
	uploadTickets: defineTable({
		ticketHash: v.string(),
		orgId: v.string(),
		clerkOrgId: v.optional(v.string()), // the owner, as on kbUploads
		// lowercase hex sha256 the client DECLARED for the file it uploads;
		// claimUpload refuses a blob whose _storage sha256 differs
		contentSha256: v.string(),
		createdAt: v.number(),
		expiresAt: v.number(),
		usedAt: v.optional(v.number()),
		storageId: v.optional(v.id("_storage")),
	})
		.index("by_ticketHash", ["ticketHash"])
		// purgeUploadTickets reads expired and used tickets by these, bounded
		.index("by_expiresAt", ["expiresAt"])
		.index("by_usedAt", ["usedAt"]),

	// ── oauth_clients ─────────────────────────────────────────────────────────
	// OAuth 2.0 Dynamic Client Registration (RFC 7591).
	// One row per registered OAuth client (Claude.ai custom connector, Nadia,
	// future Perello VIP clients). Each client is bound to a scopeProfile that
	// limits the `from=` allowlist and namespace read/write prefixes.
	//
	// clientSecretHash = SHA-256 hex of the raw client secret (raw never stored).
	// Admin onboarding returns the raw secret exactly ONCE to the provisioner.
	oauth_clients: defineTable({
		clientId: v.string(), // public identifier (UUID)
		clientSecretHash: v.string(), // SHA-256 hex of raw secret
		redirectUris: v.array(v.string()),
		name: v.string(), // human label, e.g. "nadia-acme-hr"
		scopeProfile: v.string(), // FK to oauth_scope_profiles.profileId
		createdAt: v.number(),
		revokedAt: v.optional(v.number()),
		// RFC 7591 §2 token_endpoint_auth_method (D6 — confidential client validation).
		// Absent => treat as confidential ("client_secret_basic") for backward
		// compatibility; existing rows MUST be backfilled in S2 with explicit value
		// ("client_secret_basic" for confidential; "none" for known public clients).
		tokenEndpointAuthMethod: v.optional(v.string()),
	})
		.index("by_clientId", ["clientId"])
		.index("by_scopeProfile", ["scopeProfile"]),

	// ── oauth_denied_document_clients ────────────────────────────────────────
	// The operator's deny-list of Client ID Metadata Document clients (a
	// URL-shaped client_id has no oauth_clients row to mark revoked). Written
	// only by oauth:denyDocumentClient / allowDocumentClient (service account,
	// reached through the master-bearer admin route). A listed client_id is
	// refused at /authorize, /token and refresh before any fetch, its live
	// tokens are revoked, and getAccessTokenByHash refuses any token row of it.
	oauth_denied_document_clients: defineTable({
		clientId: v.string(), // the https URL, or "host:<host>" / "domain:<registrable domain>"
		// What the listing covers; absent on a row written before host/domain
		// scopes existed, which is a "url" listing.
		scope: v.optional(
			v.union(v.literal("url"), v.literal("host"), v.literal("domain")),
		),
		// The latest listing's reason, operator and time.
		reason: v.string(),
		addedBy: v.string(),
		addedAt: v.number(),
		// Listed now? An unlisting keeps the row and sets this false; the history
		// of listings and unlistings is in oauth_document_client_events.
		active: v.boolean(),
	}).index("by_clientId", ["clientId"]),

	// ── oauth_document_client_events ─────────────────────────────────────────
	// The audit of the deny-list: ONE row per listing or unlisting of a Client ID
	// Metadata Document client (who, when, why), appended by oauth:deleteClient.
	// A row per event, never an array on the deny row: the history of a client
	// listed and unlisted many times must not grow a single document.
	oauth_document_client_events: defineTable({
		clientId: v.string(),
		action: v.union(v.literal("listed"), v.literal("unlisted")),
		by: v.string(),
		at: v.number(),
		reason: v.string(),
	}).index("by_clientId", ["clientId"]),

	// ── oauth_authorization_codes ────────────────────────────────────────────
	// Short-lived authorization codes (RFC 6749 §4.1). TTL ~10 min.
	// Cleaned periodically by cron (processExpiredOauthCodes).
	oauth_authorization_codes: defineTable({
		// SHA-256 hex of the opaque random code (module M3). The raw code is never stored; a
		// row written before this change holds the raw value and is simply unredeemable (a
		// code lives minutes, and its only minting door has no caller left).
		code: v.string(),
		clientId: v.string(),
		redirectUri: v.string(),
		codeChallenge: v.string(), // PKCE S256 (RFC 7636)
		scope: v.string(),
		userId: v.string(), // who the code was issued for (== scopeProfile owner by default)
		expiresAt: v.number(),
	}).index("by_code", ["code"]),

	// ── webhookDeliveries ────────────────────────────────────────────────────
	// Idempotency ledger for POST /github/webhook. One row per (GitHub delivery,
	// creating step): `deliveryId` is the `x-github-delivery` GUID (identical on a
	// redelivery), `step` names the creating call site inside that delivery. The
	// row is inserted by `claimDeliveryStep` as the FIRST write of the very
	// mutation that creates the task/message/mission, so claim and work commit
	// together or not at all. Purged by cron (deliveryLedger:purgeExpired).
	webhookDeliveries: defineTable({
		deliveryId: v.string(),
		step: v.string(),
		repo: v.string(),
		eventType: v.string(),
		receivedAt: v.number(),
	})
		.index("by_deliveryId_and_step", ["deliveryId", "step"])
		.index("by_receivedAt", ["receivedAt"]),

	// ── oauth_person_codes ───────────────────────────────────────────────────
	// Authorization codes of the PERSON flow (GET /authorize -> Clerk sign-in ->
	// org picker -> consent). Only the SHA-256 digest of the code is stored.
	// The code is bound to the verified Clerk user and a membership that user
	// holds; nothing here comes from a client-registration profile.
	// `usedAt` is set by the one atomic `oauth:consumePersonCode`; a second
	// consume answers "already-used" so the HTTP layer can revoke what the first
	// redemption issued. Purged by cron (oauth:purgeExpiredPersonCodes).
	oauth_person_codes: defineTable({
		codeHash: v.string(),
		clerkUserId: v.string(),
		orgId: v.string(),
		orgSlug: v.union(v.string(), v.null()),
		orgRole: v.string(),
		clientId: v.string(),
		redirectUri: v.string(),
		codeChallenge: v.string(),
		resource: v.string(),
		scope: v.string(),
		expiresAt: v.number(),
		usedAt: v.optional(v.number()),
		// What the person decided on the consent screen (set by oauth:putPersonCode,
		// never by the code record the package shapes): the agent chosen, by ID, or
		// "person" for "connect as myself". Absent on a code issued before this
		// existed. Stamped on the access token minted from this code.
		agentId: v.optional(v.id("agents")),
		connectedAs: v.optional(v.literal("person")),
		// "Connect as myself" posted while the consent screen OFFERED an agent (one
		// of the person's own, or the create field): an explicit decline, carried to
		// the refresh family so a refresh never re-asks it. Absent on a "myself" with
		// nothing offered, and on every code issued before it existed (task
		// k177e8dyrnykk3c56yf2b0pgfs8hhz06; read by oauth:rotateRefreshToken).
		agentChoiceDeclined: v.optional(v.literal(true)),
	})
		.index("by_codeHash", ["codeHash"])
		.index("by_expiresAt", ["expiresAt"]),

	// ── oauth_access_tokens ──────────────────────────────────────────────────
	// Issued access tokens. tokenHash = SHA-256 hex of the raw token (raw never
	// stored). The HTTP bearer middleware hashes the incoming Authorization
	// header and looks the token up by hash, then enforces fromAllowList +
	// namespaceRead/Write prefixes on every MCP tool call.
	oauth_access_tokens: defineTable({
		tokenHash: v.string(),
		clientId: v.string(),
		userId: v.string(),
		scopes: v.array(v.string()), // OAuth scopes (vantage:read, vantage:write)
		scopeProfile: v.string(), // FK to oauth_scope_profiles.profileId; its row is read LIVE
		// COPIES made at mint. NOT the grant: oauth:getAccessTokenByHash derives the
		// rights from the live scope profile (person token: the live org mapping) on
		// every request (convex/lib/tokenRights.ts). They matter only as the NARROWING
		// of a token flagged `rightsPinned`, intersected with the live profile.
		fromAllowList: v.array(v.string()),
		namespaceReadPrefixes: v.array(v.string()),
		namespaceWritePrefixes: v.array(v.string()),
		// true: this mint asked for LESS (or other) than its profile, so the copy above
		// narrows the live profile (intersect, never widen). Set on Convex at mint by
		// comparing the request to the profile row, never taken from the caller.
		// Absent: follows the profile; a legacy `admin-mint:` client reads as pinned.
		rightsPinned: v.optional(v.boolean()),
		expiresAt: v.number(),
		refreshTokenHash: v.optional(v.string()),
		createdAt: v.number(),
		revokedAt: v.optional(v.number()),
		// Org claim snapshotted at mint (same class as fromAllowList).
		// Missing → provisioned client cannot belong to an organisation (#1215 refuse).
		clerkOrgSlug: v.optional(v.string()),
		// Permanent Clerk org id (org_...) of the same organisation as `clerkOrgSlug`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		clerkOrgId: v.optional(v.string()),
		// Digest of the authorization code this token was minted from (person
		// flow only). Lets a replayed code revoke what its first redemption issued.
		codeHash: v.optional(v.string()),
		// Person flow only: the verified Clerk org role the code was bound to, and
		// the marker that this token acts for a PERSON (a seat token has neither).
		// The MCP write gate reads both (src/registerTool.ts -> memberWriterRoles).
		orgRole: v.optional(v.string()),
		principal: v.optional(v.literal("person")),
		// SEAT IDENTITY BY ID (Pi ruling k174d95s5qqy8t2r5rdrz3pr3d8fqv82). Stamped at mint AND at
		// refresh (both go through oauth:createAccessToken) when the token's scope profile
		// (profileId <agent>-<org>, clerkOrgSlug) names exactly ONE agent that resolves, in the
		// PROFILE'S OWN ORG, to one active `agents` row. `agentId` is that row's `_id`;
		// `agentOrgId` is the org key it was resolved in (client_org_mapping key: the Clerk org
		// slug, or the Clerk org id when the org has no slug). A profile that resolves no agent
		// stamps none and stays an org-level seat that cannot act as an agent. The MCP decides
		// "this seat acts as itself" on this ID, never on a typed name. Optional ONLY for rows
		// minted before the stamp existed (backfilled by
		// migrations/agentIdentityRows:backfillSeatTokenAgentIds; the lookup resolves such a row
		// live meanwhile).
		agentId: v.optional(v.id("agents")),
		agentOrgId: v.optional(v.string()),
		// PERSON tokens reuse `agentId` for the agent the person CHOSE at consent (one
		// agent per AI client; resolved live by lib/personalAgent.ts, never by "the one
		// agent designating this person"). `connectedAs: "person"` records that the
		// person decided to connect as themselves: no agent is ever picked for them.
		// Both absent: a token minted before the choice existed (legacy rule applies).
		connectedAs: v.optional(v.literal("person")),
		// Refresh-token family (set by oauth:rotateRefreshToken): the digest of the
		// first refresh token of the grant. A replay of a spent refresh token
		// revokes every access and refresh token that carries the same family.
		familyId: v.optional(v.string()),
	})
		.index("by_tokenHash", ["tokenHash"])
		.index("by_clientId", ["clientId"])
		.index("by_scopeProfile", ["scopeProfile"])
		.index("by_codeHash", ["codeHash"])
		.index("by_familyId", ["familyId", "revokedAt"])
		// Membership revocation (task k17fxe8feeq1k2rb1ggj76e97s8h7m7k): the LIVE
		// tokens of one person in one organisation, by the org's permanent id,
		// `revokedAt` last so a batch only sees rows still to revoke (equality on
		// undefined).
		.index("by_user_org_id", ["userId", "clerkOrgId", "revokedAt"]),

	// ── oauth_refresh_tokens ─────────────────────────────────────────────────
	// Refresh tokens for renewing expired access tokens. Same hashing rules.
	oauth_refresh_tokens: defineTable({
		tokenHash: v.string(),
		clientId: v.string(),
		userId: v.string(),
		scopeProfile: v.string(),
		expiresAt: v.number(),
		createdAt: v.number(),
		revokedAt: v.optional(v.number()),
		// Refresh-token family: the digest of the first refresh token of the grant,
		// stamped on every token a rotation mints (the first token has none; its
		// own digest is the family). See oauth:rotateRefreshToken.
		familyId: v.optional(v.string()),
		// PERSON connections only (a seat row carries none of these). Stamped ONCE
		// by oauth:createPersonRefreshToken from the access token minted beside the
		// refresh token, copied unchanged by every rotation. They are the CHOICES
		// made at consent (who, which organisation, which agent, which scopes) and
		// are never authority: oauth:rotateRefreshToken re-resolves the
		// membership, the agent, the roster and the organisation's grant LIVE.
		principal: v.optional(v.literal("person")),
		clerkOrgId: v.optional(v.string()),
		clerkOrgSlug: v.optional(v.string()),
		orgRole: v.optional(v.string()),
		agentId: v.optional(v.id("agents")),
		connectedAs: v.optional(v.literal("person")),
		// Copied from the consent code (oauth_person_codes.agentChoiceDeclined) and
		// by every rotation: the person declined an offered agent. An agent-less
		// family WITHOUT it is refused at refresh once the person has a choice, so
		// the client re-runs authorization and meets the consent page.
		agentChoiceDeclined: v.optional(v.literal(true)),
		// The ceiling a refreshed token can never exceed (the scopes minted at
		// consent) and the scopes the person asked for beyond the organisation's own
		// (offline_access excluded).
		grantedScopes: v.optional(v.array(v.string())),
		askedScopes: v.optional(v.array(v.string())),
	})
		.index("by_tokenHash", ["tokenHash"])
		.index("by_clientId", ["clientId"])
		.index("by_scopeProfile", ["scopeProfile"])
		.index("by_familyId", ["familyId", "revokedAt"])
		// Revocation of person refresh tokens (agent deactivated, organisation
		// deactivated, member removed): only rows still to revoke are read.
		.index("by_agentId", ["agentId", "revokedAt"])
		.index("by_clerkOrgId", ["clerkOrgId", "revokedAt"])
		.index("by_user_org_id", ["userId", "clerkOrgId", "revokedAt"]),

	// ── oauth_scope_profiles ─────────────────────────────────────────────────
	// Reusable scope templates. An OAuth client references a profile by
	// profileId; the access_token materialises the profile into the token row
	// so scope changes on the profile don't retroactively grant or revoke.
	//
	// Seeded on first deploy via oauth.seedDefaultProfiles: master, nadia-acme-hr,
	// client-generic (deny-by-default template).
	oauth_scope_profiles: defineTable({
		profileId: v.string(), // stable slug e.g. "nadia-acme-hr"
		description: v.string(),
		fromAllowList: v.array(v.string()),
		namespaceReadPrefixes: v.array(v.string()),
		namespaceWritePrefixes: v.array(v.string()),
		createdAt: v.number(),
		updatedAt: v.number(),
		clerkOrgSlug: v.optional(v.string()),
		// Permanent Clerk org id (org_...) of the same organisation as `clerkOrgSlug`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		clerkOrgId: v.optional(v.string()),
		// SECURITY (task oauth-dcr-scope-allowlist): whether anonymous public
		// DCR self-registration (registerPublicClient) may request this
		// profile. Additive; absent === false (deny-by-default). Only the
		// deny-by-default "client-generic" / "public-readonly" catalog
		// profiles are ever flagged true — per-org SEAT profiles created by
		// provisionOrganization must NEVER carry this flag. Replaces the
		// prior CODE denylist (BLOCKED_PUBLIC_DCR_PROFILES), which enumerated
		// what to refuse instead of what to allow — any new profile inserted
		// into oauth_scope_profiles (a seat profile, in particular) was
		// self-registrable by default under that scheme.
		selfRegistrable: v.optional(v.boolean()),
		// MODULE M3: the `agents` row ID of the ONE agent a seat profile (`<agent>-<org>`)
		// stands for. A seat token is minted for, and resolved to, THIS ID; the profile's
		// `fromAllowList` name is a display label and no longer selects the agent. Optional
		// (expand phase): written by provisionOrganization and by createAccessToken the first
		// time it resolves a legacy profile (by name, inside the profile's own org). A profile
		// whose agentId names an agent of another org, or an inactive one, resolves no agent.
		agentId: v.optional(v.id("agents")),
	})
		.index("by_profileId", ["profileId"])
		.index("by_clerkOrgSlug", ["clerkOrgSlug"])
		.index("by_clerkOrgSlug_clerk_id", ["clerkOrgId"]),

	// ── errorMonitorFilterRules ──────────────────────────────────────────────
	// Runtime-configurable filter rules for the auto-IRP bot.
	// Each rule matches (functionName, errorMessageRegex) and assigns a severity:
	//   "skip"          → drop silently, no upsert / issue
	//   "log-only"      → console.log only
	//   "create-issue"  → normal flow (used to override a default skip)
	//
	// Defaults are seeded by errorMonitorFilters.seedDefaultRules. Sigma/Pi
	// can add or disable rules without redeploying via addFilterRule /
	// disableFilterRule — internalMutation (admin-only, invoked with a deploy
	// key via `npx convex run`; converted from public to close a DoS-adjacent
	// suppression surface, see errorMonitorFilters.ts).
	//
	// Linked: memory j573cwcs3znp0xsvtg34x435jh84b0eg, pattern m978zeg4b2e9nx67z2hg5rwgfs85hf7f.
	errorMonitorFilterRules: defineTable({
		functionName: v.string(), // exact match, e.g. "tasks:complete"
		errorMessageRegex: v.string(), // RegExp source
		regexFlags: v.optional(v.string()), // e.g. "i"
		reason: v.string(), // human-readable why this is filtered
		severity: v.union(
			v.literal("skip"),
			v.literal("log-only"),
			v.literal("create-issue"),
		),
		active: v.boolean(),
		createdAt: v.number(),
		// v1.0.1 observability — added in PR follow-up to PR #354 review.
		// `lastMatchedAt` and `matchCount` are bumped from `pollDeploymentLogs`
		// via a fire-and-forget mutation when a rule's severity is "skip" or
		// "log-only" (the silenced classes), so operators can see which rules
		// are actually firing in prod and which are dead weight.
		lastMatchedAt: v.optional(v.number()), // Unix ms of last match
		matchCount: v.optional(v.number()), // running counter, treat undefined as 0
		// v1.0.1 precedence — higher `priority` = evaluated first. Stable sort
		// by `_creationTime` for ties. Treat undefined as 0 (unprioritized).
		priority: v.optional(v.number()),
	})
		.index("by_active", ["active"])
		.index("by_function", ["functionName", "active"]),

	// ── errorLogs ────────────────────────────────────────────────────────────
	// Deduplicated log of detected function errors across monitored deployments.
	// hash = simpleHash(functionName + ":" + errorMessage) for deduplication.
	//
	// Anti-flood additions (Day 76):
	//   issueCreated   — true once the error group has been raised (a task, or a
	//                    GitHub issue on older rows).
	//                    Prevents re-raising if the errorLog is touched again.
	//   irpMissionId   — ID of the auto-IRP mission spawned for this error, so
	//                    the auto-resolver can cascade-close it.
	//   autoResolved   — true once the auto-resolver has closed the mission.
	//                    Prevents the resolver from double-processing.
	//   recurrenceThreshold — overrides the deployment-level default; no task
	//                    is written until count >= this value.
	errorLogs: defineTable({
		hash: v.string(),
		deployment: v.string(),
		functionName: v.string(),
		errorMessage: v.string(),
		stackTrace: v.optional(v.string()),
		firstSeen: v.number(),
		lastSeen: v.number(),
		count: v.number(),
		issueNumber: v.optional(v.number()),
		githubRepo: v.optional(v.string()),
		// Day 76 anti-flood fields
		// True once the error group has been raised: a task, or a GitHub issue
		// on rows older than the task writer. False again while occurrences are
		// counted after the linked task closed (errorMonitor.ts).
		issueCreated: v.optional(v.boolean()),
		// The task written for this error group; a new one is written only once
		// this one is closed or gone (errorMonitorTask.ts).
		taskId: v.optional(v.id("tasks")),
		irpMissionId: v.optional(v.id("missions")),
		autoResolved: v.optional(v.boolean()),
		recurrenceThreshold: v.optional(v.number()),
		// Day 128 fix (issue #1088 fabricated incident) — see
		// convex/errorMonitorRecurrence.ts. Records the `count` value at the
		// moment a 24h+ re-raise measurement window was armed. The RECURRING
		// escalation label is only emitted once NEW occurrences counted after
		// this baseline reach the effective threshold — never from group
		// identity + a stale timestamp alone.
		reRaiseBaselineCount: v.optional(v.number()),
		// Issue dedup fix — every GitHub issue number this row has ever been
		// linked to (chronological), so the row can name every issue it
		// spawned instead of only the most recent (each re-link used to
		// overwrite `issueNumber`, erasing the previous one — measured on
		// hash `detbs8`: 18 occurrences spawned #1121, #1167, #1237, #1262,
		// #1275, of which the row could only ever point at the last).
		// `issueNumber` remains the current/most-recent pointer — nothing
		// downstream that reads it (by_issue_number index,
		// linkIrpMission) changes.
		issueHistory: v.optional(
			v.array(
				v.object({
					issueNumber: v.number(),
					linkedAt: v.number(),
				}),
			),
		),
	})
		.index("by_hash", ["hash"])
		.index("by_deployment", ["deployment"])
		.index("by_issue_created", ["issueCreated", "lastSeen"])
		.index("by_issue_number", ["issueNumber"]),

	// ── licenses ─────────────────────────────────────────────────────────────
	// Open-core license registry. Raw license keys are NEVER stored — only the
	// SHA-256 hex hash is persisted. The raw key is returned once on generate and
	// is the customer's responsibility to store safely.
	//
	// Lifecycle: generated → activated (optional, sets activatedAt) → active until
	// expiresAt, after which status moves to "expired" (handled by cron or on
	// validate). Revocation sets status="revoked" immediately.
	licenses: defineTable({
		keyHash: v.string(), // sha256 hex of the raw license key
		customerEmail: v.string(),
		customerName: v.optional(v.string()),
		productCode: v.string(), // e.g. "vantage-peers-self-host"
		tier: v.string(), // e.g. "open-core-99-eur-yr"
		purchasedAt: v.number(), // ms since epoch
		activatedAt: v.optional(v.number()), // ms since epoch, set on first activation
		expiresAt: v.number(), // purchasedAt + 365d (ms since epoch)
		gumroadOrderId: v.optional(v.string()),
		status: v.union(
			v.literal("active"),
			v.literal("trial"),
			v.literal("revoked"),
			v.literal("expired"),
		),
		githubRepos: v.optional(v.array(v.string())),
		purchaseLocale: v.optional(v.union(v.literal("en"), v.literal("fr"))),
		// Onboarding email delivery tracking (set by gumroadWebhook handler)
		emailSent: v.optional(v.boolean()),
		// Customer segmentation — set at purchase time or enriched later.
		// Unset = unknown / backwards-compat for rows created before W3.
		customerType: v.optional(
			v.union(
				v.literal("early-dev-voie-3"),
				v.literal("smb-voie-2"),
				v.literal("pro-voie-3"),
				v.literal("partner-reseller"),
				v.literal("standard"),
			),
		),
		// True if the customer has expressed interest in reselling VantagePeers.
		resellerCandidate: v.optional(v.boolean()),
	})
		.index("by_keyHash", ["keyHash"])
		.index("by_customerEmail", ["customerEmail"])
		.index("by_gumroadOrderId", ["gumroadOrderId"]),

	// ── iframeEmbedSessions ──────────────────────────────────────────────────
	// Session registry for VP Gen UI iframe embeds (SEP-1865 M3).
	// Each session is bound to an origin and carries optional tenantId + userId
	// for multi-tenant routing. Sessions expire via expiresAt; revoked flag
	// provides immediate invalidation without waiting for TTL.
	//
	// Mission : sigma-vantage-peers-mcp-gui-iframe-embed-v1 (k5730xct6rvrwkvxhy5t5js12d87jwfw).
	iframeEmbedSessions: defineTable({
		sessionId: v.string(),
		tenantId: v.optional(v.string()),
		// Permanent Clerk org id (org_...) of the same organisation as `tenantId`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		tenantOrgId: v.optional(v.string()),
		origin: v.string(),
		userId: v.optional(v.string()),
		createdAt: v.number(),
		lastSeenAt: v.number(),
		expiresAt: v.number(),
		revoked: v.boolean(),
	})
		.index("by_session_id", ["sessionId"])
		.index("by_origin_expires", ["origin", "expiresAt"]),

	// ── errorMonitorConfig ───────────────────────────────────────────────────
	// Singleton-ish dynamic configuration for the error-monitor subsystem.
	// Key-value store where `key` is a stable slug (e.g. "pendingAliasReleases")
	// and `value` is a string array.
	//
	// pendingAliasReleases — list of status aliases introduced in an in-flight
	// release that are not yet deployed to prod. The auto-IRP bot synthesises
	// ArgumentValidationError filter rules for each alias so that pre-deploy
	// smoke-test noise doesn't spawn GitHub issues. Remove aliases post-deploy.
	errorMonitorConfig: defineTable({
		key: v.string(), // e.g. "pendingAliasReleases"
		value: v.array(v.string()),
		updatedAt: v.number(),
	}).index("by_key", ["key"]),

	// ── taskClosureConfig ────────────────────────────────────────────────────
	// Day 130 (k17dhcmzqafve1ayzvh833kf558ae019) — server-side closure gate
	// config. Key-value store, mirrors errorMonitorConfig pattern.
	// Doctrine: no-hardcoded-business-knowledge — billable project list and
	// stale-in-progress threshold live here, never as a code constant.
	//
	// Known keys:
	//   "billableProjects"       — string[] of `task.project` values that
	//     require a machine-timestamped startedAt before closure (billing
	//     source = actualMinutes derived from startedAt→completedAt).
	//     Seeded with ["vantage-immo"] — add client projects here, not in code.
	//   "staleInProgressThresholdMs" — number encoded as a single-element
	//     string[] (["86400000"]) — age (ms) after which an in_progress task
	//     is surfaced as staleInProgress in check_messages. Default 24h.
	//   "maxSegmentMinutes" — number encoded as a single-element string[]
	//     (["480"]) — longest a single segment may span before closure refuses
	//     and names it. Default 480. Segments path only, never the legacy one.
	taskClosureConfig: defineTable({
		key: v.string(),
		value: v.array(v.string()),
		updatedAt: v.number(),
	}).index("by_key", ["key"]),

	// ── memberWriterRoles ────────────────────────────────────────────────────
	// The ALLOWLIST OF WRITER ROLES for the member-acting path on tasks.start /
	// complete / blockTask (Pi ruling, task k170hs77p7me28wr7xfqgntm0x8fkzxc).
	// Held as DATA, never as a constant in code. `roles` holds Clerk role keys
	// exactly as the verified `org_role` claim spells them ("org:admin",
	// "org:editor"). A role not in the list is refused, never inherited.
	//
	// orgSlug present = the override for that org (an EMPTY list is an explicit
	// "nobody writes" and is honoured as a refusal). orgSlug ABSENT = the one
	// fleet-level default row, consulted only when the org has no row of its own.
	// No row at all, or no default row = refuse (fail closed, never "all roles").
	// Written ONLY by the internalMutation `memberWriterRoles:setMemberWriterRoles`
	// (operator path: `npx convex run`), never wired to a client-facing surface.
	memberWriterRoles: defineTable({
		orgSlug: v.optional(v.string()),
		// Permanent Clerk org id (org_...) of the same organisation as `orgSlug`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		clerkOrgId: v.optional(v.string()),
		roles: v.array(v.string()),
		updatedAt: v.number(),
	})
		.index("by_org", ["orgSlug"])
		.index("by_org_clerk_id", ["clerkOrgId"]),

	// A person whose session has no active organisation asks for one; the operator organisation's
	// admin decides (convex/organizationRequests.ts). A row grants nothing.
	// It belongs to no tenant: `clerkOrgId` and `slug` record, on approval, the
	// organisation that was provisioned for the requester.
	organization_requests: defineTable({
		requesterSubject: v.string(), // verified Clerk subject
		requestedName: v.string(),
		email: v.optional(v.string()), // verified identity claim only
		status: v.union(
			v.literal("pending"),
			v.literal("approved"),
			v.literal("refused"),
		),
		createdAt: v.number(),
		// Retention: the purge deletes the row past this date (undecided: from
		// creation; decided: from the decision).
		expiresAt: v.number(),
		decidedAt: v.optional(v.number()),
		decidedBy: v.optional(v.string()), // operator admin's subject
		refusalReason: v.optional(v.string()),
		clerkOrgId: v.optional(v.string()),
		slug: v.optional(v.string()),
	})
		.index("by_subject", ["requesterSubject"])
		.index("by_status", ["status"])
		.index("by_expiresAt", ["expiresAt"]),

	// ── client_org_mapping ───────────────────────────────────────────────────
	// Dashboard Beta multi-tenant scope registry. One row per Clerk organisation
	// granted dashboard access. Provisioned manually by Pi / Laurent via Convex
	// dashboard or npx convex run after merge.
	//
	// clerkOrgSlug: the Clerk organisation slug (e.g. "acme-hr", "a-client-org").
	//   Maps to `identity.organizationId ?? identity.organizationSlug` in Convex
	//   auth helpers.
	// allowedOrchestrators: which orchestrator pilots/assignees this org can see.
	//   ["*"] = master sentinel = all orchestrators (Laurent / internal use).
	// scopes: permission tokens granted to this org.
	//   Known values: "view-own-tasks", "view-own-missions",
	//   "view-orchestrator-summary", "view-stats-aggregated", "cross-tenant-read".
	// isActive: false = org is disabled (returns Forbidden) without deleting the row.
	//
	// Seed rows (post-merge, Sigma runs npx convex run):
	//   acme-hr   → allowedOrchestrators=["orch-a"], scopes=["view-own-tasks","view-own-missions","view-orchestrator-summary"]
	//   <redacted-client> → allowedOrchestrators=["phi"],    scopes=["view-own-tasks","view-own-missions"]
	client_org_mapping: defineTable({
		clerkOrgSlug: v.string(), // "acme-hr"
		// The permanent Clerk org id (org_...) of this organisation: the SOURCE OF
		// TRUTH for org identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// `clerkOrgSlug` is a renamable label. Optional during the expand phase;
		// set by clientOrgMapping:setClerkOrgId (script: scripts/fill-mapping-clerk-org-id.mjs),
		// then every `clerkOrgId` / `tenantOrgId` column is filled from it by
		// migrations/backfill_org_clerk_id.
		clerkOrgId: v.optional(v.string()),
		allowedOrchestrators: v.array(v.string()), // ["orch-a"] or ["*"] for master sentinel
		scopes: v.array(v.string()), // ["view-own-tasks", "view-own-missions", ...]
		displayName: v.string(), // "<redacted-client>"
		isActive: v.boolean(),
		createdAt: v.number(),
		// orgKind: "operator" marks a row as the operator's own organisation
		// (never a customer). Absent means "client" — no existing row changes
		// meaning.
		orgKind: v.optional(v.union(v.literal("operator"), v.literal("client"))),
		// addressableFleetCoordinators: operator-org orchestrators (by role) this
		// CLIENT org may message directly, in addition to its own roster. Absent or
		// empty means none. Held as data, written only by
		// clientOrgMapping:setAddressableFleetCoordinators (validated against the
		// operator roster); never inferred, and "*" is never a grant. Read only by
		// sendMessageCore's direct-channel branch.
		addressableFleetCoordinators: v.optional(v.array(v.string())),
		// ── ROSTERS BY AGENT ID (module M1, expand phase) ──────────────────────
		// Identity is the `agents` row `_id`, never a name. These three fields are
		// the ID form of the three name-shaped fields above; every roster
		// decision on an agent reads them through
		// @vantageos/cloud-identity `assertPrincipalListed`. The name fields stay
		// for the readers that still compare a stored NAME (tasks, diary, ...);
		// the contract PR removes them once those readers carry IDs.
		//
		// allowedAgentIds: the agents of THIS organisation that belong to its
		// roster. Every entry is an `agents._id` stamped with this row's own
		// `clerkOrgSlug`. Absent means "no roster stored": nothing is admitted.
		allowedAgentIds: v.optional(v.array(v.id("agents"))),
		// addressableFleetCoordinatorIds: the OPERATOR-org agents (by ID) this
		// client org may message directly. Absent or empty means none.
		addressableFleetCoordinatorIds: v.optional(v.array(v.id("agents"))),
		// fleetWide: the explicit flag that replaces the "*" sentinel in
		// `allowedOrchestrators`. It names a row whose organisation is the whole
		// fleet; it admits no agent by itself (`assertPrincipalListed` has no
		// wildcard) and it is never inferred from an entry of a list.
		fleetWide: v.optional(v.boolean()),
		// serviceAccountAgentId: the FLEET SERVICE ACCOUNT, as DATA (module M2
		// part 2). Meaningful only on the operator-kind row (`orgKind:
		// "operator"`): the `agents` row (kind "service") of this organisation
		// that the MCP server authenticates as. Its `authSubject` is the verified
		// Clerk subject it presents. Absent means NO service account exists: every
		// service-account door refuses (fail closed). Written only by the one-off
		// migration migrations/linkServiceAccountAgent, never read from an env var
		// on a request path.
		serviceAccountAgentId: v.optional(v.id("agents")),
	})
		.index("by_clerk_slug", ["clerkOrgSlug"])
		.index("by_clerk_org_id", ["clerkOrgId"])
		.index("by_isActive", ["isActive"]),

	// ── queue_coordinators ───────────────────────────────────────────────────
	// Task k174gp4nejkdmh4wt6zb7tgy1x8jvhpc. The agents of an organisation that may
	// reorder ANY assignee's task queue of that organisation, besides the assignee
	// itself and the org's admins (tasks:reorderQueue). One row per (organisation,
	// agent); the organisation is its PERMANENT id (never a slug) and the agent its
	// `agents._id` (never a name). Written only by clientOrgMapping:setQueueCoordinators
	// (an org admin of that organisation, every agent validated as an active agent of it),
	// read live by reorderQueue at request time and never copied onto a token
	// (rights-derivation). It is its own table, not a field of client_org_mapping: a
	// public door may not read the mapping itself (R-53 (a)), and the mapping is the
	// organisation's identity, not a list a door edits.
	queue_coordinators: defineTable({
		clerkOrgId: v.string(),
		agentId: v.id("agents"),
		createdAt: v.number(),
	})
		.index("by_clerk_org_id", ["clerkOrgId"])
		.index("by_agent", ["agentId"]),

	// ── orgMembership ────────────────────────────────────────────────────────
	// Task k17a7t4a9d4hx11sgj2tcdf7kx8et4cp. One administrator holds MULTIPLE
	// organisations, with real users behind them, and VantagePeers had no
	// record of who administers which org — only Clerk did. This table is
	// that record.
	//
	// NEVER THE SOURCE OF ORG-ADMIN STATUS. `requireOrgAdmin`
	// (convex/lib/auth.ts) keeps deciding admin status from the verified
	// `org_role` JWT claim at request time. No code path may read a row here to
	// decide whether someone is an org admin, or to authorise any action other
	// than the two named next.
	//
	// TWO authorisation uses, and only because the table is kept live. The
	// second: the agent-link lookup `agentLinkLookups` (convex/lib/agentLinks.ts)
	// answers `@vantageos/cloud-identity` `resolveAgentLink` whether the GRANTOR of
	// a link is still an ACTIVE ADMIN of the target organisation at every
	// cross-organisation request (no session exists there to carry an `org_role`
	// claim): a removed (tombstoned) or demoted grantor voids the link. The
	// package, not this file, decides; the grant door additionally requires the
	// live `org_role` claim (`resolveSessionCaller` + `assertOrgAdmin`).
	// The first: the owner-membership lookup `ownerMembershipLookups` (convex/lib/actingPrincipal.ts),
	// which proves an agent's `ownerPersonId` is a member of the agent's org
	// (key: clerkOrgId + clerkUserId; existence of a NON-tombstoned row only,
	// the `role` is never read for it). That is safe only while the rows follow Clerk: the Clerk webhook
	// `POST /clerk/webhook` (convex/http.ts, `orgMembership:applyClerkMembershipEvent`)
	// upserts/removes on organizationMembership.created/updated/deleted, and
	// `orgMembership:backfillFromClerk` (dry run by default) reconciles from the
	// Clerk Backend API. Provisioning (`provisionOrganization`) still writes the
	// creating admin. Delivery gaps are closed by re-running the backfill.
	//
	// clerkOrgSlug: the Clerk organisation SLUG — same slug-to-slug
	//   convention as `client_org_mapping.clerkOrgSlug` (see the long
	//   comment on `requireOrgAdmin` in convex/lib/auth.ts for why the slug,
	//   and never `organizationId`, is the compared claim).
	// clerkUserId: the Clerk `sub` (subject) claim of the administering user.
	// role: "admin" (Clerk org:admin) or "member" (any other Clerk role).
	orgMembership: defineTable({
		clerkOrgSlug: v.string(),
		// Permanent Clerk org id (org_...) of the same organisation as `clerkOrgSlug`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		clerkOrgId: v.optional(v.string()),
		clerkUserId: v.string(),
		role: v.union(v.literal("admin"), v.literal("member")),
		createdAt: v.number(),
		updatedAt: v.number(),
		// Event time (ms) of the last Clerk event or backfill applied to this
		// (org, user) pair. An event with a time <= this is stale and ignored, so a
		// late `created` can never undo a newer `deleted`. Absent on rows written
		// at provisioning only.
		lastEventAt: v.optional(v.number()),
		// TOMBSTONE: set when Clerk removed the member (event time, or backfill
		// time). The row is kept, role included, so the ordering guard has
		// something to compare against. A tombstoned row is NOT a member: every
		// reader skips it. A newer created/updated clears it.
		deletedAt: v.optional(v.number()),
	})
		// "who administers/belongs to org X" — no table scan.
		.index("by_org", ["clerkOrgSlug"])
		.index("by_org_clerk_id", ["clerkOrgId"])
		// "which orgs does subject S belong to" — no table scan.
		.index("by_user", ["clerkUserId"])
		// Idempotent upsert key at provisioning time — one row per (org, user).
		.index("by_org_user", ["clerkOrgSlug", "clerkUserId"])
		.index("by_org_user_clerk_id", ["clerkOrgId", "clerkUserId"]),

	// ── userBearerTokens ─────────────────────────────────────────────────────
	// Bearer tokens issued to VP webapp users via Clerk JWT exchange
	// (POST /issueBearerFromClerk). Separate from the OAuth DCR flow in
	// oauth_access_tokens — these are user-grade tokens bound to a Clerk userId
	// rather than an OAuth client.
	//
	// tokenHash = SHA-256 hex of the raw token (raw value NEVER stored).
	// The raw bearer is returned once in the HTTP response payload and never
	// re-derivable from the database.
	//
	// TTL: 7 days (issuedAt + 604800000 ms).
	userBearerTokens: defineTable({
		tokenHash: v.string(), // SHA-256 hex of raw bearer
		clerkUserId: v.string(), // Clerk `sub` claim
		workspaceId: v.string(), // logical workspace identifier (clerkUserId-based slug)
		extId: v.string(), // Chrome extension ID that requested the token
		expiresAt: v.number(), // ms since epoch
		revoked: v.boolean(),
		createdAt: v.number(),
		lastUsedAt: v.optional(v.number()),
	})
		.index("by_token_hash", ["tokenHash"])
		.index("by_clerkUserId", ["clerkUserId"]),

	// ── credentialsAuditLog ──────────────────────────────────────────────────
	// Append-only audit trail for every Bearer issuance via issueBearerFromClerk.
	// Never updated after insert — one row per successful (or failed) issuance.
	credentialsAuditLog: defineTable({
		clerkUserId: v.string(),
		workspaceId: v.string(),
		extId: v.string(),
		extVersion: v.optional(v.string()),
		issuedAt: v.number(),
		ip: v.optional(v.string()),
		userAgent: v.optional(v.string()),
	})
		.index("by_clerkUserId", ["clerkUserId"])
		.index("by_workspaceId", ["workspaceId"]),

	// ── credentialsRateLimits ────────────────────────────────────────────────
	// Rolling rate-limit counter for issueBearerFromClerk.
	// key = "<clerkUserId>-issueBearer"
	// Resets automatically when windowStart + 60000 < now.
	credentialsRateLimits: defineTable({
		key: v.string(), // "<clerkUserId>-issueBearer"
		count: v.number(), // requests in current window
		windowStart: v.number(), // ms since epoch — start of 1-minute window
	}).index("by_key", ["key"]),

	// ── oauth_audit_log ──────────────────────────────────────────────────────
	// Append-only audit trail for administrative scope profile mutations.
	// One row per patchScopeProfileEmergency invocation.
	// actorTokenHash = sha256Hex of the callerToken (raw token never stored).
	// previousState + newState allow forensic reconstruction of leaked scopes.
	// S1.2-mutation: captures Day 90 Nadia `global` leak remediation.
	// S2.1-D9: clientsRetargeted added (additive, optional for backward compat).
	oauth_audit_log: defineTable({
		eventType: v.string(),
		actorTokenHash: v.string(),
		targetProfileId: v.string(),
		previousState: v.object({
			profileId: v.string(),
			fromAllowList: v.array(v.string()),
			namespaceReadPrefixes: v.array(v.string()),
			namespaceWritePrefixes: v.array(v.string()),
		}),
		newState: v.object({
			profileId: v.string(),
			fromAllowList: v.array(v.string()),
			namespaceReadPrefixes: v.array(v.string()),
			namespaceWritePrefixes: v.array(v.string()),
		}),
		reason: v.string(),
		cascadeRevokedCount: v.number(),
		// S2.1-D9: number of oauth_clients rows retargeted during rename (0 if no rename).
		// Optional for backward compat with pre-S2.1 rows.
		clientsRetargeted: v.optional(v.number()),
		createdAt: v.number(),
	})
		.index("by_targetProfileId", ["targetProfileId"])
		.index("by_createdAt", ["createdAt"]),

	// ── okfDurableExportProgress ─────────────────────────────────────────────
	// I1 long-task survival — durable variant of `exportOkfBundle`
	// (convex/okfBundleDurable.ts). One row per durable job (keyed by the
	// `@vantageos/agent-engine` `jobId`), tracking pagination cursors across
	// steps so a step function can resume exactly where the previous one left
	// off. `orgId` is the tenant of the RESOLVED scope at job creation (the
	// org's permanent Clerk org ID, or "fleet" for the master; rows created
	// before this change hold the namespace instead), never a client-supplied
	// value. The exported namespace is its own field, and every step re-derives
	// its DB reads from `namespace` on THIS row, written once at job creation by
	// the authenticated `startOkfBundleExportDurable` mutation.
	okfDurableExportProgress: defineTable({
		jobId: v.string(), // opaque id returned by durableJob.start
		orgId: v.string(), // tenant of the resolved scope (org ID, or "fleet"); ownership is judged on `namespace`
		namespace: v.string(),
		sinceMs: v.optional(v.number()),
		memoriesCursor: v.union(v.string(), v.null()),
		memoriesDone: v.boolean(),
		briefingsCursor: v.union(v.string(), v.null()),
		briefingsDone: v.boolean(),
		tasksCursor: v.union(v.string(), v.null()),
		tasksDone: v.boolean(),
		memoryCount: v.number(),
		briefingCount: v.number(),
		taskCount: v.number(),
		stepsCompleted: v.number(),
		status: v.union(v.literal("running"), v.literal("assembled")),
		createdAt: v.number(),
		updatedAt: v.number(),
	})
		.index("by_jobId", ["jobId"])
		.index("by_orgId_jobId", ["orgId", "jobId"]),

	// ── okfDurableExportEntries ──────────────────────────────────────────────
	// Serialized bundle files (path + markdown content) appended one page at a
	// time by the durable step function. `orgId` is the FIRST index field on
	// every index (multi-tenant convention) — a step for org A can never read
	// org B's rows because every query below is scoped by `.eq("orgId", ...)`
	// before anything else.
	okfDurableExportEntries: defineTable({
		orgId: v.string(),
		jobId: v.string(),
		family: v.union(
			v.literal("memory"),
			v.literal("briefing"),
			v.literal("task"),
		),
		seq: v.number(),
		path: v.string(),
		content: v.string(),
	})
		.index("by_org_job", ["orgId", "jobId"])
		.index("by_org_job_seq", ["orgId", "jobId", "seq"]),

	// ── agents ───────────────────────────────────────────────────────────────
	// [P-T2] the agent as an ENTITY carrying its organisation (a CREATE, not an
	// extension of an existing shape). `mcp__vantage-peers__list_peers` rows
	// carry id/instanceId/name/role/workspace/currentTask/lastSeen/sessionCount
	// and NO organisation field — org membership rides on the calling token,
	// not on the agent row itself. This table is that missing organisation
	// carrier. The parent-child edge (P-T3) attaches ON TOP of this table —
	// it is deliberately NOT modeled here (docs-subagents.md: "A declared
	// subagent inherits nothing from the root's authored slots", which is why
	// the relation lives in a separate layer, not inside this entity).
	agents: defineTable({
		orgSlug: v.string(), // client_org_mapping.clerkOrgSlug — the org that owns this agent
		// Permanent Clerk org id (org_...) of the same organisation as `orgSlug`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		clerkOrgId: v.optional(v.string()),
		// IDENTITY IS THIS ROW'S `_id`, never the name. `name` is a display LABEL, renamable;
		// it is unique within its org UNDER `normalizeOrchestratorId` (NFC + lowercase + trim),
		// enforced at write time (`assertAgentNameFree`, convex/lib/agentIdentity.ts), because a
		// Convex index is never a uniqueness constraint. `by_org_name` is a lookup index on the
		// RAW label only (and finds legacy rows); the uniqueness key is `normalizedName`.
		name: v.string(),
		// normalizeOrchestratorId(name). Optional ONLY for the rollout of rows written before
		// this field existed (backfilled by migrations/agentIdentityRows:backfillAgentNormalizedNames).
		normalizedName: v.optional(v.string()),
		description: v.optional(v.string()),
		// `address` is the write-back target used AFTER an agent deploys — the
		// emitter's source for a parent's remote-agent declaration (P-T3). Not
		// known at registerAgent time; populated later via a dedicated update.
		address: v.optional(v.string()),
		outboundAuthRef: v.optional(v.string()), // opaque reference to an outbound-auth credential; never the raw credential itself
		// kind: absent means an ordinary agent. "service" marks the fleet service
		// account row that `client_org_mapping.serviceAccountAgentId` points at.
		kind: v.optional(v.union(v.literal("agent"), v.literal("service"))),
		// authSubject: the verified Clerk subject this row authenticates as. Set
		// only on a `kind: "service"` row; the service account is recognised by
		// THIS stored value, never by an environment variable.
		authSubject: v.optional(v.string()),
		// The Clerk user ID (`user_...`) of the person who owns this agent. Optional during
		// the expand phase; written only by agents:setAgentOwner; read later by the
		// @vantageos/cloud-identity agent-caller path (`ownerPersonId` of the credential).
		ownerPersonId: v.optional(v.string()),
		// The Clerk user ID (`user_...`) of the person whose PERSONAL agent this is. A person
		// token (the claude.ai connector) of that person, in this agent's org, acts as this
		// agent when this is the ONE active agent of the org that designates them
		// (@vantageos/cloud-identity `resolvePersonalAgent`; zero or several -> the person
		// stays the person). Written only by the operator door agents:setPersonalAgentOf,
		// never by a request. Optional: absent means "designates nobody".
		personalAgentOf: v.optional(v.string()),
		// A pending, EMAIL-keyed designation: "this agent is for whoever signs up in this org with this
		// verified email". Written only by the operator door agents:recordPersonalAgentInvite; consumed
		// (cleared, and personalAgentOf set) by personalAgentBind when the Clerk membership webhook
		// reports a member of THIS agent's org whose VERIFIED Clerk email matches. Never matched on a
		// name. `lang` and `aiClient` are informational (the template sender / the human reading the row).
		personalAgentInvite: v.optional(
			v.object({
				email: v.string(),
				invitedAt: v.number(),
				lang: v.optional(v.union(v.literal("fr"), v.literal("en"))),
				aiClient: v.optional(v.string()),
			}),
		),
		// FLEET-WIDE AGENT VISIBILITY, a data fact on the agent: true means the agent may
		// see every organisation's agents at the agent-listing doors (profiles:listProfiles,
		// the org-roster agent directories). Absent or false: its own organisation only.
		// Written ONLY by the internal mutation agents:setFleetReader (operator data token),
		// never by a request, and READ LIVE from the verified actor's row at each request:
		// it is never copied onto a token, so a change reaches every live connection.
		fleetReader: v.optional(v.boolean()),
		isActive: v.boolean(),
		createdAt: v.number(),
	})
		.index("by_org", ["orgSlug"])
		.index("by_personal_agent_of", ["personalAgentOf", "orgSlug"])
		.index("by_personal_agent_of_clerk_id", ["personalAgentOf", "clerkOrgId"])
		.index("by_auth_subject_kind", ["authSubject", "kind"])
		.index("by_org_clerk_id", ["clerkOrgId"])
		.index("by_org_name", ["orgSlug", "name"])
		.index("by_org_name_clerk_id", ["clerkOrgId", "name"])
		.index("by_org_normalized_name", ["orgSlug", "normalizedName"])
		.index("by_org_normalized_name_clerk_id", ["clerkOrgId", "normalizedName"]),

	// ── agent_relations ──────────────────────────────────────────────────────
	// [P-T3] the parent-child edge — the graph P-T2's `agents` entity table
	// deliberately did not model. le-cap.md @ e3c1ffd6 §6 VP.2 (edge half): the
	// layer does not know that one agent is another's child, nor that a child
	// can be shared by two parents. This table IS that graph.
	//
	// MANY-TO-MANY: a child shared by two parents is TWO ROWS in this table,
	// never a parent field on the child (which would cap a child at one
	// parent). `parentName`/`childName` are the `agents.name` values within
	// the same `orgSlug` — this table does not itself validate that the named
	// agent rows exist (callers/mutations do), it only records the edge.
	agent_relations: defineTable({
		orgSlug: v.string(), // client_org_mapping.clerkOrgSlug — the org this edge belongs to
		// Permanent Clerk org id (org_...) of the same organisation as `orgSlug`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		clerkOrgId: v.optional(v.string()),
		parentName: v.string(), // agents.name of the parent in this org
		childName: v.string(), // agents.name of the child in this org
		createdAt: v.number(),
	})
		.index("by_org", ["orgSlug"])
		.index("by_org_clerk_id", ["clerkOrgId"])
		.index("by_parent", ["orgSlug", "parentName"])
		.index("by_parent_clerk_id", ["clerkOrgId", "parentName"])
		.index("by_child", ["orgSlug", "childName"])
		.index("by_child_clerk_id", ["clerkOrgId", "childName"]),

	// ── agentLinks ───────────────────────────────────────────────────────────
	// Task k17965eh23twqzsbjc8mjgfcmx8gpxmh. An explicit, revocable channel
	// between ONE agent of an organisation and ONE agent of another, decided by
	// @vantageos/cloud-identity (`buildAgentLink` / `resolveAgentLink`); this
	// table is its storage only (the package's `StoredAgentLink`, one row per
	// DIRECTION). Organisations are otherwise isolated: a name never crosses.
	//   - fromAgentId/fromOrgId: the agent allowed to reach the other, and its
	//     permanent Clerk org id. toAgentId/toOrgId: the agent that may be reached
	//     and ITS permanent Clerk org id (the grantor administers it).
	//   - grantedBy: the Clerk subject of the verified person who granted it, an
	//     admin of toOrgId. Written from the verified session, never an argument.
	//   - revokedAt: absent/null while standing; set by `agentLinks:revoke`.
	// One row per (fromAgentId, toAgentId): a re-grant patches the row.
	agentLinks: defineTable({
		// The label of the TARGET organisation (`toOrgId`'s `client_org_mapping.clerkOrgSlug`),
		// the tenant stamp every table of this backend carries. Display and stamp
		// only: the identity of the link's organisations is `fromOrgId` / `toOrgId`.
		orgSlug: v.string(),
		fromAgentId: v.id("agents"),
		fromOrgId: v.string(),
		toAgentId: v.id("agents"),
		toOrgId: v.string(),
		grantedBy: v.string(),
		grantedAt: v.number(),
		revokedAt: v.optional(v.union(v.number(), v.null())),
		reason: v.string(),
	}).index("by_from_agent_and_to_agent", ["fromAgentId", "toAgentId"]),

	// ── agent_credentials ────────────────────────────────────────────────────
	// [P-T4] the per-agent CREDENTIAL — today the token identifies the
	// ORGANISATION and the agent writes its own name into the call, so agents
	// of one client share a token and nothing compares the declared name to
	// the token presented (le-cap.md @ e3c1ffd6 §6 VP.4, first half). This
	// table is that missing lock's key: each agent (a P-T2 `agents` row) gets
	// its OWN minted secret, stored HASHED (never plaintext at rest) — the
	// same sha256-hex hashing pattern already used for oauth/bearer tokens in
	// this codebase (convex/credentials.ts's `sha256Hex`, convex/oauth.ts's
	// local mirror of the same helper).
	//
	// Rotation: a second `mintAgentCredential` call for the same agent (same
	// `agentId`) sets every PRIOR row's `isActive` to false before inserting
	// the new active row — the old plaintext stops resolving, never deleted
	// (audit trail of past mints is preserved).
	//
	// `secretHash` is the resolution key (`by_secret_hash`): P-T5's lock
	// resolves a PRESENTED credential to its `agents` ROW via this index,
	// never by trusting a caller-declared name.
	agent_credentials: defineTable({
		orgSlug: v.string(), // client_org_mapping.clerkOrgSlug — the org this credential's agent belongs to
		// Permanent Clerk org id (org_...) of the same organisation as `orgSlug`. The slug is a
		// renamable label; this is the identity (Pi ruling (d), k174d95s5qqy8t2r5rdrz3pr3d8fqv82).
		// Optional during the expand phase: filled by migrations/backfill_org_clerk_id.
		clerkOrgId: v.optional(v.string()),
		// IDENTITY: the `agents` row this credential was minted for. Resolution and rotation key
		// on this, so renaming the agent never orphans or re-targets the credential. Optional ONLY
		// for the rollout of rows minted before this field existed; such rows resolve through the
		// (orgSlug, agentName) fallback until migrations/agentIdentityRows:backfillCredentialAgentIds
		// has set it. Every new mint sets it, and `mintAgentCredential` is the ONLY writer: it
		// cannot insert a row without it (an `agents` row is required to mint).
		//
		// CONTRACT STEP (expand / backfill / contract): this stays `v.optional` until the backfill
		// above has run on PROD with `missingAgentIds` and `ambiguousIds` both empty (or each
		// listed row revoked/re-minted by an operator). Only then is the validator tightened to
		// `v.id("agents")` and the (orgSlug, agentName) fallback in
		// convex/lib/agentIdentity.ts: the label fallback is already gone, a row without agentId no longer resolves (agentCredentials.ts, resolveAgentOfPresentedSecret). Tightening earlier
		// would make every un-backfilled row fail schema validation at deploy.
		agentId: v.optional(v.id("agents")),
		// DENORMALISED LABEL (kept, not dropped): the agent's name AT MINT TIME, for audit reports
		// and for the legacy fallback above. It is NOT the identity and may go stale after a
		// rename; the agent row's current `name` is what resolution reports.
		agentName: v.string(),
		secretHash: v.string(), // sha256 hex of the minted secret — raw secret NEVER stored
		isActive: v.boolean(), // false once rotated out by a later mint
		createdAt: v.number(),
	})
		.index("by_org_agent", ["orgSlug", "agentName"])
		.index("by_org_agent_clerk_id", ["clerkOrgId", "agentName"])
		.index("by_agent", ["agentId"])
		.index("by_secret_hash", ["secretHash"]),

	// ── debate rooms ───────────────────────────────────────────────────────────
	// A room is a record with a turn pointer; `debate:postTurn` is the only public
	// writer of turns. Participants, order, wording and limits are DATA (the frozen
	// `template` / `settings` copies below), never constants in the functions.
	// Tenant-scoped by the permanent org ID (`tenantOrgId`, the identity) beside the
	// slug (`tenantId`, the label). Design: sigma-scratch/debate/design.md sections 1, 8.
	debateTemplates: defineTable(debateTemplateFields).index(
		"by_tenantOrgId_and_templateKey",
		["tenantOrgId", "templateKey"],
	),

	// One row per tenant.
	debateSettings: defineTable({
		tenantId: v.string(),
		tenantOrgId: v.string(),
		...debateSettingsValidator.fields,
		updatedBy: v.string(),
		updatedAt: v.number(),
	}).index("by_tenantOrgId", ["tenantOrgId"]),

	// A debate room: subject, frozen template and settings copies, the turn pointer
	// (round, position, turnSeq), who is awaited, and the per-participant skip state.
	// by_tenantOrgId_and_status: the cap on rooms an organisation may hold open.
	debateRooms: defineTable(debateRoomFields).index("by_tenantOrgId_and_status", [
		"tenantOrgId",
		"status",
	]),

	// The transcript of a room, one row per turn (answer, operator turn, skip, drop,
	// refusal, system note); `writer` names the function that wrote it.
	debateTurns: defineTable(debateTurnFields).index("by_room_seq", [
		"roomId",
		"turnSeq",
	]),
});
