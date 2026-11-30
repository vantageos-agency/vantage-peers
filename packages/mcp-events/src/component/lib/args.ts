import { refuse } from "../errors";
import { canonicalJson } from "./canonicalJson";

export type JsonObject = Record<string, unknown>;

/**
 * Parse subscription/poll arguments sent as JSON text. They must be a JSON
 * object. Returns the parsed object and its canonical string (the key part).
 */
export function parseArguments(
	text: string,
	codeSet: string,
): { value: JsonObject; canonical: string } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return refuse("InvalidParams", "arguments is not valid JSON", codeSet);
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return refuse("InvalidParams", "arguments must be a JSON object", codeSet);
	}
	return {
		value: parsed as JsonObject,
		canonical: canonicalJson(parsed),
	};
}

/**
 * Does an event carrying `scope` satisfy a subscription's / poll's `filter`?
 * Every filter key must be present in the scope; an array filter value matches
 * any of its members, any other value must be canonically equal.
 */
export function matchesArguments(
	filter: JsonObject,
	scope: JsonObject,
): boolean {
	for (const key of Object.keys(filter)) {
		const wanted = filter[key];
		if (wanted === undefined) continue;
		if (!Object.hasOwn(scope, key)) return false;
		const have = canonicalJson(scope[key]);
		if (Array.isArray(wanted)) {
			if (!wanted.some((w) => canonicalJson(w) === have)) return false;
		} else if (canonicalJson(wanted) !== have) {
			return false;
		}
	}
	return true;
}
