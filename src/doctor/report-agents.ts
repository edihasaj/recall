import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  antigravityFilesWithoutMcp,
  antigravityHookFiles,
  antigravityHookProblem,
  isAntigravityDetected,
} from "../agents/antigravity.js";
import { checkClaudeCodeMemoryOverride } from "../agents/claude-code.js";
import { resolveCodexHomes } from "../agents/codex.js";
import { isHooklessAgent, listAgentNames, resolveAdapter } from "../agents/index.js";
import type { AgentName, RulesStatus } from "../agents/types.js";
import { hasCommand, resolveUserHomeDir } from "../agents/utils.js";
import { QUESTION_CARD } from "../hooks/hook-types.js";
import type { CodexTrustReport } from "./codex-trust.js";
import { missingCodexTrustKeys, type HookActivity } from "./hook-activity.js";

export interface AgentDoctorEntry {
  agent: AgentName;
  detected: boolean;
  mcp: boolean;
  hooks: boolean;
  hook_activity?: HookActivity;
  hook_trust?: CodexTrustReport[];
  legacy_notify_bridge?: boolean;
  /** True when Codex hook trust keys are missing or cannot be inspected. */
  hook_trust_missing?: boolean;
  config_path: string;
  hook_path?: string;
  /** Only set for Claude Code — managed CLAUDE.md memory-override block status. */
  claude_md?: "current" | "stale" | "missing" | "absent_no_file";
  claude_md_path?: string;
  /** True for agents with no lifecycle-hook API — they integrate via MCP + a rules file. */
  hookless?: boolean;
  /** Only set for hookless agents — managed rules-block status. */
  rules?: RulesStatus;
  rules_path?: string;
  notes: string[];
}

export function inspectAgentInstalls(homeDir?: string): AgentDoctorEntry[] {
  const home = homeDir ?? resolveUserHomeDir();
  const antigravity = inspectAntigravityInstall(home);
  return [
    inspectClaudeCodeInstall(home),
    inspectCodexInstall(home),
    ...(antigravity ? [antigravity] : []),
    // Hookless agents are only listed once detected — most users have none of
    // them and four permanent "not detected" rows would just be noise.
    ...listAgentNames()
      .filter((agent) => isHooklessAgent(agent))
      .map((agent) => inspectHooklessInstall(agent, home))
      .filter((entry): entry is AgentDoctorEntry => entry !== null),
  ];
}

function inspectHooklessInstall(agent: AgentName, home: string): AgentDoctorEntry | null {
  const adapter = resolveAdapter(agent);
  if (adapter.detect({ homeDir: home }) !== "installed") return null;

  const configPath = adapter.configPath({ homeDir: home });
  const mcp = adapter.hasMcpRegistration?.({ homeDir: home }) ?? false;
  const rules = adapter.checkRules?.({ homeDir: home });
  const notes: string[] = [];

  if (!mcp) {
    notes.push(`Recall MCP server not registered in ${configPath} — run \`recall setup\``);
  }
  if (rules && rules.status !== "current") {
    notes.push(
      rules.status === "stale"
        ? `Recall rules block in ${rules.config_path} is out of date — run \`recall setup\``
        : `No Recall rules block in ${rules.config_path} — ${agent} will not capture memories on its own`,
    );
  }

  return {
    agent,
    detected: true,
    mcp,
    // No hook API exists, so "hooks" tracks the rules block that stands in for it.
    hooks: rules?.status === "current",
    hookless: true,
    config_path: configPath,
    rules: rules?.status,
    rules_path: rules?.config_path,
    notes,
  };
}

function inspectClaudeCodeInstall(home: string): AgentDoctorEntry {
  const configPath = join(home, ".claude", "settings.json");
  const userConfigPath = join(home, ".claude.json");
  const detected = existsSync(configPath) || existsSync(userConfigPath) || hasCommand("claude");
  const notes: string[] = [];

  let mcp = false;
  let hooks = false;

  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, "utf-8"));
      mcp = Boolean(parsed?.mcpServers?.recall);
      const hookGroups = parsed?.hooks ?? {};
      hooks = Object.values(hookGroups).some((groups) =>
        Array.isArray(groups) &&
        groups.some((group: unknown) =>
          isHookGroupManagedBy(group, "recall:managed:claude-code"),
        ),
      );
      if (!hooks) notes.push("No Recall-managed hooks found in settings.json");
      else if (!JSON.stringify(parsed?.hooks ?? {}).includes("session-list")) {
        notes.push("Recall hooks predate the session list — run `recall setup` again to add the rest of the session list parts");
      } else if (!JSON.stringify(parsed?.hooks ?? {}).includes(QUESTION_CARD)) {
        notes.push("Recall hooks do not see what you answer on cards of questions — run `recall setup` again");
      } else if (!JSON.stringify(parsed?.hooks ?? {}).includes("hook answer")) {
        notes.push("Recall hooks do not note what an agent finishes — run `recall setup` again");
      }
    } catch (err) {
      notes.push(`Could not parse ${configPath}: ${(err as Error).message}`);
    }
  } else if (detected) {
    notes.push("Claude CLI detected but settings.json missing");
  }

  // User-scoped MCP registrations live in ~/.claude.json. Older Claude Code
  // versions also accepted mcpServers in settings.json, so inspect both.
  if (!mcp && existsSync(userConfigPath)) {
    try {
      const parsed = JSON.parse(readFileSync(userConfigPath, "utf-8"));
      mcp = Boolean(parsed?.mcpServers?.recall);
    } catch (err) {
      notes.push(`Could not parse ${userConfigPath}: ${(err as Error).message}`);
    }
  }
  if (!mcp) notes.push("MCP server 'recall' not registered in user configuration");

  // CLAUDE.md memory-override block. Status mirrors the install: current =
  // installed and matches shipped content, stale = older block present (needs
  // `recall doctor --fix`), missing = file exists but no managed block,
  // absent_no_file = no CLAUDE.md at the expected path.
  // Honor the `home` parameter so tests can scope to a temp HOME — otherwise
  // the check always hits the real ~/.claude/CLAUDE.md.
  const claudeMd = checkClaudeCodeMemoryOverride({
    configPath: join(home, ".claude", "CLAUDE.md"),
  });
  if (claudeMd.status === "stale") {
    notes.push("CLAUDE.md memory-override block is out of date — run `recall doctor --fix`");
  } else if (claudeMd.status === "missing") {
    notes.push("CLAUDE.md exists but has no Recall memory-override block — Claude Code's built-in auto-memory may race Recall");
  } else if (claudeMd.status === "absent_no_file" && detected) {
    notes.push("No CLAUDE.md at ~/.claude/CLAUDE.md — run `recall doctor --fix` to install the memory-override block");
  }

  return {
    agent: "claude-code",
    detected,
    mcp,
    hooks,
    config_path: configPath,
    claude_md: claudeMd.status,
    claude_md_path: claudeMd.config_path,
    notes,
  };
}

function inspectCodexHome(codexHome: string) {
  const configPath = join(codexHome, "config.toml");
  const hooksPath = join(codexHome, "hooks.json");
  const detected = existsSync(configPath) || hasCommand("codex");
  const notes: string[] = [];

  let mcp = false;
  let hooks = false;
  let legacy_notify_bridge = false;
  let hookTrustMissing = false;

  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, "utf-8");
    mcp = /\[mcp_servers\.recall\]/.test(raw);
    // Codex >= 0.137 renamed the flag to `hooks` and rewrites config.toml with
    // the canonical name; accept either spelling.
    const featureFlagSet = /^\s*(?:codex_)?hooks\s*=\s*true\b/m.test(raw);
    const hooksJson = existsSync(hooksPath) ? readFileSync(hooksPath, "utf-8") : "";
    const managedHooksJson = hooksJson.includes("recall:managed:codex");
    hooks = featureFlagSet && managedHooksJson;
    if (managedHooksJson) {
      try {
        const missing = missingCodexTrustKeys(raw, hooksPath, JSON.parse(hooksJson));
        if (missing.length) {
          hookTrustMissing = true;
          notes.push(`${missing.length} Recall hooks lack trust for this profile path. Review them with Codex /hooks; setup does not grant trust.`);
        }
      } catch {
        hookTrustMissing = true;
        notes.push("hooks.json could not be parsed for trust inspection");
      }
    }
    legacy_notify_bridge =
      raw.includes("# recall:managed:codex:start") &&
      raw.includes("codex-notify");

    if (!mcp) notes.push("MCP block [mcp_servers.recall] not in config.toml");
    if (legacy_notify_bridge) {
      notes.push(
        "Legacy notify bridge present — install the new hooks.json path to enable per-turn memory injection",
      );
    }
    if (!featureFlagSet) notes.push("hooks = true (or legacy codex_hooks = true) missing from [features]");
    if (!managedHooksJson) notes.push(`No Recall-managed entries in ${hooksPath}`);
    else if (!hooksJson.includes("session-list")) {
      notes.push("Recall hooks predate the session list — run `recall setup` again to add the rest of the session list parts");
    }
  } else if (detected) {
    notes.push("Codex CLI detected but config.toml missing");
  }

  return { codexHome, configPath, hooksPath, detected, mcp, hooks, legacy_notify_bridge, hookTrustMissing, notes };
}

function inspectCodexInstall(home: string): AgentDoctorEntry {
  const homes = resolveCodexHomes({ home });
  const entries = homes.map((codexHome) => inspectCodexHome(codexHome));
  const primary = entries[0]!;

  const detected = entries.some((entry) => entry.detected);
  const notes: string[] = [...primary.notes];

  // A profile that quietly lost its wiring is the failure this check exists to
  // catch, so aggregate strictly: healthy means every discovered home is wired.
  for (const entry of entries.slice(1)) {
    for (const note of entry.notes) {
      notes.push(`${basename(entry.codexHome)}: ${note}`);
    }
  }

  return {
    agent: "codex",
    detected,
    mcp: entries.every((entry) => entry.mcp),
    hooks: entries.every((entry) => entry.hooks),
    legacy_notify_bridge: entries.some((entry) => entry.legacy_notify_bridge),
    hook_trust_missing: entries.some((entry) => entry.hookTrustMissing),
    config_path: primary.configPath,
    hook_path: primary.hooksPath,
    notes,
  };
}

function inspectAntigravityInstall(home: string): AgentDoctorEntry | null {
  if (!isAntigravityDetected(home)) return null;
  const hookFiles = antigravityHookFiles({ homeDir: home });
  const problems = hookFiles.map(antigravityHookProblem).filter((problem) => problem !== null);
  const withoutMcp = antigravityFilesWithoutMcp({ homeDir: home });
  return {
    agent: "antigravity",
    detected: true,
    mcp: withoutMcp.length === 0,
    hooks: problems.length === 0,
    config_path: hookFiles[0]!,
    hook_path: hookFiles[0]!,
    notes: [...problems, ...withoutMcp.map((path) => `Recall MCP server not registered in ${path} — run \`recall setup\``)],
  };
}

function isHookGroupManagedBy(group: unknown, tag: string): boolean {
  if (!group || typeof group !== "object") return false;
  const hooks = (group as { hooks?: unknown[] }).hooks;
  if (!Array.isArray(hooks)) return false;
  return hooks.some(
    (hook) =>
      hook &&
      typeof hook === "object" &&
      typeof (hook as { command?: unknown }).command === "string" &&
      (hook as { command: string }).command.includes(tag),
  );
}
