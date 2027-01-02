import type { MemoryItem } from "../types.js";
import { REDACTED } from "../security/redaction.js";
import { hasFewWords } from "./own-capture.js";
import { EXPLICIT_CONFIRM_CONTEXT, isUserWritten } from "./provenance.js";

/**
 * A model writes each line in English. A shop called "Pear" then comes out of another language as a fruit, and of 159
 * invented sentences in Albanian 40 lost such a name. So the user's own sentence stays with a line that was translated.
 */

/** When fewer of the line's words stand in the message, it is no longer in the user's language. Of 172 English lines the lowest had 0.4, of 136 translated ones the highest 0.56. */
const SAME_LANGUAGE = 0.5;
/** When so many of his words are in the line, they tell nothing new. Of 788 invented English ones 108 had that many, of 1,120 behind a translation none. */
const IN_THE_LINE = 0.6;
const MOST_CHARS = 240;

/** A model copies a word now and then in another way. */
const MOST_OF_A_QUOTE = 0.75;

const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The sentences of the message that hold a quote, when the line is a translation of them. `quotes` are the exact words
 * on which the model bases the lines of this message, its own first. Null when the line is in the user's language, when
 * the message does not hold the quote, or when it is too short to tell anybody anything.
 */
export function ownWordsBehind(line: string, message: string, quotes: readonly string[]): string | null {
  if (hasFewWords(message)) return null;
  const inMessage = new Set(wordsOf(message));
  const words = wordsOf(line);
  if (words.filter((word) => inMessage.has(word)).length >= words.length * SAME_LANGUAGE) return null;

  const sentences = message.split(/(?<=[.!?;…])\s+|(?<=[。！？；])|\n+/u).map(flat).filter(Boolean);
  const [own, ...others] = quotes.map((quote) => sentencesWith(sentences, quote));
  if (!own || own.size === 0) return null;
  // What he said beside it often holds the name: "Valon only delivers the prices of the Pear. Never change one without him."
  const all = joined(sentences, new Set([...own, ...others.flatMap((found) => [...found])]));
  const said = all.length <= MOST_CHARS ? all : joined(sentences, own);
  // A number is the same in each language.
  const his = wordsOf(said).filter((word) => !/^\p{N}+$/u.test(word));
  if (his.filter((word) => words.includes(word)).length >= his.length * IN_THE_LINE) return null;
  return said.length <= MOST_CHARS ? said : `${said.slice(0, MOST_CHARS - 1)}…`;
}

/** "Don't" is also "dont". */
const plainWords = (text: string): string[] =>
  wordsOf(text.replaceAll(REDACTED, " ").normalize("NFD").replace(/\p{M}/gu, "").replace(/(?<=\p{L})['’‘`´](?=\p{L})/gu, ""));

/** Chinese, Japanese and Thai. */
const WITHOUT_SPACES = /[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff]/;

/** Whether the user has typed the words on which a model bases a line, in this order, and not the agent before him. */
export function isTypedIn(message: string, quote: string): boolean {
  const [typed, words] = [plainWords(message), plainWords(quote)];
  if (words.length === 0) return false;
  return standsInARow(typed, words.join("")) || inOrder(words, typed) >= words.length * MOST_OF_A_QUOTE;
}

/**
 * "e-mail" is also "email" and "e mail", so here only the letters count, from the beginning of one word to the end of
 * another: "canon event" holds no "none". Some languages write no spaces, and there any place is the beginning of one.
 */
function standsInARow(typed: readonly string[], letters: string): boolean {
  if (WITHOUT_SPACES.test(letters)) return letters.length > 1 && typed.join("").includes(letters);
  return letters.length > 4 && typed.some((_, from) => {
    let row = "";
    for (let at = from; at < typed.length && row.length < letters.length; at++) row += typed[at];
    return row === letters;
  });
}

/**
 * The same for words that an agent puts into the user's mouth. "Never use the shop" is no quote of "please use the shop",
 * though three of its four words stand there. Each word has to be his, one after the other, at most with a mistake of
 * typing put right: of 96 real quotes none left out a word. "Use the shop" is no quote of "never use the shop" either.
 * And one word alone says nothing.
 */
export function isQuoteOf(message: string, quote: string): boolean {
  const words = plainWords(quote);
  const turnedIn = (part: string): boolean[] => {
    const typed = plainWords(part);
    const found = places(typed, words);
    return found.length > 0 || !WITHOUT_SPACES.test(quote) ? found : placesWithoutSpaces(typed, words);
  };
  // As he typed it first, because the "no" can also be a part of the quote.
  return [message, message.replace(ANSWERS_NO, " ")].some((said) => {
    const inOneSentence = said.split(/(?<=[.!?…])\s+|(?<=[。！？])/u).flatMap(turnedIn);
    return (inOneSentence.length > 0 ? inOneSentence : turnedIn(said)).includes(false);
  });
}

/** "No, use the shop" and "no i use the shop" answer something else. "No deploys on Friday" speaks of the deploys, and "jo ne prod" means "not in production". */
const ANSWERS_NO =
  /(?<![\p{L}\p{N}])(?:no|jo|nein)(?:[,.!;:]|(?= (?:i|we|you|it|he|she|they|this|that|the|my|please|just|un[eë]?|ti|ich|wir|es)(?![\p{L}\p{N}])))/giu;

/** Every place where these words stand one after the other, and whether a word beside it turns them round. */
function places(typed: readonly string[], words: readonly string[]): boolean[] {
  return typed.flatMap((_, from) => {
    const to = words.length > 1 ? endOf(typed, from, words) : null;
    if (to === null) return [];
    return [TURNED_BEFORE.test(typed.slice(Math.max(0, from - 6), from).join(" ")) || TURNED_BEHIND.test(typed.slice(to).join(" "))];
  });
}

/** Where the words end that stand there one after the other from this place on. */
function endOf(typed: readonly string[], from: number, words: readonly string[]): number | null {
  let at = from;
  for (let next = 0; next < words.length; at++, next++) {
    const [his = "", word] = [typed[at], words[next]!];
    // "Frontend" is also "front end".
    if (his === word + (words[next + 1] ?? " ")) next += 1;
    else if (word === his + (typed[at + 1] ?? " ")) at += 1;
    else if (word !== his && !isMistyped(his, word)) return null;
  }
  return at;
}

const TURNING = "not|none|nor|nobody|nothing|never|cannot|donot|without|avoid|stop|skip|instead of|rather than|(?:ai|are|ca|could|did|do|does|had|has|have|is|must|should|was|were|wo|would)nt|nicht|nie|niemals|kein\\p{L}*|ohne|mos|nuk|kurre?|asnje|s(?:ka|du|duhet|bon|ben|mund)";
/** One letter makes "done" of "dont", "ever" of "never", "agent" of "arent" and "skip" of "ship". */
const TURNS_ROUND = new RegExp(`^(?:no|jo|ever|${TURNING})$`, "u");
/** "Do not automatically merge it", "I dont want you to merge it" and "never in my life merge it" hold no "merge it". */
const LIGHT = [
  "\\p{L}+ly|ever|again|always|just|more|longer|mehr|please|fall|umstanden|to|be|e|i|ma|ta|te|me|let(?: \\p{L}+)?",
  "(?:want|need|have|try|du|dua)(?: \\p{L}+)? (?:to|me|te|ta)|(?:at|in|under) (?:any|my|a million) \\p{L}+",
].join("|");
const TURNED_BEFORE = new RegExp(`(?:^| )(?:${TURNING}|no|jo)(?: (?:${LIGHT}))*$`, "u");
/** In German it stands behind it: "Benutze den Laden nicht am Freitag." In "den Laden, nicht den Markt" and "nicht nur am Freitag" it turns something else. */
const TURNED_BEHIND = /^(?:nicht|nie|niemals)(?!\p{L}| (?:nur|de[mnr]|die|das|ein\p{L}*)(?!\p{L}))/u;

/** The same where no spaces are written. There a word that turns it round stands right before it, in Japanese behind it. Here without accents too. */
function placesWithoutSpaces(typed: readonly string[], words: readonly string[]): boolean[] {
  const letters = inARow(words);
  const around = letters.length > 1 ? inARow(typed).split(letters) : [];
  return around.slice(1).map((after, at) => TURNED_BEFORE_WITHOUT_SPACES.test(around[at]!) || TURNED_BEHIND_WITHOUT_SPACES.test(after));
}
const inARow = (words: readonly string[]): string => words.join(" ").replace(new RegExp(` ?(${WITHOUT_SPACES.source}) ?`, "gu"), "$1");
const TURNED_BEFORE_WITHOUT_SPACES = new RegExp(`(?:[别別勿莫][\\u3400-\\u9fff]?|[不没沒無无][\\u3400-\\u9fff]{0,2}|禁止|อยา|ไม|หาม|(?<![a-z])(?:${TURNING}))$`, "u");
const TURNED_BEHIND_WITHOUT_SPACES = /^[\u3040-\u309f]{0,4}(?:ない|ません|な(?![\u3040-\u309f]))|^禁止/u;

/**
 * "teh" and "recieve", or a letter that is missing, too many or another one. In a longer word two: "everth8ng",
 * "tommorow". Hardly anybody mistypes the first letter. A number is only itself: "box2" is no "box". But one between
 * two letters can be a slip.
 */
function isMistyped(his: string, word: string): boolean {
  const numberIn = (text: string): string => text.replace(/\P{N}+/gu, "");
  const letters = Math.min(his.length, word.length);
  if (letters < 3 || Math.abs(his.length - word.length) > 2) return false;
  if (numberIn(word) !== numberIn(his) && (numberIn(word) || !/^\p{L}+\p{N}\p{L}+$/u.test(his))) return false;
  const mistakes = mistakesIn(his, word);
  if (mistakes === 1 && his.length === word.length && [...his].sort().join("") === [...word].sort().join("")) return true;
  return his[0] === word[0] && mistakes <= (letters > 6 ? 2 : 1) && ![his, word].some((one) => TURNS_ROUND.test(one));
}

/** How many letters to put in, take out, change or swap with the next one to make the one word of the other. */
function mistakesIn(his: string, word: string): number {
  let [before, last]: [number[], number[]] = [[], Array.from({ length: word.length + 1 }, (_, at) => at)];
  for (let i = 1; i <= his.length; i++) {
    const row = [i];
    for (let j = 1; j <= word.length; j++) {
      const isSwap = i > 1 && j > 1 && his[i - 1] === word[j - 2] && his[i - 2] === word[j - 1];
      row.push(Math.min(last[j]! + 1, row[j - 1]! + 1, last[j - 1]! + (his[i - 1] === word[j - 1] ? 0 : 1), isSwap ? before[j - 2]! + 1 : Infinity));
    }
    [before, last] = [last, row];
  }
  return last[word.length]!;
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
