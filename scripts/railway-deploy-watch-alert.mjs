#!/usr/bin/env node
// railway-deploy-watch-alert.mjs — the scheduled form of railway-deploy-watch.mjs:
// runs the watch and sends ONE VantagePeers message to the coordinator when the set
// of RED services changes (a new one, a recovery), or when the watch could not read
// Railway three times in a row. A run that changes nothing sends nothing.
//
// Usage: node scripts/railway-deploy-watch-alert.mjs --state <file.json> [--dry-run]
//   env RAILWAY_API_TOKEN   read by the watch; never printed
//   env VP_HEADERS_CMD      executable printing the station's MCP headers as JSON
//   --dry-run               prints the message instead of sending it, state unchanged
//
// Exit: 0 nothing to say or alert delivered; 1 the alert was NOT delivered (the state
// is left as it was, so the next run tries again); 2 bad usage or unreadable state.

import { execFileSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runWatch } from "./railway-deploy-watch.mjs";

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
	const added = run.red.filter((n) => !prev.red.includes(n));
	const recovered = prev.red.filter((n) => !run.red.includes(n));
	const said = [];
	if (prev.refusals >= REFUSALS_BEFORE_ALERT)
		said.push("the deploy watch reads Railway again");
	if (added.length > 0) said.push(`new: ${added.join(", ")}`);
	if (recovered.length > 0) said.push(`recovered: ${recovered.join(", ")}`);
	const lines = run.report.split("\n").filter((l) => l.startsWith("RED "));
	return {
		next: { red: run.red, refusals: 0 },
		alert: said.length === 0 ? null : [said.join(" | "), ...lines].join("\n"),
	};
}

function readState(path) {
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch (err) {
		if (err.code === "ENOENT") return { red: [], refusals: 0 };
		throw err;
	}
	const s = JSON.parse(text);
	if (!Array.isArray(s.red) || !Number.isInteger(s.refusals))
		throw new Error("state file has another shape");
	return s;
}

function writeState(path, state) {
	writeFileSync(`${path}.tmp`, JSON.stringify(state));
	renameSync(`${path}.tmp`, path);
}

async function send(alert) {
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
	const headers = JSON.parse(
		execFileSync(process.env.VP_HEADERS_CMD, [], {
			encoding: "utf8",
			env: { ...process.env, CLAUDE_CODE_MCP_SERVER_NAME: "vantage-peers" },
		}),
	);
	const res = await fetch(MCP_URL, {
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
	const text = await res.text();
	const data = text.split("\n").find((l) => l.startsWith("data:"));
	const reply = JSON.parse(data ? data.slice(5) : text);
	if (reply.error || reply.result?.isError || !reply.result)
		throw new Error(`send_message refused (HTTP ${res.status})`);
}

async function main() {
	const i = process.argv.indexOf("--state");
	const path = i === -1 ? undefined : process.argv[i + 1];
	const dryRun = process.argv.includes("--dry-run");
	if (!path || (!dryRun && !process.env.VP_HEADERS_CMD)) {
		console.error("usage: --state <file.json> [--dry-run], with VP_HEADERS_CMD set");
		return 2;
	}
	let prev;
	try {
		prev = readState(path);
	} catch (err) {
		console.error(`unreadable state ${path}: ${err.message}`);
		return 2;
	}
	const run = await runWatch({ env: process.env, fetchImpl: fetch });
	const { next, alert } = decide(prev, run);
	const summary = run.report.split("\n").at(-1);
	console.log(`${new Date().toISOString()} exit ${run.exitCode} | ${summary}`);
	if (dryRun) {
		console.log(alert === null ? "nothing to send" : alert);
		return 0;
	}
	if (alert !== null) {
		try {
			await send(alert);
			console.log("alert sent");
		} catch (err) {
			console.error(`alert NOT delivered: ${err.message}`);
			return 1;
		}
	}
	writeState(path, next);
	return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	process.exit(await main());
}
