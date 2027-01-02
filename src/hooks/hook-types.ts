import type { RecallDb } from "../db/client.js";
import type { ActivitySource, CompilerConfig } from "../types.js";
import type { RecentToolCall } from "../agents/types.js";
import type { SessionListMode } from "../compiler/session-list.js";

export const DEFAULT_DAEMON_ORIGIN = `http://127.0.0.1:${process.env.RECALL_PORT ?? "7890"}`;
export const DEFAULT_DAEMON_TIMEOUT_MS = 15_000;
export const MAX_PROMPT_TEXT_LENGTH = 8_192;
export const MAX_ASSISTANT_COMPLETION_LENGTH = 8_192;
export const MAX_PREV_ASSISTANT_LENGTH = 2_048;
export const MAX_TOOL_INPUT_SUMMARY_LENGTH = 1_024;
export const MAX_RECENT_TOOL_CALLS = 3;
export const SESSION_START_INJECTION_CONFIG = {
  max_lines: 3,
  max_commands: 1,
  max_gotchas: 1,
  max_history_snippets: 0,
  token_budget: 500,
} satisfies Partial<CompilerConfig>;
export const PENDING_CONFIRMATIONS_LIMIT = 5;

export interface PromptHookInput {
  text: string;
  repo?: string;
  repo_path?: string;
  session_id?: string;
  path?: string;
  prev_assistant_turn?: string;
  recent_tool_calls?: readonly RecentToolCall[];
  agent?: string;
  /** The file in which the agent keeps this session. */
  transcript_path?: string | null;
  /**
   * The prompt was written by another agent or a script (Codex `exec`,
   * subagent or MCP-server threads, `claude -p`), not typed by the user. Memory
   * is still injected, but the prompt never becomes correction or outcome evidence.
   */
  automated?: boolean;
  /** The agent runs in a terminal or an app in which a person types. Then a long text is his word too. */
  typed?: boolean;
  /** He wants nothing said to his messages in this agent. The service does not see the settings of the agent. */
  silent?: boolean;
}

/** With this tool Claude Code shows a card of questions. The user picks an answer on it or writes one, and sends no message. */
export const QUESTION_CARD = "AskUserQuestion";

export interface ToolHookInput {
  name: string;
  exit_code: number;
  /** Error text for a failed call; feeds tool-outcome learning. */
  error?: string;
  repo?: string;
  repo_path?: string;
  session_id?: string;
  path?: string;
  input_summary?: string;
  agent?: string;
  /** The tool was a card of questions, and this is what the user answered. */
  answers?: readonly CardAnswer[];
  /** The file in which the agent keeps this session. Only such a card needs it. */
  transcript_path?: string | null;
  /** Who sits at the session, as for a prompt. */
  automated?: boolean;
  typed?: boolean;
}

export interface CardAnswer {
  /** The ways that the card offers, and behind them its question. */
  asked: string;
  text: string;
  /** He picked it and wrote nothing himself, so these are words of the agent. */
  picked: boolean;
}

export interface AssistantCompletionHookInput {
  text: string;
  repo?: string;
  repo_path?: string;
  session_id?: string;
  path?: string;
  memory_ids?: readonly string[];
  agent?: string;
}

export interface SessionStartHookInput {
  session_id: string;
  repo?: string;
  repo_path?: string;
  path?: string;
  agent: string;
  /** SessionStart source sent by the agent: startup, resume, clear or compact. */
  source?: string;
}

export interface SessionListHookInput {
  session_id: string;
  repo?: string;
  repo_path?: string;
  path?: string;
  agent?: string;
  source?: string;
  part: number;
}

export interface SessionListResult {
  session_id: string;
  repo: string | null;
  transport: "daemon" | "fallback" | "direct";
  part?: number;
  total_parts?: number;
  text?: string;
  memory_ids?: string[];
}

export interface SessionEndHookInput {
  session_id: string;
  repo?: string;
  repo_path?: string;
  path?: string;
  turn_count?: number;
  last_assistant_turn?: string;
  agent?: string;
}

export interface HookRuntimeOptions {
  db?: RecallDb;
  source?: ActivitySource;
  /** Wins over RECALL_SESSION_LIST. */
  session_list?: SessionListMode;
}

export interface HookExecutionOptions extends HookRuntimeOptions {
  daemonOrigin?: string;
  daemonTimeoutMs?: number;
}

export interface HookResult {
  event:
    | "prompt_submitted"
    | "tool_invoked"
    | "assistant_completed"
    | "session_started"
    | "session_ended";
  session_id: string;
  repo: string | null;
  transport: "daemon" | "fallback" | "direct";
  recent_tool_calls?: RecentToolCall[];
  maintenance_backlog?: MaintenanceBacklogSurface;
  injection?: InjectionSurface;
  pending_confirmations?: PendingConfirmationsSurface;
}

export interface InjectionSurface {
  text: string;
  memories_included: string[];
  history_included: string[];
  token_estimate: number;
  /** The text has its own heading, or is only the reminder of the list. Nothing is put in front of it. */
  as_it_is?: boolean;
}

export interface MaintenanceBacklogSurface {
  pending_total: number;
  by_kind: Record<string, number>;
  sample: Array<{ id: string; kind: string; repo: string | null }>;
}

export interface PendingConfirmationsSurface {
  pending_total: number;
  items: Array<{ id: string; text: string; scope: string; repo: string | null }>;
}

export interface ClaudeCodeHookPayload {
  cwd?: string;
  hook_event_name?: string;
  permission_mode?: string;
  prompt?: string;
  reason?: string;
  session_id?: string;
  source?: string;
  tool_input?: Record<string, unknown>;
  tool_name?: string;
  tool_response?: unknown;
  error?: unknown;
  transcript_path?: string | null;
  last_assistant_message?: string;
  stop_hook_active?: boolean;
}

export interface CodexNotifyPayload {
  cwd?: string;
  source?: string;
  event?: string;
  event_name?: string;
  kind?: string;
  last_assistant_message?: string;
  prompt?: string;
  session_id?: string;
  tool_input?: Record<string, unknown>;
  tool_name?: string;
  type?: string;
  user_prompt?: string;
}
