import { ConvexError } from "convex/values";

// ─────────────────────────────────────────────────────────────────────────────
// workOrderLanguage — the fleet's work orders are written in English
// (task k176hj04wwnpv5shn5x61dw93s8cepdh)
// ─────────────────────────────────────────────────────────────────────────────
// `tasks:create` and `missions:create` refuse prose that is not English when the
// caller is the fleet master (the operator organisation's own station). One
// server-side gate covers every station with no hook to distribute. A CLIENT
// organisation's member is never judged: Cloud clients write in their own language.
//
// The detector is deterministic and dependency-free (a dependency would bloat the
// Convex bundle). It asks "is this sentence English?" rather than "is it French?":
//   foreign evidence = French function words, French elisions (l'accueil), words
//                      carrying a Latin diacritic (unless a common English
//                      loanword), words written in a non-Latin script
//   english evidence = English function words
// A sentence is refused only when it holds at least MIN_FOREIGN_EVIDENCE foreign
// tokens AND more foreign than English ones.
//
// What is NOT judged (stripped first): text in quotes ("..." “...” « »), code
// fences and spans, URLs, e-mails, file paths, tokens carrying a digit or an
// underscore (ids, dates, PR numbers), @mentions and the override marker itself.
// An English order that names a French source document therefore passes.
//
// The fleet's own proper names (Thémis, Asclépios) are neither language: the caller
// reads them from the roster at request time (convex/lib/workOrderRoster.ts) and hands
// the set in, so this module stays pure and no name is typed here.
//
// Measured on 14 real French fleet titles (fixtures/workOrderFrenchCorpus.tsv): 13
// refused, 1 missed ("[META] Extraire mail GMB Iris + dispatcher Thémis mail+AR": one
// French word once the roster names are set aside, and "dispatcher" is English too).
//
// Residue, stated: a language written in plain Latin letters with no French
// function word and no diacritic (bare Spanish, Italian, German) is not caught; a
// sentence with an equal count of English and foreign tokens passes.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Minimum number of foreign tokens in one sentence before it can be refused.
 *
 * Measured, not typed: in the 413 distinct task titles of this repo's test fixtures
 * (`title: "..."` under convex/__tests__ and tests/, measured 2026-12-09 at 8ea72537)
 * the shortest titles are ONE word ("Task", "Ranked", "Readable"). A single token is
 * therefore never enough to judge: a one-word title can carry at most one piece of
 * evidence and is never refused. Two tokens is the smallest text that can say
 * anything, so the floor is 2 and the shortest refusable text is two words
 * ("Corriger le"). A three-word French title ("Corriger le bug") is refused.
 */
export const MIN_FOREIGN_EVIDENCE = 2;

const OVERRIDE_RE = /\/\/\s*allow-non-english:\s*(\S.{9,})/;
const OVERRIDE_STRIP_RE = /\/\/\s*allow-non-english:[^\n]*/g;

/** True when `text` carries `// allow-non-english: <reason of 10+ characters>`. */
export function hasNonEnglishOverride(text: string | undefined): boolean {
	return text !== undefined && OVERRIDE_RE.test(text);
}

// French function words and frequent work-order verbs. A word that is also a common
// English word (a, on, as, me, son, pour, par, plus, en, tout, ne) is left out.
const FRENCH_WORDS: ReadonlySet<string> = new Set([
	"le",
	"la",
	"les",
	"un",
	"une",
	"des",
	"du",
	"de",
	"et",
	"est",
	"sont",
	"été",
	"dans",
	"avec",
	"sans",
	"sur",
	"que",
	"qui",
	"quoi",
	"dont",
	"ce",
	"cet",
	"cette",
	"ces",
	"au",
	"aux",
	"pas",
	"ou",
	"où",
	"mais",
	"donc",
	"car",
	"nous",
	"vous",
	"ils",
	"elles",
	"je",
	"tu",
	"il",
	"elle",
	"mon",
	"ma",
	"mes",
	"ton",
	"ta",
	"tes",
	"notre",
	"nos",
	"votre",
	"vos",
	"leur",
	"leurs",
	"être",
	"avoir",
	"fait",
	"faire",
	"faut",
	"doit",
	"dois",
	"doivent",
	"peut",
	"peuvent",
	"veut",
	"ça",
	"très",
	"aussi",
	"comme",
	"tous",
	"toute",
	"toutes",
	"chez",
	"avant",
	"après",
	"depuis",
	"pendant",
	"entre",
	"vers",
	"selon",
	"afin",
	"lors",
	"alors",
	"ajouter",
	"ajoute",
	"corriger",
	"corrige",
	"mettre",
	"mise",
	"supprimer",
	"vérifier",
	"livrer",
	"lancer",
	"relire",
	"rédiger",
	"écrire",
	"créer",
	"fichier",
	"dossier",
	"demande",
	"tâche",
	"prochaine",
	"nouvelle",
	"nouveau",
	"bonjour",
	"merci",
	"voici",
	"ainsi",
	"puis",
	"ensuite",
	"cela",
	"celui",
	// Plain French operational vocabulary read off the real French fleet titles of the
	// recall corpus (convex/__tests__/fixtures/workOrderFrenchCorpus.tsv), none of it an
	// English word.
	"litige",
	"litiges",
	"calendrier",
	"extraire",
	"colonne",
	"blocage",
	"nommer",
	"doublon",
	"alerter",
	"deux",
	"trois",
	"quatre",
	"cinq",
	"sinon",
	"jamais",
	"toujours",
	"encore",
	"rien",
	"pourquoi",
	"quand",
	"parce",
	"mieux",
	"moins",
	"beaucoup",
	"plusieurs",
	"chaque",
	"aucun",
	"aucune",
	"sera",
	"seront",
]);

const ENGLISH_WORDS: ReadonlySet<string> = new Set([
	"the",
	"and",
	"of",
	"to",
	"in",
	"is",
	"are",
	"was",
	"were",
	"for",
	"with",
	"that",
	"this",
	"these",
	"those",
	"it",
	"its",
	"on",
	"be",
	"been",
	"by",
	"at",
	"from",
	"or",
	"an",
	"not",
	"we",
	"you",
	"they",
	"can",
	"will",
	"should",
	"must",
	"would",
	"could",
	"all",
	"when",
	"which",
	"if",
	"then",
	"than",
	"so",
	"into",
	"after",
	"before",
	"every",
	"each",
	"has",
	"have",
	"had",
	"do",
	"does",
	"new",
	"only",
	"use",
	"as",
	"but",
	"so",
	"no",
	"any",
	"who",
	"what",
	"how",
]);

// English words that carry a diacritic: not foreign evidence.
const ENGLISH_LOANWORDS: ReadonlySet<string> = new Set([
	"café",
	"résumé",
	"naïve",
	"cliché",
	"façade",
	"fiancé",
	"déjà",
	"touché",
	"protégé",
	"entrée",
	"exposé",
	"pâté",
	"soufflé",
	"rôle",
	"élite",
	"décor",
	"émigré",
	"détente",
	"señor",
	"über",
	"crème",
	"fiancée",
	"brûlée",
	"piñata",
]);

const QUOTED_RE = /"[^"\n]*"|“[^”\n]*”|«[^»\n]*»|„[^“”\n]*[“”]|‘[^’\n]{2,}’/g;
const CODE_FENCE_RE = /```[\s\S]*?```/g;
const CODE_SPAN_RE = /`[^`\n]*`/g;
const URL_RE = /\b(?:https?|ftp|file):\/\/\S+|\bwww\.\S+/gi;
const EMAIL_RE = /\S+@\S+\.\S+/g;
const PATH_OR_ID_RE = /\S*[\\/]\S*|\S*[\d_]\S*|[@#]\S+/g;
const ELISION_RE = /(?<![\p{L}])(?:qu|[ldjnsctm])['’]\p{L}{2,}/giu;
const WORD_RE = /\p{L}+/gu;
const DIACRITIC_RE = /[À-ɏ]/u; // Latin-1 supplement + Latin Extended-A/B
const LATIN_RE = /^[\p{Script=Latin}]+$/u;

/** Prose left once quoted material, code, URLs, paths, ids and the override are removed. */
export function stripNonProse(text: string): string {
	return text
		.replace(OVERRIDE_STRIP_RE, " ")
		.replace(CODE_FENCE_RE, " ")
		.replace(CODE_SPAN_RE, " ")
		.replace(QUOTED_RE, " ")
		.replace(URL_RE, " ")
		.replace(EMAIL_RE, " ")
		.replace(PATH_OR_ID_RE, " ");
}

type Evidence = { foreign: number; english: number };

const NO_NAMES: ReadonlySet<string> = new Set();

/**
 * The lowercase words of the fleet's own proper names (station and agent labels), the
 * form `isNotEnglish` takes. Pure: the caller reads the names from the roster.
 */
export function nameWordsOf(names: readonly string[]): ReadonlySet<string> {
	const words = new Set<string>();
	for (const name of names) {
		for (const word of name.normalize("NFC").match(WORD_RE) ?? []) {
			words.add(word.toLowerCase());
		}
	}
	return words;
}

function sentenceEvidence(
	sentence: string,
	ownNames: ReadonlySet<string>,
): Evidence {
	let foreign = (sentence.match(ELISION_RE) ?? []).length;
	let english = 0;
	for (const raw of sentence.match(WORD_RE) ?? []) {
		const word = raw.normalize("NFC").toLowerCase();
		if (ownNames.has(word)) {
			continue; // a proper name the fleet owns: neither language
		}
		if (ENGLISH_WORDS.has(word)) {
			english += 1;
		} else if (FRENCH_WORDS.has(word)) {
			foreign += 1;
		} else if (!LATIN_RE.test(word)) {
			foreign += 1; // a word written in a non-Latin script
		} else if (DIACRITIC_RE.test(word) && !ENGLISH_LOANWORDS.has(word)) {
			foreign += 1;
		}
	}
	return { foreign, english };
}

// A sentence ends at a period, "!" or "?" followed by whitespace and an uppercase
// letter, or at a line break. A period inside a token or an abbreviation ("art. 1792",
// "CLAUDE.md") ends nothing.
const SENTENCE_END_RE = /(?<=[.!?])\s+(?=\p{Lu})|[\n\r]+/u;

/**
 * True when some sentence of `text` is judged not to be English. `ownNames` are the
 * fleet's own proper names (see `nameWordsOf`), never evidence for either language.
 */
export function isNotEnglish(
	text: string,
	ownNames: ReadonlySet<string> = NO_NAMES,
): boolean {
	const sentences = stripNonProse(text).split(SENTENCE_END_RE);
	return sentences.some((sentence) => {
		const { foreign, english } = sentenceEvidence(sentence, ownNames);
		return foreign >= MIN_FOREIGN_EVIDENCE && foreign > english;
	});
}

/** The names of the fields whose prose is not English (an override excuses all). */
export function nonEnglishFields(
	fields: Readonly<Record<string, string | undefined>>,
	ownNames: ReadonlySet<string> = NO_NAMES,
): string[] {
	const values = Object.values(fields);
	if (values.some((value) => hasNonEnglishOverride(value))) return [];
	return Object.entries(fields)
		.filter(([, value]) => value !== undefined && isNotEnglish(value, ownNames))
		.map(([name]) => name);
}

/**
 * Refuses a work order whose prose is not English. The caller decides WHO is judged
 * (the fleet master only); this decides WHAT. Throws `WORK_ORDER_NOT_ENGLISH`, naming
 * the fields and the two ways out.
 */
export function requireEnglishWorkOrder(
	fields: Readonly<Record<string, string | undefined>>,
	door: string,
	ownNames: ReadonlySet<string> = NO_NAMES,
): void {
	const offending = nonEnglishFields(fields, ownNames);
	if (offending.length === 0) return;
	throw new ConvexError(
		`WORK_ORDER_NOT_ENGLISH: ${door} refused — the ${offending.join(", ")} of a fleet work order must be written in English. Rewrite it in English (put any foreign-language source in "double quotes"), or, if the order must carry client material verbatim, add "// allow-non-english: <reason of 10+ characters>" to the text — ${JSON.stringify({ door, fields: offending })}`,
	);
}
