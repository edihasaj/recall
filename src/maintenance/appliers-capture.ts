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
import { closestStatement, mayRepeat } from "../capture/merge-guard.js";
import { normalizeDedupeText } from "../models/dedupe.js";
import { storedPlace } from "../models/memory-create.js";
import type { CaptureContext, EvidenceEntry, MaintenanceTask, MemoryItem, MemoryType } from "../types.js";
import type { RecentToolCall } from "../agents/types.js";
import { isHighRiskRule } from "../capture/correction.js";
import { isEphemeralTaskConstraint, isMachinePrompt, speaksOfOneSession } from "../capture/context.js";
import { isFixedReplyInstruction } from "../capture/fixed-reply.js";
import { decideCaptureScope } from "../capture/scope.js";
import { isTypedIn, ownWordsBehind } from "../capture/own-words.js";
import { isUmpSourceRecord, whoSaidIt } from "../capture/provenance.js";
import { getRepoQualityProfile, seedCandidateConfidence } from "../repo/quality.js";
import { withoutSecret } from "../security/redaction.js";
import { asHisMessage } from "./his-words.js";
import type { ExtractRulesFromPromptResult } from "./tasks.js";
import type { ApplyOutcome } from "./appliers-types.js";

interface CapturePayload {
  repo?: string | null;
  path?: string | null;
  agent?: string | null;
  session_id?: string;
  raw_prompt?: string;
  agent_said?: string;
  picked?: boolean;
  prev_assistant_turn?: string | null;
  recent_tool_calls?: RecentToolCall[] | null;
  affects?: string | null;
  reported_by_agent?: boolean;
  typed?: boolean;
}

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
  byAgent = false,
): ApplyOutcome {
  const payload = task.payload as CapturePayload;
  const repo = payload.repo ?? null;
  const profile = getRepoQualityProfile(db, repo ?? undefined);

  if (!result.rules || result.rules.length === 0 || isMachinePrompt(payload.raw_prompt ?? "")) {
    return { audit_entry_id: null, target_id: task.id, changed_fields: [], memory_ids: [] };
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
  const knownRepos = repo && !result.rules.some((rule) => rule.repo) ? [] : listRepos(db);

  const createdIds: string[] = [];
  const reinforcedIds: string[] = [];
  for (const found of result.rules) {
    // An agent reported it, and the user had said it himself. Then his message stands behind the line.
    const his = byAgent ? null : asHisMessage(task, found.text);
    const said = his?.payload as CapturePayload | undefined ?? payload;
    const sessionId = said.session_id ?? "unknown";
    // A line stands on the user's list as his word. What only the agent wrote before his message is not.
    if (said.agent_said && !isTypedIn(said.raw_prompt ?? "", found.durability_evidence ?? "")) continue;
    // Recall keeps no password, and a sentence that is about nothing else helps nobody without it.
    const text = withoutSecret(found.text);
    if (text === null) continue;
    const rule = { ...found, text };
    // Session-only instructions already govern the live turn. Trust the LLM's
    // language-independent durability judgment when present; use the narrow
    // English heuristic only for legacy responses that predate that field.
    if (
      rule.scope === "session" ||
      speaksOfOneSession(rule.text) ||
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

    // The agent knew which names he meant, so what it reports is no mere translation.
    const own_words = payload.picked || his ? null : ownWordsBehind(rule.text, payload.raw_prompt ?? "", [rule, ...result.rules].map((one) => one.durability_evidence ?? ""));
    const evidence: EvidenceEntry = {
      type: "session_correction",
      session: sessionId,
      // When it was typed. A model can read it hours later, and what was said last holds.
      timestamp: (his ?? task).created_at,
      context: said.raw_prompt ?? "",
      ...whoSaidIt({ ...said, reported_by_agent: byAgent || said.reported_by_agent }),
      ...(own_words ? { own_words } : {}),
    };

    const note = withoutSecret(rule.affects ?? payload.affects ?? "") || null;
    // What changes a line of another project belongs to that one. A name that a model has made up is none.
    const home = rule.repo && knownRepos.includes(rule.repo) ? rule.repo : repo;
    const decision = decideCaptureScope(knownRepos, home, rule.text, rule.scope, rule.path_scope ?? null);
    const ruleRepo = decision.repo;
    const ruleProfile = ruleRepo === repo ? profile : getRepoQualityProfile(db, ruleRepo ?? undefined);
    const unresolved = decision.scope_unresolved ?? (ruleRepo === null ? rule.scope_unresolved : undefined);
    const ruleContext: CaptureContext = {
      ...captureContext,
      repo: ruleRepo,
      ...(unresolved ? { scope_unresolved: true, scope_reason: unresolved } : {}),
    };
    const isRisky = rule.is_destructive_risky || isHighRiskRule(rule.text);
    const memoryType = (rule.type as MemoryType) ?? "rule";
    // Similar is not the same: a rule that contradicts its match is a new
    // memory, and the contradiction is flagged rather than reinforced.
    // Where it will be stored: a rule for every project has none, also when it is said inside one.
    const place = storedPlace(decision);
    const { memory: duplicate, conflict } = closestStatement(findSimilar(db, place, { ...rule, type: memoryType }, isRisky), { ...place, text: rule.text }) ?? {};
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
      // Why the model took it can repeat what the agent wrote before the message, and that is not kept.
      `extract_rules_from_prompt:${task.id}${rule.rationale && !payload.agent_said ? `:${rule.rationale.slice(0, 200)}` : ""}`,
      null,
      after ?? null,
    );

    // High-risk rules never auto-promote, even if LLM gives high confidence.
    // All first captures remain candidates; this branch documents the stricter
    // explicit-confirm requirement for high-risk rules.
    if (isRisky) {
      // No-op; candidate stays candidate until explicit confirm.
    }
  }

  const changed: string[] = [];
  if (createdIds.length > 0) changed.push("created_memories");
  if (reinforcedIds.length > 0) changed.push("reinforced_memories");

  return {
    audit_entry_id: null,
    target_id: createdIds[0] ?? reinforcedIds[0] ?? task.id,
    changed_fields: changed,
    memory_ids: [...createdIds, ...reinforcedIds],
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

// Returns the existing memories this rule may duplicate, so the caller can record
// the repeat as evidence instead of dropping it.
function findSimilar(
  db: RecallDb,
  { repo, path_scope }: Pick<MemoryItem, "repo" | "path_scope">,
  { text, type }: Pick<MemoryItem, "text" | "type">,
  isRisky: boolean,
): MemoryItem[] {
  // No-repo (global-scope) rules dedup against the other no-repo memories.
  // Bailing out here let every paraphrase of a global rule pile up as a new
  // candidate the user had to reject again.
  const candidates = queryMemories(db, { repo: repo ?? undefined })
    .filter((memory) => (repo ? true : memory.repo == null))
    .filter((memory) => memory.status !== "rejected" && mayRepeat(memory, { type, path_scope }))
    // Never reinforce a UMP source record from a capture: the overwrite would
    // drop its stored protocol record.
    .filter((memory) => !isUmpSourceRecord(memory));
  const normalized = normalizeDedupeText(text);
  return candidates.filter((memory) => {
    if (normalizeDedupeText(memory.text) === normalized) return true;
    if (isRisky && isHighRiskRule(memory.text)) {
      return containmentOverlap(memory.text, text) >= 0.65;
    }
    return jaccard(memory.text, text) >= 0.85;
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
