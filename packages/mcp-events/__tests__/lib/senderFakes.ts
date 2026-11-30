/**
 * Stand-ins for the network pieces of the webhook sender. Nothing here touches
 * the internet: DNS answers and HTTP responses are scripted. Modules under test
 * are loaded through variable imports so that, before they exist, every test
 * fails on its own assertion rather than the whole file failing to resolve.
 */

export type SignModule = typeof import("../../src/sender/signWebhook");
export type SenderModule = typeof import("../../src/sender/postWebhook");
export type DeliveryModule = typeof import("../../src/sender/delivery");
export type PortModule = typeof import("../../src/sender/port");

export async function loadSign(): Promise<SignModule> {
	const path = "../../src/sender/signWebhook";
	return (await import(/* @vite-ignore */ path)) as SignModule;
}
export async function loadSender(): Promise<SenderModule> {
	const path = "../../src/sender/postWebhook";
	return (await import(/* @vite-ignore */ path)) as SenderModule;
}
export async function loadDelivery(): Promise<DeliveryModule> {
	const path = "../../src/sender/delivery";
	return (await import(/* @vite-ignore */ path)) as DeliveryModule;
}
export async function loadPort(): Promise<PortModule> {
	const path = "../../src/sender/port";
	return (await import(/* @vite-ignore */ path)) as PortModule;
}

export const PUBLIC_IP = "93.184.216.34";

export type SeenRequest = {
	hostname: string;
	ip: string;
	family: number;
	port: number;
	method: string;
	path: string;
	headers: Record<string, string>;
	bodyText: string;
	bodyBytes: Uint8Array;
};

export type Reply = {
	status?: number;
	headers?: Record<string, string>;
	body?: string;
	/** Throw this instead of answering (a transport failure). */
	fail?: { message: string; code?: string };
	/** Never answer (a hang). */
	hang?: boolean;
};

export type Script = {
	/** hostname -> answers; defaults to one public address. */
	dns?: Record<string, { address: string; family: number }[]>;
	/** the reply for a request; called per request. */
	reply?: (req: SeenRequest) => Reply | Promise<Reply>;
	timeoutMs?: number;
};

export type Recorder = {
	requests: SeenRequest[];
	dnsQueries: string[];
	destroyed: number;
	deps: {
		resolveHost(h: string): Promise<{ address: string; family: number }[]>;
		request(req: {
			hostname: string;
			ip: string;
			family: 4 | 6;
			port: number;
			method: "GET" | "POST";
			path: string;
			headers: Record<string, string>;
			body?: Uint8Array;
			signal: AbortSignal;
		}): Promise<{
			status: number;
			headers: Record<string, string | undefined>;
			body: AsyncIterable<Uint8Array>;
			destroy(): void;
		}>;
		timeoutMs: number;
		maxBytes: number;
	};
};

function chunks(text: string): AsyncIterable<Uint8Array> {
	return (async function* () {
		yield new TextEncoder().encode(text);
	})();
}

export function scripted(script: Script = {}): Recorder {
	const rec: Recorder = {
		requests: [],
		dnsQueries: [],
		destroyed: 0,
		deps: undefined as unknown as Recorder["deps"],
	};
	rec.deps = {
		resolveHost: async (hostname) => {
			rec.dnsQueries.push(hostname);
			return script.dns?.[hostname] ?? [{ address: PUBLIC_IP, family: 4 }];
		},
		request: async (req) => {
			const bodyBytes = req.body ?? new Uint8Array(0);
			const seen: SeenRequest = {
				hostname: req.hostname,
				ip: req.ip,
				family: req.family,
				port: req.port,
				method: req.method,
				path: req.path,
				headers: req.headers,
				bodyText: new TextDecoder().decode(bodyBytes),
				bodyBytes,
			};
			rec.requests.push(seen);
			const r = script.reply ? await script.reply(seen) : {};
			if (r.fail) {
				throw Object.assign(new Error(r.fail.message), { code: r.fail.code });
			}
			if (r.hang) await new Promise(() => undefined);
			return {
				status: r.status ?? 200,
				headers: r.headers ?? {},
				body: chunks(r.body ?? ""),
				destroy: () => {
					rec.destroyed++;
				},
			};
		},
		timeoutMs: script.timeoutMs ?? 2000,
		maxBytes: 4096,
	};
	return rec;
}
