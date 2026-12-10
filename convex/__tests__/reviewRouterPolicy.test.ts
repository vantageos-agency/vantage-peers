import { describe, expect, test } from "vitest";
import {
	aggregateProbabilities,
	buildStates,
	CONFIDENT_THRESHOLD,
	commandSignals,
	decideRoute,
	STATE_CHAR_CAP,
	UNCERTAIN_THRESHOLD,
} from "../lib/reviewRouterPolicy";

const NONE = { schemaChanged: false, testsDeleted: false };
const p = (docs_only: number, touches_auth: number, adds_tests = 0) => ({
	docs_only,
	touches_auth,
	adds_tests,
});

describe("decideRoute", () => {
	test("thresholds are named constants", () => {
		expect(CONFIDENT_THRESHOLD).toBe(0.65);
		expect(UNCERTAIN_THRESHOLD).toBe(0.35);
	});

	test("documentation PR -> skip", () => {
		const d = decideRoute({ probabilities: p(0.95, 0.01), signals: NONE });
		expect(d.route).toBe("skip");
		expect(d.toConfirm).toBe(false);
	});

	test("auth PR (touches_auth 0.99) -> security", () => {
		const d = decideRoute({ probabilities: p(0.0, 0.99), signals: NONE });
		expect(d.route).toBe("security");
		expect(d.toConfirm).toBe(false);
	});

	test("uncertain critical (0.5) -> review, to confirm, even for a docs PR", () => {
		const d = decideRoute({ probabilities: p(0.9, 0.5), signals: NONE });
		expect(d.route).toBe("review");
		expect(d.toConfirm).toBe(true);
	});

	test("schema changed with docs_only 0.9 -> review to confirm (command signal beats skip)", () => {
		const d = decideRoute({
			probabilities: p(0.9, 0.0),
			signals: { schemaChanged: true, testsDeleted: false },
		});
		expect(d.route).toBe("review");
		expect(d.toConfirm).toBe(true);
		expect(d.reasons.join(" ")).toContain("schema");
	});

	test("a deleted test with docs_only 0.9 -> review to confirm", () => {
		const d = decideRoute({
			probabilities: p(0.9, 0.0),
			signals: { schemaChanged: false, testsDeleted: true },
		});
		expect(d.route).toBe("review");
		expect(d.toConfirm).toBe(true);
	});

	test("ordinary code PR -> review, nothing to confirm", () => {
		const d = decideRoute({ probabilities: p(0.1, 0.05, 0.9), signals: NONE });
		expect(d.route).toBe("review");
		expect(d.toConfirm).toBe(false);
	});

	test("edge: 0.65 exactly counts as >= (security and skip)", () => {
		expect(
			decideRoute({ probabilities: p(0, 0.65), signals: NONE }).route,
		).toBe("security");
		expect(
			decideRoute({ probabilities: p(0.65, 0), signals: NONE }).route,
		).toBe("skip");
	});

	test("edge: just under 0.65 docs_only is not a skip", () => {
		expect(
			decideRoute({ probabilities: p(0.6499, 0), signals: NONE }).route,
		).toBe("review");
	});

	test("edge: 0.35 exactly -> toConfirm; 0.3499 -> not", () => {
		const at = decideRoute({ probabilities: p(0.9, 0.35), signals: NONE });
		expect(at.route).toBe("review");
		expect(at.toConfirm).toBe(true);
		expect(
			decideRoute({ probabilities: p(0.9, 0.3499), signals: NONE }).route,
		).toBe("skip");
	});

	test("failure -> review and the reason names the failure", () => {
		const d = decideRoute({
			probabilities: null,
			signals: NONE,
			failure: "gateway HTTP 500",
		});
		expect(d.route).toBe("review");
		expect(d.reasons.join(" ")).toContain("gateway HTTP 500");
		expect(d.probabilities).toBeNull();
	});

	test("failure wins even when probabilities are present", () => {
		const d = decideRoute({
			probabilities: p(0.99, 0),
			signals: NONE,
			failure: "timeout",
		});
		expect(d.route).toBe("review");
	});

	test("null probabilities with no failure text still -> review", () => {
		const d = decideRoute({ probabilities: null, signals: NONE });
		expect(d.route).toBe("review");
		expect(d.reasons.length).toBeGreaterThan(0);
	});
});

describe("commandSignals", () => {
	test("schema.ts anywhere, and prisma/schema.prisma", () => {
		expect(
			commandSignals([{ filename: "convex/schema.ts", status: "modified" }])
				.schemaChanged,
		).toBe(true);
		expect(
			commandSignals([{ filename: "apps/x/convex/schema.ts", status: "added" }])
				.schemaChanged,
		).toBe(true);
		expect(
			commandSignals([{ filename: "prisma/schema.prisma", status: "modified" }])
				.schemaChanged,
		).toBe(true);
	});
	test("lookalikes are not a schema change", () => {
		expect(
			commandSignals([{ filename: "docs/myschema.ts", status: "modified" }])
				.schemaChanged,
		).toBe(false);
		expect(
			commandSignals([{ filename: "docs/schema.md", status: "modified" }])
				.schemaChanged,
		).toBe(false);
	});
	test("testsDeleted only for a REMOVED test or spec file", () => {
		expect(
			commandSignals([
				{ filename: "convex/__tests__/a.test.ts", status: "removed" },
			]).testsDeleted,
		).toBe(true);
		expect(
			commandSignals([{ filename: "src/a.spec.tsx", status: "removed" }])
				.testsDeleted,
		).toBe(true);
		expect(
			commandSignals([{ filename: "tests/test_a.py", status: "removed" }])
				.testsDeleted,
		).toBe(true);
		expect(
			commandSignals([
				{ filename: "convex/__tests__/a.test.ts", status: "modified" },
			]).testsDeleted,
		).toBe(false);
		expect(
			commandSignals([{ filename: "src/a.ts", status: "removed" }])
				.testsDeleted,
		).toBe(false);
	});
});

describe("buildStates", () => {
	test("a small PR is one state carrying title, body and patch", () => {
		const s = buildStates("T", "B", [{ filename: "a.ts", patch: "+x" }]);
		expect(s).toHaveLength(1);
		expect(s[0]).toContain("T");
		expect(s[0]).toContain("a.ts");
		expect(s[0]).toContain("+x");
	});

	test("a 60,000-character diff over 2 files is split per file, not truncated into one", () => {
		const files = [
			{ filename: "a.ts", patch: `A${"a".repeat(29999)}` },
			{ filename: "b.ts", patch: `B${"b".repeat(29999)}` },
		];
		const s = buildStates("T", "B", files);
		expect(s.length).toBeGreaterThan(1);
		expect(s).toHaveLength(2);
		expect(s[0]).toContain("a.ts");
		expect(s[1]).toContain("b.ts");
		for (const state of s)
			expect(state.length).toBeLessThanOrEqual(STATE_CHAR_CAP);
		// the whole of each file is present: nothing was cut
		expect(s[0]).toContain("a".repeat(29999));
		expect(s[1]).toContain("b".repeat(29999));
		expect(s.join("")).not.toContain("TRUNCATED");
	});

	test("a single file over the cap is cut with an explicit marker, never silently", () => {
		const s = buildStates("T", "B", [
			{ filename: "big.ts", patch: "x".repeat(70000) },
			{ filename: "small.ts", patch: "+y" },
		]);
		expect(s).toHaveLength(2);
		expect(s[0]).toContain("TRUNCATED");
		expect(s[0]).toContain("70000");
		expect(s[0].length).toBeLessThanOrEqual(STATE_CHAR_CAP);
		expect(s[1]).not.toContain("TRUNCATED");
	});

	test("an explicit small cap is honoured", () => {
		const s = buildStates(
			"T",
			"B",
			[
				{ filename: "a.ts", patch: "a".repeat(400) },
				{ filename: "b.ts", patch: "b".repeat(400) },
			],
			600,
		);
		expect(s).toHaveLength(2);
		for (const state of s) expect(state.length).toBeLessThanOrEqual(600);
	});

	test("every state carries the title", () => {
		const s = buildStates("UNIQUE-TITLE", "B", [
			{ filename: "a.ts", patch: "a".repeat(30000) },
			{ filename: "b.ts", patch: "b".repeat(30000) },
		]);
		for (const state of s) expect(state).toContain("UNIQUE-TITLE");
	});
});

describe("aggregateProbabilities (per-question table)", () => {
	const per = [
		{ docs_only: 0.99, touches_auth: 0.1, adds_tests: 0.0 },
		{ docs_only: 0.02, touches_auth: 0.8, adds_tests: 0.7 },
		{ docs_only: 0.5, touches_auth: 0.3, adds_tests: 0.2 },
	];
	test("docs_only is an every-file question: MIN", () => {
		expect(aggregateProbabilities(per).docs_only).toBe(0.02);
	});
	test("touches_auth is an any-file question: MAX", () => {
		expect(aggregateProbabilities(per).touches_auth).toBe(0.8);
	});
	test("adds_tests is an any-file question: MAX", () => {
		expect(aggregateProbabilities(per).adds_tests).toBe(0.7);
	});
	test("one state aggregates to itself", () => {
		expect(aggregateProbabilities([per[0]])).toEqual(per[0]);
	});
});
