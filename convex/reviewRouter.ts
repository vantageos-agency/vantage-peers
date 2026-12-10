// Review router, SHADOW ONLY (task k17b6g1a8fbb221xaa9qrb5zhd8ej8gr).
//
// For every pull request opened or pushed to, compute a routing decision
// (skip / security / review) and LOG it. It creates and changes no task: the
// review task is created by convex/http.ts exactly as before, this runs beside
// it. A model that cannot answer never removes a review (decideRoute).
//
// Log destination: one VantagePeers memory, namespace "project/vantage-peers",
// type "reference", content "[review-router-shadow-log] {json}". Written with
// the same internal writer the knowledge-base ingest uses (kbMutations.insertChunk)
// plus the RAG embedding job that store_memory schedules.

import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import {
	buildStates,
	type CommandSignals,
	commandSignals,
	decideRoute,
	type RouterProbabilities,
} from "./lib/reviewRouterPolicy";

export const SHADOW_LOG_TAG = "[review-router-shadow-log]";
export const SHADOW_LOG_NAMESPACE = "project/vantage-peers";

const GATEWAY_URL = "https://ai-gateway.vercel.sh/v4/ai/evaluation-model";
const GATEWAY_TIMEOUT_MS = 20_000;
const GITHUB_TIMEOUT_MS = 20_000;
const FILES_PER_PAGE = 100;
const MAX_PAGES = 10;
const MAX_STATES = 40;
const STATE_CONCURRENCY = 5;

type PrFile = { filename: string; status: string; patch?: string };

// Boolean question shape measured against the live gateway (probe 2026-12-10
// 09:18Z, POST /v4/ai/evaluation-model): type "boolean" with
// { instructions, criteria: { true, false } } answers HTTP 200
// { answers: { <q>: { type: "boolean", probability } } }; type "noul" is refused
// with HTTP 400 (the public jev-review client uses a different endpoint).
const QUESTIONS = {
	docs_only: {
		type: "boolean",
		instructions:
			"Does this pull request change only documentation (Markdown, comments, README, changelog or other prose) and nothing that is executed, configured, built, tested or deployed? Answer yes only if every changed file is documentation.",
		criteria: {
			true: "Every change is documentation only; no code, configuration, build, test or deployment file changes behaviour.",
			false:
				"At least one change touches code, configuration, build, tests, schema or deployment.",
		},
	},
	touches_auth: {
		type: "boolean",
		instructions:
			"Does this pull request change authentication, authorization, sessions, tokens or credential handling (who a caller is, what a caller may do, how secrets or tokens are issued, stored, checked or rotated)?",
		criteria: {
			true: "The change alters how identity, permission, sessions, tokens or credentials are decided, issued, stored or checked.",
			false:
				"The change does not touch identity, permission, sessions, tokens or credential handling.",
		},
	},
	adds_tests: {
		type: "boolean",
		instructions:
			"Does this pull request add or modify automated tests (unit, integration or end-to-end test files or their fixtures)?",
		criteria: {
			true: "At least one automated test is added or modified.",
			false: "No automated test is added or modified.",
		},
	},
} as const;

const QUESTION_KEYS = ["docs_only", "touches_auth", "adds_tests"] as const;

class RouterFailure extends Error {}

function isRecord(x: unknown): x is Record<string, unknown> {
	return typeof x === "object" && x !== null;
}

/** A failure text is built from status codes and error names only; this is the belt over those braces. */
function scrub(
	text: string,
	secrets: ReadonlyArray<string | undefined>,
): string {
	let out = text;
	for (const s of secrets) {
		if (s !== undefined && s.length > 0) out = out.split(s).join("[redacted]");
	}
	return out;
}

async function timedFetch(
	url: string,
	init: RequestInit,
	ms: number,
): Promise<Response> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), ms);
	try {
		return await fetch(url, { ...init, signal: controller.signal });
	} finally {
		clearTimeout(timer);
	}
}

function errName(e: unknown): string {
	if (e instanceof Error)
		return e.name === "AbortError" ? "timeout" : `${e.name}: ${e.message}`;
	return "unknown error";
}

async function fetchPrFiles(
	repoFullName: string,
	prNumber: number,
	token: string,
): Promise<PrFile[]> {
	const files: PrFile[] = [];
	for (let page = 1; page <= MAX_PAGES; page++) {
		let res: Response;
		try {
			res = await timedFetch(
				`https://api.github.com/repos/${repoFullName}/pulls/${prNumber}/files?per_page=${FILES_PER_PAGE}&page=${page}`,
				{
					headers: {
						Authorization: `Bearer ${token}`,
						Accept: "application/vnd.github+json",
						"X-GitHub-Api-Version": "2022-11-28",
					},
				},
				GITHUB_TIMEOUT_MS,
			);
		} catch (e) {
			throw new RouterFailure(`GitHub files fetch failed (${errName(e)})`);
		}
		if (!res.ok)
			throw new RouterFailure(`GitHub files fetch failed (HTTP ${res.status})`);
		let list: unknown;
		try {
			list = await res.json();
		} catch {
			throw new RouterFailure("GitHub files response unparseable");
		}
		if (!Array.isArray(list))
			throw new RouterFailure("GitHub files response is not a list");
		for (const f of list) {
			if (
				!isRecord(f) ||
				typeof f.filename !== "string" ||
				typeof f.status !== "string"
			) {
				throw new RouterFailure(
					"GitHub files response has an entry without filename/status",
				);
			}
			files.push({
				filename: f.filename,
				status: f.status,
				...(typeof f.patch === "string" ? { patch: f.patch } : {}),
			});
		}
		if (list.length < FILES_PER_PAGE) return files;
	}
	throw new RouterFailure(
		`pull request has more than ${MAX_PAGES * FILES_PER_PAGE} changed files; not read in full`,
	);
}

function probabilityOf(answer: unknown): number | null {
	if (!isRecord(answer) || typeof answer.probability !== "number") return null;
	const p = answer.probability;
	return Number.isFinite(p) && p >= 0 && p <= 1 ? p : null;
}

async function askJev(
	state: string,
	apiKey: string,
): Promise<RouterProbabilities> {
	let res: Response;
	try {
		res = await timedFetch(
			GATEWAY_URL,
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${apiKey}`,
					"Content-Type": "application/json",
					"ai-gateway-protocol-version": "0.0.1",
					"ai-gateway-auth-method": "api-key",
					"ai-evaluation-model-specification-version": "4",
					"ai-model-id": "typesafe-ai/jev",
				},
				body: JSON.stringify({ state, questions: QUESTIONS }),
			},
			GATEWAY_TIMEOUT_MS,
		);
	} catch (e) {
		throw new RouterFailure(`gateway request failed (${errName(e)})`);
	}
	// The response body is never read into a failure text: only the status.
	if (!res.ok) throw new RouterFailure(`gateway answered HTTP ${res.status}`);
	let body: unknown;
	try {
		body = await res.json();
	} catch {
		throw new RouterFailure("gateway answer unparseable (not JSON)");
	}
	if (!isRecord(body) || !isRecord(body.answers)) {
		throw new RouterFailure("gateway answer unparseable (no answers object)");
	}
	const answers: Record<string, unknown> = body.answers;
	const out: Partial<RouterProbabilities> = {};
	for (const key of QUESTION_KEYS) {
		const p = probabilityOf(answers[key]);
		if (p === null)
			throw new RouterFailure(
				`gateway answer unparseable (missing or invalid probability for ${key})`,
			);
		out[key] = p;
	}
	return out as RouterProbabilities;
}

async function askAll(
	states: string[],
	apiKey: string,
): Promise<RouterProbabilities> {
	const per: RouterProbabilities[] = [];
	for (let i = 0; i < states.length; i += STATE_CONCURRENCY) {
		per.push(
			...(await Promise.all(
				states.slice(i, i + STATE_CONCURRENCY).map((s) => askJev(s, apiKey)),
			)),
		);
	}
	// Max per question across states: a risk seen in any part of the diff counts.
	return {
		docs_only: Math.max(...per.map((p) => p.docs_only)),
		touches_auth: Math.max(...per.map((p) => p.touches_auth)),
		adds_tests: Math.max(...per.map((p) => p.adds_tests)),
	};
}

export const shadowRoute = internalAction({
	args: {
		repoFullName: v.string(),
		prNumber: v.number(),
		title: v.string(),
		body: v.string(),
		headSha: v.string(),
	},
	returns: v.null(),
	handler: async (ctx, args) => {
		const started = Date.now();
		const githubToken = process.env.GITHUB_TOKEN;
		const apiKey = process.env.AI_GATEWAY_API_KEY;
		const secrets = [githubToken, apiKey];

		let probabilities: RouterProbabilities | null = null;
		let signals: CommandSignals = { schemaChanged: false, testsDeleted: false };
		let statesCount = 0;
		let failure: string | undefined;
		try {
			if (!githubToken) throw new RouterFailure("GITHUB_TOKEN is not set");
			if (!apiKey) throw new RouterFailure("AI_GATEWAY_API_KEY is not set");
			const files = await fetchPrFiles(
				args.repoFullName,
				args.prNumber,
				githubToken,
			);
			signals = commandSignals(files);
			const states = buildStates(args.title, args.body, files);
			statesCount = states.length;
			if (states.length > MAX_STATES) {
				throw new RouterFailure(
					`diff needs ${states.length} states, over the limit of ${MAX_STATES}`,
				);
			}
			probabilities = await askAll(states, apiKey);
		} catch (e) {
			failure = scrub(
				e instanceof RouterFailure ? e.message : `unexpected ${errName(e)}`,
				secrets,
			);
			probabilities = null;
		}

		const decision = decideRoute({
			probabilities,
			signals,
			...(failure !== undefined ? { failure } : {}),
		});
		const content = `${SHADOW_LOG_TAG} ${JSON.stringify({
			repo: args.repoFullName,
			pr: args.prNumber,
			headSha: args.headSha,
			route: decision.route,
			toConfirm: decision.toConfirm,
			reasons: decision.reasons,
			probabilities: decision.probabilities,
			signals,
			states: statesCount,
			latencyMs: Date.now() - started,
		})}`;

		try {
			const memoryId = await ctx.runMutation(internal.kbMutations.insertChunk, {
				namespace: SHADOW_LOG_NAMESPACE,
				content,
				filename: "review-router-shadow-log",
				mimeType: "application/json",
				chunkIndex: 0,
				storageId: "none",
				docId: `${args.repoFullName}#${args.prNumber}@${args.headSha}`,
			});
			await ctx.scheduler.runAfter(0, internal.ragSync.addRagEntry, {
				memoryId,
				content,
				namespace: SHADOW_LOG_NAMESPACE,
				type: "reference",
			});
		} catch (e) {
			// Shadow: a log that cannot be written is reported, never rethrown into the webhook path.
			console.error(
				`[reviewRouter.shadowRoute] log write failed for ${args.repoFullName}#${args.prNumber}: ${scrub(errName(e), secrets)}`,
			);
		}
		return null;
	},
});
