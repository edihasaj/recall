import { and, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import {
  activityEvents,
  historySnippets,
  memories,
} from "../db/schema.js";
import {
  findSemanticDuplicates,
  loadEmbeddingConfigFromEnv,
} from "../embeddings/embeddings.js";
import {
  abandonInvalidOpenTasks,
  abandonOverAttemptTasks,
  applyBacklogCaps,
  DEFAULT_ENQUEUE_CONFIG,
  expireStalePendingTasks,
  insertTaskIdempotent,
  isInvalidTaskRepo,
  sweepExpiredLeases,
} from "./task-queue.js";
import type { EnqueueConfig, EnqueueCounts } from "./task-queue.js";
import type { MaintenanceTaskKind } from "../types.js";
import { isUmpSourceCaptureContext } from "../capture/provenance.js";
import { mergeConflict } from "../capture/merge-guard.js";
import type { MemoryItem } from "../types.js";

// --- Producers ---

// LLM-primary capture enqueue: when a provider is configured, the prompt
// hook hands the raw user prompt to the LLM for extraction instead of the
// regex extractor. The LLM returns zero or more rules; the applier creates
// candidate memories from them. Idempotent on (kind, target_key) so a
// retried hook doesn't double-enqueue.
export function enqueueExtractRulesFromPrompt(
  db: RecallDb,
  payload: {
    prompt_id: string;
    raw_prompt: string;
    repo: string | null;
    path: string | null;
    agent: string | null;
    session_id: string;
    prev_assistant_turn?: string | null;
    recent_tool_calls?: unknown;
    affects?: string | null;
    reported_by_agent?: boolean;
    queued_for?: "own";
    /** Nothing in it lasts. It is only asked which words are secrets. */
    only_secrets?: true;
  },
): string | null {
  return insertTaskIdempotent(db, {
    kind: "extract_rules_from_prompt",
    target: payload.prompt_id,
    repo: payload.repo,
    payload: {
      prompt_id: payload.prompt_id,
      raw_prompt: payload.raw_prompt,
      repo: payload.repo,
      path: payload.path,
      agent: payload.agent,
      session_id: payload.session_id,
      prev_assistant_turn: payload.prev_assistant_turn ?? null,
      recent_tool_calls: payload.recent_tool_calls ?? null,
      affects: payload.affects ?? null,
      reported_by_agent: payload.reported_by_agent === true,
      ...(payload.queued_for ? { queued_for: payload.queued_for } : {}),
      ...(payload.only_secrets ? { only_secrets: true } : {}),
    },
  });
}

// Inline enqueue used by capture: every newly-created candidate gets a
// verify_capture task so the LLM (when configured) can second-guess the
// heuristics before the candidate accumulates evidence.
export function enqueueVerifyCapture(
  db: RecallDb,
  memory: { id: string; text: string; scope: string; path_scope: string | null; repo: string | null; capture_context: unknown },
): string | null {
  return insertTaskIdempotent(db, {
    kind: "verify_capture",
    target: memory.id,
    repo: memory.repo,
    payload: {
      memory_id: memory.id,
      text: memory.text,
      inferred_scope: memory.scope,
      inferred_path_scope: memory.path_scope,
      repo: memory.repo,
      capture_context: memory.capture_context ?? null,
    },
  });
}

export function produceRefineCandidateTasks(
  db: RecallDb,
  config: Pick<EnqueueConfig, "refine_min_repetition">,
): number {
  const candidates = db.select().from(memories)
    .where(and(
      eq(memories.status, "candidate"),
      or(eq(memories.scope, "repo"), isNull(memories.path_scope)),
    ))
    .all();

  let enqueued = 0;
  for (const row of candidates) {
    // Refining keeps only durable rules; a fact said twice is not one.
    if (row.type === "decision") continue;
    if (row.repetition_count < config.refine_min_repetition) continue;
    if (!row.repo) continue;

    const id = insertTaskIdempotent(db, {
      kind: "refine_candidate",
      target: row.id,
      repo: row.repo,
      payload: {
        memory_id: row.id,
        text: row.text,
        current_scope: row.scope,
        current_path_scope: row.path_scope,
        repo: row.repo,
        capture_context: row.capture_context ?? null,
        repetition_count: row.repetition_count,
      },
    });
    if (id) enqueued += 1;
  }
  return enqueued;
}

export function produceSummarizeHistoryTasks(
  db: RecallDb,
  config: Pick<EnqueueConfig, "summary_max_age_days">,
): number {
  const cutoff = new Date(Date.now() - config.summary_max_age_days * 86_400_000).toISOString();

  const snippets = db.select().from(historySnippets)
    .where(sql`${historySnippets.created_at} >= ${cutoff}`)
    .all();

  let enqueued = 0;
  for (const snippet of snippets) {
    if (!snippetHasMeaningfulContent(snippet.text)) continue;
    if (isInvalidTaskRepo(snippet.repo ?? null)) continue;
    const id = insertTaskIdempotent(db, {
      kind: "summarize_history",
      target: snippet.id,
      repo: snippet.repo ?? null,
      payload: {
        snippet_id: snippet.id,
        kind: snippet.kind,
        repo: snippet.repo,
        session_id: snippet.session_id,
        current_text: snippet.text,
        source_activity_ids: snippet.source_activity_ids,
      },
    });
    if (id) enqueued += 1;
  }
  return enqueued;
}

// A deterministic summary of "Repo: X\nEvent types: Y" with no corrections,
// reviews, or compile markers has nothing an LLM can usefully tighten.
// Skip enqueueing — otherwise the dispatcher burns tokens to rewrite the
// same content into a near-identical paraphrase. See
// src/maintenance/lifecycle.ts::summarizeSessionEvents for the markers.
export function snippetHasMeaningfulContent(text: string): boolean {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  return lines.some((line) =>
    line.startsWith("Corrections:") ||
    line.startsWith("Reviews:") ||
    line.startsWith("Latest compile included") ||
    line.startsWith("Prompts:"),
  );
}

export async function produceMergeDuplicateTasks(
  db: RecallDb,
  config: Pick<EnqueueConfig, "merge_similarity_threshold">,
): Promise<number> {
  const embeddingConfig = loadEmbeddingConfigFromEnv();
  if (!embeddingConfig) return 0;

  // Seed from both active and candidate memories. The original implementation
  // only seeded from active rows, which meant N-way candidate clusters (e.g. the
  // same "react project (no next.js)" rule captured once per repo) accumulated
  // forever and the merger never had a chance to collapse them before
  // promotion. findSemanticDuplicates() already excludes rejected rows.
  const seedMemories = db.select().from(memories)
    .where(inArray(memories.status, ["active", "candidate"]))
    .all();

  const visited = new Set<string>();
  let enqueued = 0;

  for (const mem of seedMemories) {
    if (visited.has(mem.id)) continue;
    if (!mem.repo) continue;
    // A UMP source record is a protocol assertion whose duplicates are
    // intentional (same text, distinct validity windows). It never joins a
    // merge cluster: rejecting it would read as a UMP tombstone, and editing
    // it would rewrite the stored protocol record. Peers are filtered below.
    if (isUmpSourceCaptureContext(mem.capture_context)) continue;

    // Commands often differ only in punctuation/backticks ("test: vitest run"
    // vs "test: `vitest run`"), so cosine similarity at the default 0.9 misses
    // them. Lower the bar to 0.85 for commands; rules stay strict.
    const threshold = mem.type === "command"
      ? Math.min(config.merge_similarity_threshold, 0.85)
      : config.merge_similarity_threshold;

    const duplicates = await findSemanticDuplicates(
      db,
      mem.text,
      embeddingConfig,
      threshold,
      { repo: mem.repo, type: mem.type, limit: 10 },
    );

    // Strip the memory itself from the duplicate list.
    const peers = duplicates.filter((d) => d.id !== mem.id);
    if (peers.length === 0) continue;

    const peerRows = db.select().from(memories)
      .where(inArray(memories.id, peers.map((p) => p.id)))
      .all()
      .filter((row) => !isUmpSourceCaptureContext(row.capture_context))
      // What is plainly different needs no question.
      .filter((row) => !mergeConflict(mem as unknown as MemoryItem, row.text));
    if (peerRows.length === 0) continue;

    // Whoever of them comes first asks for all, and then they count as seen.
    const cluster = [mem.id, ...peerRows.map((r) => r.id)].sort();
    const clusterRows = db.select().from(memories)
      .where(inArray(memories.id, cluster))
      .all();

    const candidates = clusterRows.map((row) => ({
      id: row.id,
      text: row.text,
      scope: row.scope,
      path_scope: row.path_scope,
      confidence: row.confidence,
    }));

    const id = insertTaskIdempotent(db, {
      kind: "merge_duplicates",
      // All of them, so that a new one that says the same is a new question. Some may have been kept apart before.
      target: cluster.join(","),
      repo: mem.repo,
      payload: {
        repo: mem.repo,
        type: mem.type,
        candidates,
      },
    });
    if (id) enqueued += 1;
    for (const memberId of cluster) visited.add(memberId);
  }

  return enqueued;
}

export function produceSummarizeSessionTasks(
  db: RecallDb,
  config: Pick<EnqueueConfig, "session_min_activity_events" | "summary_max_age_days">,
): number {
  const cutoff = new Date(Date.now() - config.summary_max_age_days * 86_400_000).toISOString();

  const sessionEnds = db.select().from(activityEvents)
    .where(and(
      eq(activityEvents.event_type, "session_end"),
      gt(activityEvents.created_at, cutoff),
    ))
    .orderBy(desc(activityEvents.created_at))
    .all();

  let enqueued = 0;
  for (const end of sessionEnds) {
    if (!end.session_id) continue;

    // The list is given in every session, so its deliveries say nothing
    // about how much happened in this one.
    const events = db.select().from(activityEvents)
      .where(eq(activityEvents.session_id, end.session_id))
      .all()
      .filter((event) => (event.request as { name?: unknown } | null)?.name !== "session_list_delivered");
    if (events.length < config.session_min_activity_events) continue;

    const existing = db.select().from(historySnippets)
      .where(and(
        eq(historySnippets.session_id, end.session_id),
        eq(historySnippets.kind, "session_summary"),
      ))
      .get();
    if (existing) continue;

    const repo = end.repo ?? events.find((e) => e.repo)?.repo ?? null;
    if (isInvalidTaskRepo(repo)) continue;
    const eventTypes = [...new Set(events.map((e) => e.event_type))];

    const id = insertTaskIdempotent(db, {
      kind: "summarize_session",
      target: end.session_id,
      repo,
      payload: {
        session_id: end.session_id,
        repo,
        event_count: events.length,
        event_types: eventTypes,
        source_activity_ids: events.map((e) => e.id),
      },
    });
    if (id) enqueued += 1;
  }

  return enqueued;
}

export function produceSynthesizeRepoTasks(
  db: RecallDb,
  config: Pick<EnqueueConfig, "repo_synthesis_min_memories" | "repo_synthesis_refresh_days">,
): number {
  const rows = db.select({
    repo: memories.repo,
    count: sql<number>`count(*)`.as("count"),
  })
    .from(memories)
    .where(eq(memories.status, "active"))
    .groupBy(memories.repo)
    .all();

  const cutoff = new Date(Date.now() - config.repo_synthesis_refresh_days * 86_400_000).toISOString();
  let enqueued = 0;

  for (const { repo, count } of rows) {
    if (!repo) continue;
    if (count < config.repo_synthesis_min_memories) continue;

    const recent = db.select().from(historySnippets)
      .where(and(
        eq(historySnippets.repo, repo),
        eq(historySnippets.kind, "repo_synthesis"),
        gt(historySnippets.updated_at, cutoff),
      ))
      .get();
    if (recent) continue;

    const topMemories = db.select().from(memories)
      .where(and(
        eq(memories.repo, repo),
        eq(memories.status, "active"),
      ))
      .orderBy(desc(memories.confidence))
      .limit(20)
      .all()
      .map((row) => ({
        id: row.id,
        text: row.text,
        type: row.type,
        scope: row.scope,
        confidence: row.confidence,
      }));

    const id = insertTaskIdempotent(db, {
      kind: "synthesize_repo",
      target: repo,
      repo,
      payload: {
        repo,
        memory_count: count,
        top_memories: topMemories,
      },
    });
    if (id) enqueued += 1;
  }

  return enqueued;
}

/**
 * Queue a note for live memories that have none: what each memory affects, in
 * the words a later request would use. Most-used and most-confident first, at
 * most `max_per_kind` per run, so a large backlog fills in over several runs.
 */
export function produceNoteMemoryTasks(
  db: RecallDb,
  config: Pick<EnqueueConfig, "max_per_kind">,
): number {
  const rows = db.select().from(memories)
    .where(and(
      inArray(memories.status, ["active", "candidate"]),
      isNull(memories.note),
    ))
    .orderBy(desc(memories.injection_count), desc(memories.confidence))
    .limit(config.max_per_kind)
    .all();

  let enqueued = 0;
  for (const row of rows) {
    const id = insertTaskIdempotent(db, {
      kind: "note_memory",
      target: row.id,
      repo: row.repo,
      payload: {
        memory_id: row.id,
        text: row.text,
        type: row.type,
        scope: row.scope,
        repo: row.repo,
        // Agents claiming over MCP see only the payload, so it says what to return.
        instructions: NOTE_MEMORY_INSTRUCTIONS,
        expected_result: { affects: "string, or null if it affects nothing a later request would name" },
      },
    });
    if (id) enqueued += 1;
  }
  return enqueued;
}

export const NOTE_MEMORY_INSTRUCTIONS =
  "Write what this memory should change later: the tasks, tools, commands, files, services or choices it "
  + "affects, in the words a future request would use, including links not obvious from its wording and "
  + "other names for the same things (environment aliases such as preprod for staging, abbreviations, "
  + "everyday phrasings such as 'hammer it with traffic' for a load test). "
  + "For 'Never point load tests at staging, it has no read replicas': 'load tests, benchmarks, stress tests, "
  + "heavy read queries, reporting jobs, connection pool sizing'. One or two lines, comma-separated, in English.";

// --- Orchestrator ---

export async function enqueueMaintenanceTasks(
  db: RecallDb,
  config: EnqueueConfig = DEFAULT_ENQUEUE_CONFIG,
): Promise<EnqueueCounts> {
  const expired = sweepExpiredLeases(db);
  abandonOverAttemptTasks(db);
  // Tasks older than 2x the summary window are almost certainly stuck because
  // no LLM provider is configured. Abandon them so the queue stays interpretable.
  const expiredPending = expireStalePendingTasks(db, config.summary_max_age_days * 2);
  const invalid = abandonInvalidOpenTasks(db);

  const counts: Partial<Record<MaintenanceTaskKind, number>> = {};
  counts.refine_candidate = produceRefineCandidateTasks(db, config);
  counts.summarize_history = produceSummarizeHistoryTasks(db, config);
  counts.summarize_session = produceSummarizeSessionTasks(db, config);
  counts.synthesize_repo = produceSynthesizeRepoTasks(db, config);
  counts.merge_duplicates = await produceMergeDuplicateTasks(db, config);
  counts.note_memory = produceNoteMemoryTasks(db, config);

  const dropped = applyBacklogCaps(db, config);

  const total = Object.values(counts).reduce((sum, n) => sum + (n ?? 0), 0);

  return {
    tasks_enqueued: total,
    per_kind: counts,
    expired_leases_swept: expired,
    dropped_over_cap: dropped,
    expired_pending_tasks: expiredPending,
    invalid_tasks_abandoned: invalid,
  };
}
