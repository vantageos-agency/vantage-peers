#!/usr/bin/env node
// railway-deploy-watch.mjs — detects a Railway service whose latest deployment
// FAILED while the previous container keeps answering (nothing alerts).
//
// Why: on 2026-07-21 two of seven services had their last deployment FAILED for
// weeks, unseen. This script derives the fleet from the Railway API (no service
// name or id is typed here) and judges it.
//
// Usage: RAILWAY_API_TOKEN=... node scripts/railway-deploy-watch.mjs [--notify]
//
// Judgement, from the platform (latestDeployment and activeDeployments):
//   latest FAILED/CRASHED                    RED, naming the commit still served
//   latest SUCCESS and active                GREEN
//   latest SUCCESS, others active, not it    RED (serving another deployment)
//   latest SUCCESS, nothing active           NOT_JUDGED (may be stopped or asleep)
//   non-final status, or no deployment       NOT_JUDGED
//
// Exit codes:
//   0  no service is RED and at least one is GREEN
//   1  at least one service is RED; each is NAMED with status, date and commit
//      SHA
//   2  REFUSING TO JUDGE: token missing/invalid, API error, unreadable shape,
//      zero services derived, or no service judged. Names the instrument that
//      failed. Never 0.
//
// Token: env RAILWAY_API_TOKEN only. It is never printed or logged.
//
// SHA cross-check, on top of a platform GREEN: for a service with a public
// domain, GET https://<domain>/health. A readable `commit` that differs from the
// latest deployment's commit turns it RED. No domain, a 4xx on /health or no
// comparable commit leaves it GREEN; its line and the summary say the served
// commit was not cross-checked. A deployed service that does not answer (network
// failure or 5xx on every public domain, three reads in a row) is RED.
//
// --notify: on exit 1 or 2, the message body is handed to an injected `notify`
// function. In this CLI that function prints "NOTIFY: <body>" to stdout and, if
// VP_NOTIFY_CMD names an executable, runs it (no shell) with the body on stdin.
// The real send to VantagePeers, and the cron wiring that runs this script
// periodically, are done by the operator. No credentials live in this script.

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HEALTH_READS = 3;
const HEALTH_RETRY_MS = 5_000;

export const RAILWAY_API_URL = "https://backboard.railway.com/graphql/v2";

const QUERY = `query Watch {
  projects {
    edges { node {
      id name
      services { edges { node {
        id name
        serviceInstances { edges { node {
          environmentId
          latestDeployment { id status createdAt meta }
          activeDeployments { id status createdAt meta }
          domains {
            serviceDomains { domain }
            customDomains { domain }
          }
        } } }
      } } }
    } }
  }
}`;

const RED_STATUSES = new Set(["FAILED", "CRASHED"]);

/** @returns {"GREEN"|"RED"|"NOT_JUDGED"} */
export function classifyDeployment(status) {
	if (status === "SUCCESS") return "GREEN";
	if (RED_STATUSES.has(status)) return "RED";
	return "NOT_JUDGED";
}

/** @returns {"same"|"different"|"not-comparable"} */
export function compareCommits(served, lastSuccess) {
	const ok = (v) => typeof v === "string" && /^[0-9a-f]{7,40}$/i.test(v);
	if (!ok(served) || !ok(lastSuccess)) return "not-comparable";
	const a = served.toLowerCase();
	const b = lastSuccess.toLowerCase();
	return a.startsWith(b) || b.startsWith(a) ? "same" : "different";
}

class Refusal extends Error {
	constructor(instrument, detail) {
		super(`${instrument}: ${detail}`);
		this.instrument = instrument;
	}
}

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const edges = (v, what) => {
	if (!isObj(v) || !Array.isArray(v.edges)) {
		throw new Refusal("Railway GraphQL API", `unreadable shape at ${what}`);
	}
	return v.edges.map((e) => e?.node);
};

/** The platform's list of deployments now serving; refuses an unreadable one. */
function parseActive(list) {
	const readable = (d) => isObj(d) && typeof d.id === "string";
	if (!Array.isArray(list) || !list.every(readable)) {
		throw new Refusal(
			"Railway GraphQL API",
			"unreadable shape at instance.activeDeployments",
		);
	}
	return list.map((d) => ({ id: d.id, commit: d.meta?.commitHash }));
}

/** Pure: Railway response body -> flat list of service entries. */
export function parseServices(body) {
	if (!isObj(body)) throw new Refusal("Railway GraphQL API", "unreadable body");
	if (Array.isArray(body.errors) && body.errors.length > 0) {
		const msg = body.errors.map((e) => e?.message ?? "unknown").join("; ");
		throw new Refusal("Railway GraphQL API", `errors field: ${msg}`);
	}
	const out = [];
	for (const project of edges(body.data?.projects, "data.projects")) {
		if (!isObj(project))
			throw new Refusal("Railway GraphQL API", "unreadable project");
		for (const svc of edges(project.services, "project.services")) {
			if (!isObj(svc) || typeof svc.name !== "string") {
				throw new Refusal("Railway GraphQL API", "unreadable service");
			}
			const instances = edges(svc.serviceInstances, "service.serviceInstances");
			for (const [i, inst] of instances.entries()) {
				if (!isObj(inst))
					throw new Refusal("Railway GraphQL API", "unreadable instance");
				const dep = inst.latestDeployment;
				if (dep && typeof dep.id !== "string") {
					throw new Refusal(
						"Railway GraphQL API",
						"unreadable shape at instance.latestDeployment",
					);
				}
				const doms = inst.domains ?? {};
				const domains = [
					...(doms.customDomains ?? []),
					...(doms.serviceDomains ?? []),
				]
					.map((d) => d?.domain)
					.filter((d) => typeof d === "string" && d.length > 0);
				out.push({
					key: `${svc.id ?? `${project.name}/${svc.name}`}:${inst.environmentId ?? i}`,
					name: svc.name,
					project: project.name,
					id: dep?.id,
					active: parseActive(inst.activeDeployments),
					status: dep?.status,
					createdAt: dep?.createdAt,
					commit: dep?.meta?.commitHash,
					domains,
				});
			}
		}
	}
	return out;
}

/** Pure: judged entries -> { exitCode, report }. Entry: {name, verdict, status, createdAt, commit, reason, unchecked}. */
export function buildReport(entries) {
	const lines = [];
	const red = entries.filter((e) => e.verdict === "RED");
	const nj = entries.filter((e) => e.verdict === "NOT_JUDGED");
	const green = entries.filter((e) => e.verdict === "GREEN");
	for (const e of red) {
		lines.push(
			`RED ${e.name}: ${e.status} ${e.createdAt ?? "date unknown"} ${e.commit ?? "commit unknown"}${e.reason ? ` — ${e.reason}` : ""}`,
		);
	}
	for (const e of nj) {
		lines.push(`SKIP ${e.name}: not judged: ${e.reason}`);
	}
	for (const e of green) {
		const line =
			`OK ${e.name}: ${e.status} ${e.createdAt ?? ""} ${e.commit ?? ""}`.trimEnd();
		lines.push(
			e.unchecked
				? `${line} — served commit not cross-checked (${e.reason})`
				: line,
		);
	}
	const unchecked = green.filter((e) => e.unchecked).length;
	lines.push(
		`SUMMARY: ${entries.length} services, ${green.length} ok, ${red.length} RED, ${nj.length} not judged, ${unchecked} ok without served-commit cross-check`,
	);
	if (red.length > 0) return { exitCode: 1, report: lines.join("\n") };
	// A run that judged nothing is not green: zero ok and zero RED with services
	// listed means every reason above stopped the instrument, so it refuses.
	if (green.length === 0) {
		lines.push(
			`REFUSING TO JUDGE — no service could be judged (${nj.length} not judged, reasons above)`,
		);
		return { exitCode: 2, report: lines.join("\n") };
	}
	return { exitCode: 0, report: lines.join("\n") };
}

/**
 * What an error is, never what it says: the text of a rejected header quotes the
 * header, credential included.
 */
export function errorKind(err) {
	return err?.cause?.code ?? err?.code ?? err?.name ?? "unknown error";
}

async function callApi(fetchImpl, token) {
	let res;
	try {
		res = await fetchImpl(RAILWAY_API_URL, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${token}`,
			},
			body: JSON.stringify({ query: QUERY }),
		});
	} catch (err) {
		throw new Refusal("Railway GraphQL API", `unreachable (${errorKind(err)})`);
	}
	if (res.status !== 200) {
		throw new Refusal(
			"Railway GraphQL API",
			`HTTP ${res.status} (token missing scope, invalid or expired?)`,
		);
	}
	try {
		return await res.json();
	} catch {
		throw new Refusal("Railway GraphQL API", "response is not JSON");
	}
}

async function readHealth(fetchImpl, domains) {
	let reason = "no domain";
	// Down means EVERY domain failed at the network or answered 5xx. A 4xx is a
	// server that answers without a public /health: not readable, not down.
	let down = true;
	for (const d of domains) {
		try {
			const res = await fetchImpl(`https://${d}/health`, {
				signal: AbortSignal.timeout(10_000),
			});
			if (res.status !== 200) {
				reason = `HTTP ${res.status}`;
				if (res.status < 500) down = false;
				continue;
			}
			down = false;
			return { ok: true, json: await res.json() };
		} catch (err) {
			reason = err?.message ?? String(err);
		}
	}
	return { ok: false, down, reason };
}

/** A container that restarts is not an outage: down is said after three reads. */
async function readHealthSettled(fetchImpl, domains, sleep) {
	let h = await readHealth(fetchImpl, domains);
	for (let i = 1; i < HEALTH_READS && h.down; i++) {
		await sleep(HEALTH_RETRY_MS);
		h = await readHealth(fetchImpl, domains);
	}
	return h;
}

/** A platform GREEN, cross-checked against /health when a commit is readable. */
async function crossCheck(fetchImpl, svc, base, sleep) {
	const green = (why) => ({
		...base,
		verdict: "GREEN",
		unchecked: why !== undefined,
		reason: why ?? "",
	});
	if (svc.domains.length === 0) return green("no public domain");
	const h = await readHealthSettled(fetchImpl, svc.domains, sleep);
	if (h.down) {
		return {
			...base,
			verdict: "RED",
			reason: `deployed but not answering (${h.reason})`,
		};
	}
	if (!h.ok) return green(`health not readable (${h.reason})`);
	const served = isObj(h.json) ? h.json.commit : undefined;
	const cmp = compareCommits(served, svc.commit);
	if (cmp === "different") {
		return {
			...base,
			verdict: "RED",
			reason: `serving ${served}, last success ${svc.commit}`,
		};
	}
	if (cmp === "not-comparable") {
		// A commit compared with itself tells which of the two sides is unreadable.
		return green(
			compareCommits(svc.commit, svc.commit) === "same"
				? "health exposes no commit"
				: "deployment has no commit",
		);
	}
	return green();
}

const commitsOf = (deployments) =>
	deployments.map((d) => d.commit ?? "commit unknown").join(", ");

async function judge(fetchImpl, svc, sleep) {
	const base = {
		key: svc.key,
		name: svc.name,
		status: svc.status,
		createdAt: svc.createdAt,
		commit: svc.commit,
		reason: "",
	};
	const notJudged = (reason) => ({ ...base, verdict: "NOT_JUDGED", reason });
	if (svc.status === undefined) return notJudged("no deployment found");
	const verdict = classifyDeployment(svc.status);
	const latestIsActive = svc.active.some((d) => d.id === svc.id);
	const others = svc.active.filter((d) => d.id !== svc.id);
	if (verdict === "RED") {
		const reason =
			others.length > 0 ? `still serving ${commitsOf(others)}` : "";
		return { ...base, verdict, reason };
	}
	if (verdict === "NOT_JUDGED") {
		return notJudged(`status ${svc.status} is not final`);
	}
	if (svc.active.length === 0) {
		return notJudged("no active deployment (may be stopped or asleep)");
	}
	if (!latestIsActive) {
		return {
			...base,
			verdict: "RED",
			reason: `serving another deployment, ${commitsOf(others)}`,
		};
	}
	return crossCheck(fetchImpl, svc, base, sleep);
}

/**
 * Whole run without process IO. Returns { exitCode, report, services }: services
 * lists { key, name, verdict }, key being unique per service and environment.
 * `notify(body)` is injected; called on exit 1 or 2 when notifyEnabled.
 */
export async function runWatch({
	env,
	fetchImpl,
	notify,
	notifyEnabled = false,
	sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
	let exitCode;
	let report;
	let services = [];
	try {
		const token = env?.RAILWAY_API_TOKEN;
		if (!token)
			throw new Refusal("RAILWAY_API_TOKEN", "missing from the environment");
		const body = await callApi(fetchImpl, token);
		const parsed = parseServices(body);
		if (parsed.length === 0) {
			throw new Refusal(
				"Railway GraphQL API",
				"zero services derived (wrong token scope or empty account?)",
			);
		}
		const entries = await Promise.all(
			parsed.map((s) => judge(fetchImpl, s, sleep)),
		);
		services = entries.map(({ key, name, verdict }) => ({ key, name, verdict }));
		({ exitCode, report } = buildReport(entries));
	} catch (err) {
		if (!(err instanceof Refusal)) throw err;
		exitCode = 2;
		report = `REFUSING TO JUDGE — instrument failed: ${err.message}`;
	}
	if (notifyEnabled && notify && exitCode !== 0) {
		await notify(`railway-deploy-watch exit ${exitCode}\n${report}`);
	}
	return { exitCode, report, services };
}

function cliNotify(body) {
	console.log(`NOTIFY: ${body.replaceAll("\n", "\nNOTIFY: ")}`);
	const cmd = process.env.VP_NOTIFY_CMD;
	if (cmd)
		execFileSync(cmd, [], {
			input: body,
			stdio: ["pipe", "inherit", "inherit"],
		});
}

async function main() {
	const notifyEnabled = process.argv.includes("--notify");
	const { exitCode, report } = await runWatch({
		env: process.env,
		fetchImpl: fetch,
		notify: cliNotify,
		notifyEnabled,
	});
	console.log(report);
	process.exit(exitCode);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	main().catch((err) => {
		console.error(
			`REFUSING TO JUDGE — instrument failed: script (${errorKind(err)})`,
		);
		process.exit(2);
	});
}
