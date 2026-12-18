import { existsSync } from "node:fs";
import { hasCommand } from "./utils.js";
import { configPath, hooksJsonPath } from "./codex-homes.js";
import {
  CODEX_HOOKS_FLAG_RENAME_VERSION,
  compareSemver,
  detectCodexCapability,
} from "./codex-version.js";
import {
  ensureCodexHooksFeatureFlag,
  installCodexNotifyBridge,
  removeCodexHooksFeatureFlag,
  uninstallCodexNotifyBridge,
} from "./codex-config.js";
import { removeCodexHooksJson, writeCodexHooksJson } from "./codex-hooks.js";
import type { AgentAdapter, HookProfile, InstallResult } from "./types.js";
import type { CodexHookInstallOptions } from "./codex-command.js";

// Codex adapter: the agent-facing surface plus the install/uninstall
// orchestration. The mechanics are split by concern across
// `codex-homes.ts` (which homes exist), `codex-version.ts` (does the CLI
// support hooks.json), `codex-config.ts` (config.toml notify bridge +
// [features] flag + atomic writes) and `codex-hooks.ts` (hooks.json groups).
// This file re-exports that surface so existing importers keep working.

export const codexAdapter: AgentAdapter = {
  name: "codex",
  configPath,
  detect() {
    return existsSync(configPath()) || hasCommand("codex") ? "installed" : "not-installed";
  },
  capabilities() {
    return {
      supports: ["session_started", "prompt_submitted", "tool_invoked", "session_ended"],
      supports_hook_install: true,
      supports_mcp_fallback: true,
    };
  },
  installHooks(profile: HookProfile): InstallResult {
    return installCodexHooks({ profile });
  },
  uninstallHooks(): InstallResult {
    return uninstallCodexHooks();
  },
  envMapping: {
    prompt_submitted: {
      prompt: "text",
      session_id: "session_id",
      cwd: "repo_path",
    },
    tool_invoked: {
      tool_name: "name",
      cwd: "repo_path",
      tool_input: "input_summary",
    },
    session_ended: {
      session_id: "session_id",
      cwd: "repo_path",
      reason: "event",
    },
  },
  writeMcpFallback(): InstallResult {
    throw new Error("Codex MCP fallback wiring not implemented yet.");
  },
};

export function installCodexHooks(
  options: CodexHookInstallOptions = {},
): InstallResult {
  const targetConfig = options.configPath ?? configPath();
  const targetHooks = options.hooksPath ?? hooksJsonPath();

  const capability = options.forceNotifyBridge
    ? { hooks_json: false, detected_version: null, required_version: "n/a", reason: "forced notify bridge" }
    : options.forceHooks
      ? { hooks_json: true, detected_version: null, required_version: "n/a" }
      : detectCodexCapability(options);

  if (!capability.hooks_json) {
    const bridge = installCodexNotifyBridge(options);
    const reason = capability.reason ?? "codex hooks unsupported";
    return {
      ok: bridge.ok,
      changed: bridge.changed,
      config_path: bridge.config_path,
      message: `${bridge.message} (fell back to notify bridge: ${reason})`,
    };
  }

  // Migration: legacy notify bridge would double-fire on every prompt. Remove first.
  uninstallCodexNotifyBridge({ configPath: targetConfig });

  // Codex renamed `codex_hooks` to `hooks` in 0.137; only an older CLI keeps the old key.
  const legacyFlag = capability.detected_version != null
    && compareSemver(capability.detected_version, CODEX_HOOKS_FLAG_RENAME_VERSION) < 0;
  const flagResult = ensureCodexHooksFeatureFlag(targetConfig, { legacyFlag });
  const hooksResult = writeCodexHooksJson(targetHooks, options);

  const changed = flagResult.changed || hooksResult.changed;
  const ok = flagResult.ok && hooksResult.ok;
  const versionNote = capability.detected_version
    ? ` (codex ${capability.detected_version})`
    : "";
  const messages = [flagResult.message, hooksResult.message].filter(Boolean).join("; ");

  return {
    ok,
    changed,
    config_path: targetHooks,
    message: (messages || (changed ? "Installed Codex hooks.json" : "Codex hooks already installed")) + versionNote,
  };
}

export function uninstallCodexHooks(
  options: Pick<CodexHookInstallOptions, "configPath" | "hooksPath"> = {},
): InstallResult {
  const targetConfig = options.configPath ?? configPath();
  const targetHooks = options.hooksPath ?? hooksJsonPath();

  const flagResult = removeCodexHooksFeatureFlag(targetConfig);
  const hooksResult = removeCodexHooksJson(targetHooks);
  const legacyResult = uninstallCodexNotifyBridge({ configPath: targetConfig });

  const changed = flagResult.changed || hooksResult.changed || legacyResult.changed;
  const ok = flagResult.ok && hooksResult.ok && legacyResult.ok;

  return {
    ok,
    changed,
    config_path: targetHooks,
    message: changed ? "Removed Codex Recall hooks" : "No Recall-managed Codex hooks found",
  };
}

export {
  CODEX_HOOKS_FLAG_PATTERN,
  installCodexNotifyBridge,
  uninstallCodexNotifyBridge,
} from "./codex-config.js";
export {
  compareSemver,
  detectCodexCapability,
  extractSemverFromVersionString,
} from "./codex-version.js";
export {
  gatefoxEngineHomes,
  resolveCodexHomes,
  resolveCodexHookTargets,
} from "./codex-homes.js";
export type { CodexHookTarget } from "./codex-homes.js";
export type { CodexCapability } from "./codex-version.js";
export type { CodexHookInstallOptions } from "./codex-command.js";
