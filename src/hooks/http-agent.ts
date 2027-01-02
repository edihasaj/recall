import type { IncomingHttpHeaders } from "node:http";
import type { RecallDb } from "../db/client.js";
import {
  formatInjectionContext,
  formatSessionStartContext,
  handlePromptHook,
  handleSessionEndHook,
  handleSessionStartHook,
  handleToolHook,
  type HookResult,
} from "../cli/hook.js";
import { toolOutcomeFromPayload } from "../feedback/tool-outcomes.js";
import { extractCodexSessionId, resolveCodexSessionEndSessionId } from "../cli/hook-codex-payload.js";
import { claudePromptWriter, codexPromptWriter, writtenBy } from "./prompt-writer.js";
import { QUESTION_CARD } from "./hook-types.js";
import { answersOnCard } from "./question-card.js";

export const HTTP_HOOK_EVENTS = [
  "SessionStart", "UserPromptSubmit", "PostToolUse", "PostToolUseFailure", "Stop", "SessionEnd",
] as const;
export type HttpHookEvent = typeof HTTP_HOOK_EVENTS[number];
export type HttpHookAgent = "codex" | "claude-code";

function text(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** How Claude Code was started. The hook command of the Mac App Store edition sends it, and never this service's own environment. */
const claudeWriter = (headers: IncomingHttpHeaders) => claudePromptWriter({
  CLAUDE_CODE_ENTRYPOINT: headers["x-claude-code-entrypoint"]?.toString(),
  CLAUDE_CODE_STARTER_SAVES_NOTHING: headers["x-claude-code-starter-saves-nothing"]?.toString(),
}, () => null); // Above this process stands the service, and not the agent.

export async function handleAgentHttpHook(
  db: RecallDb,
  agent: HttpHookAgent,
  event: HttpHookEvent,
  payload: Record<string, unknown>,
  headers: IncomingHttpHeaders = {},
): Promise<Record<string, unknown>> {
  let session = agent === "codex"
    ? extractCodexSessionId(payload)?.session_id : text(payload, "session_id");
  if (!session && agent === "codex" && (event === "Stop" || event === "SessionEnd")) {
    const resolved = resolveCodexSessionEndSessionId(payload, { agent, getDb: () => db });
    if (resolved.status === "unresolved") return {};
    session = resolved.session_id;
  }
  if (!session) throw new Error("session_id required");
  const common = { agent, session_id: session, repo: text(payload, "repo"), repo_path: text(payload, "cwd") };
  let result: HookResult;
  switch (event) {
    case "SessionStart":
      result = await handleSessionStartHook(common, { db, source: "daemon" });
      break;
    case "UserPromptSubmit": {
      const prompt = text(payload, "prompt") ?? text(payload, "user_prompt");
      if (!prompt) throw new Error("prompt required");
      const writer = agent === "codex" ? codexPromptWriter(payload.transcript_path) : claudeWriter(headers);
      result = await handlePromptHook({ ...common, text: prompt, transcript_path: text(payload, "transcript_path"), ...writtenBy(writer) }, { db, source: "daemon" });
      break;
    }
    case "PostToolUse":
    case "PostToolUseFailure": {
      const name = text(payload, "tool_name");
      if (!name) throw new Error("tool_name required");
      if (agent === "claude-code" && name === QUESTION_CARD) {
        const writer = writtenBy(claudeWriter(headers));
        result = await handleToolHook({ ...common, name, exit_code: 0, answers: answersOnCard(payload.tool_response), transcript_path: text(payload, "transcript_path"), ...writer }, { db, source: "daemon" });
        break;
      }
      const outcome = toolOutcomeFromPayload({ ...payload, hook_event_name: event });
      const input = payload.tool_input;
      const path = input && typeof input === "object" && !Array.isArray(input)
        ? text(input as Record<string, unknown>, "file_path")
          ?? text(input as Record<string, unknown>, "path")
        : undefined;
      result = await handleToolHook({
        ...common, ...outcome, name, path,
        input_summary: input ? JSON.stringify(input).slice(0, 1024) : undefined,
      }, { db, source: "daemon" });
      break;
    }
    case "Stop":
    case "SessionEnd":
      result = await handleSessionEndHook({
        ...common, last_assistant_turn: text(payload, "last_assistant_message"),
      }, { db, source: "daemon" });
      break;
  }
  if (event !== "SessionStart" && event !== "UserPromptSubmit") return {};
  const context = event === "SessionStart"
    ? formatSessionStartContext(result)
    : result.injection ? formatInjectionContext(result.injection) : "";
  return context ? {
    hookSpecificOutput: { hookEventName: event, additionalContext: context },
  } : {};
}
