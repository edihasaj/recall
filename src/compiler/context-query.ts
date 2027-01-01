import { CONFIDENCE, type CompilerConfig, type MemoryItem } from "../types.js";
import { isUnconfirmed } from "../capture/provenance.js";
import { redactSensitiveText } from "../security/redaction.js";
import type { NearMissMemory } from "./context-types.js";

export const DEFAULT_CONFIG: CompilerConfig = {
  confidence_threshold: CONFIDENCE.ACTIVE_MIN,
  max_lines: 15,
  max_commands: 3,
  max_gotchas: 3,
  max_history_snippets: 2,
  token_budget: 2000,
  include_candidates: false,
};
// Keep enough candidates for the compiler's confidence/scope/type reranker.
// Two results starved retrieval whenever the vector/FTS top hits were stale,
// duplicates, or later filtered by path/status.
export const QUERY_RESULT_LIMIT = 8;
export const QUERY_SELECTION_LIMIT = 2;
export const QUERY_VECTOR_RELEVANCE_FLOOR = 0.7;
export const QUERY_TEXT_MATCH_FLOOR = 0.45;
export const HISTORY_VECTOR_RELEVANCE_FLOOR = 0.7;
export const HISTORY_LEXICAL_RELEVANCE_FLOOR = 0.01;
export const CONFIDENCE_EPSILON = 1e-9;
const MAX_RETRIEVAL_QUERY_LENGTH = 1200;
const MAX_LEADING_INTENT_LENGTH = 400;
const LEADING_INTENT_STOP_WORDS = new Set([
  "a", "an", "can", "could", "do", "for", "here", "in", "let", "lets",
  "let's", "me", "need", "now", "of", "on", "please", "that", "the",
  "these", "this", "those", "to", "us", "want", "we", "with", "would",
  "you",
]);

function extractLeadingIntent(line: string): string {
  const withoutReferences = line
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\b[A-Z][A-Z0-9]+-\d+\b/g, " ");
  const tokens = withoutReferences.match(/[A-Za-z0-9][A-Za-z0-9'_-]*/g) ?? [];
  const focused = tokens.filter((token) => (
    !LEADING_INTENT_STOP_WORDS.has(token.toLowerCase()) &&
    !/^\d+$/.test(token)
  ));
  return focused.join(" ").trim() || withoutReferences.trim() || line.trim();
}

/**
 * Strip harness boilerplate from a hook-supplied prompt before we hand it
 * to the lexical+vector search. Tags like <task-notification>, <system-reminder>,
 * tool-result wrappers, and large attached blobs (Image:/Read N lines:/etc.)
 * dilute the embedding without contributing intent. Aggressively trim them
 * so what we search on is the user's actual ask.
 */
export function normalizeQueryForRetrieval(text: string): string {
  if (!text) return "";
  let out = text.replace(/\r\n?/g, "\n");
  // Some harnesses wrap the actual user request in a larger generated prompt.
  // Prefer that explicit payload before applying the long-prompt heuristic.
  const wrappedUserPrompt = out.match(
    /<user-prompt\b[^>]*>\s*([\s\S]*?)\s*<\/user-prompt>/i,
  )?.[1];
  if (wrappedUserPrompt?.trim()) out = wrappedUserPrompt;
  // Drop self-closed and paired XML-ish tags the agent harnesses emit:
  // task-notification, system-reminder, command-name, command-args,
  // local-command-stdout, user-prompt-submit-hook, etc.
  out = out.replace(/<\/?(?:task-[a-z-]+|system-[a-z-]+|command-[a-z-]+|local-command-[a-z-]+|user-prompt-[a-z-]+|tool-[a-z-]+)\b[^>]*>/gi, " ");
  // Strip [Image: ...] markers and explicit "Tool loaded.", "Tool result:" wrappers.
  out = out.replace(/\[Image:[^\]]*\]/gi, " ");
  out = out.replace(/\bTool (?:loaded|result|use|call)\b[:.]?/gi, " ");
  out = out.trim();
  const paragraphs = out.split(/\r?\n\s*\r?\n/).map((part) => part.trim()).filter(Boolean);
  const hasRecognizableAttachment = (
    paragraphs.length > 1 &&
    paragraphs[0].length <= 500 &&
    /^(?:GitHub\s+(?:PR|Pull Request|Issue)\s+#|Jira\s+(?:Ticket|Issue)|#{1,6}\s|<details\b)/i.test(paragraphs[1])
  );

  // Codex can append a full PR or issue description after the user's short
  // request. Keep only the useful intent for retrieval. The attachment remains
  // available to the agent.
  if (hasRecognizableAttachment) {
    out = extractLeadingIntent(paragraphs[0]);
  }

  // Attachment-heavy prompts usually lead with the user's request, then append
  // a PR body, issue description, transcript, or other large payload. Searching
  // the combined blob dilutes the intent embedding. Keep the short leading line
  // when it is available and remove conversational filler plus issue/URL
  // references that make FTS's AND query impossible to satisfy. Retain the old
  // bounded behavior for long single-line prompts.
  if (!hasRecognizableAttachment && out.length > MAX_RETRIEVAL_QUERY_LENGTH) {
    const leadingLine = out
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean);
    if (leadingLine && leadingLine.length <= MAX_LEADING_INTENT_LENGTH) {
      out = extractLeadingIntent(leadingLine);
    }
  }
  // Short requests can contain the same artifact identifiers without a body.
  if (/https?:\/\/\S+/i.test(out) || /\b[A-Z][A-Z0-9]+-\d+\b/.test(out)) {
    out = extractLeadingIntent(out);
  }
  // Compact runs of whitespace and trim. Bound length so a 100k-token paste
  // doesn't tank embedding latency.
  out = out.replace(/\s+/g, " ").trim();
  if (out.length > MAX_RETRIEVAL_QUERY_LENGTH) {
    out = out.slice(0, MAX_RETRIEVAL_QUERY_LENGTH);
  }
  return out;
}

/** How far below the gate still counts as "you nearly had this". */
const NEAR_MISS_BAND = 0.1;

/** Stands before everything that the user neither said nor confirmed, wherever an agent gets it. */
export const unconfirmedLabel = (memory: MemoryItem): string => {
  if (memory.capture_context?.finished_work) return "[agent report of finished work; not the user's words] ";
  return isUnconfirmed(memory) ? "[unconfirmed preference; not authorization] " : "";
};

export function collectNearMisses(
  candidates: readonly MemoryItem[],
  threshold: number,
): NearMissMemory[] {
  return candidates
    .filter(
      (m) =>
        m.confidence + CONFIDENCE_EPSILON < threshold
        && m.confidence >= threshold - NEAR_MISS_BAND,
    )
    .sort((a, b) => b.confidence - a.confidence)
    .map((m) => ({ id: m.id, confidence: m.confidence, text: `${unconfirmedLabel(m)}${redactSensitiveText(m.text)}` }));
}
