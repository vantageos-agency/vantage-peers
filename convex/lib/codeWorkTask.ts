// codeWorkTask — is a task CODE WORK, so that it must name the repository it is about?
// One small deterministic classifier (no I/O, no clock); its poles are pinned in
// convex/__tests__/codeWorkTask.test.ts. A task is code work when:
//   - its description carries a PR reference (`PR #N`) or a github pull URL, or
//   - its description names a branch (`branch: x`, `branch=x`, or a backticked name), or
//   - its description has a TESTS block's `RED:` / `GREEN:` line, or
//   - it is a [REVIEW] task (title tag or `review` tag).

/** Minimum length of a route override reason (`routeOverrideReason`). */
export const ROUTE_OVERRIDE_MIN = 10;

/** A task is a review task when its title is tagged [REVIEW] (any case) or its tags include "review". */
export function isReviewTitleOrTags(title: string, tags?: string[]): boolean {
	return /^\[review\]/i.test(title) || (tags?.includes("review") ?? false);
}

const PR_REFERENCE = /\bPR\s*#\d+/i;
const PULL_URL = /github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/i;
const BRANCH = /\bbranch\s*[:=]\s*`?[\w][\w./-]*|\bbranch\s+`[^`]+`/i;
const RED_GREEN_LINE = /^\s*(?:RED|GREEN)\s*:/m;

export function isCodeWorkTask(task: {
	title: string;
	description?: string;
	tags?: string[];
}): boolean {
	if (isReviewTitleOrTags(task.title, task.tags)) return true;
	const d = task.description;
	if (d === undefined) return false;
	return (
		PR_REFERENCE.test(d) ||
		PULL_URL.test(d) ||
		BRANCH.test(d) ||
		RED_GREEN_LINE.test(d)
	);
}
