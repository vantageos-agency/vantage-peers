/**
 * The delivery runner: claims due outbox rows and sends each one, signed, to a
 * verified callback, after the host's authorize says yes. It holds no state of
 * its own; every decision that must survive a crash is a component mutation
 * behind the `DeliveryPort`.
 *
 * Order for each row (each step can end it):
 *   1. authorize (host handle, X17)   revoked -> end subscription (D06/X16)
 *   2. body + size cap (R50)          over the cap -> failed, never retried
 *   3. verification handshake (R59)   not confirmed -> NO event is sent
 *   4. owed `gap` envelope (D06)      only for profiles that take control envelopes
 *   5. sign + POST (R43-R47, R57)     the outcome is a category (R54)
 */

import type { PinnedDeps } from "../../../../mcp-server/src/pinnedRequest";
import { refuse } from "../component/errors";
import { type FailureCategory, MAX_BODY_BYTES, postWebhook } from "./postWebhook";
import type { ClaimedRow, DeliveryConfigInput, DeliveryPort } from "./port";
import { signWebhook } from "./signWebhook";

export type RunOptions = {
	/** The clock of this run, in ms. */
	now: number;
	limit?: number;
	leaseMs?: number;
	config?: DeliveryConfigInput;
};

export type RunSummary = {
	claimed: number;
	delivered: number;
	failed: number;
	ended: number;
};

type Subject = {
	principal: string;
	tenant: string;
	url: string;
	subscriptionId?: string;
	secrets: readonly string[];
	now: number;
	config?: DeliveryConfigInput;
};

async function signedHeaders(
	subject: Pick<Subject, "secrets" | "now" | "subscriptionId">,
	id: string,
	body: string,
): Promise<Record<string, string>> {
	const timestamp = Math.floor(subject.now / 1000); // regenerated per attempt (R47)
	const headers: Record<string, string> = {
		"content-type": "application/json",
		"webhook-id": id,
		"webhook-timestamp": String(timestamp),
		"webhook-signature": await signWebhook({ id, timestamp, body, secret: subject.secrets }),
	};
	if (subject.subscriptionId !== undefined) {
		headers["x-mcp-subscription-id"] = subject.subscriptionId;
	}
	return headers;
}

type Gate = { ok: true } | { ok: false; category: FailureCategory; retryable: boolean };

/** The handshake: a signed `verification` envelope with a single-use challenge (R59-R62). */
async function ensureVerified(
	port: DeliveryPort,
	deps: PinnedDeps,
	subject: Subject,
): Promise<Gate> {
	const begun = await port.beginVerification({
		principal: subject.principal,
		tenant: subject.tenant,
		url: subject.url,
		nowMs: subject.now,
		config: subject.config,
	});
	if (begun.verified) return { ok: true };
	const body = JSON.stringify({ type: "verification", challenge: begun.challenge });
	const sent = await postWebhook(
		{
			url: subject.url,
			body,
			headers: await signedHeaders(subject, begun.webhookId, body),
			readBody: true,
		},
		deps,
	);
	if (!sent.ok) return { ok: false, category: sent.category, retryable: sent.retryable };
	let echoed = "";
	try {
		const parsed: unknown = JSON.parse(sent.body);
		const c = (parsed as { challenge?: unknown } | null)?.challenge;
		if (typeof c === "string") echoed = c;
	} catch {
		echoed = "";
	}
	const settled = await port.completeVerification({
		principal: subject.principal,
		url: subject.url,
		echoed,
		nowMs: subject.now,
	});
	return settled.verified
		? { ok: true }
		: { ok: false, category: "challenge_failed", retryable: true };
}

/**
 * Verify a callback ahead of a subscription (the host's subscribe action calls
 * this). Raises CallbackEndpointError with a category `reason`, never a body.
 */
export async function verifyCallback(
	port: DeliveryPort,
	deps: PinnedDeps,
	subject: Omit<Subject, "subscriptionId">,
): Promise<{ verified: true }> {
	const gate = await ensureVerified(port, deps, subject);
	if (!gate.ok) {
		return refuse(
			"CallbackEndpointError",
			"callback endpoint verification failed",
			"final",
			{ reason: gate.category },
		);
	}
	return { verified: true };
}

async function sendControl(
	deps: PinnedDeps,
	row: ClaimedRow,
	secrets: readonly string[],
	now: number,
	envelope: Record<string, unknown>,
): Promise<boolean> {
	const body = JSON.stringify(envelope);
	const out = await postWebhook(
		{
			url: row.url,
			body,
			headers: await signedHeaders(
				{ secrets, now, subscriptionId: row.subscriptionId },
				`msg_${crypto.randomUUID()}`,
				body,
			),
		},
		deps,
	);
	return out.ok;
}

export async function runDelivery(
	port: DeliveryPort,
	deps: PinnedDeps,
	opts: RunOptions,
): Promise<RunSummary> {
	const now = opts.now;
	const summary: RunSummary = { claimed: 0, delivered: 0, failed: 0, ended: 0 };
	const rows = await port.claim({
		nowMs: now,
		limit: opts.limit ?? 25,
		leaseMs: opts.leaseMs ?? 300_000,
	});
	summary.claimed = rows.length;
	const done = new Set<string>(); // subscriptions ended or suspended during this run
	const gapSent = new Set<string>();

	for (const row of rows) {
		const complete = (result: Parameters<DeliveryPort["complete"]>[0]["result"]) =>
			port.complete({ outboxId: row.outboxId, nowMs: now, result, config: opts.config });
		if (done.has(row.subscriptionId)) {
			await complete({ kind: "release" });
			continue;
		}

		// 1. authorize: a failing lookup is a deny for this round, never an allow
		let allowed: boolean;
		try {
			allowed = await port.authorize(row);
		} catch {
			await complete({ kind: "deferred" });
			continue;
		}
		const secrets = await port.secrets(row.subscriptionId, now);
		if (!allowed) {
			if (
				row.controlEnvelopes &&
				secrets.length > 0 &&
				(await port.isVerified({ principal: row.principal, url: row.url, nowMs: now }))
			) {
				await sendControl(deps, row, secrets, now, {
					type: "terminated",
					subscriptionId: row.subscriptionId,
					reason: "revoked",
				});
			}
			await port.endSubscription({ subscriptionId: row.subscriptionId, reason: "revoked", nowMs: now });
			done.add(row.subscriptionId);
			summary.ended++;
			continue;
		}
		if (secrets.length === 0) {
			await complete({ kind: "release" });
			continue;
		}

		// 2. the final body and its cap
		const body = JSON.stringify({
			eventId: row.eventId,
			name: row.eventName,
			timestamp: new Date(row.timestamp).toISOString(),
			data: JSON.parse(row.dataJson),
		});
		if (new TextEncoder().encode(body).length > MAX_BODY_BYTES) {
			await complete({ kind: "oversize" });
			summary.failed++;
			continue;
		}

		const subject: Subject = {
			principal: row.principal,
			tenant: row.tenant,
			url: row.url,
			subscriptionId: row.subscriptionId,
			secrets,
			now,
			config: opts.config,
		};

		// 3. no event reaches an endpoint whose intent is not confirmed (R59)
		const gate = await ensureVerified(port, deps, subject);
		if (!gate.ok) {
			const r = await complete({
				kind: "failed",
				category: gate.category,
				retryable: gate.retryable,
				gone: false,
			});
			summary.failed++;
			if (r.suspended) done.add(row.subscriptionId);
			continue;
		}

		// 4. an owed gap envelope goes first, once
		if (row.gapPending && row.controlEnvelopes && !gapSent.has(row.subscriptionId)) {
			if (await sendControl(deps, row, secrets, now, {
				type: "gap",
				subscriptionId: row.subscriptionId,
				reason: "events_dropped",
			})) {
				gapSent.add(row.subscriptionId);
				await port.clearGap(row.subscriptionId);
			} else {
				await complete({ kind: "deferred" });
				continue;
			}
		}

		// 5. sign and send
		const out = await postWebhook(
			{ url: row.url, body, headers: await signedHeaders(subject, row.webhookId, body) },
			deps,
		);
		if (out.ok) {
			await complete({ kind: "delivered" });
			summary.delivered++;
			continue;
		}
		const r = await complete(
			out.tooLarge === true
				? { kind: "oversize" }
				: {
						kind: "failed",
						category: out.category,
						retryable: out.retryable,
						gone: out.gone === true,
					},
		);
		summary.failed++;
		if (out.gone === true || r.suspended) done.add(row.subscriptionId);
	}
	return summary;
}
