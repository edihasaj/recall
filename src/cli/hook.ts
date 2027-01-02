export type {
  PromptHookInput,
  ToolHookInput,
  AssistantCompletionHookInput,
  SessionStartHookInput,
  SessionListHookInput,
  SessionListResult,
  SessionEndHookInput,
  HookRuntimeOptions,
  HookExecutionOptions,
  HookResult,
  InjectionSurface,
  MaintenanceBacklogSurface,
  PendingConfirmationsSurface,
} from "../hooks/hook-types.js";

export {
  executePromptHook,
  executeToolHook,
  executeAssistantCompletionHook,
  executeSessionStartHook,
  executeSessionListHook,
  executeSessionEndHook,
  hookDaemonTimeoutMs,
} from "../hooks/hook-client.js";

export {
  handlePromptHook,
  handleToolHook,
  handleAssistantCompletionHook,
} from "../hooks/hook-handlers.js";

export {
  handleSessionStartHook,
  handleSessionListHook,
  handleSessionEndHook,
  formatPendingConfirmationsContext,
  formatMaintenanceBacklogContext,
  formatInjectionContext,
  formatSessionStartContext,
} from "../hooks/session-hooks.js";

export {
  parseRecentToolCallsOption,
  parseInteger,
  readClaudeCodePromptInputFromStdin,
  readClaudeCodeToolInputFromStdin,
  readClaudeCodeSessionStartInputFromStdin,
  readClaudeCodeSessionListInputFromStdin,
  readClaudeCodeSessionEndInputFromStdin,
  readCodexPromptInputFromStdin,
  readCodexToolInputFromStdin,
  readCodexSessionStartInputFromStdin,
  readCodexSessionListInputFromStdin,
  readCodexSessionEndInputFromStdin,
  readClaudeCodeAnswerInputFromStdin,
  readCodexAnswerInputFromStdin,
  dispatchCodexNotify,
} from "../hooks/hook-input.js";

export { executeAnswerHook } from "../hooks/hook-client.js";
