import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	buildReport,
	classifyDeployment,
	compareCommits,
	runWatch,
} from "../railway-deploy-watch.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(__dirname, "../railway-deploy-watch.mjs");

const SHA_A = "aaaaaaa1111111111111111111111111111111aa";
const SHA_B = "bbbbbbb2222222222222222222222222222222bb";
const TOKEN = "tok-secret-do-not-print";

// Fictive fleet: seven services, none of them a real one.
function fleet({ failed = [], healthCommit = {}, noDomain = [] } = {}) {
	return Array.from({ length: 7 }, (_, i) => {
		const name = `svc-fictive-${i + 1}`;
		const isFailed = failed.includes(name);
		return {
			name,
			status: isFailed ? "FAILED" : "SUCCESS",
			createdAt: isFailed
				? "2026-06-27T08:00:00.000Z"
				: "2026-10-20T08:00:00.000Z",
			commit: isFailed ? SHA_B : SHA_A,
			domains: noDomain.includes(name) ? [] : [`${name}.example.test`],
			// A failed service answers with no commit, so only the classifier can
			// turn it red (the SHA check must not mask a classifier mutant).
			health:
				name in healthCommit
					? healthCommit[name]
					: isFailed
						? { status: "ok" }
						: { commit: SHA_A },
		};
	});
}

function projectsPayload(services) {
	return {
		data: {
			projects: {
				edges: [
					{
						node: {
							id: "p1",
							name: "proj-fictive",
							services: {
								edges: services.map((s) => ({
									node: {
										id: `id-${s.name}`,
										name: s.name,
										serviceInstances: {
											edges: [
												{
													node: {
														...(s.active === "omit"
															? {}
															: {
																	activeDeployments:
																		s.active !== undefined
																			? s.active
																			: s.status
																				? [
																						{
																							id: `dep-${s.name}`,
																							status: s.status,
																							createdAt: s.createdAt,
																							meta: { commitHash: s.commit },
																						},
																					]
																				: [],
																}),
														latestDeployment: s.status
															? {
																	id: `dep-${s.name}`,
																	status: s.status,
																	createdAt: s.createdAt,
																	meta: { commitHash: s.commit },
																}
															: null,
														domains: {
															serviceDomains: s.domains.map((d) => ({
																domain: d,
															})),
															customDomains: [],
														},
													},
												},
											],
										},
									},
								})),
							},
						},
					},
				],
			},
		},
	};
}

function stubFetch(services, opts = {}) {
	const calls = [];
	const fn = async (url, init = {}) => {
		calls.push({ url: String(url), init });
		const u = String(url);
		if (u.includes("backboard.railway.com")) {
			if (opts.apiStatus && opts.apiStatus !== 200) {
				return new Response(JSON.stringify({ error: "nope" }), {
					status: opts.apiStatus,
				});
			}
			if (opts.apiBody !== undefined) {
				return new Response(
					typeof opts.apiBody === "string"
						? opts.apiBody
						: JSON.stringify(opts.apiBody),
					{ status: 200 },
				);
			}
			return new Response(JSON.stringify(projectsPayload(services)), {
				status: 200,
			});
		}
		const host = new URL(u).hostname;
		const svc = services.find((s) => s.domains.includes(host));
		if (svc) svc.healthReads = (svc.healthReads ?? 0) + 1;
		if (!svc || svc.health === "unreachable") throw new Error("ECONNREFUSED");
		if (svc.healthReads <= (svc.failFirst ?? 0)) {
			return new Response("warming up", { status: 503 });
		}
		return new Response(JSON.stringify(svc.health), {
			status: svc.healthStatus ?? 200,
		});
	};
	fn.calls = calls;
	return fn;
}

const env = { RAILWAY_API_TOKEN: TOKEN };

describe("MUST_BLOCK — failed latest deployments", () => {
	it("two of seven FAILED -> exit 1, both named with status, date and SHA", async () => {
		const svcs = fleet({ failed: ["svc-fictive-2", "svc-fictive-5"] });
		const r = await runWatch({ env, fetchImpl: stubFetch(svcs) });
		expect(r.exitCode).toBe(1);
		const lines = r.report.split("\n");
		for (const n of ["svc-fictive-2", "svc-fictive-5"]) {
			const line = lines.find((l) => l.includes(n) && l.includes("RED"));
			expect(line).toBeTruthy();
			expect(line).toContain("FAILED");
			expect(line).toContain("2026-06-27");
			expect(line).toContain(SHA_B);
		}
		expect(r.report).not.toContain(TOKEN);
	});
});

describe("MUST_PASS", () => {
	it("all SUCCESS and health commit equals latest success -> exit 0", async () => {
		const r = await runWatch({ env, fetchImpl: stubFetch(fleet()) });
		expect(r.exitCode).toBe(0);
		expect(r.report.split("\n").some((l) => l.startsWith("RED "))).toBe(false);
		expect(r.report).toContain("0 RED");
	});
});

describe("SHA divergence", () => {
	it("SUCCESS but health serves an older commit -> exit 1 naming both SHAs", async () => {
		const svcs = fleet({
			healthCommit: { "svc-fictive-3": { commit: SHA_B } },
		});
		const r = await runWatch({ env, fetchImpl: stubFetch(svcs) });
		expect(r.exitCode).toBe(1);
		const line = r.report
			.split("\n")
			.find((l) => l.includes("svc-fictive-3") && l.includes("RED"));
		expect(line).toContain(`serving ${SHA_B}`);
		expect(line).toContain(`last success ${SHA_A}`);
	});
});

describe("REFUSE — exit 2, never 0", () => {
	it("missing token", async () => {
		const f = stubFetch(fleet());
		const r = await runWatch({ env: {}, fetchImpl: f });
		expect(r.exitCode).toBe(2);
		expect(r.report).toMatch(/RAILWAY_API_TOKEN/);
		expect(f.calls.length).toBe(0);
	});
	it("API 401", async () => {
		const r = await runWatch({
			env,
			fetchImpl: stubFetch(fleet(), { apiStatus: 401 }),
		});
		expect(r.exitCode).toBe(2);
		expect(r.report).toMatch(/Railway GraphQL API/);
		expect(r.report).not.toContain(TOKEN);
	});
	it("GraphQL errors field", async () => {
		const r = await runWatch({
			env,
			fetchImpl: stubFetch(fleet(), {
				apiBody: { errors: [{ message: "Not Authorized" }] },
			}),
		});
		expect(r.exitCode).toBe(2);
	});
	it("zero services derived", async () => {
		const r = await runWatch({ env, fetchImpl: stubFetch([]) });
		expect(r.exitCode).toBe(2);
		expect(r.report).toMatch(/zero services/i);
	});
	it("unreadable shape", async () => {
		const r = await runWatch({
			env,
			fetchImpl: stubFetch(fleet(), { apiBody: { data: { projects: 42 } } }),
		});
		expect(r.exitCode).toBe(2);
		const r2 = await runWatch({
			env,
			fetchImpl: stubFetch(fleet(), { apiBody: "<html>not json</html>" }),
		});
		expect(r2.exitCode).toBe(2);
	});
	it("network failure on the API", async () => {
		const r = await runWatch({
			env,
			fetchImpl: async () => {
				throw new Error("ENOTFOUND");
			},
		});
		expect(r.exitCode).toBe(2);
	});
	it("a malformed token refuses without being quoted in the report", async () => {
		const r = await runWatch({
			env: { RAILWAY_API_TOKEN: "fake-token-value\nx" },
			// The real fetch builds the headers first, and its error quotes the value.
			fetchImpl: async (_url, init) => new Headers(init.headers),
		});
		expect(r.exitCode).toBe(2);
		expect(r.report).toContain("unreachable (TypeError)");
		expect(r.report).not.toContain("fake-token");
	});
});

const lineOf = (report, name) =>
	report.split("\n").find((l) => l.includes(`${name}:`));
// Replace fields of one fictive service.
const withSvc = (name, patch, opts) =>
	fleet(opts).map((s) => (s.name === name ? { ...s, ...patch } : s));
const older = (name, sha = SHA_B) => ({
	id: `dep-old-${name}`,
	status: "SUCCESS",
	createdAt: "2026-06-01T08:00:00.000Z",
	meta: { commitHash: sha },
});
const latestOf = (name) => ({
	id: `dep-${name}`,
	status: "SUCCESS",
	createdAt: "2026-10-20T08:00:00.000Z",
	meta: { commitHash: SHA_A },
});
const run = (svcs) =>
	runWatch({ env, fetchImpl: stubFetch(svcs), sleep: async () => {} });

describe("deployed but not answering", () => {
	const n = "svc-fictive-6";
	for (const [label, patch, why] of [
		["unreachable", { health: "unreachable" }, "ECONNREFUSED"],
		["HTTP 503", { healthStatus: 503 }, "HTTP 503"],
	]) {
		it(`${label} on every try -> RED, named, exit 1`, async () => {
			const r = await run(withSvc(n, patch));
			expect(r.exitCode).toBe(1);
			expect(r.services.filter((s) => s.verdict === "RED").map((s) => s.name)).toEqual([n]);
			const line = lineOf(r.report, n);
			expect(line).toMatch(/^RED /);
			expect(line).toContain(`deployed but not answering (${why})`);
		});
	}
	it("a service that answers on the second try is OK", async () => {
		const r = await run(withSvc(n, { failFirst: 1 }));
		expect(r.exitCode).toBe(0);
		expect(lineOf(r.report, n)).toMatch(/^OK /);
	});
	it("one public domain that answers is enough", async () => {
		const r = await run(
			withSvc(n, { domains: ["dead.example.test", `${n}.example.test`] }),
		);
		expect(r.exitCode).toBe(0);
	});
	it("a dead domain beside one without a health route is not called down", async () => {
		const r = await run(
			withSvc(n, {
				healthStatus: 404,
				domains: [`${n}.example.test`, "dead.example.test"],
			}),
		);
		expect(r.exitCode).toBe(0);
	});
});

describe("platform green — latest SUCCESS is an active deployment", () => {
	const unchecked = [
		["health has no commit", { health: { status: "ok" } }, "health exposes no commit"],
		["health says unknown", { health: { commit: "unknown" } }, "health exposes no commit"],
		["no health route", { healthStatus: 404 }, "health not readable (HTTP 404)"],
		["health needs a login", { healthStatus: 401 }, "health not readable (HTTP 401)"],
		["no public domain", { domains: [] }, "no public domain"],
		["deployment has no commit", { commit: undefined }, "deployment has no commit"],
	];
	for (const [label, patch, why] of unchecked) {
		it(`${label} -> OK, marked not cross-checked, counted`, async () => {
			const r = await run(withSvc("svc-fictive-1", patch));
			expect(r.exitCode).toBe(0);
			const line = lineOf(r.report, "svc-fictive-1");
			expect(line).toMatch(/^OK /);
			expect(line).toContain("served commit not cross-checked");
			expect(line).toContain(why);
			expect(r.report).toContain("7 ok, 0 RED, 0 not judged");
			expect(r.report).toContain("1 ok without served-commit cross-check");
		});
	}
	it("a matching served commit is not marked, and the count is 0", async () => {
		const r = await run(fleet());
		expect(lineOf(r.report, "svc-fictive-1")).not.toContain("cross-check");
		expect(r.report).toContain("0 ok without served-commit cross-check");
	});
	it("among several active deployments (rollout overlap) -> OK", async () => {
		const n = "svc-fictive-2";
		const r = await run(withSvc(n, { active: [older(n), latestOf(n)] }));
		expect(r.exitCode).toBe(0);
		expect(lineOf(r.report, n)).toMatch(/^OK /);
	});
});

describe("latest SUCCESS but another deployment serves", () => {
	it("active list without the latest -> RED naming the serving commit", async () => {
		const n = "svc-fictive-3";
		// health agrees with the latest: only the platform can turn it red
		const r = await run(withSvc(n, { active: [older(n)] }));
		expect(r.exitCode).toBe(1);
		const line = lineOf(r.report, n);
		expect(line).toMatch(/^RED /);
		expect(line).toContain("serving another deployment");
		expect(line).toContain(SHA_B);
	});
	it("active list empty -> not judged, never OK", async () => {
		const n = "svc-fictive-3";
		const r = await run(withSvc(n, { active: [] }));
		expect(r.exitCode).toBe(0);
		expect(lineOf(r.report, n)).toMatch(/^SKIP .*no active deployment/);
		expect(r.report).toContain("6 ok, 0 RED, 1 not judged");
	});
});

describe("latest FAILED or CRASHED — which commit still serves", () => {
	for (const status of ["FAILED", "CRASHED"]) {
		it(`${status} with an older active deployment names its commit`, async () => {
			const n = "svc-fictive-4";
			const r = await run(
				withSvc(n, { status, commit: SHA_A, active: [older(n)] }),
			);
			expect(r.exitCode).toBe(1);
			const line = lineOf(r.report, n);
			expect(line).toMatch(/^RED /);
			expect(line).toContain(`still serving ${SHA_B}`);
		});
	}
	it("CRASHED and itself the only active one -> no 'still serving'", async () => {
		const n = "svc-fictive-4";
		const r = await run(withSvc(n, { status: "CRASHED" }));
		expect(r.exitCode).toBe(1);
		expect(lineOf(r.report, n)).not.toContain("still serving");
	});
	it("FAILED with nothing active -> RED, no 'still serving'", async () => {
		const n = "svc-fictive-4";
		const r = await run(withSvc(n, { status: "FAILED", active: [] }));
		expect(r.exitCode).toBe(1);
		expect(lineOf(r.report, n)).not.toContain("still serving");
	});
});

describe("activeDeployments is read, and an unreadable one refuses", () => {
	it("the query asks for it", async () => {
		const f = stubFetch(fleet());
		await runWatch({ env, fetchImpl: f });
		expect(JSON.parse(f.calls[0].init.body).query).toMatch(
			/activeDeployments\s*\{\s*id status createdAt meta\s*\}/,
		);
	});
	const bad = [
		["missing", "omit"],
		["null", null],
		["not an array", { edges: [] }],
		["an entry without id", [{ status: "SUCCESS" }]],
		["a null entry", [null]],
	];
	for (const [label, active] of bad) {
		it(`${label} -> exit 2, never OK`, async () => {
			const r = await run(withSvc("svc-fictive-5", { active }));
			expect(r.exitCode).toBe(2);
			expect(r.report).toMatch(/unreadable shape at .*activeDeployments/);
			expect(r.report).not.toMatch(/^OK /m);
		});
	}
});

describe("notify (dependency injection)", () => {
	it("calls notify on exit 1 and exit 2 with --notify, not on exit 0", async () => {
		const sent = [];
		const notify = async (body) => sent.push(body);
		await runWatch({
			env,
			fetchImpl: stubFetch(fleet()),
			notify,
			notifyEnabled: true,
		});
		expect(sent.length).toBe(0);
		await runWatch({
			env,
			fetchImpl: stubFetch(fleet({ failed: ["svc-fictive-1"] })),
			notify,
			notifyEnabled: true,
		});
		await runWatch({
			env: {},
			fetchImpl: stubFetch(fleet()),
			notify,
			notifyEnabled: true,
		});
		expect(sent.length).toBe(2);
		expect(sent[0]).toContain("svc-fictive-1");
	});
	it("does not call notify when the flag is off", async () => {
		const sent = [];
		await runWatch({
			env,
			fetchImpl: stubFetch(fleet({ failed: ["svc-fictive-1"] })),
			notify: async (b) => sent.push(b),
		});
		expect(sent.length).toBe(0);
	});
});

describe("pure functions", () => {
	it("classifyDeployment", () => {
		expect(classifyDeployment("SUCCESS")).toBe("GREEN");
		expect(classifyDeployment("FAILED")).toBe("RED");
		expect(classifyDeployment("CRASHED")).toBe("RED");
		expect(classifyDeployment("BUILDING")).toBe("NOT_JUDGED");
		expect(classifyDeployment(undefined)).toBe("NOT_JUDGED");
	});
	it("compareCommits", () => {
		expect(compareCommits(SHA_A, SHA_A)).toBe("same");
		expect(compareCommits(SHA_A.slice(0, 7), SHA_A)).toBe("same");
		expect(compareCommits(SHA_B, SHA_A)).toBe("different");
		expect(compareCommits("unknown", SHA_A)).toBe("not-comparable");
		expect(compareCommits(undefined, SHA_A)).toBe("not-comparable");
	});
	it("buildReport returns exit code and lines without IO", () => {
		const out = buildReport([
			{
				name: "x",
				verdict: "RED",
				status: "FAILED",
				createdAt: "2026-01-02T00:00:00Z",
				commit: SHA_A,
				reason: "",
			},
		]);
		expect(out.exitCode).toBe(1);
		expect(out.report).toContain("x");
	});
});

describe("source grep", () => {
	it("no hard-coded service names", () => {
		const src = readFileSync(SCRIPT, "utf8");
		const names = [
			"vantageos-crm",
			"vantage-peers",
			"vantage-radar",
			"vantage-registry-mcp",
			"vp-doc-forge-mcp",
			"doc-forge-renderer",
			"vantage-docling-worker",
		];
		const hits = names.filter((n) => src.includes(n));
		expect(hits).toEqual([]);
	});
});

describe("a run that judged nothing refuses to judge (exit 2), never green", () => {
	const cases = [
		["every active list empty", () => fleet().map((x) => ({ ...x, active: [] }))],
		["every deployment mid-flight", () => fleet().map((x, i) => ({ ...x, status: ["DEPLOYING", "QUEUED", "WAITING"][i % 3] }))],
		["every deployment REMOVED", () => fleet().map((x) => ({ ...x, status: "REMOVED" }))],
	];
	for (const [label, build] of cases) {
		it(`${label} -> exit 2, reasons named, notify called`, async () => {
			const sent = [];
			const r = await runWatch({
				env,
				fetchImpl: stubFetch(build()),
				notify: async (b) => sent.push(b),
				notifyEnabled: true,
			});
			expect(r.exitCode).toBe(2);
			expect(r.report).toMatch(/REFUSING TO JUDGE/);
			expect(r.report).toMatch(/not judged:/);
			expect(sent).toHaveLength(1);
		});
	}
});
