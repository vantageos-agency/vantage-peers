#!/usr/bin/env node
// error-monitor-host-poll -- the HOST half of the VantagePeers error monitor.
//
// One run = one poll. The log fetch and the GitHub filing run here, on the
// host, under `infisical run`; the backend keeps only the bookkeeping, as
// internal functions (`errorMonitorIngest:ingestPolled`, `errorMonitor:linkIssue`).
// Production's backend environment carries neither credential (Pi ruling,
// 2026-11-29; credentials-come-from-infisical.md).
//
//   node scripts/error-monitor-host-poll.mjs --row-id <monitoredDeployments row id>
//
// The row id is configuration, not a credential: the backend reads the
// deployment's name, repo, orchestrator and cursor from that row, so the host
// never names an identity.
//
// Credentials, both ONLY as environment variables injected by `infisical run`:
//   CONVEX_DEPLOY_KEY_PROD_VP   vault /fab1/root-coding-vantage-memory
//   GITHUB_TOKEN                vault /code-vantageos/home-elpi
//
// What this script never does with a credential value: put it on a command
// line, print it, write it to a file, or hand it to a child that does not need
// it. The deploy key reaches `npx convex run` as the CHILD's CONVEX_DEPLOY_KEY
// environment variable and the log request's Authorization header, nowhere
// else. The GitHub token is used by this process only.
//
// Output: ONE stdout summary line of counts, never message text or a value.
// Every stop prints a loud `FAILURE code=<CODE>` line on stderr (codes only)
// and, where the backend is reachable, is also recorded there through
// `errorMonitor:recordMonitorFailure`. Exit 0 = clean poll, 1 = any failure.
// Exception messages are never printed: they can carry a key or a log value.

import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const DEPLOY_KEY_ENV = "CONVEX_DEPLOY_KEY_PROD_VP";
export const GITHUB_TOKEN_ENV = "GITHUB_TOKEN";

// One argv element is capped at 128 KiB by the kernel; a batch stays far below.
const BATCH_MAX_BYTES = 60_000;
// The stored form of a failure (errorMonitorPollPlan.ts) never reads more.
const MAX_ERROR_CHARS = 2000;
const MAX_LOG_CHARS = 2000;
const HTTP_TIMEOUT_MS = 30_000;
const CHILD_TIMEOUT_MS = 120_000;
const ROW_ID_RE = /^[A-Za-z0-9]{10,64}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const ghHeaders = (token, extra = {}) => ({
	Authorization: `Bearer ${token}`,
	Accept: "application/vnd.github.v3+json",
	"User-Agent": "vantagepeers-bot/1.0",
	...extra,
});

function parseArgs(argv) {
	if (argv.length !== 2 || argv[0] !== "--row-id") return null;
	return ROW_ID_RE.test(argv[1]) ? { rowId: argv[1] } : null;
}

// A Convex deploy key reads `<kind>:<deployment-name>|<secret>`. Only the
// deployment-name part is read here; the secret part is never copied anywhere.
// Returns null for a key of any other shape.
const KEY_DEPLOYMENT_RE = /^[a-z0-9-]{1,80}$/;
function deploymentNameOfKey(key) {
	const colon = key.indexOf(":");
	const bar = key.indexOf("|");
	if (colon < 1 || bar <= colon + 1) return null;
	const name = key.slice(colon + 1, bar);
	return KEY_DEPLOYMENT_RE.test(name) ? name : null;
}

// A deployment URL is read from a row; the deploy key is only ever sent to the
// host of the key's OWN deployment (`<name>.convex.cloud`, https, no port or
// credentials in the URL), never to whatever a row happens to say, and never
// to another Convex deployment.
function trustedDeploymentUrl(raw, keyDeployment) {
	let u;
	try {
		u = new URL(raw);
	} catch {
		return null;
	}
	if (u.protocol !== "https:") return null;
	if (u.username !== "" || u.password !== "" || u.port !== "") return null;
	if (u.hostname !== `${keyDeployment}.convex.cloud`) return null;
	return `https://${u.hostname}`;
}

function compactEntry(e) {
	const lines = [];
	let total = 0;
	for (const line of Array.isArray(e.logLines) ? e.logLines : []) {
		if (total >= MAX_LOG_CHARS) break;
		if (typeof line !== "string") continue;
		lines.push(line.slice(0, MAX_LOG_CHARS));
		total += line.length + 1;
	}
	return {
		kind: "Completion",
		identifier: typeof e.identifier === "string" ? e.identifier : undefined,
		error: e.error.slice(0, MAX_ERROR_CHARS),
		logLines: lines,
	};
}

function toBatches(entries) {
	const batches = [];
	let current = [];
	let size = 0;
	for (const entry of entries) {
		const s = Buffer.byteLength(JSON.stringify(entry), "utf8") + 1;
		if (current.length > 0 && size + s > BATCH_MAX_BYTES) {
			batches.push(current);
			current = [];
			size = 0;
		}
		current.push(entry);
		size += s;
	}
	batches.push(current);
	return batches;
}

export async function runHostPoll({
	env,
	argv,
	fetchImpl,
	execFileImpl,
	stdout,
	stderr,
	cwd,
}) {
	const counts = {
		entries: 0,
		candidates: 0,
		filed: 0,
		commented: 0,
		unfiled: 0,
		unlinked: 0,
		failures: 0,
	};
	const finish = () => {
		const ok = counts.failures === 0 ? 1 : 0;
		stdout(
			`error-monitor-host-poll ok=${ok} entries=${counts.entries} candidates=${counts.candidates} filed=${counts.filed} commented=${counts.commented} unfiled=${counts.unfiled} unlinked=${counts.unlinked} failures=${counts.failures}`,
		);
		return ok === 1 ? 0 : 1;
	};
	const loud = (code, stage) => {
		counts.failures += 1;
		stderr(`error-monitor-host-poll FAILURE code=${code} stage=${stage}`);
	};

	const args = parseArgs(argv);
	if (args === null) {
		loud("ARGS_INVALID", "args");
		return finish();
	}

	// Credentials: both must be present and non-empty before any network call
	// or child process. No fallback to another name, file or platform variable.
	const deployKey = env[DEPLOY_KEY_ENV];
	const ghToken = env[GITHUB_TOKEN_ENV];
	if (!deployKey) loud("DEPLOY_KEY_MISSING", "env");
	if (!ghToken) loud("GITHUB_TOKEN_MISSING", "env");
	if (!deployKey || !ghToken) return finish();
	const keyDeployment = deploymentNameOfKey(deployKey);
	if (keyDeployment === null) {
		loud("DEPLOY_KEY_MALFORMED", "env");
		return finish();
	}

	// The child gets the deploy key as ITS environment variable, and only what
	// it needs to run. Never the GitHub token, never an Infisical identity.
	const childEnv = { CONVEX_DEPLOY_KEY: deployKey };
	for (const k of ["PATH", "HOME", "TMPDIR", "LANG"]) {
		if (env[k] !== undefined) childEnv[k] = env[k];
	}
	const convexRun = async (fn, fnArgs) => {
		const { stdout: out } = await execFileImpl(
			"npx",
			["convex", "run", fn, JSON.stringify(fnArgs)],
			{
				env: childEnv,
				cwd,
				maxBuffer: 16 * 1024 * 1024,
				timeout: CHILD_TIMEOUT_MS,
			},
		);
		const text = String(out ?? "").trim();
		return text === "" ? null : JSON.parse(text);
	};

	// The deployment's name comes from the row, once it has been read; a
	// failure before that is printed only.
	let deploymentName = null;
	// A failure is printed AND, where the backend answers, recorded there.
	const record = async (code, stage) => {
		loud(code, stage);
		if (deploymentName === null) return;
		try {
			await convexRun("errorMonitor:recordMonitorFailure", {
				deployment: deploymentName,
				stage,
				code,
			});
		} catch {
			stderr(
				`error-monitor-host-poll FAILURE code=MONITOR_FAILURE_UNRECORDED stage=${stage}`,
			);
		}
	};
	// Recorded, but the poll itself still succeeded (a degraded step that fell
	// back toward noise): not counted as a failed run.
	const recordDegraded = async (code, stage) => {
		stderr(`error-monitor-host-poll DEGRADED code=${code} stage=${stage}`);
		if (deploymentName === null) return;
		try {
			await convexRun("errorMonitor:recordMonitorFailure", {
				deployment: deploymentName,
				stage,
				code,
			});
		} catch {
			stderr(
				`error-monitor-host-poll FAILURE code=MONITOR_FAILURE_UNRECORDED stage=${stage}`,
			);
		}
	};

	let row;
	try {
		row = await convexRun("errorMonitor:getDeploymentForHostPoll", {
			id: args.rowId,
		});
	} catch {
		loud("DEPLOYMENT_LOOKUP_FAILED", "poll:lookup");
		return finish();
	}
	if (row === null || typeof row !== "object") {
		loud("DEPLOYMENT_NOT_FOUND", "poll:lookup");
		return finish();
	}
	if (typeof row.name === "string") deploymentName = row.name;
	const base = trustedDeploymentUrl(row.deploymentUrl, keyDeployment);
	if (base === null) {
		await record("DEPLOYMENT_URL_REFUSED", "poll:lookup");
		return finish();
	}

	// ── log fetch ────────────────────────────────────────────────────────────
	let data;
	let stage = "poll:fetch";
	try {
		const cursor = typeof row.lastCursor === "number" ? row.lastCursor : 0;
		const resp = await fetchImpl(
			`${base}/api/stream_function_logs?cursor=${cursor}`,
			{
				headers: {
					Authorization: `Convex ${deployKey}`,
					"Content-Type": "application/json",
				},
				signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
			},
		);
		if (!resp.ok) {
			await record(`LOG_FETCH_HTTP_${resp.status}`, "poll:fetch");
			return finish();
		}
		stage = "poll:parse";
		data = await resp.json();
	} catch {
		await record(
			stage === "poll:fetch" ? "LOG_FETCH_THROWN" : "LOG_PARSE_FAILED",
			stage,
		);
		return finish();
	}
	if (
		data === null ||
		typeof data !== "object" ||
		(data.entries !== undefined && !Array.isArray(data.entries))
	) {
		await record("LOG_SHAPE_INVALID", "poll:parse");
		return finish();
	}

	// ── hand the failures to the backend ────────────────────────────────────
	const failures = [];
	let malformed = 0;
	for (const e of data.entries ?? []) {
		if (e === null || typeof e !== "object") continue;
		if (e.kind !== "Completion" || e.error == null) continue;
		if (typeof e.error !== "string") {
			malformed += 1;
			continue;
		}
		failures.push(compactEntry(e));
	}
	counts.entries = failures.length;
	if (malformed > 0) await record("LOG_ENTRY_MALFORMED", "poll:process");

	let cursorToSend;
	if (data.newCursor == null) {
		await record("CURSOR_MISSING", "poll:cursor");
	} else if (
		typeof data.newCursor !== "number" ||
		!Number.isFinite(data.newCursor)
	) {
		await record("CURSOR_INVALID", "poll:cursor");
	} else {
		cursorToSend = data.newCursor;
	}

	const candidates = [];
	const batches = toBatches(failures);
	for (let i = 0; i < batches.length; i++) {
		const payload = {
			deploymentId: args.rowId,
			entries: batches[i],
		};
		// Only the LAST batch carries the cursor: a poll that dies half way
		// leaves the cursor where it was and is re-read.
		if (i === batches.length - 1 && cursorToSend !== undefined) {
			payload.cursor = cursorToSend;
		}
		let result;
		try {
			result = await convexRun("errorMonitorIngest:ingestPolled", payload);
		} catch {
			await record("INGEST_FAILED", "poll:ingest");
			return finish();
		}
		if (result === null || !Array.isArray(result.candidates)) {
			await record("INGEST_RESPONSE_INVALID", "poll:ingest");
			return finish();
		}
		if (result.failed === true) counts.failures += 1; // recorded by the backend
		candidates.push(...result.candidates);
	}
	counts.candidates = candidates.length;

	// ── file on GitHub ───────────────────────────────────────────────────────
	for (const c of candidates) {
		await fileCandidate(c);
	}
	return finish();

	async function fileCandidate(c) {
		if (
			typeof c?.errorId !== "string" ||
			typeof c.githubRepo !== "string" ||
			!REPO_RE.test(c.githubRepo)
		) {
			counts.unfiled += 1;
			await record("GITHUB_REPO_INVALID", "issue:repo");
			return;
		}
		const api = `https://api.github.com/repos/${c.githubRepo}`;

		if (typeof c.existingIssueNumber === "number") {
			const state = await issueState(api, c.existingIssueNumber);
			if (state === "error") {
				await recordDegraded("ISSUE_OPEN_CHECK_FAILED", "issue:open-check");
			}
			if (state === "open") {
				if (await comment(api, c.existingIssueNumber, c.count)) {
					counts.commented += 1;
					return;
				}
				await recordDegraded("ISSUE_COMMENT_FAILED", "issue:comment");
			}
			// closed, error, or a comment that did not land: file a new issue. A
			// duplicate is the cheap failure; a recurrence nobody hears about is not.
		}

		let resp;
		try {
			resp = await fetchImpl(`${api}/issues`, {
				method: "POST",
				headers: ghHeaders(ghToken, { "Content-Type": "application/json" }),
				body: JSON.stringify({
					title: c.title,
					body: c.body,
					labels: c.labels,
				}),
				signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
			});
		} catch {
			counts.unfiled += 1;
			await record("ISSUE_CREATE_THROWN", "issue:create");
			return;
		}
		if (!resp.ok) {
			counts.unfiled += 1;
			await record(`ISSUE_CREATE_HTTP_${resp.status}`, "issue:create");
			return;
		}
		let issueNumber;
		try {
			issueNumber = (await resp.json()).number;
		} catch {
			counts.unfiled += 1;
			await record("ISSUE_RESPONSE_PARSE_FAILED", "issue:create");
			return;
		}
		if (typeof issueNumber !== "number" || !Number.isFinite(issueNumber)) {
			counts.unfiled += 1;
			await record("ISSUE_NUMBER_MISSING", "issue:create");
			return;
		}
		counts.filed += 1;
		try {
			await convexRun("errorMonitor:linkIssue", {
				errorId: c.errorId,
				issueNumber,
				githubRepo: c.githubRepo,
			});
		} catch {
			// The issue exists on GitHub but is not linked to its row: the next
			// threshold crossing would file a duplicate. Reported, not silent.
			counts.unlinked += 1;
			await record("ISSUE_LINK_FAILED", "issue:link");
		}
	}

	async function issueState(api, number) {
		try {
			const resp = await fetchImpl(`${api}/issues/${number}`, {
				headers: ghHeaders(ghToken),
				signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
			});
			if (!resp.ok) return "error";
			const s = (await resp.json()).state;
			return s === "open" || s === "closed" ? s : "error";
		} catch {
			return "error";
		}
	}

	async function comment(api, number, count) {
		try {
			const resp = await fetchImpl(`${api}/issues/${number}/comments`, {
				method: "POST",
				headers: ghHeaders(ghToken, { "Content-Type": "application/json" }),
				body: JSON.stringify({
					body: [
						`**New occurrence:** ${new Date().toISOString()}`,
						`**Total occurrences (this error group):** ${count}`,
					].join("\n"),
				}),
				signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
			});
			return resp.ok === true;
		} catch {
			return false;
		}
	}
}

const here = dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	process.exitCode = await runHostPoll({
		env: process.env,
		argv: process.argv.slice(2),
		fetchImpl: fetch,
		execFileImpl: promisify(execFile),
		stdout: (l) => console.log(l),
		stderr: (l) => console.error(l),
		cwd: resolve(here, ".."),
	});
}
