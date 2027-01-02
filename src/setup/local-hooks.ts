import { basename, dirname, join } from "node:path";
import { antigravityHookFiles, installAntigravityHooks, uninstallAntigravityHooks } from "../agents/antigravity.js";
import { installClaudeCodeHooks, uninstallClaudeCodeHooks } from "../agents/claude-code.js";
import { installCodexHooks, resolveCodexHookTargets, uninstallCodexHooks } from "../agents/codex.js";
import type { AgentName } from "../agents/types.js";
import { ok } from "./local-types.js";
import type { RuntimePaths, SetupScope, SetupStepResult } from "./local-types.js";

export function configureHooks(
  agent: AgentName,
  options: {
    configPath: string;
    cwd?: string;
    dryRun: boolean;
    paths: RuntimePaths;
    scope: SetupScope;
    uninstallHooks: boolean;
    promptInjection?: boolean;
  },
): SetupStepResult {
  // Project scope pins hooks to the repo's own .codex/.claude directory, so the
  // multi-home sweep below only applies to global installs.
  const codexTargets = agent === "codex"
    ? (options.scope === "project"
        ? [{
            home: dirname(options.configPath),
            configPath: options.configPath,
            hooksPath: join(dirname(options.configPath), "hooks.json"),
          }]
        : resolveCodexHookTargets())
    : [];

  if (options.dryRun) {
    const files = agent === "antigravity" ? antigravityHookFiles({ scope: options.scope, cwd: options.cwd }).join(", ") : options.configPath;
    const base = options.uninstallHooks
      ? `would remove hooks from ${files}`
      : `would install hooks into ${files}${options.promptInjection === false ? " (prompt injection opt-out)" : ""}`;
    return ok(agent === "codex" ? describeCodexTargets(base, codexTargets) : base);
  }

  if (agent === "antigravity") {
    const place = { scope: options.scope, cwd: options.cwd };
    const result = options.uninstallHooks
      ? uninstallAntigravityHooks(place)
      : installAntigravityHooks({
          ...place,
          cliPath: options.paths.runtimeCliPath,
          nodePath: options.paths.runtimeNodePath,
          promptInjection: options.promptInjection,
        });
    return { enabled: true, ok: result.ok, message: result.message };
  }

  if (agent === "codex") {
    // One write per distinct config file: every CODEX_HOME profile needs its own
    // hooks.json, and profiles sharing a symlinked config are already deduped.
    const results = codexTargets.map((target) =>
      options.uninstallHooks
        ? uninstallCodexHooks({ configPath: target.configPath, hooksPath: target.hooksPath })
        : installCodexHooks({
            configPath: target.configPath,
            hooksPath: target.hooksPath,
            cliPath: options.paths.runtimeCliPath,
            nodePath: options.paths.runtimeNodePath,
            promptInjection: options.promptInjection,
          }),
    );
    const failed = results.filter((entry) => !entry.ok);
    const headline = failed.length > 0
      ? failed[0]!.message
      : results[0]?.message ?? "no Codex home found";
    return {
      enabled: true,
      ok: failed.length === 0 && results.length > 0,
      message: describeCodexTargets(headline, codexTargets),
    };
  }

  const result = options.uninstallHooks
    ? uninstallClaudeCodeHooks({ configPath: options.configPath })
    : installClaudeCodeHooks({
        configPath: options.configPath,
        cliPath: options.paths.runtimeCliPath,
        nodePath: options.paths.runtimeNodePath,
        promptInjection: options.promptInjection,
      });

  return {
    enabled: true,
    ok: result.ok,
    message: result.message,
  };
}

export function describeCodexTargets(message: string, targets: { home: string }[]): string {
  if (targets.length <= 1) return message;
  const names = targets.map((target) => basename(target.home)).join(", ");
  return `${message} across ${targets.length} Codex homes (${names})`;
}
