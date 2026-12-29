import type { RecallDb } from "../db/client.js";
import { countDistinctCorrectionSessions, getMemory, promoteMemory } from "../models/memory.js";
import { isHighRiskRule } from "../capture/correction-detect.js";
import { getRepoQualityProfile } from "../repo/quality.js";

/**
 * Promote a memory that has been said again in enough distinct sessions.
 * The caller has already recorded the new evidence (and any repetition
 * count); this only makes the promotion decision and flips the status.
 * Returns whether it promoted. The caller writes the audit entry, so a
 * merge can put evidence, count, status and text in one entry.
 */
export function promoteIfRepeated(
  db: RecallDb,
  memoryId: string,
  options: { byAgent: boolean; blocked?: boolean },
): boolean {
  const updated = getMemory(db, memoryId);
  if (
    !updated ||
    options.byAgent ||
    options.blocked ||
    updated.status === "active" ||
    updated.capture_context?.scope_unresolved ||
    isHighRiskRule(updated.text) ||
    countDistinctCorrectionSessions(updated) < getRepoQualityProfile(db, updated.repo ?? undefined).repeat_sessions_required
  ) {
    return false;
  }
  return promoteMemory(db, memoryId, "repeat_correction");
}
