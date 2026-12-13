import { and, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import { maintenanceCleanupLog, memories } from "../db/schema.js";
import { getMemory, queryMemories } from "../models/memory.js";
import type { MemoryItem } from "../types.js";
import {
  hasNonDurableProvenance,
  isMisattributedCorrection,
  isUmpSourceRecord,
} from "../capture/provenance.js";
import { recordAuditWithSnapshot } from "../audit/trail.js";
import { queueMemoryEmbeddingSync } from "../embeddings/embeddings.js";

export interface QuarantineNonDurablePlan {
  kind: "quarantine_non_durable";
  memory_id: string;
  text: string;
}

/**
 * Which memories a quarantine may demote.
 *
 * `automatic` is what the daemon's cleanup tick uses. It is deliberately
 * narrow: only stored user corrections whose every correction context was
 * written by an agent or generated. A confirmed rule, a rule with one genuine
 * correction, an imported or scanned memory and a reverted quarantine are
 * never selected.
 *
 * `manual` is the explicit `quarantine-generated` command. It covers every
 * memory with non-durable provenance, including task-limited and fixed-reply
 * rules, and applies even after an earlier revert.
 *
 * Neither selects UMP source records. They are never injected as
 * instructions, and demoting one would change the status UMP clients read.
 */
export type QuarantineSelection = "automatic" | "manual";

export interface QuarantineApplyOptions {
  /** Cleanup run to log under; without it no revertable log row is written. */
  runId?: string;
  selection?: QuarantineSelection;
  /** Reverted quarantines, loaded once per run by the caller. */
  revertedIds?: ReadonlySet<string>;
}

/** Select active and candidate memories the given quarantine would demote. */
export function planQuarantineNonDurableMemories(
  db: RecallDb,
  selection: QuarantineSelection = "automatic",
): QuarantineNonDurablePlan[] {
  const revertedIds = getRevertedQuarantineIds(db);
  return queryMemories(db, {})
    .filter((memory) => isEligibleForQuarantine(memory, selection, revertedIds))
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
  opts: QuarantineApplyOptions = {},
): boolean {
  const { runId, selection = "automatic" } = opts;
  const revertedIds = opts.revertedIds ?? getRevertedQuarantineIds(db);
  let applied = false;
  db.$client.transaction(() => {
    const before = getMemory(db, plan.memory_id);
    if (!before || !isEligibleForQuarantine(before, selection, revertedIds)) return;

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
  const plan = planQuarantineNonDurableMemories(db, "manual");
  if (apply) {
    for (const item of plan) applyQuarantineNonDurable(db, item, { selection: "manual" });
  }
  return plan.map((item) => item.memory_id);
}

function isEligibleForQuarantine(
  memory: MemoryItem,
  selection: QuarantineSelection,
  revertedIds: ReadonlySet<string>,
): boolean {
  if (memory.status !== "active" && memory.status !== "candidate") return false;
  if (isUmpSourceRecord(memory)) return false;
  if (selection === "automatic") {
    if (revertedIds.has(memory.id)) return false;
    if (!isMisattributedCorrection(memory)) return false;
  } else if (!hasNonDurableProvenance(memory)) {
    return false;
  }
  return !(memory.status === "candidate"
    && !memory.auto_inject
    && memory.confidence <= 0.35
    && memory.repetition_count === 0);
}

export function getRevertedQuarantineIds(db: RecallDb): Set<string> {
  const rows = db.select({ memory_id: maintenanceCleanupLog.memory_id })
    .from(maintenanceCleanupLog)
    .where(and(
      eq(maintenanceCleanupLog.action, "quarantine_non_durable"),
      eq(maintenanceCleanupLog.reverted, true),
    ))
    .all();
  return new Set(rows.map((row) => row.memory_id));
}
