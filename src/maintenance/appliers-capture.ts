import type { RecallDb } from "../db/client.js";
import {
  appendEvidence,
  countDistinctCorrectionSessions,
  createMemory,
  setMemoryNote,
  getMemory,
  incrementMemoryRepetition,
  listRepos,
  promoteMemory,
  queryMemories,
  restoreAutoInject,
  updateMemoryCaptureContext,
} from "../models/memory.js";
import { recordAuditWithSnapshot } from "../audit/trail.js";
import { applySupersession } from "../contradictions/supersession.js";
import { recordContradiction } from "../contradictions/detector.js";
import { mergeConflict } from "../capture/merge-guard.js";
import type { CaptureContext, EvidenceEntry, MaintenanceTask, MemoryType } from "../types.js";
import type { RecentToolCall } from "../agents/types.js";
import { isHighRiskRule } from "../capture/correction.js";
import { isEphemeralTaskConstraint, isNonUserCaptureContext } from "../capture/context.js";
import { isFixedReplyInstruction } from "../capture/fixed-reply.js";
import { decideCaptureScope } from "../capture/scope.js";
import { isUmpSourceRecord } from "../capture/provenance.js";
import { getRepoQualityProfile, seedCandidateConfidence } from "../repo/quality.js";
import type { ExtractedRule, ExtractRulesFromPromptResult } from "./tasks.js";
import type { ApplyOutcome } from "./appliers-types.js";
import { recordCaptureReceipt, type CaptureReasonCode } from "../capture/receipts.js";

// LLM-primary capture applier. The LLM extracted zero or more rules from the
// raw user prompt; for each one we create a candidate memory (subject to
// dedup against existing same-repo memories). The applier never auto-promotes
// on first capture — promotion flows through repetition or explicit user
// confirm, same as the regex path. Destructive-risky rules and
// trigger-template rules are always created as candidates, never active,
// regardless of confidence.
//
// When a rule duplicates an existing memory we must still record the repeat:
// this path previously just skipped, which discarded the repetition signal
// entirely. Since the LLM path is the primary capture path whenever a
// provider is configured, that left repetition_count at 0 for essentially
// every candidate and made repeat-based promotion unreachable — the store
// captured knowledge but never learned from it.

export function applyExtractRulesFromPrompt(
  db: RecallDb,
  task: MaintenanceTask,
  result: ExtractRulesFromPromptResult,
): ApplyOutcome {
  const payload = task.payload as {
    repo?: string | null;
    path?: string | null;
    agent?: string | null;
    session_id?: string;
    raw_prompt?: string;
    prev_assistant_turn?: string | null;
    recent_tool_calls?: RecentToolCall[] | null;
    affects?: string | null;
  };
  const repo = payload.repo ?? null;
  const profile = getRepoQualityProfile(db, repo ?? undefined);

  const receipt = (reason_code: CaptureReasonCode, memoryIds: string[] = []) => recordCaptureReceipt({
    db, text: payload.raw_prompt ?? "", stage: "extraction", reason_code,
    repo, memory_ids: memoryIds, task_id: task.id,
    session_id: payload.session_id ?? null, source: "daemon",
  });
  if (!result.rules || result.rules.length === 0 || isNonUserCaptureContext(payload.raw_prompt ?? "")) {
    receipt(isNonUserCaptureContext(payload.raw_prompt ?? "") ? "not_user_text" : "extraction_no_rule");
    return { audit_entry_id: null, target_id: task.id, changed_fields: [] };
  }

  // enqueueExtractRulesFromPrompt carries the surrounding turn and tool calls;
  // dropping them here produced an empty stub that downstream verify/refine
  // prompts then had to judge blind.
  const captureContext: CaptureContext = {
    prev_assistant_text: payload.prev_assistant_turn ?? undefined,
    recent_tool_calls: (payload.recent_tool_calls ?? []).slice(-5).map((toolCall) => ({
      name: toolCall.name,
      path: toolCall.path,
      exit_code: toolCall.exit_code,
    })),
    repo,
    path: payload.path ?? null,
    agent: payload.agent ?? undefined,
  };

  // Same scope decision as the regex capture path: with no repo, a rule that
  // names a known repo is stored there, and one with its own repo-specific
  // signal is stored global but flagged so it never auto-promotes.
  const knownRepos = repo ? [] : listRepos(db);

  const createdIds: string[] = [];
  const reinforcedIds: string[] = [];
  const sessionId = payload.session_id ?? "unknown";
  for (const rule of result.rules) {
    // Session-only instructions already govern the live turn. Trust the LLM's
    // language-independent durability judgment when present; use the narrow
    // English heuristic only for legacy responses that predate that field.
    if (
      rule.scope === "session" ||
      isFixedReplyInstruction(rule.text) ||
      rule.durability === "ephemeral" ||
      rule.durability === "ambiguous" ||
      (
        rule.durability !== "durable" &&
        isEphemeralTaskConstraint(rule.text, payload.raw_prompt ?? "")
      )
    ) {
      continue;
    }

    const evidence: EvidenceEntry = {
      type: "session_correction",
      session: sessionId,
      timestamp: new Date().toISOString(),
      context: payload.raw_prompt ?? "",
    };

    const note = rule.affects ?? payload.affects ?? null;
    const decision = decideCaptureScope(knownRepos, repo, rule.text, rule.scope, rule.path_scope ?? null);
    const ruleRepo = decision.repo;
    const ruleProfile = ruleRepo === repo ? profile : getRepoQualityProfile(db, ruleRepo ?? undefined);
    const ruleContext: CaptureContext = {
      ...captureContext,
      repo: ruleRepo,
      ...(decision.scope_unresolved
        ? { scope_unresolved: true, scope_reason: decision.scope_unresolved }
        : {}),
    };
    const duplicate = findSimilar(db, ruleRepo, rule);
    // Similar is not the same: a rule that contradicts its match is a new
    // memory, and the contradiction is flagged rather than reinforced.
    const conflict = duplicate ? mergeConflict(duplicate, rule.text) : null;
    if (duplicate && !conflict) {
      const before = getMemory(db, duplicate.id);
      if (note && !before?.note) setMemoryNote(db, duplicate.id, note);
      appendEvidence(db, duplicate.id, evidence);
      restoreAutoInject(db, duplicate.id);
      // Only replace stored context when this capture actually knows more.
      // capture_context is a plain overwrite, so a context-poor repeat would
      // otherwise erase the richer context of the original capture.
      if (isRicherCaptureContext(ruleContext, before?.capture_context ?? null)) {
        // Keep an unresolved-scope flag: a restatement carries no new scope
        // evidence, so only an explicit confirm may clear it.
        const carried = before?.capture_context?.scope_unresolved
          ? { scope_unresolved: true, scope_reason: before.capture_context.scope_reason }
          : {};
        updateMemoryCaptureContext(db, duplicate.id, { ...ruleContext, ...carried });
      }
      // Only distinct sessions count as repetition: one session restating the
      // same rule five times is one signal, not five.
      const alreadySeenThisSession = before?.evidence.some(
        (entry) => entry.type === "session_correction" && entry.session === sessionId,
      );
      if (before && !alreadySeenThisSession) {
        incrementMemoryRepetition(db, duplicate.id);
      }

      const updated = getMemory(db, duplicate.id);
      if (
        updated &&
        updated.status !== "active" &&
        !updated.capture_context?.scope_unresolved &&
        !rule.is_destructive_risky &&
        !isHighRiskRule(updated.text) &&
        countDistinctCorrectionSessions(updated) >= ruleProfile.repeat_sessions_required
      ) {
        promoteMemory(db, duplicate.id, "repeat_correction");
        const after = getMemory(db, duplicate.id);
        recordAuditWithSnapshot(
          db,
          duplicate.id,
          "promoted",
          `maintenance:${task.claimed_by ?? "llm"}`,
          `repetition:${after?.repetition_count ?? updated.repetition_count}`,
          before ?? null,
          after ?? null,
        );
      }
      applySupersession(db, duplicate.id);
      reinforcedIds.push(duplicate.id);
      continue;
    }

    const memoryType = (rule.type as MemoryType) ?? "rule";
    const id = createMemory(db, {
      type: memoryType,
      text: rule.text,
      scope: decision.scope,
      path_scope: decision.path_scope,
      repo: ruleRepo,
      source: "user_correction",
      confidence: seedCandidateConfidence(rule.confidence, ruleProfile),
      evidence: [evidence],
      capture_context: ruleContext,
      note,
    });
    createdIds.push(id);
    if (duplicate && conflict?.contradiction) {
      recordContradiction(db, duplicate.id, id, conflict.contradiction);
    }
    applySupersession(db, id);

    const after = getMemory(db, id);
    recordAuditWithSnapshot(
      db,
      id,
      "created",
      `maintenance:${task.claimed_by ?? "llm"}`,
      `extract_rules_from_prompt:${task.id}${rule.rationale ? `:${rule.rationale.slice(0, 200)}` : ""}`,
      null,
      after ?? null,
    );

    // High-risk rules never auto-promote, even if LLM gives high confidence.
    // All first captures remain candidates; this branch documents the stricter
    // explicit-confirm requirement for high-risk rules.
    if (rule.is_destructive_risky || isHighRiskRule(rule.text)) {
      // No-op; candidate stays candidate until explicit confirm.
    }
  }

  const changed: string[] = [];
  if (createdIds.length > 0) changed.push("created_memories");
  if (reinforcedIds.length > 0) changed.push("reinforced_memories");
  if (createdIds.length + reinforcedIds.length === 0) {
    receipt("extraction_ephemeral");
  } else if (createdIds.length === 0) {
    receipt("duplicate_of_existing", reinforcedIds);
  } else {
    // stored_active depends only on what this capture created.
    receipt(createdIds.some((id) => getMemory(db, id)?.status === "active") ? "stored_active" : "stored_candidate", [...createdIds, ...reinforcedIds]);
  }

  return {
    audit_entry_id: null,
    target_id: createdIds[0] ?? reinforcedIds[0] ?? task.id,
    changed_fields: changed,
  };
}

function captureContextDetail(context: CaptureContext | null): number {
  if (!context) return -1;
  return (
    (context.prev_assistant_text ? 1 : 0) +
    (context.recent_tool_calls?.length ?? 0) +
    (context.path ? 1 : 0) +
    (context.agent ? 1 : 0)
  );
}

function isRicherCaptureContext(
  next: CaptureContext,
  current: CaptureContext | null,
): boolean {
  return captureContextDetail(next) >= captureContextDetail(current);
}

// Returns the existing memory this rule duplicates, so the caller can record
// the repeat as evidence instead of dropping it.
function findSimilar(
  db: RecallDb,
  repo: string | null,
  rule: ExtractedRule,
): ReturnType<typeof getMemory> | undefined {
  // No-repo (global-scope) rules dedup against the other no-repo memories.
  // Bailing out here let every paraphrase of a global rule pile up as a new
  // candidate the user had to reject again.
  const ruleIsHighRisk = rule.is_destructive_risky || isHighRiskRule(rule.text);
  const candidates = queryMemories(db, {
    repo: repo ?? undefined,
    ...(ruleIsHighRisk ? {} : { type: rule.type as MemoryType }),
  })
    .filter((memory) => (repo ? true : memory.repo == null))
    .filter((memory) => memory.status !== "rejected")
    // Never reinforce a UMP source record from a capture: the overwrite would
    // drop its stored protocol record.
    .filter((memory) => !isUmpSourceRecord(memory));
  const normalized = rule.text.toLowerCase().trim();
  return candidates.find((memory) => {
    if (memory.text.toLowerCase().trim() === normalized) return true;
    if (ruleIsHighRisk && isHighRiskRule(memory.text)) {
      return containmentOverlap(memory.text, rule.text) >= 0.65;
    }
    return jaccard(memory.text, rule.text) >= 0.85;
  });
}

function jaccard(a: string, b: string): number {
  const wordsA = new Set(tokens(a));
  const wordsB = new Set(tokens(b));
  const intersection = [...wordsA].filter((w) => wordsB.has(w));
  const union = new Set([...wordsA, ...wordsB]);
  return union.size === 0 ? 0 : intersection.length / union.size;
}

function containmentOverlap(a: string, b: string): number {
  const wordsA = new Set(tokens(a));
  const wordsB = new Set(tokens(b));
  const intersection = [...wordsA].filter((w) => wordsB.has(w));
  const smaller = Math.min(wordsA.size, wordsB.size);
  return smaller === 0 ? 0 : intersection.length / smaller;
}

function tokens(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9.]+/g) ?? [];
}
