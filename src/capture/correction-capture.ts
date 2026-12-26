import { createHash } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import { enqueueExtractRulesFromPrompt, enqueueVerifyCapture } from "../maintenance/tasks.js";
import { hasAnyLlmProvider } from "../maintenance/dispatcher.js";
import { qualityReasons } from "../maintenance/cleanup.js";
import { appendEvidence, countDistinctCorrectionSessions, createMemory, getMemory, incrementMemoryRepetition, listRepos, promoteMemory, restoreAutoInject, updateMemoryCaptureContext } from "../models/memory.js";
import type { CreateMemoryInput } from "../models/memory.js";
import { normalizeDedupeText } from "../models/dedupe.js";
import { getRepoQualityProfile, seedCandidateConfidence } from "../repo/quality.js";
import { redactSensitiveText } from "../security/redaction.js";
import type { RecentToolCall } from "../agents/types.js";
import type { ActivitySource, CaptureContext, EvidenceEntry } from "../types.js";
import { recordAuditWithSnapshot } from "../audit/trail.js";
import { applySupersession } from "../contradictions/supersession.js";
import { recordContradiction } from "../contradictions/detector.js";
import { isAgentAuthoredPrompt } from "./agent-authored.js";
import { isNonUserCaptureContext } from "./context.js";
import { decideCaptureScope, inferScope } from "./scope.js";
import { mergeConflict } from "./merge-guard.js";
import { detectCorrections, ensureSentence, isHighRiskRule, isPromptWorthLLM } from "./correction-detect.js";
import { findDuplicateMemory, isSimilarToRejectedFragmentSemantic } from "./correction-rejected.js";
import { classifyNoSignalReason, recordCaptureReceipt, type CaptureReasonCode, type CaptureReceiptStage } from "./receipts.js";

// --- Process correction into memory ---

export interface CorrectionContext {
  sessionId: string;
  repo?: string;
  path?: string;
  agent?: string;
  prev_assistant_turn?: string;
  recent_tool_calls?: readonly RecentToolCall[];
  /** The calling agent already judged this as a possible durable rule from
   * meaning/context, so bypass the cheap keyword screen and invoke the
   * semantic capture judge when available. */
  force_semantic_capture?: boolean;
  /** The capturing agent's note of what the correction affects; see memories.note. */
  affects?: string;
  /** Where this capture came from; only affects the diagnostic receipt. */
  receipt_stage?: CaptureReceiptStage;
  receipt_source?: ActivitySource;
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
  /** Why this capture ended the way it did (diagnostic receipt). */
  reason_code: CaptureReasonCode;
  /** Ids created by this call, vs ids of pre-existing memories restated. */
  created_ids?: string[];
  duplicate_ids?: string[];
}

export async function processCorrection(
  db: RecallDb,
  text: string,
  ctx: CorrectionContext,
): Promise<ProcessCorrectionResult> {
  const receipt = (result: ProcessCorrectionResult, hashText: string): ProcessCorrectionResult => {
    recordCaptureReceipt({
      db, text: hashText, stage: ctx.receipt_stage ?? "explicit_capture",
      reason_code: result.reason_code, repo: ctx.repo ?? null,
      memory_ids: result.ids, task_id: result.pendingTaskId?.startsWith("dedup:") ? null : result.pendingTaskId ?? null,
      session_id: ctx.sessionId, source: ctx.receipt_source ?? "system",
    });
    return result;
  };
  // Redaction can garble the title that identifies an agent's report, so
  // recognize agent prompts before it as well as after.
  if (isAgentAuthoredPrompt(text)) return receipt({ ids: [], reason_code: "agent_authored" }, text);
  text = redactSensitiveText(text);

  // Quarantine non-user / adversarial turns before ANY capture path runs. This
  // covers the LLM-primary path (which bypasses detectCorrections) and the
  // direct MCP capture_correction/report_correction tools — the regex path is
  // additionally guarded inside detectCorrections.
  if (isNonUserCaptureContext(text)) return receipt({ ids: [], reason_code: "not_user_text" }, text);

  // LLM-primary path: when a provider is configured and either the cheap
  // pre-screen sees a rule signal or the calling agent semantically recognized
  // one, hand the raw statement to the LLM. The LLM extracts AND judges in one
  // call; the hook does not block while the dispatcher processes it.
  //
  // We deliberately bypass the regex extractor here. The LLM is the judge.
  if (
    process.env.RECALL_LLM_CAPTURE_DISABLED !== "true" &&
    hasAnyLlmProvider() &&
    (ctx.force_semantic_capture || isPromptWorthLLM(text))
  ) {
    const promptId = stablePromptId(ctx.sessionId, ctx.repo, text);
    const taskId = enqueueExtractRulesFromPrompt(db, {
      prompt_id: promptId,
      raw_prompt: text,
      repo: ctx.repo ?? null,
      path: ctx.path ?? null,
      agent: ctx.agent ?? null,
      session_id: ctx.sessionId,
      prev_assistant_turn: ctx.prev_assistant_turn ?? null,
      recent_tool_calls: ctx.recent_tool_calls ?? null,
      affects: ctx.affects ?? null,
    });
    // Best-effort wake-up; missing daemon is fine, the timer-based cycle
    // will still run.
    wakeDispatcherBestEffort();
    // taskId is null when the same prompt was already enqueued (idempotent dedupe);
    // we still surface a pending sentinel so callers don't misreport "no pattern detected".
    return receipt({
      ids: [], pendingTaskId: taskId ?? `dedup:${promptId}`,
      reason_code: taskId ? "queued_for_extraction" : "already_queued",
    }, text);
  }

  // --- Fallback: regex path (used when no LLM provider configured) ---
  // Quality-filter up front rather than inside the capture loop. The filter
  // used to run per-correction mid-loop, which meant a junk extraction was
  // worse than no extraction: it satisfied the "did the regex find anything"
  // check, suppressed the explicit-capture safety net below, and was then
  // discarded — so an intentional capture_correction call returned nothing and
  // reported "no correction pattern detected". Deciding what is usable before
  // asking whether anything is usable is the whole fix.
  const rawCorrections = detectCorrections(text);
  if (rawCorrections.length === 0 && !ctx.force_semantic_capture) {
    return receipt({ ids: [], reason_code: classifyNoSignalReason(text) }, text);
  }
  const corrections = rawCorrections.filter(
    (correction) =>
      correction.type === "review_pattern"
      || qualityReasons(correction.text).length === 0,
  );
  if (rawCorrections.length > 0 && corrections.length === 0 && !ctx.force_semantic_capture) {
    return receipt({ ids: [], reason_code: "low_quality" }, text);
  }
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
  if (corrections.length === 0) return receipt({ ids: [], reason_code: "no_rule_signal" }, text);
  const profile = getRepoQualityProfile(db, ctx.repo);
  // Without a repo context, a correction that names one of the repos Recall
  // already knows should still be stored against it, instead of silently
  // becoming a global rule. One query for the whole capture.
  const knownRepos = ctx.repo ? [] : listRepos(db);

  const ids: string[] = [];
  const createdIds: string[] = [];
  const duplicateIds: string[] = [];
  let sessionSkipped = 0;
  const captureContext = buildCaptureContext(ctx);
  let blockedByRejectedExemplar = 0;

  for (const correction of corrections) {
    // Phase D + D.next: skip captures that closely match something the user
    // previously rejected. Lexical Jaccard is the fast pre-pass; semantic
    // cosine via embeddings catches paraphrases when a provider is configured.
    if (await isSimilarToRejectedFragmentSemantic(db, correction.text)) {
      blockedByRejectedExemplar++;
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
    if (inferredScope.scope === "session") { sessionSkipped++; continue; }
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
        };

    const duplicate = await findDuplicateMemory(
      db,
      decision.repo ?? undefined,
      correction.type,
      correction.text,
      scopedProfile.dedup_similarity_threshold,
    );

    // A similar memory is only a duplicate when the capture restates it. A
    // capture that contradicts it becomes its own memory, and real
    // contradictions are flagged for review.
    const conflict = duplicate ? mergeConflict(duplicate, correction.text) : null;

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
      duplicateIds.push(duplicate.id);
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
    createdIds.push(id);
  }

  if (ids.length === 0) {
    const reason_code: CaptureReasonCode = blockedByRejectedExemplar > 0
      ? "similar_to_rejected"
      : sessionSkipped > 0 ? "session_only" : "no_rule_signal";
    return receipt({ ids, blockedByRejectedExemplar, reason_code, created_ids: createdIds, duplicate_ids: duplicateIds }, text);
  }
  const anyActive = ids.some((id) => getMemory(db, id)?.status === "active");
  const reason_code: CaptureReasonCode = createdIds.length === 0
    ? "duplicate_of_existing"
    : anyActive ? "stored_active" : "stored_candidate";
  return receipt({ ids, blockedByRejectedExemplar, reason_code, created_ids: createdIds, duplicate_ids: duplicateIds }, text);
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
