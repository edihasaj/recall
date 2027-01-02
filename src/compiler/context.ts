import { queryMemories, getMemoryFeedbackSummaries, feedbackWeightedScore } from "../models/memory.js";
import type { RecallDb } from "../db/client.js";
import { recordMemoryInjections } from "../models/memory-injections.js";
import { pathMatchesMemory } from "../models/path-scope.js";
import { recordInjectionValueEvents } from "../models/memory-value.js";
import { recordHistoryInjections } from "../models/history-injections.js";
import type { MemoryItem } from "../types.js";
import { getRepoQualityProfile } from "../repo/quality.js";
import { withCloudQueryEnrichment } from "../cloud/query-enrichment.js";
import { hasNonDurableProvenance } from "../capture/provenance.js";
import { memoryRepoAliases } from "../repo/aliases.js";
import { CONFIDENCE_EPSILON, DEFAULT_CONFIG, collectNearMisses, normalizeQueryForRetrieval } from "./context-query.js";
import { dedupeById, filterSessionScoped, typePriority } from "./context-rank.js";
import { dedupeMemoriesForInjection, renderMemoryText, renderPack, selectRepoHistory } from "./context-render.js";
import { compileContextHybridLocal } from "./context-hybrid.js";
import type { CompileRequest, CompiledContext } from "./context-types.js";

export type { CompileRequest, CompiledContext, NearMissMemory } from "./context-types.js";
export { normalizeQueryForRetrieval } from "./context-query.js";

export function compileContext(
  db: RecallDb,
  req: CompileRequest,
): CompiledContext {
  const profile = getRepoQualityProfile(db, req.repo);
  const config = {
    ...DEFAULT_CONFIG,
    ...req.config,
    confidence_threshold:
      req.config?.confidence_threshold ?? profile.compile_confidence_threshold,
  };
  const selectedHistory = selectRepoHistory(db, req.repo, config.max_history_snippets);

  // 1. Pull repo-scoped + path-scoped memories. Skip rows that have been
  // suppressed from auto-injection (still queryable via MCP). Also include
  // scope='global' rules — those apply across every repo.
  const repoActive = memoryRepoAliases(db, req.repo).flatMap((repo) => queryMemories(db, {
    repo,
    status: "active",
    auto_inject: true,
  }));
  const globalActive = queryMemories(db, {
    scope: "global",
    status: "active",
    auto_inject: true,
  });
  const allActive = dedupeById([...repoActive, ...globalActive]).filter((m) => !hasNonDurableProvenance(m));
  const sessionScoped = filterSessionScoped(allActive, req.session_id);

  // 2. Filter by path scope if provided
  const scoped = req.path
    ? sessionScoped.filter((m) => pathMatchesMemory(m, req.path))
    : sessionScoped;

  // 3. Apply hard confidence threshold
  const passing = scoped.filter(
    (m) => m.confidence + CONFIDENCE_EPSILON >= config.confidence_threshold,
  );
  const dropped = scoped.filter(
    (m) => m.confidence + CONFIDENCE_EPSILON < config.confidence_threshold,
  );
  const nearMisses = collectNearMisses(scoped, config.confidence_threshold);

  if (passing.length === 0 && selectedHistory.length === 0) {
    return {
      confidence_threshold: config.confidence_threshold,
      near_misses: nearMisses,
      text: "",
      memories_included: [],
      memories_dropped: dropped.map((m) => m.id),
      history_included: [],
      token_estimate: 0,
    };
  }

  // 4. Sort by feedback-weighted score (cold-start = confidence; matures
  // into followed-rate as resolved samples accumulate). Type priority still
  // groups rules ahead of commands.
  const summaries = getMemoryFeedbackSummaries(db, passing.map((m) => m.id));
  const scored = passing.map((m) => ({
    mem: m,
    score: feedbackWeightedScore(m.confidence, summaries.get(m.id) ?? {
      followed: 0, overridden: 0, contradicted: 0, ignored: 0, resolved: 0,
    }),
  }));
  const sorted = scored
    .sort((a, b) => {
      const typePrio = typePriority(a.mem.type) - typePriority(b.mem.type);
      if (typePrio !== 0) return typePrio;
      return b.score - a.score;
    })
    .map((s) => s.mem);
  const deduped = dedupeMemoriesForInjection(sorted);

  // 5. Budget: pick memories that fit
  const selected: MemoryItem[] = [];
  let commandCount = 0;
  let gotchaCount = 0;
  let lineCount = 0;

  for (const mem of deduped) {
    const memLines = renderMemoryText(mem).split("\n").length;

    if (lineCount + memLines > config.max_lines) continue;
    if (mem.type === "command" && commandCount >= config.max_commands) continue;
    if (mem.type === "gotcha" && gotchaCount >= config.max_gotchas) continue;

    selected.push(mem);
    lineCount += memLines;
    if (mem.type === "command") commandCount++;
    if (mem.type === "gotcha") gotchaCount++;
  }

  // 6. Compile into text
  const text = renderPack(selected, req.repo, selectedHistory);
  const tokenEstimate = Math.ceil(text.length / 4); // rough chars-to-tokens

  if (tokenEstimate > config.token_budget) {
    // Trim from the bottom (lowest confidence)
    while (
      selected.length > 1 &&
      Math.ceil(renderPack(selected, req.repo, selectedHistory).length / 4) >
        config.token_budget
    ) {
      selected.pop();
    }
  }

  const finalText = renderPack(selected, req.repo, selectedHistory);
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
    near_misses: nearMisses,
    text: finalText,
    memories_included: selected.map((m) => m.id),
    memories_dropped: [
      ...dropped.map((m) => m.id),
      ...sorted
        .filter((m) => !selected.includes(m))
        .map((m) => m.id),
    ],
    history_included: selectedHistory.map((snippet) => snippet.id),
    token_estimate: finalTokenEstimate,
  };
}

export async function compileContextHybrid(
  db: RecallDb,
  req: CompileRequest,
): Promise<CompiledContext> {
  return withCloudQueryEnrichment(
    db,
    { ...req, query_text: req.query_text ? normalizeQueryForRetrieval(req.query_text) : undefined },
    () => compileContextHybridLocal(db, req),
  );
}
