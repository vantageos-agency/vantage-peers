/**
 * C-19 (mcp-standard, served tool descriptions): every description the server
 * SERVES over tools/list carries both languages in one string, "<English> /
 * <French>" (task k17adhp6pnh5sg64thkqjrn76x8hwwqz). No tool is exempt.
 *
 * The bilingual shape is the one mcp-doctor reads,
 * `src/detectors/c19-served-descriptions.ts` `BILINGUAL_SPLIT_RE`, copied here
 * verbatim so this suite fails where the doctor would.
 *
 * The English half is pinned BYTE FOR BYTE to what the server served at
 * 57432bbb (fixture `c19-served-english-57432bbb.json`, read from the built
 * server's tools/list), except for the examples named in MOVED_EXAMPLES: those
 * left the tool description for a parameter description, to fit the 2048-byte
 * metadata budget, and are checked to be served there.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import type { OAuthContext } from "../src/auth.js";
import { TOOL_DESCRIPTIONS_FR } from "../src/descriptionsFr.js";
import { registerTools } from "../src/tools.js";

const BILINGUAL_SPLIT_RE = /^(.{10,})\s\/\s(.{10,})$/;
const BUDGET_BYTES = 2048;
const FRENCH_TRIGGER = "À utiliser quand ";

const MOVED_EXAMPLES: Record<string, { example: string; parameter: string }> = {
	billing_summary_by_project: {
		example:
			"EXAMPLE: billing_summary_by_project project='vantage-immo' from=1783000000000 to=1783949200149.",
		parameter: "project",
	},
};

const SERVED_AT_57432BBB: Record<string, string> = JSON.parse(
	readFileSync(
		join(__dirname, "fixtures", "c19-served-english-57432bbb.json"),
		"utf-8",
	),
);

type ServedTool = {
	name: string;
	description?: string;
	inputSchema?: { properties?: Record<string, { description?: string }> };
};

async function servedTools(): Promise<ServedTool[]> {
	const server = new McpServer({ name: "t", version: "0.0.0" });
	const convex = {
		query: async () => null,
		mutation: async () => null,
		action: async () => null,
	} as unknown as Parameters<typeof registerTools>[1];
	registerTools(server, convex, {
		clientId: "m",
		userId: "m",
		scopes: [],
		scopeProfile: "master",
		fromAllowList: ["*"],
		namespaceReadPrefixes: ["*"],
		namespaceWritePrefixes: ["*"],
		expiresAt: Date.now() + 3600_000,
		isMaster: true,
	} as OAuthContext);
	const [ct, st] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "c", version: "0.0.0" });
	await Promise.all([server.connect(st), client.connect(ct)]);
	const { tools } = await client.listTools();
	await client.close();
	return tools as ServedTool[];
}

function expectedEnglish(name: string): string {
	const before = SERVED_AT_57432BBB[name] ?? "";
	const moved = MOVED_EXAMPLES[name];
	return moved ? before.replace(`${moved.example} `, "") : before;
}

/** Every way one served description can break the rule; empty when it holds. */
function problems(name: string, served: string): string[] {
	const split = BILINGUAL_SPLIT_RE.exec(served);
	const found: string[] = [];
	if (Buffer.byteLength(served, "utf8") > BUDGET_BYTES)
		found.push(`${name}: ${Buffer.byteLength(served, "utf8")} bytes`);
	if (split === null) return [...found, `${name}: no <en> / <fr> split`];
	const [, english, french] = split;
	if (english !== expectedEnglish(name))
		found.push(`${name}: English half differs`);
	if (french !== TOOL_DESCRIPTIONS_FR[name])
		found.push(`${name}: French half is not the map's entry`);
	if (!french.startsWith(FRENCH_TRIGGER))
		found.push(`${name}: French half has no trigger phrase`);
	if (!french.endsWith(".") || /[.!?]\s/.test(french))
		found.push(`${name}: French half is not one sentence`);
	return found;
}

let tools: ServedTool[] = [];
beforeAll(async () => {
	tools = await servedTools();
});

describe("C-19 — served descriptions carry English and French", () => {
	it("serves the tools of the pinned snapshot, no more, no fewer", () => {
		expect(tools.map((t) => t.name).sort()).toEqual(
			Object.keys(SERVED_AT_57432BBB).sort(),
		);
	});

	it("every served tool is bilingual, within 2048 bytes, English unchanged, French one sentence with its trigger", () => {
		expect(tools.flatMap((t) => problems(t.name, t.description ?? ""))).toEqual(
			[],
		);
	});

	it("the check is not vacuous: a removed French half and an over-budget text are both reported", () => {
		const tool = tools.find((t) => t.name === "recall");
		const served = tool?.description ?? "";
		expect(problems("recall", expectedEnglish("recall"))).toContain(
			"recall: no <en> / <fr> split",
		);
		const padded = `${served.slice(0, -1)}${"é".repeat(1100)}.`;
		expect(problems("recall", padded).join("\n")).toMatch(/recall: \d+ bytes/);
	});

	it("each moved example left a text that had it, and is served by the named parameter", () => {
		for (const [name, { example, parameter }] of Object.entries(
			MOVED_EXAMPLES,
		)) {
			const tool = tools.find((t) => t.name === name);
			expect(SERVED_AT_57432BBB[name]).toContain(example);
			expect(tool?.description).not.toContain(example);
			expect(tool?.inputSchema?.properties?.[parameter]?.description).toContain(
				example,
			);
		}
	});

	it("the French map names exactly the served tools", () => {
		expect(Object.keys(TOOL_DESCRIPTIONS_FR).sort()).toEqual(
			tools.map((t) => t.name).sort(),
		);
	});
});
