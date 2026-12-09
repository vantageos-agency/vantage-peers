// Recall of the work-order language detector on REAL French fleet task titles
// (Eta REVISE on PR #1893, comment 7552858612; task k176hj04wwnpv5shn5x61dw93s8cepdh).
// The 14 rows of fixtures/workOrderFrenchCorpus.tsv are real titles, each row carrying
// its own task id as origin. The refused set is pinned EXACTLY: a miss is a declared
// residue, not an accident, and a title that starts or stops being refused fails here.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { isNotEnglish } from "../lib/workOrderLanguage";

// The roster names the fleet owns (Thémis, Iris): derived from the roster at request
// time in production, a fixed set here because this is a pure detector test.
const ROSTER = new Set(["thémis", "iris"]);

// Declared residue: one real French title carries a single piece of foreign evidence once
// the roster names are excluded (« Extraire »; « dispatcher » is also an English word).
const DECLARED_MISSES = new Set(["k170zndqg3ynnz6tgtz3msvwax8dj3sp"]);

const rows = readFileSync(
	fileURLToPath(
		new URL("./fixtures/workOrderFrenchCorpus.tsv", import.meta.url),
	),
	"utf8",
)
	.split("\n")
	.filter((line) => line !== "")
	.map((line) => line.split("\t") as [string, string]);

describe("recall on a real French corpus", () => {
	test("the refused set is the corpus minus the declared misses (origin: 14 real fleet task titles, task ids in the fixture rows, Eta comment 7552858612)", () => {
		expect(rows).toHaveLength(14);
		const refused = rows
			.filter(([, title]) => isNotEnglish(title, ROSTER))
			.map(([id]) => id);
		const expected = rows
			.map(([id]) => id)
			.filter((id) => !DECLARED_MISSES.has(id));
		expect(refused).toEqual(expected);
	});

	test("a corpus title naming a roster station is refused for its French words, not for the name (origin: task k17209kp5g6j5evjq5sw5p9ech88wrfj, Eta comment 7552858612)", () => {
		expect(
			isNotEnglish(
				"Thémis — Strategy litige 3 axes + calendrier validation Laurent",
				ROSTER,
			),
		).toBe(true);
		expect(isNotEnglish("Thémis hands off to Iris", ROSTER)).toBe(false);
	});
});
