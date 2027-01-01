/**
 * Hybrid and semantic search, cosine similarity and semantic dedup.
 */

import { eq, inArray } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { memories, memoryEmbeddings } from "../db/schema.js";
import type { EmbeddingConfig, MemoryItem } from "../types.js";
import { resolveProvider } from "./providers/index.js";
import { searchMemoryVecIndex } from "../vector/sqlite-vec.js";
import { searchMemoryFtsIndex } from "../vector/sqlite-fts.js";
import { generateHydeText } from "./hyde.js";
import { isRerankerEnabled, rerankCandidateMinSimilarity, rerankerTopK, rerankFtsMode, rerankPairs } from "./reranker.js";
import { retrievalText } from "../models/retrieval-text.js";
import { rowToMemory } from "../models/memory-row.js";
import { deserializeEmbedding, projectEmbeddingToIndex, shouldEmbedMemory } from "./embeddings-store.js";
import { isFinishedWorkCaptureContext } from "../models/finished-work.js";
import { generateEmbedding } from "./embeddings-generate.js";

const MIN_HYBRID_VECTOR_SIMILARITY = (() => {
  const raw = process.env.RECALL_HYBRID_MIN_SIM;
  if (!raw) return 0.7;
  const parsed = parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) return 0.7;
  return parsed;
})();

function lexicalRankToScore(rank: number, position: number): number {
  const safeRank = Number.isFinite(rank) ? Math.abs(rank) : position + 1;
  return 1 / (1 + safeRank + position);
}

const DEFAULT_LEX_WEIGHT = 0.35;
const DEFAULT_VEC_WEIGHT = 0.65;
const DEFAULT_RRF_K = 60;
// Slight lex bias picked by benchmark/fusion-sweep.ts on
// benchmark/data/recall-lme-e5-n60-tier1.json. With Porter+synonyms+prefix
// the FTS arm is strong enough to outperform vec on conversational
// haystacks; on coding rules the modest 1.25/0.75 split keeps vec
// contributing meaningfully for vague queries. 1:1 is the next-best option.
const DEFAULT_RRF_LEX_WEIGHT = 1.25;
const DEFAULT_RRF_VEC_WEIGHT = 0.75;

function readFloat(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? value : fallback;
}

export async function hybridSearch(
  db: RecallDb,
  query: string,
  config: EmbeddingConfig | null,
  options: { repo?: string; limit?: number } = {},
): Promise<Array<{
  memory: MemoryItem;
  score: number;
  similarity: number;
  lexical_score: number;
  /** Ordered and scored by the cross-encoder, which read the query and memory together. */
  reranked?: boolean;
}>> {
  const limit = options.limit ?? 10;
  // Without a re-ranker the similarity floor is the relevance check, so it is
  // high. With one, the floor only bounds the candidate pool: a memory that
  // matters without sharing words sits well below it, and the re-ranker makes
  // the relevance call instead.
  const reranking = isRerankerEnabled();
  const minSimilarity = !config
    ? null
    : reranking
      ? rerankCandidateMinSimilarity()
      : Math.max(config.similarity_threshold, MIN_HYBRID_VECTOR_SIMILARITY);

  // Pull a wider window (10x final limit, min 50) into each arm so RRF has
  // enough headroom to recombine. Old code pulled 2x/min-20 which starves the
  // fusion for natural-language queries where the right answer often sits at
  // rank 8–15 in one arm.
  const armLimit = Math.max(limit * 10, 50);
  const lexicalMatches = searchMemoryFtsIndex(db, query, {
    repo: options.repo,
    limit: armLimit,
    // With a re-ranker the lexical arm only gathers candidates, so any shared
    // word should count: notes carry the words a request uses, and the AND
    // join (every term must match) admitted the right memory to the top 50
    // in 66% of benchmark requests at 1,000 memories against 88% with OR.
    mode: reranking ? rerankFtsMode() : undefined,
  });
  // HyDE: if enabled and the query looks like a chat question, embed a
  // 1-sentence hypothetical answer instead of the question itself. Lex arm
  // keeps the original query (still want the original terms in BM25).
  const hydeText = config ? await generateHydeText(db, query) : null;
  const vecEmbedQuery = hydeText ?? query;
  const semanticMatches = config
    ? searchMemoryVecIndex(
        db,
        projectEmbeddingToIndex(
          await generateEmbedding(vecEmbedQuery, config, "query"),
          resolveProvider(config).metadata().index_dimensions,
        ),
        { repo: options.repo, limit: armLimit },
      )
    : [];

  const matchedIds = [...new Set([
    ...lexicalMatches.map((match) => match.memory_id),
    ...semanticMatches.map((match) => match.memory_id),
  ])];
  const rowsById = new Map(
    (matchedIds.length > 0
      ? db.select().from(memories).where(inArray(memories.id, matchedIds)).all()
      : [])
      .map((row) => [row.id, row]),
  );

  // RECALL_FUSION=weighted falls back to the legacy weighted-sum so the
  // ablation harness can compare on the same data.
  const fusionMode =
    process.env.RECALL_FUSION === "weighted" ? "weighted" : "rrf";
  const rrfK = readFloat("RECALL_RRF_K", DEFAULT_RRF_K);
  const rrfLexW = readFloat("RECALL_RRF_LEX_WEIGHT", DEFAULT_RRF_LEX_WEIGHT);
  const rrfVecW = readFloat("RECALL_RRF_VEC_WEIGHT", DEFAULT_RRF_VEC_WEIGHT);
  const lexW = readFloat("RECALL_LEX_WEIGHT", DEFAULT_LEX_WEIGHT);
  const vecW = readFloat("RECALL_VEC_WEIGHT", DEFAULT_VEC_WEIGHT);

  const merged = new Map<string, {
    memory: MemoryItem;
    similarity: number;
    lexical_score: number;
    score: number;
  }>();

  for (let i = 0; i < lexicalMatches.length; i++) {
    const match = lexicalMatches[i];
    const row = rowsById.get(match.memory_id);
    if (!row || !shouldEmbedMemory(row)) continue;

    const lexicalScore = lexicalRankToScore(match.lexical_rank, i);
    const initialScore =
      fusionMode === "rrf" ? (rrfLexW / (rrfK + i + 1)) : lexicalScore * lexW;
    merged.set(match.memory_id, {
      memory: rowToMemory(row),
      similarity: 0,
      lexical_score: lexicalScore,
      score: initialScore,
    });
  }

  for (let i = 0; i < semanticMatches.length; i++) {
    const match = semanticMatches[i];
    const row = rowsById.get(match.memory_id);
    if (!row || !shouldEmbedMemory(row)) continue;

    const similarity = Math.max(0, 1 - match.distance);
    if (minSimilarity !== null && similarity < minSimilarity) continue;

    const existing = merged.get(match.memory_id);
    const vecContribution =
      fusionMode === "rrf" ? (rrfVecW / (rrfK + i + 1)) : similarity * vecW;
    if (existing) {
      existing.similarity = similarity;
      existing.score += vecContribution;
    } else {
      merged.set(match.memory_id, {
        memory: rowToMemory(row),
        similarity,
        lexical_score: 0,
        score: vecContribution,
      });
    }
  }

  const sorted = [...merged.values()].sort((a, b) => b.score - a.score);

  // Cross-encoder re-rank: pull a wider window (default top-50), score each
  // (query, doc) pair jointly, then keep the limit-N best. Skip silently on
  // any failure — the fused order is already a sensible fallback.
  // Even a single candidate needs the re-ranker's judgment: with re-ranking on,
  // the lowered similarity floor no longer vouches for it.
  if (reranking && sorted.length > 0) {
    const topK = Math.min(rerankerTopK(), sorted.length);
    const candidates = sorted.slice(0, topK);
    try {
      const scores = await rerankPairs(
        query,
        candidates.map((c) => retrievalText(c.memory)),
      );
      const rescored = candidates
        .map((c, i) => ({ ...c, score: scores[i] ?? 0, reranked: true }))
        .sort((a, b) => b.score - a.score);
      return rescored.slice(0, limit);
    } catch {
      // Fall through to the un-reranked fused order.
    }
  }

  return sorted.slice(0, limit);
}

// --- Cosine similarity ---

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

// --- Semantic search ---

export async function semanticSearch(
  db: RecallDb,
  query: string,
  config: EmbeddingConfig,
  options: { repo?: string; limit?: number } = {},
): Promise<Array<{ memory: MemoryItem; similarity: number }>> {
  const queryEmbedding = projectEmbeddingToIndex(
    await generateEmbedding(query, config, "query"),
    resolveProvider(config).metadata().index_dimensions,
  );
  const matches = searchMemoryVecIndex(db, queryEmbedding, options);
  if (matches.length === 0) return [];

  const rowsById = new Map(
    db.select().from(memories).all().map((row) => [row.id, row]),
  );

  return matches
    .map((match) => {
      const row = rowsById.get(match.memory_id);
      if (!row || !shouldEmbedMemory(row)) return null;
      const similarity = 1 - match.distance;
      if (similarity < config.similarity_threshold) return null;
      return {
        memory: rowToMemory(row),
        similarity,
      };
    })
    .filter((item): item is { memory: MemoryItem; similarity: number } => item !== null)
    .sort((a, b) => b.similarity - a.similarity);
}

// --- Semantic dedup ---

export async function findSemanticDuplicates(
  db: RecallDb,
  text: string,
  config: EmbeddingConfig,
  threshold?: number,
  options: { repo?: string; type?: MemoryItem["type"]; limit?: number } = {},
): Promise<Array<{ id: string; text: string; similarity: number }>> {
  const queryEmbedding = await generateEmbedding(text, config, "query");
  const dupThreshold = threshold ?? config.similarity_threshold;

  const rows = db.select().from(memories).all();
  const embeddingsById = new Map(
    db.select().from(memoryEmbeddings).all().map((row) => [row.memory_id, row]),
  );

  const duplicates: Array<{ id: string; text: string; similarity: number }> = [];

  for (const row of rows) {
    if (options.repo && row.repo !== options.repo) continue;
    if (options.type && row.type !== options.type) continue;
    // Dedup is for live memories; rejected exemplars are intentionally not
    // matched here so a new candidate doesn't get linked to a rejected row.
    if (row.status === "rejected") continue;
    if (!shouldEmbedMemory(row)) continue;

    const embeddingRow = embeddingsById.get(row.id);
    if (!embeddingRow?.embedding) continue;

    const similarity = cosineSimilarity(
      queryEmbedding,
      deserializeEmbedding(embeddingRow.embedding as Buffer),
    );

    if (similarity >= dupThreshold) {
      duplicates.push({ id: row.id, text: row.text, similarity });
    }
  }

  return duplicates
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, options.limit ?? 10);
}

// Phase D.next: paraphrase-aware lookup against the rejected exemplar corpus.
// Returns the highest-similarity rejected user_correction whose embedding
// exceeds the threshold, or null. Used by capture to skip new candidates that
// are semantically equivalent to something the user already rejected.
export async function findSimilarRejectedExemplar(
  db: RecallDb,
  text: string,
  config: EmbeddingConfig,
  threshold: number,
  // Callers narrow the exemplar pool — the capture path admits only rejections
  // a human issued. Filtering the pool rather than the winner matters: a
  // machine rejection at 0.92 would otherwise mask an eligible human one at
  // 0.86 and silently flip the verdict.
  isEligible?: (memoryId: string) => boolean,
): Promise<{ id: string; text: string; similarity: number } | null> {
  const queryEmbedding = await generateEmbedding(text, config, "query");

  const rejectedRows = db.select().from(memories)
    .where(eq(memories.status, "rejected"))
    .all()
    .filter((row) => row.source === "user_correction" || row.source === "user_reported_review")
    .filter((row) => !isFinishedWorkCaptureContext(row.capture_context))
    .filter((row) => (isEligible ? isEligible(row.id) : true));

  if (rejectedRows.length === 0) return null;

  const embeddingsById = new Map(
    db.select().from(memoryEmbeddings).all().map((row) => [row.memory_id, row]),
  );

  let best: { id: string; text: string; similarity: number } | null = null;
  for (const row of rejectedRows) {
    const embeddingRow = embeddingsById.get(row.id);
    if (!embeddingRow?.embedding) continue;
    const similarity = cosineSimilarity(
      queryEmbedding,
      deserializeEmbedding(embeddingRow.embedding as Buffer),
    );
    if (similarity >= threshold && (!best || similarity > best.similarity)) {
      best = { id: row.id, text: row.text, similarity };
    }
  }

  return best;
}
