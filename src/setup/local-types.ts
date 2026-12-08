import type { AgentName } from "../agents/types.js";

export interface LocalSetupOptions {
  appPath?: string;
  codex?: boolean;
  claude?: boolean;
  promptInjection?: boolean;
  /** Install the managed CLAUDE.md memory-override block. Default true; opt out with --no-claude-md / RECALL_SETUP_SKIP_CLAUDE_MD=1. */
  claudeMd?: boolean;
}

export interface LocalSetupResult {
  appPath: string;
  runtimeNodePath: string;
  runtimeCliPath: string;
  runtimeMcpPath: string;
  codex: SetupStepResult;
  claude: SetupStepResult;
  codex_hooks: SetupStepResult;
  claude_hooks: SetupStepResult;
  claude_md: SetupStepResult;
}

export interface SetupStepResult {
  enabled: boolean;
  ok: boolean;
  message: string;
}

export type SetupScope = "global" | "project";

export interface AgentSetupResult {
  agent: AgentName;
  detected: boolean;
  mcp: SetupStepResult;
  hooks: SetupStepResult;
  hook_config_path: string | null;
  /** Only set for Claude Code — managed CLAUDE.md override status. */
  claude_md?: SetupStepResult;
  claude_md_path?: string | null;
  /** Only set for hookless agents (Copilot, opencode, Cursor, Windsurf) — managed rules-file status. */
  rules?: SetupStepResult;
  rules_path?: string | null;
}

/** How Codex and Claude Code reach Recall: one `mcp.js` process per chat, or the daemon's shared HTTP endpoint. */
export type McpTransport = "stdio" | "http";

export interface RecallSetupOptions {
  /** Omitted: keep the transport each agent already uses (stdio for a new registration). */
  mcpTransport?: McpTransport;
  /** Daemon port for the HTTP transport. Default RECALL_PORT or 7890. */
  daemonPort?: number;
  agent?: AgentName[];
  appPath?: string;
  cwd?: string;
  dryRun?: boolean;
  hooksOnly?: boolean;
  mcpOnly?: boolean;
  scope?: SetupScope;
  uninstallHooks?: boolean;
  runner?: CommandRunner;
  promptInjection?: boolean;
  /** Install the managed CLAUDE.md memory-override block. Default true. */
  claudeMd?: boolean;
}

export interface RecallSetupResult {
  appPath: string;
  runtimeNodePath: string;
  runtimeCliPath: string;
  runtimeMcpPath: string;
  scope: SetupScope;
  dry_run: boolean;
  hooks_only: boolean;
  mcp_only: boolean;
  uninstall_hooks: boolean;
  agents: AgentSetupResult[];
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv },
) => void;

export interface RuntimePaths {
  appPath: string;
  runtimeNodePath: string;
  runtimeCliPath: string;
  runtimeMcpPath: string;
}

export function ok(message: string): SetupStepResult {
  return { enabled: true, ok: true, message };
}

export function skipped(message: string): SetupStepResult {
  return { enabled: false, ok: false, message };
}
