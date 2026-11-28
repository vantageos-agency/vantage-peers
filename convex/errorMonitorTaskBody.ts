// ─────────────────────────────────────────────────────────────────────────────
// errorMonitorTaskBody
// ─────────────────────────────────────────────────────────────────────────────
// What the error monitor writes into the VantagePeers task it files for the
// backend owner. Pure, no Convex deps.
//
// The repository the monitor used to file issues on is PUBLIC, and one issue
// body echoed a client name and internal ids taken from the raw error message.
// The task is private, but the rule is kept at the source: the body carries
// the function name, the error CLASS and the time -- never an argument object,
// a row, or the message itself (a message may hold any of them). The class is
// a token matched by shape (`FooError`), not a slice of the message.

/** Dedupe tag prefix: one open task per error group hash. */
export const ERROR_TASK_TAG_PREFIX = "error-monitor:";

const ERROR_CLASS_PATTERN = /\b([A-Z][A-Za-z]{2,40}Error)\b/;
const FUNCTION_NAME_DISALLOWED = /[^A-Za-z0-9_:.,/ -]/g;

/** The error class token in a message, or "Error" when none is present. */
export function errorClassOf(errorMessage: string): string {
	return ERROR_CLASS_PATTERN.exec(errorMessage)?.[1] ?? "Error";
}

/** A Convex identifier list reduced to identifier characters only. */
export function safeFunctionName(functionName: string): string {
	return functionName.replace(FUNCTION_NAME_DISALLOWED, "").slice(0, 200);
}

export function errorTaskTag(hash: string): string {
	return `${ERROR_TASK_TAG_PREFIX}${hash.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64)}`;
}

export interface ErrorTaskBody {
	title: string;
	description: string;
	tags: string[];
}

export function buildErrorTaskBody(input: {
	functionName: string;
	errorMessage: string;
	hash: string;
	detectedAt: number;
	titlePrefix?: string;
}): ErrorTaskBody {
	const fn = safeFunctionName(input.functionName);
	const cls = errorClassOf(input.errorMessage);
	const when = new Date(input.detectedAt).toISOString();
	const prefix = input.titlePrefix ? `${input.titlePrefix} ` : "";
	return {
		title: `${prefix}[Auto] Error in ${fn}: ${cls}`,
		description: [
			"Auto-detected by the VantagePeers error monitor.",
			"",
			`Function: ${fn}`,
			`Error class: ${cls}`,
			`Detected: ${when}`,
			"",
			"The error message and stack are not copied here. Read them in the Convex dashboard logs.",
		].join("\n"),
		tags: ["auto-detected", "error-monitor", errorTaskTag(input.hash)],
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Who owns the task: DATA, never a constant
// ─────────────────────────────────────────────────────────────────────────────
// The assignee and the project come from the `githubRepoMapping` row of the
// monitored deployment's repository -- the table that already maps a repo to
// its owner. A repo with no row, an inactive or out-of-scope row, a row with no
// orchestrator or project, or a row owned by a client org (the monitor is a
// fleet surface and files into the fleet) has NO owner: the task is not filed
// and the caller records the reason. There is no fallback assignee.

export interface OwnerMappingRow {
	orchestrator?: string;
	project: string;
	active: boolean;
	outOfScope?: { reason: string };
	orgId?: string;
	clerkOrgId?: string;
}

export type TaskOwner =
	| { state: "resolved"; assignedTo: string; project: string }
	| { state: "refused"; reason: string };

export function resolveTaskOwner(row: OwnerMappingRow | null): TaskOwner {
	if (row === null) {
		return { state: "refused", reason: "no githubRepoMapping row for the repo" };
	}
	if (!row.active) {
		return { state: "refused", reason: "the repo mapping is inactive" };
	}
	if (row.outOfScope !== undefined) {
		return { state: "refused", reason: "the repo is recorded out of scope" };
	}
	if (row.orgId !== undefined || row.clerkOrgId !== undefined) {
		return {
			state: "refused",
			reason: "the repo mapping belongs to a client org, not the fleet",
		};
	}
	const owner = row.orchestrator?.trim();
	if (!owner) {
		return { state: "refused", reason: "the repo mapping names no orchestrator" };
	}
	const project = row.project.trim();
	if (!project) {
		return { state: "refused", reason: "the repo mapping names no project" };
	}
	return { state: "resolved", assignedTo: owner, project };
}
