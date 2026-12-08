import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveClaudeProfileConfigDirs } from "../agents/claude-profiles.js";
import { resolveCodexHookTargets } from "../agents/codex.js";
import { isHooklessAgent, resolveAdapter } from "../agents/index.js";
import type { AgentName } from "../agents/types.js";
import { hasCommand, resolveUserHomeDir } from "../agents/utils.js";
import { describeCodexTargets } from "./local-hooks.js";
import { tryRun } from "./local-runner.js";
import { ok, skipped } from "./local-types.js";
import type { CommandRunner, McpTransport, RuntimePaths, SetupScope, SetupStepResult } from "./local-types.js";

export function configureMcp(
  agent: AgentName,
  options: {
    cwd?: string;
    dryRun: boolean;
    paths: RuntimePaths;
    runner: CommandRunner;
    scope: SetupScope;
    mcpTransport?: McpTransport;
    mcpUrl: string;
  },
): SetupStepResult {
  // Copilot / opencode / Cursor / Windsurf register MCP by merging an entry
  // into their own JSON config — no CLI to shell out to.
  if (isHooklessAgent(agent)) {
    const adapter = resolveAdapter(agent);
    if (adapter.detect() !== "installed") {
      return skipped(`${agent} not detected`);
    }
    if (options.dryRun) {
      return ok(`would register Recall MCP server in ${adapter.configPath()}`);
    }
    const result = adapter.writeMcpFallback({
      nodePath: options.paths.runtimeNodePath,
      mcpPath: options.paths.runtimeMcpPath,
      scope: options.scope,
      cwd: options.cwd,
    });
    return { enabled: true, ok: result.ok, message: result.message };
  }

  if (agent === "gemini-cli" || agent === "qwen") {
    return skipped(`${agent} adapter is a reserved stub`);
  }

  if (agent === "codex") {
    if (!hasCommand("codex")) return skipped("codex not found on PATH");
    if (options.scope === "project") {
      return skipped("project-scoped Codex MCP not supported by Codex CLI");
    }
    const targets = resolveCodexHookTargets();
    if (options.dryRun) {
      return ok(describeCodexTargets("would configure global Codex MCP server", targets));
    }
    const transports = new Set<McpTransport>();
    for (const target of targets) {
      // `codex mcp add` writes to $CODEX_HOME/config.toml, so each profile needs
      // its own invocation — the CLI has no multi-home mode.
      const env = { ...process.env, CODEX_HOME: target.home };
      const transport = options.mcpTransport ?? registeredCodexTransport(target.configPath) ?? "stdio";
      transports.add(transport);
      tryRun(options.runner, "codex", ["mcp", "remove", "recall"], { env });
      options.runner(
        "codex",
        transport === "http"
          ? ["mcp", "add", "recall", "--url", options.mcpUrl]
          : ["mcp", "add", "recall", "--", options.paths.runtimeNodePath, options.paths.runtimeMcpPath],
        { env },
      );
    }
    return ok(describeCodexTargets(`configured global Codex MCP server (${[...transports].join(", ")})`, targets));
  }

  if (!hasCommand("claude")) return skipped("claude not found on PATH");
  const claudeScope = options.scope === "project" ? "project" : "user";
  // Named profiles (CLAUDE_CONFIG_DIR homes) keep their own .claude.json, so a
  // user-scope registration has to be repeated in each of them.
  const profileDirs = claudeScope === "user" ? resolveClaudeProfileConfigDirs() : [];
  const profileNote = profileDirs.length ? ` and ${profileDirs.length} named profile(s)` : "";
  if (options.dryRun) {
    return ok(`would configure ${claudeScope} Claude MCP server${profileNote}`);
  }
  const addArgs = (transport: McpTransport, scope: string) => transport === "http"
    ? ["mcp", "add", "--transport", "http", "-s", scope, "recall", options.mcpUrl]
    : ["mcp", "add", "-s", scope, "recall", options.paths.runtimeNodePath, options.paths.runtimeMcpPath];
  const transport = options.mcpTransport
    ?? (claudeScope === "user" ? registeredClaudeTransport() : undefined)
    ?? "stdio";
  // Target ~/.claude.json even when setup runs inside a profile session.
  const { CLAUDE_CONFIG_DIR: _inherited, ...defaultEnv } = process.env;
  tryRun(options.runner, "claude", ["mcp", "remove", "recall", "-s", claudeScope], { env: defaultEnv });
  options.runner("claude", addArgs(transport, claudeScope), { env: defaultEnv });
  const transports = new Set<McpTransport>([transport]);
  for (const configDir of profileDirs) {
    const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir };
    const profileTransport = options.mcpTransport ?? registeredClaudeTransport(configDir) ?? "stdio";
    transports.add(profileTransport);
    tryRun(options.runner, "claude", ["mcp", "remove", "recall", "-s", "user"], { env });
    options.runner("claude", addArgs(profileTransport, "user"), { env });
  }
  return ok(`configured ${claudeScope} Claude MCP server${profileNote} (${[...transports].join(", ")})`);
}

export function recallMcpUrl(port?: number): string {
  const resolved = port ?? Number.parseInt(process.env.RECALL_PORT ?? "7890", 10);
  return `http://127.0.0.1:${resolved}/mcp`;
}

/** The transport of an existing `[mcp_servers.recall]` block, so a re-run keeps the user's choice. */
export function registeredCodexTransport(configPath: string): McpTransport | undefined {
  let raw: string;
  try { raw = readFileSync(configPath, "utf8"); } catch { return undefined; }
  const start = raw.search(/^\[mcp_servers\.recall\]\s*$/m);
  if (start < 0) return undefined;
  const rest = raw.slice(start).split(/\r?\n/).slice(1);
  const end = rest.findIndex((line) => /^\s*\[/.test(line));
  const block = (end < 0 ? rest : rest.slice(0, end)).join("\n");
  if (/^\s*url\s*=/m.test(block)) return "http";
  if (/^\s*command\s*=/m.test(block)) return "stdio";
  return undefined;
}

/** The transport of the user-scope Claude Code `recall` server, read from ~/.claude.json. */
export function registeredClaudeTransport(homeDir = resolveUserHomeDir()): McpTransport | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(homeDir, ".claude.json"), "utf8")) as { mcpServers?: Record<string, { type?: string; url?: string; command?: string }> };
    const entry = parsed.mcpServers?.recall;
    if (!entry) return undefined;
    if (entry.type === "http" || (entry.url && !entry.command)) return "http";
    return "stdio";
  } catch { return undefined; }
}
