/**
 * Day 88 — ChatGPT Apps SDK tool annotations coverage.
 *
 * Spec: https://developers.openai.com/apps-sdk/build/mcp-server (annotations)
 * VP task: k173x3t2rsggn1krc0b4y3nvw987pqwy
 *
 * Without annotations ChatGPT classifies every tool as "may modify" and
 * pops up an extra confirmation dialog for read-only calls. This test
 * asserts that all VP MCP tools register an `annotations` object with
 * `readOnlyHint`, `openWorldHint`, `destructiveHint`, and a human-readable
 * `title`.
 *
 * Day 88 baseline: 84 tools. Day 100 Phase 1+2b additions: get_task,
 * get_fix_pattern, get_mandate, get_repo_mapping, get_message,
 * get_recurring_task. B2 alias sweep: 19 more tools. Count is now pinned
 * with toBeGreaterThanOrEqual so future additions don't break CI.
 *
 * SDK signature used (mcp.d.ts:146):
 *   server.tool(name, description, paramsSchema, annotations, cb)
 */

import type { McpServer } from "@modelcontextprotocol/server";
import type { ConvexHttpClient } from "convex/browser";
import { describe, expect, it, vi } from "vitest";
import { registerTools } from "../tools.js";

interface CapturedTool {
	description: string;
	annotations?: {
		readOnlyHint?: boolean;
		openWorldHint?: boolean;
		destructiveHint?: boolean;
		title?: string;
	};
}

function buildCapturingServer(): {
	server: McpServer;
	tools: Map<string, CapturedTool>;
} {
	const tools = new Map<string, CapturedTool>();

	const fakeServer = {
		tool(...args: unknown[]): unknown {
			const name = args[0] as string;
			const description = args[1] as string;
			// 5-arg form: tool(name, desc, schema, annotations, handler)
			// 4-arg form: tool(name, desc, schema, handler) — legacy, no annotations
			let annotations: CapturedTool["annotations"] | undefined;
			if (args.length === 5) {
				const candidate = args[3];
				if (
					typeof candidate === "object" &&
					candidate !== null &&
					!Array.isArray(candidate) &&
					("readOnlyHint" in candidate ||
						"destructiveHint" in candidate ||
						"openWorldHint" in candidate ||
						"title" in candidate)
				) {
					annotations = candidate as CapturedTool["annotations"];
				}
			}
			tools.set(name, { description, annotations });
			return {};
		},
		registerTool(...args: unknown[]): unknown {
			// `server.registerTool(name, config, handler)` — the config-object
			// entry point defineTool() uses since the Day-159 boot fix (see
			// registerTool.ts). Annotations live on `config.annotations`.
			const name = args[0] as string;
			const config = args[1] as {
				description?: string;
				annotations?: CapturedTool["annotations"];
			};
			tools.set(name, {
				description: config.description ?? "",
				annotations: config.annotations,
			});
			return {};
		},
	} as unknown as McpServer;

	return { server: fakeServer, tools };
}

function buildMockConvex(): ConvexHttpClient {
	return {
		query: vi.fn().mockResolvedValue([]),
		mutation: vi.fn().mockResolvedValue(null),
		action: vi.fn().mockResolvedValue(null),
	} as unknown as ConvexHttpClient;
}

// ─────────────────────────────────────────────────────────────────────────────
// Expected categorization.
// Day 88 baseline: 34 readOnly + 41 write + 9 destructive = 84 tools.
// Day 100 Phase 1+2b: +6 readOnly get_by_id tools (get_task, get_fix_pattern,
//   get_mandate, get_repo_mapping, get_message, get_recurring_task).
// Day 92: +get_briefing_note, +whoami, +validate_task_payload (readOnly).
// Day 159 alias cleanup (mission vp-mcp-alias-cleanup-v1 S2): the 14 condemned
//   duplicate aliases were removed, so the former alias entries in these sets
//   (check_mandate_spending, search_memories_by_*, search_components_by_keyword,
//   search_fix_patterns_by_semantic readOnly; delete_repo_mapping,
//   delete_deployment destructive) are dropped — only their survivors remain.
// Task k173r2p1yh94m5f7yvgr1b30gx8dn3ez: the `components` table and its six
//   tools (list_components, register_component, get_component,
//   update_component, delete_component, search_components) were removed —
//   dropped from READ_ONLY_TOOLS/DESTRUCTIVE_TOOLS below.
// ─────────────────────────────────────────────────────────────────────────────

const READ_ONLY_TOOLS = new Set([
	"get_memory",
	"get_tool_usage",
	"get_owner_tool_usage",
	"recall",
	"text_search",
	"hybrid_search",
	"get_profile",
	"list_memories",
	"check_messages",
	"list_blocked_on_me",
	"next_task",
	"list_peers",
	"list_messages",
	"list_broadcast_status",
	"list_tasks",
	"list_tasks_by_mission",
	"list_missions",
	"get_mission",
	"get_diary",
	"list_diaries",
	"list_briefing_notes",
	"list_recurring_tasks",
	"validate_mandate_spending",
	"list_mandates",
	"get_bu",
	"list_bus",
	"list_repo_mappings",
	"get_github_owner_bindings",
	"list_issues",
	"get_issue",
	"issue_stats",
	"search_fix_patterns",
	"list_fix_patterns",
	"get_mission_template",
	"list_errors",
	"get_error",
	// Day 100 — Phase 1 get_by_id surface additions (task k172735brsw6bc3j2dkkkfxqrx88kkjq)
	"get_task",
	"get_fix_pattern",
	"get_mandate",
	"get_repo_mapping",
	"get_repo_route",
	"check_repo_routing",
	// Day 100 — Phase 2b get_by_id surface additions (same task; episodes dropped — uses get_memory)
	"get_message",
	"get_recurring_task",
	// Day 92 read-only tools added after Day 88
	"get_briefing_note",
	"get_bulk_complete_run", // R-31: status row of a bulk_complete_tasks run
	"whoami",
	"validate_task_payload",
	// Day 102 — CRUD baseline PR-B episode 5-op surface (mission k575kc1r)
	"get_episode",
	"list_episodes",
	"search_episodes_by_keyword",
	"search_episodes_by_semantic",
	// Day 102 — CRUD baseline PR-C-bis option B 3-entity searchIndex (mission k575kc1r)
	"search_tasks_by_keyword",
	"search_messages_by_keyword",
	"search_briefing_notes_by_keyword",
	// export_okf_bundle is NOT here: it stores a blob and binds its storageId to
	// the exporter's org (kbUploads), so it writes (readOnlyHint=false).
	// Day 108 — OKF Phase 2 B1 (mission k5779qbxh, task k1796g7g): validate
	// action runs the pure validator against a fetched tarball without
	// touching the DB; readOnlyHint=true at validateOkfBundle.ts.
	"validate_okf_bundle",
	// Day 130 (k17dhcmzqafve1ayzvh833kf558ae019) — billing consolidation query,
	// pure read over tasks:billingSummaryByProject, no mutation.
	"billing_summary_by_project",
	// PR-I — improvisation_digest is a pure read query (improvisationDigest:scanWindow),
	// ADVISORY-only; readOnlyHint=true is semantically correct.
	"improvisation_digest",
	// Debate room: a read of the caller's own room (debate:getRoom). debate_post_turn
	// writes, so it is deliberately NOT in this set.
	"debate_get_room",
]);

const DESTRUCTIVE_TOOLS = new Set([
	"soft_delete_memory",
	"erase_memory",
	"erase_row",
	"erase_fix_pattern",
	"soft_delete_mission_template",
	"delete_message",
	"delete_task",
	"bulk_delete_tasks",
	"block_task",
	"delete_recurring_task",
	"delete_bu",
	"remove_repo_mapping",
	"remove_deployment",
]);

describe("ChatGPT Apps SDK tool annotations (Day 88)", () => {
	it("registers at least 84 VP MCP tools (Day 88 baseline; count grows with new tools)", () => {
		const { server, tools } = buildCapturingServer();
		registerTools(server, buildMockConvex());
		// Day 88 baseline was 84. Day 100 B2 is 103. Pin to >= baseline so
		// future tool additions don't break CI; invariants (annotations) are
		// enforced per-tool in the following tests.
		expect(tools.size).toBeGreaterThanOrEqual(84);
	});

	it("every tool carries an annotations object with the 3 required hints + title", () => {
		const { server, tools } = buildCapturingServer();
		registerTools(server, buildMockConvex());

		const missing: string[] = [];
		for (const [name, captured] of tools) {
			if (!captured.annotations) {
				missing.push(`${name}: no annotations object`);
				continue;
			}
			const a = captured.annotations;
			if (typeof a.readOnlyHint !== "boolean") {
				missing.push(`${name}: missing readOnlyHint`);
			}
			if (typeof a.openWorldHint !== "boolean") {
				missing.push(`${name}: missing openWorldHint`);
			}
			if (typeof a.destructiveHint !== "boolean") {
				missing.push(`${name}: missing destructiveHint`);
			}
			if (typeof a.title !== "string" || a.title.length === 0) {
				missing.push(`${name}: missing title`);
			}
		}

		expect(missing, missing.join("\n")).toEqual([]);
	});

	it("all 34 read-only tools have readOnlyHint=true and destructiveHint=false", () => {
		const { server, tools } = buildCapturingServer();
		registerTools(server, buildMockConvex());

		const mismatches: string[] = [];
		for (const name of READ_ONLY_TOOLS) {
			const t = tools.get(name);
			if (!t) {
				mismatches.push(`${name}: not registered`);
				continue;
			}
			if (t.annotations?.readOnlyHint !== true) {
				mismatches.push(`${name}: readOnlyHint=${t.annotations?.readOnlyHint}`);
			}
			if (t.annotations?.destructiveHint !== false) {
				mismatches.push(
					`${name}: destructiveHint=${t.annotations?.destructiveHint}`,
				);
			}
		}
		expect(mismatches, mismatches.join("\n")).toEqual([]);
		// Day 88 baseline: 34. Day 100 B2 additions bring total to 44.
		expect(READ_ONLY_TOOLS.size).toBeGreaterThanOrEqual(34);
	});

	it("all destructive tools have destructiveHint=true and readOnlyHint=false", () => {
		const { server, tools } = buildCapturingServer();
		registerTools(server, buildMockConvex());

		const mismatches: string[] = [];
		for (const name of DESTRUCTIVE_TOOLS) {
			const t = tools.get(name);
			if (!t) {
				mismatches.push(`${name}: not registered`);
				continue;
			}
			if (t.annotations?.destructiveHint !== true) {
				mismatches.push(
					`${name}: destructiveHint=${t.annotations?.destructiveHint}`,
				);
			}
			if (t.annotations?.readOnlyHint !== false) {
				mismatches.push(`${name}: readOnlyHint=${t.annotations?.readOnlyHint}`);
			}
		}
		expect(mismatches, mismatches.join("\n")).toEqual([]);
		// Day 88 baseline: 9 destructive survivors (day159 removed the 2 alias twins).
		expect(DESTRUCTIVE_TOOLS.size).toBeGreaterThanOrEqual(9);
	});

	it("all write tools have readOnlyHint=false and destructiveHint=false", () => {
		const { server, tools } = buildCapturingServer();
		registerTools(server, buildMockConvex());

		const writeTools: string[] = [];
		const mismatches: string[] = [];
		for (const [name, t] of tools) {
			if (READ_ONLY_TOOLS.has(name) || DESTRUCTIVE_TOOLS.has(name)) continue;
			writeTools.push(name);
			if (t.annotations?.readOnlyHint !== false) {
				mismatches.push(`${name}: readOnlyHint=${t.annotations?.readOnlyHint}`);
			}
			if (t.annotations?.destructiveHint !== false) {
				mismatches.push(
					`${name}: destructiveHint=${t.annotations?.destructiveHint}`,
				);
			}
		}
		expect(mismatches, mismatches.join("\n")).toEqual([]);
		// Day 88 baseline: 41. Count grows with new write tools; pin to >= baseline.
		expect(writeTools.length).toBeGreaterThanOrEqual(41);
	});

	it("every tool sets openWorldHint=false (VP is a closed Convex world)", () => {
		const { server, tools } = buildCapturingServer();
		registerTools(server, buildMockConvex());

		const mismatches: string[] = [];
		for (const [name, t] of tools) {
			if (t.annotations?.openWorldHint !== false) {
				mismatches.push(
					`${name}: openWorldHint=${t.annotations?.openWorldHint}`,
				);
			}
		}
		expect(mismatches, mismatches.join("\n")).toEqual([]);
	});
});
