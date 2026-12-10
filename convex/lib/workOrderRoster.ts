import type { DatabaseReader } from "../_generated/server";
import { fleetOperatorSlug } from "./operatorOrg";
import { nameWordsOf } from "./workOrderLanguage";

// The roster read is bounded: an operator organisation holds tens of agents.
const ROSTER_READ_CAP = 500;

/**
 * The fleet's own proper names as the language gate takes them: the lowercase words of
 * every agent name of the operator organisation, read from the `agents` table that
 * `list_peers` serves, at request time. Empty when there is not exactly one active
 * operator organisation (nothing is invented, so nothing is exempted).
 */
export async function fleetRosterNameWords(
	db: DatabaseReader,
): Promise<ReadonlySet<string>> {
	const slug = await fleetOperatorSlug(db);
	if (slug === undefined) return new Set();
	const agents = await db
		.query("agents")
		.withIndex("by_org", (q) => q.eq("orgSlug", slug))
		.take(ROSTER_READ_CAP);
	return nameWordsOf(agents.map((agent) => agent.name));
}
