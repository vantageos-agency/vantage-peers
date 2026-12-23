/**
 * organizationRequestRetention - how long an organisation request is kept.
 *
 * A request holds a sign-in ID, an email and the organisation name asked for.
 * It is deleted N days after the decision, or, still undecided, M days after it
 * was made. N and M are configuration DATA read from the deployment
 * environment. The ruled defaults apply when a variable is unset, and ALSO when
 * it is unreadable, zero or negative (which is logged): a mistyped value never
 * deletes early.
 */

const DAY_MS = 86_400_000;

export const DEFAULT_DECIDED_RETENTION_DAYS = 30;
export const DEFAULT_UNDECIDED_RETENTION_DAYS = 90;

function retentionMs(name: string, fallbackDays: number): number {
	const raw = process.env[name];
	if (raw === undefined || raw.trim() === "") return fallbackDays * DAY_MS;
	const days = Number(raw);
	if (Number.isFinite(days) && days > 0) return days * DAY_MS;
	console.warn(
		`[organizationRequestRetention] ${name} is not a positive number of days; using ${fallbackDays}`,
	);
	return fallbackDays * DAY_MS;
}

/** Kept this long after the approve / refuse decision. */
export function decidedRetentionMs(): number {
	return retentionMs(
		"ORGANISATION_REQUEST_DECIDED_RETENTION_DAYS",
		DEFAULT_DECIDED_RETENTION_DAYS,
	);
}

/** Kept this long, undecided, after it was made. */
export function undecidedRetentionMs(): number {
	return retentionMs(
		"ORGANISATION_REQUEST_UNDECIDED_RETENTION_DAYS",
		DEFAULT_UNDECIDED_RETENTION_DAYS,
	);
}
