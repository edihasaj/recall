import { and, eq } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { auditTrail } from "../db/schema.js";
import { findSemanticDuplicates, findSimilarRejectedExemplar, loadEmbeddingConfigFromEnv } from "../embeddings/embeddings.js";
import { normalizeDedupeText } from "../models/dedupe.js";
import { storedPlace, type CreateMemoryInput } from "../models/memory-create.js";
import { queryMemories } from "../models/memory.js";
import { closestStatement, mayRepeat, type ClosestStatement } from "./merge-guard.js";
import { isUmpSourceRecord } from "./provenance.js";
import { isFinishedWorkMemory } from "../models/finished-work.js";

// --- Text similarity (simple word overlap) ---

function textSimilarity(a: string, b: string): number {
  const wordsA = new Set(a.toLowerCase().split(/\s+/));
  const wordsB = new Set(b.toLowerCase().split(/\s+/));
  const intersection = [...wordsA].filter((w) => wordsB.has(w));
  const union = new Set([...wordsA, ...wordsB]);
  return intersection.length / union.size; // Jaccard similarity
}

// Phase D MVP: rejection-feedback exemplar matching. Every memory the user
// rejected becomes a "do not capture this kind of thing" exemplar. Before
// creating a new candidate, lexical-Jaccard the candidate text against all
// rejected user_corrections — skip when a similar one already exists. Cold
// start is safe (empty exemplar pool → no blocks). Semantic-paraphrase
// matching via embeddings is deferred until rejected memories carry
// embeddings of their own.
const REJECTED_EXEMPLAR_THRESHOLD = 0.7;
const REJECTED_EXEMPLAR_SEMANTIC_THRESHOLD = 0.85;

// Only rejections that carry a human judgement are exemplars. A memory the
// janitor retired on its own (staleness, retention) says nothing about
// whether the user wants the rule — treating those as exemplars created a
// doom loop: a good rule expired, and the user's attempt to teach it again
// was blocked as "similar to something rejected".
//
// This is a positive test on purpose. It previously blocklisted known machine
// actors and treated everything else as a human verdict — including a
// rejection carrying no audit row at all. Most rejections carry no audit row,
// so that inverted the intent: on a real database 1213 of 2341 rejected
// corrections became "never capture this again" exemplars that no human ever
// chose, against the 27 actually rejected by hand. Absence of evidence is not
// a human judgement, so an unattributed rejection now blocks nothing.
//
// `mcp` and `cli` are the two surfaces a reject is issued through by hand;
// every other actor is machinery (auto-pruner, cleanup_script, cloud-sync,
// system, and the maintenance:* family).
const HUMAN_REJECTION_ACTORS = ["mcp", "cli"];

function isHumanRejection(db: RecallDb, memoryId: string): boolean {
  // "Did a human ever reject this", not "who rejected it last". A single
  // rejection can now leave two audit rows — rejectMemory writes one and an
  // attributing caller may write another in the same millisecond — and
  // ISO timestamps have no sub-millisecond ordering, so picking the latest row
  // would be a coin flip. Existence is both deterministic and the question
  // actually being asked.
  const rows = db
    .select({ actor: auditTrail.actor })
    .from(auditTrail)
    .where(and(eq(auditTrail.memory_id, memoryId), eq(auditTrail.action, "rejected")))
    .all();
  return rows.some((row) => HUMAN_REJECTION_ACTORS.includes(row.actor));
}

export function isSimilarToRejectedFragment(
  db: RecallDb,
  text: string,
  threshold = REJECTED_EXEMPLAR_THRESHOLD,
): boolean {
  const rejected = queryMemories(db, { status: "rejected" })
    .filter((m) => (m.source === "user_correction" || m.source === "user_reported_review") && !isFinishedWorkMemory(m));
  for (const exemplar of rejected) {
    if (textSimilarity(text, exemplar.text) < threshold) continue;
    if (!isHumanRejection(db, exemplar.id)) continue;
    return true;
  }
  return false;
}

// Phase D.next: semantic-paraphrase check. Async because it generates an
// embedding for the candidate. Lexical Jaccard is the cheap pre-pass; if it
// already matched, skip the embedding cost. When no embedding provider is
// configured, returns false (no-op fallback to lexical-only).
export async function isSimilarToRejectedFragmentSemantic(
  db: RecallDb,
  text: string,
  options: { lexicalThreshold?: number; semanticThreshold?: number } = {},
): Promise<boolean> {
  const lexicalT = options.lexicalThreshold ?? REJECTED_EXEMPLAR_THRESHOLD;
  const semanticT = options.semanticThreshold ?? REJECTED_EXEMPLAR_SEMANTIC_THRESHOLD;

  if (isSimilarToRejectedFragment(db, text, lexicalT)) return true;

  const config = loadEmbeddingConfigFromEnv();
  if (!config) return false;

  // Same rule as the lexical pass: only a rejection a human actually issued is
  // an exemplar. Without narrowing the pool the semantic path would re-admit
  // every unattributed rejection the lexical pass just stopped trusting.
  const match = await findSimilarRejectedExemplar(db, text, config, semanticT, (id) =>
    isHumanRejection(db, id),
  );
  return match != null;
}

export async function findDuplicateMemory(
  db: RecallDb,
  capture: Pick<CreateMemoryInput, "type" | "text" | "scope" | "repo" | "path_scope">,
  threshold: number,
): Promise<ClosestStatement | undefined> {
  const { type, text } = capture;
  // Look where createMemory would store it: a rule for every repo has none, also when it is said inside one.
  const place = storedPlace(capture);
  const repo = place.repo ?? undefined;
  // No-repo (global-scope) captures dedup against the other no-repo memories.
  // Bailing out here instead lets every paraphrase of a global rule become a
  // fresh memory the user has to reject again.
  const existing = queryMemories(db, repo ? { repo } : {})
    .filter((m) => (repo ? true : m.repo == null))
    .filter((m) => m.status !== "rejected" && mayRepeat(m, { type, path_scope: place.path_scope }))
    // A UMP source record is a protocol assertion, not a capture target:
    // merging a correction into it would overwrite its stored record.
    .filter((m) => !isUmpSourceRecord(m));

  // createMemory returns the existing memory when only case, spaces or the final
  // punctuation differ. That is a repeat too, and it has to be counted as one.
  const words = normalizeDedupeText(text);
  const said = { text, path_scope: place.path_scope };
  const alike = existing.map((memory) => ({ memory, score: normalizeDedupeText(memory.text) === words ? 1 : textSimilarity(memory.text, text) }))
    .filter(({ score }) => score >= threshold)
    .sort((a, b) => b.score - a.score);
  if (alike.length > 0) return closestStatement(alike.map(({ memory }) => memory), said);

  const config = loadEmbeddingConfigFromEnv();
  if (!config) return undefined;

  // With no repo, the semantic index is unfiltered — post-filter to no-repo
  // rows so a global candidate never merges into a repo-scoped memory.
  const semantic = await findSemanticDuplicates(
    db,
    text,
    config,
    threshold,
    { repo, limit: 10 },
  );
  return closestStatement(semantic.flatMap(({ id }) => existing.find((memory) => memory.id === id) ?? []), said);
}
