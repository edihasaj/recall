import type { MemoryType } from "../types.js";

// Two sentences that look alike can still say something different: one name, number or tool is another one. Here is
// what tells them apart without a model. It rather keeps two entries than lose what the user said last.

const list = (...words: string[]): ReadonlySet<string> => new Set(words.join(" ").split(" "));

/** They carry no fact of their own. "Always" is one: "use pnpm" is meant to last as well. */
const FILLERS = list(
  "a an the this that these those it its is are was were be been being am has have had do does did",
  "i me my we us our you your they them their of in on at with for and as so also just there here now currently",
  "always please must should shall will would can could may might need needs sure make note remember",
);
/** What stands right behind these belongs to them, wherever they stand in the sentence. */
const RELATIONS = list("not from to before after over under than into by until without except behind of in on at with for");
/** Without one of these a sentence says something else. */
const LIMITS = list("not only without except until unless");
/** Other words for the same. */
const SAME: Readonly<Record<string, string>> = {
  never: "not", no: "not", nor: "not", dont: "not", cannot: "not", cant: "not", off: "not", out: "not",
  prefer: "use", choose: "use", repository: "repo", repositories: "repo", repos: "repo", directory: "folder",
};
const NUMBERS: Readonly<Record<string, number>> = Object.fromEntries([
  ..."zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen"
    .split(" ").map((word, value) => [word, value]),
  ..."twenty thirty forty fifty sixty seventy eighty ninety".split(" ").map((word, index) => [word, (index + 2) * 10]),
]);
const SCALES: Readonly<Record<string, number>> = { hundred: 100, thousand: 1000 };

interface Word {
  raw: string;
  key: string;
  isNumber: boolean;
  /** A capital that is not just the beginning of a sentence. */
  isName: boolean;
}

const WORD = /\p{Nd}+(?:[.,:]\p{Nd}+)*|\p{L}[\p{L}\p{M}]*(?:['’]\p{L}+)?/gu;

function wordsOf(text: string): Word[] {
  const words: Word[] = [];
  let end = 0;
  for (const { 0: raw, index } of text.matchAll(WORD)) {
    const isFirst = end === 0 || /[.!?:;\n\r]/.test(text.slice(end, index));
    end = index + raw.length;
    if (/^\p{Nd}/u.test(raw)) {
      words.push({ raw, key: /^\d{1,3}(?:,\d{3})+$/.test(raw) ? raw.replaceAll(",", "") : raw, isNumber: true, isName: false });
      continue;
    }
    const plain = raw.toLowerCase().replaceAll("’", "'");
    // "can't" and "won't" forbid, "Mira's" is Mira.
    const key = plain.endsWith("n't") ? "not" : plain.replace(/'\p{L}+$/u, "");
    const last = words.at(-1);
    // "9am" and "9 am" are one number, and "9 pm" is another one.
    if (last?.isNumber && (key === "am" || key === "pm")) words[words.length - 1] = { ...last, raw: `${last.raw} ${raw}`, key: last.key + key };
    else words.push({ raw, key, isNumber: false, isName: /\p{Lu}/u.test(isFirst ? raw.slice(1) : raw) });
  }
  return withNumbers(words);
}

/** "forty-five" and "eight hundred" in digits. "One" on its own is mostly no number: "the one on the left". */
function withNumbers(words: Word[]): Word[] {
  const out: Word[] = [];
  const read = (table: Readonly<Record<string, number>>, at: number): number | undefined =>
    (words[at] && Object.hasOwn(table, words[at].key) ? table[words[at].key] : undefined);
  for (let at = 0; at < words.length;) {
    const first = at;
    let part = read(NUMBERS, at);
    if (part === undefined ? read(SCALES, at) === undefined : part === 1 && read(SCALES, at + 1) === undefined) {
      out.push(words[at++]!);
      continue;
    }
    // "A hundred" is one of them.
    if (part === undefined) part = 1;
    else at += 1;
    let sum = 0;
    for (; at < words.length; at++) {
      const scale = read(SCALES, at);
      const value = read(NUMBERS, at);
      if (scale === 1000) [sum, part] = [sum + part * scale, 0];
      else if (scale) part *= scale;
      else if (value !== undefined && ((value < 10 && part >= 20 && part % 10 === 0) || (part >= 100 && part % 100 === 0) || (sum > 0 && part === 0))) part += value;
      else if (words[at]!.key !== "and" || sum + part < 100 || read(NUMBERS, at + 1) === undefined) break;
    }
    out.push({ raw: words.slice(first, at).map(({ raw }) => raw).join(" "), key: String(sum + part), isNumber: true, isName: false });
  }
  return out;
}

/** "Tests", "testing" and "tested" are one word here. */
function stem(key: string): string {
  let word = key;
  for (let next = word; ; word = next) {
    next = word.replace(/(?:ing|ed|es|ly|s|e)$/, "");
    if (next === word || next.length < 2) return word.replace(/([^aeiou])\1$/, "$1");
  }
}

function plainKey({ key, isNumber }: Word): string {
  if (Object.hasOwn(SAME, key)) return SAME[key]!;
  return isNumber || RELATIONS.has(key) || LIMITS.has(key) ? key : stem(key);
}

function contentOf(words: Word[]): Word[] {
  return words.filter(({ key, isName }) => isName || !FILLERS.has(key)).map((word) => ({ ...word, key: plainKey(word) }));
}

/** The first of these that the others do not have. */
function missingIn(others: Word[], words: Word[]): Word | undefined {
  const keys = new Set(others.map(({ key }) => key));
  return words.find(({ key }) => !keys.has(key));
}

/** A number that only one of the two has, or a name that is gone from the second one. */
export function lostDetail(before: string, next: string): string | null {
  const [a, b] = [wordsOf(before), wordsOf(next)];
  const numbers = (words: Word[]) => words.filter(({ isNumber }) => isNumber);
  // Where a sentence begins with it, its capital does not show that it is a name. So any word will do there.
  const names = a.filter(({ isName }) => isName);
  return (missingIn(numbers(b), numbers(a)) ?? missingIn(numbers(a), numbers(b)) ?? missingIn(b, names))?.raw ?? null;
}

/** A number or a name that only one of the two has. That is plain enough to overrule a model. */
export function changedDetail(before: string, next: string): string | null {
  return lostDetail(next, before) ?? lostDetail(before, next);
}

/**
 * The word that makes the next sentence another statement, or null when it only says the same again. A rule is another
 * one when it has a new word, or the same words the other way round. A fact has to have the same words in the same
 * order, because "Drita replaced Arben" is not "Arben replaced Drita".
 */
export function changedWord(before: string, next: string, type: MemoryType): string | null {
  const detail = changedDetail(before, next);
  if (detail !== null) return detail;
  const [a, b] = [wordsOf(before), wordsOf(next)];
  const [had, has] = [contentOf(a), contentOf(b)];
  if (type === "decision") {
    for (let index = 0; index < Math.max(had.length, has.length); index += 1) {
      if (had[index]?.key !== has[index]?.key) return (has[index] ?? had[index])!.raw;
    }
    return null;
  }
  return (missingIn(had, has) ?? missingIn(has, had.filter(({ key }) => LIMITS.has(key))) ?? turnedRound(a, b))?.raw ?? null;
}

/** "Use A instead of B" and "use B instead of A", "A depends on B" and "B depends on A". */
function turnedRound(a: Word[], b: Word[]): Word | undefined {
  const [first, second] = [behindRelations(a), behindRelations(b)];
  for (const [relation, words] of second) {
    const before = first.get(relation) ?? [];
    const [few, many] = words.length < before.length ? [words, before] : [before, words];
    // "In the billing database" and "in the database for billing" may be the same, "the old server" and "the new server" not.
    if (few.length > 0 && missingIn(many, few)) return words[0];
  }
  return undefined;
}

/** The one or two words behind each of them. "On 5 March" and "on March 5" have the same ones. */
function behindRelations(words: Word[]): Map<string, Word[]> {
  const found = new Map<string, Word[]>();
  let current: Word[] = [];
  for (const word of words) {
    const key = plainKey(word);
    if (RELATIONS.has(key)) {
      current = [];
      // Twice in one sentence, nobody can say which one is meant.
      found.set(key, found.has(key) ? [] : current);
    } else if (current.length < 2 && (word.isName || !FILLERS.has(word.key))) current.push({ ...word, key });
  }
  return found;
}
