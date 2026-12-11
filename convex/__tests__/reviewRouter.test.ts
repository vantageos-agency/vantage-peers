/// <reference types="vite/client" />
// reviewRouter.shadowRoute: the SHADOW action. Network is stubbed (global fetch);
// nothing here reaches GitHub or the gateway.
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import schema from "../schema";

const modules = Object.fromEntries(
	Object.entries(import.meta.glob("../**/*.ts")).filter(
		([path]) =>
			!path.includes("ragSync") &&
			!path.includes("search") &&
			!path.includes("backfill"),
	),
);

const KEY = "test-gateway-key-MUST-NEVER-APPEAR-9f3a";
const TAG = "[review-router-shadow-log]";
const ARGS = {
	repoFullName: "vantageos-agency/vantage-peers",
	prNumber: 1234,
	title: "a pull request",
	body: "the description",
	headSha: "abc1234def5678",
};

type FileFx = { filename: string; status: string; patch?: string };
type Probs = { docs_only: number; touches_auth: number; adds_tests: number };

const jevAnswer = (p: Probs) => ({
	answers: {
		docs_only: { probability: p.docs_only },
		touches_auth: { probability: p.touches_auth },
		adds_tests: { probability: p.adds_tests },
	},
});

type Handlers = {
	files?: FileFx[] | ((page: number) => FileFx[]);
	jev?: (state: string, call: number) => Response | Promise<Response>;
};

function stubFetch({ files = [], jev }: Handlers) {
	const calls: { url: string; init?: RequestInit }[] = [];
	let jevCalls = 0;
	const fn = vi.fn(
		async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
			const url = String(input);
			calls.push({ url, ...(init ? { init } : {}) });
			if (url.startsWith("https://api.github.com/")) {
				const page = Number(new URL(url).searchParams.get("page") ?? "1");
				const list =
					typeof files === "function" ? files(page) : page === 1 ? files : [];
				return new Response(JSON.stringify(list), { status: 200 });
			}
			if (url === "https://ai-gateway.vercel.sh/v4/ai/evaluation-model") {
				jevCalls += 1;
				const state = JSON.parse(String(init?.body)).state as string;
				if (!jev) throw new Error("jev handler missing");
				return await jev(state, jevCalls);
			}
			throw new Error(`unexpected fetch ${url}`);
		},
	);
	vi.stubGlobal("fetch", fn);
	return { calls, jevCalls: () => jevCalls };
}

const ok = (p: Probs) =>
	new Response(JSON.stringify(jevAnswer(p)), { status: 200 });

const makeT = () => convexTest(schema, modules);
const logRows = (t: ReturnType<typeof makeT>) =>
	t.run(async (ctx) => {
		const all = await ctx.db.query("memories").collect();
		return all.filter((m) => m.content.startsWith(TAG));
	});

const parsed = (content: string) =>
	JSON.parse(content.slice(TAG.length).trim());

const run = async (h: Handlers) => {
	const t = makeT();
	const net = stubFetch(h);
	await t.action(internal.reviewRouter.shadowRoute, ARGS);
	const rows = await logRows(t);
	return {
		t,
		net,
		rows,
		log: rows.length === 1 ? parsed(rows[0].content) : null,
	};
};

beforeEach(() => {
	vi.useFakeTimers();
	process.env.GITHUB_TOKEN = "gh-token-for-test";
	process.env.AI_GATEWAY_API_KEY = KEY;
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	delete process.env.GITHUB_TOKEN;
	delete process.env.AI_GATEWAY_API_KEY;
});

describe("reviewRouter.shadowRoute routes", () => {
	test("doc PR -> skip, one tagged log row in project/vantage-peers (reference)", async () => {
		const { rows, log } = await run({
			files: [{ filename: "docs/a.md", status: "modified", patch: "+hello" }],
			jev: () => ok({ docs_only: 0.97, touches_auth: 0.01, adds_tests: 0.0 }),
		});
		expect(rows).toHaveLength(1);
		expect(rows[0].namespace).toBe("project/vantage-peers");
		expect(rows[0].type).toBe("reference");
		expect(rows[0].content.startsWith(TAG)).toBe(true);
		expect(rows[0].content.includes("\n")).toBe(false);
		expect(log.route).toBe("skip");
		expect(log.repo).toBe(ARGS.repoFullName);
		expect(log.pr).toBe(ARGS.prNumber);
		expect(log.headSha).toBe(ARGS.headSha);
		expect(log.states).toBe(1);
		expect(typeof log.latencyMs).toBe("number");
		expect(log.signals).toEqual({ schemaChanged: false, testsDeleted: false });
		expect(log.probabilities.docs_only).toBe(0.97);
	});

	test("live 200 body is parsed: docs_only 0.99 -> skip", async () => {
		const live200 = (p: number) => ({ type: "boolean", probability: p });
		const body = {
			answers: {
				docs_only: live200(0.99),
				touches_auth: live200(0),
				adds_tests: live200(0),
			},
			model: "typesafe-ai/jev",
			rounding: { probabilityDecimals: 2, scoreDecimals: 2 },
			usage: { inputTokens: 361, outputTokens: 21 },
			warnings: [],
		};
		const { log } = await run({
			files: [
				{ filename: "README.md", status: "modified", patch: "-teh\n+the" },
			],
			jev: () => new Response(JSON.stringify(body), { status: 200 }),
		});
		expect(log.probabilities.docs_only).toBe(0.99);
		expect(log.route).toBe("skip");
	});

	test("auth PR (touches_auth 0.99) -> security", async () => {
		const { log } = await run({
			files: [{ filename: "convex/auth.ts", status: "modified", patch: "+x" }],
			jev: () => ok({ docs_only: 0.0, touches_auth: 0.99, adds_tests: 0.1 }),
		});
		expect(log.route).toBe("security");
		expect(log.toConfirm).toBe(false);
	});

	test("uncertain critical (0.5) -> review, toConfirm", async () => {
		const { log } = await run({
			files: [{ filename: "src/a.ts", status: "modified", patch: "+x" }],
			jev: () => ok({ docs_only: 0.1, touches_auth: 0.5, adds_tests: 0.1 }),
		});
		expect(log.route).toBe("review");
		expect(log.toConfirm).toBe(true);
	});

	test("schema.ts changed with docs_only 0.9 -> review toConfirm (command signal beats skip)", async () => {
		const { log } = await run({
			files: [
				{ filename: "convex/schema.ts", status: "modified", patch: "+x" },
			],
			jev: () => ok({ docs_only: 0.9, touches_auth: 0.0, adds_tests: 0.0 }),
		});
		expect(log.route).toBe("review");
		expect(log.toConfirm).toBe(true);
		expect(log.signals.schemaChanged).toBe(true);
	});
});

describe("reviewRouter.shadowRoute failures never remove a review", () => {
	const files: FileFx[] = [
		{ filename: "docs/a.md", status: "modified", patch: "+x" },
	];

	test("gateway fetch rejects -> review, reason names the failure, no key anywhere", async () => {
		const { rows, log } = await run({
			files,
			jev: () => {
				throw new TypeError("network down");
			},
		});
		expect(log.route).toBe("review");
		expect(log.probabilities).toBeNull();
		expect(log.reasons.join(" ")).toContain("network down");
		expect(rows[0].content).not.toContain(KEY);
	});

	test("gateway 500 -> review naming HTTP 500", async () => {
		const { rows, log } = await run({
			files,
			jev: () => new Response(`upstream said ${KEY}`, { status: 500 }),
		});
		expect(log.route).toBe("review");
		expect(log.reasons.join(" ")).toContain("500");
		expect(rows[0].content).not.toContain(KEY);
	});

	test("unparseable answer -> review", async () => {
		const { log } = await run({
			files,
			jev: () => new Response("not json", { status: 200 }),
		});
		expect(log.route).toBe("review");
		expect(log.reasons.join(" ")).toMatch(/unparseable|invalid|missing/i);
	});

	test("answer missing a question -> review", async () => {
		const { log } = await run({
			files,
			jev: () =>
				new Response(
					JSON.stringify({ answers: { docs_only: { probability: 0.99 } } }),
					{
						status: 200,
					},
				),
		});
		expect(log.route).toBe("review");
	});

	test("probability out of [0,1] -> review", async () => {
		const { log } = await run({
			files,
			jev: () => ok({ docs_only: 7, touches_auth: 0, adds_tests: 0 }),
		});
		expect(log.route).toBe("review");
	});

	test("missing AI_GATEWAY_API_KEY -> review, and the gateway is never called", async () => {
		delete process.env.AI_GATEWAY_API_KEY;
		const { net, log } = await run({
			files,
			jev: () => ok({ docs_only: 1, touches_auth: 0, adds_tests: 0 }),
		});
		expect(log.route).toBe("review");
		expect(log.reasons.join(" ")).toContain("AI_GATEWAY_API_KEY");
		expect(net.jevCalls()).toBe(0);
	});

	test("GitHub files fetch fails -> review, naming it", async () => {
		const t = makeT();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("nope", { status: 403 })),
		);
		await t.action(internal.reviewRouter.shadowRoute, ARGS);
		const rows = await logRows(t);
		expect(rows).toHaveLength(1);
		const log = parsed(rows[0].content);
		expect(log.route).toBe("review");
		expect(log.reasons.join(" ")).toContain("403");
	});

	test("live 400 body (type noul refused) -> review naming HTTP 400, body not echoed", async () => {
		const live400 = {
			error: {
				message:
					"Invalid discriminator value. Expected 'choice' | 'score' | 'boolean' | 'box'",
				path: ["questions", "docs_only", "type"],
				type: "invalid_request_error",
			},
		};
		const { rows, log } = await run({
			files,
			jev: () => new Response(JSON.stringify(live400), { status: 400 }),
		});
		expect(log.route).toBe("review");
		expect(log.probabilities).toBeNull();
		expect(log.reasons.join(" ")).toContain("HTTP 400");
		expect(rows[0].content).not.toContain("discriminator");
	});

	test("answers without a numeric probability (noul or top-level map) are failures, not read", async () => {
		const noul = {
			answers: {
				docs_only: { noul: 0.99 },
				touches_auth: { noul: 0 },
				adds_tests: { noul: 0 },
			},
		};
		const flat = {
			docs_only: { probability: 0.99 },
			touches_auth: { probability: 0 },
			adds_tests: { probability: 0 },
		};
		for (const body of [noul, flat]) {
			const { log } = await run({
				files,
				jev: () => new Response(JSON.stringify(body), { status: 200 }),
			});
			expect(log.route).toBe("review");
			expect(log.probabilities).toBeNull();
		}
	});

	test("gateway request carries the documented headers and three boolean questions", async () => {
		const { net } = await run({
			files,
			jev: () => ok({ docs_only: 0.9, touches_auth: 0, adds_tests: 0 }),
		});
		const call = net.calls.find((c) => c.url.includes("ai-gateway.vercel.sh"));
		const headers = call?.init?.headers as Record<string, string>;
		expect(headers["ai-model-id"]).toBe("typesafe-ai/jev");
		expect(headers["ai-gateway-protocol-version"]).toBe("0.0.1");
		expect(headers["ai-gateway-auth-method"]).toBe("api-key");
		expect(headers["ai-evaluation-model-specification-version"]).toBe("4");
		expect(headers.Authorization).toBe(`Bearer ${KEY}`);
		const body = JSON.parse(String(call?.init?.body));
		expect(Object.keys(body.questions).sort()).toEqual([
			"adds_tests",
			"docs_only",
			"touches_auth",
		]);
		for (const q of Object.values(body.questions) as {
			type: string;
			criteria: { true: string; false: string };
		}[]) {
			expect(q.type).toBe("boolean");
			expect(typeof q.criteria.true).toBe("string");
			expect(typeof q.criteria.false).toBe("string");
		}
	});
});

describe("reviewRouter.shadowRoute large diffs", () => {
	test("a 60,000-character diff over 2 files is split per file (states > 1), not truncated into one", async () => {
		const files: FileFx[] = [
			{ filename: "a.ts", status: "modified", patch: "a".repeat(30000) },
			{ filename: "b.ts", status: "modified", patch: "b".repeat(30000) },
		];
		const seen: string[] = [];
		const { net, log } = await run({
			files,
			jev: (state) => {
				seen.push(state);
				return ok({ docs_only: 0.1, touches_auth: 0.1, adds_tests: 0.1 });
			},
		});
		expect(log.states).toBe(2);
		expect(net.jevCalls()).toBe(2);
		expect(seen.some((s) => s.includes("a".repeat(30000)))).toBe(true);
		expect(seen.some((s) => s.includes("b".repeat(30000)))).toBe(true);
	});

	test("aggregate across states: docs_only=min, touches_auth=max, adds_tests=max", async () => {
		const files: FileFx[] = [
			{ filename: "a.ts", status: "modified", patch: "a".repeat(30000) },
			{ filename: "b.ts", status: "modified", patch: "b".repeat(30000) },
		];
		const { log } = await run({
			files,
			jev: (_state, call) =>
				call === 1
					? ok({ docs_only: 0.2, touches_auth: 0.1, adds_tests: 0.9 })
					: ok({ docs_only: 0.9, touches_auth: 0.8, adds_tests: 0.1 }),
		});
		expect(log.probabilities).toEqual({
			docs_only: 0.2,
			touches_auth: 0.8,
			adds_tests: 0.9,
		});
		expect(log.route).toBe("security");
	});

	test("split README + code PR is never skip: README state docs_only 0.99, code state 0.02 -> review", async () => {
		const files: FileFx[] = [
			{ filename: "README.md", status: "modified", patch: "r".repeat(30000) },
			{ filename: "src/code.ts", status: "modified", patch: "c".repeat(30000) },
		];
		const { log } = await run({
			files,
			jev: (state) =>
				state.includes("FILE: README.md")
					? ok({ docs_only: 0.99, touches_auth: 0, adds_tests: 0 })
					: ok({ docs_only: 0.02, touches_auth: 0, adds_tests: 0 }),
		});
		expect(log.states).toBe(2);
		expect(log.probabilities.docs_only).toBe(0.02);
		expect(log.route).toBe("review");
	});

	test("split PR where every file state is documentation still skips", async () => {
		const files: FileFx[] = [
			{ filename: "docs/a.md", status: "modified", patch: "a".repeat(30000) },
			{ filename: "docs/b.md", status: "modified", patch: "b".repeat(30000) },
		];
		const { log } = await run({
			files,
			jev: () => ok({ docs_only: 0.95, touches_auth: 0, adds_tests: 0 }),
		});
		expect(log.route).toBe("skip");
	});

	test("one state failing fails the whole route to review", async () => {
		const files: FileFx[] = [
			{ filename: "a.ts", status: "modified", patch: "a".repeat(30000) },
			{ filename: "b.ts", status: "modified", patch: "b".repeat(30000) },
		];
		const { log } = await run({
			files,
			jev: (_s, call) =>
				call === 1
					? ok({ docs_only: 0.99, touches_auth: 0, adds_tests: 0 })
					: new Response("x", { status: 502 }),
		});
		expect(log.route).toBe("review");
		expect(log.reasons.join(" ")).toContain("502");
	});

	test("GitHub files are paginated", async () => {
		const page1: FileFx[] = Array.from({ length: 100 }, (_, i) => ({
			filename: `docs/f${i}.md`,
			status: "modified",
			patch: "+x",
		}));
		const page2: FileFx[] = [
			{ filename: "convex/schema.ts", status: "modified", patch: "+y" },
		];
		const { log } = await run({
			files: (page) => (page === 1 ? page1 : page === 2 ? page2 : []),
			jev: () => ok({ docs_only: 0.9, touches_auth: 0, adds_tests: 0 }),
		});
		expect(log.signals.schemaChanged).toBe(true);
		expect(log.route).toBe("review");
		expect(log.toConfirm).toBe(true);
	});
});
