import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { QUESTION_CARD } from "../hooks/hook-types.js";
import { defineOwn, deleteOwn } from "../security/object.js";
import { hasCommand, resolveUserHomeDir } from "./utils.js";
import type {
  AgentAdapter,
  HookProfile,
  InstallResult,
} from "./types.js";
import {
  MANAGED_TAG,
  cloneSettings,
  ensureHooksObject,
  isManagedGroup,
  readSettingsFile,
  sameJson,
  writeSettingsFile,
} from "./claude-code-settings.js";
import type {
  ClaudeCommandHook,
  ClaudeHookMatcherGroup,
} from "./claude-code-settings.js";

export {
  checkClaudeCodeMemoryOverride,
  installClaudeCodeMemoryOverride,
  uninstallClaudeCodeMemoryOverride,
} from "./claude-code-md.js";
export type { ClaudeMdInstallOptions, ClaudeMdStatus } from "./claude-code-md.js";

const CLAUDE_CONFIG_RELATIVE_PATH = [".claude", "settings.json"] as const;

const SESSION_START_MATCHER = "startup|resume|clear|compact";
const SESSION_END_MATCHER =
  "clear|resume|logout|prompt_input_exit|bypass_permissions_disabled|other";


export interface ClaudeCodeHookInstallOptions {
  configPath?: string;
  cliPath?: string;
  nodePath?: string;
  profile?: HookProfile;
  /** When false, prepends RECALL_HOOK_INJECT_PROMPT=false to the prompt-hook command so per-prompt injection stays off without requiring a shell rc edit. */
  promptInjection?: boolean;
}

const configPath = () => join(resolveUserHomeDir(), ...CLAUDE_CONFIG_RELATIVE_PATH);

export const claudeCodeAdapter: AgentAdapter = {
  name: "claude-code",
  configPath,
  detect() {
    return existsSync(configPath()) || hasCommand("claude") ? "installed" : "not-installed";
  },
  capabilities() {
    return {
      supports: ["session_started", "prompt_submitted", "tool_invoked", "session_ended"],
      supports_hook_install: true,
      supports_mcp_fallback: true,
    };
  },
  installHooks(profile: HookProfile): InstallResult {
    return installClaudeCodeHooks({ profile });
  },
  uninstallHooks(): InstallResult {
    return uninstallClaudeCodeHooks();
  },
  envMapping: {
    prompt_submitted: {
      prompt: "text",
      session_id: "session_id",
      cwd: "repo_path",
    },
    tool_invoked: {
      tool_name: "name",
      tool_input: "input_summary",
      session_id: "session_id",
      cwd: "repo_path",
    },
    session_started: {
      session_id: "session_id",
      cwd: "repo_path",
      source: "matcher",
    },
    session_ended: {
      session_id: "session_id",
      cwd: "repo_path",
      reason: "matcher",
    },
  },
  writeMcpFallback(): InstallResult {
    throw new Error("Claude Code MCP fallback wiring not implemented yet.");
  },
};

export function installClaudeCodeHooks(
  options: ClaudeCodeHookInstallOptions = {},
): InstallResult {
  const targetPath = options.configPath ?? configPath();
  const current = readSettingsFile(targetPath);
  const managedGroups = buildManagedGroups({
    cliPath: options.cliPath,
    nodePath: options.nodePath,
    profile: options.profile,
    promptInjection: options.promptInjection,
  });
  const next = cloneSettings(current.settings);
  const hooks = ensureHooksObject(next);

  let changed = false;
  for (const [eventName, groups] of Object.entries(managedGroups)) {
    const existing = hooks[eventName] ?? [];
    const preserved = existing.filter((group) => !isManagedGroup(group));
    const merged = [...preserved, ...groups];
    if (!sameJson(existing, merged)) {
      defineOwn(hooks, eventName, merged);
      changed = true;
    }
  }

  if (!changed) {
    return {
      ok: true,
      changed: false,
      config_path: targetPath,
      message: "Claude Code hooks already installed",
    };
  }

  writeSettingsFile(targetPath, current.raw, next);
  return {
    ok: true,
    changed: true,
    config_path: targetPath,
    message: "Installed Claude Code Recall hooks",
  };
}

export function uninstallClaudeCodeHooks(
  options: Pick<ClaudeCodeHookInstallOptions, "configPath"> = {},
): InstallResult {
  const targetPath = options.configPath ?? configPath();
  if (!existsSync(targetPath)) {
    return {
      ok: true,
      changed: false,
      config_path: targetPath,
      message: "Claude Code settings file not found",
    };
  }

  const current = readSettingsFile(targetPath);
  const next = cloneSettings(current.settings);
  const hooks = next.hooks;

  if (!hooks || typeof hooks !== "object") {
    return {
      ok: true,
      changed: false,
      config_path: targetPath,
      message: "No Claude Code hooks configured",
    };
  }

  let changed = false;
  for (const eventName of Object.keys(hooks)) {
    const existing = hooks[eventName] ?? [];
    const preserved = existing.filter((group) => !isManagedGroup(group));
    if (!sameJson(existing, preserved)) {
      changed = true;
      if (preserved.length > 0) {
        defineOwn(hooks, eventName, preserved);
      } else {
        deleteOwn(hooks, eventName);
      }
    }
  }

  if (Object.keys(hooks).length === 0) {
    delete next.hooks;
  }

  if (!changed) {
    return {
      ok: true,
      changed: false,
      config_path: targetPath,
      message: "No Recall-managed Claude Code hooks found",
    };
  }

  writeSettingsFile(targetPath, current.raw, next);
  return {
    ok: true,
    changed: true,
    config_path: targetPath,
    message: "Removed Claude Code Recall hooks",
  };
}

function buildManagedGroups(
  options: ClaudeCodeHookInstallOptions,
): Record<string, ClaudeHookMatcherGroup[]> {
  const installedEvents = new Set(options.profile ?? []);
  const commandPrefix = resolveHookCommandPrefix(options);
  const groups: Record<string, ClaudeHookMatcherGroup[]> = {};

  groups.SessionStart = [
    {
      matcher: SESSION_START_MATCHER,
      hooks: [
        commandHook(`${commandPrefix} hook session-start --agent claude-code --claude-code-stdin`, "session-start"),
        ...[2, 3, 4].map((part) =>
          commandHook(`${commandPrefix} hook session-list --part ${part} --agent claude-code --claude-code-stdin`, `session-list-${part}`)),
      ],
    },
  ];

  if (installedEvents.size === 0 || installedEvents.has("prompt_submitted")) {
    const envPrefix = options.promptInjection === false ? "RECALL_HOOK_INJECT_PROMPT=false " : "";
    groups.UserPromptSubmit = [
      {
        hooks: [commandHook(`${envPrefix}${commandPrefix} hook prompt --agent claude-code --claude-code-stdin`, "prompt")],
      },
    ];
  }

  if (installedEvents.size === 0 || installedEvents.has("tool_invoked")) {
    groups.PostToolUse = [
      {
        matcher: `Edit|Write|Bash|${QUESTION_CARD}`,
        hooks: [commandHook(`${commandPrefix} hook tool --agent claude-code --claude-code-stdin`, "tool")],
      },
    ];
    // PostToolUse fires only for successful calls. Without this group Recall
    // never saw a failed command, so every stored exit code was 0.
    groups.PostToolUseFailure = [
      {
        matcher: "Bash",
        hooks: [commandHook(`${commandPrefix} hook tool --agent claude-code --claude-code-stdin`, "tool")],
      },
    ];
  }

  if (installedEvents.size === 0 || installedEvents.has("session_ended")) {
    // End of a turn: note what the agent finished, for the own model only.
    groups.Stop = [
      {
        hooks: [commandHook(`${commandPrefix} hook answer --agent claude-code --claude-code-stdin`, "answer")],
      },
    ];
    groups.SessionEnd = [
      {
        matcher: SESSION_END_MATCHER,
        hooks: [commandHook(`${commandPrefix} hook session-end --agent claude-code --claude-code-stdin`, "session-end")],
      },
    ];
  }

  return groups;
}

function commandHook(command: string, tag: string): ClaudeCommandHook {
  return {
    type: "command",
    command: `${command} # ${MANAGED_TAG}:${tag}`,
  };
}

function resolveHookCommandPrefix(options: ClaudeCodeHookInstallOptions): string {
  const nodePath = options.nodePath ?? process.env.RECALL_NODE_PATH ?? process.execPath;
  const cliPath = options.cliPath ?? resolveCliPath();
  return `${shellQuote(nodePath)} ${shellQuote(cliPath)}`;
}

function resolveCliPath(): string {
  const fromEnv = process.env.RECALL_CLI_PATH;
  if (fromEnv && existsSync(fromEnv)) {
    return resolve(fromEnv);
  }

  const fromArgv = process.argv[1];
  if (fromArgv && /(?:^|\/)cli\.[cm]?js$/.test(fromArgv) && existsSync(fromArgv)) {
    return resolve(fromArgv);
  }

  const sibling = resolve(dirname(fileURLToPath(import.meta.url)), "..", "cli.js");
  if (existsSync(sibling)) {
    return sibling;
  }

  const distCli = resolve(process.cwd(), "dist", "cli.js");
  if (existsSync(distCli)) {
    return distCli;
  }

  throw new Error("Unable to resolve Recall CLI path for Claude Code hooks");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

