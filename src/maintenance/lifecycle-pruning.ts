import { eq, lt } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { activityEvents, feedbackEvents, hookCalls, implicitSignals, memories } from "../db/schema.js";
import { recordAuditWithSnapshot } from "../audit/trail.js";
import { queueMemoryEmbeddingSync } from "../embeddings/embeddings.js";
import { getMemory, promoteMemory, queryMemories, rejectMemory, statusFromConfidence } from "../models/memory.js";
import { getRepoQualityProfile } from "../repo/quality.js";
import { evaluateScannedMemory } from "../scanner/signal.js";
import { DAY_MS } from "./lifecycle-config.js";

export function promoteRepetitionCandidates(db: RecallDb): number {
  const candidates = queryMemories(db, { status: "candidate" });
  let promoted = 0;

  for (const candidate of candidates) {
    if (!candidate.repo) continue;
    if (candidate.scope === "session") continue;
    const profile = getRepoQualityProfile(db, candidate.repo);
    if (candidate.repetition_count < profile.repeat_sessions_required) continue;

    const before = getMemory(db, candidate.id);
    if (!before || before.status !== "candidate") continue;
    const ok = promoteMemory(db, candidate.id, "repeat_correction");
    if (!ok) continue;
    const after = getMemory(db, candidate.id);
    recordAuditWithSnapshot(
      db,
      candidate.id,
      "promoted",
      "system",
      `repetition:${candidate.repetition_count}`,
      before,
      after ?? null,
    );
    promoted += 1;
  }

  return promoted;
}

export function reconcileScannedMemories(db: RecallDb): {
  normalized: number;
  demoted: number;
  rejected: number;
} {
  const scanned = queryMemories(db, {})
    .filter((memory) =>
      memory.status !== "rejected" &&
      (memory.source === "repo_scan" || memory.source === "config_parse")
    );

  let normalized = 0;
  let demoted = 0;
  let rejected = 0;

  for (const memory of scanned) {
    const evaluated = evaluateScannedMemory({
      text: memory.text,
      type: memory.type,
      source: memory.source,
      confidence: memory.confidence,
    });

    if (evaluated.action === "reject") {
      if (memory.status !== "rejected") {
        rejectMemory(db, memory.id, "maintenance:lifecycle");
        rejected += 1;
      }
      continue;
    }

    const nextStatus = statusFromConfidence(evaluated.confidence);
    const updates: Partial<typeof memories.$inferInsert> = {};

    if (memory.text !== evaluated.text) {
      updates.text = evaluated.text;
      normalized += 1;
    }
    if (memory.confidence !== evaluated.confidence) {
      updates.confidence = evaluated.confidence;
    }
    if (memory.status !== nextStatus) {
      updates.status = nextStatus;
      if (memory.status === "active" && nextStatus === "candidate") {
        demoted += 1;
      }
    }

    if (Object.keys(updates).length === 0) continue;

    updates.updated_at = new Date().toISOString();
    db.update(memories)
      .set(updates)
      .where(eq(memories.id, memory.id))
      .run();
    queueMemoryEmbeddingSync(db, memory.id);
  }

  return { normalized, demoted, rejected };
}
export function pruneOldActivityEvents(
  db: RecallDb,
  retentionDays: number,
): number {
  const cutoff = new Date(Date.now() - (retentionDays * DAY_MS)).toISOString();
  return db.delete(activityEvents)
    .where(lt(activityEvents.created_at, cutoff))
    .run().changes;
}

// hook_calls is pure operational telemetry: one row per agent hook
// invocation. It had no retention at all, so it grew without bound — on one
// install the table plus its dedupe index reached 664 MB, while the memories
// the product exists to store took 29 MB. It is diagnostic data with a short
// useful life, so it gets a tighter default than activity events.
export function pruneOldHookCalls(
  db: RecallDb,
  retentionDays: number,
): number {
  // Callers may pass a partial config, so an absent value arrives as NaN.
  // `NaN <= 0` is false, which would build an Invalid Date cutoff and throw.
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
  const cutoff = new Date(Date.now() - (retentionDays * DAY_MS)).toISOString();
  return db.delete(hookCalls)
    .where(lt(hookCalls.created_at, cutoff))
    .run().changes;
}

export function pruneOldFeedbackEvents(
  db: RecallDb,
  retentionDays: number,
): number {
  const cutoff = new Date(Date.now() - (retentionDays * DAY_MS)).toISOString();
  return db.delete(feedbackEvents)
    .where(lt(feedbackEvents.timestamp, cutoff))
    .run().changes;
}

export function pruneOldImplicitSignals(
  db: RecallDb,
  retentionDays: number,
): number {
  const cutoff = new Date(Date.now() - (retentionDays * DAY_MS)).toISOString();
  return db.delete(implicitSignals)
    .where(lt(implicitSignals.timestamp, cutoff))
    .run().changes;
}
