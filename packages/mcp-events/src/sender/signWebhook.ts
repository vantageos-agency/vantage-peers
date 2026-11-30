/**
 * Standard Webhooks signing (R43, R46, R47), WebCrypto only, no dependency.
 *
 *   signature = "v1," + base64(HMAC-SHA256(key, `${id}.${timestamp}.${body}`))
 *
 * where `key` is the base64-decoded part of the secret after `whsec_`. With
 * several secrets (the rotation grace window, R40/X08) the result holds one
 * `v1,<sig>` per secret, space separated: a receiver holding either one verifies.
 * The caller passes a NEW timestamp on every attempt (R47).
 */

export type SignInput = {
	id: string;
	/** Seconds since the epoch, as sent in the `webhook-timestamp` header. */
	timestamp: number | string;
	/** The raw body, byte for byte as it is sent. */
	body: string;
	secret: string | readonly string[];
};

function keyBytes(secret: string): Uint8Array<ArrayBuffer> {
	const b64 = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret;
	const bin = atob(b64);
	const out = new Uint8Array(new ArrayBuffer(bin.length));
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

function toBase64(bytes: Uint8Array): string {
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s);
}

async function one(secret: string, content: Uint8Array<ArrayBuffer>): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		keyBytes(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, content));
	return `v1,${toBase64(mac)}`;
}

export async function signWebhook(input: SignInput): Promise<string> {
	const secrets = typeof input.secret === "string" ? [input.secret] : [...input.secret];
	if (secrets.length === 0) {
		throw new Error("signWebhook needs at least one secret");
	}
	const text = `${input.id}.${input.timestamp}.${input.body}`;
	const encoded = new TextEncoder().encode(text);
	const content = new Uint8Array(new ArrayBuffer(encoded.length));
	content.set(encoded);
	const sigs: string[] = [];
	for (const secret of secrets) sigs.push(await one(secret, content));
	return sigs.join(" ");
}
