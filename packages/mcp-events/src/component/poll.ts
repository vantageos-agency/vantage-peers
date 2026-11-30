import { v } from "convex/values";
import { query } from "./_generated/server";
import { refuse } from "./errors";
import { type JsonObject, matchesArguments, parseArguments } from "./lib/args";
import { formatCursor, parseCursor } from "./lib/cursor";
import { limitsValidator, resolveLimits } from "./lib/limits";
import { requirePrincipal, requireTenant } from "./lib/principal";
import { getDescriptor, resolveProfile, visibleTo } from "./lib/registry";

/** Rows read per poll; past it the answer is a partial batch with hasMore. */
const SCAN_LIMIT = 500;

export const pollArgs = {
	principal: v.string(),
	tenant: v.string(),
	// The host's own decision for THIS (principal, event, arguments) (R67).
	authorized: v.boolean(),
	hostClass: v.optional(v.string()),
	eventName: v.string(),
	argumentsJson: v.string(),
	// null and absent mean the same (R71).
	cursor: v.optional(v.union(v.string(), v.null())),
	maxEvents: v.optional(v.number()),
	maxAgeMs: v.optional(v.number()),
	// Passed in, not read: a query must be deterministic.
	nowMs: v.number(),
	limits: v.optional(limitsValidator),
};

export const pollReturns = v.object({
	events: v.array(
		v.object({
			eventId: v.string(),
			name: v.string(),
			timestamp: v.string(),
			dataJson: v.string(),
			cursor: v.string(),
		}),
	),
	cursor: v.union(v.string(), v.null()),
	hasMore: v.boolean(),
	truncated: v.boolean(),
	nextPollMs: v.number(),
});

/**
 * `events/poll` (R16-R20, X04, X14): stateless read of the replay log for one
 * (tenant, event, arguments). Errors are refusals; a gap is `truncated: true`
 * in the body, never an error (R20).
 */
export const poll = query({
	args: pollArgs,
	returns: pollReturns,
	handler: async (ctx, args) => {
		const profile = await resolveProfile(ctx, args.hostClass);
		const codeSet = profile.errorCodeSet;
		requirePrincipal(args.principal, codeSet);
		requireTenant(args.tenant, codeSet);
		const limits = resolveLimits(args.limits, codeSet);

		const descriptor = await getDescriptor(ctx, args.eventName);
		if (descriptor === null || !visibleTo(descriptor, args.hostClass)) {
			return refuse("NotFound", `unknown event "${args.eventName}"`, codeSet);
		}
		if (!descriptor.delivery.includes("poll")) {
			return refuse(
				"Unsupported",
				`event "${args.eventName}" does not offer poll delivery`,
				codeSet,
			);
		}
		if (!args.authorized) {
			return refuse("Forbidden", "not authorized to poll this event", codeSet);
		}
		const { value: filter } = parseArguments(args.argumentsJson, codeSet);

		let maxEvents = limits.maxEventsDefault;
		if (args.maxEvents !== undefined) {
			if (!Number.isInteger(args.maxEvents) || args.maxEvents < 1) {
				return refuse("InvalidParams", "maxEvents must be an integer >= 1", codeSet);
			}
			maxEvents = args.maxEvents;
		}
		maxEvents = Math.min(maxEvents, limits.maxEventsCeiling);
		if (args.maxAgeMs !== undefined && !(args.maxAgeMs > 0)) {
			return refuse("InvalidParams", "maxAgeMs must be > 0", codeSet);
		}

		const empty = (cursor: string | null) => ({
			events: [],
			cursor,
			hasMore: false,
			truncated: false,
			nextPollMs: limits.pollIntervalMs,
		});

		// An emit-only type keeps no log: cursor is null, always (R70).
		if (!descriptor.replay) return empty(null);

		const byLog = () =>
			ctx.db
				.query("eventLog")
				.withIndex("by_tenant_and_eventName_and_seq", (q) =>
					q.eq("tenant", args.tenant).eq("eventName", args.eventName),
				);
		const head = (await byLog().order("desc").first())?.seq ?? 0;

		// Null means "start from now": no events and a fresh cursor (R17).
		if (args.cursor === undefined || args.cursor === null) {
			return empty(formatCursor(head));
		}
		const from = parseCursor(args.cursor, codeSet);
		// A cursor at or past the head holds nothing newer; re-sync to the head.
		if (from >= head) return empty(formatCursor(head));

		const serverCutoff = args.nowMs - limits.replayCeilingMs;
		const clientCutoff =
			args.maxAgeMs === undefined ? Number.NEGATIVE_INFINITY : args.nowMs - args.maxAgeMs;
		// Replay starts at the later of the cursor and now - maxAgeMs (R72). Skipping
		// because of the SERVER's ceiling is what truncated signals (R73, R74).
		const cutoff = Math.max(serverCutoff, clientCutoff);
		const serverBound = serverCutoff >= clientCutoff;

		const events: {
			eventId: string;
			name: string;
			timestamp: string;
			dataJson: string;
			cursor: string;
		}[] = [];
		let lastSeq = from;
		let hasMore = false;
		let truncated = false;
		let scanned = 0;
		for await (const row of ctx.db
			.query("eventLog")
			.withIndex("by_tenant_and_eventName_and_seq", (q) =>
				q.eq("tenant", args.tenant).eq("eventName", args.eventName).gt("seq", from),
			)) {
			scanned++;
			if (scanned > SCAN_LIMIT) {
				hasMore = true;
				break;
			}
			const fresh = row.timestamp >= cutoff;
			if (events.length >= maxEvents) {
				if (fresh && matchesArguments(filter, JSON.parse(row.scopeArgsJson) as JsonObject)) {
					hasMore = true;
					break;
				}
				continue;
			}
			lastSeq = row.seq;
			if (!fresh) {
				if (serverBound && row.timestamp < serverCutoff) truncated = true;
				continue;
			}
			if (!matchesArguments(filter, JSON.parse(row.scopeArgsJson) as JsonObject)) continue;
			events.push({
				eventId: row.eventId,
				name: args.eventName,
				timestamp: new Date(row.timestamp).toISOString(),
				dataJson: row.dataJson,
				cursor: formatCursor(row.seq),
			});
		}
		return {
			events,
			cursor: formatCursor(lastSeq),
			hasMore,
			truncated,
			nextPollMs: hasMore ? 0 : limits.pollIntervalMs,
		};
	},
});
