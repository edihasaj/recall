import { eq, sql } from "drizzle-orm";
import {
  asReports,
  EXPLICIT_CONFIRM_CONTEXT,
  hasNonDurableProvenance,
  hasUsersYes,
  isUmpSourceRecord,
  isUserWritten,
} from "../capture/provenance.js";
import { isHighRiskRule } from "../capture/correction-detect.js";
import type { RecallDb } from "../db/client.js";
import { memories } from "../db/schema.js";
import { memoryDedupeKey } from "./dedupe.js";
import { recordAudit } from "../audit/trail.js";
import { queueMemoryEmbeddingSync } from "../embeddings/embeddings.js";
import { safeIngestMemoryById } from "../graph/ingest.js";
import {
  CONFIDENCE,
  PROMOTION,
  type MemoryItem,
  type EvidenceEntry,
  type CaptureContext,
} from "../types.js";
import { lineThatSays, liveConfidence, statusFromConfidence } from "./memory-create.js";
import { getMemory } from "./memory-query.js";
export { statusFromConfidence, createMemory, setMemoryNote } from "./memory-create.js";
export type { CreateMemoryInput } from "./memory-create.js";
export { getMemory, queryMemories, listMemories, listRepos } from "./memory-query.js";
export { recordFeedback, getMemoryFeedback, getMemoryFeedbackSummaries, FEEDBACK_MATURITY, feedbackWeightedScore } from "./memory-feedback.js";
export type { FeedbackSummary } from "./memory-feedback.js";

export function promoteMemory(
  db: RecallDb,
  id: string,
  reason: "explicit_confirm" | "repeat_correction" | "review_feedback" | "passive_gain",
  evidence?: EvidenceEntry,
): boolean {
  const mem = getMemory(db, id);
  if (!mem) return false;
  if (mem.status === "rejected") return false; // must use reactivate
  // Full UMP records are source assertions. Confirming their evidence must not
  // silently turn them into automatic coding instructions.
  if (isUmpSourceRecord(mem)) return false;
  if (reason !== "explicit_confirm" && hasNonDurableProvenance(mem)) return false;
  if (reason !== "explicit_confirm" && mem.status !== "active" && waitsForTheUser(mem)) return false;

  let newConfidence: number;
  if (reason === "explicit_confirm") {
    newConfidence = Math.max(mem.confidence, PROMOTION.EXPLICIT_CONFIRM);
  } else if (reason === "repeat_correction") {
    newConfidence = Math.min(1, mem.confidence + PROMOTION.REPEAT_CORRECTION);
  } else if (reason === "review_feedback") {
    newConfidence = Math.min(1, mem.confidence + PROMOTION.REVIEW_FEEDBACK);
  } else {
    newConfidence = Math.min(1, mem.confidence + PROMOTION.PASSIVE_GAIN);
  }

  const newStatus = statusFromConfidence(newConfidence);
  const now = new Date().toISOString();

  const newEvidence = evidence
    ? [...mem.evidence, evidence]
    : mem.evidence;

  db.update(memories)
    .set({
      confidence: newConfidence,
      status: newStatus,
      evidence: newEvidence as any,
      auto_inject: true,
      updated_at: now,
      last_validated_at: now,
    })
    .where(eq(memories.id, id))
    .run();

  queueMemoryEmbeddingSync(db, id);

  // A memory only enters the (verified-only) knowledge graph once it becomes
  // active. Ingest on the candidate→active transition so promoted memories
  // appear without waiting for the next daemon restart / reconcile.
  if (newStatus === "active" && mem.status !== "active") {
    safeIngestMemoryById(db, id);
  }
  return true;
}

/** What is risky, and what nobody knows the place of, only becomes active by the user's own yes, however often it was said. */
const waitsForTheUser = (memory: MemoryItem): boolean =>
  (memory.capture_context?.scope_unresolved === true || isHighRiskRule(memory.text)) && !hasUsersYes(memory);

export function demoteMemory(
  db: RecallDb,
  id: string,
  _reason: string,
): boolean {
  const mem = getMemory(db, id);
  if (!mem) return false;

  const newConfidence = liveConfidence(mem.confidence - 0.3);
  const newStatus = statusFromConfidence(newConfidence);
  const now = new Date().toISOString();

  db.update(memories)
    .set({
      confidence: newConfidence,
      status: newStatus === "transient" ? "candidate" : newStatus, // don't lose it completely
      updated_at: now,
    })
    .where(eq(memories.id, id))
    .run();

  queueMemoryEmbeddingSync(db, id);
  return true;
}

export type DemoteGlobalResult =
  | { ok: true; outcome: "rescoped" | "rejected"; memory: MemoryItem }
  | { ok: false; reason: "not_found" | "not_global" };

export function demoteGlobalMemory(
  db: RecallDb,
  id: string,
  opts: { repo?: string | null } = {},
): DemoteGlobalResult {
  const mem = getMemory(db, id);
  if (!mem) return { ok: false, reason: "not_found" };
  if (mem.scope !== "global") return { ok: false, reason: "not_global" };

  const targetRepo = opts.repo?.trim() || null;
  const now = new Date().toISOString();

  if (targetRepo) {
    const newDedupe = memoryDedupeKey({
      type: mem.type,
      scope: "repo",
      repo: targetRepo,
      path_scope: mem.path_scope,
      text: mem.text,
    });
    db.update(memories)
      .set({
        scope: "repo",
        repo: targetRepo,
        dedupe_key: lineThatSays(db, newDedupe) ? null : newDedupe,
        updated_at: now,
      })
      .where(eq(memories.id, id))
      .run();
  } else {
    db.update(memories)
      .set({
        status: "rejected",
        confidence: 0,
        dedupe_key: null,
        last_validated_at: now,
        updated_at: now,
      })
      .where(eq(memories.id, id))
      .run();
  }

  queueMemoryEmbeddingSync(db, id);
  const updated = getMemory(db, id)!;
  return { ok: true, outcome: targetRepo ? "rescoped" : "rejected", memory: updated };
}

/** These only tidy up. What a scan or a model takes away here says nothing about the same words on another computer. */
const TIDIES_UP = /^(?:system|scan_retraction|tool_outcome|maintenance:.*)$/;

/**
 * Reject a memory.
 *
 * `actor` records who decided. This matters beyond bookkeeping: a rejection a
 * human issued becomes a "never capture this again" exemplar for the capture
 * path, while a machine retirement (staleness, policy, pruning) must not. This
 * function previously wrote no audit row at all, so provenance was simply
 * absent for most rejections and the capture path had to guess — it guessed
 * "human", which turned routine cleanup into permanent capture blocks.
 *
 * Defaults to "system" so an unattributed caller is never mistaken for a
 * deliberate human verdict.
 *
 * `at` is when the user decided against it, or null when he did not. The other
 * computers compare that time with what he said there, so it stays while
 * `updated_at` moves with each sync.
 */
export function rejectMemory(
  db: RecallDb,
  id: string,
  actor = "system",
  at: Date | null = TIDIES_UP.test(actor) ? null : new Date(),
): boolean {
  const mem = getMemory(db, id);
  if (!mem) return false;

  const beforeSnapshot = JSON.stringify(mem);

  db.update(memories)
    .set({
      status: "rejected",
      dedupe_key: null,
      updated_at: new Date().toISOString(),
      ...(at ? { confidence: 0, last_validated_at: at.toISOString() } : {}),
    })
    .where(eq(memories.id, id))
    .run();

  recordAudit(db, id, "rejected", actor, null, beforeSnapshot);

  queueMemoryEmbeddingSync(db, id);
  return true;
}

export function confirmMemory(db: RecallDb, id: string): boolean {
  return promoteMemory(db, id, "explicit_confirm", {
    type: "session_correction",
    session: "cli",
    timestamp: new Date().toISOString(),
    context: EXPLICIT_CONFIRM_CONTEXT,
  });
}

export function reactivateMemory(
  db: RecallDb,
  id: string,
  evidence: EvidenceEntry,
): boolean {
  const mem = getMemory(db, id);
  if (!mem) return false;
  if (mem.status !== "rejected") return false;

  const now = new Date().toISOString();
  const dedupeKey = memoryDedupeKey(mem);
  if (lineThatSays(db, dedupeKey)) return false;

  db.update(memories)
    .set({
      status: "candidate",
      confidence: CONFIDENCE.TRANSIENT_MAX + 0.05,
      dedupe_key: dedupeKey,
      // What the user said before he rejected it is not his word any more.
      evidence: [...asReports(mem.evidence), evidence] as any,
      updated_at: now,
    })
    .where(eq(memories.id, id))
    .run();

  queueMemoryEmbeddingSync(db, id);
  return true;
}

export function appendEvidence(
  db: RecallDb,
  id: string,
  evidence: EvidenceEntry,
): boolean {
  const mem = getMemory(db, id);
  if (!mem) return false;
  const known = hasEquivalentEvidence(mem.evidence, evidence);
  const entries = known ? saidAgain(mem.evidence, evidence) : [...mem.evidence, evidence];
  if (!entries) return true;

  const now = new Date().toISOString();
  db.update(memories)
    .set({
      evidence: entries as any,
      // What a scan had found is his line from the moment he says it himself.
      ...(isUserWritten(evidence) && mem.source !== "user_reported_review" ? { source: "user_correction" as const } : {}),
      updated_at: now,
      last_validated_at: now,
    })
    .where(eq(memories.id, id))
    .run();

  return true;
}

// An archived memory (auto_inject cleared by the stale-archiver) that the user
// teaches again is, by definition, relevant again. Reinforcement puts it back
// into automatic injection instead of leaving it retrievable-but-silent.
export function restoreAutoInject(db: RecallDb, id: string): boolean {
  const mem = getMemory(db, id);
  if (!mem || mem.auto_inject || hasNonDurableProvenance(mem)) return false;

  db.update(memories)
    .set({ auto_inject: true, updated_at: new Date().toISOString() })
    .where(eq(memories.id, id))
    .run();
  return true;
}

export function updateMemoryCaptureContext(
  db: RecallDb,
  id: string,
  captureContext: CaptureContext,
): boolean {
  const mem = getMemory(db, id);
  if (!mem) return false;

  db.update(memories)
    .set({
      capture_context: captureContext as any,
      updated_at: new Date().toISOString(),
    })
    .where(eq(memories.id, id))
    .run();

  return true;
}

export function incrementMemoryRepetition(
  db: RecallDb,
  id: string,
): boolean {
  const mem = getMemory(db, id);
  if (!mem) return false;

  db.update(memories)
    .set({
      repetition_count: sql`repetition_count + 1`,
      updated_at: new Date().toISOString(),
    })
    .where(eq(memories.id, id))
    .run();

  return true;
}

export function countDistinctCorrectionSessions(mem: MemoryItem): number {
  const sessions = new Set<string>();

  for (const entry of mem.evidence) {
    if (entry.type === "session_correction") {
      sessions.add(entry.session);
    } else if (entry.type === "repeated_correction") {
      for (const session of entry.sessions) {
        sessions.add(session);
      }
    }
  }

  return sessions.size;
}




/**
 * The user said it again in the same session. It still counts once, but this is now
 * the last time he said it, and the later one of two contradicting memories holds.
 * Null when nothing changed.
 */
function saidAgain(existing: EvidenceEntry[], next: EvidenceEntry): EvidenceEntry[] | null {
  if (next.type !== "session_correction" || !isUserWritten(next)) return null;
  const index = existing.findIndex((entry) =>
    entry.type === "session_correction" && entry.session === next.session && isUserWritten(entry));
  const before = existing[index];
  if (before?.type !== "session_correction") return null;
  const said_again_at = next.said_again_at ?? next.timestamp;
  if (Date.parse(said_again_at) <= Date.parse(before.said_again_at ?? before.timestamp)) return null;
  return existing.map((entry, at) => at === index ? { ...before, said_again_at } : entry);
}

function hasEquivalentEvidence(
  existing: EvidenceEntry[],
  next: EvidenceEntry,
): boolean {
  return existing.some((entry) => {
    if (entry.type !== next.type) return false;

    if (entry.type === "session_correction" && next.type === "session_correction") {
      if (entry.session !== next.session) return false;
      // The first word of his own is news, whatever an agent or a program said in that session before.
      return isUserWritten(entry) || !isUserWritten(next);
    }

    if (entry.type === "review_feedback" && next.type === "review_feedback") {
      return entry.reviewer === next.reviewer && entry.context === next.context;
    }

    if (entry.type === "repo_scan" && next.type === "repo_scan") {
      return entry.file === next.file;
    }

    if (entry.type === "repeated_correction" && next.type === "repeated_correction") {
      return entry.sessions.join("|") === next.sessions.join("|");
    }

    return false;
  });
}
