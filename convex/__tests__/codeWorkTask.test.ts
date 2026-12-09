// codeWorkTask.test.ts — the D2 classifier: is this task CODE WORK (so it must name its repo)?
// Small, deterministic, one helper (convex/lib/codeWorkTask.ts). Both poles per signal.
import { describe, expect, test } from "vitest";
import { isCodeWorkTask, ROUTE_OVERRIDE_MIN } from "../lib/codeWorkTask";

const work = (description?: string, title = "t", tags?: string[]) =>
	isCodeWorkTask({
		title,
		...(description !== undefined ? { description } : {}),
		...(tags ? { tags } : {}),
	});

describe("isCodeWorkTask: code work", () => {
	test("a PR reference in the description", () => {
		expect(work("Fix the thing, see PR #123")).toBe(true);
		expect(work("see pr #7")).toBe(true);
	});
	test("a github pull URL", () => {
		expect(work("https://github.com/acme/app/pull/42")).toBe(true);
	});
	test("a branch", () => {
		expect(work("branch: sigma/task-x")).toBe(true);
		expect(work("Work on `branch=feat/foo-bar`")).toBe(true);
	});
	test("a TESTS block with RED:/GREEN: lines", () => {
		expect(work("TESTS\nRED: vitest fails 3\nGREEN: vitest passes")).toBe(true);
		expect(work("steps\n  GREEN: all pass")).toBe(true);
	});
	test("a [REVIEW] task, by title or by tag", () => {
		expect(work(undefined, "[REVIEW] PR #5 acme/app — scope")).toBe(true);
		expect(work(undefined, "[Review] check it")).toBe(true);
		expect(work("plain", "check it", ["review"])).toBe(true);
	});
});

describe("isCodeWorkTask: not code work", () => {
	test("no description", () => {
		expect(work(undefined)).toBe(false);
	});
	test("plain prose, even mentioning a branch of the company or the word red", () => {
		expect(work("Call the branch office about the red folder")).toBe(false);
		expect(work("Write the quarterly summary")).toBe(false);
	});
	test("a PR number with no 'PR #' form, or lowercase red:/green: prose", () => {
		expect(work("issue #123 is open")).toBe(false);
		expect(work("the red: green: words in a sentence")).toBe(false);
	});
	test("a title that merely contains the word review", () => {
		expect(work("x", "Weekly review of invoices")).toBe(false);
	});
});

describe("ROUTE_OVERRIDE_MIN", () => {
	test("is 10", () => {
		expect(ROUTE_OVERRIDE_MIN).toBe(10);
	});
});
