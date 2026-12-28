import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RAILWAY_API_URL } from "../railway-deploy-watch.mjs";
import { decide, main, REFUSALS_BEFORE_ALERT } from "../railway-deploy-watch-alert.mjs";

const FLEET = ["svc-a", "svc-b", "other"];
/** Every service of the fleet GREEN, except those given another verdict. */
const services = (verdicts, fleet = FLEET) =>
	fleet.map((name) => ({ key: `id-${name}`, name, verdict: verdicts[name] ?? "GREEN" }));
const ok = { exitCode: 0, services: services({}), report: "SUMMARY: all ok" };
const notJudged = (...names) => ({
	...ok,
	services: services(Object.fromEntries(names.map((n) => [n, "NOT_JUDGED"]))),
});
const red = (...names) => ({
	exitCode: 1,
	services: services(Object.fromEntries(names.map((n) => [n, "RED"]))),
	report: [...names.map((n) => `RED ${n}: FAILED`), "OK other: SUCCESS", "SUMMARY: x"].join("\n"),
});
const refused = { exitCode: 2, services: [], report: "REFUSING TO JUDGE — API" };

/** Plays the runs in order, every alert delivered; returns the alerts. */
function play(...runs) {
	let state = { red: {}, refusals: 0 };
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
	it("a redeploy of a red service is not a recovery: RED, not judged, RED is one message", () => {
		const [a, b, c] = play(red("svc-a"), notJudged("svc-a"), red("svc-a"));
		expect(a).toContain("new: svc-a");
		expect([b, c]).toEqual([null, null]);
	});
	it("RED, not judged, GREEN is new then recovered", () => {
		const [a, b, c] = play(red("svc-a"), notJudged("svc-a"), ok);
		expect(a).toContain("new: svc-a");
		expect(b).toBeNull();
		expect(c).toBe("recovered: svc-a");
	});
	it("a red service deleted from Railway is told once and forgotten", () => {
		const without = { ...ok, services: services({}, ["svc-b", "other"]) };
		const [, b, c] = play(red("svc-a"), without, without);
		expect(b).toBe("no longer on Railway: svc-a");
		expect(c).toBeNull();
	});
	it("two services of one name are two services", () => {
		const twin = (...keys) => ({
			...red("svc-a"),
			services: ["k1", "k2"].map((key) => ({
				key,
				name: "svc-a",
				verdict: keys.includes(key) ? "RED" : "GREEN",
			})),
		});
		const [, b, c] = play(twin("k1"), twin("k1", "k2"), twin("k2"));
		expect(b).toContain("new: svc-a");
		expect(c).toContain("recovered: svc-a");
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

describe("the script itself: state file, send, and nothing secret in any output", () => {
	const TOKEN = "fake-railway-token-value";
	const BEARER = "fake-station-bearer-value";
	let dir;
	let state;
	let output;
	let sent;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "watch-alert-"));
		state = join(dir, "state.json");
		output = [];
		sent = [];
		for (const m of ["log", "error"])
			vi.spyOn(console, m).mockImplementation((l) => output.push(String(l)));
	});
	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(dir, { recursive: true, force: true });
	});

	const headersCmd = (body) => {
		const path = join(dir, "headers.sh");
		writeFileSync(path, `#!/bin/sh\n${body}\n`);
		chmodSync(path, 0o755);
		return path;
	};
	const goodHeaders = () => headersCmd(`echo '{"authorization":"Bearer ${BEARER}"}'`);
	const railway = (status) => {
		const list = (...nodes) => ({ edges: nodes.map((node) => ({ node })) });
		const svc = (name, st) => {
			const dep = { id: `d-${name}`, status: st, createdAt: "2026-12-28T00:00:00Z", meta: {} };
			const inst = { environmentId: "e1", latestDeployment: dep, activeDeployments: [dep], domains: {} };
			return { id: `id-${name}`, name, serviceInstances: list(inst) };
		};
		const project = { id: "p1", name: "p", services: list(svc("svc-a", status), svc("svc-b", "SUCCESS")) };
		return { data: { projects: list(project) } };
	};
	const answer = (status, body) => ({
		status,
		json: async () => body,
		text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
	});
	const delivered = answer(200, { result: { content: [] } });
	const run = (deployment, { mcp = delivered, token = TOKEN, cmd = goodHeaders() } = {}) =>
		main({
			argv: ["node", "script", "--state", state],
			env: { PATH: process.env.PATH, RAILWAY_API_TOKEN: token, VP_HEADERS_CMD: cmd },
			// `new Headers` is what the real fetch does first: it rejects a malformed value.
			fetchImpl: async (url, init) => {
				new Headers(init.headers);
				if (url === RAILWAY_API_URL) return answer(200, railway(deployment));
				sent.push(JSON.parse(init.body).params.arguments.content);
				if (mcp instanceof Error) throw mcp;
				return mcp;
			},
			sleep: async () => {},
		});
	const said = () => [...output, ...sent].join("\n");

	it("sends once, remembers, and says nothing on the same outage", async () => {
		expect(await run("FAILED")).toBe(0);
		expect(await run("BUILDING")).toBe(0);
		expect(await run("FAILED")).toBe(0);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain("new: svc-a");
		expect(await run("SUCCESS")).toBe(0);
		expect(sent[1]).toContain("recovered: svc-a");
		expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({ red: {}, refusals: 0 });
	});

	for (const [label, mcp] of [
		["the network fails", new Error("socket closed")],
		["the tool refuses", answer(200, { result: { isError: true } })],
		["the server answers an error", answer(401, { error: { code: -1 } })],
		["the answer is not JSON", answer(502, "<html>")],
	]) {
		it(`${label}: exit 1, state untouched, the next run sends it`, async () => {
			expect(await run("FAILED", { mcp })).toBe(1);
			expect(existsSync(state)).toBe(false);
			expect(await run("FAILED")).toBe(0);
			expect(sent).toHaveLength(2);
			expect(existsSync(state)).toBe(true);
		});
	}

	for (const [label, content] of [
		["not JSON", `{"red": ${BEARER}`],
		["the shape of an older version", JSON.stringify({ red: ["svc-a"], refusals: 0 })],
	]) {
		it(`an unreadable state file (${label}) is told once, with what is RED, and set aside`, async () => {
			writeFileSync(state, content);
			expect(await run("FAILED")).toBe(0);
			expect(sent).toHaveLength(1);
			expect(sent[0]).toContain("the state file could not be read");
			expect(sent[0]).toContain("new: svc-a");
			// Node quotes only the start of a text it cannot parse, so a piece is enough.
			expect(`${sent[0]}\n${said()}`).not.toContain(content.slice(0, 7));
			expect(said()).not.toContain(BEARER);
			expect(readFileSync(`${state}.unreadable`, "utf8")).toBe(content);
			expect(await run("FAILED")).toBe(0);
			expect(sent).toHaveLength(1);
		});
	}

	it("an unreadable state file is told even when every service is fine", async () => {
		writeFileSync(state, "");
		expect(await run("SUCCESS")).toBe(0);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain("the state file could not be read");
	});

	it("an unreadable state file stays in place when the message is not delivered", async () => {
		writeFileSync(state, "");
		expect(await run("SUCCESS", { mcp: new Error("socket closed") })).toBe(1);
		expect(readFileSync(state, "utf8")).toBe("");
		expect(await run("SUCCESS")).toBe(0);
		expect(sent).toHaveLength(2);
	});

	it("a malformed Railway token is never printed nor sent", async () => {
		for (let i = 0; i < REFUSALS_BEFORE_ALERT; i++)
			expect(await run("SUCCESS", { token: `${TOKEN}\nx` })).toBe(0);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toContain("REFUSING TO JUDGE");
		expect(said()).not.toContain(TOKEN);
	});

	for (const [label, body] of [
		["a header with a line break", `printf '{"authorization":"Bearer ${BEARER}\\\\nx"}'`],
		["headers that are not JSON", `echo '${BEARER}'`],
		["a command that fails", `echo '${BEARER}' >&2; exit 1`],
	]) {
		it(`${label}: exit 1, the credential is not printed`, async () => {
			const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
			expect(await run("FAILED", { cmd: headersCmd(body) })).toBe(1);
			expect(stderr).not.toHaveBeenCalled();
			expect(said()).toContain("alert NOT delivered");
			expect(said()).not.toContain(BEARER.slice(0, 10));
			expect(existsSync(state)).toBe(false);
		});
	}
});
