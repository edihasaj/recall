import { and, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import {
  feedbackEvents,
  maintenanceCleanupLog,
  memories,
  memoryInjections,
} from "../db/schema.js";
import { appendEvidence, getMemory } from "../models/memory.js";
import { hasNonDurableProvenance, isUmpSourceCaptureContext, isUserWritten, isUsersOwn } from "../capture/provenance.js";
import { isFinishedWorkCaptureContext } from "../models/finished-work.js";
import { recordAuditWithSnapshot } from "../audit/trail.js";
import { DEFAULT_ACTOR, type DedupeExactPlan } from "./cleanup-types.js";

// --- dedupeExact ----------------------------------------------------------

export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[\s.;:,!?`]+$/g, "")
    .trim();
}

function scopeKey(row: { type: string; scope: string; repo: string | null; path_scope: string | null; norm: string }) {
  return [row.type, row.scope, row.repo ?? "", row.path_scope ?? "", row.norm].join("\u0000");
}

export function planDedupeExact(db: RecallDb): DedupeExactPlan[] {
  // Look at active + candidate; rejected rows stay rejected.
  const rows = db.select({
    id: memories.id,
    type: memories.type,
    text: memories.text,
    scope: memories.scope,
    repo: memories.repo,
    path_scope: memories.path_scope,
    status: memories.status,
    injection_count: memories.injection_count,
    confidence: memories.confidence,
    created_at: memories.created_at,
    capture_context: memories.capture_context,
  })
    .from(memories)
    .where(inArray(memories.status, ["active", "candidate"]))
    .all()
    // A UMP source record is a protocol assertion, and identical text with
    // distinct validity windows is intentional (see src/ump/backend.ts). It
    // never takes part in ordinary text dedupe, as survivor or loser: a
    // rejected UMP row reads as tombstoned to UMP clients and is then deleted
    // by retention. Ordinary duplicates still merge among themselves.
    .filter((row) => !isUmpSourceCaptureContext(row.capture_context) && !isFinishedWorkCaptureContext(row.capture_context));

  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const norm = normalizeText(row.text);
    if (!norm) continue;
    const key = scopeKey({ ...row, norm });
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  const plans: DedupeExactPlan[] = [];
  for (const [key, list] of groups) {
    if (list.length < 2) continue;
    // Prefer active over candidate, then highest injection_count, then highest
    // confidence, then earliest created_at (stable choice).
    const sorted = [...list].sort((a, b) => {
      const statusRank = (s: string) => (s === "active" ? 0 : 1);
      const dStatus = statusRank(a.status) - statusRank(b.status);
      if (dStatus !== 0) return dStatus;
      if (a.injection_count !== b.injection_count) return b.injection_count - a.injection_count;
      if (a.confidence !== b.confidence) return b.confidence - a.confidence;
      return a.created_at.localeCompare(b.created_at);
    });
    const winner = sorted[0];
    const losers = sorted.slice(1);
    // A survivor with non-durable provenance is never injected, and one that
    // only an agent reported does not stand on the list of a session. Merging
    // the user's copy into it would silently retire what the user stated or
    // confirmed, so such a group is left as it is.
    if (wouldDiscardUsersCopy(db, winner.id, losers.map((l) => l.id))) continue;
    const total = list.reduce((acc, r) => acc + r.injection_count, 0);
    plans.push({
      kind: "dedupe_exact_merge",
      winner_id: winner.id,
      winner_text: winner.text,
      loser_ids: losers.map((l) => l.id),
      scope_key: key,
      total_injection_count: total,
    });
  }
  return plans;
}

export function wouldDiscardUsersCopy(db: RecallDb, winnerId: string, loserIds: string[]): boolean {
  const winner = getMemory(db, winnerId);
  if (!winner) return false;
  const losers = loserIds.flatMap((id) => getMemory(db, id) ?? []);
  return (hasNonDurableProvenance(winner) && losers.some((loser) => !hasNonDurableProvenance(loser)))
    || (!isUsersOwn(winner) && losers.some(isUsersOwn));
}

export function applyDedupeExact(db: RecallDb, runId: string, plan: DedupeExactPlan) {
  const winner = getMemory(db, plan.winner_id);
  if (!winner) return;

  const losers = plan.loser_ids
    .map((id) => getMemory(db, id))
    .filter((m): m is NonNullable<typeof m> => m != null);

  if (losers.length === 0) return;

  const sumCounts = losers.reduce(
    (acc, l) => ({
      injection: acc.injection + l.injection_count,
      override: acc.override + l.override_count,
      repetition: acc.repetition + l.repetition_count,
    }),
    { injection: 0, override: 0, repetition: 0 },
  );

  const now = new Date().toISOString();

  // Move feedback_events + memory_injections from losers to winner. The
  // memory_injections table has a (memory_id, session_id) unique constraint,
  // so we re-point only when the winner doesn't already have a row for the
  // same session.
  for (const loser of losers) {
    // Re-point feedback_events (no unique constraint).
    db.update(feedbackEvents)
      .set({ memory_id: winner.id })
      .where(eq(feedbackEvents.memory_id, loser.id))
      .run();

    // For memory_injections: move rows whose session has no winner row yet,
    // then drop the rest (the winner already represents that session).
    const loserInj = db.select().from(memoryInjections)
      .where(eq(memoryInjections.memory_id, loser.id))
      .all();
    for (const inj of loserInj) {
      const collision = db.select({ id: memoryInjections.id }).from(memoryInjections)
        .where(and(eq(memoryInjections.memory_id, winner.id), eq(memoryInjections.session_id, inj.session_id)))
        .get();
      if (collision) {
        db.delete(memoryInjections).where(eq(memoryInjections.id, inj.id)).run();
      } else {
        db.update(memoryInjections)
          .set({ memory_id: winner.id })
          .where(eq(memoryInjections.id, inj.id))
          .run();
      }
    }
  }

  // Bump winner counters with the merged sums.
  db.update(memories)
    .set({
      injection_count: winner.injection_count + sumCounts.injection,
      override_count: winner.override_count + sumCounts.override,
      repetition_count: winner.repetition_count + sumCounts.repetition,
      updated_at: now,
    })
    .where(eq(memories.id, winner.id))
    .run();

  // The words are the same, so when the user said the others he said this one.
  for (const entry of losers.flatMap(({ evidence }) => evidence.filter(isUserWritten))) appendEvidence(db, winner.id, entry);

  // Reject losers, supersedes=winner.
  for (const loser of losers) {
    db.update(memories)
      .set({ status: "rejected", supersedes: winner.id, dedupe_key: null, updated_at: now })
      .where(eq(memories.id, loser.id))
      .run();

    const after = getMemory(db, loser.id);
    recordAuditWithSnapshot(
      db,
      loser.id,
      "rejected",
      DEFAULT_ACTOR,
      `dedupe_exact:merged_into:${winner.id}:run:${runId}`,
      loser,
      after ?? null,
    );

    db.insert(maintenanceCleanupLog).values({
      id: randomUUID(),
      run_id: runId,
      action: "dedupe_exact_merge",
      memory_id: loser.id,
      related_memory_id: winner.id,
      before_snapshot: loser as unknown as any,
      after_snapshot: after as unknown as any,
      details: { scope_key: plan.scope_key, transferred_injection_count: loser.injection_count } as any,
      reverted: false,
      reverted_at: null,
      created_at: now,
    }).run();
  }
}
