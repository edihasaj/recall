import { and, desc, eq } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { auditTrail } from "../db/schema.js";
import { findSemanticDuplicates, findSimilarRejectedExemplar, loadEmbeddingConfigFromEnv } from "../embeddings/embeddings.js";
import {
  appendEvidence,
  countDistinctCorrectionSessions,
  createMemory,
  getMemory,
  incrementMemoryRepetition,
  promoteMemory,
  queryMemories,
  restoreAutoInject,
  updateMemoryCaptureContext,
} from "../models/memory.js";
import type { CreateMemoryInput } from "../models/memory.js";
import type { CaptureContext, MemoryItem, MemoryType, EvidenceEntry } from "../types.js";
import { getRepoQualityProfile, seedCandidateConfidence } from "../repo/quality.js";
import { enqueueExtractRulesFromPrompt, enqueueVerifyCapture } from "../maintenance/tasks.js";
import { hasAnyLlmProvider } from "../maintenance/dispatcher.js";
import { createHash } from "node:crypto";
import { inferScope } from "./scope.js";
import type { RecentToolCall } from "../agents/types.js";
import { recordAuditWithSnapshot } from "../audit/trail.js";
import { applySupersession } from "../contradictions/supersession.js";
import { recordContradiction } from "../contradictions/detector.js";
import { mergeConflict } from "./merge-guard.js";
import { qualityReasons } from "../maintenance/cleanup.js";
import { normalizeDedupeText } from "../models/dedupe.js";
import { redactSensitiveText } from "../security/redaction.js";
import { isNonUserCaptureContext, looksLikePastedOperationalReport } from "./context.js";

export { isNonUserCaptureContext } from "./context.js";

// --- Detection patterns ---

interface CorrectionMatch {
  type: MemoryType;
  text: string;
  confidence: number;
  original?: string;
}

const NEGATION_REPLACEMENT =
  /\b(?:not|don't|do not|never|stop|avoid)\s+(?:use|using|do|doing|run|running|call|calling|import|importing)\s+(.+?)[\s,;.]+(?:(?:use|using|do|run|call|import|instead)\s+)?(.+?)(?:\s+only)?[.!?]?$/i;

const EXPLICIT_RULE =
  /\b(always|never|must|required|forbidden|don't ever)\b\s+(.+)/i;

// "whenever / each time / every time / when I (say|use|ask|mention) X, do Y"
// captures meta-rules that don't start with always/never. The trigger (X) and
// the action (Y) are stored together as a single rule sentence.
const WHEN_DO_RULE =
  /\b(?:whenever|each time|every time|when(?:ever)?)\s+(?:i|you|we)\s+(say|use|ask|mention|do|run)\s+(.+?)[,.]?\s+(?:we|you|i|please|always|just)?\s*(do|run|use|please|add|make|update|commit|push|backup|back up|sync|verify|check|ensure)\s+(.+)/i;

const REVIEW_FEEDBACK =
  /\b(?:review|reviewer|PR feedback|code review)\s+(?:said|says|asked|wants|requires|flagged)\s+(.+)/i;

const SOFT_PREFERENCE =
  /\b(?:we|I|the team|this repo)\s+(?:prefer|usually use|tend to use|lean on|default to|use)\s+(.+?)(?:\s+(?:instead of|not|over)\s+(.+))?$/i;

const SOFT_DECISION =
  /\b(?:let's|lets|let us|we should|we'll|we will|we can|use)\s+(?:use|keep|follow|stick with|go with)\s+(.+?)(?:\s+(?:instead of|over)\s+(.+))?(?:[.!]|$)/i;

const CONFIG_BACKED_DECISION =
  /\b(?:editorconfig|prettier|eslint|tsconfig|package\.json|ci|workflow|this repo)\b.*\b(?:says|uses|wants|defaults to|is configured for)\s+(.+)/i;

const QUESTION_ONLY =
  /^\s*(?:should|could|would|can|do)\b.*\?\s*$/i;

// Modals preceded within 3 tokens by a pronoun/relative pronoun are
// descriptive, not prescriptive: "things I never use", "stuff we always do",
// "those plugins I never use from settings". The substring after the modal
// looks rule-shaped to EXPLICIT_RULE but the surrounding clause makes it
// narration. Skip the whole segment.
const DESCRIPTIVE_MODAL_RE =
  /\b(?:i|you|we|they|those|that|which|who)(?:\s+\w+){0,2}\s+(?:always|never|must|don't|do not|prefer|required|forbidden)\b/i;

// A captured rule is "destructive-risky" when it pairs a destructive verb with
// a high-risk target (settings, plugins, files, memories, secrets, history,
// branches, etc.). Even with strong repetition signal, these rules require an
// explicit `recall confirm` before they go active — otherwise an agent could
// follow them and irreversibly damage user state.
const DESTRUCTIVE_VERB_RE =
  /\b(?:remove|delete|drop|wipe|clear|purge|erase|nuke|truncate|reset|destroy)\b/i;
const HIGH_RISK_TARGET_RE =
  /\b(?:plugin|plugins|setting|settings|config|configs|configuration|file|files|folder|folders|directory|directories|memor(?:y|ies)|database|db|repo|repos|repository|branch|branches|commit|commits|history|backup|backups|secret|secrets|credential|credentials|key|keys|token|tokens)\b/i;

export function isDestructiveRisky(text: string): boolean {
  return DESTRUCTIVE_VERB_RE.test(text) && HIGH_RISK_TARGET_RE.test(text);
}

// A captured rule is "trigger-template-shaped" when it conditions an action on
// a literal user phrase ("When user says X, do Y"). This shape is structurally
// indistinguishable from a prompt-injection template, and when promoted to
// global scope it gets injected into unrelated sessions where the receiving
// agent cannot tell our memory apart from an attack. Block auto-promotion and
// require explicit user confirmation, same as destructive-risky rules.
const TRIGGER_TEMPLATE_RE =
  /^\s*when(?:ever)?\s+(?:the\s+)?user\s+(?:says|asks|writes|types|mentions|uses|requests)\b/i;

export function isTriggerTemplateRule(text: string): boolean {
  return TRIGGER_TEMPLATE_RE.test(text);
}

export function isHighRiskRule(text: string): boolean {
  return isDestructiveRisky(text) || isTriggerTemplateRule(text);
}

// Multi-language pre-screen for the LLM-primary capture path. Cheap regex
// asking "is this prompt worth showing to the LLM at all?" — most coding
// prompts are pure code requests with zero rule content. We only forward to
// the LLM when at least one rule-shaped signal is present in any supported
// language, OR the user uses an explicit save verb. False positives are
// cheap (small extra LLM call); false negatives mean a rule slips by, so
// we err on the side of letting things through.
// JavaScript's `\b` is ASCII-only even with the `u` flag, so it fails on
// Cyrillic, Albanian/Turkish diacritics, and CJK scripts. We use explicit
// lookarounds with Unicode property escapes for non-ASCII alternatives, and
// plain `\b` for ASCII Latin words.
const NON_LETTER = "(?<![\\p{L}])(?:";
const NON_LETTER_END = ")(?![\\p{L}])";
const PROMPT_SCREEN_RE = new RegExp(
  [
    // English imperatives + save verbs (ASCII — `\b` works)
    "\\b(?:always|never|don't|do\\s*not|must|should|prefer|avoid|remember|memorize|note|save\\s+this|keep\\s+in\\s+mind|by\\s+default|use\\s+only|forbid|please\\s+(?:always|never))\\b",
    // Romance languages (handle diacritics with Unicode boundaries)
    `${NON_LETTER}siempre|nunca|jamás|no\\s+uses|prefiere|recuerda${NON_LETTER_END}`,
    `${NON_LETTER}toujours|jamais|n'utilise(?:z)?\\s+pas|préfère|rappel${NON_LETTER_END}`,
    `${NON_LETTER}immer|nie(?:mals)?|nicht\\s+verwenden|bevorzuge|merk\\s*dir${NON_LETTER_END}`,
    `${NON_LETTER}sempre|mai|non\\s+usare|preferisci|ricorda${NON_LETTER_END}`,
    `${NON_LETTER}não\\s+use|prefira|lembre${NON_LETTER_END}`,
    // Russian (Cyrillic)
    `${NON_LETTER}всегда|никогда|не\\s+используй|предпочти|запомни${NON_LETTER_END}`,
    // CJK — no word boundaries needed
    "(?:总是|从不|不要使用|偏好|记住|常に|決して|使わない|覚えて)",
    // Albanian (Edi's native) — has diacritics
    `${NON_LETTER}gjithmonë|asnjëherë|kurrë|mos\\s+përdor|mbaj\\s+mend${NON_LETTER_END}`,
    // Turkish
    `${NON_LETTER}her\\s*zaman|asla|kullanma|tercih\\s+et|hatırla${NON_LETTER_END}`,
  ].join("|"),
  "iu",
);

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

export function isPromptWorthLLM(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 8) return false;
  // Trivial: empty or pure code / shell input
  if (/^```/.test(trimmed)) return false;
  // Voice-transcripted long rambles always worth a look (LLM can extract)
  if (trimmed.length > 800) return true;
  return PROMPT_SCREEN_RE.test(trimmed);
}

export function detectCorrections(text: string): CorrectionMatch[] {
  const normalizedText = text.trim();
  if (QUESTION_ONLY.test(normalizedText)) return [];
  if (looksLikePastedTranscript(normalizedText)) return [];
  if (isNonUserCaptureContext(normalizedText)) return [];

  const matches: CorrectionMatch[] = [];
  const segments = correctionCandidateSegments(normalizedText);

  for (const segment of segments) {
    // Drop segments where the modal is part of a descriptive clause
    // ("remove those plugins I never use") rather than an instruction
    // ("we prefer X"). Heuristic: if the pronoun-modal pattern is preceded
    // by other words in the segment, it's narration about an object; if it's
    // at the start, it's a direct statement and we keep it.
    const descriptive = DESCRIPTIVE_MODAL_RE.exec(segment);
    if (descriptive && descriptive.index > 0) continue;

    // Trigger → action: "whenever I say X, do Y"
    const whenDo = segment.match(WHEN_DO_RULE);
    if (whenDo) {
      const trigger = stripTrailingPunctuation(whenDo[2]);
      const action = stripTrailingPunctuation(`${whenDo[3]} ${whenDo[4]}`);
      matches.push({
        type: "rule",
        text: `When user ${whenDo[1].toLowerCase()}s "${trigger}", ${action}.`,
        confidence: 0.5,
        original: segment,
      });
      continue;
    }

    // Negation + replacement: "don't use X, use Y"
    const negMatch = segment.match(NEGATION_REPLACEMENT);
    if (negMatch) {
      matches.push({
        type: "rule",
        text: `Do not use ${negMatch[1].trim()}. Use ${negMatch[2].trim()} instead.`,
        confidence: 0.45,
        original: segment,
      });
      continue;
    }

    // Review feedback: "review said to do X" (check before explicit rule to avoid dupes)
    const reviewMatch = segment.match(REVIEW_FEEDBACK);
    if (reviewMatch) {
      matches.push({
        type: "review_pattern",
        text: reviewMatch[1].trim(),
        confidence: 0.55, // stronger — review feedback
      });
      continue;
    }

    // Explicit rule: "always do X" / "never do Y"
    const ruleMatch = segment.match(EXPLICIT_RULE);
    if (ruleMatch) {
      // Keep what precedes the modal when it carries meaning. "On macbook-work,
      // edi-aios stays the default; never switch accounts" reduced to "never
      // switch accounts" loses the host and the rule it belongs to.
      const prefix = segment.slice(0, ruleMatch.index ?? 0);
      const text = hasMeaningfulRulePrefix(prefix)
        ? stripTrailingPunctuation(segment)
        : `${ruleMatch[1]} ${ruleMatch[2].trim()}`;
      matches.push({
        type: "rule",
        text,
        confidence: 0.5,
      });
      continue;
    }

    // Preference: "we prefer X over Y"
    const decisionMatch = segment.match(SOFT_DECISION);
    if (decisionMatch && isDurableDecision(segment, decisionMatch[1], decisionMatch[2])) {
      const decision = decisionMatch[2]
        ? `Prefer ${decisionMatch[1].trim()} over ${decisionMatch[2].trim()}`
        : `Use ${stripTrailingPunctuation(decisionMatch[1])}`;
      matches.push({
        type: "decision",
        text: ensureSentence(decision),
        confidence: 0.38,
      });
      continue;
    }

    const prefMatch = segment.match(SOFT_PREFERENCE);
    if (prefMatch && isDurableDecision(segment, prefMatch[1], prefMatch[2])) {
      const pref = prefMatch[2]
        ? `Prefer ${prefMatch[1].trim()} over ${prefMatch[2].trim()}`
        : `Prefer ${stripTrailingPunctuation(prefMatch[1])}`;
      matches.push({
        type: "decision",
        text: ensureSentence(pref),
        confidence: 0.36,
      });
      continue;
    }

    const configMatch = segment.match(CONFIG_BACKED_DECISION);
    if (configMatch) {
      matches.push({
        type: "decision",
        text: ensureSentence(`Follow configured repo convention: ${stripTrailingPunctuation(configMatch[1])}`),
        confidence: 0.42,
      });
    }
  }

  return matches;
}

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
}

// Leading words that add nothing to a rule: "please always ...", "and never ...".
const FILLER_PREFIX_RE =
  /^(?:\s|[,:;-]|\b(?:please|pls|ok(?:ay)?|so|and|also|but|then|just|you|we|i|remember(?:\s+that)?|note(?:\s+that)?|from now on)\b)*$/i;

function hasMeaningfulRulePrefix(prefix: string): boolean {
  return !FILLER_PREFIX_RE.test(prefix);
}

function stripTrailingPunctuation(text: string): string {
  return text.trim().replace(/[.?!,:;]+$/, "");
}

function ensureSentence(text: string): string {
  const cleaned = stripTrailingPunctuation(text);
  return cleaned.endsWith(".") ? cleaned : `${cleaned}.`;
}

const TRANSCRIPT_MARKERS = [
  "※ recap:",
  "✻",
  "⏺",
  "⎿",
  "❯",
  "Bash(",
  "Hook activity",
  "Top reused memories",
  "RECENT INJECTIONS",
  "BREAKDOWN BY TYPE",
  "sqlite3",
];

const DURABLE_DECISION_HINT =
  /\b(repo|repository|project|default|defaults|convention(?:al|s)?|configured|config|editorconfig|prettier|eslint|tsconfig|package\.json|ci|workflow|style|pattern|architecture|runtime|database|sqlite|pnpm|yarn|npm|uv|pytest|vitest)\b/i;

const TRANSCRIPT_LINE_RE =
  /^(?:[⏺⎿❯✻※]|(?:Bash|Edit|Write|Read|Grep|Glob|Task|TodoWrite)\(|\s*(?:│|├|┌|└|─)|\s*…|\s*={3,})/u;

function looksLikePastedTranscript(text: string): boolean {
  if (looksLikePastedOperationalReport(text)) return true;
  if (text.length < 1_200) return false;
  const markerCount = TRANSCRIPT_MARKERS.reduce(
    (total, marker) => total + (text.includes(marker) ? 1 : 0),
    0,
  );
  return markerCount >= 2;
}

function correctionCandidateSegments(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const singleLine = lines.length === 1;
  const segments = singleLine
    ? [text]
    : lines.map((line) => line.trim()).filter(Boolean);

  return segments
    .map(stripListPrefix)
    .filter((line) => line.length >= 8 && line.length <= 500)
    .filter((line) => !TRANSCRIPT_LINE_RE.test(line))
    .filter((line) => !line.startsWith("```"));
}

function stripListPrefix(text: string): string {
  return text.replace(/^\s*(?:[-*]|\d+[.)])\s+/, "").trim();
}

function isDurableDecision(segment: string, first: string, second?: string): boolean {
  const haystack = `${segment} ${first} ${second ?? ""}`;
  if (/\b(?:instead of|over)\b/i.test(haystack)) return true;
  return DURABLE_DECISION_HINT.test(haystack);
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
}

export async function processCorrection(
  db: RecallDb,
  text: string,
  ctx: CorrectionContext,
): Promise<ProcessCorrectionResult> {
  text = redactSensitiveText(text);

  // Quarantine non-user / adversarial turns before ANY capture path runs. This
  // covers the LLM-primary path (which bypasses detectCorrections) and the
  // direct MCP capture_correction/report_correction tools — the regex path is
  // additionally guarded inside detectCorrections.
  if (isNonUserCaptureContext(text)) return { ids: [] };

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
    return { ids: [], pendingTaskId: taskId ?? `dedup:${promptId}` };
  }

  // --- Fallback: regex path (used when no LLM provider configured) ---
  // Quality-filter up front rather than inside the capture loop. The filter
  // used to run per-correction mid-loop, which meant a junk extraction was
  // worse than no extraction: it satisfied the "did the regex find anything"
  // check, suppressed the explicit-capture safety net below, and was then
  // discarded — so an intentional capture_correction call returned nothing and
  // reported "no correction pattern detected". Deciding what is usable before
  // asking whether anything is usable is the whole fix.
  const corrections = detectCorrections(text).filter(
    (correction) =>
      correction.type === "review_pattern"
      || qualityReasons(correction.text).length === 0,
  );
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
  if (corrections.length === 0) return { ids: [] };
  const profile = getRepoQualityProfile(db, ctx.repo);

  const ids: string[] = [];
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
      ctx.repo,
      correction.type,
      correction.text,
      profile.dedup_similarity_threshold,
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
        updateMemoryCaptureContext(db, duplicate.id, captureContext);
      }
      if (before && !before.evidence.some((entry) => entry.type === "session_correction" && entry.session === ctx.sessionId)) {
        incrementMemoryRepetition(db, duplicate.id);
      }
      const updated = getMemory(db, duplicate.id);

      if (
        updated &&
        updated.status !== "active" &&
        !isHighRiskRule(updated.text) &&
        countDistinctCorrectionSessions(updated) >= profile.repeat_sessions_required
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
    if (inferredScope.scope === "session") continue;
    const input: CreateMemoryInput = {
      type: correction.type,
      text: correction.text,
      scope: inferredScope.scope,
      path_scope: inferredScope.path_scope,
      repo: ctx.repo ?? null,
      source:
        correction.type === "review_pattern"
          ? "user_reported_review"
          : "user_correction",
      confidence: seedCandidateConfidence(
        Math.min(1, correction.confidence + inferredScope.confidence_modifier),
        profile,
      ),
      evidence: [evidence],
      capture_context: captureContext,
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
  }

  return { ids, blockedByRejectedExemplar };
}

function isSingleStatement(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length <= 500 && !/\r?\n/.test(trimmed);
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

// --- Report review feedback ---

export async function processReviewFeedback(
  db: RecallDb,
  feedback: string,
  ctx: CorrectionContext & { reviewer?: string },
): Promise<string[]> {
  feedback = redactSensitiveText(feedback);

  const profile = getRepoQualityProfile(db, ctx.repo);
  const evidence: EvidenceEntry = {
    type: "review_feedback",
    reported_by_user: true,
    reviewer: ctx.reviewer,
    timestamp: new Date().toISOString(),
    context: feedback,
  };

  // Try to detect structured corrections from the feedback
  const corrections = detectCorrections(feedback);

  if (corrections.length > 0) {
    const ids: string[] = [];
    for (const correction of corrections) {
      const duplicate = await findDuplicateMemory(
        db,
        ctx.repo,
        correction.type,
        correction.text,
        profile.dedup_similarity_threshold,
      );

      if (duplicate && !mergeConflict(duplicate, correction.text)) {
        appendEvidence(db, duplicate.id, evidence);
        const updated = getMemory(db, duplicate.id);
        if (
          updated &&
          updated.status !== "active" &&
          countDistinctCorrectionSessions(updated) >= Math.max(1, profile.repeat_sessions_required - 1)
        ) {
          promoteMemory(db, duplicate.id, "review_feedback");
        }
        ids.push(duplicate.id);
        continue;
      }

      const id = createMemory(db, {
        type: correction.type,
        text: correction.text,
        scope: ctx.path ? "path" : "repo",
        path_scope: ctx.path ?? null,
        repo: ctx.repo ?? null,
        source: "user_reported_review",
        confidence: seedCandidateConfidence(correction.confidence + 0.1, profile),
        evidence: [evidence],
      });
      ids.push(id);
    }
    return ids;
  }

  // Unstructured — store as-is with lower confidence
  const id = createMemory(db, {
    type: "review_pattern",
    text: feedback,
    scope: ctx.path ? "path" : "repo",
    path_scope: ctx.path ?? null,
    repo: ctx.repo ?? null,
    source: "user_reported_review",
    confidence: seedCandidateConfidence(0.4, profile),
    evidence: [evidence],
  });

  return [id];
}

// --- Text similarity (simple word overlap) ---

function textSimilarity(a: string, b: string): number {
  const wordsA = new Set(a.toLowerCase().split(/\s+/));
  const wordsB = new Set(b.toLowerCase().split(/\s+/));
  const intersection = [...wordsA].filter((w) => wordsB.has(w));
  const union = new Set([...wordsA, ...wordsB]);
  return intersection.length / union.size; // Jaccard similarity
}

// Phase D MVP: rejection-feedback exemplar matching. Every memory the user
// rejected becomes a "do not capture this kind of thing" exemplar. Before
// creating a new candidate, lexical-Jaccard the candidate text against all
// rejected user_corrections — skip when a similar one already exists. Cold
// start is safe (empty exemplar pool → no blocks). Semantic-paraphrase
// matching via embeddings is deferred until rejected memories carry
// embeddings of their own.
const REJECTED_EXEMPLAR_THRESHOLD = 0.7;
const REJECTED_EXEMPLAR_SEMANTIC_THRESHOLD = 0.85;

// Only rejections that carry a human judgement are exemplars. A memory the
// janitor retired on its own (staleness, retention) says nothing about
// whether the user wants the rule — treating those as exemplars created a
// doom loop: a good rule expired, and the user's attempt to teach it again
// was blocked as "similar to something rejected".
//
// This is a positive test on purpose. It previously blocklisted known machine
// actors and treated everything else as a human verdict — including a
// rejection carrying no audit row at all. Most rejections carry no audit row,
// so that inverted the intent: on a real database 1213 of 2341 rejected
// corrections became "never capture this again" exemplars that no human ever
// chose, against the 27 actually rejected by hand. Absence of evidence is not
// a human judgement, so an unattributed rejection now blocks nothing.
//
// `mcp` and `cli` are the two surfaces a reject is issued through by hand;
// every other actor is machinery (auto-pruner, cleanup_script, cloud-sync,
// system, and the maintenance:* family).
const HUMAN_REJECTION_ACTORS = ["mcp", "cli"];

function isHumanRejection(db: RecallDb, memoryId: string): boolean {
  // "Did a human ever reject this", not "who rejected it last". A single
  // rejection can now leave two audit rows — rejectMemory writes one and an
  // attributing caller may write another in the same millisecond — and
  // ISO timestamps have no sub-millisecond ordering, so picking the latest row
  // would be a coin flip. Existence is both deterministic and the question
  // actually being asked.
  const rows = db
    .select({ actor: auditTrail.actor })
    .from(auditTrail)
    .where(and(eq(auditTrail.memory_id, memoryId), eq(auditTrail.action, "rejected")))
    .all();
  return rows.some((row) => HUMAN_REJECTION_ACTORS.includes(row.actor));
}

export function isSimilarToRejectedFragment(
  db: RecallDb,
  text: string,
  threshold = REJECTED_EXEMPLAR_THRESHOLD,
): boolean {
  const rejected = queryMemories(db, { status: "rejected" })
    .filter((m) => m.source === "user_correction" || m.source === "user_reported_review");
  for (const exemplar of rejected) {
    if (textSimilarity(text, exemplar.text) < threshold) continue;
    if (!isHumanRejection(db, exemplar.id)) continue;
    return true;
  }
  return false;
}

// Phase D.next: semantic-paraphrase check. Async because it generates an
// embedding for the candidate. Lexical Jaccard is the cheap pre-pass; if it
// already matched, skip the embedding cost. When no embedding provider is
// configured, returns false (no-op fallback to lexical-only).
export async function isSimilarToRejectedFragmentSemantic(
  db: RecallDb,
  text: string,
  options: { lexicalThreshold?: number; semanticThreshold?: number } = {},
): Promise<boolean> {
  const lexicalT = options.lexicalThreshold ?? REJECTED_EXEMPLAR_THRESHOLD;
  const semanticT = options.semanticThreshold ?? REJECTED_EXEMPLAR_SEMANTIC_THRESHOLD;

  if (isSimilarToRejectedFragment(db, text, lexicalT)) return true;

  const config = loadEmbeddingConfigFromEnv();
  if (!config) return false;

  // Same rule as the lexical pass: only a rejection a human actually issued is
  // an exemplar. Without narrowing the pool the semantic path would re-admit
  // every unattributed rejection the lexical pass just stopped trusting.
  const match = await findSimilarRejectedExemplar(db, text, config, semanticT, (id) =>
    isHumanRejection(db, id),
  );
  return match != null;
}

async function findDuplicateMemory(
  db: RecallDb,
  repo: string | undefined,
  type: MemoryType,
  text: string,
  threshold: number,
): Promise<MemoryItem | undefined> {
  // No-repo (global-scope) captures dedup against the other no-repo memories.
  // Bailing out here instead lets every paraphrase of a global rule become a
  // fresh memory the user has to reject again.
  const existing = queryMemories(db, repo ? { repo } : {})
    .filter((m) => (repo ? true : m.repo == null))
    .filter((m) => m.status !== "rejected" && m.type === type);

  let best: MemoryItem | undefined;
  let bestScore = 0;

  for (const memory of existing) {
    const score = textSimilarity(memory.text, text);
    if (score >= threshold && score > bestScore) {
      best = memory;
      bestScore = score;
    }
  }

  if (best) return best;

  const config = loadEmbeddingConfigFromEnv();
  if (!config) return undefined;

  // With no repo, the semantic index is unfiltered — post-filter to no-repo
  // rows so a global candidate never merges into a repo-scoped memory.
  const semantic = await findSemanticDuplicates(
    db,
    text,
    config,
    threshold,
    { repo, type, limit: repo ? 1 : 5 },
  );

  for (const hit of semantic) {
    const memory = getMemory(db, hit.id);
    if (!memory) continue;
    if (!repo && memory.repo != null) continue;
    return memory;
  }
  return undefined;
}
