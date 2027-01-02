import type { RecallDb } from "../db/client.js";
import { processCorrection } from "../capture/correction.js";
import type { CaptureReason } from "../capture/outcome.js";
import { withoutSecret } from "../security/redaction.js";
import { recordFeedback, getMemory, setMemoryNote } from "../models/memory.js";
import { createActivityEvent } from "../models/activity.js";
import { endSessionLifecycle } from "../session/lifecycle.js";
import type { ActivitySource, FeedbackOutcome } from "../types.js";
import type { RecentToolCall } from "../agents/types.js";
import { resolveMemoryInjectionOutcome } from "../models/memory-injections.js";
import { recordOutcomeValueEvent } from "../models/memory-value.js";

export interface CaptureCorrectionInput {
  text: string;
  repo?: string;
  path?: string;
  session_id?: string;
  agent?: string;
  prev_assistant_turn?: string;
  /** Only the prompt hook reads it from the agent's file, for the own model. */
  agent_said?: string;
  /** Only the prompt hook knows the folder of the account with which he typed it. */
  profile?: string;
  recent_tool_calls?: readonly RecentToolCall[];
  /** What the correction affects, written by the capturing agent; stored as memories.note. */
  affects?: string;
  /** Only the prompt hook knows it, never an agent that calls. */
  typed?: boolean;
}

export interface CaptureCorrectionResult {
  ids: string[];
  session_id: string;
  /** Set when the LLM-primary path enqueued the prompt for background extraction. */
  pendingTaskId?: string;
  /** Captures skipped because they resembled a human-rejected memory. */
  blockedByRejectedExemplar?: number;
  /** Why the capture ended the way it did. */
  reason_code: CaptureReason;
}

export interface SignalOutcomeInput {
  memory_id: string;
  session_id: string;
  injected?: boolean;
  outcome: FeedbackOutcome;
  context?: string;
}

export interface SignalOutcomeResult {
  feedback_id: string;
}

export interface SessionEndInput {
  session_id: string;
  repo?: string;
  repo_path?: string;
  path?: string;
  agent?: string;
  turn_count?: number;
}

export interface SessionEndResult {
  session_id: string;
  repo: string | null;
}

/**
 * Give each captured memory the agent's note of what it affects, unless it
 * already has one. A capture deferred to background extraction carries the
 * note in its task instead, and the extraction applies it.
 */
function attachNote(db: RecallDb, ids: readonly string[], affects: string | undefined) {
  const note = withoutSecret(affects ?? "");
  if (!note?.trim()) return;
  for (const id of ids) {
    if (!getMemory(db, id)?.note) setMemoryNote(db, id, note);
  }
}

export async function captureCorrectionFallback(
  db: RecallDb,
  input: CaptureCorrectionInput,
  source: ActivitySource,
): Promise<CaptureCorrectionResult> {
  const sessionId = input.session_id ?? `${source}-capture`;
  const { ids, pendingTaskId, blockedByRejectedExemplar, reason_code, unsaved_reason_codes } = await processCorrection(db, input.text, {
    sessionId,
    repo: input.repo,
    path: input.path,
    agent: input.agent,
    prev_assistant_turn: input.prev_assistant_turn,
    agent_said: input.agent_said,
    profile: input.profile,
    recent_tool_calls: input.recent_tool_calls,
    force_semantic_capture: true,
    affects: input.affects,
    reported_by_agent: source.startsWith("mcp"),
    typed: input.typed === true,
  });
  attachNote(db, ids, input.affects);

  createActivityEvent(db, {
    session_id: sessionId,
    repo: input.repo ?? null,
    path: input.path ?? null,
    source,
    event_type: "correction",
    memory_ids: ids,
    request: {
      agent: input.agent ?? null,
      prev_assistant_turn: input.prev_assistant_turn ?? null,
      recent_tool_calls: normalizeRecentToolCalls(input.recent_tool_calls),
      text: input.text,
    },
    result: {
      created: ids,
      created_count: ids.length,
      pending_task_id: pendingTaskId ?? null,
      reason_code,
      unsaved_reason_codes,
    },
  });

  return {
    ids,
    session_id: sessionId,
    pendingTaskId,
    blockedByRejectedExemplar,
    reason_code,
  };
}

export function signalOutcomeFallback(
  db: RecallDb,
  input: SignalOutcomeInput,
  source: ActivitySource,
): SignalOutcomeResult {
  const feedbackId = recordFeedback(
    db,
    input.memory_id,
    input.session_id,
    input.injected ?? true,
    input.outcome,
  );
  resolveMemoryInjectionOutcome(db, input.memory_id, input.session_id, input.outcome);
  recordOutcomeValueEvent(db, {
    memory_id: input.memory_id,
    session_id: input.session_id,
    injected: input.injected ?? true,
    outcome: input.outcome,
    feedback_id: feedbackId,
    context: input.context,
    source,
  });
  const memory = getMemory(db, input.memory_id);

  createActivityEvent(db, {
    session_id: input.session_id,
    repo: memory?.repo ?? null,
    path: memory?.path_scope ?? null,
    source,
    event_type: "feedback",
    memory_ids: [input.memory_id],
    request: {
      context: input.context ?? null,
      injected: input.injected ?? true,
      outcome: input.outcome,
    },
    result: {
      feedback_id: feedbackId,
    },
  });

  return {
    feedback_id: feedbackId,
  };
}

export function sessionEndFallback(
  db: RecallDb,
  input: SessionEndInput,
): SessionEndResult {
  const result = endSessionLifecycle(db, {
    session_id: input.session_id,
    client: input.agent ?? "mcp",
    repo: input.repo ?? null,
    repo_path: input.repo_path ?? null,
    path: input.path ?? null,
    payload: {
      ended_at: new Date().toISOString(),
      turn_count: input.turn_count ?? null,
    },
  });

  return {
    session_id: result.session_id,
    repo: result.repo,
  };
}

function normalizeRecentToolCalls(
  toolCalls: readonly RecentToolCall[] | undefined,
): RecentToolCall[] {
  if (!toolCalls) return [];
  return toolCalls.map((toolCall) => ({
    name: toolCall.name,
    path: toolCall.path,
    input_summary: toolCall.input_summary,
    exit_code: toolCall.exit_code,
  }));
}
