import { createHash } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import { activeTaskFor, enqueueExtractRulesFromPrompt, enqueueVerifyCapture } from "../maintenance/tasks.js";
import { resolveLlmProvider } from "../credentials/keychain.js";
import { qualityReasons } from "../maintenance/cleanup.js";
import { appendEvidence, countDistinctCorrectionSessions, createMemory, getMemory, incrementMemoryRepetition, listRepos, promoteMemory, restoreAutoInject, updateMemoryCaptureContext } from "../models/memory.js";
import type { CreateMemoryInput } from "../models/memory.js";
import { normalizeDedupeText } from "../models/dedupe.js";
import { getRepoQualityProfile, seedCandidateConfidence } from "../repo/quality.js";
import { toKeep } from "../security/named-secrets.js";
import { withoutSecret } from "../security/redaction.js";
import type { RecentToolCall } from "../agents/types.js";
import type { CaptureContext, EvidenceEntry } from "../types.js";
import { recordAuditWithSnapshot } from "../audit/trail.js";
import { applySupersession } from "../contradictions/supersession.js";
import { recordContradiction } from "../contradictions/detector.js";
import { isAgentAuthoredPrompt } from "./agent-authored.js";
import { whoSaidIt } from "./provenance.js";
import { isMachinePrompt, isNonUserCaptureContext } from "./context.js";
import { decideCaptureScope, inferScope } from "./scope.js";
import { detectCorrections, ensureSentence, isEligibleForOwnCapture, isHighRiskRule, isPromptWorthLLM, truncateOwnCaptureText } from "./correction-detect.js";
import { findDuplicateMemory, isSimilarToRejectedFragmentSemantic } from "./correction-rejected.js";
import { isAnswer, isForSecretsOnly } from "./own-capture.js";
import { skipReason, type CaptureReason } from "./outcome.js";

// --- Process correction into memory ---

export interface CorrectionContext {
  sessionId: string;
  repo?: string;
  path?: string;
  agent?: string;
  prev_assistant_turn?: string;
  /** The end of what the agent wrote before the message. Only the own model reads it, and it is not kept with a line. */
  agent_said?: string;
  /** He picked his answer on a card, so its words are the agent's. */
  picked?: boolean;
  recent_tool_calls?: readonly RecentToolCall[];
  /** The calling agent already judged this as a possible durable rule from
   * meaning/context, so bypass the cheap keyword screen and invoke the
   * semantic capture judge when available. */
  force_semantic_capture?: boolean;
  /** The capturing agent's note of what the correction affects; see memories.note. */
  affects?: string;
  /** An agent or another program says it, not the user himself. */
  reported_by_agent?: boolean;
  /** It comes from a terminal or an app in which a person types. */
  typed?: boolean;
}

export interface ProcessCorrectionResult {
  ids: string[];
  /**
   * Set when the LLM-primary path enqueues a background extraction task instead
   * of producing candidate memories synchronously. Lets callers distinguish
   * "no pattern detected" (both fields empty) from "queued for LLM extraction".
   */
  pendingTaskId?: string;
  /**
   * Captures skipped because they resembled something a human rejected. Kept
   * separate from "nothing detected": the two look identical to a caller but
   * mean opposite things, and reporting the wrong one sent agents looking for
   * a phrasing problem that did not exist.
   */
  blockedByRejectedExemplar?: number;
  /** Why the capture ended the way it did; see CAPTURE_REASONS. */
  reason_code: CaptureReason;
  /** Why other rules in the same text were not saved, where that differs from `reason_code`. */
  unsaved_reason_codes?: CaptureReason[];
}

export async function processCorrection(
  db: RecallDb,
  text: string,
  ctx: CorrectionContext,
): Promise<ProcessCorrectionResult> {
  // Redaction can garble the title that identifies an agent's report, so
  // recognize agent prompts before it as well as after.
  if (isAgentAuthoredPrompt(text)) return { ids: [], reason_code: "agent_authored" };
  let agent_said: string | undefined;
  ({ text, agent_said } = toKeep(ctx.sessionId, { text, agent_said: ctx.agent_said }));

  // Quarantine machine-written / adversarial turns before ANY capture path runs.
  // This covers the LLM-primary path (which bypasses detectCorrections) and the
  // direct MCP capture_correction/report_correction tools — the regex path is
  // additionally guarded inside detectCorrections.
  if (isMachinePrompt(text)) return { ids: [], reason_code: skipReason(text) };

  // LLM-primary path: when a provider is configured, hand the raw statement to
  // the LLM. The user's own model gets everything he types (see own-capture.ts).
  // Any other one gets what a rule pattern or the calling agent has recognized,
  // because each message costs there. The LLM extracts AND judges in one call;
  // the hook does not block while the dispatcher processes it.
  //
  // We deliberately bypass the regex extractor here. The LLM is the judge.
  // Capture switched off: do not even ask the Keychain for a provider.
  const llmCaptureOn = process.env.RECALL_LLM_CAPTURE_DISABLED !== "true";
  const selectedProvider = llmCaptureOn ? resolveLlmProvider() : null;
  const onlySecrets = selectedProvider === "own" && isForSecretsOnly(text, agent_said);
  // A lasting fact can stand beside a question. Only the own model is asked to look for it.
  if (selectedProvider !== "own" && isNonUserCaptureContext(text)) return { ids: [], reason_code: skipReason(text) };
  if (
    llmCaptureOn &&
    selectedProvider &&
    ((selectedProvider === "own" && (isEligibleForOwnCapture(text) || isAnswer(text, agent_said))) ||
      onlySecrets ||
      ctx.force_semantic_capture ||
      isPromptWorthLLM(text))
  ) {
    const captureText = selectedProvider === "own" ? truncateOwnCaptureText(text) : text;
    // "The second one" says something else after another question.
    const said = selectedProvider === "own" ? agent_said : undefined;
    const promptId = stablePromptId(ctx.sessionId, ctx.repo, said ? `${captureText}\u001f${said}` : captureText);
    const taskId = enqueueExtractRulesFromPrompt(db, {
      prompt_id: promptId,
      raw_prompt: captureText,
      repo: ctx.repo ?? null,
      path: ctx.path ?? null,
      agent: ctx.agent ?? null,
      session_id: ctx.sessionId,
      prev_assistant_turn: ctx.prev_assistant_turn ?? null,
      ...(said ? { agent_said: said, ...(ctx.picked ? { picked: true as const } : {}) } : {}),
      recent_tool_calls: ctx.recent_tool_calls ?? null,
      affects: ctx.affects ?? null,
      reported_by_agent: ctx.reported_by_agent === true,
      typed: ctx.typed === true,
      // Later another process may see other settings. It must not send this to anybody else.
      ...(selectedProvider === "own" ? { queued_for: "own" as const } : {}),
      ...(onlySecrets && !ctx.force_semantic_capture ? { only_secrets: true } : {}),
    });
    // Best-effort wake-up; missing daemon is fine, the timer-based cycle
    // will still run.
    wakeDispatcherBestEffort();
    // taskId is null when the same prompt was already enqueued (idempotent dedupe);
    // that task is named then, so callers don't misreport "no pattern detected".
    return {
      ids: [],
      pendingTaskId: taskId ?? activeTaskFor(db, "extract_rules_from_prompt", promptId) ?? "already queued",
      reason_code: taskId ? "queued" : "already_queued",
    };
  }

  // --- Fallback: regex path (used when no LLM provider configured) ---
  // Quality-filter up front rather than inside the capture loop. The filter
  // used to run per-correction mid-loop, which meant a junk extraction was
  // worse than no extraction: it satisfied the "did the regex find anything"
  // check, suppressed the explicit-capture safety net below, and was then
  // discarded — so an intentional capture_correction call returned nothing and
  // reported "no correction pattern detected". Deciding what is usable before
  // asking whether anything is usable is the whole fix.
  const detected = detectCorrections(text);
  const corrections = detected.filter(
    (correction) =>
      correction.type === "review_pattern"
      || qualityReasons(correction.text).length === 0,
  );
  const unsaved = new Set<CaptureReason>();
  if (corrections.length > 0 && corrections.length < detected.length) unsaved.add("low_quality");
  // Without an LLM provider, an explicit semantic capture tool call is still
  // useful evidence. Store the concise user statement as a low-confidence
  // candidate; repetition/confirmation remains required before activation.
  //
  // Deliberately not quality-filtered: the caller has already judged this a
  // durable rule, and 0.35 keeps it a candidate needing confirmation. Losing
  // it outright is the worse failure — the user believes a rule was stored.
  if (corrections.length === 0 && ctx.force_semantic_capture) {
    corrections.push({
      type: "rule",
      text: ensureSentence(text),
      confidence: 0.35,
      original: text,
    });
  } else if (
    ctx.force_semantic_capture
    && corrections.length === 1
    && corrections[0].type !== "review_pattern"
    && isSingleStatement(text)
  ) {
    // The caller chose these exact words as the rule. The regex extractor
    // rewrites or trims them ("don't use X, use Y" -> "Do not use X. Use Y
    // instead.") and can drop qualifying clauses, so an explicit capture of
    // one statement keeps the whole statement and only borrows the type and
    // confidence the extractor inferred.
    corrections[0] = { ...corrections[0], text: ensureSentence(text.trim()), original: text };
  }
  if (corrections.length === 0) {
    return { ids: [], reason_code: detected.length > 0 ? "low_quality" : skipReason(text) };
  }
  const profile = getRepoQualityProfile(db, ctx.repo);
  // Without a repo context, a correction that names one of the repos Recall
  // already knows should still be stored against it, instead of silently
  // becoming a global rule. One query for the whole capture.
  const knownRepos = ctx.repo ? [] : listRepos(db);

  const ids: string[] = [];
  const captureContext = buildCaptureContext(ctx);
  let blockedByRejectedExemplar = 0;
  let created = 0;

  const storable = corrections.flatMap((found) => {
    const kept = withoutSecret(found.text);
    if (kept !== found.text) unsaved.add("holds_secret");
    return kept === null ? [] : [{ ...found, text: kept }];
  });
  for (const correction of storable) {
    // Phase D + D.next: skip captures that closely match something the user
    // previously rejected. Lexical Jaccard is the fast pre-pass; semantic
    // cosine via embeddings catches paraphrases when a provider is configured.
    if (await isSimilarToRejectedFragmentSemantic(db, correction.text)) {
      blockedByRejectedExemplar++;
      unsaved.add("similar_to_rejected");
      continue;
    }

    const inferredScope = inferScope(
      correction.text,
      ctx.path,
      undefined,
      {
        prev_assistant_turn: ctx.prev_assistant_turn,
        recent_tool_calls: ctx.recent_tool_calls,
        original_text: text,
      },
    );
    // Recall is the cross-session store. A "just for now" instruction stays
    // authoritative in conversation context but must not become persistent
    // memory.
    if (inferredScope.scope === "session") {
      unsaved.add("session_only");
      continue;
    }
    const decision = decideCaptureScope(
      knownRepos,
      ctx.repo,
      correction.text,
      inferredScope.scope,
      inferredScope.path_scope,
    );
    // Thresholds follow the repo the memory is stored under.
    const scopedProfile = (decision.repo ?? undefined) === (ctx.repo ?? undefined)
      ? profile
      : getRepoQualityProfile(db, decision.repo ?? undefined);

    const evidence: EvidenceEntry = correction.type === "review_pattern"
      ? {
          type: "review_feedback",
          reported_by_user: true,
          timestamp: new Date().toISOString(),
          context: text,
        }
      : {
          type: "session_correction",
          session: ctx.sessionId,
          timestamp: new Date().toISOString(),
          context: text,
          ...whoSaidIt(ctx),
        };

    const closest = await findDuplicateMemory(
      db,
      { type: correction.type, text: correction.text, scope: decision.scope, repo: decision.repo, path_scope: decision.path_scope },
      scopedProfile.dedup_similarity_threshold,
    );

    // A similar memory is only a duplicate when the capture restates it. A
    // capture that contradicts it becomes its own memory, and real
    // contradictions are flagged for review.
    const { memory: duplicate, conflict } = closest ?? {};

    if (duplicate && !conflict) {
      const before = getMemory(db, duplicate.id);
      appendEvidence(db, duplicate.id, evidence);
      restoreAutoInject(db, duplicate.id);
      if (captureContext) {
        // Restating a flagged memory must not erase the flag: the restatement
        // itself carries no scope evidence, so the unresolved scope stands
        // until an explicit confirm resolves it.
        const carried = before?.capture_context?.scope_unresolved
          ? { scope_unresolved: true, scope_reason: before.capture_context.scope_reason }
          : {};
        const merged = mergeScopeDecision(captureContext, decision);
        updateMemoryCaptureContext(db, duplicate.id, { ...(merged ?? {}), ...carried });
      }
      if (before && !before.evidence.some((entry) => entry.type === "session_correction" && entry.session === ctx.sessionId)) {
        incrementMemoryRepetition(db, duplicate.id);
      }
      const updated = getMemory(db, duplicate.id);

      if (
        updated &&
        updated.status !== "active" &&
        !updated.capture_context?.scope_unresolved &&
        !isHighRiskRule(updated.text) &&
        countDistinctCorrectionSessions(updated) >= scopedProfile.repeat_sessions_required
      ) {
        promoteMemory(db, duplicate.id, "repeat_correction");
        const after = getMemory(db, duplicate.id);
        recordAuditWithSnapshot(
          db,
          duplicate.id,
          "promoted",
          "system",
          `repetition:${after?.repetition_count ?? updated.repetition_count}`,
          before ?? null,
          after ?? null,
        );
      }

      // Restating a choice makes it the newest statement again.
      applySupersession(db, duplicate.id);
      ids.push(duplicate.id);
      continue;
    }

    // New candidate
    const input: CreateMemoryInput = {
      type: correction.type,
      text: correction.text,
      scope: decision.scope,
      path_scope: decision.path_scope,
      repo: decision.repo,
      source:
        correction.type === "review_pattern"
          ? "user_reported_review"
          : "user_correction",
      confidence: seedCandidateConfidence(
        Math.min(1, correction.confidence + inferredScope.confidence_modifier),
        scopedProfile,
      ),
      evidence: [evidence],
      capture_context: mergeScopeDecision(captureContext, decision),
    };

    const id = createMemory(db, input);
    created++;
    if (duplicate && conflict?.contradiction) {
      recordContradiction(db, duplicate.id, id, conflict.contradiction);
    }
    applySupersession(db, id);
    // Phase E1: enqueue an LLM verify pass. No-op when no provider credentials
    // are configured — the task accumulates and surfaces via SessionStart for
    // the live agent to claim, or runs from the daemon dispatcher.
    enqueueVerifyCapture(db, {
      id,
      text: input.text,
      scope: input.scope,
      path_scope: input.path_scope ?? null,
      repo: input.repo ?? null,
      capture_context: captureContext ?? null,
    });
    ids.push(id);
  }

  const nothingSaved = (["similar_to_rejected", "session_only"] as const).find((code) => unsaved.has(code)) ?? "holds_secret";
  const reason_code = created > 0 ? "stored" : ids.length > 0 ? "repeated" : nothingSaved;
  unsaved.delete(reason_code);
  return {
    ids,
    blockedByRejectedExemplar,
    reason_code,
    ...(unsaved.size > 0 ? { unsaved_reason_codes: [...unsaved] } : {}),
  };
}

function isSingleStatement(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length <= 500 && !/\r?\n/.test(trimmed);
}

/**
 * Fold the capture-scope decision into the memory's capture context: the
 * resolved repo (when the text named one) and the unresolved-scope marker
 * (when a repo-specific signal named none), so both survive into the row
 * without a schema change.
 */
function mergeScopeDecision(
  base: CaptureContext | null,
  decision: ReturnType<typeof decideCaptureScope>,
): CaptureContext | null {
  const extras: CaptureContext = {
    ...(decision.repo ? { repo: decision.repo } : {}),
    ...(decision.scope_unresolved
      ? { scope_unresolved: true, scope_reason: decision.scope_unresolved }
      : {}),
  };
  if (Object.keys(extras).length === 0) return base;
  return { ...(base ?? {}), ...extras };
}

function stablePromptId(sessionId: string, repo: string | undefined, text: string): string {
  const hash = createHash("sha256")
    .update(`${sessionId}\u001f${repo ?? ""}\u001f${normalizeDedupeText(text)}`)
    .digest("hex")
    .slice(0, 16);
  return `prompt:${sessionId}:${hash}`;
}

function buildCaptureContext(ctx: CorrectionContext): CaptureContext | null {
  const recentToolCalls = (ctx.recent_tool_calls ?? [])
    .slice(-5)
    .map((toolCall) => ({
      name: toolCall.name,
      path: toolCall.path ?? extractContextPath(toolCall.input_summary),
      exit_code: toolCall.exit_code,
    }));

  const hasContext =
    Boolean(ctx.prev_assistant_turn) ||
    recentToolCalls.length > 0 ||
    Boolean(ctx.repo) ||
    Boolean(ctx.path) ||
    Boolean(ctx.agent);

  if (!hasContext) return null;

  return {
    prev_assistant_text: ctx.prev_assistant_turn,
    recent_tool_calls: recentToolCalls,
    repo: ctx.repo ?? null,
    path: ctx.path ?? null,
    agent: ctx.agent,
  };
}

function extractContextPath(text?: string): string | undefined {
  if (!text) return undefined;
  const match = text.match(
    /\b((?:src|lib|app|components|utils|test|spec)\/[\w./-]+|[\w./-]+\.(?:ts|tsx|js|jsx|py|rs|go|swift|java|rb|json|toml|ya?ml))\b/,
  );
  return match?.[1];
}

// Best-effort wake-up to the local daemon's /dispatch/wake endpoint. The
// daemon listens on RECALL_PORT (default 7890); if it isn't running, the
// request fails silently and the timer-based dispatcher cycle catches up
// later. Debounced in the daemon itself so repeated hook calls collapse to
// one dispatch run.
function wakeDispatcherBestEffort(): void {
  const port = parseInt(process.env.RECALL_PORT ?? "7890", 10);
  // Fire-and-forget; don't await, don't crash the hook on failure.
  fetch(`http://127.0.0.1:${port}/dispatch/wake`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(250),
  }).catch(() => {
    // Daemon not running, port closed, or timeout — ignore. The dispatcher
    // will eventually pick up the task on its own schedule.
  });
}
