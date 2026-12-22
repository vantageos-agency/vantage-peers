// profileIds — the stored form of `profiles.orchestratorId` / `profiles.instanceId`,
// and how a typed value is looked up in them (task k172nktkz9mfexgjs6h1xqp4yx8mkksp).
//
// THE STORED FORM. Every profiles write stores `canonicalProfileId(value)`. Rows
// written before that are rewritten by migrations/profileIdNormalisation, whose
// completion MARKER is the only statement that no un-normalised row is left.
//
// THE LOOKUP RULE (`profileIdKeys`), applied to every by_orchestrator /
// by_instance read that takes a caller's value:
//   - marker absent:  the value as typed (a legacy row may be stored exactly so),
//                     then its canonical form (a row written or backfilled since);
//   - marker present: the canonical form only.
// The two keys are one when the typed value is already canonical.

import type { DatabaseReader } from "../_generated/server";
import { normalizeOrchestratorId } from "../_helpers/normalizeOrchestratorId";

/**
 * `normalizeOrchestratorId` applied to its own result: lower-casing can produce a
 * sequence that NFC then composes, and a stored value must not change when it is
 * normalised again, or the backfill could never count zero.
 */
export function canonicalProfileId(value: string): string {
	return normalizeOrchestratorId(normalizeOrchestratorId(value));
}

/** Has the backfill marker been written? Absent means NOT complete. */
export async function profileIdBackfillComplete(
	db: DatabaseReader,
): Promise<boolean> {
	return (await db.query("profile_id_normalisation_marker").first()) !== null;
}

/** The index keys a typed value is looked up under, in the order to try them. */
export async function profileIdKeys(
	db: DatabaseReader,
	value: string,
): Promise<string[]> {
	const canonical = canonicalProfileId(value);
	if (canonical === value || (await profileIdBackfillComplete(db))) {
		return [canonical];
	}
	return [value, canonical];
}
