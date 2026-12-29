/**
 * Term polarity — does a statement endorse a named thing or exclude it?
 *
 * Embedding and word-overlap similarity cannot tell "keep edi-aios as the
 * default gh account" from "the default gh account must be edihasaj; if it is
 * anything else (e.g. edi-aios), switch it back". Both mention the same names,
 * so they score as duplicates, yet one endorses edi-aios and the other excludes
 * it. This module finds those flips so a capture is never merged into, or
 * treated as a repetition of, the rule it contradicts.
 */

// A term is excluded when one of these markers precedes it within the same
// clause, separated by at most three words: "never use npm", "anything else
// (e.g. edi-aios)", "instead of yarn".
const EXCLUSION_MARKER =
  /(?:\bnot|\bnever|\bavoid|\bdon['’]?t|\bno longer|\binstead of|\brather than|\bother than|\bexcept|\banything else|\banything but|\baway from|\bstop using|\bwithout|\bforbid(?:den)?|\bprohibited)\b\W*(?:[\w.~/-]+\W+){0,3}$/i;

const MARKER_REACH = 300;

// Clause boundaries end the reach of an exclusion marker. Abbreviations with
// internal periods are normalized first so "(e.g. X)" stays one clause.
const CLAUSE_BOUNDARY = /[,;:!?]\s|\.\s|\b(?:but|while|whereas|then)\s/gi;

const IDENTIFIER_TOKEN = /[a-z0-9~][\w.~/-]*[a-z0-9]/gi;

// Words too generic to carry a stance on their own.
const GENERIC_WORDS = new Set([
  "the", "and", "for", "with", "this", "that", "use", "using", "keep", "run",
  "always", "never", "must", "should", "default", "only", "account", "repo",
  "repos", "repository", "file", "files", "when", "where", "there", "here",
  "from", "into", "via", "through", "not", "don't", "dont", "instead",
  "rather", "than", "other", "except", "else", "anything", "switch", "back",
  "away", "avoid", "stop", "without", "are", "was", "its", "it's", "your",
  "our", "their", "you", "they", "all", "any", "every", "each",
]);

export type TermPolarity = "endorsed" | "excluded" | "mixed";

function normalizeAbbreviations(text: string): string {
  return text.replace(/\be\.g\./gi, "eg").replace(/\bi\.e\./gi, "ie");
}

/** True when a token names something specific: a host, account, path, flag. */
export function isIdentifierToken(token: string): boolean {
  return /[-_./~\d]/.test(token) && /[a-z]/i.test(token);
}

// Contradiction detection compares every pair of memories, so the same text
// is analysed once per partner. Cache results by text; the bound keeps memory
// flat when the store churns.
const POLARITY_CACHE_LIMIT = 4096;
const polarityCache = new Map<string, ReadonlyMap<string, TermPolarity>>();

/** End offsets of every clause boundary, in ascending order. */
function clauseBoundaryEnds(text: string): number[] {
  const ends: number[] = [];
  for (const boundary of text.matchAll(CLAUSE_BOUNDARY)) {
    ends.push((boundary.index ?? 0) + boundary[0].length);
  }
  return ends;
}

function computeTermPolarities(text: string): Map<string, TermPolarity> {
  const normalized = normalizeAbbreviations(text);
  const boundaryEnds = clauseBoundaryEnds(normalized);
  const polarities = new Map<string, TermPolarity>();
  // Tokens arrive in ascending order, so the current clause start only moves
  // forward: one pass over the boundaries instead of a rescan per token.
  let nextBoundary = 0;
  let clauseStart = 0;
  for (const match of normalized.matchAll(IDENTIFIER_TOKEN)) {
    const index = match.index ?? 0;
    while (nextBoundary < boundaryEnds.length && boundaryEnds[nextBoundary] <= index) {
      clauseStart = boundaryEnds[nextBoundary];
      nextBoundary += 1;
    }
    const token = match[0].toLowerCase();
    if (token.length < 3 || GENERIC_WORDS.has(token)) continue;
    // A marker reaches over three words at most, so a clause without end is not read from its beginning each time.
    const isFar = index - clauseStart > MARKER_REACH;
    const clause = normalized.slice(isFar ? normalized.indexOf(" ", index - MARKER_REACH) : clauseStart, index);
    const polarity: TermPolarity = EXCLUSION_MARKER.test(clause) ? "excluded" : "endorsed";
    const previous = polarities.get(token);
    polarities.set(token, previous && previous !== polarity ? "mixed" : polarity);
  }
  return polarities;
}

/** Polarity of every non-generic term in a statement. */
export function termPolarities(text: string): ReadonlyMap<string, TermPolarity> {
  const cached = polarityCache.get(text);
  if (cached) return cached;
  const computed = computeTermPolarities(text);
  if (polarityCache.size >= POLARITY_CACHE_LIMIT) polarityCache.clear();
  polarityCache.set(text, computed);
  return computed;
}

export interface PolarityFlip {
  term: string;
  identifier: boolean;
}

/** Terms one statement endorses while the other excludes them. */
export function polarityFlips(a: string, b: string): PolarityFlip[] {
  const left = termPolarities(a);
  const right = termPolarities(b);
  const flips: PolarityFlip[] = [];
  for (const [term, polarity] of left) {
    const other = right.get(term);
    if (!other || polarity === "mixed" || other === "mixed" || polarity === other) continue;
    flips.push({ term, identifier: isIdentifierToken(term) });
  }
  return flips;
}
