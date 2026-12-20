// allow-missing-refs: new helper file the subagent creates
// ─────────────────────────────────────────────────────────────────────────────
// webhookResponse.ts — the canary for `POST /github/webhook` early returns.
// ─────────────────────────────────────────────────────────────────────────────
// The route answers EVERY early exit with HTTP 200 and a body `OK - <reason>`
// (convex/http.ts: "OK - unmapped repo", "OK - no template", "OK - duplicate
// delivery", ...). Only a delivery that ran to the end answers exactly `OK`.
// A suite whose assertions are loose ("no duplicate", "task closed") passes
// GREEN on a short-circuit, because nothing was created and nothing was
// checked: green by vacuum. Asserting the HTTP status alone cannot see it,
// since the short-circuit is a 200 as well.
//
// So every webhook POST in a suite states its expectation through one of:
//   - expectWebhookProcessed(res)             the delivery ran to the end
//   - expectWebhookShortCircuit(res, reason)  the delivery exited early, ON PURPOSE
// The sweep `webhookResponseSweep.test.ts` fails any suite that POSTs to the
// route without calling one of them.
//
// Both helpers read a CLONE of the response, so the caller can still read
// `res.text()` / `res.json()` afterwards.
// ─────────────────────────────────────────────────────────────────────────────

import { expect } from "vitest";

/** The body of a delivery that ran to the end (convex/http.ts, last line of the handler). */
export const PROCESSED_BODY = "OK";

/** The convention every early return follows. */
const SHORT_CIRCUIT = /^OK - /;

const describeBody = async (res: Response): Promise<string> => {
	const body = await res.clone().text();
	return body;
};

/**
 * The delivery was processed: HTTP 200 and a body of exactly `OK`.
 * Fails, naming the cause, on a short-circuit (`OK - <reason>`) and,
 * separately, on any non-200 status.
 */
export async function expectWebhookProcessed(res: Response): Promise<void> {
	const body = await describeBody(res);
	if (res.status !== 200) {
		expect.fail(
			`webhook answered HTTP ${res.status} ("${body}") — not a processed delivery, the suite measures nothing`,
		);
	}
	if (SHORT_CIRCUIT.test(body)) {
		expect.fail(`webhook short-circuited ("${body}") — the suite measures nothing`);
	}
	if (body !== PROCESSED_BODY) {
		expect.fail(
			`webhook answered an unrecognised body ("${body}"), expected exactly "${PROCESSED_BODY}" — the suite cannot tell what it measured`,
		);
	}
}

/**
 * The delivery exited early ON PURPOSE: HTTP 200 and a body `OK - <reason>`
 * where `reason` is the expected text (a prefix is enough, e.g. "installation
 * deleted" matches "OK - installation deleted, 2 binding(s) deactivated").
 * A test using this states the early exit it asserts; it is not exempt.
 */
export async function expectWebhookShortCircuit(
	res: Response,
	reason: string,
): Promise<void> {
	const body = await describeBody(res);
	if (res.status !== 200) {
		expect.fail(
			`webhook answered HTTP ${res.status} ("${body}"), expected the short-circuit "OK - ${reason}"`,
		);
	}
	if (!body.startsWith(`OK - ${reason}`)) {
		expect.fail(
			`webhook answered ("${body}"), expected the short-circuit "OK - ${reason}"`,
		);
	}
}
