/**
 * Per-text contradiction features.
 *
 * Contradiction detection compares every pair of memories, so any analysis
 * that depends on one text alone must run once per text, not once per pair.
 * Each feature here is computed on first use and cached by text, which turns
 * the all-pairs scan into cheap set and map lookups.
 */

import { termPolarities } from "./polarity.js";
import { isIdentifierToken } from "./polarity.js";

// Positive and negative forms of the same directive: "always X" vs "never X".
const NEGATION_PAIRS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/\balways\b/i, /\bnever\b/i],
  [/\bdo\b/i, /\bdo not\b|don't\b/i],
  [/\buse\b/i, /\bdo not use\b|don't use\b|never use\b/i],
  [/\brequired\b/i, /\bforbidden\b|prohibited\b/i],
  [/\benable\b/i, /\bdisable\b/i],
];

const SUBJECT_STRIP = /\b(always|never|must|do not|don't|use|do|run|call|import)\b/gi;
const USE_DIRECTIVE = /^(?:always\s+|prefer\s+)?use\s+([a-z0-9][\w.+-]*)\s+(?:for|when|on|as)\s+(.+)$/i;
const NON_CHOICES = new Set(["a", "an", "the", "this", "that", "it"]);

export type NegationStance = "positive" | "negative" | null;

export interface UseDirective {
  choice: string;
  context: string;
}

export interface TextFeatures {
  /** Stance per `NEGATION_PAIRS` entry; null when absent or both forms appear. */
  negation: readonly NegationStance[];
  /** Words longer than two characters left after stripping directive verbs. */
  subjectWords: ReadonlySet<string>;
  /** Identifier-shaped terms with a single, unambiguous polarity, in text order. */
  identifierPolarities: ReadonlyMap<string, "endorsed" | "excluded">;
  /** "use X for Y" directive, when the text is one. */
  useDirective: UseDirective | null;
}

const FEATURE_CACHE_LIMIT = 4096;
const featureCache = new Map<string, TextFeatures>();

function negationStances(text: string): NegationStance[] {
  return NEGATION_PAIRS.map(([positive, negative]) => {
    const hasPositive = positive.test(text);
    const hasNegative = negative.test(text);
    if (hasPositive && !hasNegative) return "positive";
    if (hasNegative && !hasPositive) return "negative";
    return null;
  });
}

function subjectWords(text: string): Set<string> {
  const subject = text.replace(SUBJECT_STRIP, "").trim().toLowerCase();
  return new Set(subject.split(/\s+/).filter((word) => word.length > 2));
}

function identifierPolarities(text: string): Map<string, "endorsed" | "excluded"> {
  const result = new Map<string, "endorsed" | "excluded">();
  for (const [term, polarity] of termPolarities(text)) {
    if (polarity !== "mixed" && isIdentifierToken(term)) result.set(term, polarity);
  }
  return result;
}

function useDirective(text: string): UseDirective | null {
  const match = text.trim().match(USE_DIRECTIVE);
  if (!match) return null;
  const choice = match[1].toLowerCase();
  if (NON_CHOICES.has(choice)) return null;
  return { choice, context: match[2].trim().toLowerCase() };
}

export function textFeatures(text: string): TextFeatures {
  const cached = featureCache.get(text);
  if (cached) return cached;
  const features: TextFeatures = {
    negation: negationStances(text),
    subjectWords: subjectWords(text),
    identifierPolarities: identifierPolarities(text),
    useDirective: useDirective(text),
  };
  if (featureCache.size >= FEATURE_CACHE_LIMIT) featureCache.clear();
  featureCache.set(text, features);
  return features;
}

/** True when one text takes the positive form of a directive the other negates. */
export function hasOpposingStance(a: TextFeatures, b: TextFeatures): boolean {
  return a.negation.some((stance, index) => {
    const other = b.negation[index];
    return (stance === "positive" && other === "negative")
      || (stance === "negative" && other === "positive");
  });
}

/** Jaccard overlap of the two subjects' words. */
export function subjectOverlap(a: TextFeatures, b: TextFeatures): number {
  if (a.subjectWords.size === 0 || b.subjectWords.size === 0) return 0;
  let shared = 0;
  for (const word of a.subjectWords) if (b.subjectWords.has(word)) shared += 1;
  return shared / (a.subjectWords.size + b.subjectWords.size - shared);
}

/** First identifier term (in `a`'s order) that one text endorses and the other excludes. */
export function identifierFlip(a: TextFeatures, b: TextFeatures): string | null {
  for (const [term, polarity] of a.identifierPolarities) {
    const other = b.identifierPolarities.get(term);
    if (other && other !== polarity) return term;
  }
  return null;
}
