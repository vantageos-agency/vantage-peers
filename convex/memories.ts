import type { OrderedQuery } from "convex/server";
import type { DataModel } from "./_generated/dataModel";
import { hasFleetRead } from "@vantageos/cloud-identity";
import { v, ConvexError } from "convex/values";
import { internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { mutation, query } from "./lib/functions";
import { internal } from "./_generated/api";
import { memoryTypeValidator, creatorValidator, relationTypeValidator, severityValidator } from "./schema";
import { requireId } from "./lib/ids";
import { isMcpBoundMaster, requireResolvedCaller, verifiedActorValidator, withOrgScope, type OrgScope } from "./lib/auth";
import { requireFleetDoor } from "./lib/fleetStanding";
import { ERASE_COVERED, assertMayErase, collectMemoryChain, memoryChainMayErase, resolveEraseCaller } from "./lib/eraseRow";
import { resolveVerifiedPerson, verifiedPersonValidator } from "./lib/personPrincipal";
import { liveOrNull } from "./lib/retired";
import {
  memoryAuthorIdOf,
  memoryAuthorOf,
  memoryStampForWrite,
  memoryVisibleToScope,
  teamLabelOfNamespace,
} from "./lib/memoryTenant";
import {
  isMemoryNamespaceAllowed,
  memoryWritableRootsText,
  seatAgentIdOf,
} from "./lib/seatNamespace";
import type { Doc, Id } from "./_generated/dataModel";

// sha256 hex digest of a UTF-8 string — mirrors okfContentHash in
// okfBundleNode.ts (node:crypto is only available in "use node" actions;
// this file's functions run in the default V8 runtime, so SubtleCrypto is
// used instead). Same local-copy convention as convex/lib/agentIdentity.ts
// and convex/lib/license.ts — each call site keeps its own copy rather than
// importing across unrelated modules.
async function sha256Hex(input: string): Promise<string> {
  const encoded = new TextEncoder().encode(input);
  const hashBuffer = await crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// expireMemoriesByTtl scans candidate rows with a ttl set; this is a bounded
// cron batch size, not an expected total-row count, so 500 is a safe ceiling
// for a per-run cleanup pass.
const TTL_EXPIRY_SCAN_CAP = 500;

// ─────────────────────────────────────────────────────────────────────────────
// Org-scope namespace enforcement (Fail-closed multi-tenant fix,
// task k176d9q9h6b33e8y1qgwnnx2x18aa40s).
//
// Master scope (no identity with legacy opt-in, or identity with no Clerk org)
// retains unrestricted access — preserves Alpha/internal behaviour unchanged.
// A Clerk-org-scoped caller may only read namespaces under its own
// "team/<orgSlug>" prefix; anything else is denied (never leaked cross-tenant).
//
// Module M10a (memories by ID scope): the namespace says where a row is filed,
// never whose it is. A row belongs to an organisation by its permanent Clerk org
// ID (`memories.clerkOrgId`), judged by @vantageos/cloud-identity `sameOrg`
// (convex/lib/memoryTenant.ts); the slug in `team/<slug>` only NARROWS where a
// member may write. A member's `createdBy` is the verified caller
// ("user:<subject>"): a claimed different author is refused. Only the
// MCP-bound master (the service account) supplies `createdBy` for the seat it
// authenticated.
// ─────────────────────────────────────────────────────────────────────────────

// The single implementation lives in lib/auth.ts (the OKF export/import gate
// delegates to it; memories.ts cannot be imported from lib/auth.ts without a
// cycle). Re-exported here so existing importers keep working.
export { isNamespaceAllowedForScope } from "./lib/auth";
import {
  resolveVerifiedOrgScope,
  verifiedOrgValidator,
} from "./lib/verifiedOrg";

// ─────────────────────────────────────────────────────────────────────────────
// storeMemory
// Creates a memory row, schedules RAG embedding via internal action.
// If the memory has an "updates" relation, marks target(s) as isLatest=false
// and removes their RAG entries so they no longer appear in search.
// ─────────────────────────────────────────────────────────────────────────────

export const storeMemory = mutation({
  args: {
    namespace: v.string(),
    // The agent the MCP transport verified, by its agents-row ID (convex/lib/seatNamespace.ts):
    // the only key to `orchestrator/<its own agent ID>` for a seat acting for its org.
    verifiedActor: v.optional(verifiedActorValidator),
    // A PERSON signed in through the MCP OAuth flow with no agent (claude.ai,
    // ChatGPT), acting in its own name: the bearer hash only, believed from the
    // service account only; the person's scope is rebuilt from its token row
    // (convex/lib/personPrincipal.ts). Task k177e8dyrnykk3c56yf2b0pgfs8hhz06.
    verifiedPerson: v.optional(verifiedPersonValidator),
    type: memoryTypeValidator,
    content: v.string(),
    // Absent for a person (the MCP forwards none): the verified caller is the
    // author. The service account names the seat it authenticated.
    createdBy: v.optional(creatorValidator),
    // Optional: defaults to [] server-side if omitted (fixes #262)
    relations: v.optional(
      v.array(
        v.object({
          targetId: v.id("memories"),
          type: relationTypeValidator,
        }),
      ),
    ),
    isLatest: v.optional(v.boolean()),
    ttl: v.optional(v.string()),
    episode: v.optional(
      v.object({
        context: v.string(),
        goal: v.string(),
        action: v.string(),
        outcome: v.string(),
        insight: v.string(),
        severity: severityValidator,
      }),
    ),
  },
  returns: v.id("memories"),
  handler: async (ctx, args) => {
  	// write-contract: MCP-transport-only — issued via mcp-server client.mutation("memories:storeMemory", …) at mcp-server/src/tools.ts:2015 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
    // Fail-closed multi-tenant fix (defect class: authority attached
    // to an anonymously-registered object — see
    // .claude/rules/authority-attached-to-anonymous-object.md). storeMemory
    // used to write with NO identity/scope check at all; a direct call to
    // the public Convex deployment could write into (and, via an "updates"
    // relation, supersede) any org's namespace. withOrgScope is called
    // WITHOUT allowNoIdentityMaster — the MCP server always presents a real
    // Clerk identity (the caller's own org JWT or its service-account
    // token; see mcp-server/src/authenticatedConvexClient.ts), so the
    // fail-closed default here never breaks that live path.
    // A person carried as verifiedPerson replaces the transport scope with its
    // own (non-master, no service transport), so the author below is the
    // verified "user:<subject>" and the stamp is the person's own org ID; absent,
    // the scope is the transport's, byte-unchanged.
    const scope = await resolveVerifiedPerson(
      ctx,
      await withOrgScope(ctx),
      args.verifiedPerson,
      {
        door: "memories:storeMemory",
        ...(args.createdBy !== undefined ? { assertedName: args.createdBy } : {}),
        agentProof: args.verifiedActor !== undefined,
      },
    );
    // Namespace ownership is the ONE decision of convex/lib/teamNamespace.ts (the
    // episode doors call it too): `team/<its org ID>`, or the legacy label alias of
    // the same verified org.
    const ownAgent = await seatAgentIdOf(ctx, scope, args.verifiedActor, {
      namespace: args.namespace,
      door: "memories:storeMemory",
    });
    if (!isMemoryNamespaceAllowed(scope, args.namespace, ownAgent)) {
      throw new ConvexError(
        `RBAC_DENIED: caller may not write to namespace "${args.namespace}" — ${JSON.stringify({ orgSlug: scope.orgSlug })}. ${memoryWritableRootsText(scope, ownAgent)}`,
      );
    }
    // AUTHOR + TENANT STAMP (convex/lib/memoryTenant.ts, shared with the episode
    // doors). The MCP-bound master names the author of the seat it authenticated;
    // any other caller is a person, recorded as its verified subject, and a claimed
    // author that is anyone else is refused before anything is written. A member's
    // row carries its permanent org ID; the master's the ID the namespace names.
    const masterSupplies = isMcpBoundMaster(scope) || scope.serviceTransport === true;
    const createdBy = memoryAuthorOf(
      scope,
      args.createdBy,
      "memories:storeMemory",
      masterSupplies,
    );
    // The author BY ID (the erase rule reads it): the verified agent, or the verified person.
    const createdById = memoryAuthorIdOf(createdBy, ownAgent, masterSupplies);
    const clerkOrgId = await memoryStampForWrite(
      ctx,
      scope,
      args.namespace,
      "memories:storeMemory",
    );

    const now = Date.now();
    const relations = args.relations ?? [];

    // Validate every "updates" relation's TARGET namespace against the
    // caller's scope BEFORE any write happens — a caller may not supersede
    // a memory it could not itself write. Targets are fetched once here and
    // reused below so a missing/renamed target is only ever read twice
    // (this validation pass + the RAG-scheduling read), matching the
    // pre-existing read count for the not-found case.
    const updateTargets = new Map<string, Doc<"memories"> | null>();
    for (const relation of relations) {
      if (relation.type === "updates") {
        const target = await ctx.db.get(relation.targetId);
        updateTargets.set(relation.targetId, target);
        if (target !== null && !memoryVisibleToScope(scope, target)) {
          throw new ConvexError(
            `RBAC_DENIED: caller may not update memory ${relation.targetId} — ${JSON.stringify({ orgSlug: scope.orgSlug, reason: "memory-not-in-caller-org" })}`,
          );
        }
      }
    }

    // 1. Create the memory row
    const memoryId = await ctx.db.insert("memories", {
      namespace: args.namespace,
      type: args.type,
      content: args.content,
      createdBy,
      ...(createdById === undefined ? {} : { createdById }),
      relations,
      isLatest: true,
      ttl: args.ttl,
      episode: args.episode,
      ...(clerkOrgId === undefined ? {} : { clerkOrgId }),
      createdAt: now,
      updatedAt: now,
    });

    // 2. Handle "updates" relations — supersede target memories
    // Re-add the RAG entry with isLatest="false" so it no longer appears in
    // searches filtered to isLatest="true".
    for (const relation of relations) {
      if (relation.type === "updates") {
        const target = updateTargets.get(relation.targetId) ?? null;
        if (target !== null) {
          await ctx.db.patch(relation.targetId, {
            isLatest: false,
            updatedAt: now,
          });

          // Schedule async RAG filter update for the superseded memory
          await ctx.scheduler.runAfter(0, internal.ragSync.markRagEntrySuperseded, {
            memoryId: relation.targetId,
            content: target.content,
            namespace: target.namespace,
            type: target.type,
          });
        }
      }
    }

    // 3. Schedule async RAG embedding + indexing for the new memory
    await ctx.scheduler.runAfter(0, internal.ragSync.addRagEntry, {
      memoryId,
      content: args.content,
      namespace: args.namespace,
      type: args.type,
    });

    return memoryId;
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// getMemory — fetch single memory by ID
// ─────────────────────────────────────────────────────────────────────────────

export const getMemory = query({
  args: {
    memoryId: v.string(),
    // The organisation the MCP transport VERIFIED for a bearer that reaches
    // Convex as the fleet service account. Believed from the service account
    // only; the namespace gate below then runs under that org's member scope,
    // so a foreign memory is never returned to the MCP process
    // (convex/lib/verifiedOrg.ts).
    verifiedOrg: v.optional(verifiedOrgValidator),
  },
  returns: v.union(
    v.object({
      _id: v.id("memories"),
      _creationTime: v.number(),
      namespace: v.string(),
      type: memoryTypeValidator,
      content: v.string(),
      createdBy: creatorValidator,
      createdById: v.optional(v.string()),
      instanceId: v.optional(v.string()),
      relations: v.array(
        v.object({
          targetId: v.id("memories"),
          type: relationTypeValidator,
        }),
      ),
      isLatest: v.boolean(),
      ttl: v.optional(v.string()),
      episode: v.optional(
        v.object({
          context: v.string(),
          goal: v.string(),
          action: v.string(),
          outcome: v.string(),
          insight: v.string(),
          severity: severityValidator,
        }),
      ),
      createdAt: v.number(),
      updatedAt: v.number(),
      // R-18 import idempotency key; only OKF-imported rows carry it.
      contentHash: v.optional(v.string()),
      clerkOrgId: v.optional(v.string()),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const memoryId = requireId(
      ctx,
      "memories",
      args.memoryId,
      "memoryId",
      "Use the full 32-char memoryId returned by recall or store_memory.",
    );
    const doc = await ctx.db.get(memoryId);
    if (doc === null) return null;
    // R-50: reactively-subscribed public query — refuseWithoutThrow narrows
    // the signed-in-no-org branch to a typed refused scope; isNamespaceAllowedForScope
    // already renders that as "not allowed" -> null, never a throw.
    const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
    const scope = await resolveVerifiedOrgScope(
      ctx,
      transportScope,
      args.verifiedOrg,
      "memories:getMemory",
    );
    if (!memoryVisibleToScope(scope, doc)) return null;
    // A superseded or soft-deleted memory is not served by ID either
    // (convex/lib/retired.ts): to an org member the ID of a retired row answers
    // like a missing one. The fleet (hasFleetRead) keeps the audit read.
    return hasFleetRead(scope) ? doc : liveOrNull("memories", doc);
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// listMemories — list active memories by namespace, with optional type filter
// ─────────────────────────────────────────────────────────────────────────────

const memoryDocValidator = v.object({
  _id: v.id("memories"),
  _creationTime: v.number(),
  namespace: v.string(),
  type: memoryTypeValidator,
  content: v.string(),
  createdBy: creatorValidator,
  createdById: v.optional(v.string()),
  instanceId: v.optional(v.string()),
  relations: v.array(
    v.object({
      targetId: v.id("memories"),
      type: relationTypeValidator,
    }),
  ),
  isLatest: v.boolean(),
  ttl: v.optional(v.string()),
  episode: v.optional(
    v.object({
      context: v.string(),
      goal: v.string(),
      action: v.string(),
      outcome: v.string(),
      insight: v.string(),
      severity: severityValidator,
    }),
  ),
  createdAt: v.number(),
  updatedAt: v.number(),
  // R-18 import idempotency key; only OKF-imported rows carry it.
  contentHash: v.optional(v.string()),
  // M10a: the owning organisation's permanent ID (absent on unstamped rows).
  clerkOrgId: v.optional(v.string()),
});

// Paginated return shape — compat-first: existing callers reading `.value` work unchanged.
const listMemoriesResultValidator = v.object({
  value: v.array(memoryDocValidator),
  continueCursor: v.union(v.string(), v.null()),
  isDone: v.boolean(),
});

export const listMemories = query({
  args: {
    // The agent the MCP transport verified, by its agents-row ID (convex/lib/seatNamespace.ts):
    // the only key to `orchestrator/<its own agent ID>` for a seat acting for its org.
    verifiedActor: v.optional(verifiedActorValidator),
    // The organisation the MCP transport verified for a service-account bearer
    // (S-28 / S-35). Believed from the service account only (convex/lib/verifiedOrg.ts);
    // the read then runs under that organisation's member scope.
    verifiedOrg: v.optional(verifiedOrgValidator),
	fields: v.optional(v.union(v.literal("lite"), v.literal("full"))), // v2.4.12 accept (no-op for now) — closes ArgumentValidationError from MCP wrappers passing fields
    // Omitted: every namespace, fleet master only (list_episodes documents it). A
    // caller who is not the fleet master is REFUSED with RBAC_DENIED, never served
    // another tenant's rows. Omitted requires `type`, the index the read walks.
    namespace: v.optional(v.string()),
    type: v.optional(memoryTypeValidator),
    createdBy: v.optional(creatorValidator),
    includeSuperseded: v.optional(v.boolean()),
    limit: v.optional(v.number()),
    // Optional Convex pagination — when passed, uses .paginate() for cursor-based pagination.
    // Shape: { numItems: number; cursor: string | null }
    paginationOpts: v.optional(
      v.object({
        numItems: v.number(),
        cursor: v.union(v.string(), v.null()),
      }),
    ),
  },
  returns: listMemoriesResultValidator,
  handler: async (ctx, args) => {
    // R-50: reactively-subscribed public query — refuseWithoutThrow narrows
    // the signed-in-no-org branch to a typed refused scope; the pre-existing
    // isNamespaceAllowedForScope guard below already renders that as the
    // typed-empty page, never a throw.
    const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
    // S-28 / S-35: with a verifiedOrg claim the read runs under that
    // organisation's member scope, so the page is decided inside the read; with
    // none the transport's scope stands, byte-unchanged (expand only).
    const scope = await resolveVerifiedOrgScope(
      ctx,
      transportScope,
      args.verifiedOrg,
      "memories:listMemories",
    );
    // M10a: a row is served by its org ID (memoryVisibleToScope), never by the
    // namespace label. A caller with no org ID owns no row, and a member's rows
    // are only ever filed under a `team/<label>` namespace, so any other
    // namespace is the typed-empty page without reading it.
    if (
      args.namespace !== undefined &&
      !hasFleetRead(scope) &&
      (scope.orgClerkId === undefined ||
        (teamLabelOfNamespace(args.namespace) === null &&
          !isMemoryNamespaceAllowed(scope, args.namespace, await seatAgentIdOf(ctx, scope, args.verifiedActor))))
    ) {
      return { value: [], continueCursor: null, isDone: true };
    }
    // Retired rows are history. Only the fleet (hasFleetRead) may ask for them; a
    // member's `includeSuperseded` is ignored (convex/lib/retired.ts).
    const includeRetired = args.includeSuperseded === true && hasFleetRead(scope);
    const isLatest = includeRetired ? undefined : true;
    const numItems = args.paginationOpts?.numItems ?? args.limit ?? 50;
    const cursor = args.paginationOpts?.cursor ?? null;
    const createdByFilter = args.createdBy;
    // A member's rows are selected by its org's permanent ID as the leading index
    // equality (the fleet reads every stamp); `createdBy` is applied by the read,
    // ahead of the take or the page. Retired rows: `isLatest` is pinned in the
    // range unless the fleet asked for history.
    const memberOrg = hasFleetRead(scope) ? undefined : (scope.orgClerkId ?? "");
    const byCreator = <Q extends OrderedQuery<DataModel["memories"]>>(source: Q): Q =>
      createdByFilter === undefined
        ? source
        : (source.filter((q) => q.eq(q.field("createdBy"), createdByFilter)) as Q);

    // Namespace omitted (list_episodes documents it): the fleet master reads that
    // `type` across every namespace through `by_type`, newest first. Any other
    // caller is REFUSED by the shared fleet-door guard, never served another
    // tenant's rows and never handed an empty page (an empty page is the bytes of
    // "no episodes exist"). `type` is the index bound, so it is required here.
    // isolation-contract: no reactive subscriber. Enumerated by command against
    // vantage-peers-dashboard:
    //   grep -rn "api\.memories\.listMemories" --include=*.tsx --include=*.ts \
    //     app components hooks lib contexts providers  -> 0 hits
    // The omitted-namespace path did not exist (the argument was required).
    if (args.namespace === undefined) {
      // A verifiedOrg claim makes the caller a member of that organisation: the
      // fleet standing below is read from the transport identity (the service
      // account), not from this scope, so the member refusal is said here, by the
      // one helper, before that standing can admit the read.
      if (args.verifiedOrg !== undefined) {
        requireResolvedCaller(scope, "memories:listMemories", {
          masterOnly: true,
          alsoRefusePreOrg: true,
        });
      }
      await requireFleetDoor(ctx, scope, "memories:listMemories", {
        masterOnly: true,
        alsoRefusePreOrg: true,
        operatorHumanMayRead: true,
      });
      const crossType = args.type;
      if (crossType === undefined) {
        throw new ConvexError(
          `INVALID_ARGUMENT: memories:listMemories without a namespace reads every namespace and needs a type — ${JSON.stringify({ registration: "memories:listMemories", missing: "type" })}`,
        );
      }
      const crossBase = byCreator(
        ctx.db
          .query("memories")
          .withIndex("by_type", (q) =>
            isLatest === undefined
              ? q.eq("type", crossType)
              : q.eq("type", crossType).eq("isLatest", true),
          )
          .order("desc"),
      );
      if (args.paginationOpts !== undefined) {
        const r = await crossBase.paginate({ numItems, cursor });
        return { value: r.page, continueCursor: r.isDone ? null : r.continueCursor, isDone: r.isDone };
      }
      const crossPage = await crossBase.take(numItems);
      return { value: crossPage, continueCursor: null, isDone: true };
    }
    const namespace: string = args.namespace;

    const type = args.type;
    // The paginated shape when `paginationOpts` is passed; otherwise the bounded
    // shape (continueCursor=null, isDone=true) existing callers read.
    const pageOf = (r: { page: Doc<"memories">[]; isDone: boolean; continueCursor: string }) => ({
      value: r.page,
      continueCursor: r.isDone ? null : r.continueCursor,
      isDone: r.isDone,
    });
    const allOf = (value: Doc<"memories">[]) => ({ value, continueCursor: null, isDone: true });

    // A member's `includeSuperseded` is ignored: live rows only.
    if (memberOrg !== undefined && type !== undefined) {
      if (args.paginationOpts !== undefined) {
        return pageOf(
          await byCreator(
            ctx.db
              .query("memories")
              .withIndex("by_clerkOrgId_namespace_type", (q) =>
                q
                  .eq("clerkOrgId", memberOrg)
                  .eq("namespace", namespace)
                  .eq("type", type)
                  .eq("isLatest", true),
              )
              .order("desc"),
          ).paginate({ numItems, cursor }),
        );
      }
      return allOf(
        await byCreator(
          ctx.db
            .query("memories")
            .withIndex("by_clerkOrgId_namespace_type", (q) =>
              q
                .eq("clerkOrgId", memberOrg)
                .eq("namespace", namespace)
                .eq("type", type)
                .eq("isLatest", true),
            )
            .order("desc"),
        ).take(numItems),
      );
    }
    if (memberOrg !== undefined) {
      if (args.paginationOpts !== undefined) {
        return pageOf(
          await byCreator(
            ctx.db
              .query("memories")
              .withIndex("by_clerkOrgId_namespace", (q) =>
                q.eq("clerkOrgId", memberOrg).eq("namespace", namespace).eq("isLatest", true),
              )
              .order("desc"),
          ).paginate({ numItems, cursor }),
        );
      }
      return allOf(
        await byCreator(
          ctx.db
            .query("memories")
            .withIndex("by_clerkOrgId_namespace", (q) =>
              q.eq("clerkOrgId", memberOrg).eq("namespace", namespace).eq("isLatest", true),
            )
            .order("desc"),
        ).take(numItems),
      );
    }
    if (type !== undefined) {
      if (args.paginationOpts !== undefined) {
        return pageOf(
          await byCreator(
            ctx.db
              .query("memories")
              .withIndex("by_namespace_type", (q) => {
                const r = q.eq("namespace", namespace).eq("type", type);
                return isLatest === undefined ? r : r.eq("isLatest", true);
              })
              .order("desc"),
          ).paginate({ numItems, cursor }),
        );
      }
      return allOf(
        await byCreator(
          ctx.db
            .query("memories")
            .withIndex("by_namespace_type", (q) => {
              const r = q.eq("namespace", namespace).eq("type", type);
              return isLatest === undefined ? r : r.eq("isLatest", true);
            })
            .order("desc"),
        ).take(numItems),
      );
    }
    // retirement-read: history only when the fleet asked for it (includeRetired)
    if (args.paginationOpts !== undefined) {
      return pageOf(
        await byCreator(
          ctx.db
            .query("memories")
            .withIndex("by_namespace", (q) => {
              const r = q.eq("namespace", namespace);
              return isLatest === undefined ? r : r.eq("isLatest", true);
            })
            .order("desc"),
        ).paginate({ numItems, cursor }),
      );
    }
    return allOf(
      await byCreator(
        ctx.db
          .query("memories")
          .withIndex("by_namespace", (q) => {
            const r = q.eq("namespace", namespace);
            return isLatest === undefined ? r : r.eq("isLatest", true);
          })
          .order("desc"),
      ).take(numItems),
    );
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// softDeleteMemory — marks a memory as no longer latest (audit-preserving)
// Also removes the RAG entry so it no longer appears in search.
// ─────────────────────────────────────────────────────────────────────────────

export const softDeleteMemory = mutation({
  args: {
    memoryId: v.string(),
    // S-28 expand: the organisation the MCP transport verified for a
    // service-account bearer; the delete runs under that org's member scope, so
    // only a memory of that org is reachable (convex/lib/verifiedOrg.ts).
    // Absent = unchanged.
    verifiedOrg: v.optional(verifiedOrgValidator),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
  	// write-contract: MCP-transport-only — issued via mcp-server client.mutation("memories:softDeleteMemory", …) at mcp-server/src/tools.ts:2075 (imperative), 0 hits in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers} (measured 2026-10-01 at origin/main e2dc58f and 0466fac); never a subscribing pre-org client shell. The no-org throw is a refusal at an imperative MCP call, never at a render.
    // The caller is resolved BEFORE the row is read, so an unresolved caller is
    // refused identically for a live and for a deleted id (no existence oracle).
    // withOrgScope is called WITHOUT allowNoIdentityMaster: the MCP server
    // always presents a real Clerk identity on this path.
    const transportScope = await withOrgScope(ctx);
    const scope = await resolveVerifiedOrgScope(
      ctx,
      transportScope,
      args.verifiedOrg,
      "memories:softDeleteMemory",
    );
    const memoryId = requireId(
      ctx,
      "memories",
      args.memoryId,
      "memoryId",
      "Use the full 32-char memoryId returned by recall or store_memory.",
    );

    const memory = await ctx.db.get(memoryId);
    // The fleet service account is told a missing row is missing
    // (its contract since before M10a); every other caller gets the refusal
    // below, identical for a missing and for a foreign row.
    if (memory === null && hasFleetRead(scope)) {
      throw new Error(`Memory ${memoryId} not found`);
    }
    // A member is answered identically for a missing row and for another org's
    // row (decided by org ID): the refusal never says which.
    if (memory === null || !memoryVisibleToScope(scope, memory)) {
      throw new ConvexError(
        `RBAC_DENIED: caller may not delete memory ${memoryId} — ${JSON.stringify({ orgSlug: scope.orgSlug, reason: "memory-not-in-caller-org" })}`,
      );
    }

    await ctx.db.patch(memoryId, { isLatest: false, updatedAt: Date.now() });

    // Schedule async RAG filter update — marks entry as no longer latest
    await ctx.scheduler.runAfter(0, internal.ragSync.markRagEntrySuperseded, {
      memoryId,
      content: memory.content,
      namespace: memory.namespace,
      type: memory.type,
    });

    return null;
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// expireMemoriesByTtl (internal — called by cron)
// ─────────────────────────────────────────────────────────────────────────────

export const expireMemoriesByTtl = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    const now = new Date().toISOString();
    let expired = 0;

    // retirement-read: write path (TTL expiry retires rows; the loop below skips already-retired ones)
    const candidates = await ctx.db
      .query("memories")
      .filter((q) => q.neq(q.field("ttl"), undefined))
      .take(TTL_EXPIRY_SCAN_CAP);

    for (const memory of candidates) {
      if (memory.ttl !== undefined && memory.ttl < now && memory.isLatest) {
        await ctx.db.patch(memory._id, { isLatest: false, updatedAt: Date.now() });

        // Schedule async RAG filter update — marks entry as no longer latest
        await ctx.scheduler.runAfter(0, internal.ragSync.markRagEntrySuperseded, {
          memoryId: memory._id,
          content: memory.content,
          namespace: memory.namespace,
          type: memory.type,
        });

        expired++;
      }
    }

    return expired;
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// redactMemoryContent (internal) — a real erase path for a credential value
// (or any other secret-shaped substring) that slipped into a memory's body.
// softDeleteMemory only flips isLatest to false — the body stays readable by
// id and the RAG entry keeps the original text. This mutation replaces the
// body in place, recomputes contentHash the same way the OKF import path
// does (okfContentHash in okfBundleNode.ts — sha256 hex of the content, no
// salt), and schedules an action that re-indexes the RAG entry AND purges
// the superseded chunks so the secret text is not retrievable through
// search either (convex/ragSync.ts's replaceRagEntryContent).
//
// The find/replace pairs are never logged and never returned — the return
// shape only carries counts and a boolean, never the strings themselves.
// A zero-occurrence call throws so a silent no-op (e.g. a typo'd find
// string) cannot be mistaken for a successful redaction.
// ─────────────────────────────────────────────────────────────────────────────

const redactionsValidator = v.array(
  v.object({ find: v.string(), replaceWith: v.string() }),
);

const redactResultValidator = v.object({
  memoryId: v.id("memories"),
  replacements: v.number(),
  contentHashChanged: v.boolean(),
});

// The erase itself, shared by the doors below. It decides nothing about WHO may call: each
// door admits its caller and EVERY version of the memory's "updates" chain before reaching
// it. The redaction applies to each version; a version that does not hold the string is left
// as it is, and only a chain in which NO version held it is the REDACT_NO_MATCH refusal.
async function eraseMemoryBody(
  ctx: MutationCtx,
  versions: Doc<"memories">[],
  redactions: { find: string; replaceWith: string }[],
): Promise<{
  memoryId: Id<"memories">;
  replacements: number;
  contentHashChanged: boolean;
}> {
  let total = 0;
  let anyHashChanged = false;
  const patches: { memory: Doc<"memories">; content: string; hash: string }[] = [];
  for (const memory of versions) {
    let content = memory.content;
    let replacements = 0;
    for (const { find, replaceWith } of redactions) {
      if (find.length === 0) continue;
      const occurrences = content.split(find).length - 1;
      if (occurrences > 0) {
        content = content.split(find).join(replaceWith);
        replacements += occurrences;
      }
    }
    if (replacements === 0) continue;
    const hash = await sha256Hex(content);
    if (memory.contentHash !== hash) anyHashChanged = true;
    total += replacements;
    patches.push({ memory, content, hash });
  }

  if (total === 0) {
    // Refuse rather than silently no-op — a caller relying on this to
    // erase a credential must know the erase did NOT happen.
    throw new ConvexError(
      "REDACT_NO_MATCH: redactMemoryContent found zero occurrences of the given find strings — refusing a silent no-op.",
    );
  }

  for (const { memory, content, hash } of patches) {
    await ctx.db.patch(memory._id, {
      content,
      contentHash: hash,
      updatedAt: Date.now(),
    });
    await ctx.scheduler.runAfter(0, internal.ragSync.replaceRagEntryContent, {
      memoryId: memory._id,
      content,
      namespace: memory.namespace,
      type: memory.type,
      isLatest: memory.isLatest,
    });
  }

  return { memoryId: versions[0]._id, replacements: total, contentHashChanged: anyHashChanged };
}

// The three client doors below differ only in WHICH PROOF identifies the caller; who the
// caller is and whether it may erase this memory is decided once, by the shared erase rule
// (lib/eraseRow.ts: resolveEraseCaller + assertMayErase, the same one `erase:eraseRow`
// applies): an organisation admin erases any memory of its org, an author the memories its
// stored author ID names (a person's subject, an agent's verified ID), never a label.
async function redactAsCaller(
  ctx: MutationCtx,
  scope: OrgScope,
  args: {
    memoryId: Id<"memories">;
    redactions: { find: string; replaceWith: string }[];
    verifiedPerson?: { accessTokenHash: string };
    verifiedActor?: { agentId: Id<"agents">; orgSlug: string };
  },
  door: string,
): Promise<{
  memoryId: Id<"memories">;
  replacements: number;
  contentHashChanged: boolean;
}> {
  requireResolvedCaller(scope, door);
  const caller = await resolveEraseCaller(ctx, scope, {
    door,
    verifiedPerson: args.verifiedPerson,
    verifiedActor: args.verifiedActor,
  });
  const memory = await ctx.db.get(args.memoryId);
  await assertMayErase(ctx, caller, memory, ERASE_COVERED.memories, door);
  if (memory === null) {
    throw new ConvexError(`MEMORY_NOT_FOUND: memory ${args.memoryId} not found`);
  }
  const versions = await memoryChainMayErase(ctx, caller, memory, door);
  return await eraseMemoryBody(ctx, versions, args.redactions);
}

// Client door, SESSION form: the caller's own verified Clerk session (the dashboard, or the
// MCP forwarding a Clerk-JWT bearer's own JWT). A caller that is not a person with an org
// session (anonymous, the fleet service account) is refused RBAC_DENIED.
export const redactMemoryContent = mutation({
  args: {
    memoryId: v.id("memories"),
    redactions: redactionsValidator,
    // S-28 expand: the organisation the MCP transport verified for a
    // service-account bearer (convex/lib/verifiedOrg.ts). The door then answers
    // as that org's member is answered: erasing needs a verified person or
    // agent, which this session form does not carry. Absent = unchanged.
    verifiedOrg: v.optional(verifiedOrgValidator),
  },
  returns: redactResultValidator,
  handler: async (ctx, args) => {
    // write-contract: MCP-transport (mcp-server/src/tools.ts erase_memory, imperative, Clerk-JWT bearers) and client-SDK; 0 dashboard hits for api.memories.redactMemoryContent (measured with grep -rn "redactMemoryContent" in vantage-peers-dashboard {app,components,hooks,lib,contexts,providers}); never a subscribing render.
    const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
    const scope = await resolveVerifiedOrgScope(
      ctx,
      transportScope,
      args.verifiedOrg,
      "memories:redactMemoryContent",
    );
    return await redactAsCaller(ctx, scope, args, "memories:redactMemoryContent");
  },
});

// Client door, PERSON-BEARER form: a person signed in through the MCP OAuth flow (Claude.ai,
// ChatGPT). The MCP reaches Convex as the fleet service account, so this door is MCP-bound
// only and REQUIRES the bearer hash (`verifiedPerson`); subject, org and role are re-read
// from the token row, never carried (lib/personPrincipal.ts).
export const redactMemoryContentAsPerson = mutation({
  args: {
    memoryId: v.id("memories"),
    redactions: redactionsValidator,
    verifiedPerson: verifiedPersonValidator,
  },
  returns: redactResultValidator,
  handler: async (ctx, args) => {
    // write-contract: MCP-transport-only - issued via mcp-server client.mutation("memories:redactMemoryContentAsPerson", ...) in tools.ts erase_memory (imperative); never a subscribing pre-org client shell.
    const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
    return await redactAsCaller(ctx, scope, args, "memories:redactMemoryContentAsPerson");
  },
});

// Client door, SEAT form: the fleet service account acting for the seat's organisation,
// carrying the agent the transport verified (`verifiedActor`, judged by the identity package).
// A seat is never an organisation admin: it erases only the memories its verified agent
// AUTHORED, by the stored author ID (`createdById`), never by a label.
export const redactMemoryContentAsAgent = mutation({
  args: {
    memoryId: v.id("memories"),
    redactions: redactionsValidator,
    verifiedActor: verifiedActorValidator,
  },
  returns: redactResultValidator,
  handler: async (ctx, args) => {
    // write-contract: MCP-transport-only - issued via mcp-server client.mutation("memories:redactMemoryContentAsAgent", ...) in tools.ts erase_memory (imperative); never a subscribing pre-org client shell.
    const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
    return await redactAsCaller(ctx, scope, args, "memories:redactMemoryContentAsAgent");
  },
});

// Fleet door (operator, `npx convex run`): internal, so no client can reach it.
// This is how the fleet keeps its reach over every org's rows.
export const redactMemoryContentFleet = internalMutation({
  args: {
    memoryId: v.id("memories"),
    redactions: redactionsValidator,
  },
  returns: redactResultValidator,
  handler: async (ctx, args) => {
    const memory = await ctx.db.get(args.memoryId);
    if (memory === null) {
      throw new ConvexError(`MEMORY_NOT_FOUND: memory ${args.memoryId} not found`);
    }
    const versions = await collectMemoryChain(ctx, memory);
    return await eraseMemoryBody(ctx, versions, args.redactions);
  },
});
