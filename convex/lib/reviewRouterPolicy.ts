// Review router policy (SHADOW). PURE: no I/O, no clock, no environment.
//
// The router answers one question per pull request: does it need the full
// review, a security review, or can the review be skipped. It runs in shadow
// only (convex/reviewRouter.ts logs a route, it creates and changes no task).
//
// The fixed rule: a model that cannot answer NEVER removes a review. Every
// failure, and every missing probability, lands on "review".

/** At or above this a question's probability counts as a yes. */
export const CONFIDENT_THRESHOLD = 0.65;
/** From this up to (excluding) CONFIDENT_THRESHOLD a critical answer is uncertain: confirm. */
export const UNCERTAIN_THRESHOLD = 0.35;
/** Max characters of one state sent to the model. */
export const STATE_CHAR_CAP = 55000;
/** Max characters of title + body carried in every per-file state. */
export const HEADER_BODY_CAP = 6000;

export type Route = "skip" | "security" | "review";

export type RouterProbabilities = {
	docs_only: number;
	touches_auth: number;
	adds_tests: number;
};

export type CommandSignals = {
	schemaChanged: boolean;
	testsDeleted: boolean;
};

export type RouteDecision = {
	route: Route;
	toConfirm: boolean;
	reasons: string[];
	probabilities: RouterProbabilities | null;
};

/**
 * Combine the answers of the per-file states into one. The aggregate depends on
 * what the question asks of the diff: docs_only is an EVERY-file question (a
 * README state saying yes says nothing about the code state), so it takes the
 * MIN; touches_auth and adds_tests are ANY-file questions, so they take the MAX.
 */
export function aggregateProbabilities(
	perState: ReadonlyArray<RouterProbabilities>,
): RouterProbabilities {
	return {
		docs_only: Math.min(...perState.map((p) => p.docs_only)),
		touches_auth: Math.max(...perState.map((p) => p.touches_auth)),
		adds_tests: Math.max(...perState.map((p) => p.adds_tests)),
	};
}

export function decideRoute(input: {
	probabilities: RouterProbabilities | null;
	signals: CommandSignals;
	failure?: string;
}): RouteDecision {
	const { probabilities, signals, failure } = input;
	if (failure !== undefined || probabilities === null) {
		return {
			route: "review",
			toConfirm: false,
			reasons: [
				`router could not answer: ${failure ?? "no probabilities"}; a model that cannot answer never removes a review`,
			],
			probabilities,
		};
	}

	const auth = probabilities.touches_auth;
	if (auth >= CONFIDENT_THRESHOLD) {
		return {
			route: "security",
			toConfirm: false,
			reasons: [`touches_auth ${auth} >= ${CONFIDENT_THRESHOLD}`],
			probabilities,
		};
	}

	const reasons: string[] = [];
	const critical = auth >= UNCERTAIN_THRESHOLD;
	if (critical)
		reasons.push(
			`touches_auth ${auth} in [${UNCERTAIN_THRESHOLD}, ${CONFIDENT_THRESHOLD}): uncertain critical`,
		);
	if (signals.schemaChanged)
		reasons.push("command signal: schema file changed");
	if (signals.testsDeleted) reasons.push("command signal: test file deleted");
	if (critical || signals.schemaChanged || signals.testsDeleted) {
		return { route: "review", toConfirm: true, reasons, probabilities };
	}

	if (probabilities.docs_only >= CONFIDENT_THRESHOLD) {
		return {
			route: "skip",
			toConfirm: false,
			reasons: [
				`docs_only ${probabilities.docs_only} >= ${CONFIDENT_THRESHOLD}, no critical, no command signal`,
			],
			probabilities,
		};
	}
	return {
		route: "review",
		toConfirm: false,
		reasons: [
			`docs_only ${probabilities.docs_only} < ${CONFIDENT_THRESHOLD}: default review`,
		],
		probabilities,
	};
}

const SCHEMA_PATH = /(^|\/)(schema\.ts|prisma\/schema\.prisma)$/;
const TEST_PATH =
	/(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(py|go)$|(^|\/)test_[^/]*\.py$/;

export function commandSignals(
	files: ReadonlyArray<{ filename: string; status: string }>,
): CommandSignals {
	return {
		schemaChanged: files.some((f) => SCHEMA_PATH.test(f.filename)),
		testsDeleted: files.some(
			(f) => f.status === "removed" && TEST_PATH.test(f.filename),
		),
	};
}

function truncated(text: string, max: number, what: string): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}\n[TRUNCATED: ${what} was ${text.length} characters, first ${max} sent]`;
}

/**
 * The text the model reads. One state when title + body + the whole diff fit in
 * `cap`; otherwise one state per changed file, each carrying the header and
 * itself capped, an oversize patch cut with an explicit marker. Nothing is cut
 * silently, and a pull request is never reduced to a prefix of its diff.
 */
export function buildStates(
	title: string,
	body: string,
	files: ReadonlyArray<{ filename: string; patch?: string | undefined }>,
	cap: number = STATE_CHAR_CAP,
): string[] {
	const section = (
		f: { filename: string; patch?: string | undefined },
		patch: string,
	) => `\n\n--- FILE: ${f.filename} ---\n${patch}`;
	const fullHeader = `Pull request title: ${title}\n\nDescription:\n${body}`;
	const full =
		fullHeader +
		files.map((f) => section(f, f.patch ?? "(no textual patch)")).join("");
	if (full.length <= cap) return [full];

	const header = `Pull request title: ${title}\n\nDescription:\n${truncated(body, Math.min(HEADER_BODY_CAP, Math.floor(cap / 4)), "description")}`;
	if (files.length === 0) return [truncated(full, cap, "state")];
	return files.map((f, i) => {
		const lead = `${header}\n\n(file ${i + 1} of ${files.length}; the full diff exceeded ${cap} characters and is sent one file per state)`;
		const fileHead = section(f, "");
		const budget = Math.max(cap - lead.length - fileHead.length - 200, 0);
		return (
			lead +
			fileHead +
			truncated(
				f.patch ?? "(no textual patch)",
				budget,
				`patch of ${f.filename}`,
			)
		);
	});
}
