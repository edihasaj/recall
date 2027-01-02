import { Command } from "commander";
import { runLocalSetup, runRecallSetup } from "../setup/local.js";
import { formatAgentName, formatSetupStep } from "./shared.js";

export function defaultRecallAppPath(platform = process.platform): string | undefined {
  return platform === "darwin" ? "/Applications/Recall.app" : undefined;
}

function collectAgents(value: string, previous: string[]) {
  return [...previous, value];
}

async function confirmSetupWrite(scope: string): Promise<boolean> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = await rl.question(`Update ${scope} agent config files for Recall? [y/N] `);
    return /^(y|yes)$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

export function registerSetupCommands(program: Command): void {
  const setupCmd = program
    .command("setup")
    .description("Setup Recall for local use");

  setupCmd
    .option("--app-path <path>", "Override Recall.app path", defaultRecallAppPath())
    .option("--hooks-only", "Install hooks only")
    .option("--mcp-only", "Install MCP wiring only")
    .option("--agent <agent>", "Restrict setup to a single agent (repeatable)", collectAgents, [])
    .option("--uninstall-hooks", "Remove Recall-managed hooks while leaving MCP configured")
    .option("--dry-run", "Show planned setup changes without writing")
    .option("--scope <scope>", "Hook config scope: global or project", "global")
    .option("--no-prompt-injection", "Opt out of per-prompt memory injection (writes RECALL_HOOK_INJECT_PROMPT=false inline into the agent hook command)")
    .option("--no-claude-md", "Skip installing the managed CLAUDE.md memory-override block for Claude Code (the block stops Claude's built-in auto-memory from racing Recall)")
    .option("--mcp-transport <transport>", "How Codex, Claude Code and Antigravity reach Recall: stdio (one process per chat) or http (the daemon's shared endpoint). Default: keep the current registration")
    .option("--daemon-port <port>", "Daemon port used by --mcp-transport http", process.env.RECALL_PORT ?? "7890")
    .option("--yes", "Skip confirmation prompt")
    .action(async (opts) => {
      if (opts.mcpTransport !== undefined && opts.mcpTransport !== "stdio" && opts.mcpTransport !== "http") {
        console.error("--mcp-transport must be stdio or http");
        process.exit(1);
      }
      if (!opts.yes && !opts.dryRun) {
        const confirmed = await confirmSetupWrite(opts.scope);
        if (!confirmed) {
          console.error("Aborted setup.");
          process.exit(1);
        }
      }

      const result = runRecallSetup({
        appPath: opts.appPath,
        mcpTransport: opts.mcpTransport,
        daemonPort: Number.parseInt(opts.daemonPort, 10),
        agent: opts.agent.length > 0 ? opts.agent : undefined,
        dryRun: opts.dryRun,
        hooksOnly: opts.hooksOnly,
        mcpOnly: opts.mcpOnly,
        scope: opts.scope,
        uninstallHooks: opts.uninstallHooks,
        promptInjection: opts.promptInjection,
        claudeMd: opts.claudeMd,
      });

      console.log(`Recall app: ${result.appPath}`);
      console.log(`Bundled node: ${result.runtimeNodePath}`);
      console.log(`Bundled CLI:  ${result.runtimeCliPath}`);
      console.log(`Bundled MCP:  ${result.runtimeMcpPath}`);
      console.log(`Scope:        ${result.scope}${result.dry_run ? " (dry-run)" : ""}`);
      console.log("");
      if (result.agents.length === 0) {
        console.log("No installed agents detected.");
        return;
      }
      for (const agent of result.agents) {
        console.log(`${formatAgentName(agent.agent)}:`);
        console.log(`  detected: ${agent.detected ? "yes" : "no"}`);
        console.log(`  mcp:      ${formatSetupStep(agent.mcp)}`);
        console.log(`  hooks:    ${formatSetupStep(agent.hooks)}`);
        if (agent.hook_config_path) {
          console.log(`  config:   ${agent.hook_config_path}`);
        }
        if (agent.claude_md) {
          console.log(`  CLAUDE.md: ${formatSetupStep(agent.claude_md)}`);
          if (agent.claude_md_path) {
            console.log(`  file:      ${agent.claude_md_path}`);
          }
        }
        if (agent.rules) {
          console.log(`  rules:    ${formatSetupStep(agent.rules)}`);
          if (agent.rules_path) {
            console.log(`  file:     ${agent.rules_path}`);
          }
        }
      }
    });

  setupCmd
    .command("local")
    .description("Configure local agent MCP + hooks against the installed Recall.app")
    .option("--app-path <path>", "Override Recall.app path", defaultRecallAppPath())
    .option("--codex-only", "Configure only Codex")
    .option("--claude-only", "Configure only Claude")
    .option("--no-prompt-injection", "Opt out of per-prompt memory injection (writes RECALL_HOOK_INJECT_PROMPT=false inline into the agent hook command)")
    .option("--no-claude-md", "Skip installing the managed CLAUDE.md memory-override block for Claude Code")
    .action((opts) => {
      const result = runLocalSetup({
        appPath: opts.appPath,
        codex: opts.claudeOnly ? false : true,
        claude: opts.codexOnly ? false : true,
        promptInjection: opts.promptInjection,
        claudeMd: opts.claudeMd,
      });

      console.log(`Recall app: ${result.appPath}`);
      console.log(`Bundled node: ${result.runtimeNodePath}`);
      console.log(`Bundled CLI:  ${result.runtimeCliPath}`);
      console.log(`Bundled MCP:  ${result.runtimeMcpPath}`);
      console.log("");
      console.log(`Codex MCP:    ${formatSetupStep(result.codex)}`);
      console.log(`Codex hooks:  ${formatSetupStep(result.codex_hooks)}`);
      console.log(`Claude MCP:   ${formatSetupStep(result.claude)}`);
      console.log(`Claude hooks: ${formatSetupStep(result.claude_hooks)}`);
      console.log(`Claude.md:    ${formatSetupStep(result.claude_md)}`);
    });

}
