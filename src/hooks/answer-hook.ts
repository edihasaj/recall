import type { RecallDb } from "../db/client.js";
import { hasProviderConfigured } from "../credentials/keychain.js";
import { dispatcherDoes } from "../maintenance/dispatcher.js";
import { enqueueNoteFinishedWork } from "../maintenance/task-producers.js";
import { withoutNamed } from "../security/named-secrets.js";
import { redactSensitiveText } from "../security/redaction.js";
import { lastAnswerIn } from "./last-answer.js";
import { resolveRepo } from "./hook-shared.js";
import { wakeDispatcherBestEffort } from "../capture/wake-dispatcher.js";

export interface AnswerHookInput {
  session_id: string;
  agent?: string;
  repo?: string;
  repo_path?: string;
  transcript_path?: string | null;
  last_assistant_message?: string;
  stop_hook_active?: boolean;
}

/** Whether a person has typed something in this session. A program whose name nobody knows is not taken for one. */
function personTyped(db: RecallDb, sessionId: string): boolean {
  return db.$client.prepare(
    `SELECT 1 FROM activity_events
     WHERE session_id = ? AND json_extract(request, '$.name') = 'prompt_submitted' AND json_extract(request, '$.typed') = 1
       AND COALESCE(json_extract(result, '$.capture_skipped'), '') NOT IN ('automated', 'agent_authored', 'not_user_text', 'card_answer')
     LIMIT 1`,
  ).get(sessionId) !== undefined;
}

/**
 * End of a turn: when the own model is there, note what the agent says it
 * finished. Nobody but that model reads the answer, and only when a person
 * typed in this session. Prints nothing and never throws.
 */
export function noteFinishedWorkFromAnswer(db: RecallDb, input: AnswerHookInput): void {
  try {
    if (process.env.RECALL_FINISHED_WORK === "off") return;
    if (process.env.RECALL_LLM_CAPTURE_DISABLED === "true") return;
    // Nobody else may read the answer, so without a worker it would only lie there.
    if (!hasProviderConfigured("own") || !dispatcherDoes("note_finished_work")) return;
    if (!personTyped(db, input.session_id)) return;
    const answer = typeof input.last_assistant_message === "string" && input.last_assistant_message.trim()
      ? input.last_assistant_message
      : lastAnswerIn(input.transcript_path, false, 20_000);
    if (!answer || answer.length < 80) return;
    const queued = enqueueNoteFinishedWork(db, {
      session_id: input.session_id,
      repo: resolveRepo(input.repo, input.repo_path),
      agent: input.agent ?? null,
      at: new Date().toISOString(),
      answer: withoutNamed(input.session_id, { answer: redactSensitiveText(answer) }, "answer").answer,
    });
    if (queued) wakeDispatcherBestEffort();
  } catch {
    // A Stop hook must never break the agent's turn.
  }
}
