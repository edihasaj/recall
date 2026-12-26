import { createHash } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { activityEvents, memoryMaintenanceTasks } from "../db/schema.js";
import { createActivityEvent } from "../models/activity.js";
import { getMemory, queryMemories } from "../models/memory.js";
import { normalizeDedupeText } from "../models/dedupe.js";
import { redactSensitiveText } from "../security/redaction.js";
import type { ActivitySource } from "../types.js";
import { hasAnyLlmProvider } from "../maintenance/dispatcher.js";
import { qualityReasons } from "../maintenance/cleanup.js";
import { detectCorrections, isQuestionOnlyText, isPastedTranscriptText } from "./correction-detect.js";
import { isNonUserCaptureContext, isQuestionContext } from "./context.js";
import { isGeneratedCaptureContext } from "./provenance.js";
import { isAgentAuthoredPrompt } from "./agent-authored.js";
import { inferScope } from "./scope.js";
import { isSimilarToRejectedFragment } from "./correction-rejected.js";

/**
 * Capture receipts: one hash-only activity event per user prompt / explicit
 * capture call, plus a second event when a queued extraction result is
 * applied. The prompt text itself is never stored in a receipt — only its
 * SHA-256 over the normalized, redacted text.
 *
 * Receipts use their own `capture_receipt` event type (the column is plain
 * text, so no migration) and are queried by `event_type` in SQL. They inherit
 * the existing activity-event retention (`pruneOldActivityEvents`, default
 * 30 days), which deletes every row past the cutoff regardless of type.
 */

export const CAPTURE_REASON_CODES = [
  "not_user_text",
  "agent_authored",
  "automated",
  "question_only",
  "pasted_text",
  "no_rule_signal",
  "low_quality",
  "session_only",
  "similar_to_rejected",
  "queued_for_extraction",
  "already_queued",
  "extraction_no_rule",
  "extraction_ephemeral",
  "extraction_failed",
  "stored_candidate",
  "stored_active",
  "duplicate_of_existing",
] as const;
export type CaptureReasonCode = (typeof CAPTURE_REASON_CODES)[number];

export type CaptureReceiptStage = "prompt_hook" | "explicit_capture" | "extraction";
export type CaptureReceiptOutcome = "skipped" | "queued" | "stored" | "duplicate" | "blocked" | "failed";

export interface CaptureReceipt {
  prompt_hash: string;
  stage: CaptureReceiptStage;
  outcome: CaptureReceiptOutcome;
  reason_code: CaptureReasonCode;
  repo: string | null;
  memory_ids: string[];
  task_id: string | null;
  session_id: string | null;
  created_at: string;
}

export function outcomeForReason(reason: CaptureReasonCode): CaptureReceiptOutcome {
  switch (reason) {
    case "queued_for_extraction":
    case "already_queued":
      return "queued";
    case "stored_candidate":
    case "stored_active":
      return "stored";
    case "duplicate_of_existing":
      return "duplicate";
    case "similar_to_rejected":
      return "blocked";
    case "extraction_failed":
      return "failed";
    default:
      return "skipped";
  }
}

/** SHA-256 of the normalized, redacted text. Never the text itself. */
export function promptHash(text: string): string {
  return createHash("sha256").update(normalizeDedupeText(redactSensitiveText(text))).digest("hex");
}

export interface RecordCaptureReceiptInput {
  db: RecallDb;
  text: string;
  stage: CaptureReceiptStage;
  reason_code: CaptureReasonCode;
  repo?: string | null;
  memory_ids?: string[];
  task_id?: string | null;
  session_id?: string | null;
  source?: ActivitySource;
}

export function recordCaptureReceipt(input: RecordCaptureReceiptInput): void {
  try {
    const hash = promptHash(input.text);
    const outcome = outcomeForReason(input.reason_code);
    createActivityEvent(input.db, {
      session_id: input.session_id ?? "capture-receipt",
      repo: input.repo ?? null,
      source: input.source ?? "system",
      event_type: "capture_receipt",
      memory_ids: input.memory_ids ?? [],
      request: {
        name: "capture_receipt",
        kind: "capture_receipt",
        prompt_hash: hash,
        stage: input.stage,
        outcome,
        reason_code: input.reason_code,
        task_id: input.task_id ?? null,
      },
      result: {
        prompt_hash: hash,
        stage: input.stage,
        outcome,
        reason_code: input.reason_code,
        memory_ids: input.memory_ids ?? [],
        task_id: input.task_id ?? null,
      },
    });
  } catch {
    // Receipts are diagnostics; never fail a capture because one cannot be written.
  }
}

function isReceiptRequest(request: Record<string, unknown>): boolean {
  return request.kind === "capture_receipt" || request.name === "capture_receipt";
}

export function receiptFromEvent(event: {
  session_id: string | null;
  repo: string | null;
  memory_ids: unknown;
  request: unknown;
  result: unknown;
  created_at: string;
}): CaptureReceipt | null {
  const request = typeof event.request === "string" ? JSON.parse(event.request) : event.request ?? {};
  const result = typeof event.result === "string" ? JSON.parse(event.result) : event.result ?? {};
  if (!isReceiptRequest(request)) return null;
  if (typeof result.prompt_hash !== "string" || typeof result.reason_code !== "string") return null;
  return {
    prompt_hash: result.prompt_hash,
    stage: result.stage as CaptureReceiptStage,
    outcome: result.outcome as CaptureReceiptOutcome,
    reason_code: result.reason_code as CaptureReasonCode,
    repo: event.repo,
    memory_ids: Array.isArray(result.memory_ids) ? (result.memory_ids as string[]) : Array.isArray(event.memory_ids) ? event.memory_ids : [],
    task_id: typeof result.task_id === "string" ? result.task_id : null,
    session_id: event.session_id,
    created_at: event.created_at,
  };
}

export function listCaptureReceipts(db: RecallDb, hash?: string, limit = 100): CaptureReceipt[] {
  const conditions = [eq(activityEvents.event_type, "capture_receipt")];
  if (hash) conditions.push(sql`json_extract(${activityEvents.result}, '$.prompt_hash') = ${hash}`);
  const rows = db.select().from(activityEvents)
    .where(and(...conditions))
    .orderBy(desc(activityEvents.created_at))
    .limit(limit)
    .all();
  return rows.map(receiptFromEvent).filter((r): r is CaptureReceipt => r !== null);
}

/** Current state of the extraction task behind a queued receipt, or null when unknown. */
export type CaptureTaskState = "waiting" | "running" | "done" | "failed" | "expired" | "missing";

export function describeCaptureTask(db: RecallDb, taskId: string | null): {
  task_id: string | null;
  state: CaptureTaskState;
  status: string | null;
  failure_reason: string | null;
  attempts: number | null;
} | null {
  if (!taskId) return null;
  const row = db.select().from(memoryMaintenanceTasks).where(eq(memoryMaintenanceTasks.id, taskId)).get();
  if (!row) return { task_id: taskId, state: "missing", status: null, failure_reason: null, attempts: null };
  let state: CaptureTaskState;
  if (row.status === "pending") state = "waiting";
  else if (row.status === "completed") state = "done";
  else if (row.status === "abandoned") state = "failed";
  else if (row.status === "claimed" && row.claim_expires_at && row.claim_expires_at < new Date().toISOString()) state = "expired";
  else state = "running";
  return { task_id: taskId, state, status: row.status, failure_reason: row.failure_reason ?? null, attempts: row.attempts ?? null };
}

/** Redacted excerpt for a receipt, from all prompt/correction events of its session. */
export function excerptForReceipt(db: RecallDb, receipt: CaptureReceipt): string {
  if (!receipt.session_id) return "-";
  const rows = db.select().from(activityEvents)
    .where(and(eq(activityEvents.session_id, receipt.session_id),
      sql`${activityEvents.event_type} in ('session_event', 'correction')`))
    .orderBy(desc(activityEvents.created_at))
    .all();
  for (const row of rows) {
    const request = typeof row.request === "string" ? JSON.parse(row.request) : row.request ?? {};
    const result = typeof row.result === "string" ? JSON.parse(row.result) : row.result ?? {};
    const text = row.event_type === "correction" ? request.text : request.name === "prompt_submitted" ? result.text : undefined;
    if (typeof text === "string" && promptHash(text) === receipt.prompt_hash) {
      return text.replace(/\s+/g, " ").trim().slice(0, 120);
    }
  }
  return "-";
}

/** Current status of each memory a receipt names, by id. */
export function memoryStatusesForReceipt(db: RecallDb, receipt: CaptureReceipt): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of receipt.memory_ids) {
    const status = getMemory(db, id)?.status;
    if (status) out[id] = status;
  }
  return out;
}

/** Reason for a text the regex detector found nothing in (shared by hook + explain). */
export function classifyNoSignalReason(text: string): CaptureReasonCode {
  if (isQuestionOnlyText(text) || isQuestionContext(text)) return "question_only";
  if (isPastedTranscriptText(text)) return "pasted_text";
  return "no_rule_signal";
}

/** Reason for a prompt the hook declines before capture (shared by hook + explain). */
export function classifyHookSkip(input: {
  automated?: boolean;
  agentAuthored?: boolean;
  generated?: boolean;
  text: string;
}): CaptureReasonCode {
  if (input.automated) return "automated";
  if (input.agentAuthored) return "agent_authored";
  if (input.generated) return "not_user_text";
  if (isQuestionOnlyText(input.text) || isQuestionContext(input.text)) return "question_only";
  if (isPastedTranscriptText(input.text)) return "pasted_text";
  if (isNonUserCaptureContext(input.text)) return "not_user_text";
  return "no_rule_signal";
}

const EXPLANATIONS: Record<CaptureReasonCode, string> = {
  not_user_text: "The text looks generated, system, or non-user content, so it was not treated as a correction.",
  agent_authored: "The text was written by an agent (transport envelope), not by you.",
  automated: "The prompt was marked automated, so capture was skipped.",
  question_only: "The text is a question only; questions do not teach a durable rule.",
  pasted_text: "The text looks like pasted transcript/report output, not a direct instruction.",
  no_rule_signal: "No durable-rule signal was found in the text.",
  low_quality: "A pattern matched, but every match failed the quality filter.",
  session_only: "The instruction was scoped to this session only, so it was not stored permanently.",
  similar_to_rejected: "The text resembles a memory you previously rejected, so capture was blocked.",
  queued_for_extraction: "A rule signal was found and the prompt was queued for background LLM extraction.",
  already_queued: "This prompt was already queued for extraction; a duplicate task was not created.",
  extraction_no_rule: "Background extraction found no durable rule in the prompt.",
  extraction_ephemeral: "Background extraction found only session/ephemeral rules, so nothing was stored.",
  extraction_failed: "Background extraction failed before its result could be applied.",
  stored_candidate: "The text was stored as a candidate memory awaiting confirmation or repetition.",
  stored_active: "The text matched an existing memory and it is active.",
  duplicate_of_existing: "The text restated an existing memory; it was recorded as a repeat, not a new memory.",
};

export interface ExplainResult {
  prompt_hash: string;
  stage: CaptureReceiptStage;
  outcome: CaptureReceiptOutcome;
  reason_code: CaptureReasonCode;
  explanation: string;
  past_receipts: CaptureReceipt[];
}

/**
 * Dry run: no database writes, no LLM call. Runs the same classification
 * functions as the real capture path (LLM presence is an env check only).
 * `would` semantics: outcomes are what capture would do, not what happened.
 */
export async function explainCapture(
  db: RecallDb,
  text: string,
  opts: { repo?: string | null; automated?: boolean } = {},
): Promise<ExplainResult> {
  const hash = promptHash(text);
  const redacted = redactSensitiveText(text);
  const finish = (reason_code: CaptureReasonCode): ExplainResult => ({
    prompt_hash: hash,
    stage: "prompt_hook",
    outcome: outcomeForReason(reason_code),
    reason_code,
    explanation: EXPLANATIONS[reason_code],
    past_receipts: listCaptureReceipts(db, hash),
  });

  if (opts.automated) return finish("automated");
  if (isAgentAuthoredPrompt(text) || isAgentAuthoredPrompt(redacted)) return finish("agent_authored");
  if (isGeneratedCaptureContext(redacted)) return finish("not_user_text");
  if (isNonUserCaptureContext(redacted)) {
    if (isQuestionOnlyText(redacted) || isQuestionContext(redacted)) return finish("question_only");
    if (isPastedTranscriptText(redacted)) return finish("pasted_text");
    return finish("not_user_text");
  }
  // Mirror the hook: it only calls capture when the regex detector matches.
  const raw = detectCorrections(redacted);
  if (raw.length === 0) return finish(classifyNoSignalReason(redacted));
  // The hook calls capture with force_semantic_capture: true, so with a
  // provider configured every detected prompt queues — no extra screen.
  if (process.env.RECALL_LLM_CAPTURE_DISABLED !== "true" && hasAnyLlmProvider()) {
    return finish("queued_for_extraction");
  }
  // The hook's capture call uses force_semantic_capture: true, which keeps
  // the statement even when every match fails the quality filter.
  const usable = raw.filter((c) => c.type === "review_pattern" || qualityReasons(c.text).length === 0);
  const effective = usable.length > 0 ? usable : raw;
  if (effective.every((c) => inferScope(c.text, undefined, undefined, { original_text: redacted }).scope === "session")) {
    return finish("session_only");
  }
  if (effective.some((c) => isSimilarToRejectedFragment(db, c.text))) return finish("similar_to_rejected");
  // --repo scopes the duplicate check: a rule already stored for that repo
  // would be recorded as a repeat, not a new memory.
  if (opts.repo) {
    const existing = queryMemories(db, { repo: opts.repo });
    if (effective.some((c) => existing.some((m) => normalizeDedupeText(m.text) === normalizeDedupeText(c.text)))) {
      return finish("duplicate_of_existing");
    }
  }
  return finish("stored_candidate");
}

export { EXPLANATIONS as RECEIPT_EXPLANATIONS };
