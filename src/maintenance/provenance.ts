import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import { maintenanceCleanupLog, memories } from "../db/schema.js";
import { getMemory, queryMemories } from "../models/memory.js";
import type { MemoryItem } from "../types.js";
import { hasNonDurableProvenance } from "../capture/provenance.js";
import { recordAuditWithSnapshot } from "../audit/trail.js";
import { queueMemoryEmbeddingSync } from "../embeddings/embeddings.js";

export interface QuarantineNonDurablePlan {
  kind: "quarantine_non_durable";
  memory_id: string;
  text: string;
}

/** Select active and candidate memories whose provenance is not durable. */
export function planQuarantineNonDurableMemories(db: RecallDb): QuarantineNonDurablePlan[] {
  const revertedIds = getRevertedQuarantineIds(db);
  return queryMemories(db, {})
    .filter((memory) => isEligibleForQuarantine(memory, revertedIds))
    .map((memory) => ({
      kind: "quarantine_non_durable",
      memory_id: memory.id,
      text: memory.text,
    }));
}

/** Re-read, demote, audit, and optionally log the cleanup action for revert. */
export function applyQuarantineNonDurable(
  db: RecallDb,
  plan: QuarantineNonDurablePlan,
  runId?: string,
): boolean {
  const revertedIds = getRevertedQuarantineIds(db);
  let applied = false;
  db.$client.transaction(() => {
    const before = getMemory(db, plan.memory_id);
    if (!before || !isEligibleForQuarantine(before, revertedIds)) return;

    const now = new Date().toISOString();
    db.update(memories)
      .set({
        status: "candidate",
        auto_inject: false,
        confidence: Math.min(before.confidence, 0.35),
        repetition_count: 0,
        updated_at: now,
      })
      .where(eq(memories.id, before.id))
      .run();

    const after = getMemory(db, before.id) ?? null;
    recordAuditWithSnapshot(
      db,
      before.id,
      "demoted",
      "maintenance:provenance",
      "Quarantined because the memory has non-durable provenance.",
      before,
      after,
    );

    if (runId) {
      db.insert(maintenanceCleanupLog).values({
        id: randomUUID(),
        run_id: runId,
        action: "quarantine_non_durable",
        memory_id: before.id,
        related_memory_id: null,
        before_snapshot: before as unknown as any,
        after_snapshot: after as unknown as any,
        details: {} as any,
        reverted: false,
        reverted_at: null,
        created_at: now,
      }).run();
    }
    applied = true;
  })();

  if (applied) queueMemoryEmbeddingSync(db, plan.memory_id);
  return applied;
}

/** Preserve the CLI preview/apply function and its list-of-ids result. */
export function quarantineGeneratedMemories(db: RecallDb, apply = false): string[] {
  const plan = planQuarantineNonDurableMemories(db);
  if (apply) {
    for (const item of plan) applyQuarantineNonDurable(db, item);
  }
  return plan.map((item) => item.memory_id);
}

function isEligibleForQuarantine(memory: MemoryItem, revertedIds: ReadonlySet<string>): boolean {
  if (revertedIds.has(memory.id)) return false;
  if (memory.status !== "active" && memory.status !== "candidate") return false;
  if (!hasNonDurableProvenance(memory)) return false;
  return !(memory.status === "candidate"
    && !memory.auto_inject
    && memory.confidence <= 0.35
    && memory.repetition_count === 0);
}

function getRevertedQuarantineIds(db: RecallDb): Set<string> {
  const rows = db.select({ memory_id: maintenanceCleanupLog.memory_id })
    .from(maintenanceCleanupLog)
    .where(and(
      eq(maintenanceCleanupLog.action, "quarantine_non_durable"),
      eq(maintenanceCleanupLog.reverted, true),
    ))
    .all();
  return new Set(rows.map((row) => row.memory_id));
}
