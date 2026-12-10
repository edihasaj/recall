import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { configPath } from "./codex-homes.js";
import { resolveCliPath } from "./codex-command.js";
import type { CodexHookInstallOptions } from "./codex-command.js";
import type { InstallResult } from "./types.js";

// Codex config.toml handling plus the shared atomic write path.
//
// Two managed edits to `~/.codex/config.toml`: the legacy `notify = [...]`
// bridge (a fenced block we own) and the `[features] hooks = true` flag
// that turns hooks.json on. Both go through the same backup + atomic
// rename write, which also serves hooks.json, so `resolveWriteTarget`,
// `writeConfigFile` and `writeJsonFile` live here.

const MANAGED_START = "# recall:managed:codex:start";
const MANAGED_END = "# recall:managed:codex:end";
const MANAGED_FEATURE_FLAG = "# recall:managed:codex:feature";

export function installCodexNotifyBridge(
  options: CodexHookInstallOptions = {},
): InstallResult {
  const targetPath = options.configPath ?? configPath();
  const existing = existsSync(targetPath)
    ? readFileSync(targetPath, "utf-8")
    : "";
  const stripped = stripManagedBlock(existing);

  if (hasUnmanagedNotify(stripped)) {
    return {
      ok: false,
      changed: false,
      config_path: targetPath,
      message: "Codex notify is already configured outside Recall-managed block",
    };
  }

  const managedBlock = buildManagedNotifyBlock(options);
  const next = appendManagedBlock(stripped, managedBlock);

  if (next === existing) {
    return {
      ok: true,
      changed: false,
      config_path: targetPath,
      message: "Codex notify bridge already installed",
    };
  }

  writeConfigFile(targetPath, existing || null, next);
  return {
    ok: true,
    changed: true,
    config_path: targetPath,
    message: "Installed Codex Recall notify bridge",
  };
}

export function uninstallCodexNotifyBridge(
  options: Pick<CodexHookInstallOptions, "configPath"> = {},
): InstallResult {
  const targetPath = options.configPath ?? configPath();
  if (!existsSync(targetPath)) {
    return {
      ok: true,
      changed: false,
      config_path: targetPath,
      message: "Codex config.toml not found",
    };
  }

  const existing = readFileSync(targetPath, "utf-8");
  const next = stripManagedBlock(existing);
  if (next === existing) {
    return {
      ok: true,
      changed: false,
      config_path: targetPath,
      message: "No Recall-managed Codex notify bridge found",
    };
  }

  writeConfigFile(targetPath, existing, next);
  return {
    ok: true,
    changed: true,
    config_path: targetPath,
    message: "Removed Codex Recall notify bridge",
  };
}

/**
 * Resolve a config path to the file the write should actually land on.
 *
 * Multi-profile Codex setups routinely symlink `config.toml` / `hooks.json`
 * from `~/.codex-primary` back to a shared `~/.codex`. Our writes are atomic
 * (`writeFileSync` to a temp path + `renameSync`), and `renameSync` replaces a
 * symlink with a real file — which would silently fork every profile onto its
 * own diverging copy. Following the link first keeps the shared file shared.
 */
function resolveWriteTarget(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    // Path does not exist yet: write it where it was asked for.
    return targetPath;
  }
}

export function writeJsonFile(rawTargetPath: string, previousRaw: string | null, value: unknown) {
  const targetPath = resolveWriteTarget(rawTargetPath);
  const parentDir = dirname(targetPath);
  mkdirSync(parentDir, { recursive: true });
  if (previousRaw != null) {
    writeFileSync(`${targetPath}.recall.bak.${Date.now()}`, previousRaw);
  }
  const tmpPath = `${targetPath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmpPath, targetPath);
}

// Codex >= 0.137 renamed the feature flag from `codex_hooks` to `hooks` and
// rewrites config.toml with the canonical name (dropping our managed comment).
// Newer CLIs (0.174 and later) also report the legacy alias as a deprecation
// error item on every run, so we write `hooks` and rename an existing
// `codex_hooks = true` line in place. Only a CLI known to predate the rename
// (`legacyFlag`) gets the old spelling. Either spelling counts as "set".
export const CODEX_HOOKS_FLAG_PATTERN = /^\s*(?:codex_)?hooks\s*=\s*true\b/m;
const LEGACY_FLAG_LINE = /^(\s*)codex_hooks(\s*=\s*true\b)/m;

export interface CodexHooksFlagOptions {
  // True only when the installed CLI is older than the 0.137 rename.
  legacyFlag?: boolean;
}

export function ensureCodexHooksFeatureFlag(
  targetConfigPath: string,
  options: CodexHooksFlagOptions = {},
): InstallResult {
  const existing = existsSync(targetConfigPath) ? readFileSync(targetConfigPath, "utf-8") : "";
  const key = options.legacyFlag ? "codex_hooks" : "hooks";

  if (CODEX_HOOKS_FLAG_PATTERN.test(existing)) {
    if (options.legacyFlag || !LEGACY_FLAG_LINE.test(existing)) {
      return { ok: true, changed: false, config_path: targetConfigPath, message: "" };
    }
    const next = existing.replace(LEGACY_FLAG_LINE, "$1hooks$2");
    writeConfigFile(targetConfigPath, existing, next);
    return {
      ok: true,
      changed: true,
      config_path: targetConfigPath,
      message: "renamed legacy codex_hooks feature flag to hooks",
    };
  }

  const featureHeader = /^\[features\]\s*$/m;
  let next: string;
  if (featureHeader.test(existing)) {
    next = existing.replace(
      featureHeader,
      `[features]\n${key} = true ${MANAGED_FEATURE_FLAG}`,
    );
  } else {
    const separator = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
    next = `${existing}${separator}\n[features]\n${key} = true ${MANAGED_FEATURE_FLAG}\n`;
  }

  writeConfigFile(targetConfigPath, existing || null, next);
  return { ok: true, changed: true, config_path: targetConfigPath, message: `enabled ${key} feature flag` };
}

export function removeCodexHooksFeatureFlag(targetConfigPath: string): InstallResult {
  if (!existsSync(targetConfigPath)) {
    return { ok: true, changed: false, config_path: targetConfigPath, message: "" };
  }
  const existing = readFileSync(targetConfigPath, "utf-8");
  const managedLine = new RegExp(
    `^\\s*(?:codex_)?hooks\\s*=\\s*true\\s*${escapeRegExp(MANAGED_FEATURE_FLAG)}\\s*$\\n?`,
    "m",
  );
  if (!managedLine.test(existing)) {
    return { ok: true, changed: false, config_path: targetConfigPath, message: "" };
  }
  const next = existing.replace(managedLine, "");
  writeConfigFile(targetConfigPath, existing, next);
  return { ok: true, changed: true, config_path: targetConfigPath, message: "removed hooks feature flag" };
}

function buildManagedNotifyBlock(options: CodexHookInstallOptions): string {
  const command = [
    options.nodePath ?? process.env.RECALL_NODE_PATH ?? process.execPath,
    options.cliPath ?? resolveCliPath(),
    "hook",
    "codex-notify",
  ];
  return `${MANAGED_START}
notify = ${renderTomlStringArray(command)}
${MANAGED_END}
`;
}

function stripManagedBlock(content: string): string {
  if (!content.includes(MANAGED_START)) {
    return content;
  }

  return content
    .replace(new RegExp(`${escapeRegExp(MANAGED_START)}[\\s\\S]*?${escapeRegExp(MANAGED_END)}\\n?`, "g"), "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "")
    .replace(/\s+$/, "");
}

function appendManagedBlock(content: string, block: string): string {
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    return block;
  }
  return `${trimmed}\n\n${block}`;
}

function hasUnmanagedNotify(content: string): boolean {
  return /^\s*notify\s*=.*$/m.test(content);
}

function renderTomlStringArray(values: readonly string[]): string {
  return `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
}

function writeConfigFile(
  rawConfigPath: string,
  previousRaw: string | null,
  nextRaw: string,
) {
  const configPathValue = resolveWriteTarget(rawConfigPath);
  const parentDir = dirname(configPathValue);
  mkdirSync(parentDir, { recursive: true });

  if (previousRaw != null) {
    writeFileSync(`${configPathValue}.recall.bak.${Date.now()}`, previousRaw);
  }

  const tmpPath = `${configPathValue}.tmp.${process.pid}`;
  writeFileSync(tmpPath, normalizeTrailingNewline(nextRaw));
  renameSync(tmpPath, configPathValue);
}

function normalizeTrailingNewline(content: string): string {
  return content.trim().length === 0 ? "" : `${content.trimEnd()}\n`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

