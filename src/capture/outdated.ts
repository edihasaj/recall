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
const LITTLE_WORDS = new Set(["a", "an", "the", "is", "are", "now"]);
const PREPOSITIONS = new Set(["on", "in", "at", "to", "of", "for", "by", "from", "with", "as"]);
const LIMITS = ["only", "when", "if", "during", "while", "until", "except", "unless", "but"];

/** A line that says that something no longer holds. */
interface Change {
  memory: MemoryItem;
  /** What it says by now. */
  says: readonly string[];
  /** What it calls over, each time with the thing that it names for it: "The gym no longer has a sauna". */
  over: ReadonlyArray<ReadonlySet<string>>;
}

export function changesAmong(memories: readonly MemoryItem[]): Change[] {
  return memories.flatMap((memory) => {
    const clauses = memory.text.split(CLAUSE_END).map((clause) => clause.split(NO_LONGER));
    const over = clauses.filter((parts) => parts.length > 1)
      .map(([before = "", ...after]) => telling(wordsOf([NOTHING_NEW.test(before) ? "" : before, ...after].join(" "))));
    return over.length > 0 ? [{ memory, says: clauses.flatMap(([before = ""]) => wordsOf(before)), over }] : [];
  });
}

/**
 * The line that holds instead of this one: the change with which the user took it back, or the last one when he took
 * that back too. Null while the line holds, and also when it says something that the change does not mention.
 */
export function lastChangeOf(line: MemoryItem, changes: readonly Change[]): MemoryItem | null {
  if (changes.length === 0) return null;
  const words = wordsNow(line.text);
  const last = changes.filter((change) => isForSamePlace(change.memory, line)
    && lastSaidAt(change.memory) > lastSaidAt(line)
    && takesBack(change, words),
  ).reduce<MemoryItem | null>((best, { memory }) => (best && lastSaidAt(best) >= lastSaidAt(memory) ? best : memory), null);
  return last && (lastChangeOf(last, changes) ?? last);
}

function takesBack({ says, over }: Change, words: readonly string[]): boolean {
  const [older, still] = [telling(words), telling(says)];
  const gone = over.filter((part) => [...part].every((word) => older.has(word)));
  const isOver = (word: string): boolean => !still.has(word) && gone.some((part) => part.has(word));
  return [...older].every((word) => still.has(word) || isOver(word)) && [...older].some(isOver)
    && !isLimited(says, words);
}

/** "On Friday in summer" says one thing more than "on Monday", and that can be the case in which alone it holds. */
function isLimited(says: readonly string[], words: readonly string[]): boolean {
  const phrases = (all: readonly string[]): number => all.filter((word) => PREPOSITIONS.has(word)).length;
  return phrases(says) > phrases(words) || LIMITS.some((word) => says.includes(word) && !words.includes(word));
}

/** What he said for some files or for one project is an exception, and a line for more than that does not end it. */
function isForSamePlace(later: MemoryItem, older: MemoryItem): boolean {
  return later.path_scope === older.path_scope && (later.repo !== null || older.repo === null);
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

/** Words without the ending that changes with the sentence: "opens" and "opened" are one, "import" and "important" two. */
function wordsOf(text: string): string[] {
  const words = text.toLowerCase().match(WORD) ?? [];
  return words.filter((word) => !LITTLE_WORDS.has(word)).map((word) => (/^\p{L}+$/u.test(word)
    ? word.replace(/(?<=\p{L}{4})(?:es|ed|ing)$|(?<=\p{L}{3})(?<!s)s$/u, "").replace(/(?<=\p{L}{4})e$/u, "")
    : word));
}
