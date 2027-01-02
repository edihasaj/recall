import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  installClaudeCodeMemoryOverride,
  uninstallClaudeCodeMemoryOverride,
} from "../agents/claude-code.js";
import { isHooklessAgent, resolveAdapter } from "../agents/index.js";
import type { AgentName } from "../agents/types.js";
import { detectAgent, resolveHookConfigPath, resolveTargetAgents } from "./local-detect.js";
import { configureHooks } from "./local-hooks.js";
import { configureMcp, recallMcpUrl } from "./local-mcp.js";
import { defaultRunner } from "./local-runner.js";
import { ok, skipped } from "./local-types.js";
import type {
  AgentSetupResult,
  CommandRunner,
  LocalSetupOptions,
  LocalSetupResult,
  McpTransport,
  RecallSetupOptions,
  RecallSetupResult,
  SetupScope,
  SetupStepResult,
} from "./local-types.js";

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
          cwd: options.cwd,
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


export type {
  AgentSetupResult,
  LocalSetupOptions,
  LocalSetupResult,
  McpTransport,
  RecallSetupOptions,
  RecallSetupResult,
  SetupScope,
  SetupStepResult,
} from "./local-types.js";
export {
  CODEX_MCP_STARTUP_TIMEOUT_SEC,
  ensureCodexStartupTimeout,
  recallMcpUrl,
  registeredClaudeTransport,
  registeredCodexTransport,
} from "./local-mcp.js";
