import type { MemoryType } from "../types.js";

// Two sentences that look alike can still say something different: one name, number or tool is another one. Here is
// what tells them apart without a model. It rather keeps two entries than lose what the user said last.

const list = (...words: string[]): ReadonlySet<string> => new Set(words.join(" ").split(" "));

/** They carry no fact of their own. "Always" is one: "use pnpm" is meant to last as well. */
const FILLERS = list(
  "a an the this that these those it its is are be been being am has have had do does did",
  "i me my mine we us our ours you your yours they them their theirs of in on at with for and as so also just there here now currently",
  "always please must should shall would need needs sure make note remember uh um er hmm ok okay well yeah instead",
);
/** What stands right behind these belongs to them, wherever they stand in the sentence. */
const RELATIONS = list("not from to before after over under than into by until without except behind of in on at with for");
/** Without one of these a sentence says something else. "May" is not "must", and "was" is over. */
const LIMITS = list("not only without except until unless when before after may was will");
/** They carry no fact, but "in this repo" is not "in that repo". */
const NEAR = list("this these here");
const FAR = list("that those there");
/** Nor do these, but what we do is not what they do. */
const WHO = [list("i me my mine we us our ours"), list("you your yours"), list("they them their theirs")];
const SHE = list("she her hers he him his");
/** Other words for the same. */
const SAME: Readonly<Record<string, string>> = {
  never: "not", no: "not", nor: "not", dont: "not", cannot: "not", cant: "not", off: "not", out: "not",
  can: "may", could: "may", might: "may", were: "was", if: "when", whenever: "when", while: "when",
  prefer: "use", choose: "use", repository: "repo", repositories: "repo", repos: "repo", directory: "folder",
};
/** Many sentences begin with one of these, so there its capital says nothing. Any other word there may be a name. */
const FIRST_WORDS = list(
  "use run keep set add put write read do take get give ask tell show send open close start begin stop skip avoid check fix build test",
  "deploy install commit push pull merge move copy delete remove rename create update store save load call follow treat report ensure",
  "require allow let try wait look work think switch turn replace return leave limit log mark all any every each both some most then next",
);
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
  /** "Drita owns it": the first word may be a name as well. */
  mayBeName: boolean;
}

const WORD = /\p{Nd}+(?:[.,:]\p{Nd}+)*|\p{L}[\p{L}\p{M}]*(?:['’]\p{L}+)?/gu;

function wordsOf(text: string): Word[] {
  const words: Word[] = [];
  let end = 0;
  for (const { 0: raw, index } of text.matchAll(WORD)) {
    const isFirst = end === 0 || /[.!?:;\n\r]/.test(text.slice(end, index));
    end = index + raw.length;
    if (/^\p{Nd}/u.test(raw)) {
      words.push({ raw, key: /^\d{1,3}(?:,\d{3})+$/.test(raw) ? raw.replaceAll(",", "") : raw, isNumber: true, isName: false, mayBeName: false });
      continue;
    }
    const plain = raw.toLowerCase().replaceAll("’", "'");
    // "can't" and "won't" forbid, "Mira's" is Mira.
    const key = plain.endsWith("n't") ? "not" : plain.replace(/'\p{L}+$/u, "");
    const last = words.at(-1);
    // "9am" and "9 am" are one number, and "9 pm" is another one.
    if (last?.isNumber && (key === "am" || key === "pm")) {
      words[words.length - 1] = { ...last, raw: `${last.raw} ${raw}`, key: last.key + key };
      continue;
    }
    // "The us bucket" and "us-east-1" are a place, "tell us" is not.
    const isPlace = key === "us" && (text[end] === "-" || /\b(?:the|an?|our|your)\s$/i.test(text.slice(Math.max(0, index - 6), index)));
    const isName = isPlace || /\p{Lu}/u.test(isFirst ? raw.slice(1) : raw);
    words.push({ raw, key: inContext(key, last?.key ?? "", text.slice(end, end + 8)), isNumber: false, isName, mayBeName: isFirst && !isName && /^\p{Lu}/u.test(raw) });
  }
  return withNumbers(words);
}

/** A few small words mean something else beside another one. */
function inContext(key: string, before: string, behind: string): string {
  // "Can you use pnpm" asks for it, "you can use pnpm" allows it. "Will not" is "won't".
  if (/^(?:can|could|will)$/.test(key) && /^\s+(?:you|we|not|never)\b/i.test(behind)) return "please";
  // "You do not have to sign it" is not "do not sign it".
  if (/^(?:need|needs|have|has)$/.test(key) && (before === "not" || before === "never")) return "necessary";
  // "In this repo" is here.
  if (before === "this" && /^(?:repo|repository|project|codebase)$/.test(key)) return "here";
  return key;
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
    out.push({ raw: words.slice(first, at).map(({ raw }) => raw).join(" "), key: String(sum + part), isNumber: true, isName: false, mayBeName: false });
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

const numbersOf = (words: Word[]): Word[] => words.filter(({ isNumber }) => isNumber);
const namesOf = (words: Word[]): Word[] => words.filter(({ isName }) => isName);

/** A name that is gone from the other sentence. */
function lostName(before: Word[], next: Word[]): Word | undefined {
  const kept = new Set(next.map(plainKey));
  return missingIn(next, namesOf(before))
    ?? before.find((word) => word.mayBeName && !kept.has(plainKey(word)) && ![FILLERS, RELATIONS, LIMITS, FIRST_WORDS].some((words) => words.has(plainKey(word)) || words.has(word.key)));
}

/** A number or a name that only one of the two has, or the same words the other way round. */
function plainlyOther(a: Word[], b: Word[]): Word | undefined {
  return missingIn(numbersOf(a), numbersOf(b)) ?? missingIn(numbersOf(b), numbersOf(a)) ?? lostName(b, a) ?? lostName(a, b)
    ?? pointsElsewhere(a, b) ?? pointsElsewhere(b, a) ?? swapped(contentOf(a), contentOf(b)) ?? turnedRound(a, b);
}

/** What tells two statements apart so plainly that it overrules a model that calls them the same. */
export function changedDetail(before: string, next: string): string | null {
  return plainlyOther(wordsOf(before), wordsOf(next))?.raw ?? null;
}

/**
 * What a better wording may not change: a name, a number, "only", "not", "may" and the like, and who depends on whom.
 * It may say more than the first one did, but no other number or name unless it was said `around` it.
 */
export function lostInRewording(said: string, reworded: string, around = ""): string | null {
  const [a, b] = [wordsOf(said), wordsOf(reworded)];
  const [had, has] = [contentOf(a), contentOf(b)];
  const known = a.concat(wordsOf(around));
  const limits = (words: Word[]) => words.filter(({ key }) => LIMITS.has(key));
  const isLost = missingIn(numbersOf(b), numbersOf(a)) ?? lostName(a, b)
    // "Use pnpm" may become "use pnpm, never npm".
    ?? missingIn(limits(has), limits(had)) ?? missingIn(limits(had), limits(has).filter(({ key }) => key !== "not"));
  const isNew = missingIn(known, numbersOf(b))
    // "For Python" may be added. In the place of another word it can be somebody else.
    ?? (missingIn(has, had) && missingIn(known, namesOf(b)));
  // One word in the place of another. "She" may become the name that was said before.
  const others = had.length === has.length ? has.filter(({ key }, at) => key !== had[at]!.key && !(SHE.has(had[at]!.raw.toLowerCase()) && !missingIn(known, [has[at]!]))) : [];
  return (isLost ?? isNew ?? pointsElsewhere(a, b) ?? pointsElsewhere(b, a) ?? (others.length === 1 ? others[0] : undefined)
    ?? swapped(had, has) ?? turnedRound(a, b))?.raw ?? null;
}

/**
 * The word that makes the next sentence another statement, or null when it only says the same again. A rule may have a
 * part at another place: "before pushing, run the tests". A fact has to have the same words in the same order.
 */
export function changedWord(before: string, next: string, type: MemoryType): string | null {
  const [a, b] = [wordsOf(before), wordsOf(next)];
  const [had, has] = [contentOf(a), contentOf(b)];
  const other = plainlyOther(a, b) ?? otherPeople(a, b) ?? missingIn(had, has) ?? missingIn(has, had);
  if (other) return other.raw;
  const from = had.findIndex(({ key }, at) => key !== has[at]?.key);
  if (had.length === has.length && from < 0) return null;
  if (type !== "decision" && isMoved(had, has)) return null;
  return (has[from] ?? had[from] ?? has[had.length])!.raw;
}

/** "The client asks the server" and "the server asks the client": two words have changed places. */
function swapped(a: Word[], b: Word[]): Word | undefined {
  if (a.length !== b.length) return undefined;
  const places = b.flatMap(({ key }, at) => (key === a[at]!.key ? [] : [at]));
  const [one, two] = places as [number, number];
  return places.length === 2 && a[one]!.key === b[two]!.key && a[two]!.key === b[one]!.key && !isMoved(a, b) ? b[one] : undefined;
}

/** No rule is longer. In a longer text the order counts. */
const MOST_WORDS = 200;

/** "Push directly to main" and "push to main directly": these stand nearly anywhere, and so does the 5 of "5 March". */
const LOOSE = list("first last again later soon twice too together alone");
const isLoose = (word: Word | undefined): boolean => word !== undefined && (word.isNumber || LOOSE.has(word.key) || /ly$/i.test(word.raw));

/** The same words, but the sentence begins with another part, or a loose word stands elsewhere. */
function isMoved(a: Word[], b: Word[]): boolean {
  if (a.length !== b.length || a.length > MOST_WORDS) return false;
  const [first, second] = [a, b].map((words) => words.map(({ key }) => key)) as [string[], string[]];
  const equals = (one: string[], other: string[]) => one.every((key, at) => key === other[at]);
  if (first.some((_, cut) => equals(first.slice(cut).concat(first.slice(0, cut)), second))) return true;
  let [from, to] = [0, first.length];
  while (from < to && first[from] === second[from]) from += 1;
  while (to > from && first[to - 1] === second[to - 1]) to -= 1;
  const [middle, other] = [first.slice(from, to), second.slice(from, to)];
  return (isLoose(a[from]) && equals(middle.slice(1).concat(middle.slice(0, 1)), other))
    || (isLoose(a[to - 1]) && equals(middle.slice(-1).concat(middle.slice(0, -1)), other));
}

/** "We" in one and "they" in the other. "I want you to use it" has two of them, and one is enough. */
function otherPeople(a: Word[], b: Word[]): Word | undefined {
  const peopleIn = (words: Word[]) => WHO.map((group) => words.find(({ key, isName }) => !isName && group.has(key)));
  const [first, second] = [peopleIn(a), peopleIn(b)];
  return first.some(Boolean) && !first.some((word, at) => word && second[at]) ? second.find(Boolean) : undefined;
}

/** "Here" in one and "there" in the other. "That" also joins two clauses, so a sentence that has both says nothing about it. */
function pointsElsewhere(a: Word[], b: Word[]): Word | undefined {
  const find = (words: Word[], which: ReadonlySet<string>) => words.find(({ key }) => which.has(key));
  return find(a, NEAR) && !find(a, FAR) && !find(b, NEAR) ? find(b, FAR) : undefined;
}

/** "Use A instead of B" and "use B instead of A", "A depends on B" and "B depends on A". */
function turnedRound(a: Word[], b: Word[]): Word | undefined {
  const [first, second] = [behindRelations(a), behindRelations(b)];
  const isIn = (words: Word[], { key }: Word): boolean => words.some((word) => word.key === key);
  const [had, has] = [contentOf(a), contentOf(b)];
  for (const [relation, words] of second) {
    const before = first.get(relation) ?? [];
    const [few, many] = words.length < before.length ? [words, before] : [before, words];
    // "In the billing database" and "in the database for billing" may be the same, "the old server" and "the new server" not.
    const lead = few[0];
    if (lead && !isIn(many, lead) && isIn(had, lead) && isIn(has, lead)) return words[0];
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
