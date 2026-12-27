#!/usr/bin/env node
// error-monitor-host-poll -- the HOST half of the VantagePeers error monitor.
//
// One run = one poll. The log fetch runs here, on the host, under
// `infisical run`; the backend does the bookkeeping and writes a task for a
// raised error, as internal functions (`errorMonitorIngest:ingestPolled`).
// Nothing about an error is sent anywhere else. Production's backend
// environment carries no log credential (Pi ruling, 2026-11-29;
// credentials-come-from-infisical.md).
//
//   node scripts/error-monitor-host-poll.mjs --row-id <monitoredDeployments row id>
//
// The row id is configuration, not a credential: the backend reads the
// deployment's name, orchestrator and cursor from that row, so the host never
// names an identity.
//
// One credential, ONLY as an environment variable injected by `infisical run`:
//   CONVEX_DEPLOY_KEY_PROD_VP   vault /fab1/root-coding-vantage-memory
//
// What this script never does with it: put it on a command line, print it,
// write it to a file, or hand it to a child that does not need it. It reaches
// `npx convex run` as the CHILD's CONVEX_DEPLOY_KEY environment variable and
// the log request's Authorization header, nowhere else.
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

// One argv element is capped at 128 KiB by the kernel; a batch stays far below.
const BATCH_MAX_BYTES = 60_000;
// The stored form of a failure (errorMonitorPollPlan.ts) never reads more.
const MAX_ERROR_CHARS = 2000;
const MAX_LOG_CHARS = 2000;
const HTTP_TIMEOUT_MS = 30_000;
const CHILD_TIMEOUT_MS = 120_000;
const ROW_ID_RE = /^[A-Za-z0-9]{10,64}$/;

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

// The stream sends a log line as a string or as `{ level, messages }`. Same
// reading as `logLineText` in convex/errorMonitorPollPlan.ts.
function logLineText(line) {
	if (typeof line === "string") return line;
	if (typeof line !== "object" || line === null) return null;
	if (!Array.isArray(line.messages)) return null;
	const text = line.messages.filter((m) => typeof m === "string").join(" ");
	return typeof line.level === "string" ? `[${line.level}] ${text}` : text;
}

function compactEntry(e) {
	const lines = [];
	let total = 0;
	for (const raw of Array.isArray(e.logLines) ? e.logLines : []) {
		if (total >= MAX_LOG_CHARS) break;
		const line = logLineText(raw);
		if (line === null) continue;
		lines.push(line.slice(0, MAX_LOG_CHARS));
		total += line.length + 1;
	}
	return {
		kind: "Completion",
		identifier: typeof e.identifier === "string" ? e.identifier : undefined,
		error: e.error.slice(0, MAX_ERROR_CHARS),
		logLines: lines,
		// Non-secret execution metadata only (never args): it lets a row with no
		// log lines say which execution it was.
		timestamp: typeof e.timestamp === "number" ? e.timestamp : undefined,
		requestId: typeof e.requestId === "string" ? e.requestId : undefined,
		executionId: typeof e.executionId === "string" ? e.executionId : undefined,
		executionTime: typeof e.executionTime === "number" ? e.executionTime : undefined,
		caller: typeof e.caller === "string" ? e.caller : undefined,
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
		tasksCreated: 0,
		tasksOpen: 0,
		failures: 0,
	};
	const finish = () => {
		const ok = counts.failures === 0 ? 1 : 0;
		stdout(
			`error-monitor-host-poll ok=${ok} entries=${counts.entries} tasks_created=${counts.tasksCreated} tasks_open=${counts.tasksOpen} failures=${counts.failures}`,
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

	// The credential must be present and non-empty before any network call or
	// child process. No fallback to another name, file or platform variable.
	const deployKey = env[DEPLOY_KEY_ENV];
	if (!deployKey) {
		loud("DEPLOY_KEY_MISSING", "env");
		return finish();
	}
	const keyDeployment = deploymentNameOfKey(deployKey);
	if (keyDeployment === null) {
		loud("DEPLOY_KEY_MALFORMED", "env");
		return finish();
	}

	// The child gets the deploy key as ITS environment variable, and only what
	// it needs to run. Never an Infisical identity.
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
		if (
			!Number.isInteger(result?.tasksCreated) ||
			!Number.isInteger(result.tasksAlreadyOpen) ||
			!Number.isInteger(result.failed)
		) {
			await record("INGEST_RESPONSE_INVALID", "poll:ingest");
			return finish();
		}
		counts.tasksCreated += result.tasksCreated;
		counts.tasksOpen += result.tasksAlreadyOpen;
		counts.failures += result.failed; // recorded by the backend
	}
	return finish();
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
