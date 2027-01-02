import { initDb } from "../db/client.js";
import type { RecentToolCall } from "../agents/types.js";
import { toolOutcomeFromPayload } from "../feedback/tool-outcomes.js";
import { redactSensitiveText } from "../security/redaction.js";
import { resolveCodexSessionIdOrExit } from "../cli/hook-codex-payload.js";
import {
  MAX_TOOL_INPUT_SUMMARY_LENGTH,
  QUESTION_CARD,
  type ClaudeCodeHookPayload,
  type CodexNotifyPayload,
  type HookExecutionOptions,
  type HookResult,
  type PromptHookInput,
  type SessionEndHookInput,
  type SessionListHookInput,
  type SessionStartHookInput,
  type ToolHookInput,
} from "./hook-types.js";
import {
  normalizeRecentToolCalls,
  requireNonEmpty,
  truncateText,
} from "./hook-shared.js";
import {
  executePromptHook,
  executeSessionEndHook,
  executeSessionStartHook,
  executeToolHook,
} from "./hook-client.js";
import { claudePromptWriter, codexPromptWriter, writtenBy } from "./prompt-writer.js";
import { answersOnCard } from "./question-card.js";
import type { AnswerHookInput } from "./answer-hook.js";

export function parseRecentToolCallsOption(value?: string): RecentToolCall[] | undefined {
  if (!value) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("recent-tools must be valid JSON");
  }

  if (!Array.isArray(parsed)) {
    throw new Error("recent-tools must be a JSON array");
  }

  return normalizeRecentToolCalls(
    parsed.map((entry) => {
      if (!entry || typeof entry !== "object") {
        throw new Error("recent-tools entries must be JSON objects");
      }
      const item = entry as Record<string, unknown>;
      return {
        name: requireNonEmpty(String(item.name ?? ""), "recent tool name"),
        path:
          typeof item.path === "string"
            ? item.path
            : undefined,
        input_summary:
          typeof item.input_summary === "string"
            ? truncateText(item.input_summary, MAX_TOOL_INPUT_SUMMARY_LENGTH)
            : undefined,
        exit_code:
          typeof item.exit_code === "number"
            ? item.exit_code
            : typeof item.exit_code === "string"
              ? parseInteger(item.exit_code, "recent tool exit_code")
              : undefined,
      } satisfies RecentToolCall;
    }),
  );
}

export function parseInteger(value: string, field: string): number {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${field} must be an integer`);
  }
  return parsed;
}

async function readPromptInputFromStdin(agent: "claude-code" | "codex"): Promise<PromptHookInput> {
  const payload = await readClaudeCodeHookPayloadFromStdin();
  return {
    agent,
    path: extractClaudeToolPath(payload.tool_input),
    repo_path: payload.cwd,
    session_id: payload.session_id,
    text: requireNonEmpty(payload.prompt ?? "", "prompt"),
    transcript_path: payload.transcript_path,
    ...writtenBy(agent === "codex" ? codexPromptWriter(payload.transcript_path) : claudePromptWriter(process.env)),
  };
}

async function readToolInputFromStdin(agent: "claude-code" | "codex"): Promise<ToolHookInput> {
  const payload = await readClaudeCodeHookPayloadFromStdin();
  if (agent === "claude-code" && payload.tool_name === QUESTION_CARD) {
    const { cwd: repo_path, session_id, tool_response, transcript_path } = payload;
    return { agent, name: QUESTION_CARD, exit_code: 0, answers: answersOnCard(tool_response), repo_path, session_id, transcript_path, ...writtenBy(claudePromptWriter(process.env)) };
  }
  // Hardcoding 0 here recorded every failed command as a success.
  const outcome = toolOutcomeFromPayload(payload);
  return {
    agent,
    exit_code: outcome.exit_code,
    error: outcome.error,
    input_summary: summarizeClaudeToolInput(payload.tool_name, payload.tool_input),
    name: requireNonEmpty(payload.tool_name ?? "", "tool_name"),
    path: extractClaudeToolPath(payload.tool_input),
    repo_path: payload.cwd,
    session_id: payload.session_id,
  };
}

async function readSessionStartInputFromStdin(agent: "claude-code" | "codex"): Promise<SessionStartHookInput> {
  const payload = await readClaudeCodeHookPayloadFromStdin();
  return {
    agent,
    path: extractClaudeToolPath(payload.tool_input),
    repo_path: payload.cwd,
    session_id: requireNonEmpty(payload.session_id ?? "", "session_id"),
    source: payload.source,
  };
}

async function readSessionListInputFromStdin(
  agent: "claude-code" | "codex",
  part: number,
): Promise<SessionListHookInput> {
  const payload = await readClaudeCodeHookPayloadFromStdin();
  return {
    agent,
    path: extractClaudeToolPath(payload.tool_input),
    repo_path: payload.cwd,
    session_id: requireNonEmpty(payload.session_id ?? "", "session_id"),
    source: payload.source,
    part,
  };
}

async function readSessionEndInputFromStdin(agent: "claude-code" | "codex"): Promise<SessionEndHookInput> {
  const payload = await readClaudeCodeHookPayloadFromStdin();
  const codexPayload = payload as ClaudeCodeHookPayload & { last_assistant_message?: string };
  // Codex: alternate id keys, the rollout transcript_path, or the single
  // unambiguous open session for cwd; otherwise exit 0 with a debug note.
  const sessionId = agent === "codex"
    ? resolveCodexSessionIdOrExit(payload, { agent, getDb: () => initDb() })
    : requireNonEmpty(payload.session_id ?? "", "session_id");
  return {
    agent,
    path: extractClaudeToolPath(payload.tool_input),
    repo_path: payload.cwd,
    session_id: sessionId,
    last_assistant_turn: codexPayload.last_assistant_message,
  };
}

async function readAnswerInputFromStdin(agent: "claude-code" | "codex"): Promise<AnswerHookInput> {
  const payload = await readClaudeCodeHookPayloadFromStdin();
  const sessionId = agent === "codex"
    ? resolveCodexSessionIdOrExit(payload, { agent, getDb: () => initDb() })
    : requireNonEmpty(payload.session_id ?? "", "session_id");
  return {
    agent,
    repo_path: payload.cwd,
    session_id: sessionId,
    transcript_path: payload.transcript_path ?? null,
    last_assistant_message: payload.last_assistant_message,
    stop_hook_active: payload.stop_hook_active,
  };
}

export const readClaudeCodeAnswerInputFromStdin = () => readAnswerInputFromStdin("claude-code");
export const readCodexAnswerInputFromStdin = () => readAnswerInputFromStdin("codex");

export const readClaudeCodePromptInputFromStdin = () => readPromptInputFromStdin("claude-code");
export const readClaudeCodeToolInputFromStdin = () => readToolInputFromStdin("claude-code");
export const readClaudeCodeSessionStartInputFromStdin = () => readSessionStartInputFromStdin("claude-code");
export const readClaudeCodeSessionEndInputFromStdin = () => readSessionEndInputFromStdin("claude-code");

export const readCodexPromptInputFromStdin = () => readPromptInputFromStdin("codex");
export const readCodexToolInputFromStdin = () => readToolInputFromStdin("codex");
export const readCodexSessionStartInputFromStdin = () => readSessionStartInputFromStdin("codex");
export const readCodexSessionEndInputFromStdin = () => readSessionEndInputFromStdin("codex");
export const readClaudeCodeSessionListInputFromStdin = (part: number) =>
  readSessionListInputFromStdin("claude-code", part);
export const readCodexSessionListInputFromStdin = (part: number) =>
  readSessionListInputFromStdin("codex", part);

export async function dispatchCodexNotify(
  rawPayload?: string,
  opts: HookExecutionOptions = {},
): Promise<HookResult | null> {
  const payload = parseCodexNotifyPayload(
    rawPayload ?? await readOptionalStdinText(),
  );
  if (!payload) return null;

  const eventName = normalizeCodexNotifyEventName(payload);
  switch (eventName) {
    case "user_prompt_submit":
    case "prompt_submit":
      return executePromptHook({
        agent: "codex",
        prev_assistant_turn: payload.last_assistant_message,
        repo_path: payload.cwd,
        session_id: payload.session_id,
        text: requireNonEmpty(payload.prompt ?? payload.user_prompt ?? "", "prompt"),
      }, opts);
    case "post_tool_use":
    case "tool_result":
    case "job_completed":
      return executeToolHook({
        agent: "codex",
        exit_code: 0,
        input_summary: summarizeClaudeToolInput(payload.tool_name, payload.tool_input),
        name: requireNonEmpty(payload.tool_name ?? "tool", "tool_name"),
        path: extractClaudeToolPath(payload.tool_input),
        repo_path: payload.cwd,
        session_id: payload.session_id,
      }, opts);
    case "session_start":
    case "conversation_starts":
      return executeSessionStartHook({
        agent: "codex",
        repo_path: payload.cwd,
        session_id: requireNonEmpty(payload.session_id ?? "", "session_id"),
        source: payload.source,
      }, opts);
    case "stopped":
    case "session_end":
    case "session_complete":
      return executeSessionEndHook({
        agent: "codex",
        last_assistant_turn: payload.last_assistant_message,
        repo_path: payload.cwd,
        session_id: requireNonEmpty(payload.session_id ?? "", "session_id"),
      }, opts);
    default:
      return null;
  }
}

async function readClaudeCodeHookPayloadFromStdin(): Promise<ClaudeCodeHookPayload> {
  const raw = await readStdinText();
  if (raw.trim().length === 0) {
    throw new Error("Claude Code hook stdin was empty");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Claude Code hook stdin must be valid JSON");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Claude Code hook stdin must be a JSON object");
  }

  return parsed as ClaudeCodeHookPayload;
}

function normalizeCodexNotifyEventName(payload: CodexNotifyPayload): string {
  return String(payload.event ?? payload.event_name ?? payload.kind ?? payload.type ?? "")
    .trim()
    .replace(/[A-Z]/g, (char) => `_${char.toLowerCase()}`)
    .replace(/[-\s]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function summarizeClaudeToolInput(
  toolName?: string,
  toolInput?: Record<string, unknown>,
): string | undefined {
  if (!toolInput || typeof toolInput !== "object") return undefined;

  if (typeof toolInput.file_path === "string" && toolInput.file_path.trim().length > 0) {
    return truncateText(redactSensitiveText(toolInput.file_path.trim()), MAX_TOOL_INPUT_SUMMARY_LENGTH);
  }

  if (
    (toolName === "Bash" || toolName?.toLowerCase() === "shell") &&
    typeof toolInput.command === "string"
  ) {
    return truncateText(redactSensitiveText(toolInput.command.trim()), MAX_TOOL_INPUT_SUMMARY_LENGTH);
  }

  if (typeof toolInput.path === "string" && toolInput.path.trim().length > 0) {
    return truncateText(redactSensitiveText(toolInput.path.trim()), MAX_TOOL_INPUT_SUMMARY_LENGTH);
  }

  const serialized = JSON.stringify(toolInput);
  return serialized && serialized !== "{}"
    ? truncateText(redactSensitiveText(serialized), MAX_TOOL_INPUT_SUMMARY_LENGTH)
    : undefined;
}

function extractClaudeToolPath(toolInput?: Record<string, unknown>): string | undefined {
  if (!toolInput || typeof toolInput !== "object") return undefined;
  if (typeof toolInput.file_path === "string" && toolInput.file_path.trim().length > 0) {
    return toolInput.file_path.trim();
  }
  if (typeof toolInput.path === "string" && toolInput.path.trim().length > 0) {
    return toolInput.path.trim();
  }
  return undefined;
}

function parseCodexNotifyPayload(rawPayload: string): CodexNotifyPayload | null {
  const trimmed = rawPayload.trim();
  if (trimmed.length === 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error("Codex notify payload must be valid JSON");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Codex notify payload must be a JSON object");
  }

  return parsed as CodexNotifyPayload;
}

function readStdinText(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    process.stdin.on("error", reject);
  });
}

function readOptionalStdinText(): Promise<string> {
  if (process.stdin.isTTY) {
    return Promise.resolve("");
  }
  return readStdinText();
}
