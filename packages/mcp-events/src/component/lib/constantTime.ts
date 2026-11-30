/**
 * Equality of two strings in time that depends on their LENGTH only, never on
 * where they first differ. Used to compare a challenge echoed by an endpoint
 * with the one issued (R59-R62).
 */
export function constantTimeEqual(a: string, b: string): boolean {
	let diff = a.length ^ b.length;
	const n = Math.max(a.length, b.length);
	for (let i = 0; i < n; i++) {
		diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
	}
	return diff === 0;
}
