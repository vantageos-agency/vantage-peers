/**
 * The pinned outbound request: the one SSRF-safe HTTPS exchange this repository
 * performs against a URL a stranger chose. Two callers: the Client ID Metadata
 * Document resolver (GET, `clientMetadataDocument.ts`) and the MCP Events
 * webhook sender (POST, `packages/mcp-events/src/sender`, SEP-3415 R57/R58).
 *
 * It lives in mcp-server/src because mcp-server is a standalone published
 * package (`rootDir: "."`, `files: ["dist/"]`) that cannot import from outside
 * its own directory, while the events package is bundled by a host and can.
 * It imports nothing but node builtins.
 *
 * Controls, each pinned by a test of its callers:
 *   - DNS is resolved HERE, once; EVERY returned address must be public
 *     (`isBlockedAddress`); the socket is then opened to that very address, so
 *     the hostname is never resolved a second time (no rebinding window).
 *   - TLS is checked against the hostname (`servername`), never the address.
 *   - A redirect is never followed (the response is returned as it is).
 *   - The response body is capped, and may be skipped altogether.
 *   - The whole exchange has one time budget.
 *   - A failure is a `PinnedRefusal` carrying a stable reason, whether a retry
 *     may pass, and (for a transport failure) which family it belongs to.
 *     It never carries the peer's body.
 */

import dns from "node:dns";
import https from "node:https";
import net from "node:net";

// ─────────────────────────────────────────────────────────────────────────────
// Address policy
// ─────────────────────────────────────────────────────────────────────────────

const BLOCKED_V4: [string, number][] = [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10], // CGNAT
	["127.0.0.0", 8],
	["169.254.0.0", 16], // link-local, cloud metadata 169.254.169.254
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4], // multicast
	["240.0.0.0", 4], // reserved + broadcast
];

const BLOCKED_V6: [string, number][] = [
	["::", 128],
	["::1", 128],
	// IPv4-mapped ::ffff:0:0/96 is refused in isBlockedAddress itself, NOT here:
	// node's BlockList checks an IPv4 address against IPv6 rules as its mapped
	// form ::ffff:a.b.c.d, so a ::ffff:0:0/96 rule in this list would match
	// EVERY IPv4 address. The SIIT range below (::ffff:0:0:0/96) is a different
	// range and is safe to list.
	["::ffff:0:0:0", 96], // SIIT (RFC 7915)
	["64:ff9b::", 96], // NAT64
	["64:ff9b:1::", 48],
	["100::", 64], // discard
	["2001::", 32], // Teredo
	["2001:10::", 28], // ORCHID (deprecated)
	["2001:20::", 28], // ORCHIDv2
	["3fff::", 20], // documentation (RFC 9637)
	["2001:db8::", 32],
	["2002::", 16], // 6to4
	["fc00::", 7], // unique local (includes AWS fd00:ec2::254)
	["fe80::", 10], // link-local
	["fec0::", 10], // site-local
	["ff00::", 8], // multicast
];

const blockList = new net.BlockList();
for (const [net4, prefix] of BLOCKED_V4)
	blockList.addSubnet(net4, prefix, "ipv4");
for (const [net6, prefix] of BLOCKED_V6)
	blockList.addSubnet(net6, prefix, "ipv6");

/** The 8 groups of an IPv6 address, or null when it does not parse. */
export function ipv6Groups(ip: string): number[] | null {
	const bare = ip.split("%")[0].toLowerCase();
	let text = bare;
	const dotted = text.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
	if (dotted) {
		if (!net.isIPv4(dotted[2])) return null;
		const [a, b, c, d] = dotted[2].split(".").map(Number);
		text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
	}
	const halves = text.split("::");
	if (halves.length > 2) return null;
	const head = halves[0] ? halves[0].split(":") : [];
	const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	const missing = 8 - head.length - tail.length;
	if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
	const all = [
		...head,
		...Array(halves.length === 2 ? missing : 0).fill("0"),
		...tail,
	];
	if (all.length !== 8) return null;
	const out = all.map((g) =>
		/^[0-9a-f]{1,4}$/.test(g) ? Number.parseInt(g, 16) : Number.NaN,
	);
	return out.some(Number.isNaN) ? null : out;
}

/**
 * True when `ip` must never be fetched: private, loopback, link-local, CGNAT,
 * multicast, reserved, cloud-metadata, or an IPv6 form that embeds such an
 * IPv4 address (mapped, compatible). Anything that does not parse is blocked.
 */
export function isBlockedAddress(ip: string): boolean {
	if (net.isIPv4(ip)) return blockList.check(ip, "ipv4");
	if (!net.isIPv6(ip)) return true;
	const g = ipv6Groups(ip);
	if (!g) return true;
	// IPv4-mapped (::ffff:a.b.c.d): a resolver never answers with one for a
	// public host, so the whole range is refused.
	if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return true;
	const embedsV4 = g.slice(0, 6).every((x) => x === 0);
	if (embedsV4) {
		const v4 = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
		return blockList.check(v4, "ipv4");
	}
	return blockList.check(g.map((x) => x.toString(16)).join(":"), "ipv6");
}

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export type PinnedRequest = {
	hostname: string;
	/** The address validated as public; the socket is opened to this and nothing else. */
	ip: string;
	family: 4 | 6;
	port: number;
	method: "GET" | "POST";
	path: string;
	/** Request headers; the transport adds Host, Content-Length and Accept-Encoding. */
	headers: Record<string, string>;
	body?: Uint8Array;
	signal: AbortSignal;
};

export type PinnedResponse = {
	status: number;
	headers: Record<string, string | undefined>;
	body: AsyncIterable<Uint8Array>;
	destroy(): void;
};

/** Which family a transport failure belongs to (a sender maps it to a category). */
export type TransportKind = "tls" | "refused" | "other";

export class PinnedRefusal extends Error {
	constructor(
		readonly reason: string,
		readonly retryable = false,
		readonly kind: TransportKind = "other",
	) {
		super(reason);
	}
}

export type PinnedDeps = {
	resolveHost(hostname: string): Promise<{ address: string; family: number }[]>;
	request(req: PinnedRequest): Promise<PinnedResponse>;
	timeoutMs: number;
	/** Largest response body read; more is `response-too-large`. */
	maxBytes: number;
};

export type PinnedTarget = { hostname: string; port: number; path: string };

export type PinnedInit = {
	method: "GET" | "POST";
	headers?: Record<string, string>;
	body?: Uint8Array;
	/**
	 * Called with the status and headers BEFORE any body byte is read; it may
	 * throw a `PinnedRefusal` (a status or content-type policy). A body that a
	 * policy refuses is never read.
	 */
	inspect?: (res: {
		status: number;
		headers: Record<string, string | undefined>;
	}) => void;
	/** False: the body is never read (the caller wants the status only). Default true. */
	readBody?: boolean;
};

export type PinnedResult = {
	status: number;
	headers: Record<string, string | undefined>;
	body: Uint8Array;
};

// ─────────────────────────────────────────────────────────────────────────────
// Transport — the only network code in this file
// ─────────────────────────────────────────────────────────────────────────────

const TLS_CODE = /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME_MISMATCH/i;
const REFUSED_CODE =
	/^(ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EPIPE)$/;

function classify(err: unknown): TransportKind {
	const code = (err as { code?: unknown } | null)?.code;
	if (typeof code !== "string") return "other";
	if (TLS_CODE.test(code)) return "tls";
	if (REFUSED_CODE.test(code)) return "refused";
	return "other";
}

/** HTTPS to a pre-validated address; the certificate is checked against the hostname. */
export function pinnedHttpsRequest(
	req: PinnedRequest,
): Promise<PinnedResponse> {
	return new Promise((resolve, reject) => {
		const headers: Record<string, string> = {
			...req.headers,
			Host: req.port === 443 ? req.hostname : `${req.hostname}:${req.port}`,
			"Accept-Encoding": "identity",
		};
		if (req.body !== undefined)
			headers["Content-Length"] = String(req.body.byteLength);
		const r = https.request(
			{
				host: req.ip,
				family: req.family,
				port: req.port,
				servername: req.hostname,
				path: req.path,
				method: req.method,
				agent: false,
				signal: req.signal,
				headers,
			},
			(res) => {
				const out: Record<string, string | undefined> = {};
				for (const [k, v] of Object.entries(res.headers))
					out[k] = Array.isArray(v) ? v.join(", ") : v;
				resolve({
					status: res.statusCode ?? 0,
					headers: out,
					body: res,
					destroy: () => res.destroy(),
				});
			},
		);
		r.on("error", reject);
		if (req.body !== undefined) r.write(req.body);
		r.end();
	});
}

export function pinnedResolveHost(
	hostname: string,
): Promise<{ address: string; family: number }[]> {
	return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

// ─────────────────────────────────────────────────────────────────────────────
// The exchange
// ─────────────────────────────────────────────────────────────────────────────

async function readCapped(
	res: PinnedResponse,
	maxBytes: number,
	aborted: Promise<never>,
): Promise<Uint8Array> {
	const declared = Number(res.headers["content-length"]);
	if (Number.isFinite(declared) && declared > maxBytes)
		throw new PinnedRefusal("response-too-large");
	const chunks: Uint8Array[] = [];
	let total = 0;
	const it = res.body[Symbol.asyncIterator]();
	for (;;) {
		const step = await Promise.race([it.next(), aborted]);
		if (step.done) break;
		total += step.value.byteLength;
		if (total > maxBytes) throw new PinnedRefusal("response-too-large");
		chunks.push(step.value);
	}
	return new Uint8Array(Buffer.concat(chunks));
}

/**
 * One pinned HTTPS exchange. Throws `PinnedRefusal` on every failure (never
 * anything else); returns the status, headers and capped body otherwise. A 3xx
 * is RETURNED, never followed: the caller's policy decides what it means.
 *
 * Reasons: `fetch-timeout` (retryable), `dns-failure` (retryable),
 * `address-blocked`, `fetch-failed` (retryable, with a transport `kind`),
 * `response-too-large`, plus whatever `inspect` throws.
 */
export async function pinnedExchange(
	target: PinnedTarget,
	init: PinnedInit,
	deps: PinnedDeps,
): Promise<PinnedResult> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const aborted = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new PinnedRefusal("fetch-timeout", true));
		}, deps.timeoutMs);
	});
	aborted.catch(() => undefined); // never an unhandled rejection when nobody is racing
	let res: PinnedResponse | undefined;
	try {
		let answers: { address: string; family: number }[];
		try {
			answers = await Promise.race([
				deps.resolveHost(target.hostname),
				aborted,
			]);
		} catch (err) {
			if (err instanceof PinnedRefusal) throw err;
			throw new PinnedRefusal("dns-failure", true);
		}
		if (answers.length === 0) throw new PinnedRefusal("dns-failure", true);
		// EVERY answer must be public: a host that also resolves to an internal
		// address is refused, whichever one the connection would have picked.
		if (answers.some((a) => isBlockedAddress(a.address)))
			throw new PinnedRefusal("address-blocked");
		const first = answers[0];
		try {
			res = await Promise.race([
				deps.request({
					hostname: target.hostname,
					ip: first.address,
					family: net.isIPv6(first.address) ? 6 : 4,
					port: target.port,
					method: init.method,
					path: target.path,
					headers: init.headers ?? {},
					body: init.body,
					signal: controller.signal,
				}),
				aborted,
			]);
		} catch (err) {
			if (err instanceof PinnedRefusal) throw err;
			throw new PinnedRefusal("fetch-failed", true, classify(err));
		}
		init.inspect?.({ status: res.status, headers: res.headers });
		if (init.readBody === false)
			return {
				status: res.status,
				headers: res.headers,
				body: new Uint8Array(0),
			};
		let body: Uint8Array;
		try {
			body = await readCapped(res, deps.maxBytes, aborted);
		} catch (err) {
			if (err instanceof PinnedRefusal) throw err;
			throw new PinnedRefusal("fetch-failed", true, classify(err));
		}
		return { status: res.status, headers: res.headers, body };
	} catch (err) {
		if (err instanceof PinnedRefusal) throw err;
		throw new PinnedRefusal("fetch-failed", true);
	} finally {
		if (timer) clearTimeout(timer);
		controller.abort();
		res?.destroy();
	}
}
