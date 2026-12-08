export type {
  PromptHookInput,
  ToolHookInput,
  AssistantCompletionHookInput,
  SessionStartHookInput,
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
  handleSessionEndHook,
  formatPendingConfirmationsContext,
  formatMaintenanceBacklogContext,
  formatInjectionContext,
} from "../hooks/session-hooks.js";

export {
  parseRecentToolCallsOption,
  parseInteger,
  readClaudeCodePromptInputFromStdin,
  readClaudeCodeToolInputFromStdin,
  readClaudeCodeSessionStartInputFromStdin,
  readClaudeCodeSessionEndInputFromStdin,
  readCodexPromptInputFromStdin,
  readCodexToolInputFromStdin,
  readCodexSessionStartInputFromStdin,
  readCodexSessionEndInputFromStdin,
  dispatchCodexNotify,
} from "../hooks/hook-input.js";
