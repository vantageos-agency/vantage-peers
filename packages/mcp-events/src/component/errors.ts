import { ConvexError } from "convex/values";

/**
 * The one table of error codes (R77, X19). Final codes of SEP-3415: the five
 * codes after the reserved range start, plus the JSON-RPC InvalidParams.
 * Sets are DATA keyed by name; a host profile names the set it reads
 * (`hostProfiles.errorCodeSet`), no call site types a number.
 */
const FINAL = {
	InvalidParams: -32602,
	NotFound: -32023,
	Forbidden: -32024,
	ResourceExhausted: -32025,
	Unsupported: -32026,
	CallbackEndpointError: -32027,
} as const;

export type ErrorKind = keyof typeof FINAL;

export const ERROR_CODES: Record<string, Record<ErrorKind, number>> = {
	final: FINAL,
};

export const DEFAULT_ERROR_CODE_SET = "final";

export function isKnownErrorCodeSet(name: string): boolean {
	return Object.hasOwn(ERROR_CODES, name);
}

/**
 * Refuse by raising a ConvexError whose data carries the numeric code and the
 * kind, so a reader branches on content. Never returns.
 */
export function refuse(
	kind: ErrorKind,
	message: string,
	setName: string = DEFAULT_ERROR_CODE_SET,
	extra: Record<string, string> = {},
): never {
	const set = ERROR_CODES[setName] ?? ERROR_CODES[DEFAULT_ERROR_CODE_SET];
	throw new ConvexError({ ...extra, code: set[kind], kind, message });
}
