import type { RecallDb } from "../db/client.js";
import type { MaintenanceTask } from "../types.js";
import type {
  ExtractRulesFromPromptResult,
  NoteMemoryResult,
  MergeDuplicatesResult,
  RefineCandidateResult,
  SummarizeHistoryResult,
  SummarizeSessionResult,
  SynthesizeRepoResult,
  VerifyCaptureResult,
} from "./tasks.js";
import { ApplyError } from "./appliers-types.js";
import type { ApplyOutcome } from "./appliers-types.js";
import {
  applyRefineCandidate,
  applyVerifyCapture,
  applyMergeDuplicates,
  applyNoteMemory,
} from "./appliers-memory.js";
import {
  applySummarizeHistory,
  applySummarizeSession,
  applySynthesizeRepo,
} from "./appliers-history.js";
import { applyExtractRulesFromPrompt } from "./appliers-capture.js";

export { ApplyError } from "./appliers-types.js";
export type { ApplyOutcome } from "./appliers-types.js";
export {
  applyRefineCandidate,
  applyVerifyCapture,
  applyMergeDuplicates,
  applyNoteMemory,
} from "./appliers-memory.js";
export {
  applySummarizeHistory,
  applySummarizeSession,
  applySynthesizeRepo,
} from "./appliers-history.js";
export { applyExtractRulesFromPrompt } from "./appliers-capture.js";

export function applyTaskResult(
  db: RecallDb,
  task: MaintenanceTask,
  result: unknown,
): ApplyOutcome {
  switch (task.kind) {
    case "verify_capture":
      return applyVerifyCapture(db, task, result as VerifyCaptureResult);
    case "refine_candidate":
      return applyRefineCandidate(db, task, result as RefineCandidateResult);
    case "summarize_history":
      return applySummarizeHistory(db, task, result as SummarizeHistoryResult);
    case "merge_duplicates":
      return applyMergeDuplicates(db, task, result as MergeDuplicatesResult);
    case "summarize_session":
      return applySummarizeSession(db, task, result as SummarizeSessionResult);
    case "synthesize_repo":
      return applySynthesizeRepo(db, task, result as SynthesizeRepoResult);
    case "extract_rules_from_prompt":
      return applyExtractRulesFromPrompt(db, task, result as ExtractRulesFromPromptResult);
    case "note_memory":
      return applyNoteMemory(db, task, result as NoteMemoryResult);
    default: {
      const never: never = task.kind;
      throw new ApplyError(`unknown kind ${never}`, "unsupported-kind");
    }
  }
}
