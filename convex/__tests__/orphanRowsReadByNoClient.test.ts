/// <reference types="vite/client" />
//
// Task k17bcdzxhf7v013dyb3y62x3t98mm0gn: a row of memories, messages, messageReceipts
// or diary that carries NO organisation, and whose label names an agent of organisation
// A, is not A's. A label is not a proof. Ruled: no client organisation reads it, A
// included (its admin, an ordinary member, one of its agents); the operator's own
// organisation and the master identity keep their read.
//
// The same rule holds for a delete: a client marks only rows carrying its own ID.
//
// The doors are DERIVED from the source (tests/lib/readDoorsOfFourTables.ts): a public
// door that reaches one of the four tables and has neither a case nor a declared
// "returns no row" reason fails the first test.
//
// Each outcome is "<orphan row>/<A's own row>":
//   absent   the door answers and the orphan row is not in the answer;
//   refused  the door raises;
//   READ     the orphan row is in the answer;
//   own      a row stamped with A's ID is in the answer (the positive pole);
//   -        it is not.
// The operator organisation's human admin reads as the fleet at most query doors
// (same answer as the master); at the search and export doors it resolves as an
// ordinary member of the operator organisation and is served none of `team/acme`.

import { fileURLToPath } from "node:url";
import type { convexTest as plainConvexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "../../tests/fixtures/convexTestWithServiceAccount";
import {
	deriveReadDoors,
	RETURNS_NO_ROW,
} from "../../tests/lib/readDoorsOfFourTables";
import { api, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { packTarball } from "../okfBundleNode";
import schema from "../schema";
import { __setRagSearcherForTests } from "../search";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) => !path.includes("ragSync") && !path.includes("backfill"),
	),
);
const createT = () => convexTest(schema, modules);
type T = ReturnType<typeof plainConvexTest<typeof schema.tables>>;
type Client = Pick<T, "query" | "action">;
type Identity = Parameters<T["withIdentity"]>[0];

const CONVEX_DIR = fileURLToPath(new URL("..", import.meta.url));
const SERVICE = "test-service-account-user-id";
const OP = { slug: "fleet-op", id: "org_OPERATOR1" };
const A = { slug: "acme", id: "org_AAAA1" };
const B = { slug: "beta", id: "org_BBBB1" };
const AGENT = "nadia";
// The markers pass the digest's scope filter ("merged", "#123").
const ORPHAN = "ORPHANMARK merged #123";
const OWN = "OWNMARK merged #456";
const ORPHAN_DATE = "2026-10-01";
const OWN_DATE = "2026-10-02";

type Who = "master" | "operator" | "admin" | "member" | "agent" | "otherOrg";
const CLIENTS_OF_A: Who[] = ["admin", "member", "agent"];
const EVERYONE: Who[] = ["master", "operator", ...CLIENTS_OF_A, "otherOrg"];

type World = {
	t: T;
	opPi: Id<"agents">;
	nadia: Id<"agents">;
	memory: { orphan: Id<"memories">; own: Id<"memories"> };
	message: { orphan: Id<"messages">; own: Id<"messages"> };
	ids: { orphan: string[]; own: string[] };
};

async function world(): Promise<World> {
	const t = createT() as unknown as T;
	const now = Date.now();
	const seeded = await t.run(async (ctx) => {
		const agent = (org: { slug: string; id: string }, name: string) =>
			ctx.db.insert("agents", {
				orgSlug: org.slug,
				clerkOrgId: org.id,
				name,
				normalizedName: name,
				isActive: true,
				createdAt: now,
			});
		const opPi = await agent(OP, "pi");
		const nadia = await agent(A, AGENT);
		const bob = await agent(B, "bob");
		const mapping = (
			org: { slug: string; id: string },
			name: string,
			agentId: Id<"agents">,
			operator: boolean,
		) =>
			ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: org.slug,
				clerkOrgId: org.id,
				allowedOrchestrators: [name],
				allowedAgentIds: [agentId],
				// The scope the dashboard summary asks of a member.
				scopes: ["view-own-tasks", "view-stats-aggregated"],
				displayName: org.slug,
				isActive: true,
				createdAt: now,
				...(operator ? { orgKind: "operator" as const, fleetWide: true } : {}),
			});
		await mapping(OP, "pi", opPi, true);
		await mapping(A, AGENT, nadia, false);
		await mapping(B, "bob", bob, false);

		const memory = (content: string, clerkOrgId?: string) =>
			ctx.db.insert("memories", {
				namespace: `team/${A.slug}`,
				type: "episode",
				content,
				createdBy: AGENT,
				relations: [],
				isLatest: true,
				createdAt: now,
				updatedAt: now,
				episode: {
					context: content,
					goal: "g",
					action: "a",
					outcome: "o",
					insight: content,
					severity: "critical",
				},
				...(clerkOrgId === undefined ? {} : { clerkOrgId }),
			});
		const stamp = { tenantId: A.slug, tenantOrgId: A.id };
		const message = (content: string, channel: string, own: boolean) =>
			ctx.db.insert("messages", {
				from: AGENT,
				channel,
				content,
				createdAt: now,
				sessionDay: 7,
				...(own ? stamp : {}),
			});
		const orphanMsg = await message(ORPHAN, AGENT, false);
		const orphanBroadcast = await message(ORPHAN, "broadcast", false);
		const ownMsg = await message(OWN, AGENT, true);
		const receipts: { orphan: string[]; own: string[] } = {
			orphan: [],
			own: [],
		};
		const receipt = (messageId: Id<"messages">, recipient: string) =>
			ctx.db.insert("messageReceipts", { messageId, recipient });
		receipts.orphan.push(await receipt(orphanMsg, AGENT));
		receipts.orphan.push(await receipt(orphanBroadcast, AGENT));
		receipts.orphan.push(await receipt(orphanMsg, "user:user-admin"));
		receipts.orphan.push(await receipt(orphanMsg, "user:user-member"));
		receipts.own.push(
			await ctx.db.insert("messageReceipts", {
				messageId: ownMsg,
				recipient: AGENT,
				recipientId: nadia,
				...stamp,
			}),
		);
		for (const recipient of ["user:user-admin", "user:user-member"]) {
			receipts.own.push(
				await ctx.db.insert("messageReceipts", {
					messageId: ownMsg,
					recipient,
					...stamp,
				}),
			);
		}
		const diary = (date: string, content: string, own: boolean) =>
			ctx.db.insert("diary", {
				date,
				orchestrator: AGENT,
				createdBy: AGENT,
				content,
				createdAt: now,
				...(own ? { orgId: A.slug, clerkOrgId: A.id } : {}),
			});
		const orphanMemory = await memory(ORPHAN);
		const ownMemory = await memory(OWN, A.id);
		const orphanDiary = await diary(ORPHAN_DATE, ORPHAN, false);
		const ownDiary = await diary(OWN_DATE, OWN, true);
		return {
			opPi,
			nadia,
			memory: { orphan: orphanMemory, own: ownMemory },
			message: { orphan: orphanMsg, own: ownMsg },
			ids: {
				orphan: [
					orphanMemory,
					orphanMsg,
					orphanBroadcast,
					orphanDiary,
					...receipts.orphan,
				] as string[],
				own: [ownMemory, ownMsg, ownDiary, ...receipts.own] as string[],
			},
		};
	});
	return { t, ...seeded };
}

/** Stands for the index: entries are keyed by memory ID and filed by namespace. */
function installSearcher(w: World): void {
	__setRagSearcherForTests((async (
		_ctx: unknown,
		args: { namespace: string },
	) => {
		const rows = [
			{ id: w.memory.orphan, content: ORPHAN },
			{ id: w.memory.own, content: OWN },
		].filter(() => args.namespace === `team/${A.slug}`);
		return {
			results: rows.map((r) => ({
				entryId: r.id,
				score: 0.9,
				content: [{ text: r.content }],
			})),
			entries: rows.map((r) => ({
				entryId: r.id,
				key: r.id,
				filterValues: [
					{ name: "namespace", value: args.namespace },
					{ name: "type", value: "episode" },
					{ name: "isLatest", value: "true" },
				],
			})),
		};
	}) as unknown as Parameters<typeof __setRagSearcherForTests>[0]);
}

function clientOf(w: World, who: Who): Client {
	const session = (subject: string, org: typeof A, role: string) =>
		w.t.withIdentity({
			subject,
			org_id: org.id,
			organizationSlug: org.slug,
			org_role: role,
		} as Identity);
	switch (who) {
		case "master":
		case "agent":
			return w.t.withIdentity({ subject: SERVICE } as Identity);
		case "operator":
			return session("user-op", OP, "org:admin");
		case "admin":
			return session("user-admin", A, "org:admin");
		case "member":
			return session("user-member", A, "org:member");
		case "otherOrg":
			return session("user-other", B, "org:admin");
	}
}

type Call = (
	c: Client,
	w: World,
	/** what the MCP attaches for A's agent: the organisation it acts for */
	acting: Record<string, unknown>,
	who: Who,
) => Promise<unknown>;

type Seen = { orphan: boolean; own: boolean };
type Case = {
	/** The call, or one call for the orphan row and one for A's row (by-ID doors). */
	call: Call | { orphan: Call; own: Call };
	/** For an answer that holds counts, not rows. */
	see?: (result: unknown, w: World) => Seen | Promise<Seen>;
	expected: Record<Who, string>;
};

const inText = (text: string, w: World): Seen => ({
	orphan:
		text.includes("ORPHANMARK") || w.ids.orphan.some((id) => text.includes(id)),
	own: text.includes("OWNMARK") || w.ids.own.some((id) => text.includes(id)),
});

/** A's proof of the agent behind a seat call. */
const actorOf = (w: World, who: Who) =>
	who === "agent"
		? {
				verifiedActor: { agentId: w.nadia, orgSlug: A.slug },
				verifiedOrg: { orgSlug: A.slug, orgId: A.id },
			}
		: {};
const fleetActorOf = (w: World, who: Who) =>
	who === "master"
		? { verifiedActor: { agentId: w.opPi, orgSlug: OP.slug } }
		: {};

const inbox = { recipient: AGENT };
const page = { paginationOpts: { numItems: 50, cursor: null } };
const range = { from: "2026-01-01", to: "2026-12-31" };
const teamNs = `team/${A.slug}`;

// biome-ignore lint/suspicious/noExplicitAny: one helper for every door's own argument type
type Ref = any;
const q =
	(ref: Ref, args: (w: World, who: Who) => Record<string, unknown>): Call =>
	(c, w, acting, who) =>
		c.query(ref, { ...args(w, who), ...acting });
const act =
	(ref: Ref, args: (w: World, who: Who) => Record<string, unknown>): Call =>
	(c, w, acting, who) =>
		c.action(ref, { ...args(w, who), ...acting });

const all = (
	master: string,
	operator: string,
	clients: string | [admin: string, member: string, agent: string],
	otherOrg: string,
): Record<Who, string> => {
	const [admin, member, agent] =
		typeof clients === "string" ? [clients, clients, clients] : clients;
	return { master, operator, admin, member, agent, otherOrg };
};

const CASES: Record<string, Case> = {
	"dashboard:getDashboardSummary": {
		call: q(api.dashboard.getDashboardSummary, () => ({})),
		see: (result, w) => {
			const seen = inText(JSON.stringify(result), w);
			const unread = (result as { unreadMessages: number }).unreadMessages;
			// A's own unread receipts are 3: any more are orphan ones.
			return { orphan: seen.orphan || unread > 3, own: seen.own };
		},
		expected: all("READ/own", "READ/own", "absent/own", "absent/-"),
	},
	"diary:get": {
		call: {
			orphan: q(api.diary.get, () => ({
				date: ORPHAN_DATE,
				orchestrator: AGENT,
			})),
			own: q(api.diary.get, () => ({ date: OWN_DATE, orchestrator: AGENT })),
		},
		expected: all("READ/-", "READ/-", "absent/own", "absent/-"),
	},
	"diary:list": {
		call: q(api.diary.list, () => ({})),
		expected: all("READ/own", "READ/own", "absent/own", "absent/-"),
	},
	"diary:listByDateRange": {
		call: q(api.diary.listByDateRange, (w, who) => ({
			...range,
			...fleetActorOf(w, who),
		})),
		expected: all("READ/own", "READ/own", "absent/own", "absent/-"),
	},
	"episodes:getCriticalInsights": {
		call: q(api.episodes.getCriticalInsights, (w, who) => fleetActorOf(w, who)),
		expected: all("READ/own", "READ/own", "absent/own", "absent/-"),
	},
	"episodes:listEpisodes": {
		call: q(api.episodes.listEpisodes, (w, who) => ({
			namespace: teamNs,
			...fleetActorOf(w, who),
			...(who === "agent"
				? { verifiedActor: actorOf(w, who).verifiedActor }
				: {}),
		})),
		expected: all("READ/own", "READ/own", "absent/own", "absent/-"),
	},
	"improvisationDigest:scanWindow": {
		call: q(api.improvisationDigest.scanWindow, (w, who) => ({
			windowDays: 3650,
			...fleetActorOf(w, who),
		})),
		expected: all("READ/own", "READ/own", "absent/own", "absent/-"),
	},
	"memories:getMemory": {
		call: {
			orphan: q(api.memories.getMemory, (w) => ({ memoryId: w.memory.orphan })),
			own: q(api.memories.getMemory, (w) => ({ memoryId: w.memory.own })),
		},
		expected: all("READ/own", "READ/own", "absent/own", "absent/-"),
	},
	"memories:listMemories": {
		call: q(api.memories.listMemories, (w, who) => ({
			namespace: teamNs,
			...(who === "agent"
				? { verifiedActor: actorOf(w, who).verifiedActor }
				: {}),
		})),
		expected: all("READ/own", "READ/own", "absent/own", "absent/-"),
	},
	"memoriesScoped:listMemoriesScoped": {
		call: q(api.memoriesScoped.listMemoriesScoped, (w, who) => ({
			namespace: teamNs,
			...fleetActorOf(w, who),
		})),
		expected: all("READ/own", "READ/own", "absent/own", "refused/-"),
	},
	"messages:checkNewMessages": {
		call: q(api.messages.checkNewMessages, (w, who) => ({
			...inbox,
			...actorOf(w, who),
		})),
		expected: all("READ/-", "READ/own", "absent/own", "absent/-"),
	},
	"messages:checkNewMessagesEnvelope": {
		call: q(api.messages.checkNewMessagesEnvelope, (w, who) => ({
			...inbox,
			...actorOf(w, who),
		})),
		expected: all("READ/-", "READ/own", "absent/own", "absent/-"),
	},
	"messages:getById": {
		call: {
			orphan: q(api.messages.getById, (w) => ({ messageId: w.message.orphan })),
			own: q(api.messages.getById, (w) => ({ messageId: w.message.own })),
		},
		expected: all("READ/own", "READ/own", "refused/own", "refused/-"),
	},
	"messages:getUnreadCount": {
		call: q(api.messages.getUnreadCount, (w, who) => ({
			orchestratorId: AGENT,
			...actorOf(w, who),
		})),
		// For "nadia": 2 orphan receipts, 1 of A's.
		see: (result) => {
			const n =
				typeof result === "number"
					? result
					: (result as { count: number }).count;
			return { orphan: n >= 2, own: n === 1 || n === 3 };
		},
		expected: all("READ/-", "READ/own", "absent/own", "absent/-"),
	},
	"messages:listBroadcastStatus": {
		call: {
			orphan: q(api.messages.listBroadcastStatus, (w) => ({
				messageId: w.message.orphan,
			})),
			own: q(api.messages.listBroadcastStatus, (w) => ({
				messageId: w.message.own,
			})),
		},
		expected: all("READ/own", "READ/own", "refused/own", "refused/-"),
	},
	"messages:listByChannel": {
		call: q(api.messages.listByChannel, (w, who) => fleetActorOf(w, who)),
		expected: all("READ/own", "READ/own", "absent/own", "absent/-"),
	},
	"messages:listByChannelPaginated": {
		call: q(api.messages.listByChannelPaginated, (w, who) => ({
			...page,
			...fleetActorOf(w, who),
		})),
		expected: all("READ/own", "READ/own", "absent/own", "absent/-"),
	},
	"messages:listMessages": {
		call: q(api.messages.listMessages, () => ({})),
		expected: all("READ/own", "READ/own", "absent/own", "absent/-"),
	},
	"messages:listMyInbox": {
		call: q(api.messages.listMyInbox, () => ({})),
		expected: all(
			"refused/-",
			"refused/-",
			["absent/own", "absent/own", "absent/-"],
			"absent/-",
		),
	},
	"messages:searchMessagesByKeyword": {
		call: q(api.messages.searchMessagesByKeyword, () => ({ query: "merged" })),
		expected: all("READ/own", "READ/own", "absent/own", "absent/-"),
	},
	"okfBundleNode:exportOkfBundle": {
		call: async (c, w, acting) => {
			const out = (await c.action(api.okfBundleNode.exportOkfBundle as Ref, {
				namespace: teamNs,
				format: "tarball",
				urlTtl: 0,
				...acting,
			})) as { storageId: Id<"_storage"> };
			return await w.t.run(async (ctx) => {
				const blob = await ctx.storage.get(out.storageId);
				if (blob === null) throw new Error("the bundle was not stored");
				return await blob.text();
			});
		},
		expected: all("READ/own", "refused/-", "absent/own", "refused/-"),
	},
	"profiles:getProfileWithMemories": {
		call: q(api.profiles.getProfileWithMemories, (w, who) => ({
			orchestratorId: AGENT,
			namespace: teamNs,
			...(who === "agent"
				? { verifiedActor: actorOf(w, who).verifiedActor }
				: {}),
		})),
		expected: all("READ/own", "READ/own", "absent/own", "absent/-"),
	},
	"search:hybridSearch": {
		call: act(api.search.hybridSearch, () => ({
			query: "merged",
			namespace: teamNs,
		})),
		expected: all("READ/own", "absent/-", "absent/own", "absent/-"),
	},
	"search:recall": {
		call: act(api.search.recall, () => ({
			query: "merged",
			namespace: teamNs,
		})),
		expected: all("READ/own", "absent/-", "absent/own", "absent/-"),
	},
	"search:textSearch": {
		call: act(api.search.textSearch, () => ({
			query: "merged",
			namespace: teamNs,
		})),
		expected: all("READ/own", "absent/-", "absent/own", "absent/-"),
	},
	"stats:fleetStats": {
		call: q(api.stats.fleetStats, (w, who) => fleetActorOf(w, who)),
		see: (result) => {
			const unread = (
				result as { messages: { byReadStatus: { unread: number } } }
			).messages.byReadStatus.unread;
			return { orphan: unread > 3, own: unread > 0 };
		},
		expected: all("READ/own", "READ/own", "refused/-", "refused/-"),
	},
};

/** Ingests one text document of `team/acme` as `who`, under `docId`. */
async function ingest(c: Client, w: World, acting: object): Promise<void> {
	const storageId = await w.t.run(async (ctx) => {
		const id = await ctx.storage.store(new Blob(["new body"]));
		await ctx.db.insert("kbUploads", {
			storageId: id,
			orgId: A.slug,
			clerkOrgId: A.id,
			createdAt: Date.now(),
		});
		return id;
	});
	await c.action(api.kb.storeDocumentChunked as Ref, {
		storageId,
		mimeType: "text/plain",
		filename: "doc.txt",
		docId: "doc1",
		orgId: A.slug,
		namespace: teamNs,
		...acting,
	});
}

/** A second ingest of a document: what is retired, of the two chunks it held. */
CASES["kb:storeDocumentChunked"] = {
	call: async (c, w, acting) => {
		// one world serves every caller: each starts from the same two chunks
		await w.t.run(async (ctx) => {
			for (const r of await ctx.db.query("memories").collect()) {
				if (r.namespace === docNs) await ctx.db.delete(r._id);
			}
		});
		await seedChunks(w.t, 2);
		await ingest(c, w, acting);
		return await w.t.run(async (ctx) =>
			(await ctx.db.query("memories").collect()).filter(
				(r) => r.namespace === docNs && !r.isLatest,
			),
		);
	},
	expected: all("READ/own", "refused/-", "absent/own", "refused/-"),
};

/** One import per row: READ / own = the row is taken as an already-present duplicate. */
const importOf =
	(content: string): Call =>
	async (c, w, acting) => {
		const tarball = await packTarball([
			{
				path: "memories/dup.md",
				content: `---\ntype: memory-episode\ncreatedBy: ${AGENT}\n---\n${content}`,
			},
		]);
		const storageId = await w.t.run(async (ctx) => {
			const id = await ctx.storage.store(new Blob([new Uint8Array(tarball)]));
			await ctx.db.insert("kbUploads", {
				storageId: id,
				orgId: A.slug,
				clerkOrgId: A.id,
				createdAt: Date.now(),
			});
			return id;
		});
		return await c.action(api.okfBundleNode.importOkfBundle as Ref, {
			storageId,
			targetNamespace: teamNs,
			mode: "dry-run",
			...acting,
		});
	};
const matched = (result: unknown): boolean =>
	(result as { skipped: number }).skipped === 1;

/** A read no client organisation has at all: its positive pole is the master. */
const NO_CLIENT_READER = ["stats:fleetStats"];

async function outcome(w: World, door: Case, who: Who): Promise<string> {
	const acting = who === "agent" ? { __actingOrg: A.id } : {};
	const read = async (call: Call): Promise<Seen | "refused"> => {
		let result: unknown;
		try {
			result = await call(clientOf(w, who), w, acting, who);
		} catch (error) {
			const text = `${String(error)} ${JSON.stringify((error as { data?: unknown }).data ?? "")}`;
			// Only an authorization refusal counts: a broken call must not pass as one.
			if (!/RBAC_DENIED|AUTH_[A-Z_]+DENIED/.test(text)) throw error;
			return "refused";
		}
		return door.see
			? await door.see(result, w)
			: inText(JSON.stringify(result), w);
	};
	const byId = typeof door.call !== "function";
	const first = await read(
		byId ? (door.call as { orphan: Call }).orphan : (door.call as Call),
	);
	const second = byId ? await read((door.call as { own: Call }).own) : first;
	const orphan =
		first === "refused" ? "refused" : first.orphan ? "READ" : "absent";
	const own = second !== "refused" && second.own ? "own" : "-";
	return `${orphan}/${own}`;
}

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
	__setRagSearcherForTests(null);
});

describe("rows with no organisation are read by no client organisation", () => {
	test("importOkfBundle: only a row the importing organisation may read is a duplicate", async () => {
		const w = await world();
		const got = {} as Record<Who, string>;
		for (const who of EVERYONE) {
			const acting = who === "agent" ? { __actingOrg: A.id } : {};
			const one = async (content: string) => {
				try {
					return matched(
						await importOf(content)(clientOf(w, who), w, acting, who),
					);
				} catch (error) {
					const text = `${String(error)} ${JSON.stringify((error as { data?: unknown }).data ?? "")}`;
					if (!/RBAC_DENIED|AUTH_[A-Z_]+DENIED/.test(text)) throw error;
					return "refused";
				}
			};
			const orphan = await one(ORPHAN);
			const own = await one(OWN);
			got[who] =
				orphan === "refused"
					? "refused"
					: `${orphan ? "READ" : "absent"}/${own === true ? "own" : "-"}`;
		}
		expect(got).toEqual(all("READ/own", "refused", "absent/own", "refused"));
	});

	test("every public door that reaches the four tables has a case or a reason", () => {
		const derived = deriveReadDoors(CONVEX_DIR);
		expect(derived).toEqual(
			[
				...Object.keys(CASES),
				...Object.keys(RETURNS_NO_ROW),
				// its own test below: one import per row
				"okfBundleNode:importOkfBundle",
			].sort(),
		);
	});

	test("the derivation sees a door nobody declared", () => {
		const derived = deriveReadDoors(CONVEX_DIR, {
			"undeclared.ts": `
				import { query } from "./lib/functions";
				const helper = async (ctx) => ctx.db.query("diary").collect();
				export const peek = query({ args: {}, handler: async (ctx) => helper(ctx) });
			`,
		});
		expect(derived).toContain("undeclared:peek");
	});

	for (const [name, door] of Object.entries(CASES)) {
		test(name, async () => {
			const w = await world();
			installSearcher(w);
			const got = {} as Record<Who, string>;
			for (const who of EVERYONE) got[who] = await outcome(w, door, who);
			expect(got).toEqual(door.expected);
		});
	}

	// The fleet cases above carry the operator agent proof. Without any agent or
	// organisation proof the same service account is refused at these doors.
	test.each([
		["diary:listByDateRange", api.diary.listByDateRange, range],
		["episodes:getCriticalInsights", api.episodes.getCriticalInsights, {}],
		["episodes:listEpisodes", api.episodes.listEpisodes, { namespace: teamNs }],
		["messages:listByChannel", api.messages.listByChannel, {}],
		[
			"messages:listByChannelPaginated",
			api.messages.listByChannelPaginated,
			page,
		],
		[
			"memoriesScoped:listMemoriesScoped",
			api.memoriesScoped.listMemoriesScoped,
			{ namespace: teamNs },
		],
	])("%s refuses the claimless fleet call", async (door, ref, args) => {
		const w = await world();
		const error = await clientOf(w, "master")
			.query(ref as Ref, args)
			.then(
				() => null,
				(e: unknown) => e,
			);
		const text = String((error as { data?: unknown } | null)?.data);
		expect(text).toContain("RBAC_DENIED");
		expect(text).toContain("claimless-service-account");
		expect(text).toContain(door);
	});

	test("every door serves A's own row to A, so its silence about the orphan means something", () => {
		const silent = Object.entries(CASES)
			.filter(
				([, c]) => !CLIENTS_OF_A.some((w) => c.expected[w].endsWith("/own")),
			)
			.map(([name]) => name);
		expect(silent).toEqual(NO_CLIENT_READER);
	});
});

const bundleText = async (w: World, who: Who, types: string[]) => {
	const out = (await clientOf(w, who).action(
		api.okfBundleNode.exportOkfBundle as Ref,
		{
			namespace: teamNs,
			format: "tarball",
			urlTtl: 0,
			types,
			...(who === "agent" ? { __actingOrg: A.id } : {}),
		},
	)) as { storageId: Id<"_storage"> };
	return await w.t.run(async (ctx) => {
		const blob = await ctx.storage.get(out.storageId);
		if (blob === null) throw new Error("the bundle was not stored");
		return await blob.text();
	});
};

/** A briefing and a task of `team/acme`, each once with no ID and once with A's. */
async function seedBriefingsAndTasks(w: World): Promise<void> {
	await w.t.run(async (ctx) => {
		const now = Date.now();
		for (const [content, stamp] of [
			[ORPHAN, { orgId: A.slug }],
			[OWN, { orgId: A.slug, clerkOrgId: A.id }],
		] as const) {
			await ctx.db.insert("briefingNotes", {
				title: content,
				topic: "t",
				participants: [AGENT],
				content,
				createdBy: AGENT,
				createdAt: now,
				updatedAt: now,
				...stamp,
			});
			await ctx.db.insert("tasks", {
				title: content,
				description: content,
				assignedTo: AGENT,
				createdBy: AGENT,
				priority: "low",
				status: "todo",
				createdAt: now,
				updatedAt: now,
				...stamp,
			});
		}
	});
}

describe("every family of the export is judged row by row", () => {
	for (const family of ["memory-*", "briefing-note", "task"]) {
		test(family, async () => {
			const w = await world();
			await seedBriefingsAndTasks(w);
			const seen = async (who: Who) => {
				const text = await bundleText(w, who, [family]);
				return {
					orphan: text.includes("ORPHANMARK"),
					own: text.includes("OWNMARK"),
				};
			};
			// A TASK with no ID belongs to the fleet namespace only, so no `team/`
			// bundle holds it, the fleet's included.
			expect(await seen("master")).toEqual({
				orphan: family !== "task",
				own: true,
			});
			for (const who of CLIENTS_OF_A) {
				expect(await seen(who), who).toEqual({ orphan: false, own: true });
			}
		});
	}

	for (const [tenant, expected] of [
		[A.id, ["OWN", "OWN", "OWN"]],
		// Memory and briefing only for ORPHAN: the task with no ID is in no `team/` bundle.
		["fleet", ["ORPHAN", "ORPHAN", "OWN", "OWN", "OWN"]],
	] as const) {
		test(`the durable export of tenant ${tenant}`, async () => {
			const w = await world();
			await seedBriefingsAndTasks(w);
			const jobId = "job-1";
			await w.t.run(async (ctx) => {
				const now = Date.now();
				await ctx.db.insert("okfDurableExportProgress", {
					jobId,
					orgId: tenant,
					namespace: teamNs,
					memoriesCursor: null,
					memoriesDone: false,
					briefingsCursor: null,
					briefingsDone: false,
					tasksCursor: null,
					tasksDone: false,
					memoryCount: 0,
					briefingCount: 0,
					taskCount: 0,
					stepsCompleted: 0,
					status: "running",
					createdAt: now,
					updatedAt: now,
				});
			});
			for (let stepIndex = 0; stepIndex < 3; stepIndex++) {
				await w.t.mutation(
					internal.okfBundleDurable._exportOkfBundleStepInternal,
					{ orgId: tenant, jobId, stepIndex },
				);
			}
			const written = await w.t.run(async (ctx) =>
				(await ctx.db.query("okfDurableExportEntries").collect())
					.map((e) => (e.content.includes("ORPHANMARK") ? "ORPHAN" : "OWN"))
					.sort(),
			);
			expect(written).toEqual([...expected]);
		});
	}
});

describe("a durable export job of an organisation no mapping holds", () => {
	test("writes no row", async () => {
		const w = await world();
		await seedBriefingsAndTasks(w);
		const jobId = "job-unknown";
		const orgId = "org_UNKNOWN";
		await w.t.run(async (ctx) => {
			await ctx.db.insert("okfDurableExportProgress", {
				jobId,
				orgId,
				namespace: teamNs,
				memoriesCursor: null,
				memoriesDone: false,
				briefingsCursor: null,
				briefingsDone: false,
				tasksCursor: null,
				tasksDone: false,
				memoryCount: 0,
				briefingCount: 0,
				taskCount: 0,
				stepsCompleted: 0,
				status: "running",
				createdAt: Date.now(),
				updatedAt: Date.now(),
			});
		});
		const step = (stepIndex: number) =>
			w.t.mutation(internal.okfBundleDurable._exportOkfBundleStepInternal, {
				orgId,
				jobId,
				stepIndex,
			});
		for (const stepIndex of [0, 1, 2]) await step(stepIndex);
		const written = await w.t.run(async (ctx) =>
			ctx.db.query("okfDurableExportEntries").collect(),
		);
		expect(written).toEqual([]);
	});
});

describe("the profile read fills its limit with rows the caller may read", () => {
	test("A's older row is served past newer rows with no organisation", async () => {
		const w = await world();
		await w.t.run(async (ctx) => {
			for (let i = 0; i < 30; i++) {
				await ctx.db.insert("memories", {
					namespace: teamNs,
					type: "user",
					content: `${ORPHAN} ${i}`,
					createdBy: AGENT,
					relations: [],
					isLatest: true,
					createdAt: Date.now(),
					updatedAt: Date.now(),
				});
			}
		});
		const got = (await clientOf(w, "member").query(
			api.profiles.getProfileWithMemories as Ref,
			{ orchestratorId: AGENT, namespace: teamNs, memoryLimit: 1 },
		)) as { memories: { content: string }[] };
		expect(got.memories.map((m) => m.content)).toEqual([OWN]);
	});
});

const docNs = `${teamNs}/doc1`;

/** `count` live chunks of one document, every other one with no organisation. */
async function seedChunks(t: T, count: number): Promise<void> {
	await t.run(async (ctx) => {
		for (let i = 0; i < count; i++) {
			await ctx.db.insert("memories", {
				namespace: docNs,
				type: "reference",
				content: i % 2 === 0 ? ORPHAN : OWN,
				createdBy: "system",
				relations: [],
				isLatest: true,
				createdAt: Date.now(),
				updatedAt: Date.now(),
				...(i % 2 === 0 ? {} : { clerkOrgId: A.id }),
			});
		}
	});
}

const liveChunks = (t: T) =>
	t.run(async (ctx) => {
		const rows = await ctx.db
			.query("memories")
			.withIndex("by_namespace", (x) =>
				x.eq("namespace", docNs).eq("isLatest", true),
			)
			.collect();
		return {
			orphan: rows.filter((r) => r.clerkOrgId === undefined).length,
			own: rows.filter((r) => r.clerkOrgId === A.id).length,
		};
	});

describe("a soft delete of a knowledge-base document marks only the caller's rows", () => {
	const remove = (w: World, who: Who) =>
		clientOf(w, who).action(api.kb.softDeleteDocument as Ref, {
			orgId: A.slug,
			namespace: teamNs,
			docId: "doc1",
			...(who === "agent" ? { __actingOrg: A.id } : {}),
		});

	for (const who of CLIENTS_OF_A) {
		test(`${who} of A marks A's chunk and leaves the one with no organisation`, async () => {
			const w = await world();
			await seedChunks(w.t, 2);
			expect(await remove(w, who)).toEqual({ docId: "doc1", markedCount: 1 });
			expect(await liveChunks(w.t)).toEqual({ orphan: 1, own: 0 });
		});
	}

	test("the master marks both", async () => {
		const w = await world();
		await seedChunks(w.t, 2);
		expect(await remove(w, "master")).toEqual({
			docId: "doc1",
			markedCount: 2,
		});
		expect(await liveChunks(w.t)).toEqual({ orphan: 0, own: 0 });
	});

	for (const who of ["operator", "otherOrg"] as const) {
		test(`${who} is refused and nothing is marked`, async () => {
			const w = await world();
			await seedChunks(w.t, 2);
			await expect(remove(w, who)).rejects.toThrow(/DENIED/);
			expect(await liveChunks(w.t)).toEqual({ orphan: 1, own: 1 });
		});
	}

	test("a document longer than one batch is marked to the end", async () => {
		const t = convexTest(
			schema,
			import.meta.glob("../**/*.ts"),
		) as unknown as T;
		await t.run(async (ctx) => {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: A.slug,
				clerkOrgId: A.id,
				allowedOrchestrators: [AGENT],
				scopes: ["view-own-tasks"],
				displayName: A.slug,
				isActive: true,
				createdAt: Date.now(),
			});
		});
		await seedChunks(t, 500);
		await t
			.withIdentity({
				subject: "user-member",
				org_id: A.id,
				organizationSlug: A.slug,
				org_role: "org:member",
			} as Identity)
			.action(api.kb.softDeleteDocument as Ref, {
				orgId: A.slug,
				namespace: teamNs,
				docId: "doc1",
			});
		await t.finishAllScheduledFunctions(vi.runAllTimers);
		expect(await liveChunks(t)).toEqual({ orphan: 250, own: 0 });
	});
});

describe("a second ingest of a document retires only the caller's chunks", () => {
	const reingest = async (who: Who) => {
		const w = await world();
		await seedChunks(w.t, 2);
		const otherOrgs = await w.t.run(async (ctx) =>
			ctx.db.insert("memories", {
				namespace: docNs,
				type: "reference",
				content: "BMARK",
				createdBy: "system",
				relations: [],
				isLatest: true,
				createdAt: Date.now(),
				updatedAt: Date.now(),
				clerkOrgId: B.id,
			}),
		);
		const [noOrg, own] = await w.t.run(async (ctx) => {
			const rows = await ctx.db.query("memories").collect();
			return [ORPHAN, OWN].map(
				(c) => rows.find((r) => r.namespace === docNs && r.content === c)?._id,
			);
		});
		await ingest(
			clientOf(w, who),
			w,
			who === "agent" ? { __actingOrg: A.id } : {},
		);
		return await w.t.run(async (ctx) => {
			const live = async (id: Id<"memories"> | undefined) =>
				id === undefined ? undefined : (await ctx.db.get(id))?.isLatest;
			return {
				noOrg: await live(noOrg),
				otherOrg: await live(otherOrgs),
				own: await live(own),
			};
		});
	};

	for (const who of ["admin", "agent"] as const) {
		test(`${who} of A`, async () => {
			expect(await reingest(who)).toEqual({
				noOrg: true,
				otherOrg: true,
				own: false,
			});
		});
	}

	test("the fleet master retires all three", async () => {
		expect(await reingest("master")).toEqual({
			noOrg: false,
			otherOrg: false,
			own: false,
		});
	});
});

/** The same content three ways: no organisation, B's, and (when asked) A's own. */
async function seedDuplicates(w: World): Promise<void> {
	await w.t.run(async (ctx) => {
		const now = Date.now();
		for (const [content, clerkOrgId] of [
			["NOORG-COPY", undefined],
			["B-COPY", B.id],
			["A-COPY", A.id],
		] as const) {
			const stamp = clerkOrgId === undefined ? {} : { clerkOrgId };
			await ctx.db.insert("memories", {
				namespace: teamNs,
				type: "reference",
				content,
				createdBy: AGENT,
				relations: [],
				isLatest: true,
				createdAt: now,
				updatedAt: now,
				...stamp,
			});
			await ctx.db.insert("briefingNotes", {
				title: content,
				topic: "daily",
				participants: [],
				content,
				createdBy: AGENT,
				createdAt: now,
				updatedAt: now,
				orgId: A.slug,
				...stamp,
			});
			await ctx.db.insert("tasks", {
				title: content,
				description: content,
				project: "p",
				// not on A's roster: the organisation still finds its own row again
				assignedTo: "zed",
				createdBy: AGENT,
				priority: "low",
				status: "todo",
				createdAt: now,
				updatedAt: now,
				orgId: A.slug,
				...stamp,
			});
		}
	});
}

const bundleOf = (content: string) => [
	{
		path: "memories/m.md",
		content: `---\ntype: memory-reference\ncreatedBy: ${AGENT}\n---\n${content}`,
	},
	{
		path: "briefing-notes/b.md",
		content: `---\ntype: briefing-note\ntitle: ${content}\ntopic: daily\n---\n${content}`,
	},
	{
		path: "tasks/t.md",
		content: `---\ntype: task\ntitle: ${content}\nproject: p\nassignedTo: ${AGENT}\ncreatedBy: ${AGENT}\n---\n${content}`,
	},
];

describe("the import takes as a duplicate only a row the importer may read", () => {
	const importAs = async (w: World, who: Who, content: string) => {
		const tarball = await packTarball(bundleOf(content));
		const storageId = await w.t.run(async (ctx) => {
			const id = await ctx.storage.store(new Blob([new Uint8Array(tarball)]));
			await ctx.db.insert("kbUploads", {
				storageId: id,
				orgId: A.slug,
				clerkOrgId: A.id,
				createdAt: Date.now(),
			});
			return id;
		});
		return (await clientOf(w, who).action(
			api.okfBundleNode.importOkfBundle as Ref,
			{
				storageId,
				targetNamespace: teamNs,
				mode: "merge",
				...(who === "agent" ? { __actingOrg: A.id } : {}),
			},
		)) as {
			imported: { memories: number; briefings: number; tasks: number };
			skipped: number;
		};
	};
	const inserted = { memories: 1, briefings: 1, tasks: 1 };
	const none = { memories: 0, briefings: 0, tasks: 0 };

	for (const who of ["admin", "agent"] as const) {
		for (const content of ["NOORG-COPY", "B-COPY"]) {
			test(`${who} of A importing ${content} writes A's own rows, once`, async () => {
				const w = await world();
				await seedDuplicates(w);
				const first = await importAs(w, who, content);
				expect(first.imported).toEqual(inserted);
				expect(first.skipped).toBe(0);
				const again = await importAs(w, who, content);
				expect(again.imported).toEqual(none);
				expect(again.skipped).toBe(3);
				const stamps = await w.t.run(async (ctx) =>
					(await ctx.db.query("memories").collect())
						.filter((r) => r.content === content)
						.map((r) => r.clerkOrgId ?? "none"),
				);
				expect(stamps).toContain(A.id);
				expect(stamps).toHaveLength(2);
			});
		}

		test(`${who} of A: A's own rows are duplicates`, async () => {
			const w = await world();
			await seedDuplicates(w);
			const got = await importAs(w, who, "A-COPY");
			expect(got.imported).toEqual(none);
			expect(got.skipped).toBe(3);
		});
	}

	test("the fleet master takes every one of them as a duplicate", async () => {
		const w = await world();
		await seedDuplicates(w);
		// A task with no ID, or with another organisation's ID, is not in the team
		// namespace whatever its slug says, so it is no duplicate there.
		for (const [content, skipped] of [
			["NOORG-COPY", 2],
			["B-COPY", 2],
			["A-COPY", 3],
		] as const) {
			expect((await importAs(w, "master", content)).skipped, content).toBe(skipped);
		}
	});

	test("A's row behind more than a page of others is still found, at both checks", async () => {
		const w = await world();
		const hash = "same-hash";
		const own = await w.t.run(async (ctx) => {
			const now = Date.now();
			const add = (clerkOrgId?: string) =>
				ctx.db.insert("memories", {
					namespace: teamNs,
					type: "reference",
					content: "DEEP",
					contentHash: hash,
					createdBy: AGENT,
					relations: [],
					isLatest: true,
					createdAt: now,
					updatedAt: now,
					...(clerkOrgId === undefined ? {} : { clerkOrgId }),
				});
			for (let i = 0; i < 300; i++) await add(i % 2 === 0 ? undefined : B.id);
			return await add(A.id);
		});
		const replay = await w.t.mutation(
			internal.okfBundle._insertImportedMemory,
			{
				namespace: teamNs,
				type: "reference",
				content: "DEEP",
				createdBy: AGENT,
				contentHash: hash,
				now: 1,
			},
		);
		expect(replay).toBe(own);
		expect((await importAs(w, "admin", "DEEP")).imported.memories).toBe(0);
	});

	const clientReader = { isMaster: false, fleetWide: false, orgClerkId: A.id };

	test("a briefing replay is not answered by a row with no organisation", async () => {
		const w = await world();
		const hash = "briefing-hash";
		const stored = await w.t.run(async (ctx) =>
			ctx.db.insert("briefingNotes", {
				title: "HELD",
				topic: "daily",
				participants: [],
				content: "HELD",
				contentHash: hash,
				createdBy: AGENT,
				createdAt: Date.now(),
				updatedAt: Date.now(),
				orgId: A.slug,
			}),
		);
		const written = await w.t.mutation(
			internal.okfBundle._insertImportedBriefing,
			{
				namespace: teamNs,
				title: "HELD",
				topic: "daily",
				participants: [],
				content: "HELD",
				createdBy: AGENT,
				contentHash: hash,
				reader: clientReader,
				now: 1,
			},
		);
		expect(written).not.toBe(stored);
		const row = await w.t.run(async (ctx) => ctx.db.get(written));
		expect(row?.clerkOrgId).toBe(A.id);
	});

	test("a task replay is not answered by a row with no organisation", async () => {
		const w = await world();
		const hash = "task-hash";
		const stored = await w.t.run(async (ctx) =>
			ctx.db.insert("tasks", {
				title: "HELD",
				description: "HELD",
				project: "p",
				assignedTo: AGENT,
				createdBy: AGENT,
				priority: "low",
				status: "todo",
				contentHash: hash,
				createdAt: Date.now(),
				updatedAt: Date.now(),
				orgId: A.slug,
			}),
		);
		const written = await w.t.mutation(internal.okfBundle._insertImportedTask, {
			namespace: teamNs,
			title: "HELD",
			description: "HELD",
			project: "p",
			assignedTo: AGENT,
			priority: "low",
			status: "todo",
			createdBy: AGENT,
			contentHash: hash,
			reader: clientReader,
			now: 1,
		});
		expect(written).not.toBe(stored);
		const row = await w.t.run(async (ctx) => ctx.db.get(written));
		expect(row?.clerkOrgId).toBe(A.id);
	});
});

describe("the operator organisation keeps its read of rows with no organisation", () => {
	const opNs = `team/${OP.slug}`;
	const seed = async () => {
		const w = await world();
		const ids = await w.t.run(async (ctx) => {
			const now = Date.now();
			const memory = (content: string, clerkOrgId?: string) =>
				ctx.db.insert("memories", {
					namespace: opNs,
					type: "reference",
					content,
					createdBy: "pi",
					relations: [],
					isLatest: true,
					createdAt: now,
					updatedAt: now,
					...(clerkOrgId === undefined ? {} : { clerkOrgId }),
				});
			const orphan = await memory("OPNOORG");
			const foreign = await memory("BMARK", B.id);
			await ctx.db.insert("briefingNotes", {
				title: "OPBRIEF",
				topic: "t",
				participants: [],
				content: "OPBRIEF",
				createdBy: "pi",
				createdAt: now,
				updatedAt: now,
				orgId: OP.slug,
			});
			await ctx.db.insert("tasks", {
				title: "OPTASK",
				description: "OPTASK",
				project: "p",
				assignedTo: "pi",
				createdBy: "pi",
				priority: "low",
				status: "todo",
				createdAt: now,
				updatedAt: now,
				orgId: OP.slug,
			});
			return { orphan, foreign };
		});
		__setRagSearcherForTests((async () => ({
			results: [ids.orphan, ids.foreign].map((id) => ({
				entryId: id,
				score: 0.9,
				content: [{ text: id }],
			})),
			entries: [ids.orphan, ids.foreign].map((id) => ({
				entryId: id,
				key: id,
				filterValues: [
					{ name: "namespace", value: opNs },
					{ name: "type", value: "reference" },
					{ name: "isLatest", value: "true" },
				],
			})),
		})) as unknown as Parameters<typeof __setRagSearcherForTests>[0]);
		return { w, ids };
	};
	const callers = (w: World) => ({
		member: {
			client: w.t.withIdentity({
				subject: "user-opm",
				org_id: OP.id,
				organizationSlug: OP.slug,
				org_role: "org:member",
			} as Identity),
			acting: {},
			actor: {},
		},
		agent: {
			client: w.t.withIdentity({ subject: SERVICE } as Identity),
			acting: { __actingOrg: OP.id },
			actor: { verifiedActor: { agentId: w.opPi, orgSlug: OP.slug } },
		},
	});

	for (const who of ["member", "agent"] as const) {
		test(`its ${who}: search, export and profile; never a row of another organisation`, async () => {
			const { w, ids } = await seed();
			const { client, acting, actor } = callers(w)[who];
			for (const door of ["recall", "textSearch", "hybridSearch"] as const) {
				const found = JSON.stringify(
					await client.action(api.search[door] as Ref, {
						query: "q",
						namespace: opNs,
						...actor,
						...acting,
					}),
				);
				expect(found, door).toContain(ids.orphan);
				expect(found, door).not.toContain(ids.foreign);
			}
			const profile = JSON.stringify(
				await client.query(api.profiles.getProfileWithMemories as Ref, {
					orchestratorId: "pi",
					namespace: opNs,
					...actor,
					...acting,
				}),
			);
			expect(profile).toContain("OPNOORG");
			expect(profile).not.toContain("BMARK");
			const out = (await client.action(
				api.okfBundleNode.exportOkfBundle as Ref,
				{ namespace: opNs, format: "tarball", urlTtl: 0, ...acting },
			)) as { storageId: Id<"_storage"> };
			const bundle = await w.t.run(async (ctx) =>
				(await ctx.storage.get(out.storageId))?.text(),
			);
			expect(bundle).toContain("OPNOORG");
			expect(bundle).toContain("OPBRIEF");
			// The operator's task with no ID is the fleet namespace's, not its team's.
			expect(bundle).not.toContain("OPTASK");
			expect(bundle).not.toContain("BMARK");
		});

		test(`its ${who} reads no such row by ID`, async () => {
			const { w, ids } = await seed();
			const { client, acting } = callers(w)[who];
			const got = await client.query(api.memories.getMemory as Ref, {
				memoryId: ids.orphan,
				...acting,
			});
			expect(got).toBeNull();
		});
	}

	test("a member of a client organisation gets no such row from its own namespace", async () => {
		const { w } = await seed();
		const got = await clientOf(w, "member").query(
			api.profiles.getProfileWithMemories as Ref,
			{ orchestratorId: AGENT, namespace: teamNs },
		);
		expect(JSON.stringify(got)).toContain("OWNMARK");
		expect(JSON.stringify(got)).not.toContain("ORPHANMARK");
	});
});

describe("a bundle reader holding no organisation ID reads no row", () => {
	for (const door of [
		"_fetchMemoriesForBundle",
		"_fetchBriefingNotesForBundle",
		"_fetchTasksForBundle",
	] as const) {
		test(door, async () => {
			const w = await world();
			await seedDuplicates(w);
			const got = await w.t.query(internal.okfBundle[door], {
				namespace: teamNs,
				reader: { isMaster: false, fleetWide: false },
				paginationOpts: { numItems: 50, cursor: null },
			});
			expect(got.page).toEqual([]);
		});
	}
});

describe("the profile read never exceeds its limit", () => {
	test("returns at most memoryLimit rows", async () => {
		const w = await world();
		await seedChunks(w.t, 0);
		await w.t.run(async (ctx) => {
			for (let i = 0; i < 7; i++) {
				await ctx.db.insert("memories", {
					namespace: teamNs,
					type: "reference",
					content: `n${i}`,
					createdBy: AGENT,
					relations: [],
					isLatest: true,
					createdAt: Date.now(),
					updatedAt: Date.now(),
					clerkOrgId: A.id,
				});
			}
		});
		for (const memoryLimit of [1, 3]) {
			const got = (await clientOf(w, "member").query(
				api.profiles.getProfileWithMemories as Ref,
				{ orchestratorId: AGENT, namespace: teamNs, memoryLimit },
			)) as { memories: unknown[] };
			expect(got.memories).toHaveLength(memoryLimit);
		}
	});
});

describe("a caller whose organisation has no ID starts no durable export", () => {
	test("is refused, and no job is filed", async () => {
		const w = await world();
		await w.t.run(async (ctx) => {
			await ctx.db.insert("client_org_mapping", {
				clerkOrgSlug: "noid",
				allowedOrchestrators: [],
				scopes: ["view-own-tasks"],
				displayName: "noid",
				isActive: true,
				createdAt: Date.now(),
			});
		});
		await expect(
			w.t
				.withIdentity({
					subject: "user-noid",
					org_id: "org_NOID",
					organizationSlug: "noid",
				} as Identity)
				.mutation(api.okfBundleDurable.startOkfBundleExportDurable as Ref, {
					namespace: "team/noid",
					totalSteps: 3,
				}),
		).rejects.toThrow(/RBAC_DENIED/);
		expect(
			await w.t.run(async (ctx) =>
				ctx.db.query("okfDurableExportProgress").collect(),
			),
		).toEqual([]);
	});
});
