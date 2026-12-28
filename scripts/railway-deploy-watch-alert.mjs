#!/usr/bin/env node
// railway-deploy-watch-alert.mjs — the scheduled form of railway-deploy-watch.mjs:
// runs the watch and sends ONE VantagePeers message to the coordinator when the set
// of RED services changes, or when the watch could not read Railway three times in a
// row. A run that changes nothing sends nothing.
//
// A RED service leaves the state in two ways only: it is judged GREEN (recovered), or
// Railway no longer lists it (said once). While it is not judged (being redeployed,
// stopped) it stays RED in the state and nothing is sent.
//
// An unreadable state file is told to the coordinator, not only to the log: the file is
// set aside as <file>.unreadable and the run starts from an empty state, so every
// service RED at that moment is named again in the same message.
//
// No error text is printed or sent as it came: it can quote a credential.
//
// Usage: node scripts/railway-deploy-watch-alert.mjs --state <file.json> [--dry-run]
//   env RAILWAY_API_TOKEN   read by the watch; never printed
//   env VP_HEADERS_CMD      executable printing the station's MCP headers as JSON
//   --dry-run               prints the message instead of sending it, state unchanged
//
// Exit: 0 nothing to say or alert delivered; 1 the alert was NOT delivered (the state
// is left as it was, so the next run tries again); 2 bad usage.

import { execFileSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { errorKind, runWatch } from "./railway-deploy-watch.mjs";

export const REFUSALS_BEFORE_ALERT = 3;
const MCP_URL = "https://mcp.vantagepeers.com/mcp";
const TASK = "k1750je84hrvezsfesyg4h9xz18mwkzv";

/** What to say about this run given the last one, and what to remember. */
export function decide(prev, run) {
	if (run.exitCode === 2) {
		const refusals = prev.refusals + 1;
		return {
			next: { red: prev.red, refusals },
			alert:
				refusals === REFUSALS_BEFORE_ALERT
					? `the deploy watch could not read Railway ${refusals} times in a row\n${run.report}`
					: null,
		};
	}
	const verdicts = new Map(run.services.map((s) => [s.key, s.verdict]));
	const known = Object.entries(prev.red);
	const namesOf = (rows) => rows.map(([, name]) => name).join(", ");
	const added = run.services
		.filter((s) => s.verdict === "RED" && !Object.hasOwn(prev.red, s.key))
		.map((s) => [s.key, s.name]);
	const recovered = known.filter(([key]) => verdicts.get(key) === "GREEN");
	const removed = known.filter(([key]) => !verdicts.has(key));
	const kept = known.filter(
		([key]) => verdicts.has(key) && verdicts.get(key) !== "GREEN",
	);
	const said = [];
	if (prev.refusals >= REFUSALS_BEFORE_ALERT)
		said.push("the deploy watch reads Railway again");
	if (added.length > 0) said.push(`new: ${namesOf(added)}`);
	if (recovered.length > 0) said.push(`recovered: ${namesOf(recovered)}`);
	if (removed.length > 0)
		said.push(`no longer on Railway: ${namesOf(removed)}`);
	const lines = run.report.split("\n").filter((l) => l.startsWith("RED "));
	return {
		next: { red: Object.fromEntries([...kept, ...added]), refusals: 0 },
		alert: said.length === 0 ? null : [said.join(" | "), ...lines].join("\n"),
	};
}

const EMPTY_STATE = { red: {}, refusals: 0 };

function readState(path) {
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch (err) {
		if (err.code === "ENOENT") return EMPTY_STATE;
		throw err;
	}
	const s = JSON.parse(text);
	const red = s?.red;
	if (typeof red !== "object" || red === null || Array.isArray(red) || !Number.isInteger(s.refusals))
		throw new Error("state file has another shape");
	return s;
}

function writeState(path, state) {
	writeFileSync(`${path}.tmp`, JSON.stringify(state));
	renameSync(`${path}.tmp`, path);
}

/** An error whose text is written here, so it is safe to print. */
class SendError extends Error {}

/** The station's headers; what the command wrote or threw is never repeated. */
function stationHeaders(env) {
	try {
		return JSON.parse(
			execFileSync(env.VP_HEADERS_CMD, [], {
				encoding: "utf8",
				env: { ...env, CLAUDE_CODE_MCP_SERVER_NAME: "vantage-peers" },
				stdio: ["ignore", "pipe", "ignore"],
			}),
		);
	} catch {
		throw new SendError("VP_HEADERS_CMD failed or did not print JSON");
	}
}

async function send(alert, env, fetchImpl) {
	const [first, ...rest] = alert.split("\n");
	const content = [
		`[STATUS] task ${TASK}: Railway deploy watch, ${first}`,
		`evidence:  scripts/railway-deploy-watch.mjs, run of ${new Date().toISOString()}`,
		...rest.map((l) => `finding:   ${l}`),
		"action:    the owner of each service named above looks at its deployment",
		"next:      one message when this changes, none before",
		"",
		`Orchestrator: Sigma — VantagePeers | ${new Date().toISOString().slice(0, 10)}`,
	].join("\n");
	const headers = stationHeaders(env);
	let res;
	let text;
	try {
		res = await fetchImpl(MCP_URL, {
			method: "POST",
			headers: {
				...headers,
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "send_message",
					arguments: { from: "sigma", channel: "pi", content },
				},
			}),
			signal: AbortSignal.timeout(20_000),
		});
		text = await res.text();
	} catch (err) {
		throw new SendError(`the request did not complete (${errorKind(err)})`);
	}
	const data = text.split("\n").find((l) => l.startsWith("data:"));
	let reply;
	try {
		reply = JSON.parse(data ? data.slice(5) : text);
	} catch {
		throw new SendError(`unreadable answer (HTTP ${res.status})`);
	}
	if (reply?.error || reply?.result?.isError || !reply?.result)
		throw new SendError(`send_message refused (HTTP ${res.status})`);
}

/** The whole script; returns the exit code. */
export async function main({ argv, env, fetchImpl, sleep }) {
	const i = argv.indexOf("--state");
	const path = i === -1 ? undefined : argv[i + 1];
	const dryRun = argv.includes("--dry-run");
	if (!path || (!dryRun && !env.VP_HEADERS_CMD)) {
		console.error(
			"usage: --state <file.json> [--dry-run], with VP_HEADERS_CMD set",
		);
		return 2;
	}
	let prev;
	let lost = null;
	try {
		prev = readState(path);
	} catch (err) {
		lost = `the state file could not be read (${errorKind(err)}), the watch starts again from an empty one`;
		console.error(`${path}: ${lost}`);
		prev = EMPTY_STATE;
	}
	const run = await runWatch({ env, fetchImpl, sleep });
	const decided = decide(prev, run);
	const { next } = decided;
	const alert =
		lost === null
			? decided.alert
			: [lost, decided.alert].filter((x) => x !== null).join("\n");
	const summary = run.report.split("\n").at(-1);
	console.log(`${new Date().toISOString()} exit ${run.exitCode} | ${summary}`);
	if (dryRun) {
		console.log(alert === null ? "nothing to send" : alert);
		return 0;
	}
	if (alert !== null) {
		try {
			await send(alert, env, fetchImpl);
			console.log("alert sent");
		} catch (err) {
			const why = err instanceof SendError ? err.message : errorKind(err);
			console.error(`alert NOT delivered: ${why}`);
			return 1;
		}
	}
	if (lost !== null) renameSync(path, `${path}.unreadable`);
	writeState(path, next);
	return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	main({ argv: process.argv, env: process.env, fetchImpl: fetch }).then(
		(code) => process.exit(code),
		(err) => {
			console.error(`the alert script failed: ${errorKind(err)}`);
			process.exit(1);
		},
	);
}
