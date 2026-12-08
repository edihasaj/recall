import { and, eq, inArray } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { memoryInjections, memoryValueEvents } from "../db/schema.js";
import type { ActivitySource, MemoryItem } from "../types.js";
import { getMemory } from "./memory.js";
import { listInjectedMemoryIdsForSession } from "./memory-injections.js";
import { textMatchScore } from "../text/match.js";
import { estimateTokens, recordMemoryValueEvent } from "./memory-value-events.js";
import { semanticScoresForMemories, semanticValueThreshold } from "./memory-value-matching.js";

export interface CompletionUseResult {
  recorded: number;
  memory_ids: string[];
}

export function recordCompletionUseValueEvents(
  db: RecallDb,
  input: {
    session_id: string;
    completion_text: string;
    repo?: string | null;
    memory_ids?: readonly string[];
    source: ActivitySource;
  },
): CompletionUseResult {
  const completionText = input.completion_text.trim();
  if (!completionText) return { recorded: 0, memory_ids: [] };

  const explicitIds = new Set(input.memory_ids ?? []);
  const candidates = injectedMemoriesForCompletionUse(db, input.session_id, input.memory_ids);
  return recordCompletionUseForCandidates(db, input, candidates, (candidate) => {
    if (explicitIds.has(candidate.id)) {
      return {
        matched: true,
        reason: "agent explicitly reported using this injected memory",
      };
    }
    if (completionUsesMemory(completionText, candidate.text)) {
      return {
        matched: true,
        reason: "assistant completion overlapped an injected memory",
      };
    }
    return { matched: false };
  });
}

export async function recordCompletionUseValueEventsSemantic(
  db: RecallDb,
  input: {
    session_id: string;
    completion_text: string;
    repo?: string | null;
    memory_ids?: readonly string[];
    source: ActivitySource;
  },
): Promise<CompletionUseResult> {
  const completionText = input.completion_text.trim();
  if (!completionText) return { recorded: 0, memory_ids: [] };

  const explicitIds = new Set(input.memory_ids ?? []);
  const candidates = injectedMemoriesForCompletionUse(db, input.session_id, input.memory_ids);
  const semanticScores = await semanticScoresForMemories(db, completionText, candidates);
  return recordCompletionUseForCandidates(db, input, candidates, (candidate) => {
    if (explicitIds.has(candidate.id)) {
      return {
        matched: true,
        reason: "agent explicitly reported using this injected memory",
      };
    }
    if (completionUsesMemory(completionText, candidate.text)) {
      return {
        matched: true,
        reason: "assistant completion overlapped an injected memory",
      };
    }
    const semantic = semanticScores.get(candidate.id);
    if (semantic != null && semantic >= semanticValueThreshold()) {
      return {
        matched: true,
        reason: "assistant completion semantically matched an injected memory",
        semantic_similarity: semantic,
      };
    }
    return { matched: false };
  });
}

function recordCompletionUseForCandidates(
  db: RecallDb,
  input: {
    session_id: string;
    completion_text: string;
    repo?: string | null;
    memory_ids?: readonly string[];
    source: ActivitySource;
  },
  candidates: readonly MemoryItem[],
  matcher: (candidate: MemoryItem) => { matched: boolean; reason?: string; semantic_similarity?: number },
): CompletionUseResult {
  const completionText = input.completion_text.trim();
  const explicitIds = new Set(input.memory_ids ?? []);
  const selected = new Map<string, MemoryItem>();
  const evidenceById = new Map<string, { reason?: string; semantic_similarity?: number }>();
  for (const candidate of candidates) {
    const match = matcher(candidate);
    if (match.matched) {
      selected.set(candidate.id, candidate);
      evidenceById.set(candidate.id, {
        reason: match.reason,
        semantic_similarity: match.semantic_similarity,
      });
    }
  }
  if (selected.size === 0) return { recorded: 0, memory_ids: [] };

  const existingRows = db.select({ memory_id: memoryValueEvents.memory_id })
    .from(memoryValueEvents)
    .where(and(
      eq(memoryValueEvents.session_id, input.session_id),
      eq(memoryValueEvents.event_type, "used"),
      inArray(memoryValueEvents.memory_id, [...selected.keys()]),
    ))
    .all();
  const alreadyRecorded = new Set(existingRows.map((row) => row.memory_id).filter(Boolean));

  let recorded = 0;
  for (const memory of selected.values()) {
    if (alreadyRecorded.has(memory.id)) continue;
    const evidence = evidenceById.get(memory.id);
    const injection = db.select()
      .from(memoryInjections)
      .where(and(
        eq(memoryInjections.memory_id, memory.id),
        eq(memoryInjections.session_id, input.session_id),
      ))
      .get();
    recordMemoryValueEvent(db, {
      memory_id: memory.id,
      injection_id: injection?.id ?? null,
      session_id: input.session_id,
      repo: memory.repo ?? input.repo ?? null,
      event_type: "used",
      source: input.source,
      saved_tokens_estimate: estimateTokens(memory.text),
      evidence: {
        completion_excerpt: excerpt(completionText),
        explicit_memory_ids: input.memory_ids ? [...input.memory_ids] : undefined,
        matched_memory_text: memory.text,
        reason: evidence?.reason ?? (explicitIds.has(memory.id)
          ? "agent explicitly reported using this injected memory"
          : "assistant completion overlapped an injected memory"),
        semantic_similarity: evidence?.semantic_similarity,
      },
    });
    recorded += 1;
  }

  return { recorded, memory_ids: [...selected.keys()] };
}

function injectedMemoriesForCompletionUse(
  db: RecallDb,
  sessionId: string,
  memoryIds: readonly string[] | undefined,
): MemoryItem[] {
  const injectedIds = listInjectedMemoryIdsForSession(db, sessionId);
  const wanted = memoryIds && memoryIds.length > 0
    ? [...new Set(memoryIds)].filter((id) => injectedIds.has(id))
    : [...injectedIds];
  if (wanted.length === 0) return [];

  return wanted
    .map((id) => getMemory(db, id))
    .filter((memory): memory is MemoryItem => Boolean(memory));
}

function completionUsesMemory(completionText: string, memoryText: string): boolean {
  const match = textMatchScore(completionText, memoryText);
  return match.score >= 0.62 || (match.intersection >= 3 && match.containment >= 0.6);
}

function excerpt(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length <= 320 ? compact : `${compact.slice(0, 319)}…`;
}
