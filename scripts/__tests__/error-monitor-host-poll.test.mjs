// error-monitor-host-poll: the HOST half of the error monitor. It reads the
// prod log stream and files GitHub issues under `infisical run`; Convex keeps
// the bookkeeping. Every pole runs with a stubbed fetch and a stubbed child
// process: nothing here touches prod or GitHub.
import { describe, expect, it } from "vitest";
import { runHostPoll } from "../error-monitor-host-poll.mjs";

const DEPLOY_SECRET = "SENTINEL-DEPLOY-SECRET-aa11bb22cc33";
// A Convex deploy key reads `<kind>:<deployment-name>|<secret>`.
const DEPLOY_KEY = `prod:example-prod-123|${DEPLOY_SECRET}`;
const GH_TOKEN = "SENTINEL-GITHUB-TOKEN-dd44ee55ff66";
const LOG_VALUE = "marie.curie@laboratoire-curie.fr";
const REPO = "vantageos-agency/vantage-peers";
const ROW_ID = "kd7rowid00000000000000000000";
const ROW = {
	name: "prod",
	deploymentUrl: "https://example-prod-123.convex.cloud",
	githubRepo: REPO,
	orchestrator: "sigma",
	lastCursor: 10,
};
const CANDIDATE = {
	errorId: "kd7errorlogid00000000000000000",
	githubRepo: REPO,
	title: "[Auto] billing:charge -- Uncaught Error",
	body: "shape only body",
	labels: ["bug", "auto-detected"],
	count: 3,
};
const LOG_ENTRIES = [
	{
		kind: "Completion",
		identifier: "billing:charge",
		error: `Uncaught Error: Cannot charge ${LOG_VALUE}`,
		logLines: ["l1"],
	},
	{ kind: "Start", identifier: "billing:charge", error: null },
];

const jsonResp = (status, body) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => body,
});

function harness({
	env = { CONVEX_DEPLOY_KEY_PROD_VP: DEPLOY_KEY, GITHUB_TOKEN: GH_TOKEN },
	argv = ["--row-id", ROW_ID],
	row = ROW,
	logs = { entries: LOG_ENTRIES, newCursor: 99 },
	logStatus = 200,
	logThrows = null,
	candidates = [CANDIDATE],
	github = {},
	linkThrows = false,
	ingestThrows = false,
} = {}) {
	const children = [];
	const fetches = [];
	const out = [];
	const err = [];
	const execFileImpl = async (cmd, args, opts) => {
		children.push({ cmd, args: [...args], env: { ...(opts?.env ?? {}) } });
		const fn = args[2];
		const payload = args[3] ? JSON.parse(args[3]) : {};
		if (fn === "errorMonitor:getDeploymentForHostPoll")
			return { stdout: JSON.stringify(row) };
		if (fn === "errorMonitorIngest:ingestPolled") {
			if (ingestThrows) throw new Error(`boom ${DEPLOY_KEY} ${LOG_VALUE}`);
			return {
				stdout: JSON.stringify({
					candidates: payload.cursor !== undefined ? candidates : [],
					failed: false,
				}),
			};
		}
		if (fn === "errorMonitor:linkIssue") {
			if (linkThrows) throw new Error("link failed");
			return { stdout: "null" };
		}
		if (fn === "errorMonitor:recordMonitorFailure") return { stdout: "null" };
		throw new Error(`unexpected child call ${fn}`);
	};
	const fetchImpl = async (url, init) => {
		fetches.push({ url, init });
		if (url.includes("stream_function_logs")) {
			if (logThrows) throw new Error(`net ${DEPLOY_KEY} ${LOG_VALUE}`);
			return jsonResp(logStatus, logs);
		}
		const m = url.match(/\/issues\/(\d+)$/);
		if (init?.method === undefined && m)
			return jsonResp(github.stateStatus ?? 200, {
				state: github.state ?? "open",
			});
		if (url.match(/\/issues\/\d+\/comments$/))
			return jsonResp(github.commentStatus ?? 201, {});
		if (url.endsWith("/issues"))
			return jsonResp(github.createStatus ?? 201, { number: 555 });
		return jsonResp(404, {});
	};
	return {
		children,
		fetches,
		out,
		err,
		run: () =>
			runHostPoll({
				env,
				argv,
				fetchImpl,
				execFileImpl,
				stdout: (l) => out.push(l),
				stderr: (l) => err.push(l),
				cwd: "/repo",
			}),
	};
}

const fnCalls = (h, fn) => h.children.filter((c) => c.args[2] === fn);

describe("(a) no credential value reaches argv, stdout or stderr", () => {
	it("happy path: key only in the child ENV and the Authorization header", async () => {
		const h = harness();
		const code = await h.run();
		expect(code).toBe(0);
		// positive controls: the values DO reach where they belong
		expect(h.children.length).toBeGreaterThan(0);
		for (const c of h.children) expect(c.env.CONVEX_DEPLOY_KEY).toBe(DEPLOY_KEY);
		const logFetch = h.fetches.find((f) => f.url.includes("stream_function_logs"));
		expect(logFetch.init.headers.Authorization).toBe(`Convex ${DEPLOY_KEY}`);
		const ghFetch = h.fetches.find((f) => f.url.endsWith("/issues"));
		expect(ghFetch.init.headers.Authorization).toBe(`Bearer ${GH_TOKEN}`);
		// the pole
		const argvAll = h.children.map((c) => [c.cmd, ...c.args].join("\u0000")).join("\n");
		const outAll = [...h.out, ...h.err].join("\n");
		for (const secret of [DEPLOY_KEY, DEPLOY_SECRET, GH_TOKEN]) {
			expect(argvAll).not.toContain(secret);
			expect(outAll).not.toContain(secret);
		}
		// the child never receives the GitHub token
		for (const c of h.children)
			expect(Object.values(c.env)).not.toContain(GH_TOKEN);
	});

	it("each secret appears ONLY where it belongs, across every request and child", async () => {
		const h = harness({
			env: {
				CONVEX_DEPLOY_KEY_PROD_VP: DEPLOY_KEY,
				GITHUB_TOKEN: GH_TOKEN,
				PATH: "/usr/bin",
				HOME: "/home/x",
				UNRELATED_SECRET: "SENTINEL-UNRELATED-9f9f",
			},
		});
		expect(await h.run()).toBe(0);
		const secrets = [DEPLOY_KEY, DEPLOY_SECRET, GH_TOKEN];
		const carriers = (secret) => {
			const hits = [];
			for (const f of h.fetches) {
				if (f.url.includes(secret)) hits.push({ f, where: "url" });
				if (String(f.init?.body ?? "").includes(secret))
					hits.push({ f, where: "body" });
				for (const [k, v] of Object.entries(f.init?.headers ?? {})) {
					if (String(v).includes(secret)) hits.push({ f, where: `header:${k}` });
					if (k.includes(secret)) hits.push({ f, where: "header-name" });
				}
			}
			return hits;
		};
		// deploy key: only the Authorization header of the log request
		for (const secret of [DEPLOY_KEY, DEPLOY_SECRET]) {
			const hits = carriers(secret);
			expect(hits.length).toBeGreaterThan(0);
			for (const hit of hits) {
				expect(hit.where).toBe("header:Authorization");
				expect(hit.f.url).toContain("/api/stream_function_logs");
			}
		}
		// GitHub token: only the Authorization header of requests to api.github.com
		const gh = carriers(GH_TOKEN);
		expect(gh.length).toBeGreaterThan(0);
		for (const hit of gh) {
			expect(hit.where).toBe("header:Authorization");
			expect(new URL(hit.f.url).hostname).toBe("api.github.com");
		}
		// children: no secret in argv or cmd; env only CONVEX_DEPLOY_KEY (+ plain runtime vars)
		expect(h.children.length).toBeGreaterThan(0);
		for (const c of h.children) {
			for (const secret of [...secrets, "SENTINEL-UNRELATED-9f9f"]) {
				expect([c.cmd, ...c.args].join("\u0000")).not.toContain(secret);
			}
			for (const [k, v] of Object.entries(c.env)) {
				if (k === "CONVEX_DEPLOY_KEY") continue;
				expect(["PATH", "HOME", "TMPDIR", "LANG"]).toContain(k);
				for (const secret of [...secrets, "SENTINEL-UNRELATED-9f9f"])
					expect(String(v)).not.toContain(secret);
			}
		}
	});

	it("failure paths: thrown messages (which carry key and log text) are never printed", async () => {
		for (const opts of [{ logThrows: true }, { ingestThrows: true }]) {
			const h = harness(opts);
			expect(await h.run()).toBe(1);
			const all = [...h.out, ...h.err].join("\n");
			expect(all).not.toContain(DEPLOY_KEY);
			expect(all).not.toContain(DEPLOY_SECRET);
			expect(all).not.toContain(GH_TOKEN);
			expect(all).not.toContain(LOG_VALUE);
			const argvAll = h.children.map((c) => c.args.join(" ")).join("\n");
			expect(argvAll).not.toContain(DEPLOY_KEY);
			expect(argvAll).not.toContain(DEPLOY_SECRET);
		}
	});

	it("stdout is ONE summary line of counts: no message text, no issue title", async () => {
		const h = harness();
		await h.run();
		expect(h.out).toHaveLength(1);
		expect(h.out[0]).toMatch(/^error-monitor-host-poll ok=1 /);
		expect(h.out[0]).not.toContain(CANDIDATE.title);
		expect(h.out[0]).not.toContain(LOG_VALUE);
		expect(h.out[0]).toMatch(/entries=1/);
		expect(h.out[0]).toMatch(/filed=1/);
	});
});

describe("(b) a missing credential is a named loud failure, no network call", () => {
	for (const [missing, code] of [
		["CONVEX_DEPLOY_KEY_PROD_VP", "DEPLOY_KEY_MISSING"],
		["GITHUB_TOKEN", "GITHUB_TOKEN_MISSING"],
	]) {
		it(`${missing} absent -> ${code}`, async () => {
			const env = { CONVEX_DEPLOY_KEY_PROD_VP: DEPLOY_KEY, GITHUB_TOKEN: GH_TOKEN };
			delete env[missing];
			const h = harness({ env });
			expect(await h.run()).toBe(1);
			expect(h.err.join("\n")).toContain(code);
			expect(h.fetches).toEqual([]);
			expect(h.children).toEqual([]);
		});
	}

	it("an EMPTY value is as missing as an absent one", async () => {
		const h = harness({
			env: { CONVEX_DEPLOY_KEY_PROD_VP: "", GITHUB_TOKEN: GH_TOKEN },
		});
		expect(await h.run()).toBe(1);
		expect(h.err.join("\n")).toContain("DEPLOY_KEY_MISSING");
		expect(h.fetches).toEqual([]);
	});

	it("no fallback to another variable name", async () => {
		const h = harness({
			env: { CONVEX_DEPLOY_KEY: DEPLOY_KEY, GITHUB_TOKEN: GH_TOKEN },
		});
		expect(await h.run()).toBe(1);
		expect(h.err.join("\n")).toContain("DEPLOY_KEY_MISSING");
		expect(h.fetches).toEqual([]);
	});

	it("no --row-id argument -> ARGS_INVALID, no network call", async () => {
		const h = harness({ argv: [] });
		expect(await h.run()).toBe(1);
		expect(h.err.join("\n")).toContain("ARGS_INVALID");
		expect(h.fetches).toEqual([]);
		expect(h.children).toEqual([]);
	});
});

describe("(c) a GitHub failure leaves the candidate unlinked and reported", () => {
	it("create answers 502: no link, failure recorded, exit 1", async () => {
		const h = harness({ github: { createStatus: 502 } });
		expect(await h.run()).toBe(1);
		expect(fnCalls(h, "errorMonitor:linkIssue")).toEqual([]);
		expect(h.err.join("\n")).toContain("ISSUE_CREATE_HTTP_502");
		const rec = fnCalls(h, "errorMonitor:recordMonitorFailure");
		expect(rec.map((c) => JSON.parse(c.args[3]).code)).toContain(
			"ISSUE_CREATE_HTTP_502",
		);
		expect(h.out[0]).toMatch(/ok=0 /);
		expect(h.out[0]).toMatch(/filed=0 /);
		expect(h.out[0]).toMatch(/unfiled=1/);
	});

	it("a filed issue is linked with its number", async () => {
		const h = harness();
		expect(await h.run()).toBe(0);
		const link = fnCalls(h, "errorMonitor:linkIssue");
		expect(link).toHaveLength(1);
		expect(JSON.parse(link[0].args[3])).toEqual({
			errorId: CANDIDATE.errorId,
			issueNumber: 555,
			githubRepo: REPO,
		});
	});

	it("the issue exists but the link fails: reported ISSUE_LINK_FAILED, exit 1", async () => {
		const h = harness({ linkThrows: true });
		expect(await h.run()).toBe(1);
		expect(h.err.join("\n")).toContain("ISSUE_LINK_FAILED");
	});

	it("a linked issue still open gets a comment, not a duplicate", async () => {
		const h = harness({
			candidates: [{ ...CANDIDATE, existingIssueNumber: 41 }],
			github: { state: "open" },
		});
		expect(await h.run()).toBe(0);
		expect(h.fetches.some((f) => /\/issues\/41\/comments$/.test(f.url))).toBe(true);
		expect(h.fetches.some((f) => f.url.endsWith("/repos/" + REPO + "/issues"))).toBe(false);
	});

	it("a failed open-check degrades toward noise: a new issue is filed", async () => {
		const h = harness({
			candidates: [{ ...CANDIDATE, existingIssueNumber: 41 }],
			github: { stateStatus: 500 },
		});
		expect(await h.run()).toBe(0);
		expect(h.fetches.some((f) => f.url.endsWith("/repos/" + REPO + "/issues"))).toBe(true);
		const rec = fnCalls(h, "errorMonitor:recordMonitorFailure");
		expect(rec.map((c) => JSON.parse(c.args[3]).code)).toContain(
			"ISSUE_OPEN_CHECK_FAILED",
		);
	});
});

describe("the host names the row by its id, never an identity", () => {
	it("the lookup and every ingest carry the row id and no name, repo or orchestrator", async () => {
		const h = harness();
		await h.run();
		const lookup = fnCalls(h, "errorMonitor:getDeploymentForHostPoll");
		expect(JSON.parse(lookup[0].args[3])).toEqual({ id: ROW_ID });
		for (const c of fnCalls(h, "errorMonitorIngest:ingestPolled")) {
			const a = JSON.parse(c.args[3]);
			expect(a.deploymentId).toBe(ROW_ID);
			expect(a).not.toHaveProperty("deploymentName");
			expect(a).not.toHaveProperty("githubRepo");
			expect(a).not.toHaveProperty("orchestrator");
		}
	});

	it("a malformed row id -> ARGS_INVALID, no child, no network", async () => {
		for (const bad of ["prod", "a b", "../x", "short"]) {
			const h = harness({ argv: ["--row-id", bad] });
			expect(await h.run()).toBe(1);
			expect(h.err.join("\n")).toContain("ARGS_INVALID");
			expect(h.children).toEqual([]);
		}
	});
});

describe("the log fetch and its handling", () => {
	it("non-2xx -> LOG_FETCH_HTTP_<status>, recorded, no ingest, exit 1", async () => {
		const h = harness({ logStatus: 503 });
		expect(await h.run()).toBe(1);
		expect(h.err.join("\n")).toContain("LOG_FETCH_HTTP_503");
		expect(fnCalls(h, "errorMonitorIngest:ingestPolled")).toEqual([]);
		expect(
			fnCalls(h, "errorMonitor:recordMonitorFailure").map(
				(c) => JSON.parse(c.args[3]).code,
			),
		).toContain("LOG_FETCH_HTTP_503");
	});

	it("a deployment URL that is not https on convex.cloud never receives the key", async () => {
		for (const deploymentUrl of [
			"http://example.convex.cloud",
			"https://evil.example.com",
			"https://example.convex.cloud.evil.com",
		]) {
			const h = harness({ row: { ...ROW, deploymentUrl } });
			expect(await h.run()).toBe(1);
			expect(h.err.join("\n")).toContain("DEPLOYMENT_URL_REFUSED");
			expect(h.fetches).toEqual([]);
		}
	});

	it("the key goes only to the host of ITS OWN deployment: another *.convex.cloud deployment is refused, no request", async () => {
		for (const deploymentUrl of [
			"https://other-deploy-456.convex.cloud",
			"https://example-prod-1234.convex.cloud",
			"https://prod.convex.cloud",
			// Lookalikes of the key's own deployment (example-prod-123): a suffix or
			// subdomain match must not pass the exact-host check (minos, #1838 verdict).
			"https://evil-example-prod-123.convex.cloud",
			"https://xexample-prod-123.convex.cloud",
			"https://evil.example-prod-123.convex.cloud",
			"https://example-prod-123.convex.cloud.evil.example",
		]) {
			const h = harness({ row: { ...ROW, deploymentUrl } });
			expect(await h.run()).toBe(1);
			expect(h.err.join("\n")).toContain("DEPLOYMENT_URL_REFUSED");
			expect(h.fetches).toEqual([]);
			expect(h.err.join("\n")).not.toContain(DEPLOY_SECRET);
		}
	});

	it("the key's own host is accepted", async () => {
		const h = harness({
			row: { ...ROW, deploymentUrl: "https://example-prod-123.convex.cloud" },
		});
		expect(await h.run()).toBe(0);
	});

	it("a key that is not <kind>:<name>|<secret> -> DEPLOY_KEY_MALFORMED, nothing sent, nothing printed", async () => {
		for (const bad of ["SENTINEL-NO-SHAPE-77", "prod:|x", "prod:Bad_Name|x", "prod:name-only"]) {
			const h = harness({
				env: { CONVEX_DEPLOY_KEY_PROD_VP: bad, GITHUB_TOKEN: GH_TOKEN },
			});
			expect(await h.run()).toBe(1);
			expect(h.err.join("\n")).toContain("DEPLOY_KEY_MALFORMED");
			expect(h.err.join("\n")).not.toContain(bad);
			expect(h.fetches).toEqual([]);
			expect(h.children).toEqual([]);
		}
	});

	it("a deployment row that does not exist -> DEPLOYMENT_NOT_FOUND", async () => {
		const h = harness({ row: null });
		expect(await h.run()).toBe(1);
		expect(h.err.join("\n")).toContain("DEPLOYMENT_NOT_FOUND");
		expect(h.fetches).toEqual([]);
	});

	it("fetches from the row's stored cursor", async () => {
		const h = harness();
		await h.run();
		const f = h.fetches.find((x) => x.url.includes("stream_function_logs"));
		expect(f.url).toContain("cursor=10");
	});

	it("only failures are sent, and the final batch alone carries the cursor", async () => {
		const many = Array.from({ length: 400 }, (_, i) => ({
			kind: "Completion",
			identifier: `mod${i % 7}:fn${i}`,
			error: `Uncaught Error: ${"x".repeat(1900)} ${i}`,
			logLines: ["a".repeat(500), "b".repeat(500)],
		}));
		const h = harness({
			logs: { entries: [...many, ...LOG_ENTRIES], newCursor: 321 },
			candidates: [],
		});
		expect(await h.run()).toBe(0);
		const ingests = fnCalls(h, "errorMonitorIngest:ingestPolled");
		expect(ingests.length).toBeGreaterThan(1);
		for (const c of ingests) {
			expect(c.args[3].length).toBeLessThan(100_000);
			for (const e of JSON.parse(c.args[3]).entries)
				expect(e.kind).toBe("Completion");
		}
		const cursors = ingests.map((c) => JSON.parse(c.args[3]).cursor);
		expect(cursors.slice(0, -1).every((x) => x === undefined)).toBe(true);
		expect(cursors.at(-1)).toBe(321);
	});

	it("newCursor missing -> CURSOR_MISSING recorded, exit 1", async () => {
		const h = harness({ logs: { entries: LOG_ENTRIES } });
		expect(await h.run()).toBe(1);
		expect(h.err.join("\n")).toContain("CURSOR_MISSING");
	});
});
