// Two sentences that look alike can still say something different: one name, number or tool is another one. Here is
// what tells them apart without a model. It rather keeps two entries than lose what the user said last.

const list = (...words: string[]): ReadonlySet<string> => new Set(words.join(" ").split(" "));

const EMPTY_WORDS = [
  "a an the this that these those it its is are be been being am do does did and so also just there here now currently",
  "i me my mine we us our ours you your yours they them their theirs",
  "always please must should shall sure uh um er hmm ok okay well yeah instead",
];
/** They say nothing of their own. "Always" is one: "use pnpm" is meant to last as well. */
const EMPTY = list(...EMPTY_WORDS);
/** A better wording may change these too. When something is said again, "with Drita" is not "for Drita", and "$5" is not "€5". */
const FILLERS = list(...EMPTY_WORDS, "would of in on at with for as has have had need needs make note remember", "+ # % $ € £ ¥ < > = ~ ^ -");
/** What stands right behind these belongs to them, wherever they stand in the sentence. */
const RELATIONS = list("not from to before after over under than into by until without except behind of in on at with for");
/** "Remember: the api is new" says the same without it, "a note to Arben" does not. */
const OPENINGS = list("note remember reminder");
/** Without one of these a sentence says something else. "May" is not "must", and "was" is over. */
const LIMITS = list("not only without except until unless when before after may was will necessary needless");
/** They carry no fact, but "in this repo" is not "in that repo". */
const NEAR = list("this these here");
const FAR = list("that those there");
/** Nor do these, but what we do is not what they do. */
const WHO = [list("i me my mine we us our ours"), list("you your yours"), list("they them their theirs")];
const SHE = list("she her hers he him his");
/** Neither of the two who talk to each other. */
const OTHERS = [WHO[2]!, list("she her hers"), list("he him his")];
/** Other words for the same. */
const SAME: Readonly<Record<string, string>> = {
  never: "not", no: "not", nor: "not", dont: "not", cannot: "not", cant: "not", off: "not", out: "not",
  can: "may", could: "may", might: "may", were: "was", if: "when", whenever: "when", while: "when",
  prefer: "use", choose: "use", repository: "repo", repositories: "repo", repos: "repo", directory: "folder",
};
const VERBS = [
  "use run keep set add put write read do take get give ask tell show send open close start begin stop skip avoid check fix build test",
  "deploy install commit push pull merge move copy delete remove rename create update store save load call follow treat report ensure",
  "require allow let try wait look work think switch turn replace return leave limit log prefer choose",
  "restart ignore ping rebase squash bump tag mention revert reset clean drop edit change",
];
/** Many sentences begin with one of these, so there its capital says nothing. Any other word there may be a name, also "Mark". */
const FIRST_WORDS = list(...VERBS, "all any every each both some most then next just?");
/** "Just use it" and "just so you know" say nothing of their own. */
const BEHIND_JUST = new Set([...list(...VERBS, "please want need have had did got be is was were been say said saw notice found finish wonder now as like because")].map(stem));
const JUST_AN_IDIOM = /^\s+(?:so\s+you|to\s+(?:be|make|let|say)|in\s+case|make\s+sure|a\s+(?:note|reminder|heads|quick|thought|question|second|moment))\b/i;
/** Behind one of these "just moved" is what somebody did. */
const HAS_DONE = /^(?:i|we|you|they|it|he|she|who|which|that|this|be|is|are|was|were|been|have|has|had|got)$/;
/** "Just for tests", "just these", "just 5 rows", "just `api/`", "just Arben" and "just arben may" are "only". */
const JUST_IS_ONLY = new RegExp([
  String.raw`^\s+[\p{Lu}\p{N}@#"'\x60]`, String.raw`^\s+(?:for|in|on|at|to|with|by|from|during|when|if|after|before|the|this|that|these|those|one|two|three|my|our|your)\b`,
  String.raw`^\s+\p{L}+\s+(?:may|can|must|should|could|will|is|are|was|has|does)\b`,
].join("|"), "u");
const NUMBERS: Readonly<Record<string, number>> = Object.fromEntries([
  ..."zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen"
    .split(" ").map((word, value) => [word, value]),
  ..."twenty thirty forty fifty sixty seventy eighty ninety".split(" ").map((word, index) => [word, (index + 2) * 10]),
]);
const SCALES: Readonly<Record<string, number>> = { hundred: 100, thousand: 1000 };
const MONTHS = list("january february march april may june july august september october november december");
/** "Push directly to main" and "push to main directly": these say the same nearly anywhere. */
const LOOSE = list("directly immediately automatically manually locally usually normally again soon twice too together");

interface Word {
  raw: string;
  key: string;
  isNumber: boolean;
  /** A capital that is not just the beginning of a sentence. */
  isName: boolean;
  /** "Drita owns it": the first word may be a name as well. */
  mayBeName: boolean;
  /** It begins a part like "for Python" or "when it fails", which may stand at the beginning or at the end. */
  beginsPart?: boolean;
}

/** A number, a word, or a sign that changes them: "C++", "10%", "> 80", "-5". */
const WORD = /\p{Nd}+(?:[.,:]\p{Nd}+)*|\p{L}[\p{L}\p{M}]*(?:['’]\p{L}+)?|[+#%$€£¥<>=~^]|(?<!\S)-(?=\p{Nd})/gu;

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
    // "can't" and "won't" forbid, "needn't" does not. "Mira's" is Mira, and "on Fridays" is on a Friday.
    const key = plain === "needn't" ? "needless" : plain.endsWith("n't") ? "not" : plain.replace(/'\p{L}+$|(?<=\p{L}day)s$/u, "");
    const last = words.at(-1);
    // "9am" and "9 am" are one number, and "9 pm" is another one.
    if (last?.isNumber && (key === "am" || key === "pm")) {
      words[words.length - 1] = { ...last, raw: `${last.raw} ${raw}`, key: last.key + key };
      continue;
    }
    // "The us bucket" and "us-east-1" are a place, "tell us" is not.
    const isPlace = key === "us" && (text[end] === "-" || /\b(?:the|an?|our|your)\s$/i.test(text.slice(Math.max(0, index - 6), index)));
    const isName = isPlace || /\p{Lu}/u.test(isFirst ? raw.slice(1) : raw);
    const known = isFirst && OPENINGS.has(key) ? "please" : inContext(key, isFirst ? "" : last?.key ?? "", text.slice(end, end + 40));
    words.push({ raw, key: known, isNumber: false, isName, mayBeName: isFirst && !isName && /^\p{Lu}/u.test(raw) });
  }
  return withDates(withNumbers(words));
}

/** A few small words mean something else beside another one. */
function inContext(key: string, before: string, behind: string): string {
  // "Can you use pnpm" asks for it, "you can use pnpm" allows it. "Will not" is "won't".
  if (/^(?:can|could|will)$/.test(key) && /^\s+(?:you|we|not|never)\b/i.test(behind)) return "please";
  // "You need not sign it" and "you do not have to sign it" are not "do not sign it".
  const isNeed = /^needs?$/.test(key);
  if (isNeed && /^\s+not\b/i.test(behind)) return "needless";
  if ((isNeed || (/^(?:have|has)$/.test(key) && /^\s+to\b/i.test(behind))) && (SAME[before] ?? before) === "not") return "necessary";
  if (key === "make" && /^\s+sure\b/i.test(behind)) return "please";
  if (key === "just") return meaningOfJust(before, behind);
  // "In this repo" is here.
  if (key === "in" && /^\s+(?:here\b|this\s+(?:repo|project|codebase))/i.test(behind)) return "here";
  if (before === "this" && /^(?:repo|repository|project|codebase)$/.test(key)) return "here";
  return key;
}

/**
 * "Just" says nothing in "just use it", and it is "only" in "just for tests". In between nobody can tell without
 * reading it, "just archive it" and "use just pnpm". There it is a word like any other, and a model may still see that both are the same.
 */
function meaningOfJust(before: string, behind: string): string {
  if (JUST_AN_IDIOM.test(behind)) return "just";
  const next = /^\s+(\p{L}+)/u.exec(behind)?.[1] ?? "";
  // "Run just tests", but "it just runs"
  const isPlural = /[^siu]s$/.test(next);
  if (JUST_IS_ONLY.test(behind) || (isPlural && (before === "" || BEHIND_JUST.has(stem(before))))) return "only";
  // "Format just changed files", but "we just changed it" and "it was just changed"
  const isVerb = BEHIND_JUST.has(stem(next)) && (!isPlural || /^(?:it|this|that|which|who|she|he)$/.test(before))
    && (!next.endsWith("ed") || HAS_DONE.test(before));
  return next === "" || isVerb ? "just" : "just?";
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

/** "5 March" is "March 5". */
function withDates(words: Word[]): Word[] {
  for (let at = 1; at < words.length; at++) {
    const [day, month] = [words[at - 1]!, words[at]!];
    if (day.isNumber && MONTHS.has(month.key)) [words[at - 1], words[at]] = [month, day];
  }
  return words;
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
  const known = Object.hasOwn(SAME, key) ? SAME[key]! : key;
  const word = isNumber || RELATIONS.has(known) || LIMITS.has(known) ? known : stem(known);
  // "Notes" are not a "not".
  return RELATIONS.has(word) || LIMITS.has(word) ? known : word;
}

function contentOf(words: Word[], empty = FILLERS): Word[] {
  const content: Word[] = [];
  let beginsPart = false;
  for (const word of words) {
    const key = plainKey(word);
    beginsPart ||= (RELATIONS.has(key) && key !== "not") || key === "when" || key === "unless";
    if (!word.isName && empty.has(word.key)) continue;
    content.push({ ...word, key, beginsPart });
    beginsPart = false;
  }
  return content;
}

const keysOf = (words: Word[]): ReadonlySet<string> => new Set(words.map(({ key }) => key));

/** The first of these that the others do not have. */
function missingIn(others: Word[], words: Word[]): Word | undefined {
  const keys = keysOf(others);
  return words.find(({ key }) => !keys.has(key));
}

/** What is left of both without the words at the beginning and at the end that they share. */
function difference(a: Word[], b: Word[]): [Word[], Word[]] {
  const most = Math.min(a.length, b.length);
  let [from, behind] = [0, 0];
  while (from < most && a[from]!.key === b[from]!.key) from += 1;
  while (behind < most - from && a.at(-1 - behind)!.key === b.at(-1 - behind)!.key) behind += 1;
  return [a.slice(from, a.length - behind), b.slice(from, b.length - behind)];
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
  const [a, b] = [wordsOf(before), wordsOf(next)];
  const [had, has] = [limitsOf(a), limitsOf(b)];
  return (plainlyOther(a, b) ?? otherPeople(a, b) ?? missingIn(had, has) ?? missingIn(has, had))?.raw ?? null;
}

/** "May", "only", "before" and the like. Whether something is forbidden is looked at elsewhere, because it has many words. */
function limitsOf(words: Word[]): Word[] {
  return contentOf(words).filter(({ key }) => LIMITS.has(key) && key !== "not");
}

/**
 * What a better wording may not change: a name, a number, "only", "not", "may" and the like, who does it, and who
 * depends on whom. It may say more than the first one did, but no number or name that was not said `around` it.
 */
export function lostInRewording(said: string, reworded: string, around = ""): string | null {
  const [a, b] = [wordsOf(said), wordsOf(reworded)];
  const [had, has] = [contentOf(a), contentOf(b)];
  const known = a.concat(wordsOf(around));
  const limits = (words: Word[]) => words.filter(({ key }) => LIMITS.has(key));
  const isLost = missingIn(numbersOf(b), numbersOf(a)) ?? lostName(a, b)
    ?? missingIn(limits(has), limits(had)) ?? missingIn(limits(had), limits(has).filter(({ key }) => key !== "not")) ?? denied(had, has);
  const isNew = missingIn(known, numbersOf(b)) ?? lostName(b, known) ?? otherPeople(a, b) ?? newPerson(known, b);
  // One part in the place of another. "She" may become the name that was said before.
  const isKnown = new Set(known.map(plainKey));
  const [gone, put] = difference(had.map((word, at) => (SHE.has(word.raw.toLowerCase()) && isKnown.has(has[at]?.key ?? "") ? has[at]! : word)), has);
  const goneKeys = keysOf(gone);
  const isOther = gone.length > 0 && !put.some(({ key }) => goneKeys.has(key)) ? put[0] : undefined;
  return (isLost ?? isNew ?? pointsElsewhere(a, b) ?? pointsElsewhere(b, a) ?? isOther ?? swapped(had, has) ?? turnedRound(a, b))?.raw ?? null;
}

/** "Not" before a word that was said without it. "Use pnpm" may become "use pnpm, never npm", but not "never use pnpm". */
function denied(had: Word[], has: Word[]): Word | undefined {
  const behindNot = new Set(had.flatMap(({ key }, at) => (key === "not" ? [had[at + 1]?.key] : [])));
  const known = keysOf(had);
  return has.find(({ key }, at) => {
    const next = has[at + 1]?.key;
    return key === "not" && !behindNot.has(next) && (next === undefined || known.has(next));
  });
}

/** The word that makes the next sentence another statement, or null when it only says the same again. */
export function changedWord(before: string, next: string): string | null {
  const [a, b] = [wordsOf(before), wordsOf(next)];
  const [had, has] = [contentOf(a, EMPTY), contentOf(b, EMPTY)];
  const other = plainlyOther(a, b) ?? otherPeople(a, b) ?? missingIn(had, has) ?? missingIn(has, had);
  if (other) return other.raw;
  const from = had.findIndex(({ key }, at) => key !== has[at]?.key);
  if ((had.length === has.length && from < 0) || isMoved(had, has)) return null;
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

/** The same words, but a whole part or a loose word stands elsewhere: "Before pushing, run the tests". */
function isMoved(a: Word[], b: Word[]): boolean {
  if (a.length !== b.length || a.length > MOST_WORDS) return false;
  const turned = (words: Word[], cut: number, others: Word[]) => words.slice(cut).concat(words.slice(0, cut)).every(({ key }, at) => key === others[at]!.key);
  // Where such a part stands at the end, a word like "before" leads it in. "The api needs the worker" has none.
  if (a.some(({ beginsPart }, cut) => (beginsPart || b[b.length - cut]?.beginsPart) && turned(a, cut, b))) return true;
  const [middle, other] = difference(a, b);
  const isLoose = (word: Word | undefined): boolean => LOOSE.has(word?.raw.toLowerCase() ?? "");
  return (isLoose(middle[0]) && turned(middle, 1, other)) || (isLoose(middle.at(-1)) && turned(middle, middle.length - 1, other));
}

/** "We" in one and "they" in the other, or the other way round. "I want you to use it" has two of them, and one is enough. */
function otherPeople(a: Word[], b: Word[]): Word | undefined {
  const peopleIn = (words: Word[]) => words.flatMap((word) => {
    const who = word.isName ? -1 : WHO.findIndex((group) => group.has(word.key));
    return who < 0 ? [] : [{ who, word }];
  });
  const [few, many] = [peopleIn(a), peopleIn(b)].sort((one, other) => one.length - other.length) as [ReturnType<typeof peopleIn>, ReturnType<typeof peopleIn>];
  let found = 0;
  for (const { who } of many) if (who === few[found]?.who) found += 1;
  return few[found]?.word;
}

/** "Deploy on Fridays" is for whoever reads it, "they deploy on Fridays" is about somebody. */
function newPerson(known: Word[], words: Word[]): Word | undefined {
  const isNew = OTHERS.filter((group) => !known.some(({ key }) => group.has(key)));
  return words.find(({ key, isName }) => !isName && isNew.some((group) => group.has(key)));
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
