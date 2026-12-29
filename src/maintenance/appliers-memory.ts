import { eq } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { memories } from "../db/schema.js";
import { appendEvidence, getMemory, incrementMemoryRepetition, setMemoryNote } from "../models/memory.js";
import { asReports, isConfirmedByUser, isUmpSourceRecord, isUserWritten, isUsersOwn, lastSaidAt } from "../capture/provenance.js";
import { mergeConflict, rewordingConflict } from "../capture/merge-guard.js";
import { recordAuditWithSnapshot } from "../audit/trail.js";
import { queueMemoryEmbeddingSync } from "../embeddings/embeddings.js";
import { confirmWhenSaidAgain } from "../capture/said-again.js";
import { sessionListGroup } from "../compiler/session-list.js";
import { getRepoQualityProfile } from "../repo/quality.js";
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

/** A model may put it in better words. When they say something else, the old ones stay. */
function betterWords(said: MemoryItem, reworded: string, others: readonly MemoryItem[] = []): string {
  const around = [said, ...others].flatMap(({ text, evidence, capture_context }) =>
    [text, capture_context?.prev_assistant_text ?? "", ...evidence.map((entry) => ("context" in entry ? entry.context : null) ?? "")]);
  return rewordingConflict(said, reworded, around.join("\n")) ? said.text : reworded;
}

/** Whether something that holds at this place also holds where the memory does. */
function holdsFor(memory: MemoryItem, path_scope: string | null): boolean {
  return path_scope === null || path_scope === memory.path_scope;
}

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
  const newText = betterWords(before, result.refined_text);
  if (before.text !== newText) changed.push("text");
  if (before.scope !== result.scope) changed.push("scope");
  const newPathScope = result.path_scope ?? null;
  if (before.path_scope !== newPathScope) changed.push("path_scope");

  if (changed.length === 0) {
    return { audit_entry_id: null, target_id: memoryId, changed_fields: [] };
  }

  const now = new Date().toISOString();
  db.update(memories)
    .set({
      ...reworded(before, { text: newText, scope: result.scope, path_scope: newPathScope }, byAgent),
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
  const newText = betterWords(before, result.cleaned_text ?? before.text);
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
  // What the user confirmed or said twice is not for a model to throw out.
  if (before.status === "rejected" || isConfirmedByUser(before)) {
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

  const chosen = getMemory(db, winnerId);
  if (!chosen) throw new ApplyError(`winner ${winnerId} not found`, "target-missing");
  // Editing or superseding a UMP source record from an LLM merge would alter
  // or tombstone the stored protocol record. Producers already keep UMP rows
  // out of clusters; this guards tasks enqueued before that exclusion.
  if (isUmpSourceRecord(chosen)) {
    throw new ApplyError(`winner ${winnerId} is a UMP source record`, "invalid-state");
  }
  const others = candidates.filter(({ id }) => id !== winnerId && result.same_ids.includes(id));
  const same = [chosen, ...others.flatMap(({ id }) => getMemory(db, id) ?? [])]
    .filter((memory) => memory.status !== "rejected" && !isUmpSourceRecord(memory));
  // The model says which ones are the same. It can be wrong, and then the user has changed his mind. So what he said last
  // stays: of those on the list of a session, else of his own words. Only among reports the model's choice counts.
  const winner = saidLast(same.filter((memory) => sessionListGroup(memory) !== null)) ?? saidLast(same.filter(isUsersOwn)) ?? same[0];
  const losers = same.filter((memory) => memory !== winner && givesWayTo(winner!, memory) && !mergeConflict(winner!, memory.text));
  if (!winner || losers.length === 0) return { audit_entry_id: null, target_id: winnerId, changed_fields: [] };
  // Better words are meant for the chosen one, and nothing of a report gets into the user's own.
  const keepsItsWords = winner !== chosen || (isUsersOwn(winner) && !losers.every(isUsersOwn));

  const now = new Date().toISOString();
  const changed: string[] = [];
  const actor = `maintenance:${task.claimed_by ?? "unknown"}`;

  // Where it holds is what the user said. Joining two sentences does not change that, so winner_scope is not used.
  const text = result.winner_text && !keepsItsWords ? betterWords(winner, result.winner_text, losers) : winner.text;
  if (text !== winner.text) {
    db.update(memories)
      .set({
        ...reworded(winner, { text, scope: winner.scope, path_scope: winner.path_scope }, byAgent),
        updated_at: now,
        last_validated_at: now,
      })
      .where(eq(memories.id, winner.id))
      .run();
    queueMemoryEmbeddingSync(db, winner.id);
  }
  takeOver(db, winner, losers, byAgent);
  // A session in which only an agent reported it is no second time, and neither is what an agent's merge brought.
  const isConfirmed = isConfirmedByUser(getMemory(db, winner.id)!)
    && confirmWhenSaidAgain(db, winner.id, getRepoQualityProfile(db, winner.repo ?? undefined).repeat_sessions_required);

  const after = getMemory(db, winner.id) ?? null;
  const isChanged = JSON.stringify(after) !== JSON.stringify(winner);
  const auditId = isChanged
    ? recordAuditWithSnapshot(db, winner.id, isConfirmed ? "promoted" : "edited", actor, `merged_winner:${task.id}`, winner, after)
    : null;
  if (isChanged) changed.push(`winner:${winner.id}`);

  // Reject losers with supersedes=winner.
  for (const loser of losers) {
    db.update(memories)
      .set({
        status: "rejected",
        supersedes: winner.id,
        dedupe_key: null,
        updated_at: now,
      })
      .where(eq(memories.id, loser.id))
      .run();
    queueMemoryEmbeddingSync(db, loser.id);

    const afterLoser = getMemory(db, loser.id);
    recordAuditWithSnapshot(
      db,
      loser.id,
      "rejected",
      actor,
      `merged_into:${winner.id}:${task.id}`,
      loser,
      afterLoser ?? null,
    );
    changed.push(`loser:${loser.id}`);
  }

  return {
    audit_entry_id: auditId,
    target_id: winner.id,
    changed_fields: changed,
  };
}

const saidLast = (memories: readonly MemoryItem[]): MemoryItem | undefined =>
  memories.reduce<MemoryItem | undefined>((last, next) => (last && lastSaidAt(last) >= lastSaidAt(next) ? last : next), undefined);

/**
 * A report gives way. Of the user's own words only what he said once, and not after the winner, and when it is known
 * for both where they hold, or for none.
 */
function givesWayTo(winner: MemoryItem, memory: MemoryItem): boolean {
  if (!holdsFor(memory, winner.path_scope)) return false;
  if (!isUsersOwn(memory)) return true;
  return !isConfirmedByUser(memory) && lastSaidAt(memory) <= lastSaidAt(winner)
    && !memory.capture_context?.scope_unresolved === !winner.capture_context?.scope_unresolved;
}

/** When and where the user said the others is what he said of the winner now. So two sessions count as two, also in other words. */
function takeOver(db: RecallDb, winner: MemoryItem, losers: readonly MemoryItem[], byAgent: boolean): void {
  const known = new Set(winner.evidence.flatMap((entry) => entry.type === "session_correction" ? [entry.session] : []));
  for (const entry of losers.flatMap(({ evidence }) => evidence.filter(isUserWritten))) {
    appendEvidence(db, winner.id, byAgent ? asReports([entry])[0]! : entry);
    if (entry.type !== "session_correction" || known.has(entry.session)) continue;
    known.add(entry.session);
    incrementMemoryRepetition(db, winner.id);
  }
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
