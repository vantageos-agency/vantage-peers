/**
 * The component's delivery functions, as the sender calls them. A Convex action
 * passes `ctx.runMutation` / `ctx.runQuery`; a test passes convex-test's. The
 * host's authorize handle (registered in the component, X17) is called through
 * the same runner.
 */

import { type FunctionReference, makeFunctionReference } from "convex/server";
import type { FailureCategory } from "./postWebhook";

export type Runner = {
	runMutation(
		ref: FunctionReference<"mutation", "public" | "internal">,
		args: Record<string, unknown>,
	): Promise<unknown>;
	runQuery(
		ref: FunctionReference<"query", "public" | "internal">,
		args: Record<string, unknown>,
	): Promise<unknown>;
};

export type ClaimedRow = {
	outboxId: string;
	subscriptionId: string;
	principal: string;
	tenant: string;
	url: string;
	eventName: string;
	argumentsJson: string;
	eventId: string;
	webhookId: string;
	timestamp: number;
	dataJson: string;
	attempts: number;
	createdAt: number;
	controlEnvelopes: boolean;
	gapPending: boolean;
};

export type AttemptResult =
	| { kind: "delivered" }
	| { kind: "failed"; category: FailureCategory; retryable: boolean; gone: boolean }
	| { kind: "oversize" }
	| { kind: "deferred" }
	| { kind: "release" };

export type DeliveryConfigInput = Partial<Record<string, number>>;

export type DeliveryPort = {
	claim(a: { nowMs: number; limit: number; leaseMs: number }): Promise<ClaimedRow[]>;
	complete(a: {
		outboxId: string;
		nowMs: number;
		result: AttemptResult;
		config?: DeliveryConfigInput;
	}): Promise<{ status: string; nextAttemptAt: number | null; suspended: boolean }>;
	secrets(subscriptionId: string, nowMs: number): Promise<string[]>;
	/** The host's authorize decision for this delivery; true when none is registered. */
	authorize(row: ClaimedRow): Promise<boolean>;
	beginVerification(a: {
		principal: string;
		tenant: string;
		url: string;
		nowMs: number;
		config?: DeliveryConfigInput;
	}): Promise<{ verified: true } | { verified: false; challenge: string; webhookId: string }>;
	completeVerification(a: {
		principal: string;
		url: string;
		echoed: string;
		nowMs: number;
	}): Promise<{ verified: boolean }>;
	isVerified(a: { principal: string; url: string; nowMs: number }): Promise<boolean>;
	endSubscription(a: {
		subscriptionId: string;
		reason: "revoked" | "gone";
		nowMs: number;
	}): Promise<{ cancelled: number }>;
	clearGap(subscriptionId: string): Promise<void>;
};

/**
 * The component functions the sender calls. By default they are named
 * (convex-test resolves them against the component as root); a host action
 * passes `components.mcpEvents.<module>.<fn>` instead (see `createSender`).
 */
export type PortRefs = {
	claim: FunctionReference<"mutation", "public" | "internal">;
	complete: FunctionReference<"mutation", "public" | "internal">;
	endSubscription: FunctionReference<"mutation", "public" | "internal">;
	clearGap: FunctionReference<"mutation", "public" | "internal">;
	begin: FunctionReference<"mutation", "public" | "internal">;
	verify: FunctionReference<"mutation", "public" | "internal">;
	isVerified: FunctionReference<"query", "public" | "internal">;
	secrets: FunctionReference<"query", "public" | "internal">;
	handle: FunctionReference<"query", "public" | "internal">;
};

const mut = (name: string) => makeFunctionReference<"mutation">(name);
const qry = (name: string) => makeFunctionReference<"query">(name);

export const namedRefs: PortRefs = {
	claim: mut("delivery:claim"),
	complete: mut("delivery:complete"),
	endSubscription: mut("delivery:endSubscription"),
	clearGap: mut("delivery:clearGap"),
	begin: mut("verification:begin"),
	verify: mut("verification:complete"),
	isVerified: qry("verification:isVerified"),
	secrets: qry("subscriptions:signingSecrets"),
	handle: qry("config:getAuthorizeHandle"),
};

export function makePort(runner: Runner, refs: PortRefs = namedRefs): DeliveryPort {
	let handleCache: { value: string | null } | undefined;
	const handle = async (): Promise<string | null> => {
		if (handleCache === undefined) {
			handleCache = { value: (await runner.runQuery(refs.handle, {})) as string | null };
		}
		return handleCache.value;
	};
	return {
		claim: async (a) => (await runner.runMutation(refs.claim, a)) as ClaimedRow[],
		complete: async (a) =>
			(await runner.runMutation(refs.complete, a)) as {
				status: string;
				nextAttemptAt: number | null;
				suspended: boolean;
			},
		secrets: async (subscriptionId, nowMs) =>
			((await runner.runQuery(refs.secrets, { subscriptionId, nowMs })) as { secrets: string[] })
				.secrets,
		authorize: async (row) => {
			const h = await handle();
			if (h === null) return true;
			const verdict = await runner.runQuery(h as unknown as FunctionReference<"query">, {
				principal: row.principal,
				tenant: row.tenant,
				eventName: row.eventName,
				argumentsJson: row.argumentsJson,
			});
			return verdict === true;
		},
		beginVerification: async (a) =>
			(await runner.runMutation(refs.begin, a)) as
				| { verified: true }
				| { verified: false; challenge: string; webhookId: string },
		completeVerification: async (a) =>
			(await runner.runMutation(refs.verify, a)) as { verified: boolean },
		isVerified: async (a) => (await runner.runQuery(refs.isVerified, a)) as boolean,
		endSubscription: async (a) =>
			(await runner.runMutation(refs.endSubscription, a)) as { cancelled: number },
		clearGap: async (subscriptionId) => {
			await runner.runMutation(refs.clearGap, { subscriptionId });
		},
	};
}
