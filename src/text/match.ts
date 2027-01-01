const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "always",
  "are",
  "as",
  "at",
  "be",
  "by",
  "call",
  "do",
  "for",
  "from",
  "i",
  "in",
  "import",
  "instead",
  "is",
  "it",
  "its",
  "just",
  "must",
  "of",
  "on",
  "only",
  "or",
  "our",
  "please",
  "required",
  "run",
  "should",
  "that",
  "the",
  "this",
  "to",
  "use",
  "we",
  "with",
  "you",
  "your",
]);

const NEGATION_WORDS = new Set([
  "avoid",
  "dont",
  "forbid",
  "forbidden",
  "never",
  "no",
  "not",
  "stop",
]);

/**
 * Generic words that fill everyday chat prompts without naming the subject
 * ("fix these other ones not fixed as well"). They must not count toward the
 * lexical relevance floor for query-vs-memory retrieval: a shared filler
 * like "fix" or "one" proves the prompt is conversational, not that the
 * memory is about it. The list is deliberately narrow; every entry must be a
 * word that carries no topical meaning on its own in a coding prompt.
 * Only retrieval uses this list — correction matching and dedupe keep the
 * plain tokenization in matchTokens(), including negation words.
 */
const RETRIEVAL_FILLER_WORDS = new Set([
  "all",
  "also",
  "any",
  "anything",
  "back",
  "can",
  "check",
  "could",
  "done",
  "else",
  "fix",
  "get",
  "good",
  "here",
  "how",
  "keep",
  "let",
  "like",
  "look",
  "more",
  "need",
  "new",
  "now",
  "ok",
  "one",
  "ones",
  "other",
  "same",
  "see",
  "something",
  "some",
  "then",
  "there",
  "these",
  "thing",
  "those",
  "try",
  "want",
  "way",
  "well",
  "what",
  "which",
  "why",
  "will",
  "would",
  "yes",
]);

function isRetrievalNoise(token: string): boolean {
  return NEGATION_WORDS.has(token) || RETRIEVAL_FILLER_WORDS.has(token);
}

export interface TextMatchScore {
  score: number;
  jaccard: number;
  containment: number;
  intersection: number;
  left_tokens: string[];
  right_tokens: string[];
}

export function textMatches(left: string, right: string, threshold: number): boolean {
  return textMatchScore(left, right).score >= threshold;
}

export function textMatchScore(left: string, right: string): TextMatchScore {
  return scoreTokenSets(matchTokens(left), matchTokens(right));
}

/**
 * Query-vs-memory relevance score for retrieval gates only. It ignores the
 * normalized negation token ("not", from "never", "no", "don't", ...) and
 * generic chat-prompt filler words on both sides, so a memory is admitted
 * only when it shares a distinctive token with the query. Everything else —
 * the jaccard/containment blend and the single distinctive token boost for
 * short tool/product queries like "pnpm" — matches textMatchScore. Never use
 * this for correction matching, dedupe or contradiction logic: those depend
 * on negation tokens counting as matches.
 */
export function retrievalMatchScore(query: string, text: string): TextMatchScore {
  // The single-token boost is for one-word tool/product queries ("pnpm",
  // "use pnpm"). Dropping filler can shrink a chat prompt ("ok thanks", "ok
  // let's do that and verify") to one word; that word is not the whole
  // intent, so the boost applies only when the prompt itself had a single
  // content word before filler removal (negations aside).
  const allowSingleTokenBoost = new Set(matchTokens(query).filter((token) => token !== "not")).size <= 1;
  return scoreTokenSets(retrievalTokens(query), retrievalTokens(text), allowSingleTokenBoost);
}

function scoreTokenSets(
  leftTokens: string[],
  rightTokens: string[],
  allowSingleTokenBoost = true,
): TextMatchScore {
  if (leftTokens.length === 0 || rightTokens.length === 0) {
    return {
      score: 0,
      jaccard: 0,
      containment: 0,
      intersection: 0,
      left_tokens: leftTokens,
      right_tokens: rightTokens,
    };
  }

  const leftSet = new Set(leftTokens);
  const rightSet = new Set(rightTokens);
  const intersection = [...leftSet].filter((token) => rightSet.has(token)).length;
  const union = new Set([...leftSet, ...rightSet]).size;
  const jaccard = union === 0 ? 0 : intersection / union;
  const smaller = Math.min(leftSet.size, rightSet.size);
  const containment = smaller === 0 ? 0 : intersection / smaller;
  const containmentWeight = smaller < 2 ? 0 : smaller === 2 ? 0.75 : 0.9;
  // Short tool/product queries are common ("uv", "pnpm", "shotport").
  // A one-token side is normally too weak for correction matching, but when
  // that whole distinctive token occurs on the other side it is exactly the
  // user's retrieval intent. Sentence-to-sentence one-token overlap remains
  // unboosted because neither side collapses to one content token.
  const exactSingleTokenScore =
    allowSingleTokenBoost &&
    intersection === 1 &&
      smaller === 1 &&
      !["not"].includes([...leftSet].find((token) => rightSet.has(token)) ?? "")
      ? 0.7
      : 0;
  const score = Math.max(jaccard, containment * containmentWeight, exactSingleTokenScore);

  return {
    score,
    jaccard,
    containment,
    intersection,
    left_tokens: [...leftSet],
    right_tokens: [...rightSet],
  };
}

export function matchTokens(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/\bdo\s+not\b/g, " not ")
    .replace(/\bdon['’]?t\b/g, " dont ")
    .split(/[^a-z0-9]+/)
    .map(normalizeToken)
    .filter((token) => token.length > 1 && !STOP_WORDS.has(token));
}

function retrievalTokens(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/\bdo\s+not\b/g, " not ")
    .replace(/\bdon['’]?t\b/g, " dont ")
    .split(/[^a-z0-9]+/)
    // Pre-check on the raw word (so "those" never normalizes to "thos" and
    // survives) and post-check on the normalized form (so "fixed"
    // →"fix" and "checks"→"check" are caught too).
    .filter((token) => token.length > 1 && !isRetrievalNoise(token))
    .map(normalizeToken)
    .filter((token) => token.length > 1 && !STOP_WORDS.has(token) && !isRetrievalNoise(token));
}

function normalizeToken(token: string): string {
  if (NEGATION_WORDS.has(token)) return "not";
  if (["dependencies", "dependency", "packages"].includes(token)) return "package";
  if (token === "manager" || token === "management") return "manage";
  if (/^es\d+$/.test(token)) return "es";
  if (token === "ran" || token === "running" || token === "runs") return "run";
  if (token === "using" || token === "used" || token === "uses") return "use";
  if (token === "status" || token === "statuses") return "status";
  if (token.endsWith("ies") && token.length > 4) return `${token.slice(0, -3)}y`;
  if (/(?:ches|shes|sses|xes|zes)$/.test(token) && token.length > 4) {
    return token.slice(0, -2);
  }
  if (token.endsWith("ing") && token.length > 5) return token.slice(0, -3);
  if (token.endsWith("ed") && token.length > 4) return token.slice(0, -2);
  if (token.endsWith("s") && !token.endsWith("ss") && token.length > 3) return token.slice(0, -1);
  return token;
}
