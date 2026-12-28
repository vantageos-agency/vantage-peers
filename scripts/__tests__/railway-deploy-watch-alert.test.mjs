import { describe, expect, it } from "vitest";
import { decide, REFUSALS_BEFORE_ALERT } from "../railway-deploy-watch-alert.mjs";

const ok = { exitCode: 0, red: [], report: "SUMMARY: all ok" };
const red = (...names) => ({
	exitCode: 1,
	red: names,
	report: [...names.map((n) => `RED ${n}: FAILED`), "OK other: SUCCESS", "SUMMARY: x"].join("\n"),
});
const refused = { exitCode: 2, red: [], report: "REFUSING TO JUDGE — API" };

/** Plays the runs in order, every alert delivered; returns the alerts. */
function play(...runs) {
	let state = { red: [], refusals: 0 };
	return runs.map((r) => {
		const d = decide(state, r);
		state = d.next;
		return d.alert;
	});
}

describe("one alert per change, never one per run", () => {
	it("green runs say nothing", () => {
		expect(play(ok, ok)).toEqual([null, null]);
	});
	it("a service that turns red is named once, with its line", () => {
		const [a, b] = play(red("svc-a"), red("svc-a"));
		expect(a).toContain("RED svc-a: FAILED");
		expect(a).not.toContain("OK other");
		expect(b).toBeNull();
	});
	it("a second red service alerts, naming the new one", () => {
		const [, b] = play(red("svc-a"), red("svc-a", "svc-b"));
		expect(b).toContain("new: svc-b");
	});
	it("a recovery is told once", () => {
		const [, b, c] = play(red("svc-a"), ok, ok);
		expect(b).toContain("recovered: svc-a");
		expect(c).toBeNull();
	});
});

describe("a watch that cannot read", () => {
	it("alerts once, at the third refusal in a row", () => {
		const out = play(refused, refused, refused, refused);
		expect(REFUSALS_BEFORE_ALERT).toBe(3);
		expect(out.map((x) => x !== null)).toEqual([false, false, true, false]);
		expect(out[2]).toContain("REFUSING TO JUDGE");
	});
	it("a refusal is not a recovery: known red services are kept", () => {
		const out = play(red("svc-a"), refused, red("svc-a"));
		expect(out[1]).toBeNull();
		expect(out[2]).toBeNull();
	});
	it("a readable run resets the count", () => {
		expect(play(refused, refused, ok, refused, refused)).toEqual([null, null, null, null, null]);
	});
	it("reading again after the refusal alert is told once", () => {
		const out = play(refused, refused, refused, ok, ok);
		expect(out[3]).toContain("reads Railway again");
		expect(out[4]).toBeNull();
	});
});
