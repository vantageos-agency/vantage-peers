/**
 * Canonical JSON (R34): object keys sorted by UTF-16 code unit at every depth,
 * array order kept, no insignificant whitespace, `-0` written `0`. Equal values
 * give equal strings whatever the key order of the input.
 */
export function canonicalJson(value: unknown): string {
	if (value === null) return "null";
	switch (typeof value) {
		case "boolean":
			return value ? "true" : "false";
		case "number":
			if (!Number.isFinite(value)) {
				throw new TypeError("canonicalJson: a non-finite number has no JSON form");
			}
			return JSON.stringify(value);
		case "string":
			return JSON.stringify(value);
		case "object": {
			if (Array.isArray(value)) {
				return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
			}
			const record = value as Record<string, unknown>;
			const keys = Object.keys(record)
				.filter((k) => record[k] !== undefined)
				.sort();
			return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
		}
		default:
			throw new TypeError(`canonicalJson: cannot encode a ${typeof value}`);
	}
}
