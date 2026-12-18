// VantagePeers Cloud: the server manifest (mcp-server.json, standard C-18 / S-45).
// mcp-doctor reads this file to know which hosts the server is distributed on;
// a version that drifts from package.json makes C-18 non-conforming, and a
// target outside the standard's closed set is unjudgeable.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (name: string) =>
	JSON.parse(readFileSync(join(root, name), "utf8"));

// The closed set of S-45 (mcp-server-standard, mcp-doctor 0.40.0 README "S-45").
const KNOWN_TARGETS = new Set([
	"chatgpt",
	"google-connected-apps",
	"gemini",
	"claude",
	"claude-code",
	"cursor",
	"vscode",
	"openclaw",
	"hermes",
]);

describe("mcp-server.json", () => {
	const manifest = read("mcp-server.json");
	const pkg = read("package.json");

	it("carries the package version (C-18 parity)", () => {
		expect(manifest.version).toBe(pkg.version);
	});

	it("declares name, capabilities and both transports", () => {
		expect(manifest.name).toBe(pkg.name);
		expect(typeof manifest.capabilities).toBe("object");
		expect(manifest.transport.stdio).toBeDefined();
		expect(new URL(manifest.transport.streamableHttp.url).host).toBe(
			"mcp.vantagepeers.com",
		);
	});

	it("declares only targets of the standard's closed set, each once", () => {
		const targets: string[] = manifest.distribution.targets;
		expect(targets.length).toBeGreaterThan(0);
		expect(new Set(targets).size).toBe(targets.length);
		for (const t of targets) expect(KNOWN_TARGETS.has(t)).toBe(true);
	});
});
