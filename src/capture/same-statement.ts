import type { MemoryType } from "../types.js";

// A near-duplicate that swaps one name, number or date says something
// different. This finds the first such detail, or null when the two
// texts say the same thing.

const LETTER = /^[\p{L}\p{M}]$/u;
const UPPER = /^[\p{Lu}]$/u;

interface Token {
  kind: "word" | "number";
  raw: string;
  /** Numbers lose grouping commas; words are lower-cased. */
  key: string;
  /** A name-like word needs a capital that is not just sentence case. */
  isName: boolean;
}

const STOPWORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "has", "have",
  "had", "of", "to", "in", "on", "at", "by", "for", "from", "with", "and",
  "that", "this", "it", "its", "as", "now", "currently", "also", "s",
]);

function isDigit(char: string): boolean {
  return char >= "0" && char <= "9";
}

const SENTENCE_END = new Set([".", "!", "?", ":", ";", "\n", "\r"]);
// Between a sentence end and its first word, these do not end the sentence.
const KEEP_SENTENCE_START = new Set([
  " ", "\t", "\v", "\f", "'", '"', "`", "‘", "’", "“", "”",
  "(", ")", "[", "]", "{", "}", "<", ">", "*", "-",
]);

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let atSentenceStart = true;
  let i = 0;
  while (i < text.length) {
    const char = String.fromCodePoint(text.codePointAt(i)!);
    if (isDigit(char)) {
      let raw = char;
      i += char.length;
      while (i < text.length && isDigit(text[i])) {
        raw += text[i];
        i += 1;
      }
      // Keep separators only when a digit follows, so 2.1.0 and 10:30 stay
      // one number while a trailing dot ends it.
      while (i < text.length && (text[i] === "." || text[i] === "," || text[i] === ":")) {
        const next = i + 1 < text.length ? text[i + 1] : "";
        if (!isDigit(next)) break;
        raw += text[i] + next;
        i += 2;
        while (i < text.length && isDigit(text[i])) {
          raw += text[i];
          i += 1;
        }
      }
      tokens.push({ kind: "number", raw, key: raw.replace(/,/g, ""), isName: false });
      atSentenceStart = false;
      continue;
    }
    if (LETTER.test(char)) {
      let raw = char;
      let hasUpper = UPPER.test(char);
      let upperAfterFirst = false;
      let firstUpper = hasUpper;
      i += char.length;
      while (i < text.length) {
        const next = String.fromCodePoint(text.codePointAt(i)!);
        if (!LETTER.test(next)) break;
        if (UPPER.test(next)) {
          hasUpper = true;
          upperAfterFirst = true;
        }
        raw += next;
        i += next.length;
      }
      // "Always" at a sentence start is just sentence case, not a name.
      const sentenceCaseOnly = atSentenceStart && firstUpper && !upperAfterFirst;
      tokens.push({ kind: "word", raw, key: raw.toLowerCase(), isName: hasUpper && !sentenceCaseOnly });
      atSentenceStart = false;
      continue;
    }
    if (SENTENCE_END.has(char)) atSentenceStart = true;
    else if (!KEEP_SENTENCE_START.has(char)) atSentenceStart = false;
    i += char.length;
  }
  return tokens;
}

function firstMissing(before: Token[], next: Token[], keep: (token: Token) => boolean): string | null {
  const nextKeys = new Set(next.filter(keep).map((token) => token.key));
  const beforeTokens = before.filter(keep);
  for (const token of beforeTokens) {
    if (!nextKeys.has(token.key)) return token.raw;
  }
  const beforeKeys = new Set(beforeTokens.map((token) => token.key));
  for (const token of next.filter(keep)) {
    if (!beforeKeys.has(token.key)) return token.raw;
  }
  return null;
}

export function changedDetail(before: string, next: string, type: MemoryType): string | null {
  const beforeTokens = tokenize(before);
  const nextTokens = tokenize(next);

  const numberChange = firstMissing(
    beforeTokens, nextTokens, (token) => token.kind === "number",
  );
  if (numberChange !== null) return numberChange;

  // A name is changed only when the other text does not hold the word at
  // all, even where sentence case would hide it.
  const allWords = (tokens: Token[]) => new Set(tokens.filter((t) => t.kind === "word").map((t) => t.key));
  const nextWords = allWords(nextTokens);
  const beforeWords = allWords(beforeTokens);
  const nameChange = beforeTokens.find((t) => t.kind === "word" && t.isName && !nextWords.has(t.key))?.raw
    ?? nextTokens.find((t) => t.kind === "word" && t.isName && !beforeWords.has(t.key))?.raw
    ?? null;
  if (nameChange !== null) return nameChange;

  if (type !== "decision") return null;

  // Decisions keep word order: who reports to whom matters. Small words
  // carry no fact, so moving "now" around does not change the decision.
  const content = (tokens: Token[]) =>
    tokens.filter((token) => token.kind === "number" || !STOPWORDS.has(token.key));
  const beforeContent = content(beforeTokens);
  const nextContent = content(nextTokens);
  const length = Math.max(beforeContent.length, nextContent.length);
  for (let index = 0; index < length; index += 1) {
    const beforeToken = beforeContent[index];
    const nextToken = nextContent[index];
    if (beforeToken?.key === nextToken?.key) continue;
    return nextToken?.raw ?? beforeToken!.raw;
  }
  return null;
}
