/**
 * The post-deploy probe (scripts/post-deploy-probe.mjs) calls the production MCP
 * server with arguments its own stub never checks. On 2026-12-23 it failed on
 * production for that reason alone: `create_recurring_task` requires `project`,
 * the probe sent none, and every probe test was green.
 *
 * Here the probe runs against its stub, which records each call, and every
 * recorded call is replayed on the REAL server definitions through an in-memory
 * transport, so the SDK itself validates the arguments. The Convex client answers
 * null: only the input validation is under test.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OAuthContext } from "../src/auth.js";
import { registerTools } from "../src/tools.js";

const SCRIPTS = join(import.meta.dirname, "../../scripts");
type Call = { name: string; args: Record<string, unknown> };

/** Runs the probe on a healthy stub with two agents per organisation; returns its calls. */
async function recordProbeCalls(): Promise<{ exit: number; calls: Call[] }> {
	const dir = mkdtempSync(join(tmpdir(), "probe-args-"));
	const port = join(dir, "port");
	const record = join(dir, "calls.jsonl");
	const stub = spawn(
		process.execPath,
		[join(SCRIPTS, "__tests__/fixtures/post-deploy-probe-stub.mjs"), port],
		{ env: { ...process.env, STUB_MODE: "ok", STUB_RECORD: record } },
	);
	try {
		for (let i = 0; i < 100 && !existsSync(port); i++)
			await new Promise((r) => setTimeout(r, 50));
		const files: Record<string, string> = {};
		for (const k of ["A", "B", "A2", "B2"]) {
			files[`VP_PROBE_BEARER_${k}`] = join(dir, `${k}.bearer`);
			writeFileSync(
				files[`VP_PROBE_BEARER_${k}`],
				`bearer-${k.toLowerCase()}\n`,
			);
		}
		const env: NodeJS.ProcessEnv = { ...process.env, ...files };
		for (const k of ["A", "B", "A2", "B2"])
			delete env[`VP_PROBE_${k}_SEAT_BEARER`];
		env.VP_PROBE_MCP_URL = `http://127.0.0.1:${readFileSync(port, "utf8")}/mcp`;
		const exit = await new Promise<number>((resolve) => {
			spawn(process.execPath, [join(SCRIPTS, "post-deploy-probe.mjs")], {
				env,
			}).on("close", (code) => resolve(code ?? -1));
		});
		const calls = readFileSync(record, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Call);
		return { exit, calls };
	} finally {
		stub.kill();
	}
}

const convex = {
	query: async () => null,
	mutation: async () => null,
	action: async () => null,
} as unknown as Parameters<typeof registerTools>[1];
const seat = {
	clientId: "probe",
	userId: "probe",
	scopes: ["mcp:full"],
	scopeProfile: "probe",
	fromAllowList: ["stub-a"],
	namespaceReadPrefixes: [],
	namespaceWritePrefixes: [],
	expiresAt: Date.now() + 3600_000,
	isMaster: false,
	accessTokenHash: "a".repeat(64),
	clerkOrgSlug: "stub-org-a",
} as unknown as OAuthContext;

describe("post-deploy probe: its calls fit the real tool arguments", () => {
	const client = new Client({ name: "c", version: "0.0.0" });
	beforeAll(async () => {
		const server = new McpServer({ name: "t", version: "0.0.0" });
		registerTools(server, convex, seat);
		const [ct, st] = InMemoryTransport.createLinkedPair();
		await Promise.all([server.connect(st), client.connect(ct)]);
	});
	afterAll(() => client.close());

	const refusalOf = async (c: Call): Promise<string | null> => {
		const res = await client.callTool({ name: c.name, arguments: c.args }).then(
			(r) => JSON.stringify(r),
			(e: unknown) => String(e),
		);
		return /input validation error|invalid arguments for tool|tool \S+ (not found|disabled)/i.test(
			res,
		)
			? `${c.name}: ${res.slice(0, 300)}`
			: null;
	};

	it("control: a call without a required argument, or to no tool, is reported", async () => {
		expect(
			await refusalOf({ name: "create_recurring_task", args: { title: "x" } }),
		).toContain("project");
		expect(await refusalOf({ name: "no_such_tool", args: {} })).not.toBeNull();
	});

	it("every call the probe makes passes the input validation", async () => {
		const { exit, calls } = await recordProbeCalls();
		expect(exit).toBe(0);
		const names = new Set(calls.map((c) => c.name));
		for (const n of [
			"whoami",
			"store_memory",
			"get_memory",
			"send_message",
			"check_messages",
			"create_recurring_task",
			"get_recurring_task",
			"pause_recurring_task",
			"resume_recurring_task",
			"delete_recurring_task",
		])
			expect(names).toContain(n);
		const refused = new Set<string>();
		for (const c of calls) {
			const r = await refusalOf(c);
			if (r) refused.add(r);
		}
		expect([...refused]).toEqual([]);
	}, 60_000);
});
