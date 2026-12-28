import type { RecallDb } from "../db/client.js";
import type { ActivitySource, MemoryItem } from "../types.js";
import { queryMemories, promoteMemory } from "./memory.js";
import { listInjectedMemoryIdsForSession } from "./memory-injections.js";
import { textMatchScore } from "../text/match.js";
import {
  cosineSimilarity,
  generateEmbedding,
  loadEmbedding,
  loadEmbeddingConfigFromEnv,
} from "../embeddings/embeddings.js";
import { recordMemoryValueEvent } from "./memory-value-events.js";

export interface RetrievalMissResult {
  recorded: boolean;
  memory_id: string | null;
  promoted: boolean;
}

export function detectAndRecordRetrievalMisses(
  db: RecallDb,
  input: {
    correction_texts: readonly string[];
    prompt_text: string;
    session_id: string;
    repo?: string | null;
    path?: string;
    source: ActivitySource;
  },
): RetrievalMissResult[] {
  if (input.correction_texts.length === 0) return [];

  const injected = listInjectedMemoryIdsForSession(db, input.session_id);
  const candidates = candidateMemoriesForMissDetection(db, input.repo ?? null);
  const out: RetrievalMissResult[] = [];

  for (const correctionText of input.correction_texts) {
    const match = bestTextMatch(correctionText, candidates);
    if (!match || match.score < 0.62) continue;
    if (injected.has(match.memory.id)) {
      out.push({ recorded: false, memory_id: match.memory.id, promoted: false });
      continue;
    }

    out.push(recordRetrievalMissForMatch(db, {
      ...input,
      correction_text: correctionText,
      injected_memory_ids: [...injected],
      memory: match.memory,
      semantic_similarity: undefined,
    }));
  }

  return out;
}

function recordRetrievalMissForMatch(
  db: RecallDb,
  input: {
    correction_text: string;
    prompt_text: string;
    session_id: string;
    repo?: string | null;
    path?: string;
    source: ActivitySource;
    injected_memory_ids: string[];
    memory: MemoryItem;
    semantic_similarity?: number;
  },
): RetrievalMissResult {
  let promoted = false;
  if (input.memory.status === "candidate") {
    promoted = promoteMemory(db, input.memory.id, "repeat_correction", {
      type: "repeated_correction",
      count: input.memory.repetition_count + 1,
      sessions: [input.session_id],
      timestamp: new Date().toISOString(),
    });
  }

  recordMemoryValueEvent(db, {
    memory_id: input.memory.id,
    session_id: input.session_id,
    repo: input.memory.repo ?? input.repo ?? null,
    event_type: "retrieval_miss",
    source: input.source,
    saved_tokens_estimate: 0,
    evidence: {
      correction_text: input.correction_text,
      query_text: input.prompt_text,
      prompt_path: input.path,
      matched_memory_text: input.memory.text,
      injected_memory_ids: input.injected_memory_ids,
      semantic_similarity: input.semantic_similarity,
      reason: promoted
        ? "matching candidate was repeated but not injected; promoted for future turns"
        : input.semantic_similarity != null
          ? "matching memory semantically matched a repeated correction but was not injected"
          : "matching memory existed but was not injected before the correction repeated",
    },
  });

  return { recorded: true, memory_id: input.memory.id, promoted };
}

export async function detectAndRecordRetrievalMissesSemantic(
  db: RecallDb,
  input: {
    correction_texts: readonly string[];
    prompt_text: string;
    session_id: string;
    repo?: string | null;
    path?: string;
    source: ActivitySource;
  },
): Promise<RetrievalMissResult[]> {
  if (input.correction_texts.length === 0) return [];

  const injected = listInjectedMemoryIdsForSession(db, input.session_id);
  const candidates = candidateMemoriesForMissDetection(db, input.repo ?? null);
  const out: RetrievalMissResult[] = [];

  for (const correctionText of input.correction_texts) {
    const lexical = bestTextMatch(correctionText, candidates);
    const semantic = await bestSemanticMatch(db, correctionText, candidates);
    const match = betterMatch(lexical, semantic);
    if (!match || match.score < 0.62) continue;
    if (injected.has(match.memory.id)) {
      out.push({ recorded: false, memory_id: match.memory.id, promoted: false });
      continue;
    }

    const result = recordRetrievalMissForMatch(db, {
      ...input,
      correction_text: correctionText,
      injected_memory_ids: [...injected],
      memory: match.memory,
      semantic_similarity: match.semantic ? match.score : undefined,
    });
    out.push(result);
  }

  return out;
}

function candidateMemoriesForMissDetection(
  db: RecallDb,
  repo: string | null,
): MemoryItem[] {
  const repoMemories = repo ? queryMemories(db, { repo }) : [];
  const globalMemories = queryMemories(db, { scope: "global" });
  return [...repoMemories, ...globalMemories]
    .filter((memory, index, rows) =>
      (memory.status === "active" || memory.status === "candidate") &&
      rows.findIndex((candidate) => candidate.id === memory.id) === index
    );
}

async function bestSemanticMatch(
  db: RecallDb,
  text: string,
  memoriesToCheck: readonly MemoryItem[],
): Promise<{ memory: MemoryItem; score: number; semantic: true } | null> {
  const scores = await semanticScoresForMemories(db, text, memoriesToCheck);
  let best: { memory: MemoryItem; score: number; semantic: true } | null = null;
  for (const memory of memoriesToCheck) {
    const score = scores.get(memory.id);
    if (score == null) continue;
    if (!best || score > best.score) best = { memory, score, semantic: true };
  }
  return best && best.score >= semanticValueThreshold() ? best : null;
}

function betterMatch(
  lexical: { memory: MemoryItem; score: number } | null,
  semantic: { memory: MemoryItem; score: number; semantic: true } | null,
): { memory: MemoryItem; score: number; semantic?: true } | null {
  if (!lexical) return semantic;
  if (!semantic) return lexical;
  return semantic.score > lexical.score ? semantic : lexical;
}

function bestTextMatch(
  text: string,
  memoriesToCheck: readonly MemoryItem[],
): { memory: MemoryItem; score: number } | null {
  let best: { memory: MemoryItem; score: number } | null = null;
  for (const memory of memoriesToCheck) {
    const score = textMatchScore(text, memory.text).score;
    if (!best || score > best.score) best = { memory, score };
  }
  return best;
}

export async function semanticScoresForMemories(
  db: RecallDb,
  text: string,
  memoriesToCheck: readonly MemoryItem[],
): Promise<Map<string, number>> {
  const config = loadEmbeddingConfigFromEnv();
  if (!config || memoriesToCheck.length === 0) return new Map();

  try {
    const query = await generateEmbedding(text, config, "query");
    const scores = new Map<string, number>();
    for (const memory of memoriesToCheck) {
      const stored = loadEmbedding(db, memory.id);
      if (!stored || stored.length !== query.length) continue;
      scores.set(memory.id, cosineSimilarity(query, stored));
    }
    return scores;
  } catch {
    return new Map();
  }
}

export function semanticValueThreshold(): number {
  const raw = process.env.RECALL_VALUE_SEMANTIC_THRESHOLD;
  if (!raw) return 0.78;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0.78;
}
