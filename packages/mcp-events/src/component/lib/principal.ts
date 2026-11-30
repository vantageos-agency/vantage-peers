import { refuse } from "../errors";

/**
 * The component never resolves identity: the host passes the verified
 * principal and tenant. A blank one is refused as Forbidden (R33), never
 * defaulted.
 */
export function requirePrincipal(principal: string, codeSet: string): void {
	if (principal.trim() === "") {
		refuse("Forbidden", "a verified principal is required", codeSet);
	}
}

export function requireTenant(tenant: string, codeSet: string): void {
	if (tenant.trim() === "") {
		refuse("Forbidden", "a verified tenant is required", codeSet);
	}
}

/** Subscription id: deterministic over (principal, url, name, arguments) (R34). */
export async function deriveSubscriptionId(
	principal: string,
	url: string,
	eventName: string,
	argumentsKey: string,
): Promise<string> {
	const bytes = new TextEncoder().encode(
		JSON.stringify([principal, url, eventName, argumentsKey]),
	);
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	const hex = Array.from(digest.slice(0, 16), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");
	return `sub_${hex}`;
}
