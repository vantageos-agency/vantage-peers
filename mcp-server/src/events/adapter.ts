import { ProtocolError, type McpServer } from "@modelcontextprotocol/server";
import type { ServerCapabilities } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
	claimOrDenial,
	type ClaimedArgs,
	type DoorClient,
} from "../doorCall.js";

// ─────────────────────────────────────────────────────────────────────────────
// MCP Events wire adapter (SEP-3415, task k1764xw6f0gt278k1ew4r1nqcn8fjach slice
// 3). A THIN layer over the SDK's `setRequestHandler(method, schemas, handler)`:
// it registers events/list, events/subscribe, events/unsubscribe and events/poll
// on the server the factory builds for ONE request, and nothing else. Descriptors,
// subscriptions, the outbox and the signed sender live in the shared Convex
// component (packages/mcp-events); this file only translates the wire.
//
// Replaced by the official `ext/events` module when it ships (typescript-sdk PR
// 3209); nothing else waits on it.
//
// Identity. Every call goes through the ONE door call path (doorCall.ts): the
// claim of the verified caller is built by `claimOrDenial` and spread into the
// arguments, and a caller that resolves no organisation is refused here, before
// Convex. No principal, tenant or "who am I" value is ever read from a request:
// a `principal` or `tenant` member of the params is not part of the schema and is
// never forwarded. Convex resolves both from the claim (convex/mcpEvents.ts).
//
// Capabilities. Both forms are declared, because the two readers differ: ChatGPT
// reads a TOP-LEVEL `events` key (the prototype form), the final text reads
// `capabilities.extensions["io.modelcontextprotocol/events"]` (D01). Whether the
// SDK serves the top-level key is measured by test/events-wire-adapter.test.ts.
// ─────────────────────────────────────────────────────────────────────────────

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

/** JSON-RPC codes of the final text (the component's table, packages/mcp-events errors.ts). */
const CODE = {
	InvalidParams: -32602,
	Forbidden: -32024,
	Unsupported: -32026,
} as const;

const PAGE_SIZE = 50;

const argumentsSchema = z.record(z.string(), z.unknown());

const listParams = z.looseObject({ cursor: z.string().nullish() });

const subscribeParams = z.looseObject({
	name: z.string().min(1),
	arguments: argumentsSchema.default({}),
	delivery: z.looseObject({
		mode: z.string(),
		url: z.string(),
		secret: z.string(),
	}),
	cursor: z.string().nullish(),
	ttlMs: z.number().nullish(),
});

const unsubscribeParams = z.looseObject({
	name: z.string().min(1),
	arguments: argumentsSchema.default({}),
	delivery: z.looseObject({ url: z.string() }),
});

const pollParams = z.looseObject({
	name: z.string().min(1),
	arguments: argumentsSchema.default({}),
	cursor: z.string().nullish(),
	maxEvents: z.number().optional(),
	maxAgeMs: z.number().optional(),
});

/** The host class a client selects a delivery profile by; undefined keeps the default profile. */
export function hostClassOfClient(
	clientName: string | undefined,
): string | undefined {
	if (clientName === undefined) return undefined;
	return /chatgpt|openai/i.test(clientName) ? "chatgpt" : undefined;
}

/** A refusal or a Convex error, as the JSON-RPC error the client branches on. */
function wireError(err: unknown): never {
	if (err instanceof ProtocolError) throw err;
	const raw = (err as { data?: unknown } | null)?.data;
	// A structured payload may arrive as JSON text (the test backend does).
	let data: unknown = raw;
	if (typeof raw === "string" && raw.startsWith("{")) {
		try {
			data = JSON.parse(raw);
		} catch {
			data = raw;
		}
	}
	if (typeof data === "object" && data !== null) {
		const d = data as { code?: unknown; kind?: unknown; message?: unknown };
		if (typeof d.code === "number") {
			throw new ProtocolError(
				d.code,
				typeof d.message === "string" ? d.message : "events request refused",
				typeof d.kind === "string" ? { kind: d.kind } : undefined,
			);
		}
	}
	if (typeof data === "string" && data.startsWith("RBAC_DENIED")) {
		throw new ProtocolError(CODE.Forbidden, "not authorized for this event", {
			kind: "Forbidden",
			reason: "RBAC_DENIED",
		});
	}
	throw err;
}

type EventsDoor = Pick<DoorClient, "query" | "mutation" | "caller">;

function doorClaim(convex: EventsDoor, name: string): ClaimedArgs {
	const resolved = claimOrDenial(convex.caller, name);
	if ("denied" in resolved) {
		throw new ProtocolError(CODE.Forbidden, resolved.denied, {
			kind: "Forbidden",
			reason: "RBAC_DENIED",
		});
	}
	return resolved.claim as unknown as ClaimedArgs;
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return {};
	}
}

/**
 * Register the four events methods and both capability forms on `server`, over
 * `door` (the call path of this request's verified caller).
 */
export function registerEventsWire(
	server: McpServer,
	convex: EventsDoor,
): void {
	const low = server.server;
	low.registerCapabilities({
		events: {},
		extensions: { [EVENTS_EXTENSION_ID]: {} },
	} as ServerCapabilities);

	const hostClass = (): { hostClass?: string } => {
		const h = hostClassOfClient(low.getClientVersion()?.name);
		return h === undefined ? {} : { hostClass: h };
	};

	low.setRequestHandler(
		"events/list",
		{ params: listParams },
		async (params) => {
			try {
				const page = await convex.query("mcpEvents:listEvents", {
					paginationOpts: {
						numItems: PAGE_SIZE,
						cursor: params.cursor ?? null,
					},
					...hostClass(),
					...doorClaim(convex, "mcpEvents:listEvents"),
				});
				return {
					resultType: "complete" as const,
					events: (page.page as Array<Record<string, unknown>>).map((d) => ({
						name: d.name,
						description: d.description,
						...(d.descriptionI18n === undefined
							? {}
							: { descriptionI18n: d.descriptionI18n }),
						delivery: d.delivery,
						inputSchema: parseJson(String(d.inputSchemaJson)),
						payloadSchema: parseJson(String(d.payloadSchemaJson)),
					})),
					...(page.isDone ? {} : { nextCursor: page.continueCursor as string }),
				};
			} catch (err) {
				return wireError(err);
			}
		},
	);

	low.setRequestHandler(
		"events/subscribe",
		{ params: subscribeParams },
		async (params) => {
			if (params.delivery.mode !== "webhook") {
				throw new ProtocolError(
					CODE.Unsupported,
					`delivery mode "${params.delivery.mode}" is not offered; webhook is`,
					{ kind: "Unsupported" },
				);
			}
			try {
				const r = await convex.mutation("mcpEvents:subscribe", {
					url: params.delivery.url,
					eventName: params.name,
					argumentsJson: JSON.stringify(params.arguments),
					secret: params.delivery.secret,
					...(params.ttlMs === undefined ? {} : { ttlMs: params.ttlMs }),
					...hostClass(),
					...doorClaim(convex, "mcpEvents:subscribe"),
				});
				return {
					resultType: "complete" as const,
					id: r.id as string,
					refreshBefore: new Date(r.refreshBefore as number).toISOString(),
					cursor: r.cursor as string | null,
					truncated: false,
				};
			} catch (err) {
				return wireError(err);
			}
		},
	);

	low.setRequestHandler(
		"events/unsubscribe",
		{ params: unsubscribeParams },
		async (params) => {
			try {
				await convex.mutation("mcpEvents:unsubscribe", {
					url: params.delivery.url,
					eventName: params.name,
					argumentsJson: JSON.stringify(params.arguments),
					...doorClaim(convex, "mcpEvents:unsubscribe"),
				});
				return { resultType: "complete" as const };
			} catch (err) {
				return wireError(err);
			}
		},
	);

	low.setRequestHandler(
		"events/poll",
		{ params: pollParams },
		async (params) => {
			try {
				const r = await convex.query("mcpEvents:poll", {
					eventName: params.name,
					argumentsJson: JSON.stringify(params.arguments),
					cursor: params.cursor ?? null,
					...(params.maxEvents === undefined
						? {}
						: { maxEvents: params.maxEvents }),
					...(params.maxAgeMs === undefined
						? {}
						: { maxAgeMs: params.maxAgeMs }),
					nowMs: Date.now(),
					...hostClass(),
					...doorClaim(convex, "mcpEvents:poll"),
				});
				return {
					resultType: "complete" as const,
					events: (r.events as Array<Record<string, unknown>>).map((e) => ({
						eventId: e.eventId,
						name: e.name,
						timestamp: e.timestamp,
						data: parseJson(String(e.dataJson)),
						cursor: e.cursor,
					})),
					cursor: r.cursor as string | null,
					hasMore: r.hasMore as boolean,
					truncated: r.truncated as boolean,
					nextPollMs: r.nextPollMs as number,
				};
			} catch (err) {
				return wireError(err);
			}
		},
	);
}
