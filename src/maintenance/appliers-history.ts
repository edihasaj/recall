import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import { historySnippets } from "../db/schema.js";
import type { MaintenanceTask } from "../types.js";
import type {
  SummarizeHistoryResult,
  SummarizeSessionResult,
  SynthesizeRepoResult,
} from "./tasks.js";
import { ApplyError } from "./appliers-types.js";
import type { ApplyOutcome } from "./appliers-types.js";

export function applySummarizeHistory(
  db: RecallDb,
  task: MaintenanceTask,
  result: SummarizeHistoryResult,
): ApplyOutcome {
  const snippetId = (task.payload as { snippet_id?: string }).snippet_id;
  if (!snippetId) throw new ApplyError("payload missing snippet_id", "invalid-state");

  const existing = db.select().from(historySnippets)
    .where(eq(historySnippets.id, snippetId))
    .get();
  if (!existing) throw new ApplyError(`history snippet ${snippetId} not found`, "target-missing");

  const changed: string[] = [];
  if (existing.text !== result.summary_text) changed.push("text");
  if (changed.length === 0) {
    return { audit_entry_id: null, target_id: snippetId, changed_fields: [] };
  }

  db.update(historySnippets)
    .set({
      text: result.summary_text,
      updated_at: new Date().toISOString(),
    })
    .where(eq(historySnippets.id, snippetId))
    .run();

  // History snippets aren't memories, so no audit_trail row — the activity
  // log + the task's stored `result` column is the audit surface here.
  return { audit_entry_id: null, target_id: snippetId, changed_fields: changed };
}

export function applySummarizeSession(
  db: RecallDb,
  task: MaintenanceTask,
  result: SummarizeSessionResult,
): ApplyOutcome {
  const payload = task.payload as {
    session_id?: string;
    repo?: string | null;
    source_activity_ids?: string[];
  };
  const sessionId = payload.session_id;
  if (!sessionId) throw new ApplyError("payload missing session_id", "invalid-state");

  const id = randomUUID();
  const now = new Date().toISOString();
  db.insert(historySnippets).values({
    id,
    repo: payload.repo ?? null,
    session_id: sessionId,
    kind: "session_summary",
    text: result.summary_text,
    source_activity_ids: (payload.source_activity_ids ?? []) as any,
    created_at: now,
    updated_at: now,
  }).run();

  return { audit_entry_id: null, target_id: id, changed_fields: ["text"] };
}

export function applySynthesizeRepo(
  db: RecallDb,
  task: MaintenanceTask,
  result: SynthesizeRepoResult,
): ApplyOutcome {
  const payload = task.payload as { repo?: string };
  const repo = payload.repo;
  if (!repo) throw new ApplyError("payload missing repo", "invalid-state");

  const id = randomUUID();
  const now = new Date().toISOString();
  db.insert(historySnippets).values({
    id,
    repo,
    session_id: null,
    kind: "repo_synthesis",
    text: result.summary_text,
    source_activity_ids: [] as any,
    created_at: now,
    updated_at: now,
  }).run();

  return { audit_entry_id: null, target_id: id, changed_fields: ["text"] };
}
