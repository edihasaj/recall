import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  installClaudeCodeHooks,
  installClaudeCodeMemoryOverride,
  uninstallClaudeCodeHooks,
  uninstallClaudeCodeMemoryOverride,
} from "../agents/claude-code.js";
import { resolveClaudeProfileConfigDirs } from "../agents/claude-profiles.js";
import { installCodexHooks, resolveCodexHookTargets, uninstallCodexHooks } from "../agents/codex.js";
import { isHooklessAgent, listAgentNames, resolveAdapter } from "../agents/index.js";
import type { AgentName } from "../agents/types.js";
import { hasCommand, resolveUserHomeDir } from "../agents/utils.js";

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

type CommandRunner = (
  command: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv },
) => void;

export function resolveRuntimePaths(appPath?: string) {
  const override = process.env.RECALL_RUNTIME_DIR;
  if (override) {
    return {
      appPath: override,
      runtimeNodePath: join(override, "bin", "node"),
      runtimeCliPath: join(override, "dist", "cli.js"),
      runtimeMcpPath: join(override, "dist", "mcp.js"),
    };
  }
  // macOS bundled-app layout: /Applications/Recall.app/Contents/Resources/Runtime
  if (appPath || (process.platform === "darwin" && existsSync("/Applications/Recall.app"))) {
    const resolvedAppPath = appPath ?? "/Applications/Recall.app";
    const runtimeRoot = join(resolvedAppPath, "Contents", "Resources", "Runtime");
    return {
      appPath: resolvedAppPath,
      runtimeNodePath: join(runtimeRoot, "bin", "node"),
      runtimeCliPath: join(runtimeRoot, "dist", "cli.js"),
      runtimeMcpPath: join(runtimeRoot, "dist", "mcp.js"),
    };
  }

  // Plain npm/global install: use system node + dist next to this module.
  const distDir = dirname(fileURLToPath(import.meta.url));
  return {
    appPath: distDir,
    runtimeNodePath: process.execPath,
    runtimeCliPath: join(distDir, "cli.js"),
    runtimeMcpPath: join(distDir, "mcp.js"),
  };
}

export function runLocalSetup(opts: LocalSetupOptions = {}): LocalSetupResult {
  const targetCodex = opts.codex ?? true;
  const targetClaude = opts.claude ?? true;
  const result = runRecallSetup({
    appPath: opts.appPath,
    agent: [
      ...(targetCodex ? ["codex" as const] : []),
      ...(targetClaude ? ["claude-code" as const] : []),
    ],
    hooksOnly: false,
    mcpOnly: false,
    scope: "global",
    promptInjection: opts.promptInjection,
    claudeMd: opts.claudeMd,
  });

  const codex = result.agents.find((agent) => agent.agent === "codex");
  const claude = result.agents.find((agent) => agent.agent === "claude-code");

  return {
    appPath: result.appPath,
    runtimeNodePath: result.runtimeNodePath,
    runtimeCliPath: result.runtimeCliPath,
    runtimeMcpPath: result.runtimeMcpPath,
    codex: codex?.mcp ?? skipped("skipped"),
    claude: claude?.mcp ?? skipped("skipped"),
    codex_hooks: codex?.hooks ?? skipped("skipped"),
    claude_hooks: claude?.hooks ?? skipped("skipped"),
    claude_md: claude?.claude_md ?? skipped("skipped"),
  };
}

export function runRecallSetup(opts: RecallSetupOptions = {}): RecallSetupResult {
  const scope = opts.scope ?? "global";
  const dryRun = opts.dryRun ?? false;
  const hooksOnly = opts.hooksOnly ?? false;
  const mcpOnly = opts.mcpOnly ?? false;
  const uninstallHooks = opts.uninstallHooks ?? false;
  const runner = opts.runner ?? defaultRunner;
  const paths = resolveRuntimePaths(opts.appPath);

  if (!existsSync(paths.runtimeNodePath)) {
    throw new Error(`Node runtime not found at ${paths.runtimeNodePath}`);
  }
  if (!existsSync(paths.runtimeCliPath)) {
    throw new Error(`Recall CLI entry not found at ${paths.runtimeCliPath}`);
  }
  if (!existsSync(paths.runtimeMcpPath)) {
    throw new Error(`Recall MCP entry not found at ${paths.runtimeMcpPath}`);
  }

  const targetAgents = resolveTargetAgents(opts.agent);
  const cwd = resolve(opts.cwd ?? process.cwd());
  const claudeMdEnabled = opts.claudeMd ?? true;
  const agents = targetAgents.map((agent) =>
    setupAgent(agent, {
      cwd,
      dryRun,
      hooksOnly,
      mcpOnly,
      paths,
      runner,
      scope,
      uninstallHooks,
      promptInjection: opts.promptInjection,
      claudeMd: claudeMdEnabled,
      mcpTransport: opts.mcpTransport,
      mcpUrl: recallMcpUrl(opts.daemonPort),
    }),
  );

  return {
    ...paths,
    scope,
    dry_run: dryRun,
    hooks_only: hooksOnly,
    mcp_only: mcpOnly,
    uninstall_hooks: uninstallHooks,
    agents,
  };
}

function setupAgent(
  agent: AgentName,
  options: {
    cwd: string;
    dryRun: boolean;
    hooksOnly: boolean;
    mcpOnly: boolean;
    paths: ReturnType<typeof resolveRuntimePaths>;
    runner: CommandRunner;
    scope: SetupScope;
    uninstallHooks: boolean;
    promptInjection?: boolean;
    claudeMd?: boolean;
    mcpTransport?: McpTransport;
    mcpUrl: string;
  },
): AgentSetupResult {
  const detected = detectAgent(agent);
  // Hookless agents (Copilot, opencode, Cursor, Windsurf) have no lifecycle
  // hook API, so there is no hook config file to point at — their equivalent
  // of "hooks" is the managed rules block installed below.
  const hookless = isHooklessAgent(agent);
  const hookConfigPath = hookless
    ? null
    : resolveHookConfigPath(agent, options.scope, options.cwd);

  const mcp = options.hooksOnly
    ? skipped("hooks-only")
    : configureMcp(agent, options);
  const hooks = options.mcpOnly
    ? skipped("mcp-only")
    : hookless
      ? skipped(`${agent} exposes no hook API — memory routes through MCP + rules file`)
      : configureHooks(agent, {
          configPath: hookConfigPath!,
          dryRun: options.dryRun,
          paths: options.paths,
          scope: options.scope,
          uninstallHooks: options.uninstallHooks,
          promptInjection: options.promptInjection,
        });

  // Hookless agents only capture memory if their rules file tells them to, so
  // the managed block is the integration — not an optional extra.
  let rules: SetupStepResult | undefined;
  let rulesPath: string | null = null;
  if (hookless && !options.mcpOnly) {
    const adapter = resolveAdapter(agent);
    if (options.dryRun) {
      rules = ok(
        options.uninstallHooks
          ? "would remove Recall rules block"
          : "would install Recall rules block",
      );
    } else {
      const result = options.uninstallHooks
        ? adapter.uninstallRules!({ cwd: options.cwd })
        : adapter.installRules!({ cwd: options.cwd });
      rules = { enabled: true, ok: result.ok, message: result.message };
      rulesPath = result.config_path;
    }
  }

  // Claude Code only: install the managed CLAUDE.md memory-override block.
  // Skipped on mcp-only (it's a memory-routing concern, not an MCP concern),
  // and when the caller opts out via --no-claude-md.
  let claudeMd: SetupStepResult | undefined;
  let claudeMdPath: string | null = null;
  if (agent === "claude-code" && !options.mcpOnly && options.claudeMd !== false) {
    if (options.dryRun) {
      claudeMd = ok(
        options.uninstallHooks
          ? "would remove Recall block from CLAUDE.md"
          : "would install Recall block into CLAUDE.md",
      );
    } else {
      const result = options.uninstallHooks
        ? uninstallClaudeCodeMemoryOverride()
        : installClaudeCodeMemoryOverride();
      claudeMd = { enabled: true, ok: result.ok, message: result.message };
      claudeMdPath = result.config_path;
    }
  } else if (agent === "claude-code" && options.claudeMd === false) {
    claudeMd = skipped("--no-claude-md");
  }

  return {
    agent,
    detected,
    mcp,
    hooks,
    hook_config_path: options.mcpOnly ? null : hookConfigPath,
    claude_md: claudeMd,
    claude_md_path: claudeMdPath,
    rules,
    rules_path: rulesPath,
  };
}

function configureMcp(
  agent: AgentName,
  options: {
    cwd?: string;
    dryRun: boolean;
    paths: ReturnType<typeof resolveRuntimePaths>;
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

function configureHooks(
  agent: AgentName,
  options: {
    configPath: string;
    dryRun: boolean;
    paths: ReturnType<typeof resolveRuntimePaths>;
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
    const base = options.uninstallHooks
      ? `would remove hooks from ${options.configPath}`
      : `would install hooks into ${options.configPath}${options.promptInjection === false ? " (prompt injection opt-out)" : ""}`;
    return ok(agent === "codex" ? describeCodexTargets(base, codexTargets) : base);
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

function describeCodexTargets(message: string, targets: { home: string }[]): string {
  if (targets.length <= 1) return message;
  const names = targets.map((target) => basename(target.home)).join(", ");
  return `${message} across ${targets.length} Codex homes (${names})`;
}

function resolveTargetAgents(target?: AgentName[]): AgentName[] {
  if (target && target.length > 0) {
    return [...new Set(target)];
  }

  return listAgentNames().filter((agent) => detectAgent(agent));
}

function detectAgent(agent: AgentName): boolean {
  if (agent === "codex") {
    return hasCommand("codex") || existsSync(join(resolveUserHomeDir(), ".codex", "config.toml"));
  }
  if (agent === "claude-code") {
    return hasCommand("claude") || existsSync(join(resolveUserHomeDir(), ".claude", "settings.json"));
  }
  return resolveAdapter(agent).detect() === "installed";
}

function resolveHookConfigPath(agent: AgentName, scope: SetupScope, cwd: string): string {
  if (scope === "project") {
    return agent === "codex"
      ? join(cwd, ".codex", "config.toml")
      : join(cwd, ".claude", "settings.json");
  }

  return agent === "codex"
    ? join(resolveUserHomeDir(), ".codex", "config.toml")
    : join(resolveUserHomeDir(), ".claude", "settings.json");
}

function defaultRunner(command: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) {
  execFileSync(command, args, { ...stdioOpts(), ...(options?.env ? { env: options.env } : {}) });
}

function tryRun(
  runner: CommandRunner,
  command: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv },
) {
  try {
    runner(command, args, options);
  } catch {
    return;
  }
}

function stdioOpts() {
  return {
    stdio: "ignore" as const,
  };
}

function ok(message: string): SetupStepResult {
  return { enabled: true, ok: true, message };
}

function skipped(message: string): SetupStepResult {
  return { enabled: false, ok: false, message };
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
