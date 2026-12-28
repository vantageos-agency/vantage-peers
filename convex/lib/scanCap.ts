import { ConvexError } from "convex/values";

// Rows one narrowed read may examine to fill its page.
export const PAGE_SCAN_CAP = 4000;

/**
 * Wraps the predicate of a read that no index range can express, so that the
 * read is bounded: past PAGE_SCAN_CAP examined rows it is REFUSED, because a
 * short page would be indistinguishable from "that is all there is". It decides
 * nothing: what is kept is the caller's predicate alone. Use one wrapper per
 * read, with `filter` (convex-helpers/server/filter) ahead of the `.take()`.
 */
export function withinScanCap<Row>(
	door: string,
	keep: (row: Row) => boolean | Promise<boolean>,
): (row: Row) => boolean | Promise<boolean> {
	let examined = 0;
	return (row) => {
		if (++examined > PAGE_SCAN_CAP) {
			throw new ConvexError(
				`${door}: SCAN_CAP_EXCEEDED — more than ${PAGE_SCAN_CAP} rows had to be examined to fill the page, so the list cannot be assembled completely. Narrow the filters.`,
			);
		}
		return keep(row);
	};
}
