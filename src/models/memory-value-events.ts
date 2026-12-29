import { and, eq, gte, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import { memories, memoryInjections, memoryValueEvents } from "../db/schema.js";
import { toKeep } from "../security/named-secrets.js";
import type { ActivitySource, FeedbackOutcome } from "../types.js";
import { getMemory } from "./memory.js";

export type MemoryValueEventType =
  | "injected"
  | "used"
  | FeedbackOutcome
  | "retrieval_miss";

export interface MemoryValueEvidence {
  context?: string;
  query_text?: string;
  correction_text?: string;
  completion_excerpt?: string;
  explicit_memory_ids?: string[];
  prompt_path?: string;
  reason?: string;
  semantic_similarity?: number;
  matched_memory_text?: string;
  injected_memory_ids?: string[];
  pack_tokens_estimate?: number;
}

export interface RecordMemoryValueEventInput {
  memory_id?: string | null;
  injection_id?: string | null;
  feedback_id?: string | null;
  session_id: string;
  repo?: string | null;
  event_type: MemoryValueEventType;
  source: ActivitySource;
  injected_tokens_estimate?: number;
  saved_tokens_estimate?: number;
  evidence?: MemoryValueEvidence;
  created_at?: string;
}

export function estimateTokens(text: string | null | undefined): number {
  const trimmed = text?.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

export function recordMemoryValueEvent(
  db: RecallDb,
  input: RecordMemoryValueEventInput,
): string {
  const id = randomUUID();
  db.insert(memoryValueEvents)
    .values({
      id,
      memory_id: input.memory_id ?? null,
      injection_id: input.injection_id ?? null,
      feedback_id: input.feedback_id ?? null,
      session_id: input.session_id,
      repo: input.repo ?? null,
      event_type: input.event_type,
      source: input.source,
      injected_tokens_estimate: Math.max(0, Math.round(input.injected_tokens_estimate ?? 0)),
      saved_tokens_estimate: Math.max(0, Math.round(input.saved_tokens_estimate ?? 0)),
      evidence: toKeep(input.session_id, input.evidence ?? {}) as any,
      created_at: input.created_at ?? new Date().toISOString(),
    })
    .run();
  return id;
}

export interface MemoryValueBackfillReport {
  scanned_injections: number;
  inserted_injected: number;
  inserted_outcomes: number;
  skipped_existing: number;
  dry_run: boolean;
}

export function backfillMemoryValueEvents(
  db: RecallDb,
  opts: { sinceIso?: string; dryRun?: boolean } = {},
): MemoryValueBackfillReport {
  const rows = db.select({
    id: memoryInjections.id,
    memory_id: memoryInjections.memory_id,
    session_id: memoryInjections.session_id,
    repo: memoryInjections.repo,
    injected_at: memoryInjections.injected_at,
    outcome: memoryInjections.outcome,
    outcome_at: memoryInjections.outcome_at,
    text: memories.text,
  })
    .from(memoryInjections)
    .leftJoin(memories, eq(memoryInjections.memory_id, memories.id))
    .where(opts.sinceIso ? gte(memoryInjections.injected_at, opts.sinceIso) : undefined)
    .all();

  const existingInjected = new Set(
    db.select({ injection_id: memoryValueEvents.injection_id })
      .from(memoryValueEvents)
      .where(eq(memoryValueEvents.event_type, "injected"))
      .all()
      .map((row) => row.injection_id)
      .filter((id): id is string => Boolean(id)),
  );

  const existingOutcomes = new Set(
    db.select({
      injection_id: memoryValueEvents.injection_id,
      event_type: memoryValueEvents.event_type,
    })
      .from(memoryValueEvents)
      .where(inArray(memoryValueEvents.event_type, ["followed", "overridden", "ignored", "contradicted"]))
      .all()
      .filter((row) => row.injection_id)
      .map((row) => `${row.injection_id}:${row.event_type}`),
  );

  const report: MemoryValueBackfillReport = {
    scanned_injections: rows.length,
    inserted_injected: 0,
    inserted_outcomes: 0,
    skipped_existing: 0,
    dry_run: opts.dryRun !== false,
  };

  for (const row of rows) {
    if (existingInjected.has(row.id)) {
      report.skipped_existing += 1;
    } else {
      report.inserted_injected += 1;
      if (!report.dry_run) {
        recordMemoryValueEvent(db, {
          memory_id: row.memory_id,
          injection_id: row.id,
          session_id: row.session_id,
          repo: row.repo,
          event_type: "injected",
          source: "system",
          injected_tokens_estimate: estimateTokens(row.text),
          evidence: {
            matched_memory_text: row.text ?? undefined,
            reason: "backfilled from memory_injections",
          },
          created_at: row.injected_at,
        });
      }
    }

    if (!row.outcome) continue;
    const outcomeKey = `${row.id}:${row.outcome}`;
    if (existingOutcomes.has(outcomeKey)) {
      report.skipped_existing += 1;
      continue;
    }

    report.inserted_outcomes += 1;
    if (!report.dry_run) {
      recordMemoryValueEvent(db, {
        memory_id: row.memory_id,
        injection_id: row.id,
        session_id: row.session_id,
        repo: row.repo,
        event_type: row.outcome,
        source: "system",
        saved_tokens_estimate: row.outcome === "followed" ? estimateTokens(row.text) : 0,
        evidence: {
          matched_memory_text: row.text ?? undefined,
          reason: "backfilled from memory_injections outcome",
        },
        created_at: row.outcome_at ?? row.injected_at,
      });
    }
  }

  return report;
}

export function formatMemoryValueBackfillReport(report: MemoryValueBackfillReport): string {
  const lines = [
    "# Memory Value Backfill",
    "",
    `Mode:              ${report.dry_run ? "dry-run" : "applied"}`,
    `Scanned injects:   ${report.scanned_injections}`,
    `Inserted injected: ${report.inserted_injected}`,
    `Inserted outcomes: ${report.inserted_outcomes}`,
    `Skipped existing:  ${report.skipped_existing}`,
  ];
  return lines.join("\n");
}

export function recordInjectionValueEvents(
  db: RecallDb,
  input: {
    memory_ids: readonly string[];
    session_id?: string;
    repo?: string | null;
    pack_tokens_estimate?: number;
    source?: ActivitySource;
  },
): number {
  if (!input.session_id || input.memory_ids.length === 0) return 0;

  const rows = db.select({
    id: memoryInjections.id,
    memory_id: memoryInjections.memory_id,
  })
    .from(memoryInjections)
    .where(and(
      eq(memoryInjections.session_id, input.session_id),
      inArray(memoryInjections.memory_id, [...input.memory_ids]),
    ))
    .all();

  const existingValueRows = db.select({
    injection_id: memoryValueEvents.injection_id,
  })
    .from(memoryValueEvents)
    .where(and(
      eq(memoryValueEvents.session_id, input.session_id),
      eq(memoryValueEvents.event_type, "injected"),
    ))
    .all();
  const seen = new Set(existingValueRows.map((row) => row.injection_id).filter(Boolean));

  let recorded = 0;
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    const memory = getMemory(db, row.memory_id);
    recordMemoryValueEvent(db, {
      memory_id: row.memory_id,
      injection_id: row.id,
      session_id: input.session_id,
      repo: input.repo ?? memory?.repo ?? null,
      event_type: "injected",
      source: input.source ?? "system",
      injected_tokens_estimate: estimateTokens(memory?.text),
      evidence: {
        matched_memory_text: memory?.text,
        pack_tokens_estimate: input.pack_tokens_estimate,
      },
    });
    recorded += 1;
  }
  return recorded;
}

export function recordOutcomeValueEvent(
  db: RecallDb,
  input: {
    memory_id: string;
    session_id: string;
    injected: boolean;
    outcome: FeedbackOutcome;
    feedback_id: string;
    context?: string;
    source: ActivitySource;
  },
): string {
  const memory = getMemory(db, input.memory_id);
  const injection = input.injected
    ? db.select().from(memoryInjections)
        .where(and(
          eq(memoryInjections.memory_id, input.memory_id),
          eq(memoryInjections.session_id, input.session_id),
        ))
        .get()
    : undefined;

  const savedTokens = input.outcome === "followed"
    ? estimateTokens(memory?.text)
    : 0;

  return recordMemoryValueEvent(db, {
    memory_id: input.memory_id,
    injection_id: injection?.id ?? null,
    feedback_id: input.feedback_id,
    session_id: input.session_id,
    repo: memory?.repo ?? injection?.repo ?? null,
    event_type: input.outcome,
    source: input.source,
    injected_tokens_estimate: 0,
    saved_tokens_estimate: savedTokens,
    evidence: {
      context: input.context,
      matched_memory_text: memory?.text,
    },
  });
}
