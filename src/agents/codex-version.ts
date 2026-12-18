import { execFileSync } from "node:child_process";
import { hasCommand } from "./utils.js";
import type { CodexHookInstallOptions } from "./codex-command.js";

// Codex CLI version probe.
//
// hooks.json + [features].hooks (legacy codex_hooks) only work from a minimum Codex CLI
// version up; below it we fall back to the legacy notify bridge. This module
// answers "does this CLI support hooks.json?" for the installer.

// Minimum Codex CLI version that supports the hooks.json + [features].hooks
// flow we target in installCodexHooks. Below this we fall back to the legacy
// notify bridge so memory capture still works on older CLIs.
//
// Override at call time by passing options.minCodexHooksVersion, or at runtime
// via RECALL_CODEX_HOOKS_MIN_VERSION for users who have forked/patched their CLI.
const DEFAULT_MIN_CODEX_HOOKS_VERSION = "0.115.0";

// First Codex CLI that reads `[features].hooks`; older ones only know `codex_hooks`.
export const CODEX_HOOKS_FLAG_RENAME_VERSION = "0.137.0";

export interface CodexCapability {
  hooks_json: boolean;
  detected_version: string | null;
  required_version: string;
  reason?: string;
}

export function detectCodexCapability(
  options: Pick<CodexHookInstallOptions, "minCodexHooksVersion"> = {},
): CodexCapability {
  const required = options.minCodexHooksVersion
    ?? process.env.RECALL_CODEX_HOOKS_MIN_VERSION
    ?? DEFAULT_MIN_CODEX_HOOKS_VERSION;
  const detected = probeCodexVersion();
  if (!detected) {
    return {
      hooks_json: false,
      detected_version: null,
      required_version: required,
      reason: "codex CLI not found on PATH — cannot verify hook support",
    };
  }
  if (compareSemver(detected, required) < 0) {
    return {
      hooks_json: false,
      detected_version: detected,
      required_version: required,
      reason: `codex ${detected} < ${required} (hooks.json unsupported)`,
    };
  }
  return {
    hooks_json: true,
    detected_version: detected,
    required_version: required,
  };
}

function probeCodexVersion(): string | null {
  if (!hasCommand("codex")) return null;
  try {
    const raw = execFileSync("codex", ["--version"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    });
    return extractSemverFromVersionString(raw);
  } catch {
    return null;
  }
}

export function extractSemverFromVersionString(raw: string): string | null {
  const match = raw.match(/(\d+)\.(\d+)\.(\d+)(?:[-+][A-Za-z0-9.-]+)?/);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
}

export function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n, 10));
  const pb = b.split(".").map((n) => parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    const av = pa[i] ?? 0;
    const bv = pb[i] ?? 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}

