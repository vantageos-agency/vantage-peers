import { hasFleetRead, sameOrg } from "@vantageos/cloud-identity";
import { ConvexError, type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import {
	type MutationCtx,
	type QueryCtx,
	internalAction,
	internalMutation,
	internalQuery,
} from "./_generated/server";
import { query } from "./lib/functions";
import { requireResolvedCaller, withOrgScope } from "./lib/auth";
import {
	resolveVerifiedOrgMapping,
	resolveVerifiedOrgScope,
	verifiedOrgValidator,
} from "./lib/verifiedOrg";
import { findOperatorOrg, fleetOperatorRef } from "./lib/operatorOrg";
import { mappingOrg, mappingRowOfRepo } from "./lib/webhookOrg";

// ─────────────────────────────────────────────────────────────────────────────
// GitHub owner binding — the proof behind "this repo belongs to this org".
//
// A repo is routed to an org only when the repo's OWNER (the "owner" of
// "owner/name") is bound to that org here. A first claim proves nothing: org-a
// could otherwise map "org-b/newrepo" and receive org-b's issues.
//
// HOW A BINDING IS CREATED: `bindOperatorOwner` below, an internal action run by
// the deployment admin, binds a GitHub owner to the OPERATOR organisation after
// asking GitHub whether the backend's own token administers that owner. There is
// no client door: binding a client's owner (GitHub App) is not built.
//   - `listBindings` / `listUnprovenMappings` report bindings (cursor-paged);
//   - `mappingRouteRefusal` is the one routing rule, used by the webhook and by
//     the unproven-mapping report;
//   - an `installation` webhook (HMAC-verified) with action deleted/suspend
//     deactivates the bindings of that installation.
// ─────────────────────────────────────────────────────────────────────────────

const REPO_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/;

/** Lowercase owner of "owner/name", or null when the string is not a repo name. */
export function ownerOfRepo(repo: string): string | null {
	const m = REPO_RE.exec(repo);
	return m === null ? null : m[1].toLowerCase();
}

/** The active binding of `owner`, if any (an owner is bound to at most one org). */
export async function activeBindingForOwner(
	ctx: QueryCtx | MutationCtx,
	owner: string,
): Promise<Doc<"githubOwnerBindings"> | null> {
	const rows = await ctx.db
		.query("githubOwnerBindings")
		.withIndex("by_owner", (q) => q.eq("owner", owner))
		.order("desc")
		.take(10);
	return rows.find((r) => r.active) ?? null;
}

/** Is the owner of `repo` bound, with proof, to the org with this permanent ID? */
export async function repoOwnerBoundToOrg(
	ctx: QueryCtx | MutationCtx,
	repo: string,
	clerkOrgId: string | undefined,
): Promise<boolean> {
	const owner = ownerOfRepo(repo);
	if (owner === null) return false;
	const binding = await activeBindingForOwner(ctx, owner);
	return (
		binding !== null &&
		sameOrg({ id: binding.clerkOrgId }, { id: clerkOrgId })
	);
}

export type RouteRefusal =
	| "owner-not-bound"
	| "owner-bound-to-another-org"
	| "mapping-org-not-active";

/**
 * Why this mapping row does NOT route, or null when it does. A fleet row (no
 * orgId) always routes. An org row routes while its repo owner has an ACTIVE
 * binding to the same org (permanent ID), or to the OPERATOR org (the operator's
 * own GitHub account hosting a client's repository), and the row's organisation
 * is still an active one.
 */
export async function mappingRouteRefusal(
	ctx: QueryCtx | MutationCtx,
	row: Pick<Doc<"githubRepoMapping">, "repo" | "orgId" | "clerkOrgId">,
): Promise<RouteRefusal | null> {
	if (row.orgId === undefined) return null;
	const owner = ownerOfRepo(row.repo);
	const binding = owner === null ? null : await activeBindingForOwner(ctx, owner);
	if (binding === null) return "owner-not-bound";
	const covers =
		sameOrg({ id: binding.clerkOrgId }, { id: row.clerkOrgId }) ||
		sameOrg(
			{ id: binding.clerkOrgId },
			{ id: (await fleetOperatorRef(ctx.db))?.id },
		);
	if (!covers) return "owner-bound-to-another-org";
	return (await mappingOrg(ctx, row)) === null ? "mapping-org-not-active" : null;
}

export async function mappingIsProven(
	ctx: QueryCtx | MutationCtx,
	row: Pick<Doc<"githubRepoMapping">, "repo" | "orgId" | "clerkOrgId">,
): Promise<boolean> {
	return (await mappingRouteRefusal(ctx, row)) === null;
}

// Internal door for the HMAC-verified webhook: may this repo's mapping route?
// null = no. `noticeTenant` is the organisation a notice about this repo is
// written in: a client's slug, or null for the operator's own.
export const webhookRoute = internalQuery({
	args: { repo: v.string() },
	returns: v.union(
		v.object({ noticeTenant: v.union(v.string(), v.null()) }),
		v.null(),
	),
	handler: async (ctx, args) => {
		const row = await mappingRowOfRepo(ctx, args.repo);
		if (row === null || !(await mappingIsProven(ctx, row))) return null;
		const org = await mappingOrg(ctx, row);
		if (org === null) return null;
		return {
			noticeTenant: org.isOperator ? null : (org.orgSlug ?? null),
		};
	},
});

// ── The fleet-only bind door ────────────────────────────────────────────────

const GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const OWNER_SCAN_CAP = 1000;

function bindRefusal(door: string, reason: string, detail: string) {
	return new ConvexError(
		`OWNER_BIND_REFUSED: ${reason}: ${detail} — ${JSON.stringify({ reason, door })}`,
	);
}

function loginOfOwner(door: string, owner: string): string {
	if (!GITHUB_LOGIN_RE.test(owner)) {
		throw bindRefusal(door, "invalid-owner", "not a GitHub login");
	}
	return owner.toLowerCase();
}

/** The mapping rows of one owner, whatever the case they were written in. */
async function mappingsOfOwner(ctx: QueryCtx | MutationCtx, owner: string) {
	const rows = await ctx.db.query("githubRepoMapping").take(OWNER_SCAN_CAP + 1);
	return {
		scanTruncated: rows.length > OWNER_SCAN_CAP,
		rows: rows
			.slice(0, OWNER_SCAN_CAP)
			.filter((r) => ownerOfRepo(r.repo) === owner),
	};
}

async function requireOperator(ctx: QueryCtx | MutationCtx, door: string) {
	const operator = await findOperatorOrg(ctx.db);
	if (operator.kind !== "one" || operator.clerkOrgId === undefined) {
		throw bindRefusal(
			door,
			"operator-org-not-one",
			"exactly one active operator organisation with a permanent ID is required",
		);
	}
	return { slug: operator.slug, clerkOrgId: operator.clerkOrgId };
}

const bindResult = v.object({
	status: v.union(
		v.literal("would-bind"),
		v.literal("bound"),
		v.literal("already-bound"),
	),
	owner: v.string(),
	accountType: v.string(),
	githubUserLogin: v.string(),
	orgId: v.string(),
	clerkOrgId: v.string(),
	// Rows of OTHER organisations under this owner: once bound, their
	// repositories' events reach those organisations. Read before apply.
	otherOrgMappings: v.array(v.object({ repo: v.string(), orgId: v.string() })),
	scanTruncated: v.boolean(),
});

// Writes only what `bindOperatorOwner` has proven with GitHub. The operator org
// is derived here, never passed.
export const writeOperatorBinding = internalMutation({
	args: {
		owner: v.string(),
		accountType: v.union(v.literal("User"), v.literal("Organization")),
		githubUserLogin: v.string(),
		apply: v.boolean(),
	},
	returns: bindResult,
	handler: async (ctx, args) => {
		const door = "githubOwnerBinding:bindOperatorOwner";
		const owner = loginOfOwner(door, args.owner);
		const operator = await requireOperator(ctx, door);
		const existing = await activeBindingForOwner(ctx, owner);
		if (
			existing !== null &&
			!sameOrg({ id: existing.clerkOrgId }, { id: operator.clerkOrgId })
		) {
			throw bindRefusal(
				door,
				"owner-bound-to-another-org",
				`"${owner}" is actively bound to org "${existing.orgId}"`,
			);
		}
		const mappings = await mappingsOfOwner(ctx, owner);
		const otherOrgMappings = mappings.rows.flatMap((r) =>
			r.orgId !== undefined && r.clerkOrgId !== operator.clerkOrgId
				? [{ repo: r.repo, orgId: r.orgId }]
				: [],
		);
		const out = {
			owner,
			accountType: args.accountType,
			githubUserLogin: args.githubUserLogin,
			orgId: operator.slug,
			clerkOrgId: operator.clerkOrgId,
			otherOrgMappings,
			scanTruncated: mappings.scanTruncated,
		};
		if (existing !== null) return { status: "already-bound" as const, ...out };
		if (!args.apply) return { status: "would-bind" as const, ...out };
		await ctx.db.insert("githubOwnerBindings", {
			owner,
			orgId: operator.slug,
			clerkOrgId: operator.clerkOrgId,
			accountType: args.accountType,
			githubUserLogin: args.githubUserLogin,
			proof: "github-token-admin",
			boundAt: Date.now(),
			active: true,
		});
		return { status: "bound" as const, ...out };
	},
});

async function githubGet(
	door: string,
	path: string,
	token: string,
): Promise<Record<string, unknown>> {
	let res: Response;
	try {
		res = await fetch(`https://api.github.com${path}`, {
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
				"User-Agent": "vantage-peers",
			},
		});
	} catch (error) {
		throw bindRefusal(
			door,
			"github-unreachable",
			error instanceof Error ? error.message : String(error),
		);
	}
	if (!res.ok) {
		throw bindRefusal(door, `github-http-${res.status}`, `GET ${path}`);
	}
	let body: unknown;
	try {
		body = await res.json();
	} catch {
		throw bindRefusal(door, "github-answer-unreadable", `GET ${path} is not JSON`);
	}
	if (typeof body !== "object" || body === null) {
		throw bindRefusal(door, "github-answer-unreadable", `GET ${path}`);
	}
	return body as Record<string, unknown>;
}

/** GitHub's answer about the backend token's own membership of an organisation. */
function isActiveAdmin(answer: Record<string, unknown>): boolean {
	const { state, role } = answer;
	return state === "active" && role === "admin";
}

// Bind a GitHub owner to the OPERATOR organisation. Internal: the deployment
// admin runs it (`convex run githubOwnerBinding:bindOperatorOwner`). Dry run
// unless `apply: true`. The proof is GitHub's answer to the backend's own token:
// the token is that User, or an active admin of that Organization.
export const bindOperatorOwner = internalAction({
	args: { owner: v.string(), apply: v.optional(v.boolean()) },
	returns: bindResult,
	handler: async (ctx, args): Promise<Infer<typeof bindResult>> => {
		const door = "githubOwnerBinding:bindOperatorOwner";
		const owner = loginOfOwner(door, args.owner);
		const token = process.env.GITHUB_TOKEN;
		if (!token) {
			throw bindRefusal(door, "github-token-missing", "GITHUB_TOKEN is not set");
		}
		const me = await githubGet(door, "/user", token);
		if (typeof me.login !== "string") {
			throw bindRefusal(door, "github-answer-unreadable", "GET /user has no login");
		}
		let accountType: "User" | "Organization";
		if (me.login.toLowerCase() === owner) {
			if (me.type !== "User") {
				throw bindRefusal(door, "github-answer-unreadable", "GET /user is not a User");
			}
			accountType = "User";
		} else {
			const membership = await githubGet(
				door,
				`/user/memberships/orgs/${owner}`,
				token,
			);
			const org = membership.organization as { login?: unknown } | undefined;
			if (typeof org?.login !== "string" || org.login.toLowerCase() !== owner) {
				throw bindRefusal(
					door,
					"github-answer-unreadable",
					"the membership answer does not name this organisation",
				);
			}
			if (!isActiveAdmin(membership)) {
				throw bindRefusal(
					door,
					"not-admin",
					`the token user is not an active admin of "${owner}"`,
				);
			}
			accountType = "Organization";
		}
		return await ctx.runMutation(internal.githubOwnerBinding.writeOperatorBinding, {
			owner,
			accountType,
			githubUserLogin: me.login,
			apply: args.apply === true,
		});
	},
});

// Withdraws the operator's binding of an owner. Dry run unless `apply: true`.
export const unbindOperatorOwner = internalMutation({
	args: { owner: v.string(), apply: v.optional(v.boolean()) },
	returns: v.object({
		status: v.union(
			v.literal("would-unbind"),
			v.literal("unbound"),
			v.literal("not-bound"),
		),
		owner: v.string(),
	}),
	handler: async (ctx, args) => {
		const door = "githubOwnerBinding:unbindOperatorOwner";
		const owner = loginOfOwner(door, args.owner);
		const operator = await requireOperator(ctx, door);
		const binding = await activeBindingForOwner(ctx, owner);
		if (binding === null) return { status: "not-bound" as const, owner };
		if (!sameOrg({ id: binding.clerkOrgId }, { id: operator.clerkOrgId })) {
			throw bindRefusal(
				door,
				"owner-bound-to-another-org",
				`"${owner}" is bound to org "${binding.orgId}", not the operator's`,
			);
		}
		if (args.apply !== true) return { status: "would-unbind" as const, owner };
		await ctx.db.patch(binding._id, { active: false, deactivatedAt: Date.now() });
		return { status: "unbound" as const, owner };
	},
});

const bindingView = v.object({
	owner: v.string(),
	orgId: v.string(),
	installationId: v.optional(v.number()),
	proof: v.optional(v.literal("github-token-admin")),
	accountType: v.string(),
	githubUserLogin: v.string(),
	boundAt: v.number(),
	active: v.boolean(),
});

function toView(r: Doc<"githubOwnerBindings">) {
	return {
		owner: r.owner,
		orgId: r.orgId,
		...(r.installationId !== undefined
			? { installationId: r.installationId }
			: {}),
		...(r.proof !== undefined ? { proof: r.proof } : {}),
		accountType: r.accountType,
		githubUserLogin: r.githubUserLogin,
		boundAt: r.boundAt,
		active: r.active,
	};
}

// Read back for the operator: the owner's binding and how each of its repo
// mappings routes under the current rule.
export const describeOwnerBinding = internalQuery({
	args: { owner: v.string() },
	returns: v.object({
		binding: v.union(bindingView, v.null()),
		mappings: v.array(
			v.object({
				repo: v.string(),
				orgId: v.union(v.string(), v.null()),
				routed: v.boolean(),
				reason: v.union(v.string(), v.null()),
			}),
		),
		scanTruncated: v.boolean(),
	}),
	handler: async (ctx, args) => {
		const owner = loginOfOwner("githubOwnerBinding:describeOwnerBinding", args.owner);
		const binding = await activeBindingForOwner(ctx, owner);
		const found = await mappingsOfOwner(ctx, owner);
		const mappings = [];
		for (const row of found.rows) {
			const reason = await mappingRouteRefusal(ctx, row);
			mappings.push({
				repo: row.repo,
				orgId: row.orgId ?? null,
				routed: reason === null,
				reason,
			});
		}
		return {
			binding: binding === null ? null : toView(binding),
			mappings,
			scanTruncated: found.scanTruncated,
		};
	},
});

// HMAC-verified `installation` webhook (deleted / suspend): the proof is gone.
export const deactivateInstallation = internalMutation({
	args: { installationId: v.number() },
	returns: v.number(),
	handler: async (ctx, args) => {
		const rows = await ctx.db
			.query("githubOwnerBindings")
			.withIndex("by_installation", (q) => q.eq("installationId", args.installationId))
			.take(50);
		let n = 0;
		for (const r of rows) {
			if (!r.active) continue;
			await ctx.db.patch(r._id, { active: false, deactivatedAt: Date.now() });
			n++;
		}
		return n;
	},
});

// R-3 / R-30: both list reads are CURSOR-paginated with a named default and a
// named maximum. A caller pages with `cursor` = the previous `nextCursor`;
// `nextCursor: null` means the scan is exhausted, a string means more remain.
export const OWNER_LIST_DEFAULT_LIMIT = 100;
export const OWNER_LIST_MAX_LIMIT = 500;

export function pageSize(limit: number | undefined): number {
	if (limit === undefined || !Number.isFinite(limit)) return OWNER_LIST_DEFAULT_LIMIT;
	return Math.min(Math.max(Math.floor(limit), 1), OWNER_LIST_MAX_LIMIT);
}

// Own org's bindings (a member), or all (master), one page at a time.
export const listBindings = query({
	args: {
		limit: v.optional(v.number()),
		cursor: v.optional(v.string()),
		// The org the MCP transport VERIFIED for a bearer that reaches Convex as the
		// fleet service account (convex/lib/verifiedOrg.ts): the read then runs under
		// that org's member scope, so the by_org range IS the read.
		verifiedOrg: v.optional(verifiedOrgValidator),
		// A binding proven with the backend's token has no installationId. A
		// reader that predates that shape requires the number, so these rows are
		// served only to a caller that says it reads them.
		includeTokenProven: v.optional(v.boolean()),
	},
	returns: v.object({ items: v.array(bindingView), nextCursor: v.union(v.string(), v.null()) }),
	handler: async (ctx, args) => {
		const transportScope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		// isolation-contract: no reactive subscriber. Enumerated by command:
		//   grep -rn "api\.githubOwnerBinding\." --include=*.tsx --include=*.ts app components hooks lib
		// in vantage-peers-dashboard -> 0 hits (new door). So the pre-org caller
		// may be refused by raising.
		requireResolvedCaller(transportScope, "githubOwnerBinding:listBindings", {
			alsoRefusePreOrg: true,
		});
		const scope = await resolveVerifiedOrgScope(
			ctx,
			transportScope,
			args.verifiedOrg,
			"githubOwnerBinding:listBindings",
		);
		const opts = { numItems: pageSize(args.limit), cursor: args.cursor ?? null };
		// A member's bindings are those stamped with its organisation's PERMANENT
		// ID. The slug is a label another organisation can take over: the new
		// holder of a former holder's slug must never be handed the former
		// holder's bindings. A member whose org has no ID, or a binding with none,
		// matches nothing.
		const orgClerkId = scope.orgClerkId;
		if (!hasFleetRead(scope) && orgClerkId === undefined) {
			return { items: [], nextCursor: null };
		}
		// Without `includeTokenProven` the index range starts at the first number:
		// a row with no installationId sorts before it and is never read.
		const bindings = () => ctx.db.query("githubOwnerBindings");
		const withToken = args.includeTokenProven === true;
		const page = hasFleetRead(scope)
			? await (withToken
					? bindings()
					: bindings().withIndex("by_installation", (q) =>
							q.gte("installationId", 0),
						)
				).paginate(opts)
			: await bindings()
					.withIndex("by_clerk_org_id_installation", (q) => {
						const own = q.eq("clerkOrgId", orgClerkId);
						return withToken ? own : own.gte("installationId", 0);
					})
					.paginate(opts);
		return {
			items: page.page.map(toView),
			nextCursor: page.isDone ? null : page.continueCursor,
		};
	},
});

type UnprovenMapping = { repo: string; orgId: string; project: string; reason: string };

/**
 * One page of the scan behind `listUnprovenMappings`: reads `numItems`
 * githubRepoMapping rows from `cursor` and reports the unproven ones among them.
 * A page may therefore hold fewer than `numItems` items (or none) while
 * `nextCursor` is still a string: only `nextCursor: null` ends the scan. It
 * performs no authorisation of its own; callers are the master-only handler and
 * tests.
 */
export async function collectUnprovenMappings(
	ctx: QueryCtx,
	numItems: number,
	cursor: string | null,
	// When given, the scan runs over this org's rows only, keyed by the org's
	// PERMANENT ID (the by_clerk_org_id range IS the read): a foreign org's
	// mapping, or one filed under a slug that has since changed hands, is never
	// read or counted into the page.
	onlyOrgClerkId?: string,
): Promise<{ items: UnprovenMapping[]; nextCursor: string | null }> {
	const out: UnprovenMapping[] = [];
	const rows =
		onlyOrgClerkId === undefined
			? ctx.db.query("githubRepoMapping")
			: ctx.db
					.query("githubRepoMapping")
					.withIndex("by_clerk_org_id", (q) => q.eq("clerkOrgId", onlyOrgClerkId));
	const page = await rows.paginate({ numItems, cursor });
	for (const m of page.page) {
		if (m.orgId === undefined) continue;
		const reason = await mappingRouteRefusal(ctx, m);
		if (reason !== null) {
			out.push({ repo: m.repo, orgId: m.orgId, project: m.project, reason });
		}
	}
	return { items: out, nextCursor: page.isDone ? null : page.continueCursor };
}

// Existing mappings that carry an org but NO proof: reported, never silently
// kept. Master only (the repo-mapping corpus is fleet configuration).
export const listUnprovenMappings = query({
	args: {
		limit: v.optional(v.number()),
		cursor: v.optional(v.string()),
		// Believed from the service account only; the page is narrowed to that org.
		verifiedOrg: v.optional(verifiedOrgValidator),
	},
	returns: v.object({
		items: v.array(
			v.object({
				repo: v.string(),
				orgId: v.string(),
				project: v.string(),
				reason: v.string(),
			}),
		),
		nextCursor: v.union(v.string(), v.null()),
	}),
	handler: async (ctx, args) => {
		const scope = await withOrgScope(ctx, { refuseWithoutThrow: true });
		// isolation-contract: no reactive subscriber (new door, 0 dashboard hits).
		requireResolvedCaller(scope, "githubOwnerBinding:listUnprovenMappings", {
			alsoRefusePreOrg: true,
			masterOnly: true,
		});
		const verified = await resolveVerifiedOrgMapping(
			ctx,
			scope,
			args.verifiedOrg,
			"githubOwnerBinding:listUnprovenMappings",
		);
		if (verified !== undefined && verified.clerkOrgId === undefined) {
			// An organisation with no permanent ID owns no mapping by ID: nothing.
			return { items: [], nextCursor: null };
		}
		return await collectUnprovenMappings(
			ctx,
			pageSize(args.limit),
			args.cursor ?? null,
			verified?.clerkOrgId,
		);
	},
});
