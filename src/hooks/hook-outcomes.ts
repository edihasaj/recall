import type { RecallDb } from "../db/client.js";
import type { RecentToolCall } from "../agents/types.js";
import { detectCorrections } from "../capture/correction.js";
import { signalOutcomeFallback } from "../mcp/fallback.js";
import {
  listPendingMemoryInjections,
  toolCallTouchesMemory,
} from "../models/memory-injections.js";
import { pathMatchesMemory } from "../models/path-scope.js";
import { textMatches } from "../text/match.js";
import { loadRecentToolCalls } from "./hook-shared.js";

export async function resolvePendingInjectionOutcomesOnPrompt(
  db: RecallDb,
  sessionId: string,
  promptText: string,
  promptPath: string | undefined,
  recentToolCalls: readonly RecentToolCall[],
) {
  const pending = listPendingMemoryInjections(db, sessionId);
  if (pending.length === 0) return;

  const correctionMatches = detectCorrections(promptText);
  const correctionTexts = correctionMatches.map((match) => match.text.toLowerCase());

  for (const injection of pending) {
    const memory = injection.memory;
    if (!memory) continue;

    let outcome: "followed" | "overridden" | "ignored" | "contradicted" | null = null;
    if (correctionTexts.length > 0) {
      const contradicted = correctionTexts.some((text) =>
        textMatches(text, memory.text, 0.62)
      );
      const relevant = isPromptRelevant(memory, promptPath, recentToolCalls);
      // Only label "ignored" when we know the memory was applicable to the
      // current prompt/tool context. Otherwise leave the injection unresolved
      // so we don't bias the followed/ignored ratio with unknowable cases.
      outcome = contradicted
        ? "contradicted"
        : relevant
          ? "overridden"
          : null;
    } else {
      const relevantTool = recentToolCalls.some((toolCall) => toolCallTouchesMemory(memory, toolCall));
      outcome = relevantTool ? "followed" : null;
    }

    if (outcome === null) continue;

    signalOutcomeFallback(db, {
      memory_id: memory.id,
      session_id: sessionId,
      injected: true,
      outcome,
      context: "auto:prompt",
    }, "cli");
  }
}

export async function resolvePendingInjectionOutcomesOnTool(
  db: RecallDb,
  sessionId: string,
  toolCall: RecentToolCall,
) {
  const pending = listPendingMemoryInjections(db, sessionId);
  if (pending.length === 0) return;

  for (const injection of pending) {
    if (!injection.memory) continue;
    if (!toolCallTouchesMemory(injection.memory, toolCall)) continue;
    signalOutcomeFallback(db, {
      memory_id: injection.memory.id,
      session_id: sessionId,
      injected: true,
      outcome: "followed",
      context: "auto:tool",
    }, "cli");
  }
}

export async function resolvePendingInjectionOutcomesOnSessionEnd(
  db: RecallDb,
  sessionId: string,
) {
  const pending = listPendingMemoryInjections(db, sessionId);
  if (pending.length === 0) return;

  const toolCalls = loadRecentToolCalls(db, sessionId);
  for (const injection of pending) {
    if (!injection.memory) continue;
    const followed = toolCalls.some((toolCall) => toolCallTouchesMemory(injection.memory!, toolCall));
    // At session_end, only "followed" is observable. We can't honestly
    // distinguish "ignored a relevant rule" from "rule was never applicable",
    // so leave non-followed injections unresolved (outcome=null).
    if (!followed) continue;
    signalOutcomeFallback(db, {
      memory_id: injection.memory.id,
      session_id: sessionId,
      injected: true,
      outcome: "followed",
      context: "auto:session_end",
    }, "cli");
  }
}

function isPromptRelevant(
  memory: NonNullable<ReturnType<typeof listPendingMemoryInjections>[number]["memory"]>,
  promptPath: string | undefined,
  recentToolCalls: readonly RecentToolCall[],
) {
  if (promptPath && pathMatchesMemory(memory, promptPath)) return true;
  return recentToolCalls.some((toolCall) => toolCallTouchesMemory(memory, toolCall));
}
