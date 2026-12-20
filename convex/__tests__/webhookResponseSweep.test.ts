// The sweep: a suite cannot POST to /github/webhook and skip the canary.
// The suite list is DERIVED at runtime (every test file naming the route), never
// typed, so a new suite is covered the day it is written.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, test } from "vitest";

const ROOT = join(__dirname, "..");
const SELF = new Set(["webhookResponseSweep.test.ts", "webhookResponseCanary.test.ts"]);

const walk = (dir: string): string[] =>
	readdirSync(dir).flatMap((name) => {
		const p = join(dir, name);
		if (name === "node_modules") return [];
		return statSync(p).isDirectory() ? walk(p) : [p];
	});

const TEST_FILE = /\.test\.(ts|tsx|mjs|js)$/;
const CANARY = /\bexpectWebhook(Processed|ShortCircuit)\(/;

const suites = walk(ROOT)
	.filter((p) => TEST_FILE.test(p) && !SELF.has(p.split("/").pop() as string))
	.filter((p) => readFileSync(p, "utf8").includes("/github/webhook"))
	.map((p) => relative(ROOT, p))
	.sort();

describe("every suite that POSTs to /github/webhook asserts through the early-return canary", () => {
	test("the derivation finds the suites (a sweep over nothing proves nothing)", () => {
		expect(suites.length).toBeGreaterThanOrEqual(9);
	});

	test.each(suites)("%s calls expectWebhookProcessed or expectWebhookShortCircuit", (suite) => {
		const src = readFileSync(join(ROOT, suite), "utf8");
		expect(
			CANARY.test(src),
			`${suite} POSTs to /github/webhook but never calls expectWebhookProcessed(...) / expectWebhookShortCircuit(...): a short-circuited delivery would pass it green`,
		).toBe(true);
	});

	test("a suite that imports the helper but never calls it is not covered", () => {
		const importOnly = `import { expectWebhookProcessed } from "../../tests/lib/webhookResponse";\nconst x = "/github/webhook";`;
		expect(CANARY.test(importOnly)).toBe(false);
	});
});
