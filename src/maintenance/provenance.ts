import { eq } from "drizzle-orm";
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
 * Which memories a quarantine may demote. Both selections run only on an
 * explicit command; the daemon never quarantines on its own, because a
 * demoted memory becomes subject to the candidate rejection rules.
 *
 * `misattributed` is `recall maintenance cleanup --only quarantine_non_durable`.
 * It is deliberately narrow: stored user corrections whose every correction
 * context was written by an agent or generated. A confirmed rule, a rule with
 * one genuine correction, and imported or scanned memories are not selected.
 *
 * `all` is `recall maintenance quarantine-generated`. It covers every memory
 * with non-durable provenance, including task-limited and fixed-reply rules.
 *
 * Neither selects UMP source records. They are never injected as
 * instructions, and demoting one would change the status UMP clients read.
 */
export type QuarantineSelection = "misattributed" | "all";

export interface QuarantineApplyOptions {
  /** Cleanup run to log under; without it no revertable log row is written. */
  runId?: string;
  selection?: QuarantineSelection;
}

/** Select the memories the given quarantine would demote. */
export function planQuarantineNonDurableMemories(
  db: RecallDb,
  selection: QuarantineSelection = "misattributed",
): QuarantineNonDurablePlan[] {
  return queryMemories(db, {})
    .filter((memory) => isEligibleForQuarantine(memory, selection))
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
  const { runId, selection = "misattributed" } = opts;
  let applied = false;
  db.$client.transaction(() => {
    const before = getMemory(db, plan.memory_id);
    if (!before || !isEligibleForQuarantine(before, selection)) return;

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
  const plan = planQuarantineNonDurableMemories(db, "all");
  if (apply) {
    for (const item of plan) applyQuarantineNonDurable(db, item, { selection: "all" });
  }
  return plan.map((item) => item.memory_id);
}

function isEligibleForQuarantine(memory: MemoryItem, selection: QuarantineSelection): boolean {
  if (memory.status === "rejected") return false;
  if (isUmpSourceRecord(memory)) return false;
  if (selection === "misattributed") {
    // The revertable cleanup action leaves transient rows to their own
    // retention; only the legacy command keeps its original reach.
    if (memory.status !== "active" && memory.status !== "candidate") return false;
    if (!isMisattributedCorrection(memory)) return false;
  } else if (!hasNonDurableProvenance(memory)) {
    return false;
  }
  return !(memory.status === "candidate"
    && !memory.auto_inject
    && memory.confidence <= 0.35
    && memory.repetition_count === 0);
}
