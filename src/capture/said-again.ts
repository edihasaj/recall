import type { RecallDb } from "../db/client.js";
import { countDistinctCorrectionSessions, getMemory, promoteMemory } from "../models/memory.js";

/** Confirms what was said in enough sessions. The caller has added the evidence before, and writes the audit. */
export function confirmWhenSaidAgain(db: RecallDb, id: string, sessionsNeeded: number): boolean {
  const memory = getMemory(db, id);
  if (!memory || memory.status === "active") return false;
  return countDistinctCorrectionSessions(memory) >= sessionsNeeded && promoteMemory(db, id, "repeat_correction");
}
