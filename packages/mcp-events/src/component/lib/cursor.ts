import { refuse } from "../errors";

/** Opaque cursor over the event log: `c1.<seq>`. */
export function formatCursor(seq: number): string {
	return `c1.${seq}`;
}

export function parseCursor(cursor: string, codeSet: string): number {
	const m = /^c1\.(\d{1,15})$/.exec(cursor);
	if (m === null) {
		return refuse("InvalidParams", "cursor is not a valid cursor", codeSet);
	}
	return Number(m[1]);
}
