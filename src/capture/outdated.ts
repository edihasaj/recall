import { isSameProject } from "../repo/aliases.js";
import { isFunctionWord } from "../security/secret-values.js";
import type { MemoryItem } from "../types.js";
import { lastSaidAt } from "./provenance.js";

// "The gym opens on Friday now, no longer on Monday" holds every word of "The gym opens on Monday" and says which of them
// are over. The older line has nothing more to tell then, and only misleads. But often less than the whole is over: "In
// summer, the gym no longer opens on Monday". So the older line goes only when the later one accounts for all of it and
// names no case in which alone it holds. Otherwise both stay, each with its time, and the later one holds.
// All this is about lines of the list, which are the user's own.

const AND = String.raw`\b(?:and|but)\b`;
const NO_AND = String.raw`(?:(?!${AND}|,)[^])*`;
/**
 * Also an "and" before "no longer", and one between two of them: "The gym no longer opens on Monday and the pool no longer
 * on Friday" says two things. "Everyone but Tom no longer reviews PRs" says one.
 */
const CLAUSE_END = new RegExp(String.raw`,|${AND}(?=\s+no longer\b)|(?=${AND})(?<=\bno longer\b${NO_AND})${AND}(?=${NO_AND}\bno longer\b)`, "i");
const SENTENCE_END = /;|\.(?=\s|$)/;
const NO_LONGER = /\bno longer\b/i;
/** "…, it opens on Friday" and "…, Mira does it now" say what is new. "…, on staging" and "…, for now" name a case. */
const NEW_STATE = /^\s*(?:(?:and|but)\s+)?(?:it|they|he|she|we|you)\b|(?<!\bfor )\bnow\b/i;
const WORD = /[\p{L}\p{N}]+(?:[.:/_'’-][\p{L}\p{N}]+)*/gu;
/** They tell nothing of their own. "Send her the invoices" becomes "send him the invoices" when another person does it. */
const LITTLE_WORDS = new Set(["a", "an", "the", "and", "or", "is", "are", "do", "does", "has", "have", "now",
  "he", "she", "they", "it", "him", "her", "them", "his", "hers", "their", "its"]);
const PREPOSITIONS = ["on", "in", "at", "to", "of", "for", "by", "from", "with", "as"];
/** A line with one word more like "only", "about" or "until" may hold in some cases only. With one of these it does not. */
const HARMLESS = new Set(["not", "no", "never", "be", "been", "was", "were", "will", "would", "should", "can", "could", "must", "please",
  "we", "you", "my", "our", "your", "because", "so", "also", "too", "again", "kept", "sent", "held", "set", "shown", "known"]);
const LIMITS = new Set(["except", "where", "which", "who", "whose", "some", "least", "sometimes", "usually", "mostly", "mainly", "partly",
  "temporarily", "briefly", "currently", "today", "tomorrow", "next"].flatMap(wordsOf));
/** "Products that are no longer sold stay in the list" ends nothing. */
const SUBORDINATE = /\b(?:if|when|whenever|while|until|unless|once|since|after|before|that|which|who|whose|where)\b/i;

/** A line that says that something no longer holds. */
interface Change {
  memory: MemoryItem;
  said_at: number;
  /** What it says by now. */
  says: string[];
  /** Whole sentences that are over: "The gym no longer opens on Monday". None when the line may name a case for them. */
  ended: string[][];
  /** What something else took the place of: "…, no longer on Monday". */
  replaced: string[][];
}

export function changesAmong(memories: readonly MemoryItem[]): Change[] {
  return memories.filter(({ text }) => NO_LONGER.test(text)).map((memory) => {
    const change: Change = { memory, said_at: lastSaidAt(memory), says: [], ended: [], replaced: [] };
    let namesCase = false;
    for (const sentence of clausesOf(memory.text)) {
      // The thing that "and no longer has a sauna" is about, when the clause before it is over too.
      let thing: string[] | null = [];
      for (const [index, { before, after }] of sentence.entries()) {
        const words = wordsOf(before);
        if (after === null) {
          change.says.push(...words);
          namesCase ||= change.ended.length === 0 || !NEW_STATE.test(before);
          thing = null;
          continue;
        }
        const over = wordsOf(after).filter(isTelling);
        if (words.length > 0) thing = SUBORDINATE.test(before) ? null : words.filter(isTelling);
        if (thing) change.ended.push([...thing, ...over]);
        if (words.length === 0 && (index === 0 || !thing) && over.length > 0) change.replaced.push(over);
      }
    }
    return namesCase ? { ...change, ended: [] } : change;
  });
}

/**
 * The line that holds instead of this one: the change with which the user took it back, or the last one when he took
 * that back too. Null while the line holds, and also when it says something that the change does not mention.
 */
export function lastChangeOf(line: MemoryItem, changes: readonly Change[]): MemoryItem | null {
  if (changes.length === 0) return null;
  const words = wordsNow(line.text);
  const older = words.filter(isTelling);
  const said_at = lastSaidAt(line);
  const last = changes.reduce<Change | null>((best, change) => (change.said_at > (best?.said_at ?? said_at)
    && isForSamePlace(change.memory, line) && takesBack(change, words, older) ? change : best), null);
  return last && (lastChangeOf(last.memory, changes) ?? last.memory);
}

function takesBack({ says, ended, replaced }: Change, words: readonly string[], older: readonly string[]): boolean {
  if (says.some((word) => isLimit(word) && !words.includes(word))) return false;
  if (ended.some((sentence) => sentence.length === older.length && isInOrder(sentence, older))) return true;
  const gone = replaced.filter((part) => isInOrder(part, older));
  const isOver = (word: string): boolean => !says.includes(word) && gone.some((part) => part.includes(word));
  return gone.length > 0 && older.some((word) => says.includes(word)) && older.every((word) => says.includes(word) || isOver(word))
    && hasNoMorePhrases(says, words) && isAlike(says, words, isOver);
}

const isLimit = (word: string): boolean => LIMITS.has(word) || (isFunctionWord(word) && isTelling(word) && !HARMLESS.has(word));

/** "Pavel no longer reports to Nora" has all words of "Nora reports to Pavel" and is about something else. */
function isInOrder(part: readonly string[], older: readonly string[]): boolean {
  let at = 0;
  return part.every((word) => (at = older.indexOf(word, at) + 1) > 0);
}

/** "On Friday in summer" says one thing more than "on Monday", and that can be the case in which alone it holds. */
function hasNoMorePhrases(says: readonly string[], words: readonly string[]): boolean {
  const count = (all: readonly string[], one: string): number => all.filter((word) => word === one).length;
  return PREPOSITIONS.every((one) => count(says, one) <= count(words, one));
}

/**
 * Whether the later line reads like the older one, with something else only where the old value stood. "Ask Pavel for
 * design reviews now, no longer Nora" has a word where "Ask Nora for reviews" has none, so Nora may still do the others.
 */
function isAlike(says: readonly string[], words: readonly string[], isOver: (word: string) => boolean): boolean {
  const counts = (word: string, other: readonly string[]): boolean =>
    (PREPOSITIONS.includes(word) ? other.includes(word) : !isFunctionWord(word));
  const telling = says.filter((word) => counts(word, words)), later = ` ${telling.join(" ")} `;
  const [start = "", ...parts] = ` ${words.filter((word) => isOver(word) || counts(word, says))
    .map((word) => (isOver(word) ? "*" : word)).join(" ")} `.split(/\*(?: \*)*/);
  const end = parts.pop() ?? "";
  // At the beginning a case needs no word like "on": "Sundays Tom packs the orders now, no longer Mira".
  const first = words.findIndex((word) => !isOver(word) && counts(word, says));
  return telling.indexOf(words[first]!) <= first
    && later.startsWith(start) && later.endsWith(end) && parts.every((part) => later.includes(part));
}

/** What he said for some files or for one project is an exception, and a line for more than that does not end it. */
function isForSamePlace(later: MemoryItem, older: MemoryItem): boolean {
  return later.path_scope === older.path_scope
    && (older.repo === null || (later.repo !== null && isSameProject(later.repo, older.repo)));
}

/** Whether a new line says what the older one said, whatever else it calls over. */
export function saysTheSame(older: string, newer: string): boolean {
  const [a, b] = [older, newer].map((text) => [...new Set(wordsNow(text))].join(" "));
  return a === b;
}

/** The words of what the line says by now, in their order: without an end like "…, no longer on Monday". */
function wordsNow(text: string): string[] {
  return clausesOf(text).flat().filter(({ before, after }) => after === null || before.trim() !== "")
    .flatMap(({ before, after }) => wordsOf(after === null ? before : `${before} no longer ${after}`));
}

/** The clauses of each sentence, cut at their "no longer". */
function clausesOf(text: string): Array<Array<{ before: string; after: string | null }>> {
  return text.split(SENTENCE_END).map((sentence) => sentence.split(CLAUSE_END).filter((clause) => /[\p{L}\p{N}]/u.test(clause)).map((clause) => {
    const [before = "", ...after] = clause.split(NO_LONGER);
    return { before, after: after.length > 0 ? after.join(" ") : null };
  }));
}

const isTelling = (word: string): boolean => !PREPOSITIONS.includes(word);

/**
 * Words without the ending that changes with the sentence: "opens" and "opened" are one, "import" and "important" two. An
 * abbreviation has no ending, or HTTPS would be HTTP.
 */
function wordsOf(text: string): string[] {
  const words = text.toLowerCase().match(WORD) ?? [];
  const hasEnding = (word: string): boolean => /^\p{L}+$/u.test(word) && /[aeiouy]/.test(word) && !isFunctionWord(word);
  return words.filter((word) => !LITTLE_WORDS.has(word)).map((word) => (hasEnding(word)
    ? word.replace(/(?<=\p{L}{4})(?:es|ed|ing)$|(?<=\p{L}{3})(?<!s)s$/u, "").replace(/(?<=\p{L}{4})e$/u, "")
    : word));
}
