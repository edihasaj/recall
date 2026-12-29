import { AND_WORDS, joinedForm, plainForm } from "./secret-words.js";

export interface Span { start: number; end: number }

export interface Word extends Span {
  text: string;
  /** Where to go on reading. */
  after: number;
  quoted: boolean;
  /** Something else begins behind it: a comma, "and", the end of the line. */
  closes: boolean;
  /** A comma, a bracket or a dash stands behind it: another thought begins. */
  breaks: boolean;
  /** The sentence ends here. */
  stops: boolean;
}

export const NAME = /[\p{L}\p{N}]+(?:[_-][\p{L}\p{N}]+)*/gu;

/** No value is longer. An endless word is judged by its beginning and taken as a whole. */
const MOST_CHARS = 400;
const SPACE = /\s/;
const WORD_CHAR = /[\p{L}\p{N}]/u;
const GAP = /[ \t]*/y;
const LINE_BREAKS = /[ \t]*(?:\r?\n[ \t>]*){1,3}/y;
const CODE_FENCE = /```\w{0,20}/y;
/** ":", "=" or "->" with what may stand before it: `"password": `, "password?: ", "**password**: ". */
const SIGN = /["'`)\]?!*_]{0,3}[ \t]{0,4}(?::=|=>|[=:]{1,3}|->|→|[-–—|](?=[ \t]))/y;
const CLOSING_QUOTE: Record<string, string> = { '"': '"', "'": "'", "`": "`", "“": "”", "„": "“", "«": "»", "‘": "’" };
const OPENING = "([{*_";
const TRAILING = ".,;:?)]}>\"'`*…”’»=";
const ABBREVIATION = /^(?:e\.g|i\.e|z\.b|p\.sh|etc|approx|ca|nr|no|vs|incl|resp)$/i;
/** "password=x;User=sa", "?password=x&user=sa" */
const NEXT_SETTING = /[;&,]["'`]?[\p{L}\p{N}_.-]{1,40}["'`]?[=:]/u;

/**
 * Reads a text word by word, with what stands around each word. Each place is read only once,
 * however many secret words stand before it, so that a long text takes no longer than its length.
 */
export class SecretReader {
  private readonly words = new Map<number, Word | null>();
  private run: Span = { start: 0, end: 0 };

  constructor(readonly text: string) {}

  sign(at: number): string { return this.match(SIGN, at); }
  gap(at: number): string { return this.match(GAP, at); }
  breaks(at: number): string { return this.match(LINE_BREAKS, at); }
  fence(at: number): string { return this.match(CODE_FENCE, at); }

  /** The next word on the same line. */
  next(at: number): Word | null {
    return this.word(at + this.gap(at).length);
  }

  word(at: number): Word | null {
    const known = this.words.get(at);
    if (known !== undefined) return known;
    let start = at;
    while (OPENING.includes(this.text[start] ?? " ") && start - at < 4) start++;
    const word = this.quoted(start) ?? this.plain(at);
    this.words.set(at, word);
    return word;
  }

  /** "47 11" is one PIN. */
  pin(at: number): Word | null {
    const word = this.word(at);
    if (!word || word.after !== word.end || !/^\d{1,4}$/.test(word.text)) return word;
    const more = /^(?: \d{1,4}){1,5}(?!\S)/.exec(this.text.slice(word.end, word.end + 30))?.[0];
    return more ? this.describe(word.start, word.end + more.length, word.end + more.length) : word;
  }

  /** The names behind this place in the same clause, for "code for the front door". */
  names(from: number): string[] {
    const clause = /^[^,.;:=()|\r\n]*/.exec(this.text.slice(from, from + 60))?.[0] ?? "";
    return [...clause.matchAll(NAME)].slice(0, 5).map(([name]) => joinedForm(name));
  }

  /** The last words of the sentence before this place. */
  before(start: number): Word[] {
    const words: Word[] = [];
    let at = Math.max(0, start - 160);
    if (at > 0) at = this.endOfRun(at);
    while (at < start) {
      const breaks = this.breaks(at);
      if (breaks) words.length = 0;
      at += (breaks || this.sign(at)).length;
      at += this.gap(at).length;
      const word = this.word(at);
      if (!word || word.end >= start) break;
      if (word.text) words.push(word);
      if (word.stops) words.length = 0;
      at = word.after;
    }
    return words;
  }

  private quoted(at: number): Word | null {
    const closing = CLOSING_QUOTE[this.text[at] ?? ""];
    // Right behind a word it closes a quote, or it is an apostrophe.
    if (!closing || WORD_CHAR.test(this.text[at - 1] ?? "")) return null;
    const inside = this.text.slice(at + 1, at + 202);
    const length = inside.indexOf(closing);
    const value = inside.slice(0, length);
    if (length <= 0 || value !== value.trim() || value.includes("\n") || WORD_CHAR.test(inside[length + 1] ?? "")) return null;
    return this.describe(at, at + length + 2, at + length + 2, value);
  }

  private plain(at: number): Word | null {
    const { text } = this;
    const runEnd = this.endOfRun(at);
    if (runEnd === at) return null;
    const beginning = text.slice(at, Math.min(runEnd, at + MOST_CHARS));
    if (at + MOST_CHARS < runEnd) return this.describe(at, runEnd, runEnd, beginning, false);
    const cut = beginning.search(NEXT_SETTING);
    let after = cut > 0 ? at + cut : runEnd;
    let start = at;
    let end = after;
    while (start < end && OPENING.includes(text[start]!)) start++;
    while (end > start && TRAILING.includes(text[end - 1]!)) end--;
    // "the guest network: …": the colon is read next, as the sign that the value follows.
    if (end > start && text[after - 1] === ":") after -= 1;
    return this.describe(start, end, after);
  }

  private endOfRun(at: number): number {
    if (at < this.run.start || at >= this.run.end) {
      let end = at;
      while (end < this.text.length && !SPACE.test(this.text[end]!)) end++;
      this.run = { start: at, end };
    }
    return this.run.end;
  }

  private describe(start: number, end: number, after: number, value = this.text.slice(start, end), quoted = value.length < end - start): Word {
    // Behind a closing quote the full stop stands outside the word.
    const trailing = quoted ? /^[.,;:?!)}\]]*/.exec(this.text.slice(after, after + 4))![0] : this.text.slice(end, after);
    const behind = this.text.slice(after, after + 40);
    const next = /^[ \t]+(\p{L}+)/u.exec(behind)?.[1];
    const stops = (/[.?]/.test(trailing) && !ABBREVIATION.test(value)) || (value.endsWith("!") && /^\s+\p{Lu}/u.test(behind));
    // `{ password: formData }`: without quotes it is mostly a variable.
    const closes = stops || trailing.length > 0 || value.endsWith("!") || /^[ \t]*(?:[\r\n,;:|&()/–—-]|$)/.test(behind) || (quoted && /^[ \t]*[}\]]/.test(behind))
      || (next !== undefined && AND_WORDS.has(plainForm(next)));
    const breaks = stops || /[,;)}\]]/.test(trailing) || /^[ \t]*[,;()}\]–—-]/.test(behind);
    return { text: value, start, end, after, quoted, stops, breaks, closes };
  }

  private match(pattern: RegExp, at: number): string {
    pattern.lastIndex = at;
    return pattern.exec(this.text)?.[0] ?? "";
  }
}
