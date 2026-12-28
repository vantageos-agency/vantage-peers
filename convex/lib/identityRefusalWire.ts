import {
	IdentityRefusalError,
	PersonRefusalError,
} from "@vantageos/cloud-identity";
import { ConvexError } from "convex/values";

/**
 * Runs a package identity gate and puts its refusal on the wire UNCHANGED.
 *
 * @vantageos/cloud-identity raises `IdentityRefusalError`, or `PersonRefusalError`
 * on the person path (writer role); both are plain Errors. Convex
 * reduces a plain Error to an opaque "Server Error", which would drop the code,
 * the reason and the door the refusal carries (refusal-is-distinguishable-from-
 * absence). A `ConvexError` whose data is the package's own message keeps all
 * three in `errorData`. This function decides nothing: the verdict is the
 * package's, and anything that is not a package refusal is rethrown as is.
 */
export function relayIdentityRefusal<T>(gate: () => T): T {
	try {
		return gate();
	} catch (err) {
		throw wireIdentityRefusal(err);
	}
}

/**
 * The wire form of a caught error, for a gate called as a bare statement:
 * a package refusal becomes a `ConvexError` carrying its own message; anything
 * else is returned as is, to be rethrown by the caller.
 */
export function wireIdentityRefusal(err: unknown): unknown {
	// The writer-role refusal keeps the wire text its readers parse (the dashboard
	// reads reason, orgSlug and door): the decision and every value are the
	// package's refusal, only said in that shape.
	if (
		err instanceof PersonRefusalError &&
		err.refusal.reason === "role-not-writer"
	) {
		const { code, detail, reason, door, role, orgSlug } = err.refusal;
		return new ConvexError(
			`${code}: ${detail} — ${JSON.stringify({ reason, door, role, orgSlug })}`,
		);
	}
	return err instanceof IdentityRefusalError ||
		err instanceof PersonRefusalError
		? new ConvexError(err.message)
		: err;
}
