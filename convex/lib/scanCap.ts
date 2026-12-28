import { ConvexError } from "convex/values";

// Rows one narrowed read may examine to fill its page.
export const PAGE_SCAN_CAP = 4000;
export const SCAN_CAP_CODE = "SCAN_CAP_EXCEEDED" as const;

class ScanCapReached extends Error {}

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

/**
 * The same bound for a read a mounted page SUBSCRIBES to, which may not throw
 * (.claude/rules/refusal-is-distinguishable-from-absence.md): past `cap`
 * examined rows the read stops, and the rows found so far come back with
 * `truncated: true`. The caller of this function says so in its result.
 * `read` applies the predicate it is handed ahead of its `.take()`.
 */
export async function rowsWithinScanCap<Row>(
	keep: (row: Row) => boolean | Promise<boolean>,
	read: (predicate: (row: Row) => Promise<boolean>) => Promise<unknown>,
	cap: number = PAGE_SCAN_CAP,
): Promise<{ rows: Row[]; truncated: boolean }> {
	const rows: Row[] = [];
	let examined = 0;
	try {
		await read(async (row) => {
			if (++examined > cap) throw new ScanCapReached();
			const kept = await keep(row);
			if (kept) rows.push(row);
			return kept;
		});
	} catch (error) {
		if (!(error instanceof ScanCapReached)) throw error;
		return { rows, truncated: true };
	}
	return { rows, truncated: false };
}

/**
 * The shape of a list that stopped at the cap. With no row found it is also
 * `refused`, so that no reader shows it as "there is nothing".
 */
export function incompleteList<Row>(items: Row[]) {
	const marker = { truncated: true as const, code: SCAN_CAP_CODE };
	return items.length === 0
		? { refused: true as const, items, ...marker }
		: { items, ...marker };
}
