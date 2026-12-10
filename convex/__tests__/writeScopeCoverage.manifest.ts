// writeScopeCoverage.manifest.ts: the standing write-path coverage claim, one entry
// per tenant-scoped table (task k178wah61pt890dwj10xsesxj98dh9fb).
//
// The READ path of a tenant table enforces an isolation key. The WRITE path must derive
// that key from the caller's resolved scope and refuse when it cannot. Four poles per table:
//   W1 derives  a scoped NON-master member's write stores the key from its scope, not from
//               a supplied argument;
//   W2 foreign  a write supplying a FOREIGN org key/slug does not store it (row unchanged,
//               or stored with the caller's own key);
//   W3 refuse   a write that can derive no key (signed in with no organisation, anonymous)
//               is refused, the error naming what is missing;
//   W4 master   the fleet service account's master path still works.
//
// The set of tables is NOT listed here: writeScopeCoverage.test.ts derives it from
// convex/schema.ts (deriveTenantTables) and fails when this manifest lacks a table, names
// a table that is not derived, or points at a test title that does not exist.
//
// Each entry is exactly one of:
//   { file, poles }  the test file (relative to convex/__tests__/) and the four test()
//                    titles, which must appear there verbatim;
//   { exempt }       a reason of 15+ characters: no public door writes the table, or it is
//                    fleet-internal only. Never silently absent;
//   { pending }      "k178wah61pt890dwj10xsesxj98dh9fb - <what is missing>": counted and
//                    reported by the meta-test, does not fail it.

export type PoleTitles = {
	W1: string;
	W2: string;
	W3: string;
	W4: string;
};

export type CoverageEntry =
	| { file: string; poles: PoleTitles }
	| { exempt: string }
	| { pending: string };

export const WRITE_SCOPE_COVERAGE: Record<string, CoverageEntry> = {};
