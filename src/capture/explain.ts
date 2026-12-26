import { desc, eq, or, sql } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { activityEvents, memoryMaintenanceTasks } from "../db/schema.js";
import { hasAnyLlmProvider } from "../maintenance/dispatcher.js";
import { normalizeDedupeText } from "../models/dedupe.js";
import { getMemory } from "../models/memory.js";
import { redactSensitiveText } from "../security/redaction.js";
import { CAPTURE_REASONS, type CaptureReason } from "./outcome.js";

export interface CaptureStory {
  at: string;
  source: string;
  repo: string | null;
  text: string;
  /** Null for events recorded before Recall kept reasons. */
  reason: CaptureReason | null;
  explanation: string;
  memories: Array<{ id: string; status: string; text: string }>;
}

interface StoryOptions {
  /** Only prompts and corrections that contain this text. */
  text?: string;
  limit?: number;
}

/** What became of the prompts and corrections Recall has seen, newest first. Reads only. */
export function captureStories(db: RecallDb, { text, limit = 20 }: StoryOptions = {}): CaptureStory[] {
  const wanted = text ? normalizeDedupeText(redactSensitiveText(text)) : "";
  const stories: CaptureStory[] = [];
  const events = db.select().from(activityEvents)
    .where(or(
      eq(activityEvents.event_type, "correction"),
      sql`json_extract(${activityEvents.result}, '$.capture_skipped') is not null`,
    ))
    .orderBy(desc(activityEvents.created_at))
    .all();
  for (const event of events) {
    const request = readObject(event.request);
    const result = readObject(event.result);
    const said = request.text ?? result.text;
    if (typeof said !== "string" || !normalizeDedupeText(said).includes(wanted)) continue;
    stories.push({ at: event.created_at, source: event.source, repo: event.repo, text: said, ...outcomeOf(db, result) });
    if (stories.length >= limit) break;
  }
  return stories;
}

function outcomeOf(db: RecallDb, result: Record<string, unknown>): Pick<CaptureStory, "reason" | "explanation" | "memories"> {
  const code = result.capture_skipped ?? result.reason_code;
  const reason = typeof code === "string" && code in CAPTURE_REASONS ? code as CaptureReason : null;
  const explanation = reason ? CAPTURE_REASONS[reason] : "This was recorded before Recall kept reasons.";
  if (typeof result.pending_task_id === "string") {
    const extraction = extractionOf(db, result.pending_task_id);
    return { reason, explanation: `${explanation} ${extraction.explanation}`, memories: describe(db, extraction.memory_ids) };
  }
  return { reason, explanation, memories: describe(db, result.created) };
}

/** How far the background extraction of a queued sentence got. */
function extractionOf(db: RecallDb, pendingTaskId: string): { explanation: string; memory_ids?: unknown } {
  const task = db.select().from(memoryMaintenanceTasks)
    .where(pendingTaskId.startsWith("dedup:")
      ? eq(memoryMaintenanceTasks.target_key, `extract_rules_from_prompt:${pendingTaskId.slice("dedup:".length)}`)
      : eq(memoryMaintenanceTasks.id, pendingTaskId))
    .get();
  if (!task) return { explanation: "Its result is no longer kept." };
  if (task.status === "abandoned") return { explanation: `It was given up: ${task.failure_reason ?? "no reason recorded"}.` };
  if (task.status !== "completed") {
    return { explanation: hasAnyLlmProvider() ? "It is still waiting." : "It is still waiting, and no model is connected to read it." };
  }
  const { rules, memory_ids } = readObject(task.result);
  if (Array.isArray(memory_ids) && memory_ids.length > 0) return { explanation: "The model found a lasting rule.", memory_ids };
  return {
    explanation: Array.isArray(rules) && rules.length > 0
      ? "The model found only instructions for that session."
      : "The model found no lasting rule.",
  };
}

function describe(db: RecallDb, ids: unknown): CaptureStory["memories"] {
  if (!Array.isArray(ids)) return [];
  return ids.flatMap((id) => {
    const memory = typeof id === "string" ? getMemory(db, id) : undefined;
    return memory ? [{ id: memory.id, status: memory.status, text: memory.text }] : [];
  });
}

function readObject(value: unknown): Record<string, unknown> {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}
