import { queryMemories, getMemoryFeedbackSummaries, feedbackWeightedScore } from "../models/memory.js";
import type { RecallDb } from "../db/client.js";
import { recordMemoryInjections } from "../models/memory-injections.js";
import { pathMatchesMemory } from "../models/path-scope.js";
import { recordInjectionValueEvents } from "../models/memory-value.js";
import { recordHistoryInjections } from "../models/history-injections.js";
import type { MemoryItem } from "../types.js";
import { getRepoQualityProfile } from "../repo/quality.js";
import { hybridSearch, loadEmbeddingConfigFromEnv } from "../embeddings/embeddings.js";
import { isRerankerEnabled, rerankCompanionRatio, rerankMinScore } from "../embeddings/reranker.js";
import { isLlmJudgeEnabled, judgeRelevance, llmJudgeCandidates, llmJudgeMinGrade } from "../embeddings/llm-judge.js";
import { retrievalMatchScore } from "../text/match.js";
import { retrievalText } from "../models/retrieval-text.js";
import { hasDirectCorrectionEvidence, hasNonDurableProvenance } from "../capture/provenance.js";
import { isHighRiskRule } from "../capture/correction.js";
import { isEphemeralTaskConstraint, isNonUserEvidenceContext } from "../capture/context.js";
import { memoryRepoAliases } from "../repo/aliases.js";
import {
  CONFIDENCE_EPSILON,
  DEFAULT_CONFIG,
  QUERY_RESULT_LIMIT,
  QUERY_SELECTION_LIMIT,
  QUERY_TEXT_MATCH_FLOOR,
  QUERY_VECTOR_RELEVANCE_FLOOR,
  collectNearMisses,
  normalizeQueryForRetrieval,
} from "./context-query.js";
import {
  dedupeById,
  filterSessionScoped,
  freshnessScore,
  scopeScore,
  typeScore,
} from "./context-rank.js";
import {
  dedupeRankedMemoriesForInjection,
  renderHistorySnippet,
  renderMemoryText,
  renderPack,
  selectRelevantHistory,
  selectRepoHistory,
} from "./context-render.js";
import { withLaterWords } from "./later-words.js";
import type { CompileRequest, CompiledContext } from "./context-types.js";

export async function compileContextHybridLocal(
  db: RecallDb,
  req: CompileRequest,
): Promise<CompiledContext> {
  const embeddingConfig = req.embedding_config ?? loadEmbeddingConfigFromEnv();
  const profile = getRepoQualityProfile(db, req.repo);
  const config = {
    ...DEFAULT_CONFIG,
    ...req.config,
    confidence_threshold:
      req.config?.confidence_threshold ?? profile.compile_confidence_threshold,
  };
  // Strip harness wrapper text from the user prompt before it influences either
  // history selection or hybridSearch. Without this, <task-notification> blocks
  // and similar boilerplate dominated the embedding signal.
  const normalizedQuery = req.query_text ? normalizeQueryForRetrieval(req.query_text) : "";
  const effectiveQuery = normalizedQuery.length > 0 ? normalizedQuery : undefined;
  const retrievedHistory = effectiveQuery
    ? await selectRelevantHistory(db, req.repo, effectiveQuery, config.max_history_snippets)
    : selectRepoHistory(db, req.repo, config.max_history_snippets);
  const omittedHistory: string[] = [];
  const selectedHistory = retrievedHistory.filter((snippet) => {
    if (!effectiveQuery || renderHistorySnippet(snippet, effectiveQuery)) return true;
    omittedHistory.push(snippet.id);
    return false;
  });

  const repoMemories = memoryRepoAliases(db, req.repo).flatMap((repo) => queryMemories(db, { repo }));
  const globalMemories = queryMemories(db, { scope: "global" });
  // Relevant, low-risk user preferences can help before repetition confirms
  // them. Keep inferred/unsafe candidates out and label pending ones clearly.
  const eligibleCandidate = (memory: MemoryItem) => {
    if (req.config?.include_candidates === false) return false;
    if (isHighRiskRule(memory.text)) return false;
    if (req.config?.include_candidates === true) return true;
    return Boolean(effectiveQuery) && hasDirectCorrectionEvidence(memory)
      && memory.evidence.some((entry) => entry.type === "session_correction"
        && Boolean(entry.context)
        && !isNonUserEvidenceContext(entry.context ?? "")
        && !isEphemeralTaskConstraint(memory.text, entry.context ?? ""));
  };
  const allMemories = dedupeById([...repoMemories, ...globalMemories]).filter((memory) => {
    if (hasNonDurableProvenance(memory)) return false;
    const statusEligible =
      memory.status === "active" ||
      (memory.status === "candidate" && eligibleCandidate(memory));
    if (!statusEligible) return false;
    if (memory.auto_inject) return true;
    // Archived memories (retired from ambient injection by the stale-archiver)
    // stay eligible for an explicit query: if the user is asking about the very
    // thing a rule covers, a rule that has simply gone unused is still the
    // right answer. They must still clear the retrieval relevance gate below,
    // and they never enter query-less ambient injection.
    return Boolean(effectiveQuery) && (memory.status === "active" || eligibleCandidate(memory));
  });

  const sessionScoped = filterSessionScoped(allMemories, req.session_id);
  const scoped = req.path
    ? sessionScoped.filter((memory) => pathMatchesMemory(memory, req.path))
    : sessionScoped;

  const candidateConfidenceFloor = Math.min(config.confidence_threshold, 0.35);
  const passing = scoped.filter((memory) => {
    if (memory.status === "active") {
      return memory.confidence + CONFIDENCE_EPSILON >= config.confidence_threshold;
    }
    if (memory.status === "candidate" && eligibleCandidate(memory)) {
      return memory.confidence >= candidateConfidenceFloor;
    }
    return false;
  });

  const passingIds = new Set(passing.map((memory) => memory.id));
  const dropped = scoped.filter((memory) => !passingIds.has(memory.id));
  const hybridNearMisses = collectNearMisses(
    dropped.filter((memory) => !effectiveQuery || retrievalMatchScore(effectiveQuery, memory.text).score >= QUERY_TEXT_MATCH_FLOOR),
    config.confidence_threshold,
  );

  if (passing.length === 0 && selectedHistory.length === 0) {
    const omissionText = renderPack([], req.repo, [], effectiveQuery, omittedHistory.length);
    return {
      confidence_threshold: config.confidence_threshold,
      near_misses: hybridNearMisses,
      text: omissionText,
      memories_included: [],
      memories_dropped: dropped.map((m) => m.id),
      history_included: [],
      history_omitted: omittedHistory,
      token_estimate: Math.ceil(omissionText.length / 4),
    };
  }

  const retrieval = effectiveQuery
    ? await hybridSearch(db, effectiveQuery, embeddingConfig, {
        repo: req.repo,
        // The LLM judge (when on) can grade more candidates than the local path keeps.
        limit: isLlmJudgeEnabled() ? Math.max(QUERY_RESULT_LIMIT, llmJudgeCandidates()) : QUERY_RESULT_LIMIT,
      })
    : [];

  const retrievalById = new Map(
    retrieval.map((item) => [item.memory.id, item]),
  );
  // With a re-ranker, every candidate comes through hybridSearch and is
  // scored by it. Adding plain word matches here would put unscored memories
  // (with lexical scores that outrank re-ranker probabilities) into the pack
  // and into the LLM judge's eight slots.
  if (effectiveQuery && !isRerankerEnabled()) {
    for (const memory of passing) {
      const lexical = retrievalMatchScore(effectiveQuery, memory.text);
      if (lexical.score < QUERY_TEXT_MATCH_FLOOR) continue;
      const existing = retrievalById.get(memory.id);
      retrievalById.set(
        memory.id,
        existing
          ? {
              ...existing,
              score: Math.max(existing.score, lexical.score),
              lexical_score: Math.max(existing.lexical_score, lexical.score),
            }
          : {
              memory,
              score: lexical.score,
              similarity: 0,
              lexical_score: lexical.score,
            },
      );
    }
  }

  // Opt-in: a connected LLM grades the top candidates; when it answers, its
  // verdict replaces the local gate. Null keeps the local decision.
  const judged = effectiveQuery
    ? await judgeRelevance(
        db,
        effectiveQuery,
        passing
          .filter((memory) => retrievalById.has(memory.id))
          .sort((a, b) => (retrievalById.get(b.id)?.score ?? 0) - (retrievalById.get(a.id)?.score ?? 0)),
      )
    : null;

  const summaries = getMemoryFeedbackSummaries(db, passing.map((m) => m.id));
  const emptySummary = { followed: 0, overridden: 0, contradicted: 0, ignored: 0, resolved: 0 };

  const ranked = passing
    .filter((memory) => {
      const retrievalItem = retrievalById.get(memory.id);
      if (effectiveQuery) {
        if (!retrievalItem) return false;
        if (judged) return (judged.get(memory.id) ?? 0) >= llmJudgeMinGrade();
        // The cross-encoder judged query and memory together; a memory that
        // matters without sharing words has low vector similarity by design,
        // so the floor below would drop exactly what re-ranking found. It
        // still has to clear the re-ranker's own bar.
        // The re-ranker's verdict is final for memories it scored: its candidate
        // pool is wide (OR keyword matches), so the lexical fallback below
        // would let weak word overlaps through.
        if (retrievalItem.reranked) return retrievalItem.score >= rerankMinScore(passing.length);
        // Filler-word overlap from the query must not bypass the vector
        // floor, so this consults the distinctive-token score directly
        // instead of the fused FTS lexical rank.
        const hasStrongLexicalMatch =
          retrievalMatchScore(effectiveQuery, retrievalText(memory)).score >= QUERY_TEXT_MATCH_FLOOR;
        if (
          embeddingConfig
          && retrievalItem.similarity < QUERY_VECTOR_RELEVANCE_FLOOR
          && !hasStrongLexicalMatch
        ) {
          return false;
        }
        return true;
      }
      if (memory.status !== "candidate") return true;
      const retrievalScore = retrievalItem?.score ?? 0;
      return retrievalScore >= 0.2;
    })
    .map((memory) => {
      const judgedGrade = judged?.get(memory.id);
      const retrievalScore = judgedGrade !== undefined ? judgedGrade / 3 : retrievalById.get(memory.id)?.score ?? 0;
      const weighted = feedbackWeightedScore(memory.confidence, summaries.get(memory.id) ?? emptySummary);
      const score = effectiveQuery
        ? (retrievalScore * 0.45) +
          (weighted * 0.25) +
          (scopeScore(memory, req.path) * 0.15) +
          (freshnessScore(memory) * 0.05) +
          (typeScore(memory.type) * 0.10)
        : (weighted * 0.55) +
          (scopeScore(memory, req.path) * 0.20) +
          (freshnessScore(memory) * 0.10) +
          (typeScore(memory.type) * 0.15);

      return { memory, score };
    })
    .sort((a, b) => b.score - a.score);
  const dedupedRanked = dedupeRankedMemoriesForInjection(ranked);

  let selected: MemoryItem[] = [];
  let commandCount = 0;
  let gotchaCount = 0;
  let lineCount = 0;
  const companionRatio = effectiveQuery && !judged && isRerankerEnabled() ? rerankCompanionRatio() : 0;

  for (const item of dedupedRanked) {
    if (effectiveQuery && selected.length >= QUERY_SELECTION_LIMIT) break;
    const memory = item.memory;
    if (companionRatio > 0 && selected.length > 0) {
      const first = retrievalById.get(selected[0].id);
      const candidate = retrievalById.get(memory.id);
      if (first?.reranked && candidate?.reranked && candidate.score < first.score * companionRatio) continue;
    }
    const memLines = renderMemoryText(memory).split("\n").length;

    if (lineCount + memLines > config.max_lines) continue;
    if (memory.type === "command" && commandCount >= config.max_commands) continue;
    if (memory.type === "gotcha" && gotchaCount >= config.max_gotchas) continue;

    selected.push(memory);
    lineCount += memLines;
    if (memory.type === "command") commandCount++;
    if (memory.type === "gotcha") gotchaCount++;
  }

  if (selected.length === 0) {
    const historyOnlyText = renderPack([], req.repo, selectedHistory, effectiveQuery, omittedHistory.length);
    if (historyOnlyText) {
      recordHistoryInjections(db, {
        snippet_ids: selectedHistory.map((snippet) => snippet.id),
        session_id: req.session_id,
        repo: req.repo,
      });
      return {
        confidence_threshold: config.confidence_threshold,
        near_misses: hybridNearMisses,
        text: historyOnlyText,
        memories_included: [],
        memories_dropped: [...dropped, ...passing].map((m) => m.id),
        history_included: selectedHistory.map((snippet) => snippet.id),
        history_omitted: omittedHistory,
        token_estimate: Math.ceil(historyOnlyText.length / 4),
      };
    }

    return {
      confidence_threshold: config.confidence_threshold,
      near_misses: hybridNearMisses,
      text: "",
      memories_included: [],
      memories_dropped: [...dropped, ...passing].map((m) => m.id),
      history_included: [],
      history_omitted: omittedHistory,
      token_estimate: 0,
    };
  }

  if (effectiveQuery) selected = withLaterWords(db, selected, passing, embeddingConfig);
  while (
    selected.length > 1 &&
    Math.ceil(renderPack(selected, req.repo, selectedHistory, effectiveQuery, omittedHistory.length).length / 4) > config.token_budget
  ) {
    selected.pop();
  }

  const finalText = renderPack(selected, req.repo, selectedHistory, effectiveQuery, omittedHistory.length);
  const finalTokenEstimate = Math.ceil(finalText.length / 4);
  recordMemoryInjections(db, {
    memory_ids: selected.map((memory) => memory.id),
    session_id: req.session_id,
    repo: req.repo,
  });
  recordInjectionValueEvents(db, {
    memory_ids: selected.map((memory) => memory.id),
    session_id: req.session_id,
    repo: req.repo,
    pack_tokens_estimate: finalTokenEstimate,
  });
  recordHistoryInjections(db, {
    snippet_ids: selectedHistory.map((snippet) => snippet.id),
    session_id: req.session_id,
    repo: req.repo,
  });
  return {
    confidence_threshold: config.confidence_threshold,
    near_misses: hybridNearMisses,
    text: finalText,
    memories_included: selected.map((m) => m.id),
    memories_dropped: [
      ...dropped.map((m) => m.id),
      ...ranked
        .map((item) => item.memory)
        .filter((memory) => !selected.includes(memory))
        .map((memory) => memory.id),
    ],
    history_included: selectedHistory.map((snippet) => snippet.id),
    history_omitted: omittedHistory,
    token_estimate: finalTokenEstimate,
  };
}
