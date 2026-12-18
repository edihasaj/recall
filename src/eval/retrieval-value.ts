import { and, desc, eq, getTableColumns, gte, inArray, or } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { memories, memoryValueEvents } from "../db/schema.js";
import { getMemory } from "../models/memory.js";
import { retrievalMatchScore } from "../text/match.js";
import type { RetrievalEvalFile as RetrievalEvalFileType } from "../types.js";
import { runRetrievalEval } from "./retrieval-run.js";
import type { RetrievalEvalProvider, ValueRetrievalEvalReport } from "./retrieval-types.js";

export async function runValueRetrievalEval(
  db: RecallDb,
  options: {
    sinceIso?: string;
    repo?: string;
    limit?: number;
    providers?: RetrievalEvalProvider[];
  } = {},
): Promise<ValueRetrievalEvalReport> {
  const since = options.sinceIso ?? new Date(Date.now() - 14 * 86_400_000).toISOString();
  const caseLimit = options.limit ?? 50;
  const conditions = [
    gte(memoryValueEvents.created_at, since),
    inArray(memoryValueEvents.event_type, ["retrieval_miss", "used"]),
    eq(memories.auto_inject, true),
    or(
      and(
        eq(memoryValueEvents.event_type, "retrieval_miss"),
        inArray(memories.status, ["active", "candidate"]),
      ),
      and(
        eq(memoryValueEvents.event_type, "used"),
        eq(memories.status, "active"),
      ),
    )!,
  ];
  if (options.repo) conditions.push(eq(memoryValueEvents.repo, options.repo));

  const rows = db.select({ ...getTableColumns(memoryValueEvents) })
    .from(memoryValueEvents)
    .innerJoin(memories, eq(memoryValueEvents.memory_id, memories.id))
    .where(and(...conditions))
    .orderBy(desc(memoryValueEvents.created_at))
    // Filtering happens below because eligibility depends on the current
    // memory state. Scan past rejected/stale historical events so `--limit`
    // means useful eval cases, not raw rows encountered.
    .limit(Math.max(caseLimit * 10, 500))
    .all();

  let skippedEvents = 0;
  const sourceEvents = { retrieval_miss: 0, used: 0 };
  const cases: RetrievalEvalFileType["cases"] = [];
  for (const row of rows) {
    if (cases.length >= caseLimit) break;
    if (row.event_type === "retrieval_miss") sourceEvents.retrieval_miss += 1;
    if (row.event_type === "used") sourceEvents.used += 1;

    const memory = row.memory_id ? getMemory(db, row.memory_id) : null;
    if (!memory) {
      skippedEvents += 1;
      continue;
    }
    const includeCandidates = row.event_type === "retrieval_miss";
    const currentlyRetrievable =
      memory.auto_inject &&
      (memory.status === "active" ||
        (includeCandidates && memory.status === "candidate"));
    if (!currentlyRetrievable) {
      skippedEvents += 1;
      continue;
    }
    const evidence = normalizeEvidence(row.evidence);
    const queryText = row.event_type === "retrieval_miss"
      // A miss means a repeated correction named the expected memory. Replaying
      // the whole prompt (often thousands of unrelated characters) measured
      // prompt length, not retrieval quality.
      ? firstNonEmpty(evidence.correction_text, evidence.query_text)
      : firstNonEmpty(evidence.completion_excerpt, evidence.context);
    if (!queryText) {
      skippedEvents += 1;
      continue;
    }
    if (
      row.event_type === "used" &&
      retrievalMatchScore(queryText, memory.text).score < 0.45 &&
      !(typeof evidence.semantic_similarity === "number" &&
        evidence.semantic_similarity >= 0.78)
    ) {
      skippedEvents += 1;
      continue;
    }
    const repo = memory.repo ?? row.repo;
    if (!repo) {
      skippedEvents += 1;
      continue;
    }

    cases.push({
      name: `${row.event_type}:${row.id.slice(0, 8)}`,
      repo,
      path: typeof evidence.prompt_path === "string" ? evidence.prompt_path : undefined,
      query_text: queryText,
      include_candidates: includeCandidates,
      max_lines: 3,
      max_commands: 2,
      max_gotchas: 2,
      token_budget: 500,
      expected_all_texts: [],
      expected_any_texts: [memory.text],
      forbidden_texts: [],
    });
  }

  const retrieval = await runRetrievalEval(db, { cases }, { providers: options.providers });
  return {
    since,
    repo: options.repo ?? null,
    generated_cases: cases.length,
    skipped_events: skippedEvents,
    source_events: sourceEvents,
    retrieval,
  };
}

function normalizeEvidence(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {};
    } catch {
      return {};
    }
  }
  return typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function firstNonEmpty(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}
