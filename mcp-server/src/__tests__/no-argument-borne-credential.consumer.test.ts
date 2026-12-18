/**
 * Consumer pin: no agent credential travels as an argument of a public Convex door.
 *
 * Task k17a9w20vqxe1qtn5e42nkpyh18fdz5a. The backend removed `agentCredentialSecret`
 * from 14 public doors (tasks:* x13, messages:sendMessage). The MCP side must agree:
 *   1. a stray `agentCredentialSecret` in the args is no longer a proof that
 *      suppresses the `verifiedActor` claim;
 *   2. no non-test MCP source file mentions the credential argument at all, so the
 *      MCP never forwards it to Convex.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type VerifiedActorArg, withActorClaim } from "../verifiedActor.js";

const ACTOR: VerifiedActorArg = {
	agentId: "r57d7scvxejmb6fbdpxxx32ndn8fcnat",
	orgSlug: "acme",
};

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function sourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		if (entry === "__tests__") continue;
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
		else if (full.endsWith(".ts")) out.push(full);
	}
	return out;
}

describe("no agent credential is forwarded as an argument", () => {
	it("tasks:start with a stray agentCredentialSecret still carries verifiedActor", () => {
		const out = withActorClaim(
			"tasks:start",
			{
				taskId: "k17a9w20vqxe1qtn5e42nkpyh18fdz5a",
				agentCredentialSecret: "x",
			},
			ACTOR,
			false,
		) as Record<string, unknown>;
		expect(out.verifiedActor).toEqual(ACTOR);
	});

	it("messages:sendMessage with a sender and a stray secret still carries verifiedActor", () => {
		const out = withActorClaim(
			"messages:sendMessage",
			{ from: "hélios", agentCredentialSecret: "x" },
			ACTOR,
			false,
		) as Record<string, unknown>;
		expect(out.verifiedActor).toEqual(ACTOR);
	});

	it("scans a non-empty set of MCP sources", () => {
		expect(sourceFiles(SRC_ROOT).length).toBeGreaterThan(10);
	});

	it("no non-test MCP source mentions agentCredentialSecret", () => {
		const offenders = sourceFiles(SRC_ROOT).filter((f) =>
			readFileSync(f, "utf8").includes("agentCredentialSecret"),
		);
		expect(offenders).toEqual([]);
	});
});
