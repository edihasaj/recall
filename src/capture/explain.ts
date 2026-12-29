import { and, desc, eq, gte, lte, ne, or, sql } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { auditTrail, memoryMaintenanceTasks } from "../db/schema.js";
import { hasAnyLlmProvider } from "../maintenance/dispatcher.js";
import { targetKey } from "../maintenance/task-queue.js";
import { normalizeDedupeText } from "../models/dedupe.js";
import { getMemory } from "../models/memory.js";
import { REDACTED, redactSensitiveText } from "../security/redaction.js";
import { CAPTURE_REASONS, type CaptureReason } from "./outcome.js";

export interface CaptureStory {
  at: string;
  source: string;
  repo: string | null;
  text: string;
  /** Null for events recorded before Recall kept reasons. */
  reason: CaptureReason | null;
  explanation: string;
  memories: StoryMemory[];
}

/** A memory as it is now. A merged one is followed by the memory it went into. */
export interface StoryMemory {
  id: string;
  /** The memory's own status, `merged`, or `deleted`, which leaves no text. */
  status: string;
  text: string;
  merged_into?: string;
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
  // Looking for a model can start a system process, so ask once, and only when a story needs the answer.
  let connected: boolean | undefined;
  const hasModel = () => (connected ??= hasAnyLlmProvider());
  // Read row by row, because most rows of a long history are never shown.
  const events = db.$client.prepare(
    `SELECT created_at, source, repo, request, result FROM activity_events
     WHERE event_type = 'correction' OR json_extract(result, '$.capture_skipped') IS NOT NULL
       OR json_extract(result, '$.pending_task_id') IS NOT NULL
     ORDER BY created_at DESC`,
  ).iterate() as IterableIterator<{ created_at: string; source: string; repo: string | null; request: unknown; result: unknown }>;
  for (const event of events) {
    const result = readObject(event.result);
    const said = readObject(event.request).text ?? result.text;
    if (typeof said !== "string" || !normalizeDedupeText(said).includes(wanted)) continue;
    const { created_at: at, source, repo } = event;
    const story = outcomeOf(db, result, at, hasModel);
    if (said.includes(REDACTED)) story.explanation += " Recall keeps no passwords or keys, so it blanked them.";
    stories.push({ at, source, repo, text: said, ...story });
    if (stories.length >= limit) break;
  }
  return stories;
}

function outcomeOf(
  db: RecallDb,
  result: Record<string, unknown>,
  at: string,
  hasModel: () => boolean,
): Pick<CaptureStory, "reason" | "explanation" | "memories"> {
  const code = result.capture_skipped ?? result.reason_code;
  const reason = isReason(code) ? code : null;
  const sentences: string[] = [reason ? CAPTURE_REASONS[reason] : "This was recorded before Recall kept reasons."];
  let ids = result.created;
  if (typeof result.pending_task_id === "string") {
    const extraction = extractionOf(db, result.pending_task_id, at, hasModel);
    sentences.push(extraction.explanation);
    ids = extraction.memory_ids;
  }
  const unsaved = Array.isArray(result.unsaved_reason_codes) ? result.unsaved_reason_codes.filter(isReason) : [];
  for (const part of unsaved) sentences.push(`About another part of it: ${CAPTURE_REASONS[part]}`);
  return { reason, explanation: sentences.join(" "), memories: Array.isArray(ids) ? describe(db, ids) : [] };
}

/** How far the background extraction of a queued sentence got. */
function extractionOf(
  db: RecallDb,
  pendingTaskId: string,
  at: string,
  hasModel: () => boolean,
): { explanation: string; memory_ids?: unknown } {
  const kind = "extract_rules_from_prompt";
  const task = db.select().from(memoryMaintenanceTasks)
    .where(pendingTaskId.startsWith("dedup:")
      // The same sentence can have several tasks. It met the newest one that had not been given up by then.
      ? and(
          eq(memoryMaintenanceTasks.kind, kind),
          eq(memoryMaintenanceTasks.target_key, targetKey(kind, pendingTaskId.slice("dedup:".length))),
          lte(memoryMaintenanceTasks.created_at, at),
          or(ne(memoryMaintenanceTasks.status, "abandoned"), gte(memoryMaintenanceTasks.completed_at, at)),
        )
      : eq(memoryMaintenanceTasks.id, pendingTaskId))
    .orderBy(desc(memoryMaintenanceTasks.created_at))
    .get();
  if (!task) return { explanation: "Its result is no longer kept." };
  if (task.status === "abandoned") return { explanation: `It was given up: ${task.failure_reason ?? "no reason recorded"}.` };
  if (task.status === "claimed") return { explanation: "It was picked up but has no result yet." };
  if (task.status !== "completed") {
    return { explanation: hasModel() ? "It is still waiting." : "It is still waiting, and no model is connected to read it." };
  }
  const { memory_ids } = readObject(task.result);
  if (!Array.isArray(memory_ids)) return { explanation: "A model read it. Which memories came from it was not recorded then." };
  return { explanation: memory_ids.length > 0 ? "The model found something that lasts." : "A model read it and saved nothing.", memory_ids };
}

function describe(db: RecallDb, ids: unknown[], found: StoryMemory[] = []): StoryMemory[] {
  for (const id of ids) {
    if (typeof id !== "string" || found.some((memory) => memory.id === id)) continue;
    const memory = getMemory(db, id);
    const winner = memory?.status === "rejected" ? mergedInto(db, id) : undefined;
    found.push({
      id,
      status: winner ? "merged" : memory?.status ?? "deleted",
      text: memory?.text ?? "",
      ...(winner ? { merged_into: winner } : {}),
    });
    if (winner) describe(db, [winner], found);
  }
  return found;
}

/**
 * The memory a rejected one went into, if that is how it was rejected last.
 * `supersedes` does not tell: it is also set on a memory that replaced an older
 * one, and it stays after a merge was undone.
 */
function mergedInto(db: RecallDb, memoryId: string): string | undefined {
  const last = db.select({ reason: auditTrail.reason }).from(auditTrail)
    .where(and(eq(auditTrail.memory_id, memoryId), eq(auditTrail.action, "rejected")))
    .orderBy(desc(auditTrail.timestamp), desc(sql`rowid`))
    .get();
  // "merged_into:<id>" when two were merged, "winner=<id>" when one rule for every repo replaced several.
  return last?.reason?.match(/(?:merged_into:|:winner=)([^:]+)/u)?.[1];
}

function isReason(code: unknown): code is CaptureReason {
  return typeof code === "string" && Object.hasOwn(CAPTURE_REASONS, code);
}

function readObject(value: unknown): Record<string, unknown> {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}
