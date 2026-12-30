import type { MemoryItem } from "../types.js";
import { REDACTED } from "../security/redaction.js";
import { EXPLICIT_CONFIRM_CONTEXT, isUserWritten } from "./provenance.js";

/**
 * A model writes each line in English. A shop called "Pear" then comes out of another language as a fruit, and of 159
 * invented sentences in Albanian 40 lost such a name. So the user's own sentence stays with a line that was translated.
 */

/** When fewer of the line's words stand in the message, it is no longer in the user's language. Of 172 English lines the lowest had 0.4, of 136 translated ones the highest 0.56. */
const SAME_LANGUAGE = 0.5;
const MOST_CHARS = 240;

/** A model copies a word now and then in another way. */
const MOST_OF_A_QUOTE = 0.75;

const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Also in a language that writes no spaces between them. */
const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const countWords = (text: string): number => [...segmenter.segment(text)].filter(({ isWordLike }) => isWordLike).length;

/** "po", "yes sure" and "the first one" were an answer, and tell nobody anything without the question. */
const FEWEST_WORDS = 4;

/**
 * The sentences of the message that hold a quote, when the line is a translation of them. `quotes` are the exact words
 * on which the model bases the lines of this message, its own first. Null when the line is in the user's language, when
 * the message does not hold the quote, or when he only repeats what the agent had written before.
 */
export function ownWordsBehind(line: string, message: string, quotes: readonly string[], agent_said = ""): string | null {
  if (countWords(message) < FEWEST_WORDS || isTypedIn(agent_said, message)) return null;
  const inMessage = new Set(wordsOf(message));
  const words = wordsOf(line);
  if (words.filter((word) => inMessage.has(word)).length >= words.length * SAME_LANGUAGE) return null;

  const sentences = message.split(/(?<=[.!?;…])\s+|(?<=[。！？；])|\n+/u).map(flat).filter(Boolean);
  const [own, ...others] = quotes.map((quote) => sentencesWith(sentences, quote));
  if (!own || own.size === 0) return null;
  // What he said beside it often holds the name: "Valon only delivers the prices of the Pear. Never change one without him."
  const all = joined(sentences, new Set([...own, ...others.flatMap((found) => [...found])]));
  const said = all.length <= MOST_CHARS ? all : joined(sentences, own);
  return said.length <= MOST_CHARS ? said : `${said.slice(0, MOST_CHARS - 1)}…`;
}

/** Whether the user has typed the words on which a model bases a line, in this order, and not the agent before him. */
export function isTypedIn(message: string, quote: string): boolean {
  const [typed, words] = [message, quote].map((text) => wordsOf(text.replaceAll(REDACTED, " ").normalize("NFD").replace(/\p{M}/gu, ""))) as [string[], string[]];
  if (words.length === 0) return false;
  // "e-mail" is also "email", and some languages write no spaces.
  return typed.join("").includes(words.join("")) || inOrder(words, typed) >= words.length * MOST_OF_A_QUOTE;
}

/** How many of these words stand in the other text in the same order, whatever stands between them. */
function inOrder(words: readonly string[], others: readonly string[]): number {
  let longest = new Array<number>(others.length + 1).fill(0);
  for (const word of words) {
    const next = [0];
    for (const [at, other] of others.entries()) next.push(word === other ? longest[at]! + 1 : Math.max(longest[at + 1]!, next[at]!));
    longest = next;
  }
  return longest.at(-1)!;
}

/** The places of the sentences over which the quote goes. */
function sentencesWith(sentences: readonly string[], quote: string): Set<number> {
  const wanted = flat(quote).toLowerCase();
  const found = new Set<number>();
  const start = wanted ? sentences.join(" ").toLowerCase().indexOf(wanted) : -1;
  if (start < 0) return found;
  let from = 0;
  for (const [place, sentence] of sentences.entries()) {
    if (from < start + wanted.length && from + sentence.length > start) found.add(place);
    from += sentence.length + 1;
  }
  return found;
}

function joined(sentences: readonly string[], places: ReadonlySet<number>): string {
  return sentences.filter((_, place) => places.has(place)).join(" ");
}

/** His own words behind the line as it stands now: those that he said last. A mere "confirm" says nothing new. */
export function ownWordsOf(memory: Pick<MemoryItem, "evidence">): string | null {
  return lastSaid(memory)?.own_words ?? null;
}

/** What to look for a translated line by: his own words, with the whole message when it is short, because the name may stand in another sentence of it. */
export function messageBehind(memory: Pick<MemoryItem, "evidence">): string | null {
  const { own_words, context = "" } = lastSaid(memory) ?? {};
  return own_words ? `${own_words} ${context.length <= MOST_CHARS ? context : ""}` : null;
}

function lastSaid(memory: Pick<MemoryItem, "evidence">) {
  const said = memory.evidence.flatMap((entry) =>
    entry.type === "session_correction" && isUserWritten(entry) && entry.context !== EXPLICIT_CONFIRM_CONTEXT ? [entry] : []);
  return said.reduce<(typeof said)[number] | undefined>(
    (best, next) => (!best || Date.parse(next.said_again_at ?? next.timestamp) >= Date.parse(best.said_again_at ?? best.timestamp) ? next : best), undefined);
}
