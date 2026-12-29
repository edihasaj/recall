import type { RecallDb } from "../db/client.js";
import type { HistorySnippet, MemoryItem } from "../types.js";
import { listHistorySnippets } from "../history/snippets.js";
import { searchHistorySnippets } from "../history/retrieval.js";
import { textMatchScore } from "../text/match.js";
import { ownWordsOf } from "../capture/own-words.js";
import { containsGeneratedHistory, isConfirmedByUser, isUsersOwn, lastSaidAt } from "../capture/provenance.js";
import { preferredEvidenceSpeaker, renderEvidenceSources } from "../history/evidence.js";
import { HISTORY_LEXICAL_RELEVANCE_FLOOR, HISTORY_VECTOR_RELEVANCE_FLOOR, unconfirmedLabel } from "./context-query.js";
import { redactSensitiveText } from "../security/redaction.js";

// --- Render ---

/**
 * With a query it is an answer: the user's own words carry the time at which he last
 * said them and stand in that order, so that the later one of two is known.
 */
export function renderPack(given: MemoryItem[], repo: string, history: HistorySnippet[] = [], query?: string, omittedHistoryCount = 0): string {
  if (given.length === 0 && history.length === 0 && omittedHistoryCount === 0) return "";

  const items = query === undefined ? given : [...given].sort((a, b) => lastSaidAt(a) - lastSaidAt(b));
  const bullet = query === undefined ? renderMemoryBullet : renderAnswerBullet;
  const rules = items.filter((m) => m.type === "rule" || m.type === "decision");
  const commands = items.filter((m) => m.type === "command");
  const gotchas = items.filter(
    (m) => m.type === "gotcha" || m.type === "review_pattern",
  );

  const sections: string[] = [];

  if (rules.length > 0) {
    sections.push(
      "## Rules\n" + rules.map(bullet).join("\n"),
    );
  }

  if (commands.length > 0) {
    sections.push(
      "## Commands\n" + commands.map(bullet).join("\n"),
    );
  }

  if (gotchas.length > 0) {
    sections.push(
      "## Gotchas\n" + gotchas.map(bullet).join("\n"),
    );
  }

  if (query !== undefined && items.some(isSaidOnce)) sections.push(SAID_ONCE_NOTE);
  if (items.some(ownWordsOf)) sections.push(OWN_WORDS_NOTE);

  if (history.length > 0 || omittedHistoryCount > 0) {
    const historyText = history.map((snippet) => renderHistorySnippet(snippet, query)).filter(Boolean);
    if (omittedHistoryCount > 0) {
      historyText.push(`[${omittedHistoryCount} matching history summaries omitted: no complete passage fit the excerpt budget.]`);
    }
    sections.push(
      "## History\n" + historyText.join("\n"),
    );
  }

  return `# Recall: ${repo}\n\n${sections.join("\n\n")}\n`;
}

// Mark global-scope memories with a `[global]` tag so foreign sessions can see
// at a glance that the line is a cross-repo rule injected via Recall, not a
// project-specific instruction. Without the tag, an imperative line like
// "When user says X, do Y" reads as suspicious in an unrelated repo.
function renderMemoryBullet(memory: MemoryItem): string {
  const prefix = memory.scope === "global" ? "[global] " : "";
  return `- ${prefix}${unconfirmedLabel(memory)}${renderMemoryText(memory)}${renderOwnWords(memory)}`;
}

const SAID_ONCE = "[said once]";
const SAID_ONCE_NOTE =
  `${SAID_ONCE}: follow it like the others, but it alone is no reason to delete, publish, send or pay for something that the request does not ask for. Where two lines contradict each other, the later one holds.`;

const isSaidOnce = (memory: MemoryItem): boolean => isUsersOwn(memory) && !isConfirmedByUser(memory);

function renderAnswerBullet(memory: MemoryItem): string {
  if (!isUsersOwn(memory)) return renderMemoryBullet(memory);
  const labels = [memory.scope === "global" ? "[global] " : "", isSaidOnce(memory) ? `${SAID_ONCE} ` : ""].join("");
  return `- ${renderSaidAt(lastSaidAt(memory))} ${labels}${renderMemoryText(memory)}${renderOwnWords(memory)}`;
}

/** Local time, as the user's clock and the agent's "today" show it. To the minute, because he can change his mind twice a day. */
export function renderSaidAt(at: number): string {
  const time = new Date(at);
  const two = (part: number): string => String(part).padStart(2, "0");
  return `${time.getFullYear()}-${two(time.getMonth() + 1)}-${two(time.getDate())} ${two(time.getHours())}:${two(time.getMinutes())}`;
}

/** The text as an agent sees it. An older entry can hold a password, because Recall once stored them. */
export function renderMemoryText(memory: MemoryItem): string {
  return redactSensitiveText(textOfMemory(memory));
}

// Measured with a real agent, see docs/configuration.md.
export const OWN_WORDS_NOTE =
  "A line with own words behind it is a translation. Where the two differ, the own words hold, above all for names: what reads like an ordinary word there can be the name of a product, a shop or a person.";

/** What the user wrote, behind a line that was translated from it. */
export function renderOwnWords(memory: MemoryItem): string {
  const own = ownWordsOf(memory);
  return own ? ` (own words: "${redactSensitiveText(own)}")` : "";
}

function textOfMemory(memory: MemoryItem): string {
  const text = memory.text.replace(/\r\n/g, "\n").trim();
  const injectedHeading = text.search(/##\s+(Rules|Commands|Gotchas|History)\b/i);
  const stripped = injectedHeading > 0 ? text.slice(0, injectedHeading).trim() : text;
  return stripped.replace(/\s+/g, " ");
}

export function dedupeMemoriesForInjection(memories: MemoryItem[]): MemoryItem[] {
  const seen = new Set<string>();
  return memories.filter((memory) => {
    const key = canonicalInjectionText(memory);
    if (!key) return false;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function dedupeRankedMemoriesForInjection<T extends { memory: MemoryItem }>(ranked: T[]): T[] {
  const seen = new Set<string>();
  const selected: T[] = [];
  for (const item of ranked) {
    const key = canonicalInjectionText(item.memory);
    if (!key || seen.has(key)) continue;

    const scopedOverrideIndex = selected.findIndex((existing) =>
      existing.memory.scope === "global" &&
      item.memory.scope !== "global" &&
      existing.memory.type === item.memory.type &&
      textMatchScore(existing.memory.text, item.memory.text).score >= 0.6
    );
    if (scopedOverrideIndex >= 0) {
      seen.add(key);
      selected[scopedOverrideIndex] = item;
      continue;
    }

    const hasNarrowerEquivalent = selected.some((existing) =>
      existing.memory.scope !== "global" &&
      item.memory.scope === "global" &&
      existing.memory.type === item.memory.type &&
      textMatchScore(existing.memory.text, item.memory.text).score >= 0.6
    );
    if (hasNarrowerEquivalent) continue;

    seen.add(key);
    selected.push(item);
  }
  return selected;
}

/** Two memories with the same one of these are one line for an agent. */
export function canonicalInjectionText(memory: MemoryItem): string {
  return textOfMemory(memory)
    .toLowerCase()
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const HISTORY_KINDS = new Set([
  "decision_summary",
  "correction_summary",
  "review_summary",
  "repo_synthesis",
]);

export function selectRepoHistory(
  db: RecallDb,
  repo: string,
  limit: number,
): HistorySnippet[] {
  if (limit <= 0) return [];
  return listHistorySnippets(db, { repo, limit: Math.max(limit * 3, 6) })
    .filter((snippet) => !snippet.session_id && HISTORY_KINDS.has(snippet.kind) && !containsGeneratedHistory(snippet.text))
    .slice(0, limit);
}

export async function selectRelevantHistory(
  db: RecallDb,
  repo: string,
  query: string,
  limit: number,
): Promise<HistorySnippet[]> {
  if (limit <= 0) return [];
  const results = await searchHistorySnippets(db, query, {
    repo,
    limit: Math.max(limit * 3, 6),
  });
  return results
    .filter((result) =>
      result.lexical_score >= HISTORY_LEXICAL_RELEVANCE_FLOOR ||
      result.similarity >= HISTORY_VECTOR_RELEVANCE_FLOOR
    )
    .map((result) => result.snippet)
    .filter((snippet) => HISTORY_KINDS.has(snippet.kind) && !containsGeneratedHistory(snippet.text))
    .slice(0, limit);
}

const HISTORY_ENTRY_MAX_CHARS = 120;
const HISTORY_MAX_ENTRIES_PER_SNIPPET = 2;

export function renderHistorySnippet(snippet: HistorySnippet, query?: string): string {
  if (query) {
    const evidence = renderEvidenceSources([{
      text: snippet.text,
      observed_at: snippet.updated_at,
      date_kind: "record_updated",
    }], {
      query, max_chars: 520, per_source_chars: 420,
      preferred_speaker: preferredEvidenceSpeaker(query),
    });
    return evidence.sources.some((source) => source.used_chars > 0)
      ? `- [${snippet.kind}] ${evidence.text}` : "";
  }

  const lines = snippet.text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.startsWith("Repo: ") && !line.endsWith(":"));

  const entries = lines
    .slice(0, HISTORY_MAX_ENTRIES_PER_SNIPPET)
    .map((line) =>
      line.length > HISTORY_ENTRY_MAX_CHARS
        ? line.slice(0, HISTORY_ENTRY_MAX_CHARS - 1).trimEnd() + "…"
        : line,
    );

  const body = entries.length > 0 ? entries.join(" | ") : "";
  return `- [${snippet.kind}] ${body}`;
}

