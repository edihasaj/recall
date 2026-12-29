import { eq } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { memories } from "../db/schema.js";
import { getMemory, setMemoryNote } from "../models/memory.js";
import { asReports, isUmpSourceRecord, isUsersOwn } from "../capture/provenance.js";
import { mergeConflict } from "../capture/merge-guard.js";
import { changedDetail } from "../capture/same-statement.js";
import { recordAuditWithSnapshot } from "../audit/trail.js";
import { queueMemoryEmbeddingSync } from "../embeddings/embeddings.js";
import type { MaintenanceTask, MemoryItem } from "../types.js";
import type {
  RefineCandidateResult,
  NoteMemoryResult,
  MergeDuplicatesResult,
  VerifyCaptureResult,
} from "./tasks.js";
import { ApplyError } from "./appliers-types.js";
import type { ApplyOutcome } from "./appliers-types.js";

type Wording = Pick<MemoryItem, "text" | "scope" | "path_scope">;

/** What a memory says and where it holds from now on. After an agent's change it is a report. */
function reworded(before: MemoryItem, next: Wording, byAgent: boolean): Wording & { evidence?: any } {
  return byAgent ? { ...next, evidence: asReports(before.evidence) } : next;
}

export function applyRefineCandidate(
  db: RecallDb,
  task: MaintenanceTask,
  result: RefineCandidateResult,
  byAgent = false,
): ApplyOutcome {
  const memoryId = (task.payload as { memory_id?: string }).memory_id;
  if (!memoryId) throw new ApplyError("payload missing memory_id", "invalid-state");

  const before = getMemory(db, memoryId);
  if (!before) throw new ApplyError(`memory ${memoryId} not found`, "target-missing");

  const actor = `maintenance:${task.claimed_by ?? "unknown"}`;

  if (result.verdict === "reject") {
    return rejectMemoryFromTask(db, task, memoryId, before, actor, result.rationale);
  }

  const changed: string[] = [];
  if (before.text !== result.refined_text) changed.push("text");
  if (before.scope !== result.scope) changed.push("scope");
  const newPathScope = result.path_scope ?? null;
  if (before.path_scope !== newPathScope) changed.push("path_scope");

  if (changed.length === 0) {
    return { audit_entry_id: null, target_id: memoryId, changed_fields: [] };
  }

  const now = new Date().toISOString();
  db.update(memories)
    .set({
      ...reworded(before, { text: result.refined_text, scope: result.scope, path_scope: newPathScope }, byAgent),
      updated_at: now,
      last_validated_at: now,
    })
    .where(eq(memories.id, memoryId))
    .run();

  queueMemoryEmbeddingSync(db, memoryId);

  const after = getMemory(db, memoryId);
  const reason = result.rationale
    ? `refined:${task.id}:${result.rationale.slice(0, 200)}`
    : `refined:${task.id}`;
  const auditId = recordAuditWithSnapshot(
    db,
    memoryId,
    "edited",
    actor,
    reason,
    before,
    after ?? null,
  );

  return { audit_entry_id: auditId, target_id: memoryId, changed_fields: changed };
}

// Phase E1 — verify_capture applier. Three verdicts:
//   * save    — leave the candidate as-is (LLM agrees with heuristic capture)
//   * rewrite — clean text/scope/path_scope, candidate stays candidate
//   * reject  — flip to rejected with audit reason from the LLM
// All paths are idempotent. The candidate's promotion path (B+F) is unaffected
// — verify_capture refines or kills, it never promotes. Promotion still
// requires repetition or explicit confirm.
export function applyVerifyCapture(
  db: RecallDb,
  task: MaintenanceTask,
  result: VerifyCaptureResult,
  byAgent = false,
): ApplyOutcome {
  const memoryId = (task.payload as { memory_id?: string }).memory_id;
  if (!memoryId) throw new ApplyError("payload missing memory_id", "invalid-state");

  const before = getMemory(db, memoryId);
  if (!before) throw new ApplyError(`memory ${memoryId} not found`, "target-missing");

  const actor = `maintenance:${task.claimed_by ?? "unknown"}`;

  if (result.verdict === "reject") {
    return rejectMemoryFromTask(db, task, memoryId, before, actor, result.reason);
  }

  if (result.verdict === "save") {
    return { audit_entry_id: null, target_id: memoryId, changed_fields: [] };
  }

  // verdict === "rewrite"
  const newText = result.cleaned_text ?? before.text;
  const newScope = result.scope ?? before.scope;
  const newPathScope = result.path_scope ?? before.path_scope;

  const changed: string[] = [];
  if (before.text !== newText) changed.push("text");
  if (before.scope !== newScope) changed.push("scope");
  if (before.path_scope !== newPathScope) changed.push("path_scope");

  if (changed.length === 0) {
    return { audit_entry_id: null, target_id: memoryId, changed_fields: [] };
  }

  const now = new Date().toISOString();
  db.update(memories)
    .set({
      ...reworded(before, { text: newText, scope: newScope, path_scope: newPathScope }, byAgent),
      updated_at: now,
      last_validated_at: now,
    })
    .where(eq(memories.id, memoryId))
    .run();

  queueMemoryEmbeddingSync(db, memoryId);

  const after = getMemory(db, memoryId);
  const reason = result.reason
    ? `verify:rewrite:${task.id}:${result.reason.slice(0, 200)}`
    : `verify:rewrite:${task.id}`;
  const auditId = recordAuditWithSnapshot(
    db,
    memoryId,
    "edited",
    actor,
    reason,
    before,
    after ?? null,
  );

  return { audit_entry_id: auditId, target_id: memoryId, changed_fields: changed };
}

function rejectMemoryFromTask(
  db: RecallDb,
  task: MaintenanceTask,
  memoryId: string,
  before: NonNullable<ReturnType<typeof getMemory>>,
  actor: string,
  reasonText: string | undefined,
): ApplyOutcome {
  if (before.status === "rejected") {
    return { audit_entry_id: null, target_id: memoryId, changed_fields: [] };
  }
  const now = new Date().toISOString();
  db.update(memories)
    .set({ status: "rejected", confidence: 0, dedupe_key: null, updated_at: now })
    .where(eq(memories.id, memoryId))
    .run();
  queueMemoryEmbeddingSync(db, memoryId);
  const after = getMemory(db, memoryId);
  const reason = reasonText
    ? `${task.kind}:reject:${task.id}:${reasonText.slice(0, 200)}`
    : `${task.kind}:reject:${task.id}`;
  const auditId = recordAuditWithSnapshot(
    db,
    memoryId,
    "rejected",
    actor,
    reason,
    before,
    after ?? null,
  );
  return { audit_entry_id: auditId, target_id: memoryId, changed_fields: ["status"] };
}

interface MergeCandidate {
  id: string;
  text: string;
  scope: string;
  path_scope: string | null;
}

export function applyMergeDuplicates(
  db: RecallDb,
  task: MaintenanceTask,
  result: MergeDuplicatesResult,
  byAgent = false,
): ApplyOutcome {
  const payload = task.payload as { candidates?: MergeCandidate[] };
  const candidates = payload.candidates ?? [];
  if (candidates.length < 2) {
    throw new ApplyError("merge_duplicates payload needs ≥2 candidates", "invalid-state");
  }

  const winnerId = result.winner_id;
  if (!candidates.some((c) => c.id === winnerId)) {
    throw new ApplyError(`winner_id ${winnerId} not in candidates`, "invalid-state");
  }

  const winner = getMemory(db, winnerId);
  if (!winner) throw new ApplyError(`winner ${winnerId} not found`, "target-missing");
  // Editing or superseding a UMP source record from an LLM merge would alter
  // or tombstone the stored protocol record. Producers already keep UMP rows
  // out of clusters; this guards tasks enqueued before that exclusion.
  if (isUmpSourceRecord(winner)) {
    throw new ApplyError(`winner ${winnerId} is a UMP source record`, "invalid-state");
  }
  const others = candidates
    .flatMap(({ id }) => (id === winnerId ? [] : getMemory(db, id) ?? []))
    .filter(({ status }) => status !== "rejected");
  // The user's own words do not give way to what an agent reported, and nothing of a report gets into them.
  if (!isUsersOwn(winner) && others.some(isUsersOwn)) {
    throw new ApplyError(`winner ${winnerId} is not what the user said`, "invalid-state");
  }
  const keepsItsWords = isUsersOwn(winner) && !others.every(isUsersOwn);

  const now = new Date().toISOString();
  const changed: string[] = [];
  const actor = `maintenance:${task.claimed_by ?? "unknown"}`;

  // A new wording that changes a detail is not the winner's statement.
  const winnerText = result.winner_text
    && !changedDetail(winner.text, result.winner_text, "rule")
    ? result.winner_text
    : winner.text;
  // Update winner if requested.
  const next: Wording = keepsItsWords ? winner : {
    text: winnerText,
    scope: (result.winner_scope as MemoryItem["scope"] | undefined) ?? winner.scope,
    path_scope: result.winner_path_scope !== undefined ? (result.winner_path_scope ?? null) : winner.path_scope,
  };

  const winnerChanged = next.text !== winner.text
    || next.scope !== winner.scope
    || next.path_scope !== winner.path_scope;

  if (winnerChanged) {
    db.update(memories)
      .set({
        ...reworded(winner, next, byAgent),
        updated_at: now,
        last_validated_at: now,
      })
      .where(eq(memories.id, winnerId))
      .run();
    queueMemoryEmbeddingSync(db, winnerId);

    const after = getMemory(db, winnerId);
    recordAuditWithSnapshot(
      db,
      winnerId,
      "edited",
      actor,
      `merged_winner:${task.id}`,
      winner,
      after ?? null,
    );
    changed.push(`winner:${winnerId}`);
  }

  // Reject losers with supersedes=winner.
  for (const cand of candidates) {
    if (cand.id === winnerId) continue;
    const loser = getMemory(db, cand.id);
    if (!loser) continue;
    if (loser.status === "rejected") continue;
    // A UMP source record is never a merge loser: rejecting it would read as
    // a UMP tombstone and retention would delete the protocol record.
    if (isUmpSourceRecord(loser)) continue;
    // Older tasks can still hold pairs the guard now holds apart; such a
    // loser says something different and stays as it is.
    if (mergeConflict(winner, loser.text)) continue;

    db.update(memories)
      .set({
        status: "rejected",
        supersedes: winnerId,
        dedupe_key: null,
        updated_at: now,
      })
      .where(eq(memories.id, cand.id))
      .run();
    queueMemoryEmbeddingSync(db, cand.id);

    const afterLoser = getMemory(db, cand.id);
    recordAuditWithSnapshot(
      db,
      cand.id,
      "rejected",
      actor,
      `merged_into:${winnerId}:${task.id}`,
      loser,
      afterLoser ?? null,
    );
    changed.push(`loser:${cand.id}`);
  }

  return {
    audit_entry_id: null,
    target_id: winnerId,
    changed_fields: changed,
  };
}

/** Store a written note unless the memory gained one meanwhile; never overwrite. */
export function applyNoteMemory(
  db: RecallDb,
  task: MaintenanceTask,
  result: NoteMemoryResult,
): ApplyOutcome {
  const memoryId = (task.payload as { memory_id?: string }).memory_id;
  if (!memoryId) throw new ApplyError("payload missing memory_id", "invalid-state");
  const before = getMemory(db, memoryId);
  if (!before) throw new ApplyError(`memory ${memoryId} not found`, "target-missing");
  if (before.note || !result.affects?.trim()) {
    return { audit_entry_id: null, target_id: memoryId, changed_fields: [] };
  }
  setMemoryNote(db, memoryId, result.affects);
  return { audit_entry_id: null, target_id: memoryId, changed_fields: ["note"] };
}
