import { existsSync } from "node:fs";
import { join } from "node:path";
import { antigravityHookFiles } from "../agents/antigravity.js";
import { listAgentNames, resolveAdapter } from "../agents/index.js";
import type { AgentName } from "../agents/types.js";
import { hasCommand, resolveUserHomeDir } from "../agents/utils.js";
import type { SetupScope } from "./local-types.js";

export function resolveTargetAgents(target?: AgentName[]): AgentName[] {
  if (target && target.length > 0) {
    return [...new Set(target)];
  }

  return listAgentNames().filter((agent) => detectAgent(agent));
}

export function detectAgent(agent: AgentName): boolean {
  if (agent === "codex") {
    return hasCommand("codex") || existsSync(join(resolveUserHomeDir(), ".codex", "config.toml"));
  }
  if (agent === "claude-code") {
    return hasCommand("claude") || existsSync(join(resolveUserHomeDir(), ".claude", "settings.json"));
  }
  return resolveAdapter(agent).detect() === "installed";
}

export function resolveHookConfigPath(agent: AgentName, scope: SetupScope, cwd: string): string {
  if (agent === "antigravity") return antigravityHookFiles({ scope, cwd })[0]!;
  if (scope === "project") {
    return agent === "codex"
      ? join(cwd, ".codex", "config.toml")
      : join(cwd, ".claude", "settings.json");
  }

  return agent === "codex"
    ? join(resolveUserHomeDir(), ".codex", "config.toml")
    : join(resolveUserHomeDir(), ".claude", "settings.json");
}
