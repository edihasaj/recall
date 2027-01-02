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
import { applyNoteFinishedWork, type FinishedWorkResult } from "./finished-work.js";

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
  byAgent = false,
): ApplyOutcome {
  switch (task.kind) {
    case "verify_capture":
      return applyVerifyCapture(db, task, result as VerifyCaptureResult, byAgent);
    case "refine_candidate":
      return applyRefineCandidate(db, task, result as RefineCandidateResult, byAgent);
    case "summarize_history":
      return applySummarizeHistory(db, task, result as SummarizeHistoryResult);
    case "merge_duplicates":
      return applyMergeDuplicates(db, task, result as MergeDuplicatesResult, byAgent);
    case "summarize_session":
      return applySummarizeSession(db, task, result as SummarizeSessionResult);
    case "synthesize_repo":
      return applySynthesizeRepo(db, task, result as SynthesizeRepoResult);
    case "extract_rules_from_prompt":
      return applyExtractRulesFromPrompt(db, task, result as ExtractRulesFromPromptResult, byAgent);
    case "note_memory":
      return applyNoteMemory(db, task, result as NoteMemoryResult);
    case "note_finished_work":
      return applyNoteFinishedWork(db, task, result as FinishedWorkResult);
    default: {
      const never: never = task.kind;
      throw new ApplyError(`unknown kind ${never}`, "unsupported-kind");
    }
  }
}
