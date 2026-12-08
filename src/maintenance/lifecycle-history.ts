import { eq } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { historySnippets } from "../db/schema.js";
import { detectCorrections } from "../capture/correction.js";
import { isGeneratedCaptureContext } from "../capture/provenance.js";
import {
  createHistorySnippet,
  findHistorySnippetByRepoKind,
  findHistorySnippetBySession,
  listHistorySnippets,
  updateHistorySnippet,
} from "../history/snippets.js";
import { listActivityEvents } from "../models/activity.js";
import { removeHistoryFtsRow, syncHistoryFtsIndex } from "../vector/sqlite-fts-history.js";
import { removeHistoryVecRow } from "../vector/sqlite-vec-history.js";
import { DAY_MS } from "./lifecycle-config.js";

export function rollupSessionHistory(db: RecallDb): number {
  const sessionEnds = listActivityEvents(db, { event_type: "session_end", limit: 500 });
  let createdOrUpdated = 0;

  for (const end of sessionEnds) {
    if (!end.session_id) continue;
    const existing = findHistorySnippetBySession(db, end.session_id, "session_summary");

    const events = listActivityEvents(db, { session_id: end.session_id })
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    if (events.length === 0) continue;

    const repo = end.repo ?? events.find((event) => event.repo)?.repo ?? null;
    const summary = summarizeSessionEvents(events);
    const sourceActivityIds = events.map((event) => event.id);

    if (existing) {
      if (existing.text !== summary) {
        updateHistorySnippet(db, existing.id, {
          text: summary,
          source_activity_ids: sourceActivityIds,
        });
        syncHistoryFtsIndex(db, existing.id);
        createdOrUpdated++;
      }
      continue;
    }

    const id = createHistorySnippet(db, {
      repo,
      session_id: end.session_id,
      kind: "session_summary",
      text: summary,
      source_activity_ids: sourceActivityIds,
    });
    syncHistoryFtsIndex(db, id);
    createdOrUpdated++;
  }

  return createdOrUpdated;
}

export function summarizeHistorySnippets(db: RecallDb): number {
  const sessionSnippets = listHistorySnippets(db, {
    kind: "session_summary",
    limit: 1000,
  });

  const byRepo = new Map<string, typeof sessionSnippets>();
  for (const snippet of sessionSnippets) {
    if (!snippet.repo) continue;
    const bucket = byRepo.get(snippet.repo) ?? [];
    bucket.push(snippet);
    byRepo.set(snippet.repo, bucket);
  }

  let createdOrUpdated = 0;
  for (const [repo, snippets] of byRepo.entries()) {
    const aggregated = aggregateRepoHistory(repo, snippets);
    for (const item of aggregated) {
      if (!item.text) continue;

      const existing = findHistorySnippetByRepoKind(db, repo, item.kind);
      if (existing) {
        if (existing.text !== item.text) {
          updateHistorySnippet(db, existing.id, {
            text: item.text,
            source_activity_ids: item.source_activity_ids,
          });
          syncHistoryFtsIndex(db, existing.id);
          createdOrUpdated++;
        }
        continue;
      }

      const id = createHistorySnippet(db, {
        repo,
        kind: item.kind,
        text: item.text,
        source_activity_ids: item.source_activity_ids,
      });
      syncHistoryFtsIndex(db, id);
      createdOrUpdated++;
    }
  }

  return createdOrUpdated;
}

export function cleanupSessionHistory(
  db: RecallDb,
  retentionDays: number,
): number {
  const cutoff = new Date(Date.now() - (retentionDays * DAY_MS)).toISOString();
  const sessionSnippets = listHistorySnippets(db, {
    kind: "session_summary",
    limit: 1000,
  });

  let deleted = 0;
  for (const snippet of sessionSnippets) {
    if (!snippet.repo) continue;
    if (snippet.created_at >= cutoff) continue;

    const hasRepoSummary =
      findHistorySnippetByRepoKind(db, snippet.repo, "correction_summary") ||
      findHistorySnippetByRepoKind(db, snippet.repo, "decision_summary") ||
      findHistorySnippetByRepoKind(db, snippet.repo, "review_summary") ||
      findHistorySnippetByRepoKind(db, snippet.repo, "compile_summary");
    if (!hasRepoSummary) continue;

    removeHistoryFtsRow(db, snippet.id);
    removeHistoryVecRow(db, snippet.id);
    db.delete(historySnippets)
      .where(eq(historySnippets.id, snippet.id))
      .run();
    deleted++;
  }

  return deleted;
}

function summarizeSessionEvents(
  events: Array<ReturnType<typeof listActivityEvents>[number]>,
) {
  const repo = events.find((event) => event.repo)?.repo ?? "unknown";
  const eventTypes = [...new Set(events.map((event) => event.event_type))];
  const corrections = events
    .filter((event) => event.event_type === "correction")
    .map((event) => String(event.request.text ?? ""))
    .filter((text) => Boolean(text) && !isGeneratedCaptureContext(text));
  const reviews = events
    .filter((event) => event.event_type === "review")
    .map((event) => String(event.request.feedback ?? ""))
    .filter((text) => Boolean(text) && !isGeneratedCaptureContext(text));
  const decisions = extractPromptDecisions(events);
  const compileEvents = events.filter((event) => event.event_type === "compile");

  const lines = [
    `Repo: ${repo}`,
    `Event types: ${eventTypes.join(", ")}`,
  ];

  if (compileEvents.length > 0) {
    const latestCompile = compileEvents.at(-1);
    const included = Array.isArray(latestCompile?.result.included)
      ? latestCompile.result.included.length
      : 0;
    lines.push(`Latest compile included ${included} memories.`);
  }

  if (corrections.length > 0) {
    lines.push(`Corrections: ${corrections.slice(0, 3).join(" | ")}`);
  }

  if (reviews.length > 0) {
    lines.push(`Reviews: ${reviews.slice(0, 3).join(" | ")}`);
  }

  if (decisions.length > 0) {
    lines.push(`Decisions: ${decisions.slice(0, 5).join(" | ")}`);
  }

  return lines.join("\n");
}

function aggregateRepoHistory(
  repo: string,
  snippets: ReturnType<typeof listHistorySnippets>,
): Array<{
  kind: "correction_summary" | "decision_summary" | "review_summary" | "compile_summary";
  text: string;
  source_activity_ids: string[];
}> {
  const corrections = new Map<string, number>();
  const decisions = new Map<string, number>();
  const reviews = new Map<string, number>();
  let compileObservations = 0;
  let compileIncludedTotal = 0;
  const sourceActivityIds = new Set<string>();

  for (const snippet of snippets) {
    for (const id of snippet.source_activity_ids) {
      sourceActivityIds.add(id);
    }

    const lines = snippet.text.split("\n");
    const correctionsLine = lines.find((line) => line.startsWith("Corrections: "));
    if (correctionsLine) {
      for (const item of correctionsLine.replace("Corrections: ", "").split(" | ").filter(Boolean)) {
        corrections.set(item, (corrections.get(item) ?? 0) + 1);
      }
    }

    const reviewsLine = lines.find((line) => line.startsWith("Reviews: "));
    if (reviewsLine) {
      for (const item of reviewsLine.replace("Reviews: ", "").split(" | ").filter(Boolean)) {
        reviews.set(item, (reviews.get(item) ?? 0) + 1);
      }
    }

    const decisionsLine = lines.find((line) => line.startsWith("Decisions: "));
    if (decisionsLine) {
      for (const item of decisionsLine.replace("Decisions: ", "").split(" | ").filter(Boolean)) {
        decisions.set(item, (decisions.get(item) ?? 0) + 1);
      }
    }

    const compileLine = lines.find((line) => line.startsWith("Latest compile included "));
    if (compileLine) {
      compileObservations++;
      const match = compileLine.match(/included (\d+) memories/);
      if (match) compileIncludedTotal += parseInt(match[1], 10);
    }
  }

  return [
    {
      kind: "correction_summary",
      text: renderSummary(repo, "Frequent corrections", corrections),
      source_activity_ids: [...sourceActivityIds],
    },
    {
      kind: "review_summary",
      text: renderSummary(repo, "Frequent review guidance", reviews),
      source_activity_ids: [...sourceActivityIds],
    },
    {
      kind: "decision_summary",
      text: renderSummary(repo, "Frequent user decisions", decisions),
      source_activity_ids: [...sourceActivityIds],
    },
    {
      kind: "compile_summary",
      text: compileObservations > 0
        ? [
            `Repo: ${repo}`,
            `Compile observations: ${compileObservations}`,
            `Average included memories: ${(compileIncludedTotal / compileObservations).toFixed(1)}`,
          ].join("\n")
        : "",
      source_activity_ids: [...sourceActivityIds],
    },
  ];
}

function renderSummary(
  repo: string,
  heading: string,
  counts: Map<string, number>,
) {
  if (counts.size === 0) return "";
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([text, count]) => `- (${count}) ${text}`);

  return [
    `Repo: ${repo}`,
    `${heading}:`,
    ...top,
  ].join("\n");
}

function extractPromptDecisions(
  events: Array<ReturnType<typeof listActivityEvents>[number]>,
): string[] {
  const seen = new Set<string>();
  const decisions: string[] = [];

  for (const event of events) {
    if (event.event_type !== "session_event") continue;
    if (event.request.name !== "prompt_submitted") continue;
    const text = String(event.result.text ?? "").trim();
    if (!text || isGeneratedCaptureContext(text)) continue;

    const durable = detectCorrections(text)
      .filter((match) => match.type === "decision")
      .map((match) => match.text);
    for (const item of durable) {
      addUniqueDecision(seen, decisions, item);
    }

    const directive = extractDurablePromptDirective(text);
    if (directive) {
      addUniqueDecision(seen, decisions, directive);
    }
  }

  return decisions;
}

function addUniqueDecision(seen: Set<string>, decisions: string[], text: string) {
  const normalized = text.toLowerCase().replace(/\s+/g, " ").trim();
  if (!normalized || seen.has(normalized)) return;
  seen.add(normalized);
  decisions.push(text);
}

function extractDurablePromptDirective(text: string): string | null {
  const compact = text
    .replace(/\s+/g, " ")
    .replace(/^[-*]\s+/, "")
    .trim();
  const phaseDirective = /\b(?:do\s+phase|phase\s+\d+)\b/i.test(compact);
  if ((!phaseDirective && compact.length < 14) || compact.length > 240) return null;
  if (!DURABLE_PROMPT_DIRECTIVE.test(compact)) return null;
  if (!DURABLE_PROMPT_DOMAIN.test(compact)) return null;
  if (/^(?:can|could|would|should|why|what|how)\b.*\?$/i.test(compact)) return null;
  return `User direction: ${compact.replace(/[.!?]+$/u, "")}.`;
}

const DURABLE_PROMPT_DIRECTIVE =
  /\b(?:let's|lets|let us|we should|we need to|make|improve|add|change|implement|ship|do phase|phase\s+\d+|production ready|open source|self[- ]healing|self healing)\b/i;

const DURABLE_PROMPT_DOMAIN =
  /\b(?:recall|memory|memories|dedupe|duplicate|question|prompt|capture|history|summary|quality|maintenance|cleanup|doctor|daemon|dispatcher|migration|test|phase|production|open source|self[- ]healing|self healing)\b/i;
