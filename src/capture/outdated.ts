import { isSameProject } from "../repo/aliases.js";
import { isFunctionWord } from "../security/secret-values.js";
import type { MemoryItem } from "../types.js";
import { lastSaidAt } from "./provenance.js";

// "The gym opens on Friday now, no longer on Monday" holds every word of "The gym opens on Monday" and says which of them
// are over. The older line has nothing more to tell then, and only misleads. But often less than the whole is over: "The
// gym no longer opens on Monday in summer". So the later line may say nothing about what is over that the older one does
// not say, and it may not hold only in some cases. Otherwise both stay, each with its time, and the later one holds.
// All this is about lines of the list, which are the user's own.

const CLAUSE_END = /[,;]|\.(?=\s|$)/;
const NO_LONGER = /\bno longer\b/i;
/** Before these words it is about the clause before: "…, no longer on Monday", "on Friday and no longer on Monday". */
const NOTHING_NEW = /(?:^|\b(?:and|but))\s*$/i;
const WORD = /[\p{L}\p{N}]+(?:[.:/_'’-][\p{L}\p{N}]+)*/gu;
/** They tell nothing of their own. "Send her the invoices" becomes "send him the invoices" when another person does it. */
const LITTLE_WORDS = new Set(["a", "an", "the", "is", "are", "do", "does", "has", "have", "now",
  "he", "she", "they", "it", "him", "her", "them", "his", "hers", "their", "its"]);
const PREPOSITIONS = new Set(["on", "in", "at", "to", "of", "for", "by", "from", "with", "as"]);
/** With one of these a line may hold in some cases only, or for some time only. */
const LIMITS = ["only", "just", "when", "if", "during", "while", "until", "except", "unless", "but", "some", "sometimes", "usually", "mostly", "partly",
  "today", "tomorrow", "this", "next", "temporarily", "briefly", "currently"];

/** A line that says that something no longer holds. */
interface Change {
  memory: MemoryItem;
  said_at: number;
  /** What it says by now. */
  says: readonly string[];
  over: ReadonlyArray<{
    /** What it calls over, with the thing that it names for it: "The gym no longer has a sauna". */
    words: ReadonlySet<string>;
    /** Whether that is a sentence, and not only the end of one: "…, no longer on Monday". */
    is_sentence: boolean;
  }>;
}

export function changesAmong(memories: readonly MemoryItem[]): Change[] {
  return memories.flatMap((memory) => {
    const clauses = memory.text.split(CLAUSE_END).map((clause) => clause.split(NO_LONGER));
    const over = clauses.filter((parts) => parts.length > 1).map(([before = "", ...after]) => {
      const is_sentence = !NOTHING_NEW.test(before);
      return { words: telling(wordsOf([is_sentence ? before : "", ...after].join(" "))), is_sentence };
    }).filter(({ words }) => words.size > 0);
    return over.length > 0
      ? [{ memory, said_at: lastSaidAt(memory), says: clauses.flatMap(([before = ""]) => wordsOf(before)), over }]
      : [];
  });
}

/**
 * The line that holds instead of this one: the change with which the user took it back, or the last one when he took
 * that back too. Null while the line holds, and also when it says something that the change does not mention.
 */
export function lastChangeOf(line: MemoryItem, changes: readonly Change[]): MemoryItem | null {
  if (changes.length === 0) return null;
  const words = wordsNow(line.text);
  const older = telling(words);
  const said_at = lastSaidAt(line);
  const last = changes.reduce<Change | null>((best, change) => (change.said_at > (best?.said_at ?? said_at)
    && isForSamePlace(change.memory, line) && takesBack(change, words, older) ? change : best), null);
  return last && (lastChangeOf(last.memory, changes) ?? last.memory);
}

function takesBack({ says, over }: Change, words: readonly string[], older: ReadonlySet<string>): boolean {
  const gone = over.filter((part) => [...part.words].every((word) => older.has(word)));
  if (gone.length === 0) return false;
  // "The gym no longer opens on Monday" is the older line itself, whatever comes after it.
  if (gone.some((part) => part.is_sentence && part.words.size === older.size)) return true;
  const still = telling(says);
  const isOver = (word: string): boolean => !still.has(word) && gone.some((part) => part.words.has(word));
  return [...older].every((word) => still.has(word) || isOver(word)) && [...older].some(isOver)
    && !isLimited(says, words) && isAlike(says, words, isOver);
}

/** "On Friday in summer" says one thing more than "on Monday", and that can be the case in which alone it holds. */
function isLimited(says: readonly string[], words: readonly string[]): boolean {
  const phrases = (all: readonly string[]): number => all.filter((word) => PREPOSITIONS.has(word)).length;
  return phrases(says) > phrases(words) || LIMITS.some((word) => says.includes(word) && !words.includes(word));
}

/**
 * Whether the later line reads like the older one, with something else only where the old value stood. "Ask Pavel for
 * design reviews now, no longer Nora" has a word where "Ask Nora for reviews" has none, so Nora may still do the others.
 */
function isAlike(says: readonly string[], words: readonly string[], isOver: (word: string) => boolean): boolean {
  const counts = (word: string, other: readonly string[]): boolean =>
    (PREPOSITIONS.has(word) ? other.includes(word) : !isFunctionWord(word));
  const later = ` ${says.filter((word) => counts(word, words)).join(" ")} `;
  const [start = "", ...parts] = ` ${words.filter((word) => isOver(word) || counts(word, says))
    .map((word) => (isOver(word) ? "*" : word)).join(" ")} `.split(/\*(?: \*)*/);
  const end = parts.pop() ?? "";
  if (!later.startsWith(start) || !later.endsWith(end)) return false;
  // Two parts that stand side by side have the space between them in common.
  let at = start.length - 1;
  for (const part of parts) {
    const found = later.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length - 1;
  }
  return at <= later.length - end.length;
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

/** The words of what the line says by now, in their order. */
function wordsNow(text: string): string[] {
  return text.split(CLAUSE_END).flatMap((clause) => {
    const [before = ""] = clause.split(NO_LONGER);
    return wordsOf(NOTHING_NEW.test(before) ? before : clause);
  });
}

const telling = (words: readonly string[]): Set<string> => new Set(words.filter((word) => !PREPOSITIONS.has(word)));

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
