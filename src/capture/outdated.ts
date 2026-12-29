import type { MemoryItem } from "../types.js";
import { lastSaidAt } from "./provenance.js";

// "The gym opens on Friday now, no longer on Monday" holds every word of "The gym opens on Monday" and says which of them
// are over. The older line has nothing more to tell then, and only misleads. One that says more than the later line holds.
// All this is about lines of the list, which are the user's own.

/** "no longer on Monday", as far as its part of the sentence goes. */
const OVER = "\\bno longer\\b(?:(?![,;]|\\.(?:\\s|$)).)*";
/** Behind a comma it tells what was over when the line was written, and not what the line itself says. */
const ASIDE = new RegExp(`,\\s*(?:and\\s+)?${OVER}`, "gis");
const WORD = /[\p{L}\p{N}]+(?:[.:/_'’-][\p{L}\p{N}]+)*/gu;
const LITTLE_WORDS = new Set(["a", "an", "the", "is", "are", "now"]);

/** A line that says that something no longer holds. */
interface Change {
  memory: MemoryItem;
  holds: ReadonlySet<string>;
  over: ReadonlySet<string>;
}

export function changesAmong(memories: readonly MemoryItem[]): Change[] {
  const pattern = new RegExp(OVER, "gis");
  return memories.flatMap((memory) => {
    const over = memory.text.match(pattern);
    return over ? [{ memory, holds: new Set(wordsOf(memory.text.replace(pattern, " "))), over: new Set(wordsOf(over.join(" "))) }] : [];
  });
}

/**
 * The line that holds instead of this one: the change with which the user took it back, or the last one when he took
 * that back too. Null while the line holds, and also when it says something that the change does not mention.
 */
export function lastChangeOf(line: MemoryItem, changes: readonly Change[]): MemoryItem | null {
  if (changes.length === 0) return null;
  const says = wordsNow(line.text);
  const last = changes.filter(({ memory, holds, over }) =>
    says.every((word) => holds.has(word) || over.has(word))
    && !says.every((word) => holds.has(word))
    && (memory.path_scope === null || memory.path_scope === line.path_scope)
    && lastSaidAt(memory) > lastSaidAt(line),
  ).reduce<MemoryItem | null>((best, { memory }) => (best && lastSaidAt(best) >= lastSaidAt(memory) ? best : memory), null);
  return last && (lastChangeOf(last, changes) ?? last);
}

/** Whether a new line says what the older one said, whatever else it calls over. */
export function saysTheSame(older: string, newer: string): boolean {
  return wordsNow(older).join(" ") === wordsNow(newer).join(" ");
}

/** The words of what the line says by now, each once, in their order. */
const wordsNow = (text: string): string[] => [...new Set(wordsOf(text.replace(ASIDE, " ")))];

/** The beginnings of the words, because an ending changes with the sentence. A number, a path or a name with a dot is taken whole. */
function wordsOf(text: string): string[] {
  const words = text.toLowerCase().match(WORD) ?? [];
  return words.filter((word) => !LITTLE_WORDS.has(word)).map((word) => (/^\p{L}+$/u.test(word) ? word.slice(0, 5) : word));
}
