/**
 * Guarantees mcp-server/dist was built from the sources in the tree now, and
 * rebuilds it when it was not. A failed build THROWS: there is no fallback to
 * an existing dist, whatever its age.
 *
 * Freshness is a content hash of the build inputs (scripts/dist-stamp.mjs),
 * never a file time. A fresh dist costs one hash (milliseconds); a stale or
 * unstamped one costs one `tsc` build.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error plain ESM script shared with the build, no type declarations
import { checkStamp, writeStamp } from "../../scripts/dist-stamp.mjs";

export function ensureFreshDist(pkgRoot: string): {
	rebuilt: boolean;
	reason: string;
} {
	const before = checkStamp(pkgRoot) as { fresh: boolean; reason: string };
	if (before.fresh) return { rebuilt: false, reason: before.reason };

	// --ignore-scripts: skip pre/postbuild (the boot-check smoke is not needed
	// to read the tool list). The stamp is written here, after the build this
	// function ran itself succeeded; a dist built by plain `npm run build`
	// carries none and is therefore rebuilt and stamped.
	const build = spawnSync("npm", ["run", "build", "--ignore-scripts"], {
		cwd: pkgRoot,
		encoding: "utf-8",
		shell: process.platform === "win32",
	});
	if (build.status !== 0) {
		throw new Error(
			`ensureFreshDist: dist is stale (${before.reason}) and "npm run build" failed (status ${build.status}); refusing to use the old dist.\n--- stdout ---\n${build.stdout}\n--- stderr ---\n${build.stderr}`,
		);
	}
	writeStamp(pkgRoot);
	const after = checkStamp(pkgRoot) as { fresh: boolean; reason: string };
	if (!after.fresh || !existsSync(join(pkgRoot, "dist", "server.js"))) {
		throw new Error(
			`ensureFreshDist: "npm run build" reported success but dist is still not fresh (${after.reason}).`,
		);
	}
	return { rebuilt: true, reason: before.reason };
}
