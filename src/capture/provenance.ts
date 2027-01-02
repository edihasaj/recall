import type { EvidenceEntry, MemoryItem } from "../types.js";
import { isFixedReplyInstruction } from "./fixed-reply.js";
import { agentAuthoredEnvelope, carriesUserMessage, handoffUserMessages, hasAgentTransportEnvelope } from "./agent-authored.js";

// These are transport envelopes, not natural-language intent heuristics.
// A generated message arriving on a user-prompt hook is still generated.
export function isGeneratedCaptureContext(text: string): boolean {
  return /^\s*<(?:system|developer|paseo-system|agent-response|task-notification|system-reminder|t3_context|assistant_citations)(?:\s|>)/i.test(text)
    || /^\s*\[(?:system|developer|tool result)\]/i.test(text)
    || /^\s*generate a title and a git branch name for a coding agent\b/i.test(text)
    || (/^\s*(?:classify|analy[sz]e|extract|score|summari[sz]e|generate|you are)\b/i.test(text)
      && /\b(?:return|output|respond)[^\n]{0,45}\bJSON\b/i.test(text)
      && (/"(?:expected_schema_version|schema_version|source_text|raw_prompt)"\s*:/.test(text)
        || /(?:^|\n)Routes:\s*\n/.test(text)));
}

export function containsGeneratedHistory(text: string): boolean {
  return text.split("\n").some((line) => isGeneratedCaptureContext(
    line.replace(/^\s*(?:[-*]\s*)?(?:\(\d+\)\s*)?/, ""),
  )) || isGeneratedCaptureContext(text);
}

/**
 * Whether a stored evidence context was certainly written by an agent. This
 * judges history, so it is stricter than the capture-time check: when the
 * author cannot be established, the memory keeps its standing.
 *
 * - Only transport envelopes count. A prompt that merely reads like a
 *   delegation brief does not.
 * - Before handoffs and notes were parsed, the whole text was stored as evidence
 *   and the rule may have come from its final user message. Such a text counts only
 *   when no user message survived (for example it was truncated first), or
 *   when its single user message is itself generated or agent-written. Several
 *   separators are ambiguous and keep the memory.
 */
export function isAgentAuthoredEvidenceContext(context: string): boolean {
  if (!hasAgentTransportEnvelope(context)) return false;
  if (!carriesUserMessage(agentAuthoredEnvelope(context))) return true;
  const userMessages = handoffUserMessages(context);
  if (userMessages.length === 0) return true;
  if (userMessages.length > 1) return false;
  const userMessage = userMessages[0]!;
  return userMessage.length === 0
    || hasAgentTransportEnvelope(userMessage)
    || isGeneratedCaptureContext(userMessage);
}

export function isTaskLimitedRule(text: string): boolean {
  return /^\s*(?:for|during) (?:this|the current) (?:repository )?(?:review|task|turn|session)\b/i.test(text);
}

export function hasNonDurableProvenance(memory: MemoryItem): boolean {
  return standsApart(memory)
    || isTaskLimitedRule(memory.text)
    || isFixedReplyInstruction(memory.text)
    || hasOnlyTaskLimitedEvidence(memory);
}

function correctionEvidenceContexts(memory: MemoryItem): string[] {
  return memory.evidence
    .filter((entry) => entry.type === "session_correction" || entry.type === "review_feedback")
    .map((entry) => entry.context?.trim())
    .filter((context): context is string => Boolean(context));
}

function hasOnlyTaskLimitedEvidence(memory: MemoryItem): boolean {
  const contexts = correctionEvidenceContexts(memory);
  return contexts.length > 0 && contexts.every((context) =>
    isGeneratedCaptureContext(context)
    || isAgentAuthoredEvidenceContext(context)
    || isTaskLimitedRule(context)
    || isFixedReplyInstruction(context),
  );
}

export function hasOnlyGeneratedEvidence(memory: MemoryItem): boolean {
  const contexts = correctionEvidenceContexts(memory);
  return contexts.length > 0 && contexts.every(isGeneratedCaptureContext);
}

export function hasOnlyAgentAuthoredEvidence(memory: MemoryItem): boolean {
  const contexts = correctionEvidenceContexts(memory);
  return contexts.length > 0 && contexts.every(isAgentAuthoredEvidenceContext);
}

/**
 * True when a stored "user correction" was never written by the user: every
 * correction or review context is a generated or agent-written prompt. This
 * is narrower than `hasNonDurableProvenance`. It ignores the stored text, UMP
 * source records and other sources, so an explicit confirmation or one genuine
 * correction always clears it.
 */
export function isMisattributedCorrection(memory: MemoryItem): boolean {
  if (memory.source !== "user_correction" || standsApart(memory)) return false;
  const contexts = correctionEvidenceContexts(memory);
  return contexts.length > 0 && contexts.every((context) =>
    isGeneratedCaptureContext(context) || isAgentAuthoredEvidenceContext(context),
  );
}

/**
 * The single predicate for the persisted UMP source marker. Cleanup and
 * maintenance code that has a raw row (not a decoded `MemoryItem`) calls this
 * with the stored `capture_context` directly instead of reimplementing the
 * key check per feature.
 */
export function isUmpSourceCaptureContext(context: unknown): boolean {
  return (
    context != null &&
    typeof context === "object" &&
    !Array.isArray(context) &&
    Object.prototype.hasOwnProperty.call(context, "ump_record")
  );
}

/**
 * Faithful UMP writes are source assertions for the UMP query surface. They
 * are not ordinary Recall instructions, even when their native status is
 * active. A present record marker is fail-closed: an interrupted or corrupted
 * direct write must not become an ordinary instruction just because the
 * record can no longer be decoded. `ump_kind` alone remains legacy metadata.
 */
export function isUmpSourceRecord(memory: MemoryItem): boolean {
  return isUmpSourceCaptureContext(memory.capture_context);
}

/** Whether an agent has reported it as finished work. Takes a stored row as it is. */
export function isFinishedWorkCaptureContext(context: unknown): boolean {
  const marker = (context as { finished_work?: unknown } | null | undefined)?.finished_work;
  return marker != null && typeof marker === "object" && !Array.isArray(marker);
}

/** What an agent finished. What the user has said himself is a line of his, whatever else stands on it. */
export const isFinishedWork = (memory: MemoryItem): boolean =>
  isFinishedWorkCaptureContext(memory.capture_context) && !isUsersOwn(memory);

/**
 * Kept beside the user's lines and never one of them: a source record of UMP and a note of finished work. No message of
 * his is added to it, and neither a repetition nor a yes makes it a rule.
 */
export const standsApart = (memory: MemoryItem): boolean => isUmpSourceRecord(memory) || isFinishedWork(memory);

export const EXPLICIT_CONFIRM_CONTEXT = "user explicitly confirmed";
/** What the user typed into the app as a memory. */
export const APP_SESSION = "app";

/** The names Recall gave to a program's session before a report had a sign of its own. */
const PROGRAM_SESSION_RE = /^(?:mcp|mcp\b.*-capture|ump:.*)$/;

/** Hardly anybody types that much to an agent. What is as long is a task that a program wrote, or a pasted document. */
const LONG_TEXT = 2_000;

/** Whether the user wrote it. An agent's report has the same type, and so has a prompt that an agent wrote. */
export function isUserWritten(entry: EvidenceEntry): boolean {
  if (entry.type !== "session_correction" || entry.reported_by_agent) return false;
  const context = entry.context ?? "";
  return !PROGRAM_SESSION_RE.test(entry.session)
    && (entry.typed === true || entry.session === APP_SESSION || context.length < LONG_TEXT)
    && !isGeneratedCaptureContext(context)
    && !isAgentAuthoredEvidenceContext(context);
}

/** What an entry says about its writer: an agent, a person, or nothing when nobody knows. */
export function whoSaidIt(from: { reported_by_agent?: boolean; typed?: boolean }): { reported_by_agent?: true; typed?: true } {
  return from.reported_by_agent ? { reported_by_agent: true } : from.typed ? { typed: true } : {};
}

/** What the user said, or said yes to. One such entry is enough, whoever else reported it. */
export function isUsersOwn(memory: MemoryItem): boolean {
  return memory.evidence.some((entry) => isUserWritten(entry)
    && (memory.source === "user_correction"
      || (entry.type === "session_correction" && entry.context === EXPLICIT_CONFIRM_CONTEXT)));
}

/** It waits, or only agents and programs reported it. Repeating it made it active, but the user never said it. */
export function isUnconfirmed(memory: MemoryItem): boolean {
  return memory.status === "candidate" || (memory.source === "user_correction" && !isUsersOwn(memory));
}

/** Said in two sessions, typed into the app as a memory, or confirmed. A report of an agent counts for none of them. */
export function isConfirmedByUser(memory: MemoryItem): boolean {
  return hasUsersYes(memory) || new Set(ownWords(memory).map(({ session }) => session)).size > 1;
}

/** He pressed or typed "confirm" for exactly this one, or wrote it in the app himself. */
export function hasUsersYes(memory: MemoryItem): boolean {
  return ownWords(memory).some(({ context, session }) => context === EXPLICIT_CONFIRM_CONTEXT || session === APP_SESSION);
}

const ownWords = (memory: MemoryItem) =>
  memory.evidence.flatMap((entry) => (entry.type === "session_correction" && isUserWritten(entry) ? [entry] : []));

/** When the user last said it or said yes to it, in milliseconds. Of what he never said, when it was saved. */
export function lastSaidAt(memory: Pick<MemoryItem, "evidence" | "created_at">): number {
  const times = memory.evidence.flatMap((entry) =>
    entry.type === "session_correction" && isUserWritten(entry)
      ? [entry.timestamp, entry.said_again_at ?? ""].map((at) => Date.parse(at)).filter(Number.isFinite)
      : []);
  return times.length > 0 ? Math.max(...times) : Date.parse(memory.created_at) || 0;
}

/** Somebody else changed or sent them, so they are not the user's until he says or confirms them. */
export function asReports(evidence: readonly EvidenceEntry[]): EvidenceEntry[] {
  return evidence.map((entry) =>
    entry.type === "session_correction" ? { ...entry, reported_by_agent: true } : entry);
}

export function hasDirectCorrectionEvidence(memory: MemoryItem): boolean {
  return memory.source === "user_correction" && memory.evidence.some((entry) =>
    entry.type === "session_correction"
    && Boolean(entry.context?.trim())
    && !isGeneratedCaptureContext(entry.context ?? ""),
  );
}
