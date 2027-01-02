import { initDb } from "../db/client.js";
import type { RecentToolCall } from "../agents/types.js";
import { createActivityEvent } from "../models/activity.js";
import { detectCorrections, processCorrection } from "../capture/correction.js";
import { isGeneratedCaptureContext } from "../capture/provenance.js";
import { agentAuthoredEnvelope, carriesUserMessage, isAgentAuthoredPrompt, userAuthoredPortion } from "../capture/agent-authored.js";
import { markedIn, typedPart } from "../capture/attached.js";
import { skipReason, type CaptureReason } from "../capture/outcome.js";
import { forOwnModel } from "../capture/own-capture.js";
import { profileOf } from "../llm/check-command.js";
import { captureCorrectionFallback } from "../mcp/fallback.js";
import {
  detectAndRecordRetrievalMissesSemantic,
  recordCompletionUseValueEventsSemantic,
} from "../models/memory-value.js";
import { isShellTool, learnFromToolOutcome } from "../feedback/tool-outcomes.js";
import { withoutNamed } from "../security/named-secrets.js";
import { redactSensitiveText, redactTypedMessage } from "../security/redaction.js";
import {
  MAX_ASSISTANT_COMPLETION_LENGTH,
  MAX_PREV_ASSISTANT_LENGTH,
  MAX_PROMPT_TEXT_LENGTH,
  MAX_TOOL_INPUT_SUMMARY_LENGTH,
  QUESTION_CARD,
  type AssistantCompletionHookInput,
  type HookResult,
  type HookRuntimeOptions,
  type InjectionSurface,
  type PromptHookInput,
  type ToolHookInput,
} from "./hook-types.js";
import {
  loadRecentToolCalls,
  normalizeRecentToolCalls,
  requireNonEmpty,
  resolveHookSource,
  resolveRepo,
  truncateOptionalText,
  truncateText,
  withHookTelemetry,
} from "./hook-shared.js";
import {
  collectInjectionSurface,
  recordInjectionEmission,
  sessionListEnabled,
} from "./session-hooks.js";
import { codexCardAnswers } from "./codex-card.js";
import { atMost, lastAnswerIn } from "./last-answer.js";
import { handleCard } from "./question-card.js";
import { SESSION_LIST_REMINDER } from "../compiler/session-list.js";
import { sessionListParts } from "../models/session-list-delivery.js";
import {
  resolvePendingInjectionOutcomesOnPrompt,
  resolvePendingInjectionOutcomesOnTool,
} from "./hook-outcomes.js";

export async function handlePromptHook(
  given: PromptHookInput,
  opts: HookRuntimeOptions = {},
): Promise<HookResult> {
  const db = opts.db ?? initDb();
  const telemetrySessionId = given.session_id?.trim() || "hook";
  // When he typed nothing beside it, this stays a text of T3 Code.
  const typed = typedPart(given.text) || given.text;
  const marked = markedIn(given.text);
  const card = given.agent === "codex" ? codexCardAnswers(given.transcript_path, typed) : null;
  const input = withoutNamed(telemetrySessionId, { ...given, text: typed }, "text", "prev_assistant_turn", "recent_tool_calls");
  return withHookTelemetry(db, "prompt_submitted", input.agent ?? "hook", {
    session_id: telemetrySessionId,
    payload: {
      repo: input.repo ?? null,
      repo_path: input.repo_path ?? null,
      path: input.path ?? null,
      // It goes into a key, and nobody may find out a lone number from that.
      text: truncateText(redactTypedMessage(input.text), MAX_PROMPT_TEXT_LENGTH),
    },
  }, async () => {
    const rawText = requireNonEmpty(input.text, "text");
    const redacted = redactTypedMessage(rawText);
    const text = truncateText(redacted, MAX_PROMPT_TEXT_LENGTH);
    const sessionId = input.session_id?.trim() || "hook";
    const repo = resolveRepo(input.repo, input.repo_path);
    const source = resolveHookSource(opts.source, input.agent);
    const recentToolCalls = normalizeRecentToolCalls(
      input.recent_tool_calls ?? loadRecentToolCalls(db, sessionId),
    );

    const generated = isGeneratedCaptureContext(text);
    // Classify the original prompt: redacting a secret-like word in a report's
    // title can remove the status bracket that identifies the report.
    const envelope = agentAuthoredEnvelope(truncateText(rawText, MAX_PROMPT_TEXT_LENGTH))
      ?? agentAuthoredEnvelope(text);
    // What T3 puts in front of a message is not the user's. The message behind it is.
    const hasPreface = carriesUserMessage(envelope);
    const portion = hasPreface ? userAuthoredPortion(rawText) : null;
    const wholeMessage = hasPreface ? portion && redactTypedMessage(portion) : redacted;
    const captureText = wholeMessage && truncateText(wholeMessage, MAX_PROMPT_TEXT_LENGTH);
    // Classify unconditionally, then select. The classifiers are plain text
    // predicates, so there is nothing to guard behind the null check.
    const captureProbe = captureText ?? "";
    const captureIsAgentWritten = isAgentAuthoredPrompt(captureProbe);
    const captureIsGenerated = isGeneratedCaptureContext(captureProbe);
    const promptIsAgentWritten = envelope !== null && !hasPreface;
    // A card in Codex gives its questions back as a message. Only the answers on it are his.
    const safeCaptureText = card || captureText === null || promptIsAgentWritten || captureIsAgentWritten || captureIsGenerated
      ? null
      : captureText;
    const userAuthored = input.automated !== true && !generated && safeCaptureText !== null;
    const correctionMatches = userAuthored && safeCaptureText ? detectCorrections(safeCaptureText) : [];
    const surroundings = {
      repo: repo ?? undefined,
      path: input.path,
      agent: input.agent,
      profile: profileOf(input.transcript_path),
      typed: input.typed === true,
      prev_assistant_turn: truncateOptionalText(
        input.prev_assistant_turn ? redactSensitiveText(input.prev_assistant_turn) : undefined,
        MAX_PREV_ASSISTANT_LENGTH,
      ),
      recent_tool_calls: recentToolCalls,
    };
    // Only one's own model reads what the agent said, and Recall keeps it nowhere but in the question that waits for that model.
    const { text: forModel = null, agent_said } = (userAuthored && wholeMessage && forOwnModel(wholeMessage, (asTheEnd) => (marked ? atMost(marked) : lastAnswerIn(input.transcript_path, asTheEnd)))) || {};
    // A message without a match is no correction, so this event says what became of it.
    const handedOver = forModel && correctionMatches.length === 0
      ? await processCorrection(db, forModel, { sessionId, ...surroundings, agent_said })
      : null;
    // A prompt with a match is passed on, and its correction event says how that ended.
    const captureSkipped: CaptureReason | null = correctionMatches.length > 0 || handedOver?.pendingTaskId
      ? null
      : input.automated === true
        ? "automated"
        : card
          ? "card_answer"
          : promptIsAgentWritten || captureIsAgentWritten
            ? "agent_authored"
            : safeCaptureText === null || generated ? "not_user_text" : skipReason(safeCaptureText);

    if (card) await handleCard({ ...input, name: QUESTION_CARD, exit_code: 0, answers: card }, opts);

    createActivityEvent(db, {
      session_id: sessionId,
      repo,
      path: input.path ?? null,
      source,
      event_type: "session_event",
      request: {
        client: input.agent ?? "hook",
        name: "prompt_submitted",
        repo_path: input.repo_path ?? null,
        ...(input.automated === true ? { automated: true } : input.typed === true ? { typed: true } : {}),
      },
      result: {
        // No more than the own model has seen, so that no secret stays in a part that nobody looked at.
        text: forModel ?? (card ? card.map((answer) => redactTypedMessage(answer.text)).join("\n") : text),
        prev_assistant_turn: surroundings.prev_assistant_turn,
        recent_tool_calls: recentToolCalls,
        submitted_at: new Date().toISOString(),
        ...(captureSkipped ? { capture_skipped: captureSkipped } : {}),
        ...(handedOver?.pendingTaskId
          ? { reason_code: handedOver.reason_code, pending_task_id: handedOver.pendingTaskId }
          : {}),
      },
    });

    if (userAuthored && safeCaptureText) await resolvePendingInjectionOutcomesOnPrompt(
      db,
      sessionId,
      safeCaptureText,
      input.path,
      recentToolCalls,
    );

    if (userAuthored && safeCaptureText && correctionMatches.length > 0) {
      await detectAndRecordRetrievalMissesSemantic(db, {
        correction_texts: correctionMatches.map((match) => match.text),
        prompt_text: safeCaptureText,
        session_id: sessionId,
        repo,
        path: input.path,
        source,
      });
      await captureCorrectionFallback(
        db,
        { text: forModel ?? safeCaptureText, session_id: sessionId, ...surroundings, agent_said },
        source,
      );
    }

    // UserPromptSubmit performs per-prompt relevance injection by default.
    // Per-session dedup prevents re-emitting the same memory; the relevance
    // floor keeps off-topic prompts silent. Set RECALL_HOOK_INJECT_PROMPT=false
    // to opt out (SessionStart-only injection still applies).
    const promptInjectionEnabled = process.env.RECALL_HOOK_INJECT_PROMPT !== "false" && input.silent !== true;
    const injection = repo && promptInjectionEnabled && !generated
      ? await collectInjectionSurface(db, {
          repo,
          path: input.path,
          session_id: sessionId,
          query_text: text,
        })
      : undefined;

    if (repo && injection) {
      recordInjectionEmission(db, {
        session_id: sessionId,
        repo,
        path: input.path,
        source,
        injection,
      });
    }

    // The list at the start of a session is soon forgotten. One line brings an agent back to it. What agents finished is
    // nothing to follow, so alone it needs none.
    const remind = promptInjectionEnabled && !generated && sessionListEnabled()
      && sessionListParts(db, sessionId).some(({ memory_ids }) => memory_ids.length > 0);
    const promptInjection = remind ? withReminder(injection) : injection;

    return {
      event: "prompt_submitted",
      session_id: sessionId,
      repo,
      recent_tool_calls: recentToolCalls,
      transport: "direct",
      ...(promptInjection ? { injection: promptInjection } : {}),
    };
  });
}

/** The reminder behind the matches of a message, or alone. */
function withReminder(matches: InjectionSurface | undefined): InjectionSurface {
  if (matches) return { ...matches, text: `${matches.text}\n\n${SESSION_LIST_REMINDER}` };
  return {
    text: SESSION_LIST_REMINDER,
    memories_included: [],
    history_included: [],
    token_estimate: Math.ceil(SESSION_LIST_REMINDER.length / 4),
    as_it_is: true,
  };
}

export async function handleToolHook(
  given: ToolHookInput,
  opts: HookRuntimeOptions = {},
): Promise<HookResult> {
  // What a card asks and what he answers is no work of a tool.
  if (given.answers) return handleCard(given, opts);
  const db = opts.db ?? initDb();
  const telemetrySessionId = given.session_id?.trim() || "hook";
  const input = withoutNamed(telemetrySessionId, given, "input_summary", "error");
  return withHookTelemetry(db, "tool_invoked", input.agent ?? "hook", {
    session_id: telemetrySessionId,
    payload: {
      repo: input.repo ?? null,
      repo_path: input.repo_path ?? null,
      path: input.path ?? null,
      name: input.name,
      input_summary: truncateOptionalText(
        input.input_summary ? redactSensitiveText(input.input_summary) : undefined,
        MAX_TOOL_INPUT_SUMMARY_LENGTH,
      ) ?? null,
      exit_code: input.exit_code,
    },
  }, async () => {
    const name = requireNonEmpty(input.name, "name");
    const sessionId = input.session_id?.trim() || "hook";
    const repo = resolveRepo(input.repo, input.repo_path);
    const toolCall = {
      name,
      path: input.path,
      input_summary: truncateOptionalText(
        input.input_summary ? redactSensitiveText(input.input_summary) : undefined,
        MAX_TOOL_INPUT_SUMMARY_LENGTH,
      ),
      exit_code: input.exit_code,
    } satisfies RecentToolCall;

    const toolError = input.exit_code !== 0 && input.error
      ? truncateText(redactSensitiveText(input.error), 600)
      : undefined;
    createActivityEvent(db, {
      session_id: sessionId,
      repo,
      path: input.path ?? null,
      source: resolveHookSource(opts.source, input.agent),
      event_type: "session_event",
      request: {
        client: input.agent ?? "hook",
        name: "tool_invoked",
        repo_path: input.repo_path ?? null,
      },
      result: {
        tool_call: toolCall,
        ...(toolError ? { tool_error: toolError } : {}),
        invoked_at: new Date().toISOString(),
      },
    });

    if (isShellTool(name)) {
      try {
        learnFromToolOutcome(db, {
          repo,
          session_id: sessionId,
          command: toolCall.input_summary,
          exit_code: input.exit_code,
          error: toolError,
        });
      } catch {
        // Learning is best effort; the tool event is already stored.
      }
    }

    await resolvePendingInjectionOutcomesOnTool(
      db,
      sessionId,
      toolCall,
    );

    return {
      event: "tool_invoked",
      session_id: sessionId,
      repo,
      recent_tool_calls: [toolCall],
      transport: "direct",
    };
  });
}

export async function handleAssistantCompletionHook(
  given: AssistantCompletionHookInput,
  opts: HookRuntimeOptions = {},
): Promise<HookResult> {
  const db = opts.db ?? initDb();
  const telemetrySessionId = given.session_id?.trim() || "hook";
  const input = withoutNamed(telemetrySessionId, given, "text");
  return withHookTelemetry(db, "assistant_completed", input.agent ?? "hook", {
    session_id: telemetrySessionId,
    payload: {
      repo: input.repo ?? null,
      repo_path: input.repo_path ?? null,
      path: input.path ?? null,
      text: truncateText(redactSensitiveText(input.text), MAX_ASSISTANT_COMPLETION_LENGTH),
      memory_ids: input.memory_ids ?? [],
    },
  }, async () => {
    const text = truncateText(
      redactSensitiveText(requireNonEmpty(input.text, "text")),
      MAX_ASSISTANT_COMPLETION_LENGTH,
    );
    const sessionId = input.session_id?.trim() || "hook";
    const repo = resolveRepo(input.repo, input.repo_path);
    const source = resolveHookSource(opts.source, input.agent);
    const value = await recordCompletionUseValueEventsSemantic(db, {
      session_id: sessionId,
      completion_text: text,
      repo,
      memory_ids: input.memory_ids,
      source,
    });

    createActivityEvent(db, {
      session_id: sessionId,
      repo,
      path: input.path ?? null,
      source,
      event_type: "session_event",
      memory_ids: value.memory_ids,
      request: {
        client: input.agent ?? "hook",
        name: "assistant_completed",
        repo_path: input.repo_path ?? null,
        explicit_memory_ids: input.memory_ids ?? [],
      },
      result: {
        used_memory_ids: value.memory_ids,
        recorded_value_events: value.recorded,
        completion_excerpt: truncateText(text.replace(/\s+/g, " ").trim(), 320),
        completed_at: new Date().toISOString(),
      },
    });

    return {
      event: "assistant_completed",
      session_id: sessionId,
      repo,
      transport: "direct",
    };
  });
}
