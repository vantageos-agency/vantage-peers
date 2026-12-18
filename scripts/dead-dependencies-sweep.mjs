#!/usr/bin/env node
/**
 * dead-dependencies-sweep.mjs -- list every live task whose dependsOn names a
 * cancelled, failed or deleted task, and count them (task k174cre4s9jrzyabadtm7t4nax8k7dhr).
 *
 *   node scripts/dead-dependencies-sweep.mjs                 # the deployment `npx convex run` targets
 *   node scripts/dead-dependencies-sweep.mjs --guard <path>  # through a guard script, e.g. .claude/scripts/convex-prod.sh
 *   [--page-size N]   rows per call, 1-200 (default 100)
 *   [-- <extra args for convex run>]   e.g. -- --prod
 *
 * READ-ONLY. It calls one internal query, migrations/deadDependencies:inventory, once per
 * page for each of the statuses todo and blocked, following continueCursor until isDone.
 * Nothing is written. Prints one line per frozen task, then the count.
 *
 * Exit: 0 swept (the count is complete), 2 could not judge (a call failed, or a page hit the
 * dependency-lookup budget and is marked partial: the count would be a lower bound, and a
 * lower bound is never reported as the count).
 */
import { execFileSync } from "node:child_process";

const FUNCTION = "migrations/deadDependencies:inventory";
const STATUSES = ["todo", "blocked"];
const MAX_PAGES_PER_STATUS = 1000;

/** Parse the JSON a `convex run` prints, tolerating log lines before it. */
export function parseJson(text) {
	const t = String(text).trim();
	try {
		return JSON.parse(t);
	} catch {
		const start = t.search(/[[{"]/);
		return JSON.parse(t.slice(start));
	}
}

export async function main({ argv = process.argv.slice(2), exec, out = console.log } = {}) {
	const dashDash = argv.indexOf("--");
	const own = dashDash >= 0 ? argv.slice(0, dashDash) : argv;
	const extra = dashDash >= 0 ? argv.slice(dashDash + 1) : [];
	const flag = (k, d) => {
		const i = own.indexOf(`--${k}`);
		return i >= 0 ? own[i + 1] : d;
	};
	const pageSize = Number(flag("page-size", 100));
	if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) {
		out(`REFUSED: --page-size = ${flag("page-size")} is out of expected range 1-200.`);
		return 2;
	}
	const guard = flag("guard", undefined);
	const run =
		exec ??
		((args) =>
			guard !== undefined
				? execFileSync(guard, ["run", FUNCTION, JSON.stringify(args), ...extra], {
						encoding: "utf8",
						stdio: ["ignore", "pipe", "inherit"],
						maxBuffer: 64 * 1024 * 1024,
					})
				: execFileSync("npx", ["convex", "run", FUNCTION, JSON.stringify(args), ...extra], {
						encoding: "utf8",
						stdio: ["ignore", "pipe", "inherit"],
						maxBuffer: 64 * 1024 * 1024,
					}));

	const frozen = [];
	let scanned = 0;
	try {
		for (const status of STATUSES) {
			let cursor = null;
			for (let page = 0; ; page++) {
				if (page >= MAX_PAGES_PER_STATUS) {
					out(`REFUSED: more than ${MAX_PAGES_PER_STATUS} pages of ${status} tasks; not deciding from part of the table.`);
					return 2;
				}
				const result = parseJson(run({ status, cursor, numItems: pageSize }));
				if (result.partial === true) {
					out(`REFUSED: a ${status} page hit the dependency-lookup budget (partial); lower --page-size and rerun. The count would be a lower bound.`);
					return 2;
				}
				scanned += result.scanned;
				frozen.push(...result.entries);
				if (result.isDone) break;
				cursor = result.continueCursor;
			}
		}
	} catch (err) {
		out(`REFUSED: could not judge (${err instanceof Error ? err.message : String(err)}).`);
		return 2;
	}

	for (const e of frozen) {
		const deps = e.deadDependencies.map((d) => `${d.taskId}=${d.status}`).join(",");
		out(`${e.taskId}\t${e.status}\t${e.orgId ?? "-"}\t${e.assignedTo ?? "-"}\t${JSON.stringify(e.title)}\t${deps}`);
	}
	out(`FROZEN TASKS: ${frozen.length} (todo and blocked tasks scanned: ${scanned})`);
	return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main().then((code) => process.exit(code));
}
