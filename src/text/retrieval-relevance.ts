import { matchTokens } from "./match.js";

/**
 * Query-time relevance is deliberately separate from correction/dedup text
 * matching. A question has grammatical words that should not make a memory
 * relevant, while correction matching must retain its established behavior.
 */
const QUESTION_FILLER = new Set([
  "always", "am", "are", "can", "could", "did", "do", "does", "explain", "how",
  "is", "may", "should", "tell", "was", "were", "what", "when", "where",
  "which", "who", "why", "will", "would",
]);

export interface RetrievalRelevance {
  coverage: number;
  matched_tokens: string[];
  query_tokens: string[];
}

export type RetrievalRelevanceEvaluator = (candidateText: string) => RetrievalRelevance;

export interface RetrievalRelevanceCorpus {
  document_count: number;
  document_frequency: ReadonlyMap<string, number>;
}

function relevanceTokens(text: string): string[] {
  // Keep the correction/dedup matcher unchanged, but retain digit-bearing
  // identifiers and all numbers here. `matchTokens` deliberately collapses
  // ES2022 to `es` and removes one-digit values; those are meaningful when a
  // request distinguishes a language/runtime version or a port/count.
  const normalizedSource = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    // Match the correction tokenizer's treatment of negation and avoid
    // treating the trailing `t` in contractions as an identifier.
    .replace(/\bdo\s+not\b/g, " not ")
    .replace(/\b[a-z]+n['’]t\b/g, " not ")
    // Possessives and questions (Forge's, what's) stay whole words instead of
    // introducing a synthetic one-letter `s` identifier.
    .replace(/([a-z])['’]([a-z])/g, "$1$2");
  const rawTokens = normalizedSource.split(/[^a-z0-9]+/).filter(Boolean);
  const exactIdentifiers = rawTokens.filter((token) =>
    /^(?:[a-z]+\d+[a-z\d]*|\d+[a-z][a-z\d]*|\d+)$/.test(token),
  );
  // `R`, `C`, and similar isolated identifiers are distinct from prose. Keep
  // them out of correction matching but make a missing one count here. `a`
  // and `i` remain ordinary English filler.
  const oneLetterIdentifiers = rawTokens
    .filter((token) => token.length === 1 && token !== "a" && token !== "i");
  const normalized = new Set(matchTokens(normalizedSource));
  // A version such as ES2022 must not also match its collapsed `es` alias.
  // Retain exact values in both query and corpus tokens, then let ordinary
  // terms continue to use the existing correction matcher normalization.
  for (const identifier of exactIdentifiers) {
    for (const collapsed of matchTokens(identifier)) normalized.delete(collapsed);
  }
  return [...new Set([...normalized, ...exactIdentifiers, ...oneLetterIdentifiers])];
}

function isRetrievalRelevanceCorpus(
  value: readonly string[] | RetrievalRelevanceCorpus,
): value is RetrievalRelevanceCorpus {
  return !Array.isArray(value);
}

/** The substantive query terms used for retrieval, preserving identifiers. */
export function retrievalQueryTokens(query: string): string[] {
  // Remove fillers before matchTokens stems them (for example, `does` becomes
  // `doe`). The general matcher keeps that behavior for correction/dedup.
  const withoutQuestionFiller = query.replace(
    /\b(?:what(?:['’]s)?|always|am|are|can|could|did|do|does|explain|how|is|may|should|tell|was|were|when|where|which|who|why|will|would)\b(?!['’])/gi,
    " ",
  );
  return relevanceTokens(withoutQuestionFiller).filter((token) => !QUESTION_FILLER.has(token));
}

/**
 * Measures how much of a request a candidate answers. Every substantive query
 * term stays in the denominator. Rarer terms count more, using corpus document
 * frequency over the already-authorized memory retrieval text.
 */
export function prepareRetrievalRelevanceCorpus(
  authorizedTexts: readonly string[],
): RetrievalRelevanceCorpus {
  const uniqueTexts = new Map<string, string>();
  for (const text of authorizedTexts) {
    const key = text.toLowerCase().replace(/\s+/g, " ").trim();
    if (!uniqueTexts.has(key)) uniqueTexts.set(key, text);
  }
  const documentFrequency = new Map<string, number>();
  for (const text of uniqueTexts.values()) {
    for (const token of relevanceTokens(text)) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  return { document_count: uniqueTexts.size, document_frequency: documentFrequency };
}

export function createRetrievalRelevanceEvaluator(
  query: string,
  authorizedTexts: readonly string[] | RetrievalRelevanceCorpus,
): RetrievalRelevanceEvaluator {
  const queryTokens = retrievalQueryTokens(query);
  const corpus = isRetrievalRelevanceCorpus(authorizedTexts)
    ? authorizedTexts
    : prepareRetrievalRelevanceCorpus(authorizedTexts);
  const weights = queryTokens.map((token) => ({
    token,
    weight: 1 + Math.log((corpus.document_count + 1) / ((corpus.document_frequency.get(token) ?? 0) + 1)),
  }));
  const totalWeight = weights.reduce((total, entry) => total + entry.weight, 0);

  return (candidateText: string): RetrievalRelevance => {
    if (queryTokens.length === 0) {
      return { coverage: 0, matched_tokens: [], query_tokens: [] };
    }
    const candidateTokens = new Set(relevanceTokens(candidateText));
    const matched = weights.filter(({ token }) => candidateTokens.has(token));
    return {
      coverage: totalWeight === 0 ? 0 : matched.reduce((total, entry) => total + entry.weight, 0) / totalWeight,
      matched_tokens: matched.map(({ token }) => token),
      query_tokens: queryTokens,
    };
  };
}

export function retrievalRelevance(
  query: string,
  candidateText: string,
  authorizedTexts: readonly string[] | RetrievalRelevanceCorpus,
): RetrievalRelevance {
  return createRetrievalRelevanceEvaluator(query, authorizedTexts)(candidateText);
}

export function passesRetrievalRelevance(
  query: string,
  candidateText: string,
  authorizedTexts: readonly string[] | RetrievalRelevanceCorpus,
  minimumCoverage = 0.6,
): boolean {
  return retrievalRelevance(query, candidateText, authorizedTexts).coverage >= minimumCoverage;
}
