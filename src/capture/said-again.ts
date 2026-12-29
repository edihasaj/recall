import type { RecallDb } from "../db/client.js";
import { countDistinctCorrectionSessions, getMemory, promoteMemory } from "../models/memory.js";
import { isHighRiskRule } from "./correction-detect.js";

/**
 * Confirms what was said in enough sessions. What is risky, and what nobody knows the place of, waits for the user's
 * own yes. The caller has added the evidence before, and writes the audit.
 */
export function confirmWhenSaidAgain(db: RecallDb, id: string, sessionsNeeded: number): boolean {
  const memory = getMemory(db, id);
  if (!memory || memory.status === "active" || memory.capture_context?.scope_unresolved || isHighRiskRule(memory.text)) return false;
  return countDistinctCorrectionSessions(memory) >= sessionsNeeded && promoteMemory(db, id, "repeat_correction");
}
