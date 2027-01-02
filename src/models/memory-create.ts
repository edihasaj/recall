import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { isHighRiskRule } from "../capture/correction-detect.js";
import { hasUsersYes, isUnplaced } from "../capture/provenance.js";
import type { RecallDb } from "../db/client.js";
import { memories } from "../db/schema.js";
import { memoryDedupeKey } from "./dedupe.js";
import { normalizeNote } from "./retrieval-text.js";
import { queueMemoryEmbeddingSync } from "../embeddings/embeddings.js";
import {
  CONFIDENCE,
  type MemoryItem,
  type MemoryStatus,
  type MemoryType,
  type MemoryScope,
  type MemorySource,
  type EvidenceEntry,
  type CaptureContext,
} from "../types.js";

/** What is risky, and what nobody knows the place of, only becomes active by the user's own yes, however often it was said. */
export const waitsForTheUser = (memory: MemoryItem): boolean => isUnplaced(memory) || (isHighRiskRule(memory.text) && !hasUsersYes(memory));

// --- Create ---


export interface CreateMemoryInput {
  type: MemoryType;
  text: string;
  scope: MemoryScope;
  path_scope?: string | null;
  repo?: string | null;
  source: MemorySource;
  confidence?: number;
  evidence?: EvidenceEntry[];
  capture_context?: CaptureContext | null;
  supersedes?: string | null;
  dedupe?: boolean;
  /** Whether this row can enter automatic instruction compilation. */
  auto_inject?: boolean;
  /** What this memory affects; see memories.note. */
  note?: string | null;
}

export function statusFromConfidence(confidence: number): MemoryStatus {
  if (confidence < CONFIDENCE.TRANSIENT_MAX) return "transient";
  if (confidence < CONFIDENCE.CANDIDATE_MAX) return "candidate";
  return "active";
}

/** Only what the user himself threw out has no confidence at all. The other computers know it by that. */
export const liveConfidence = (confidence: number): number => Math.max(0.01, Math.min(1, confidence));

/** Where a memory is stored. A rule for every repo is stored without one. */
export function storedPlace(input: Pick<CreateMemoryInput, "scope" | "repo" | "path_scope">): {
  scope: MemoryScope;
  repo: string | null;
  path_scope: string | null;
} {
  const repo = input.repo ?? null;
  const path_scope = input.path_scope ?? null;
  let scope = input.scope;
  if (scope === "path" && !path_scope) scope = "repo";
  if (scope === "repo" && !repo) scope = "global";
  return scope === "global" ? { scope, repo: null, path_scope: null } : { scope, repo, path_scope };
}

/**
 * The line that says these words, when there is one. A line that Recall Cloud has rejected or reworded comes back with
 * the key of its old words, and one that now holds for a single folder keeps the key of the whole project. None of them
 * says it any more, so it gives the key away. Before, whatever the user said again in these words was lost in it: 705
 * rejected lines of one store still held their key.
 */
export function lineThatSays(db: RecallDb, key: string): typeof memories.$inferSelect | null {
  const holder = db.select().from(memories).where(eq(memories.dedupe_key, key)).get();
  if (!holder || (holder.status !== "rejected" && memoryDedupeKey(holder) === key)) return holder ?? null;
  db.update(memories).set({ dedupe_key: null }).where(eq(memories.id, holder.id)).run();
  return null;
}

export function createMemory(db: RecallDb, input: CreateMemoryInput): string {
  const now = new Date().toISOString();
  const id = randomUUID();
  const confidence = input.confidence ?? 0.35; // default: low candidate
  const status = statusFromConfidence(confidence);
  const { scope, repo, path_scope: pathScope } = storedPlace(input);
  const dedupeKey = input.dedupe === false
    ? null
    : memoryDedupeKey({
        type: input.type,
        scope,
        repo,
        path_scope: pathScope,
        text: input.text,
      });

  const note = normalizeNote(input.note);
  if (dedupeKey) {
    // A scan finds the same facts each time. For it, a line that was rejected or reworded still stands for them.
    const existing = input.source === "user_correction" || input.source === "user_reported_review"
      ? lineThatSays(db, dedupeKey)
      : db.select().from(memories).where(eq(memories.dedupe_key, dedupeKey)).get();
    if (existing && existing.status !== "rejected") {
      // A repeat capture can carry the note the first one lacked.
      if (note && !existing.note) setMemoryNote(db, existing.id, note);
      return existing.id;
    }
  }

  // onConflictDoNothing closes the TOCTOU window between the pre-check SELECT
  // and this INSERT: when two writers race (e.g. concurrent Claude + Codex
  // session-start scans bootstrapping the same repo), both pass the SELECT
  // above, then one INSERT wins and the other previously threw
  // "UNIQUE constraint failed: memories.dedupe_key", crashing the whole hook.
  const result = db.insert(memories)
    .values({
      id,
      type: input.type,
      text: input.text,
      scope,
      path_scope: pathScope,
      repo,
      status,
      confidence,
      source: input.source,
      evidence: (input.evidence ?? []) as any,
      capture_context: input.capture_context ? input.capture_context as any : null,
      note,
      supersedes: input.supersedes ?? null,
      dedupe_key: dedupeKey,
      created_at: now,
      updated_at: now,
      last_validated_at: null,
      last_injected_at: null,
      injection_count: 0,
      override_count: 0,
      repetition_count: 0,
      auto_inject: input.auto_inject ?? true,
    })
    .onConflictDoNothing({ target: memories.dedupe_key })
    .run();

  if (dedupeKey && result.changes === 0) {
    // Lost the race (or a stale rejected row still holds the key): return the
    // existing memory's id rather than the uninserted one, and don't queue an
    // embedding for a row that was never written.
    const winner = db.select().from(memories)
      .where(eq(memories.dedupe_key, dedupeKey))
      .get();
    if (winner) return winner.id;
  }

  queueMemoryEmbeddingSync(db, id);
  return id;
}

/**
 * Set or replace what a memory affects, then refresh its keyword index row and
 * embedding, both of which cover the note. Returns false for an unknown id.
 */
export function setMemoryNote(db: RecallDb, id: string, note: string | null): boolean {
  const result = db.update(memories)
    .set({ note: normalizeNote(note), updated_at: new Date().toISOString() })
    .where(eq(memories.id, id))
    .run();
  if (result.changes === 0) return false;
  queueMemoryEmbeddingSync(db, id); // also refreshes the keyword index
  return true;
}

