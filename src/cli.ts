// Sentry error reporting first (no-op unless SENTRY_DSN is set).
import "./observability/instrument.js";
import { setCloudQueryBackgroundEnabled } from "./cloud/query-lookup.js";
import { Command } from "commander";
import { registerHarness2Commands } from "./cli/harness2.js";
import { registerCloudQueryCommands } from "./cli/cloud-query.js";
import { resolve } from "node:path";
import { writeFileSync, readFileSync, existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { initDb, getDbPath, resetDb } from "./db/client.js";
import { runUmpServer } from "./ump/serve.js";
import {
  listMemories,
  listRepos,
  getMemory,
  confirmMemory,
  rejectMemory,
  queryMemories,
  recordFeedback,
} from "./models/memory.js";
import { scanAndStore } from "./scanner/repo.js";
import { compileContext, compileContextHybrid } from "./compiler/context.js";
import { processCorrection, processReviewFeedback } from "./capture/correction.js";
import { exportClaude, exportCodex, exportMarkdown } from "./adapters/markdown.js";
import { writeRepoContextArtifact } from "./artifacts/context.js";
import { inferRepoSlugFromPath } from "./repo/discovery.js";
import { sync, createTeam, joinTeam } from "./sync/client.js";
import { computeMetrics, formatMetricsReport, startEvalSession, endEvalSession } from "./eval/harness.js";
import {
  formatRetrievalEvalReport,
  formatValueRetrievalEvalReport,
  loadRetrievalEvalFile,
  runRetrievalEval,
  runValueRetrievalEval,
  summarizeValueRetrievalEval,
} from "./eval/retrieval.js";
import {
  bootstrapEmbeddings,
  ensureEmbeddingProviderReady,
  getEmbeddingModelInfo,
  hybridSearch,
  loadEmbeddingConfigFromEnv,
  rebuildEmbeddingIndex,
  verifyEmbeddings,
} from "./embeddings/embeddings.js";
import { recordSignal, getSignalStats } from "./feedback/implicit.js";
import { inferScope, analyzeScopePatterns } from "./capture/scope.js";
import { createPolicy, listPolicies, togglePolicy, deletePolicy, evaluatePolicy, requestApproval, resolveApproval, listPendingApprovals } from "./policy/engine.js";
import { computeHealthScore, computeAllHealthScores, formatHealthReport } from "./health/scoring.js";
import { detectContradictions, resolveContradiction, autoResolveContradictions, listContradictions } from "./contradictions/detector.js";
import { pruneMemories, formatPruneReport } from "./pruning/pruner.js";
import { restoreUnmeasuredCandidates, formatRestoreReport } from "./pruning/restore.js";
import { unregisterStrayApps } from "./doctor/app-registrations.js";
import { getAuditTrail, getRecentAudit, formatAuditTrail, recordAudit, rollbackMemory } from "./audit/trail.js";
import { getRepoQualityProfile } from "./repo/quality.js";
import { computeReliabilityReport, formatReliabilityReport } from "./reliability/report.js";
import { runReliabilityCanary } from "./reliability/canary.js";
import { runReliabilityProbe } from "./reliability/probe.js";
import { createActivityEvent, listActivityEvents, listActivitySessions } from "./models/activity.js";
import { runLocalSetup } from "./setup/local.js";
import { runRecallSetup } from "./setup/local.js";
import type { SyncConfig, EmbeddingConfig } from "./types.js";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { listHistorySnippets } from "./history/snippets.js";
import { searchHistorySnippets } from "./history/retrieval.js";
import { formatDoctorReport, getDoctorReport } from "./doctor/report.js";
import { ensureDailyBackup, listBackups, restoreBackup } from "./backups/snapshot.js";
import { getHookCallStats } from "./hooks/calls.js";
import {
  purgeLocalData,
  type LocalDataPurgeResult,
} from "./data/purge.js";
import {
  defaultServiceLabel,
  getServiceInfo,
  installService,
  startService,
  stopService,
  uninstallService,
} from "./daemon/service.js";
import {
  dispatchCodexNotify,
  executeAssistantCompletionHook,
  executePromptHook,
  executeSessionEndHook,
  executeSessionStartHook,
  executeToolHook,
  formatInjectionContext,
  formatMaintenanceBacklogContext,
  formatPendingConfirmationsContext,
  parseInteger,
  parseRecentToolCallsOption,
  readClaudeCodePromptInputFromStdin,
  readClaudeCodeSessionEndInputFromStdin,
  readClaudeCodeSessionStartInputFromStdin,
  readClaudeCodeToolInputFromStdin,
  readCodexPromptInputFromStdin,
  readCodexSessionEndInputFromStdin,
  readCodexSessionStartInputFromStdin,
  readCodexToolInputFromStdin,
} from "./cli/hook.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json");

const program = new Command();

export function defaultRecallAppPath(platform = process.platform): string | undefined {
  return platform === "darwin" ? "/Applications/Recall.app" : undefined;
}

program
  .name("recall")
  .description("Cross-tool coding memory and instruction compiler")
  .version(pkg.version);

registerHarness2Commands(program);
registerCloudQueryCommands(program);

// --- init ---

program
  .command("init")
  .description("Initialize Recall database")
  .action(() => {
    initDb();
    console.log("Recall initialized. Database ready.");
  });

program
  .command("doctor")
  .description("Show local Recall runtime, DB, embedding, and agent-install health")
  .option("--json", "Emit raw JSON report")
  .option("--fix", "Install missing hooks/MCP for detected agents")
  .action(async (opts) => {
    const report = getDoctorReport();
    if (opts.fix) {
      const detectedAgents = report.agents
        .filter((a) => {
          if (!a.detected) return false;
          if (!a.mcp || !a.hooks) return true;
          // Claude Code: also fix if the CLAUDE.md memory-override block is
          // missing or stale, even when hooks + MCP are already wired.
          if (a.agent === "claude-code" && a.claude_md && a.claude_md !== "current") return true;
          return false;
        })
        .map((a) => a.agent);
      // Stray LaunchServices registrations: every local build or trashed
      // bundle macOS still offers as an installed Recall. Unregistering only
      // edits the LaunchServices database, never the files.
      const strays = report.app_registrations.stray_paths;
      if (strays.length > 0) {
        const cleared = unregisterStrayApps(strays);
        report.app_registrations.stray_paths = cleared.failed;
        if (!opts.json) {
          console.log(`Unregistered ${cleared.unregistered.length} stray Recall.app bundle(s).`);
          for (const path of cleared.failed) {
            console.log(`  could not unregister: ${path}`);
          }
        }
      }

      if (detectedAgents.length === 0 && strays.length === 0) {
        if (!opts.json) console.log("Nothing to fix — all detected agents are wired.");
      } else if (detectedAgents.length > 0) {
        const fixResult = runRecallSetup({
          agent: detectedAgents,
        });
        if (!opts.json) {
          console.log(`Applied fix for: ${detectedAgents.join(", ")}`);
          for (const agent of fixResult.agents) {
            console.log(`${formatAgentName(agent.agent)} MCP:   ${formatSetupStep(agent.mcp)}`);
            console.log(`${formatAgentName(agent.agent)} hooks: ${formatSetupStep(agent.hooks)}`);
            if (agent.claude_md) {
              console.log(`${formatAgentName(agent.agent)} CLAUDE.md: ${formatSetupStep(agent.claude_md)}`);
            }
          }
          console.log("");
        }
      }
    }

    const finalReport = opts.fix ? getDoctorReport() : report;
    const codexEntry = finalReport.agents.find((agent) => agent.agent === "codex" && agent.detected);
    if (codexEntry) {
      const { inspectCodexTrust } = await import("./doctor/codex-trust.js");
      codexEntry.hook_trust = await inspectCodexTrust();
    }
    if (opts.json) {
      console.log(JSON.stringify(finalReport, null, 2));
      return;
    }
    console.log(formatDoctorReport(finalReport));
  });

const dbCmd = program
  .command("db")
  .description("Manage the local Recall database");

dbCmd
  .command("reset")
  .description("Reset the local Recall database and reinitialize the clean schema")
  .option("--yes", "Confirm destructive reset")
  .option("--yes-i-know", "Confirm destructive reset")
  .option("--purge-models", "Also remove the local embedding model cache")
  .action((opts) => {
    if (!opts.yes && !opts.yesIKnow) {
      console.error("Refusing to reset without --yes or --yes-i-know.");
      process.exit(1);
    }

    const dbPath = getDbPath();
    resetDb(dbPath, { purgeModels: opts.purgeModels });
    initDb(dbPath);
    console.log(`Reset ${dbPath}`);
    if (opts.purgeModels) {
      console.log("Purged local embedding model cache.");
    }
  });

dbCmd
  .command("backup")
  .description("Create a dated snapshot of the local database (idempotent per day)")
  .option("--retention <n>", "Number of snapshots to retain", (v) => Number.parseInt(v, 10))
  .action((opts) => {
    initDb();
    const result = ensureDailyBackup({
      retention: Number.isFinite(opts.retention) ? opts.retention : undefined,
    });
    if (result.created) console.log(`Created ${result.created}`);
    else console.log("Today's backup already exists.");
    console.log(`Retained: ${result.retained.length}`);
    for (const p of result.retained) console.log(`  ${p}`);
    if (result.removed.length) {
      console.log(`Removed: ${result.removed.length}`);
      for (const p of result.removed) console.log(`  ${p}`);
    }
  });

dbCmd
  .command("backups")
  .description("List available database snapshots")
  .action(() => {
    const backups = listBackups();
    if (backups.length === 0) {
      console.log("No backups yet.");
      return;
    }
    let total = 0;
    for (const b of backups) {
      const mb = (b.size_bytes / 1024 / 1024).toFixed(2);
      total += b.size_bytes;
      const tag = b.kind === "one_off" ? " [one-off]" : b.kind === "install" ? " [install]" : "";
      console.log(`${b.date}  ${mb} MB  ${b.path}${tag}`);
    }
    console.log(`\nTotal: ${(total / 1024 / 1024 / 1024).toFixed(2)} GB across ${backups.length} snapshot(s)`);
  });

dbCmd
  .command("restore <date>")
  .description("Restore the local database from a dated snapshot (YYYY-MM-DD)")
  .option("--yes", "Confirm overwrite")
  .action((date: string, opts) => {
    if (!opts.yes) {
      console.error("Refusing to restore without --yes.");
      process.exit(1);
    }
    const result = restoreBackup(date);
    if (!result.restored) {
      console.error(`No backup found at ${result.from}`);
      process.exit(1);
    }
    console.log(`Restored ${result.from} -> ${result.to}`);
  });

const dataCmd = program
  .command("data")
  .description("Manage all local Recall data");

dataCmd
  .command("purge")
  .description("Permanently erase local Recall data, credentials, exports, and integrations")
  .option("--dry-run", "Show what would be erased without changing anything")
  .option("--yes", "Confirm permanent erasure without an interactive prompt")
  .option("--json", "Emit a stable JSON result")
  .option("--keep-integrations", "Keep daemon, hooks, rules, and MCP registrations")
  .option("--data-dir <dir>", "Override the Recall data directory")
  .action(async (opts) => {
    if (!opts.dryRun && !opts.yes) {
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        console.error("Refusing to purge without --yes in non-interactive mode.");
        process.exitCode = 2;
        return;
      }
      const confirmed = await confirmLocalDataPurge();
      if (!confirmed) {
        console.error("Aborted local data purge.");
        process.exitCode = 1;
        return;
      }
    }

    const result = purgeLocalData({
      dataDir: opts.dataDir,
      dryRun: opts.dryRun,
      keepIntegrations: opts.keepIntegrations,
    });
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printLocalDataPurgeResult(result);
    }
    if (result.failures > 0) process.exitCode = 1;
  });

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
  .option("--mcp-transport <transport>", "How Codex and Claude Code reach Recall: stdio (one process per chat) or http (the daemon's shared endpoint). Default: keep the current registration")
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

// --- hook ---

const hookCmd = program
  .command("hook")
  .description("Run lifecycle hook handlers for agent integrations");

// Self-healing wrapper: lifecycle hooks must never break the host agent.
// Failures are appended to ~/.recall/logs/hook-errors.log and the process
// exits 0 silently so Claude Code / Codex don't surface a non-blocking error
// during transient daemon restarts, schema upgrades, or first-run init.
function safeHookAction<Args extends unknown[], R>(
  event: string,
  action: (...args: Args) => Promise<R>,
): (...args: Args) => Promise<R | void> {
  return async (...args: Args) => {
    try {
      return await action(...args);
    } catch (error) {
      let logPath = "~/.recall/logs/hook-errors.log";
      try {
        const { appendFileSync, mkdirSync, statSync, renameSync, rmSync } = await import("node:fs");
        const { homedir } = await import("node:os");
        const dir = join(homedir(), ".recall", "logs");
        mkdirSync(dir, { recursive: true });
        logPath = join(dir, "hook-errors.log");
        try {
          const maxBytes = parseInt(process.env.RECALL_HOOK_LOG_MAX_BYTES ?? String(1024 * 1024), 10);
          if (maxBytes > 0 && statSync(logPath).size >= maxBytes) {
            const rotated = `${logPath}.1`;
            try { rmSync(rotated, { force: true }); } catch {}
            renameSync(logPath, rotated);
          }
        } catch {
          // file missing is fine
        }
        const message = error instanceof Error
          ? error.stack ?? error.message
          : String(error);
        appendFileSync(
          logPath,
          `${new Date().toISOString()} ${event} ${message}\n`,
        );
      } catch {
        // Logging best-effort only — never throw from the safety net.
      }
      // Single-line heads-up so the host TUI doesn't get flooded by stack
      // traces if it surfaces stderr. Full detail lives in the log file.
      process.stderr.write(
        `Recall: ${event} hook hit a snag — see ${logPath}\n`,
      );
      process.exit(0);
    }
  };
}

hookCmd
  .command("prompt")
  .description("Record a submitted prompt")
  .option("--text <text>", "Prompt text")
  .option("--repo <repo>", "Repository slug")
  .option("--repo-path <path>", "Repository path")
  .option("--session <id>", "Session ID")
  .option("--path <path>", "File path context")
  .option("--agent <agent>", "Agent name")
  .option("--prev-assistant <text>", "Previous assistant turn")
  .option("--recent-tools <json>", "Recent tool calls as a JSON array")
  .option("--claude-code-stdin", "Read Claude Code hook JSON from stdin")
  .option("--codex-stdin", "Read Codex hook JSON from stdin")
  .action(safeHookAction("prompt", async (opts) => {
    const stdinAgent = opts.claudeCodeStdin ? "claude-code" : opts.codexStdin ? "codex" : null;
    const input = stdinAgent === "claude-code"
      ? await readClaudeCodePromptInputFromStdin()
      : stdinAgent === "codex"
        ? await readCodexPromptInputFromStdin()
        : {
            text: opts.text,
            repo: opts.repo,
            repo_path: opts.repoPath,
            session_id: opts.session,
            path: opts.path,
            agent: opts.agent,
            prev_assistant_turn: opts.prevAssistant,
            recent_tool_calls: parseRecentToolCallsOption(opts.recentTools),
          };
    const result = await executePromptHook(input);
    if (stdinAgent && result.injection) {
      const output = {
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: formatInjectionContext(result.injection),
        },
      };
      process.stdout.write(`${JSON.stringify(output)}\n`);
    }
  }));

hookCmd
  .command("tool")
  .description("Record a completed tool invocation")
  .option("--name <name>", "Tool name")
  .option("--exit <code>", "Tool exit code")
  .option("--repo <repo>", "Repository slug")
  .option("--repo-path <path>", "Repository path")
  .option("--session <id>", "Session ID")
  .option("--path <path>", "File path context")
  .option("--agent <agent>", "Agent name")
  .option("--input-summary <text>", "Tool input summary")
  .option("--claude-code-stdin", "Read Claude Code hook JSON from stdin")
  .option("--codex-stdin", "Read Codex hook JSON from stdin")
  .action(safeHookAction("tool", async (opts) => {
    const input = opts.claudeCodeStdin
      ? await readClaudeCodeToolInputFromStdin()
      : opts.codexStdin
        ? await readCodexToolInputFromStdin()
        : {
            name: opts.name,
            exit_code: parseInteger(opts.exit, "exit"),
            repo: opts.repo,
            repo_path: opts.repoPath,
            session_id: opts.session,
            path: opts.path,
            agent: opts.agent,
            input_summary: opts.inputSummary,
          };
    await executeToolHook(input);
  }));

hookCmd
  .command("assistant")
  .description("Record assistant completion text and infer which injected memories were used")
  .option("--text <text>", "Assistant completion text; reads stdin if omitted")
  .option("--repo <repo>", "Repository slug")
  .option("--repo-path <path>", "Repository path")
  .option("--session <id>", "Session ID")
  .option("--path <path>", "File path context")
  .option("--agent <agent>", "Agent name")
  .option("--memory <id>", "Explicit injected memory ID used by the completion", collectMemoryIds, [] as string[])
  .action(safeHookAction("assistant", async (opts) => {
    const stdinText = opts.text ? null : await readStdinText();
    const text = opts.text ?? stdinText;
    if (!text) throw new Error("text is required (pass --text or pipe completion text on stdin)");
    const memoryIds = opts.memory.length > 0
      ? resolveMemoryIdPrefixes(opts.memory)
      : [];
    await executeAssistantCompletionHook({
      text,
      repo: opts.repo,
      repo_path: opts.repoPath,
      session_id: opts.session,
      path: opts.path,
      agent: opts.agent,
      memory_ids: memoryIds,
    });
  }));

hookCmd
  .command("session-start")
  .description("Record session start")
  .option("--session <id>", "Session ID")
  .option("--agent <agent>", "Agent name")
  .option("--repo <repo>", "Repository slug")
  .option("--repo-path <path>", "Repository path")
  .option("--path <path>", "File path context")
  .option("--claude-code-stdin", "Read Claude Code hook JSON from stdin")
  .option("--codex-stdin", "Read Codex hook JSON from stdin")
  .action(safeHookAction("session-start", async (opts) => {
    const stdinAgent = opts.claudeCodeStdin ? "claude-code" : opts.codexStdin ? "codex" : null;
    const input = stdinAgent === "claude-code"
      ? await readClaudeCodeSessionStartInputFromStdin()
      : stdinAgent === "codex"
        ? await readCodexSessionStartInputFromStdin()
        : {
            session_id: opts.session,
            agent: opts.agent,
            repo: opts.repo,
            repo_path: opts.repoPath,
            path: opts.path,
          };
    const result = await executeSessionStartHook(input);
    if (stdinAgent) {
      const parts: string[] = [];
      if (result.injection) parts.push(formatInjectionContext(result.injection));
      if (result.maintenance_backlog) {
        parts.push(formatMaintenanceBacklogContext(result.maintenance_backlog));
      }
      if (result.pending_confirmations) {
        parts.push(formatPendingConfirmationsContext(result.pending_confirmations));
      }
      if (parts.length > 0) {
        const output = {
          hookSpecificOutput: {
            hookEventName: "SessionStart",
            additionalContext: parts.join("\n\n"),
          },
        };
        process.stdout.write(`${JSON.stringify(output)}\n`);
      }
    }
  }));

hookCmd
  .command("session-end")
  .description("Record session end")
  .option("--session <id>", "Session ID")
  .option("--repo <repo>", "Repository slug")
  .option("--repo-path <path>", "Repository path")
  .option("--path <path>", "File path context")
  .option("--agent <agent>", "Agent name")
  .option("--turn-count <count>", "Turn count")
  .option("--assistant-text <text>", "Last assistant completion text for value-use inference")
  .option("--claude-code-stdin", "Read Claude Code hook JSON from stdin")
  .option("--codex-stdin", "Read Codex hook JSON from stdin")
  .action(safeHookAction("session-end", async (opts) => {
    const input = opts.claudeCodeStdin
      ? await readClaudeCodeSessionEndInputFromStdin()
      : opts.codexStdin
        ? await readCodexSessionEndInputFromStdin()
        : {
            session_id: opts.session,
            repo: opts.repo,
            repo_path: opts.repoPath,
            path: opts.path,
            agent: opts.agent,
            turn_count: opts.turnCount ? parseInteger(opts.turnCount, "turn-count") : undefined,
            last_assistant_turn: opts.assistantText,
          };
    await executeSessionEndHook(input);
  }));

hookCmd
  .command("codex-notify")
  .description("Bridge a Codex notify payload into Recall hook handlers")
  .argument("[payload]", "Codex notify payload JSON")
  .action(safeHookAction("codex-notify", async (payload?: string) => {
    await dispatchCodexNotify(payload);
  }));

hookCmd
  .command("stats")
  .description("Inspect local hook call telemetry")
  .option("--agent <agent>", "Filter by agent")
  .option("--event <event>", "Filter by event")
  .option("--limit <n>", "Limit rows")
  .option("--json", "Emit raw JSON")
  .action((opts) => {
    const db = initDb();
    const stats = getHookCallStats(db, {
      agent: opts.agent,
      event: opts.event,
      limit: opts.limit ? parseInt(opts.limit, 10) : undefined,
    });

    if (opts.json) {
      console.log(JSON.stringify(stats, null, 2));
      return;
    }

    if (stats.length === 0) {
      console.log("No hook calls recorded.");
      return;
    }

    for (const row of stats) {
      console.log(
        `${row.agent.padEnd(12)} ${row.event.padEnd(16)} total=${row.total_calls} ok=${row.ok_calls} err=${row.error_calls} avg=${row.avg_duration_ms.toFixed(1)}ms max=${row.max_duration_ms}ms last=${row.last_called_at}`,
      );
    }
  });

// --- ump (Universal Memory Protocol provider) ---

program
  .command("ump")
  .description("Serve the Universal Memory Protocol (UMP) over Recall's engine")
  .option("--http <port>", "Serve the UMP HTTP binding on this port")
  .option("--stdio", "Serve the UMP MCP binding over stdio (default)")
  .option("--smart", "Route writes through Recall's capture/judgement pipeline")
  .action(async (opts) => {
    setCloudQueryBackgroundEnabled(true);
    await runUmpServer({
      http: opts.http ? parseInt(opts.http, 10) : undefined,
      stdio: opts.stdio,
      smart: opts.smart,
    });
  });

// --- scan ---

program
  .command("scan")
  .description("Scan a repository and bootstrap memories")
  .argument("[path]", "Repository path", ".")
  .option("-s, --session <id>", "Session ID")
  .action((path: string, opts) => {
    const db = initDb();
    const repoPath = resolve(path);
    const ids = scanAndStore(db, repoPath);
    const artifact = writeRepoContextArtifact(db, {
      repo: inferRepoSlugFromPath(repoPath),
      repo_path: repoPath,
    });
    const scanned = ids
      .map((id) => getMemory(db, id))
      .filter((mem) => mem != null);
    const activeCount = scanned.filter((mem) => mem.status === "active").length;
    const candidateCount = scanned.filter((mem) => mem.status === "candidate").length;
    console.log("Scanned repo:", { path: repoPath });
    console.log(`Created ${ids.length} memories (${activeCount} active, ${candidateCount} candidate).`);
    if (artifact.output_path) {
      console.log("Updated context artifact:", { path: artifact.output_path });
    }
    createActivityEvent(db, {
      session_id: opts.session ?? null,
      repo: scanned[0]?.repo ?? null,
      source: "cli",
      event_type: "scan",
      memory_ids: ids,
      request: { repo_path: repoPath },
      result: { created: ids.length, active: activeCount, candidate: candidateCount },
    });

    if (ids.length > 0) {
      console.log("\nMemories:");
      for (const id of ids) {
        const mem = getMemory(db, id);
        if (mem) {
          console.log(
            `  [${mem.status}] (${mem.confidence.toFixed(2)}) ${mem.type}: ${mem.text}`,
          );
        }
      }
      console.log(
        "\nUse `recall confirm <id>` to promote candidates, or `recall reject <id>` to discard.",
      );
    }
  });

// --- list ---

program
  .command("repos")
  .description("List repositories known to Recall")
  .action(() => {
    const db = initDb();
    const repos = listRepos(db);
    if (repos.length === 0) {
      console.log("No repositories found.");
      return;
    }
    for (const repo of repos) {
      console.log(repo);
    }
    console.log(`\n${repos.length} repos total.`);
  });

program
  .command("list")
  .description("List memories")
  .option("-r, --repo <repo>", "Filter by repository")
  .option(
    "-s, --status <status>",
    "Filter by status (transient|candidate|active|rejected)",
  )
  .option("-t, --type <type>", "Filter by type")
  .option("-n, --limit <n>", "Limit results")
  .option("--offset <n>", "Skip first N results", "0")
  .action((opts) => {
    const db = initDb();
    const items = queryMemories(db, {
      repo: opts.repo,
      status: opts.status,
      type: opts.type,
      limit: opts.limit ? parseInt(opts.limit, 10) : undefined,
      offset: opts.offset ? parseInt(opts.offset, 10) : undefined,
    });

    if (items.length === 0) {
      console.log("No memories found.");
      return;
    }

    for (const m of items) {
      const prefix = m.id.slice(0, 8);
      console.log(
        `${prefix}  [${m.status.padEnd(9)}] (${m.confidence.toFixed(2)}) ${m.type.padEnd(14)} ${m.text}`,
      );
    }
    console.log(`\n${items.length} memories total.`);
  });

// --- show ---

program
  .command("show")
  .description("Show memory details")
  .argument("<id>", "Memory ID (full or prefix)")
  .action((idPrefix: string) => {
    const db = initDb();
    const mem = findByPrefix(db, idPrefix);
    if (!mem) {
      console.error(`Memory not found: ${idPrefix}`);
      process.exit(1);
    }
    console.log(JSON.stringify(mem, null, 2));
  });

// --- confirm ---

program
  .command("confirm")
  .description("Confirm a memory (promote to active)")
  .argument("<id>", "Memory ID (full or prefix)")
  .action((idPrefix: string) => {
    const db = initDb();
    const mem = findByPrefix(db, idPrefix);
    if (!mem) {
      console.error(`Memory not found: ${idPrefix}`);
      process.exit(1);
    }
    const ok = confirmMemory(db, mem.id);
    if (ok) {
      console.log(`Confirmed: ${mem.id.slice(0, 8)} → active`);
    } else {
      console.error("Could not confirm (may be rejected).");
    }
  });

// --- reject ---

program
  .command("reject")
  .description("Reject a memory (never inject again)")
  .argument("<id>", "Memory ID (full or prefix)")
  .action((idPrefix: string) => {
    const db = initDb();
    const mem = findByPrefix(db, idPrefix);
    if (!mem) {
      console.error(`Memory not found: ${idPrefix}`);
      process.exit(1);
    }
    const before = JSON.stringify(mem);
    rejectMemory(db, mem.id, "cli");
    const after = getMemory(db, mem.id);
    recordAudit(
      db,
      mem.id,
      "rejected",
      "cli",
      "manual reject",
      before,
      after ? JSON.stringify(after) : null,
    );
    console.log(`Rejected: ${mem.id.slice(0, 8)}`);
  });

// --- compile ---

program
  .command("compile")
  .description("Compile active memories into injection pack")
  .requiredOption("-r, --repo <repo>", "Repository name")
  .option("-p, --path <path>", "File path for scoping")
  .option("-q, --query <text>", "Optional query text for hybrid reranking")
  .option("--include-candidates", "Allow strong candidate memories into hybrid ranking")
  .option("-s, --session <id>", "Session ID")
  .option("--threshold <n>", "Confidence threshold (default: dynamic from quality profile)")
  .action(async (opts) => {
    const db = initDb();
    const result = opts.query || opts.includeCandidates
      ? await compileContextHybrid(db, {
          repo: opts.repo,
          path: opts.path,
          session_id: opts.session,
          query_text: opts.query,
          config: {
            ...(opts.threshold ? { confidence_threshold: parseFloat(opts.threshold) } : {}),
            ...(opts.includeCandidates ? { include_candidates: true } : {}),
          },
        })
      : compileContext(db, {
          repo: opts.repo,
          path: opts.path,
          session_id: opts.session,
          config: opts.threshold ? { confidence_threshold: parseFloat(opts.threshold) } : {},
        });
    createActivityEvent(db, {
      session_id: opts.session ?? null,
      repo: opts.repo,
      path: opts.path ?? null,
      source: "cli",
      event_type: "compile",
      memory_ids: result.memories_included,
      request: {
        threshold: opts.threshold ? parseFloat(opts.threshold) : null,
        query_text: opts.query ?? null,
        include_candidates: opts.includeCandidates ?? false,
      },
      result: {
        included: result.memories_included,
        dropped: result.memories_dropped,
        history_included: result.history_included,
        token_estimate: result.token_estimate,
      },
    });

    if (!result.text) {
      console.log("No context above threshold. Nothing to inject.");
      return;
    }

    console.log(result.text);
    console.log(`---`);
    console.log(
      `${result.memories_included.length} memories included, ${result.history_included.length} history snippets included, ${result.memories_dropped.length} dropped, ~${result.token_estimate} tokens`,
    );
  });

// --- correct ---

program
  .command("correct")
  .description("Report a correction to learn from")
  .argument("<text>", "Correction text")
  .option("-r, --repo <repo>", "Repository name")
  .option("-p, --path <path>", "File path context")
  .option("-s, --session <id>", "Session ID", "cli")
  .action(async (text: string, opts) => {
    const db = initDb();
    const { ids, pendingTaskId, blockedByRejectedExemplar } = await processCorrection(db, text, {
      sessionId: opts.session,
      repo: opts.repo,
      path: opts.path,
      force_semantic_capture: true,
    });
    createActivityEvent(db, {
      session_id: opts.session,
      repo: opts.repo ?? null,
      path: opts.path ?? null,
      source: "cli",
      event_type: "correction",
      memory_ids: ids,
      request: { text },
      result: {
        created: ids,
        pending_task_id: pendingTaskId ?? null,
        blocked_by_rejected_exemplar: blockedByRejectedExemplar ?? 0,
      },
    });

    if (ids.length === 0) {
      if (blockedByRejectedExemplar) {
        console.log(
          `Not captured: this closely matches ${blockedByRejectedExemplar} memory/memories you previously rejected.`,
        );
        console.log(
          'Re-word it away from the rejected phrasing, or review them with `recall list --status rejected`.',
        );
        return;
      }
      if (pendingTaskId) {
        console.log(`Enqueued for LLM extraction (task ${pendingTaskId.slice(0, 16)}).`);
        console.log("The candidate memory will appear once the dispatcher processes the prompt.");
        return;
      }
      console.log("No correction pattern detected.");
      console.log(
        'Try: "don\'t use X, use Y", "always do Z", "let\'s use editorconfig defaults", or "review said to use W"',
      );
      return;
    }

    console.log(`Created ${ids.length} candidate(s):`);
    for (const id of ids) {
      const mem = getMemory(db, id);
      if (mem)
        console.log(`  ${id.slice(0, 8)}: ${mem.text}`);
    }
  });

// --- review ---

program
  .command("review")
  .description("Report review feedback")
  .argument("<feedback>", "Review feedback text")
  .option("-r, --repo <repo>", "Repository name")
  .option("-p, --path <path>", "File path context")
  .option("-s, --session <id>", "Session ID", "cli-review")
  .option("--reviewer <name>", "Reviewer name")
  .action(async (feedback: string, opts) => {
    const db = initDb();
    const ids = await processReviewFeedback(db, feedback, {
      sessionId: opts.session,
      repo: opts.repo,
      path: opts.path,
      reviewer: opts.reviewer,
    });
    createActivityEvent(db, {
      session_id: opts.session,
      repo: opts.repo ?? null,
      path: opts.path ?? null,
      source: "cli",
      event_type: "review",
      memory_ids: ids,
      request: { feedback, reviewer: opts.reviewer ?? null },
      result: { created: ids },
    });

    console.log(`Created ${ids.length} candidate(s) from review feedback.`);
    for (const id of ids) {
      const mem = getMemory(db, id);
      if (mem) console.log(`  ${id.slice(0, 8)}: ${mem.text}`);
    }
  });

// --- export ---

program
  .command("export")
  .description("Export memories as markdown instruction files")
  .requiredOption("-r, --repo <repo>", "Repository name")
  .option(
    "-f, --format <format>",
    "Export format: claude | codex | markdown | context",
    "markdown",
  )
  .option("-o, --output <path>", "Output file path")
  .action((opts) => {
    const db = initDb();
    let content: string;

    switch (opts.format) {
      case "claude":
        content = exportClaude(db, opts.repo);
        break;
      case "codex":
        content = exportCodex(db, opts.repo);
        break;
      case "context": {
        const artifact = writeRepoContextArtifact(db, { repo: opts.repo });
        if (!artifact.output_path) {
          console.error(`Could not resolve local repo path for ${opts.repo}`);
          process.exit(1);
        }
        content = readFileSync(artifact.output_path, "utf-8");
        if (!opts.output) {
          console.log(content);
          return;
        }
        break;
      }
      default:
        content = exportMarkdown(db, opts.repo);
    }

    if (opts.output) {
      writeFileSync(opts.output, content);
      console.log(`Exported to ${opts.output}`);
    } else {
      console.log(content);
    }
  });

program
  .command("publish")
  .description("Write repo-local .recall/context.md for the current repo")
  .argument("[path]", "Repository path", ".")
  .action((path: string) => {
    const db = initDb();
    const repoPath = resolve(path);
    const artifact = writeRepoContextArtifact(db, {
      repo: inferRepoSlugFromPath(repoPath),
      repo_path: repoPath,
    });
    if (!artifact.output_path) {
      console.error(`Could not write repo-local context for ${repoPath}`);
      process.exit(1);
    }
    console.log("Wrote context artifact:", { path: artifact.output_path });
  });

const historyCmd = program
  .command("history")
  .description("Inspect rolled-up history snippets");

historyCmd
  .command("list")
  .description("List history snippets")
  .option("-r, --repo <repo>", "Filter by repository")
  .option("-s, --session <id>", "Filter by session id")
  .option("-k, --kind <kind>", "Filter by kind")
  .option("-n, --limit <n>", "Limit results", "20")
  .action((opts) => {
    const db = initDb();
    const items = listHistorySnippets(db, {
      repo: opts.repo,
      session_id: opts.session,
      kind: opts.kind,
      limit: parseInt(opts.limit, 10),
    });

    if (items.length === 0) {
      console.log("No history snippets found.");
      return;
    }

    for (const item of items) {
      console.log(`${item.id.slice(0, 8)}  [${item.kind}] repo=${item.repo ?? "-"} session=${item.session_id ?? "-"} ${item.text.split("\n")[0]}`);
    }
  });

historyCmd
  .command("search")
  .description("Search history snippets with hybrid lexical/vector retrieval")
  .argument("<query>", "Search query")
  .option("-r, --repo <repo>", "Filter by repository")
  .option("-n, --limit <n>", "Limit results", "10")
  .action(async (query: string, opts) => {
    const db = initDb();
    const results = await searchHistorySnippets(db, query, {
      repo: opts.repo,
      limit: parseInt(opts.limit, 10),
    });

    if (results.length === 0) {
      console.log("No matching history snippets found.");
      return;
    }

    for (const result of results) {
      console.log(
        `${result.snippet.id.slice(0, 8)}  (score=${result.score.toFixed(3)} vec=${result.similarity.toFixed(3)} lex=${result.lexical_score.toFixed(3)}) [${result.snippet.kind}] ${result.snippet.text.split("\n")[0]}`,
      );
    }
  });

// --- serve (MCP) ---

program
  .command("serve")
  .description("Start the MCP server (stdio transport)")
  .action(async () => {
    setCloudQueryBackgroundEnabled(true);
    // Dynamic import to avoid loading MCP deps for other commands
    await import("./mcp/server.js");
  });

// --- Phase 2: sync ---

const syncCmd = program
  .command("sync")
  .description("Sync memories with remote server");

syncCmd
  .command("push")
  .description("Push local memories to remote")
  .action(async () => {
    const db = initDb();
    const config = loadSyncConfig();
    if (!config) {
      console.error("No sync config. Set RECALL_SYNC_URL and RECALL_SYNC_KEY.");
      process.exit(1);
    }
    const result = await sync(db, config);
    console.log(`Pushed: ${result.pushed}, Pulled: ${result.pulled}, Conflicts: ${result.conflicts}`);
    if (result.errors.length > 0) {
      console.error("Errors:", result.errors.join("; "));
    }
  });

syncCmd
  .command("pull")
  .description("Pull team memories from remote")
  .action(async () => {
    const db = initDb();
    const config = loadSyncConfig();
    if (!config) {
      console.error("No sync config. Set RECALL_SYNC_URL and RECALL_SYNC_KEY.");
      process.exit(1);
    }
    const result = await sync(db, config);
    console.log(`Pulled: ${result.pulled}, Conflicts: ${result.conflicts}`);
  });

// --- Phase 2: team ---

const teamCmd = program
  .command("team")
  .description("Manage teams");

teamCmd
  .command("create")
  .description("Create a new team")
  .argument("<name>", "Team name")
  .action(async (name: string) => {
    const config = loadSyncConfig();
    if (!config) {
      console.error("No sync config.");
      process.exit(1);
    }
    const teamId = await createTeam(config, name);
    console.log(`Team created: ${teamId}`);
    console.log(`Set RECALL_TEAM_ID=${teamId} to use this team.`);
  });

teamCmd
  .command("join")
  .description("Join an existing team")
  .argument("<team-id>", "Team ID")
  .action(async (teamId: string) => {
    const config = loadSyncConfig();
    if (!config) {
      console.error("No sync config.");
      process.exit(1);
    }
    await joinTeam(config, teamId);
    console.log(`Joined team: ${teamId}`);
  });

// --- Phase 2: eval ---

const evalCmd = program
  .command("eval")
  .description("Evaluation metrics");

evalCmd
  .command("report")
  .description("Show evaluation metrics report")
  .option("-r, --repo <repo>", "Filter by repo")
  .option("--since <date>", "Since date (ISO)")
  .action((opts) => {
    const db = initDb();
    const metrics = computeMetrics(db, { repo: opts.repo, since: opts.since });
    console.log(formatMetricsReport(metrics));
  });

evalCmd
  .command("start")
  .description("Start an eval session")
  .requiredOption("-r, --repo <repo>", "Repository name")
  .action((opts) => {
    const db = initDb();
    const id = startEvalSession(db, opts.repo);
    console.log(`Eval session started: ${id}`);
  });

evalCmd
  .command("end")
  .description("End an eval session")
  .argument("<session-id>", "Session ID")
  .action((sessionId: string) => {
    const db = initDb();
    endEvalSession(db, sessionId);
    console.log(`Eval session ended: ${sessionId}`);
  });

evalCmd
  .command("retrieval")
  .description("Run retrieval eval fixtures against baseline vs hybrid retrieval")
  .requiredOption("-f, --file <path>", "Fixture file path")
  .option("-p, --provider <providers>", "Providers to compare (comma-separated: current,nomic,multilingual-e5,bge-small-en-v1.5)", "current")
  .option("--json", "Emit raw JSON report")
  .action(async (opts) => {
    const db = initDb();
    const input = loadRetrievalEvalFile(opts.file);
    const providers = String(opts.provider)
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean) as Array<"current" | "nomic" | "multilingual-e5" | "bge-small-en-v1.5">;
    const report = await runRetrievalEval(db, input, { providers });

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    console.log(formatRetrievalEvalReport(report));
  });

evalCmd
  .command("value-retrieval")
  .description("Run retrieval eval cases synthesized from recent value telemetry")
  .option("-r, --repo <repo>", "Filter value events by repo")
  .option("--since <iso>", "Window start (default: last 14 days)")
  .option("--limit <n>", "Max value events to inspect", "50")
  .option("-p, --provider <providers>", "Providers to compare (comma-separated: current,nomic,multilingual-e5,bge-small-en-v1.5)", "current")
  .option("--snapshot", "Persist this value retrieval eval into quality snapshot history")
  .option("--note <text>", "Optional note attached to a snapshot")
  .option("--json", "Emit raw JSON report")
  .action(async (opts) => {
    const db = initDb();
    const providers = String(opts.provider)
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean) as Array<"current" | "nomic" | "multilingual-e5" | "bge-small-en-v1.5">;
    const report = await runValueRetrievalEval(db, {
      repo: opts.repo,
      sinceIso: opts.since,
      limit: parseInt(opts.limit, 10),
      providers,
    });
    let snapshot = null;
    if (opts.snapshot) {
      const { computeQualityReport, recordQualitySnapshot } = await import("./maintenance/quality.js");
      const qualityReport = computeQualityReport(db, { sinceIso: report.since });
      snapshot = recordQualitySnapshot(
        db,
        qualityReport,
        opts.note ?? "value-retrieval",
        summarizeValueRetrievalEval(report),
      );
    }

    if (opts.json) {
      console.log(JSON.stringify(snapshot ? { snapshot, report } : report, null, 2));
      return;
    }

    console.log(formatValueRetrievalEvalReport(report));
    if (snapshot) {
      console.log("");
      console.log(`Recorded quality snapshot ${snapshot.id.slice(0, 8)} value_recall=${(snapshot.value_eval_recall_at_k * 100).toFixed(1)}% at ${snapshot.taken_at.slice(0, 19)}`);
    }
  });

// --- Phase 1: embeddings ---

const embeddingsCmd = program
  .command("embeddings")
  .description("Manage canonical embedding state");

embeddingsCmd
  .command("setup")
  .description("Pre-fetch the active embedding model into the local cache")
  .action(async () => {
    const config = loadEmbeddingConfigFromEnv();
    if (!config) {
      console.error("Embeddings are disabled. Unset RECALL_EMBEDDINGS_DISABLED=true to enable local embeddings.");
      process.exit(1);
    }

    const before = getEmbeddingModelInfo(config)!;
    if (!before.cached) {
      const approx = before.estimated_size_mb ? `~${before.estimated_size_mb}MB` : "download";
      console.log(`Fetching embedding model (one-time, ${approx}) -> ${before.cache_path}`);
    }

    const info = await ensureEmbeddingProviderReady(config);
    if (!info) {
      console.error("Failed to initialize embedding provider.");
      process.exit(1);
    }

    console.log(`Provider: ${info.provider}`);
    console.log(`Model:    ${info.model}`);
    console.log(`Cache:    ${info.cache_path}`);
    console.log(`Size:     ${info.size_label}`);
  });

embeddingsCmd
  .command("info")
  .description("Show active embedding provider and cache details")
  .action(() => {
    const info = getEmbeddingModelInfo();
    if (!info) {
      console.error("Embeddings are disabled. Unset RECALL_EMBEDDINGS_DISABLED=true to enable local embeddings.");
      process.exit(1);
    }

    console.log(`Provider: ${info.provider}`);
    console.log(`Model:    ${info.model}`);
    console.log(`Dims:     index=${info.index_dimensions} canonical=${info.canonical_dimensions}`);
    console.log(`Version:  ${info.version}`);
    console.log(`Cached:   ${info.cached ? "yes" : "no"}`);
    console.log(`Size:     ${info.size_label}`);
    console.log(`Cache:    ${info.cache_path}`);
    if (info.task_prefix) {
      console.log(`Prefix:   ${info.task_prefix}`);
    }
  });

embeddingsCmd
  .command("bootstrap")
  .description("Generate or refresh embeddings for eligible memories")
  .option("-r, --repo <repo>", "Limit bootstrap to one repo")
  .action(async (opts) => {
    const db = initDb();
    const config = loadEmbeddingConfigFromEnv();
    if (!config) {
      console.error("Embeddings are disabled. Unset RECALL_EMBEDDINGS_DISABLED=true to enable local embeddings.");
      process.exit(1);
    }

    const count = await bootstrapEmbeddings(db, config, {
      repo: opts.repo,
    });
    console.log(`Bootstrapped ${count} embeddings.`);
  });

embeddingsCmd
  .command("verify")
  .description("Verify embedding coverage and stale content hashes")
  .option("-r, --repo <repo>", "Limit verification to one repo")
  .action((opts) => {
    const db = initDb();
    const config = loadEmbeddingConfigFromEnv();
    if (!config) {
      console.error("Embeddings are disabled. Unset RECALL_EMBEDDINGS_DISABLED=true to enable local embeddings.");
      process.exit(1);
    }

    const result = verifyEmbeddings(db, config, {
      repo: opts.repo,
    });
    console.log(`Eligible: ${result.eligible}`);
    console.log(`Stored:   ${result.stored}`);
    console.log(`Stale:    ${result.stale}`);
    console.log(`Indexed:  ${result.indexed}`);
    console.log(`Drift:    ${result.index_drift}`);
    console.log(`Lexical:  ${result.lexical_indexed}`);
    console.log(`LexDrift: ${result.lexical_drift}`);
  });

embeddingsCmd
  .command("rebuild-index")
  .description("Rebuild derived retrieval indexes from canonical memories")
  .option("-r, --repo <repo>", "Limit rebuild to one repo")
  .action((opts) => {
    const db = initDb();
    const config = loadEmbeddingConfigFromEnv();
    const result = rebuildEmbeddingIndex(db, config, {
      repo: opts.repo,
    });
    console.log(`Rebuilt sqlite-vec index with ${result.vector_rows} rows.`);
    console.log(`Rebuilt FTS5 index with ${result.lexical_rows} rows.`);
  });

program
  .command("search")
  .description("Hybrid lexical + vector search across memories")
  .argument("<query>", "Search query")
  .option("-r, --repo <repo>", "Filter by repo")
  .option("-n, --limit <n>", "Max results", "10")
  .action(async (query: string, opts) => {
    const db = initDb();
    const config = loadEmbeddingConfigFromEnv();
    const results = await hybridSearch(db, query, config, {
      repo: opts.repo,
      limit: parseInt(opts.limit),
    });

    if (results.length === 0) {
      console.log("No matching memories found.");
      return;
    }

    for (const r of results) {
      console.log(
        `${r.memory.id.slice(0, 8)}  (score=${r.score.toFixed(3)} vec=${r.similarity.toFixed(3)} lex=${r.lexical_score.toFixed(3)}) [${r.memory.status}] ${r.memory.text}`,
      );
    }
  });

// --- Phase 2: signals ---

program
  .command("signal")
  .description("Record an implicit feedback signal")
  .argument("<memory-id>", "Memory ID")
  .argument("<signal>", "Signal type: test_pass|test_fail|file_unchanged|file_rewritten|task_accepted|task_rejected")
  .option("-s, --session <id>", "Session ID", "cli")
  .action((memoryIdPrefix: string, signal: string, opts) => {
    const db = initDb();
    const mem = findByPrefix(db, memoryIdPrefix);
    if (!mem) {
      console.error(`Memory not found: ${memoryIdPrefix}`);
      process.exit(1);
    }
    const validSignals = ["test_pass", "test_fail", "file_unchanged", "file_rewritten", "task_accepted", "task_rejected"];
    if (!validSignals.includes(signal)) {
      console.error(`Invalid signal. Use: ${validSignals.join(", ")}`);
      process.exit(1);
    }
    const id = recordSignal(db, mem.id, opts.session, signal as any);
    createActivityEvent(db, {
      session_id: opts.session,
      repo: mem.repo,
      path: mem.path_scope,
      source: "cli",
      event_type: "signal",
      memory_ids: [mem.id],
      request: { signal },
      result: { signal_id: id },
    });
    console.log(`Signal recorded: ${id.slice(0, 8)}`);

    const stats = getSignalStats(db, mem.id);
    console.log("Stats:", JSON.stringify(stats));
  });

// --- Phase 2: scope analysis ---

program
  .command("scope")
  .description("Analyze scope of a correction text")
  .argument("<text>", "Correction text")
  .option("-p, --path <path>", "Context file path")
  .action((text: string, opts) => {
    const result = inferScope(text, opts.path);
    console.log(`Scope:       ${result.scope}`);
    console.log(`Path scope:  ${result.path_scope ?? "(none)"}`);
    console.log(`Confidence:  ${result.confidence_modifier > 0 ? "+" : ""}${result.confidence_modifier}`);
    console.log(`Reason:      ${result.reason}`);
  });

// --- Phase 3: policy ---

const policyCmd = program
  .command("policy")
  .description("Org-level policy management");

policyCmd
  .command("create")
  .description("Create a policy rule")
  .requiredOption("--org <id>", "Organization ID")
  .requiredOption("--type <type>", "Rule type: min_confidence|require_approval|allowed_sources|blocked_scopes|max_active_per_repo|require_evidence_count|auto_approve_pattern")
  .requiredOption("--config <json>", "Rule config as JSON")
  .action((opts) => {
    const db = initDb();
    const config = JSON.parse(opts.config);
    const id = createPolicy(db, opts.org, opts.type, config);
    console.log(`Policy created: ${id.slice(0, 8)}`);
  });

policyCmd
  .command("list")
  .description("List policies for an org")
  .requiredOption("--org <id>", "Organization ID")
  .action((opts) => {
    const db = initDb();
    const rules = listPolicies(db, opts.org);
    if (rules.length === 0) {
      console.log("No policies.");
      return;
    }
    for (const r of rules) {
      console.log(`${r.id.slice(0, 8)}  [${r.enabled ? "on" : "off"}] ${r.rule_type}  ${JSON.stringify(r.config)}`);
    }
  });

policyCmd
  .command("toggle")
  .description("Enable/disable a policy")
  .argument("<id>", "Policy ID")
  .argument("<state>", "on or off")
  .action((id: string, state: string) => {
    const db = initDb();
    togglePolicy(db, id, state === "on");
    console.log(`Policy ${id.slice(0, 8)} ${state === "on" ? "enabled" : "disabled"}.`);
  });

policyCmd
  .command("delete")
  .description("Delete a policy")
  .argument("<id>", "Policy ID")
  .action((id: string) => {
    const db = initDb();
    deletePolicy(db, id);
    console.log(`Policy ${id.slice(0, 8)} deleted.`);
  });

policyCmd
  .command("check")
  .description("Check a memory against org policies")
  .requiredOption("--org <id>", "Organization ID")
  .argument("<memory-id>", "Memory ID")
  .action((memoryId: string, opts) => {
    const db = initDb();
    const mem = findByPrefix(db, memoryId);
    if (!mem) {
      console.error(`Memory not found: ${memoryId}`);
      process.exit(1);
    }
    const violations = evaluatePolicy(db, opts.org, mem);
    if (violations.length === 0) {
      console.log("No policy violations.");
    } else {
      for (const v of violations) {
        console.log(`[${v.blocking ? "BLOCK" : "WARN"}] ${v.rule_type}: ${v.message}`);
      }
    }
  });

// --- Phase 3: approval ---

const approvalCmd = program
  .command("approval")
  .description("Approval queue management");

approvalCmd
  .command("request")
  .description("Request approval for a memory")
  .argument("<memory-id>", "Memory ID")
  .requiredOption("--org <id>", "Organization ID")
  .option("--by <name>", "Requested by", "cli")
  .action((memoryId: string, opts) => {
    const db = initDb();
    const mem = findByPrefix(db, memoryId);
    if (!mem) {
      console.error(`Memory not found: ${memoryId}`);
      process.exit(1);
    }
    const id = requestApproval(db, mem.id, opts.org, opts.by);
    console.log(`Approval requested: ${id.slice(0, 8)}`);
  });

approvalCmd
  .command("list")
  .description("List pending approvals")
  .requiredOption("--org <id>", "Organization ID")
  .action((opts) => {
    const db = initDb();
    const pending = listPendingApprovals(db, opts.org);
    if (pending.length === 0) {
      console.log("No pending approvals.");
      return;
    }
    for (const a of pending) {
      console.log(`${a.id.slice(0, 8)}  memory:${a.memory_id.slice(0, 8)}  by:${a.requested_by}  ${a.created_at}`);
    }
  });

approvalCmd
  .command("resolve")
  .description("Approve or deny a request")
  .argument("<approval-id>", "Approval ID")
  .argument("<decision>", "approved or denied")
  .option("--by <name>", "Reviewed by", "cli")
  .option("--reason <reason>", "Reason")
  .action((approvalId: string, decision: string, opts) => {
    const db = initDb();
    const ok = resolveApproval(db, approvalId, decision as any, opts.by, opts.reason);
    if (ok) {
      console.log(`Approval ${approvalId.slice(0, 8)} → ${decision}`);
    } else {
      console.error("Approval not found.");
    }
  });

// --- Phase 3: health ---

program
  .command("health")
  .description("Memory health scoring report")
  .option("-r, --repo <repo>", "Filter by repo")
  .option("--id <id>", "Score a single memory")
  .action((opts) => {
    const db = initDb();
    if (opts.id) {
      const mem = findByPrefix(db, opts.id);
      if (!mem) {
        console.error(`Memory not found: ${opts.id}`);
        process.exit(1);
      }
      const score = computeHealthScore(db, mem.id);
      if (score) {
        console.log(`Score:      ${(score.score * 100).toFixed(0)}%`);
        console.log(`Confidence: ${(score.confidence_component * 100).toFixed(0)}%`);
        console.log(`Freshness:  ${(score.freshness_component * 100).toFixed(0)}%`);
        console.log(`Follow:     ${(score.follow_rate_component * 100).toFixed(0)}%`);
        console.log(`Signal:     ${(score.signal_ratio_component * 100).toFixed(0)}%`);
      }
      return;
    }
    const scores = computeAllHealthScores(db, opts.repo);
    console.log(formatHealthReport(scores));
  });

// --- Phase 3: contradictions ---

const contradictCmd = program
  .command("contradictions")
  .description("Detect and resolve contradictions");

contradictCmd
  .command("detect")
  .description("Scan for contradictions")
  .option("-r, --repo <repo>", "Filter by repo")
  .action((opts) => {
    const db = initDb();
    const found = detectContradictions(db, opts.repo);
    if (found.length === 0) {
      console.log("No new contradictions detected.");
      return;
    }
    for (const c of found) {
      console.log(`${c.id.slice(0, 8)}  [${c.severity}] ${c.contradiction_type}: ${c.description}`);
    }
    console.log(`\n${found.length} contradiction(s) found.`);
  });

contradictCmd
  .command("list")
  .description("List contradictions")
  .option("--resolved", "Show resolved only")
  .option("--unresolved", "Show unresolved only")
  .action((opts) => {
    const db = initDb();
    const resolved = opts.resolved ? true : opts.unresolved ? false : undefined;
    const items = listContradictions(db, { resolved });
    if (items.length === 0) {
      console.log("No contradictions.");
      return;
    }
    for (const c of items) {
      const status = c.resolved ? "resolved" : "open";
      console.log(`${c.id.slice(0, 8)}  [${status}] ${c.severity} ${c.contradiction_type}: ${c.description}`);
    }
  });

contradictCmd
  .command("resolve")
  .description("Resolve a contradiction by keeping one memory")
  .argument("<contradiction-id>", "Contradiction ID")
  .argument("<keep-memory-id>", "Memory ID to keep")
  .option("--actor <name>", "Who resolved", "cli")
  .option("--reason <reason>", "Resolution reason")
  .action((cId: string, keepId: string, opts) => {
    const db = initDb();
    const ok = resolveContradiction(db, cId, keepId, opts.actor, opts.reason);
    if (ok) {
      console.log(`Contradiction ${cId.slice(0, 8)} resolved. Kept ${keepId.slice(0, 8)}.`);
    } else {
      console.error("Contradiction not found.");
    }
  });

contradictCmd
  .command("auto-resolve")
  .description("Auto-resolve contradictions (higher confidence wins)")
  .option("-r, --repo <repo>", "Filter by repo")
  .action((opts) => {
    const db = initDb();
    const count = autoResolveContradictions(db, opts.repo);
    console.log(`Auto-resolved ${count} contradiction(s).`);
  });

// --- Phase 3: prune ---

program
  .command("prune")
  .description("Auto-prune stale and unhealthy memories")
  .option("-r, --repo <repo>", "Limit pruning to one repo")
  .option("--candidate-days <n>", "Days before archiving an unconfirmed, never-selected candidate", "30")
  .option("--stale-days <n>", "Days before rejecting stale memories", "90")
  .option("--rejected-days <n>", "Days before deleting rejected memories", "30")
  .option("--transient-days <n>", "Days before deleting transient memories", "7")
  .option("--min-health <n>", "Min health score for active memories", "0.2")
  .option("--dry-run", "Preview without making changes")
  .option("--restore-unmeasured", "Restore candidates with audited auto-pruner archival during an inactive injection loop (runs instead of pruning)")
  .option("--min-confidence <n>", "With --restore-unmeasured: lowest confidence to restore (default: 0.60)")
  .option("--lookback-days <n>", "With --restore-unmeasured: injection-coverage window in days", "30")
  .action((opts) => {
    if (opts.restoreUnmeasured) {
      const minConfidence = opts.minConfidence === undefined ? undefined : Number(opts.minConfidence);
      const lookbackDays = Number(opts.lookbackDays);
      if (minConfidence !== undefined && !(Number.isFinite(minConfidence) && minConfidence >= 0 && minConfidence <= 1)) {
        console.error("--min-confidence must be a number between 0 and 1.");
        process.exit(1);
      }
      if (!(Number.isFinite(lookbackDays) && lookbackDays > 0)) {
        console.error("--lookback-days must be a positive number.");
        process.exit(1);
      }
      const restored = restoreUnmeasuredCandidates(initDb(), {
        repo: opts.repo,
        minConfidence,
        lookbackDays,
        dryRun: opts.dryRun ?? false,
      });
      console.log(formatRestoreReport(restored));
      return;
    }
    const db = initDb();
    const result = pruneMemories(db, {
      repo: opts.repo,
      candidate_unconfirmed_days: parseInt(opts.candidateDays),
      stale_days: parseInt(opts.staleDays),
      rejected_retention_days: parseInt(opts.rejectedDays),
      transient_retention_days: parseInt(opts.transientDays),
      min_health_score: parseFloat(opts.minHealth),
      dry_run: opts.dryRun ?? false,
    });
    console.log(formatPruneReport(result, opts.dryRun ?? false));
  });

// --- Phase 3: audit ---

const auditCmd = program
  .command("audit")
  .description("View audit trail and rollback");

auditCmd
  .command("show")
  .description("Show audit trail for a memory")
  .argument("<memory-id>", "Memory ID")
  .action((memoryId: string) => {
    const db = initDb();
    const mem = findByPrefix(db, memoryId);
    if (!mem) {
      console.error(`Memory not found: ${memoryId}`);
      process.exit(1);
    }
    const entries = getAuditTrail(db, mem.id);
    console.log(formatAuditTrail(entries));
  });

auditCmd
  .command("recent")
  .description("Show recent audit entries")
  .option("-n, --limit <n>", "Max entries", "50")
  .action((opts) => {
    const db = initDb();
    const entries = getRecentAudit(db, parseInt(opts.limit));
    console.log(formatAuditTrail(entries));
  });

auditCmd
  .command("rollback")
  .description("Rollback a memory to a previous state")
  .argument("<memory-id>", "Memory ID")
  .argument("<audit-entry-id>", "Audit entry ID to rollback to")
  .option("--actor <name>", "Who performed rollback", "cli")
  .action((memoryId: string, auditEntryId: string, opts) => {
    const db = initDb();
    const mem = findByPrefix(db, memoryId);
    if (!mem) {
      console.error(`Memory not found: ${memoryId}`);
      process.exit(1);
    }
    const ok = rollbackMemory(db, mem.id, auditEntryId, opts.actor);
    if (ok) {
      console.log(`Memory ${mem.id.slice(0, 8)} rolled back.`);
    } else {
      console.error("Rollback failed. Audit entry not found or no snapshot.");
    }
  });

// --- Quality profile ---

program
  .command("quality")
  .description("Show repo quality profile and dynamic thresholds")
  .option("-r, --repo <repo>", "Repository name")
  .action((opts) => {
    const db = initDb();
    const profile = getRepoQualityProfile(db, opts.repo);
    console.log(`Stage:                  ${profile.stage}`);
    console.log(`Quality score:          ${(profile.score * 100).toFixed(0)}%`);
    console.log(`Active memories:        ${profile.active_count}`);
    console.log(`Total memories:         ${profile.total_count}`);
    console.log(`Avg health:             ${(profile.avg_health * 100).toFixed(0)}%`);
    console.log(`Override rate:          ${(profile.override_rate * 100).toFixed(0)}%`);
    console.log(`Contradiction rate:     ${(profile.contradiction_rate * 100).toFixed(0)}%`);
    console.log(`---`);
    console.log(`Repeat sessions needed: ${profile.repeat_sessions_required}`);
    console.log(`Compile threshold:      ${profile.compile_confidence_threshold.toFixed(2)}`);
    console.log(`Dedup similarity:       ${profile.dedup_similarity_threshold.toFixed(2)}`);
  });

program
  .command("reliability")
  .description("Report measured delivery, outcome, retrieval, and backlog coverage")
  .option("-r, --repo <repo>", "Repository name")
  .option("--since <iso>", "Window start as an ISO timestamp")
  .option("--json", "Print machine-readable JSON")
  .option("--canary", "Run a disposable capture-to-outcome canary")
  .option("--probe", "Check the live database, newest backup, and disposable canary")
  .option("--real-embeddings", "Use the configured local embedding model in the canary")
  .action(async (opts) => {
    if (opts.canary) {
      const result = await runReliabilityCanary({ real_embeddings: opts.realEmbeddings });
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 1;
      return;
    }
    const db = initDb();
    if (opts.probe) {
      const result = await runReliabilityProbe(db, {
        real_embeddings: opts.realEmbeddings,
      });
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exitCode = 1;
      return;
    }
    const report = computeReliabilityReport(db, {
      repo: opts.repo,
      since: opts.since,
    });
    console.log(opts.json ? JSON.stringify(report, null, 2) : formatReliabilityReport(report));
  });

// --- Activity ---

program
  .command("activity")
  .description("List recent activity events")
  .option("-r, --repo <repo>", "Filter by repo")
  .option("-s, --session <id>", "Filter by session ID")
  .option("--source <source>", "Filter by source: cli|daemon|mcp|system")
  .option("--type <type>", "Filter by event type: compile|query|scan|correction|review|feedback|signal|session_start|session_event|session_end")
  .option("--since <iso>", "Filter by created_at >= ISO timestamp")
  .option("-n, --limit <n>", "Max events", "20")
  .action((opts) => {
    const db = initDb();
    const events = listActivityEvents(db, {
      repo: opts.repo,
      session_id: opts.session,
      source: opts.source,
      event_type: opts.type,
      since: opts.since,
      limit: parseInt(opts.limit, 10),
    });
    if (events.length === 0) {
      console.log("No activity found.");
      return;
    }
    for (const event of events) {
      console.log(
        `${event.created_at}  ${event.source}/${event.event_type}  session:${event.session_id ?? "-"}  repo:${event.repo ?? "-"}  memories:${event.memory_ids.length}`,
      );
    }
    console.log(`\n${events.length} activity events total.`);
  });

program
  .command("sessions")
  .description("List recent activity sessions")
  .option("-r, --repo <repo>", "Filter by repo")
  .option("--source <source>", "Filter by source: cli|daemon|mcp|system")
  .option("--type <type>", "Filter by event type: compile|query|scan|correction|review|feedback|signal|session_start|session_event|session_end")
  .option("--since <iso>", "Filter by created_at >= ISO timestamp")
  .option("-n, --limit <n>", "Max sessions", "20")
  .action((opts) => {
    const db = initDb();
    const sessions = listActivitySessions(db, {
      repo: opts.repo,
      source: opts.source,
      event_type: opts.type,
      since: opts.since,
      limit: parseInt(opts.limit, 10),
    });
    if (sessions.length === 0) {
      console.log("No sessions found.");
      return;
    }
    for (const session of sessions) {
      console.log(
        `${session.last_at}  ${session.session_id}  repo:${session.repo ?? "-"}  events:${session.event_count}  types:${session.event_types.join(",")}`,
      );
    }
    console.log(`\n${sessions.length} sessions total.`);
  });

// --- daemon ---

const defaultLabel = defaultServiceLabel();
const daemonCmd = program
  .command("daemon")
  .description("Manage the local Recall HTTP daemon (launchd on macOS, systemd --user on Linux)");

daemonCmd
  .command("install")
  .description("Install and start the user service")
  .option("--port <port>", "Daemon port", "7890")
  .option("--data-dir <dir>", "Recall data dir")
  .option("--label <label>", "Service label", defaultLabel)
  .option("--node-path <path>", "Node executable path override")
  .option("--daemon-script <path>", "Daemon script path override")
  .action((opts) => {
    const status = installService({
      label: opts.label,
      port: parseInt(opts.port, 10),
      dataDir: opts.dataDir,
      nodePath: opts.nodePath,
      daemonScript: opts.daemonScript,
    });
    console.log(getServiceInfo(opts.label));
  });

daemonCmd
  .command("start")
  .description("Start the installed service")
  .option("--label <label>", "Service label", defaultLabel)
  .action((opts) => {
    const status = startService(opts.label);
    console.log(getServiceInfo(opts.label));
  });

daemonCmd
  .command("stop")
  .description("Stop the service")
  .option("--label <label>", "Service label", defaultLabel)
  .action((opts) => {
    const status = stopService(opts.label);
    console.log(getServiceInfo(opts.label));
  });

daemonCmd
  .command("restart")
  .description("Restart the service")
  .option("--label <label>", "Service label", defaultLabel)
  .action((opts) => {
    stopService(opts.label);
    const status = startService(opts.label);
    console.log(getServiceInfo(opts.label));
  });

daemonCmd
  .command("status")
  .description("Show service status")
  .option("--label <label>", "Service label", defaultLabel)
  .action((opts) => {
    console.log(getServiceInfo(opts.label));
  });

daemonCmd
  .command("uninstall")
  .description("Remove the service")
  .option("--label <label>", "Service label", defaultLabel)
  .action((opts) => {
    const status = uninstallService(opts.label);
    console.log(getServiceInfo(opts.label));
  });

// --- ui (WebUI dashboard) ---

const uiCmd = program
  .command("ui")
  .description("Control the Recall WebUI dashboard (browser-based view of memories, graph, sessions)");

uiCmd
  .command("start", { isDefault: true })
  .description("Start the WebUI and open it in your default browser")
  .option("--port <port>", "WebUI port", "7891")
  .option("--daemon-port <port>", "Daemon port", "7890")
  .option("--no-open", "Do not open the browser automatically")
  .action(async (opts) => {
    const daemonPort = parseInt(opts.daemonPort, 10);
    const webuiPort = parseInt(opts.port, 10);
    try {
      const res = await fetch(`http://localhost:${daemonPort}/webui/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ port: webuiPort, open: opts.open !== false }),
      });
      const status = (await res.json()) as { url?: string; running?: boolean; port?: number };
      if (!res.ok || !status.running) {
        console.error(`Failed to start WebUI: ${JSON.stringify(status)}`);
        process.exit(1);
      }
      console.log(`Recall WebUI: ${status.url}`);
      if (opts.open === false) {
        console.log("Open the URL in your browser to view the dashboard.");
      }
    } catch (err) {
      console.error(
        `Could not reach daemon at http://localhost:${daemonPort}. Is it running? Try \`recall daemon start\`.`,
      );
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

uiCmd
  .command("stop")
  .description("Stop the WebUI listener (the browser tab stays open)")
  .option("--daemon-port <port>", "Daemon port", "7890")
  .action(async (opts) => {
    const daemonPort = parseInt(opts.daemonPort, 10);
    try {
      const res = await fetch(`http://localhost:${daemonPort}/webui/stop`, { method: "POST" });
      const status = (await res.json()) as { running: boolean };
      console.log(status.running ? "WebUI still running" : "WebUI stopped");
    } catch (err) {
      console.error(
        `Could not reach daemon at http://localhost:${daemonPort}. Is it running?`,
      );
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

uiCmd
  .command("status")
  .description("Show WebUI status")
  .option("--daemon-port <port>", "Daemon port", "7890")
  .action(async (opts) => {
    const daemonPort = parseInt(opts.daemonPort, 10);
    try {
      const res = await fetch(`http://localhost:${daemonPort}/webui/status`);
      const status = (await res.json()) as {
        running: boolean;
        url: string | null;
        port: number | null;
        client_count: number;
        dist_exists: boolean;
        dist_dir: string | null;
      };
      if (!status.running) {
        console.log("WebUI: stopped");
        if (!status.dist_exists) {
          console.log(`Bundle missing at ${status.dist_dir}. Run \`npm run webui:build\` once.`);
        }
        return;
      }
      console.log(`WebUI: running at ${status.url}`);
      console.log(`Live clients: ${status.client_count}`);
      if (!status.dist_exists) {
        console.log(`Bundle missing at ${status.dist_dir}. UI will render a fallback page.`);
      }
    } catch (err) {
      console.error(
        `Could not reach daemon at http://localhost:${daemonPort}. Is it running?`,
      );
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

// --- graph (knowledge graph) ---

const graphCmd = program
  .command("graph")
  .description("Inspect and rebuild the knowledge graph (entities + relations)");

graphCmd
  .command("stats")
  .description("Show entity/relation counts")
  .action(async () => {
    const db = initDb();
    const { countEntities, countRelations } = await import("./graph/store.js");
    console.log(`entities:  ${countEntities(db)}`);
    console.log(`relations: ${countRelations(db)}`);
  });

graphCmd
  .command("backfill")
  .description("Run the heuristic extractor over every active memory (idempotent)")
  .option("--repo <repo>", "Limit to a single repo")
  .option("--limit <n>", "Cap rows processed", "10000")
  .option("--rebuild", "Clear all existing entities/relations first, then re-extract")
  .action(async (opts) => {
    const db = initDb();
    const { ingestMemoryHeuristic } = await import("./graph/ingest.js");
    if (opts.rebuild) {
      const { clearGraph } = await import("./graph/store.js");
      clearGraph(db);
      console.log("Cleared existing graph entities and relations.");
    }
    const rows = queryMemories(db, {
      repo: opts.repo,
      status: "active",
      limit: parseInt(opts.limit, 10),
    });
    let totalEntities = 0;
    let totalRelations = 0;
    for (const row of rows) {
      const s = ingestMemoryHeuristic(db, { id: row.id, text: row.text, repo: row.repo });
      totalEntities += s.entities_created_or_updated;
      totalRelations += s.relations_created_or_updated;
    }
    console.log(
      `Processed ${rows.length} memories — entity touches: ${totalEntities}, relation touches: ${totalRelations}`,
    );
  });

graphCmd
  .command("entities")
  .description("List entities")
  .option("--repo <repo>", "Filter by repo")
  .option("--kind <kind>", "Filter by entity kind")
  .option("--search <q>", "Substring filter on name")
  .option("--limit <n>", "Max rows", "50")
  .action(async (opts) => {
    const db = initDb();
    const { listEntities } = await import("./graph/store.js");
    const rows = listEntities(db, {
      repo: opts.repo,
      kind: opts.kind,
      search: opts.search,
      limit: parseInt(opts.limit, 10),
    });
    if (rows.length === 0) {
      console.log("(no entities)");
      return;
    }
    for (const r of rows) {
      console.log(
        `${r.mention_count.toString().padStart(4)}  ${r.kind.padEnd(10)} ${r.name}  ${r.repo ?? ""}`,
      );
    }
  });

graphCmd
  .command("query <query...>")
  .description("Run graph-aware retrieval for a query")
  .option("--repo <repo>", "Restrict to repo")
  .option("--hops <n>", "Graph hops", "2")
  .option("--limit <n>", "Max hits", "10")
  .action(async (queryTokens: string[], opts) => {
    const db = initDb();
    const { graphQuery } = await import("./graph/retrieval.js");
    const { loadEmbeddingConfigFromEnv } = await import("./embeddings/embeddings.js");
    const embeddingConfig = loadEmbeddingConfigFromEnv();
    const result = await graphQuery(db, queryTokens.join(" "), embeddingConfig, {
      repo: opts.repo,
      hops: parseInt(opts.hops, 10),
      limit: parseInt(opts.limit, 10),
    });
    console.log(`seeds=${result.seed_count}  expanded_entities=${result.expanded_entities}`);
    for (const h of result.hits) {
      console.log(
        `[${h.via}${h.hops}] score=${h.score.toFixed(3)}  ${h.memory.id.slice(0, 8)}  ${h.memory.text.slice(0, 100)}`,
      );
    }
  });

// --- Tier-2 maintenance tasks ---

const maintenanceCmd = program
  .command("maintenance")
  .description("Inspect and manage the delegated maintenance task queue");

maintenanceCmd
  .command("stats")
  .description("Show backlog counts, completion stats, and mean latency")
  .action(async () => {
    const { getTaskStats } = await import("./maintenance/tasks.js");
    const db = initDb();
    const stats = getTaskStats(db);
    console.log(`Total tasks:            ${stats.total}`);
    console.log(`---`);
    console.log(`Pending:                ${stats.by_status.pending}`);
    console.log(`Claimed:                ${stats.by_status.claimed}`);
    console.log(`Completed:              ${stats.by_status.completed}`);
    console.log(`Abandoned:              ${stats.by_status.abandoned}`);
    console.log(`---`);
    console.log(`Last 24h completed:     ${stats.completed_last_24h}`);
    console.log(`Last 24h abandoned:     ${stats.abandoned_last_24h}`);
    if (stats.mean_completion_ms != null) {
      console.log(`Mean completion:        ${(stats.mean_completion_ms / 1000).toFixed(1)}s`);
    }
    if (stats.pending_oldest_created_at) {
      console.log(`Oldest pending:         ${stats.pending_oldest_created_at}`);
    }
    console.log(`---`);
    console.log(`By kind:`);
    for (const [kind, count] of Object.entries(stats.by_kind)) {
      if (count === 0) continue;
      console.log(`  ${kind.padEnd(22)} ${count}`);
    }
  });

maintenanceCmd
  .command("list")
  .description("List tasks (default: pending)")
  .option("-s, --status <status>", "pending|claimed|completed|abandoned", "pending")
  .option("-k, --kind <kind>", "Filter by kind")
  .option("-r, --repo <repo>", "Filter by repo")
  .option("-n, --limit <n>", "Max entries", "20")
  .action(async (opts) => {
    const { listTasks } = await import("./maintenance/tasks.js");
    const db = initDb();
    const tasks = listTasks(db, {
      status: opts.status,
      kinds: opts.kind ? [opts.kind] : undefined,
      repo: opts.repo,
      limit: parseInt(opts.limit, 10),
    });
    if (tasks.length === 0) {
      console.log(`No ${opts.status} tasks.`);
      return;
    }
    for (const t of tasks) {
      const age = t.created_at.slice(0, 19);
      const prefix = t.id.slice(0, 8);
      const repo = t.repo ?? "-";
      const attempts = t.attempts > 0 ? ` attempts=${t.attempts}` : "";
      const reason = t.failure_reason ? ` (${t.failure_reason.slice(0, 60)})` : "";
      console.log(`${prefix}  p${t.priority}  ${t.kind.padEnd(20)} ${t.status.padEnd(10)} ${repo.padEnd(30)} ${age}${attempts}${reason}`);
    }
  });

maintenanceCmd
  .command("drop")
  .description("Delete a task by id (or id prefix)")
  .argument("<task-id>", "Task id or prefix")
  .action(async (taskIdArg: string) => {
    const { deleteTask, listTasks } = await import("./maintenance/tasks.js");
    const db = initDb();
    const all = listTasks(db, { limit: 10_000 });
    const matches = all.filter((t) => t.id === taskIdArg || t.id.startsWith(taskIdArg));
    if (matches.length === 0) {
      console.error(`No task matching "${taskIdArg}".`);
      process.exit(1);
    }
    if (matches.length > 1) {
      console.error(`Ambiguous prefix "${taskIdArg}". Matches:`);
      for (const t of matches) console.error(`  ${t.id}  ${t.kind}  ${t.status}`);
      process.exit(1);
    }
    const ok = deleteTask(db, matches[0].id);
    if (ok) console.log(`Dropped task ${matches[0].id}.`);
    else console.error("Drop failed.");
  });

const credentialsCmd = maintenanceCmd
  .command("credentials")
  .description("Manage LLM provider API keys in macOS Keychain (env fallback on other platforms)");

credentialsCmd
  .command("list", { isDefault: true })
  .description("Show which providers have credentials available")
  .action(async () => {
    const { listCredentials } = await import("./credentials/keychain.js");
    const creds = listCredentials();
    if (creds.length === 0) {
      console.log("No API keys configured. Set one with:");
      console.log("  recall maintenance credentials set openai <key>");
      console.log("  recall maintenance credentials set anthropic <key>");
      return;
    }
    for (const cred of creds) {
      const detail = cred.detail ? `  ${cred.detail}` : "";
      console.log(`${cred.provider.padEnd(14)} ${cred.source.padEnd(8)} ${cred.preview}${detail}`);
    }
  });

credentialsCmd
  .command("set")
  .description("Store credentials for an LLM provider in the macOS Keychain")
  .argument("<provider>", "openai|anthropic|azure")
  .argument("[key]", "API key (prompts via stdin if omitted; required for openai/anthropic and for azure unless --stdin-json is used)")
  .option("--endpoint <url>", "Azure OpenAI resource endpoint (e.g. https://myresource.openai.azure.com)")
  .option("--deployment <name>", "Azure OpenAI deployment name")
  .option("--api-version <version>", "Azure OpenAI api-version (e.g. 2024-10-21)")
  .option("--stdin-json", "Read the azure config (endpoint/deployment/api_version/key) as a JSON object from stdin")
  .action(async (providerArg: string, keyArg: string | undefined, opts) => {
    const { setApiKey, setAzureConfig } = await import("./credentials/keychain.js");
    const provider = providerArg === "azure" ? "azure-openai" : providerArg;

    if (provider === "openai" || provider === "anthropic") {
      const key = keyArg ?? await readStdinKey();
      if (!key) {
        console.error("No API key provided (pass as argument or pipe via stdin).");
        process.exit(1);
      }
      try {
        setApiKey(provider, key);
        console.log(`Stored ${provider} API key in Keychain (service com.recall.llm).`);
      } catch (err) {
        console.error(`Failed to store key: ${(err as Error).message}`);
        process.exit(1);
      }
      return;
    }

    if (provider === "azure-openai") {
      let azureConfig;
      if (opts.stdinJson) {
        const body = await readStdinText();
        if (!body) {
          console.error("No JSON payload received on stdin.");
          process.exit(1);
        }
        try {
          azureConfig = JSON.parse(body) as {
            endpoint: string;
            deployment: string;
            api_version: string;
            key: string;
          };
        } catch (err) {
          console.error(`Failed to parse stdin JSON: ${(err as Error).message}`);
          process.exit(1);
        }
      } else {
        const key = keyArg ?? await readStdinKey();
        if (!opts.endpoint || !opts.deployment || !opts.apiVersion || !key) {
          console.error(
            "Azure setup requires --endpoint, --deployment, --api-version, and a key.\n" +
              "Example: recall maintenance credentials set azure \\\n" +
              "  --endpoint https://myresource.openai.azure.com \\\n" +
              "  --deployment gpt-4o-mini \\\n" +
              "  --api-version 2024-10-21 \\\n" +
              "  <key>",
          );
          process.exit(1);
        }
        azureConfig = {
          endpoint: opts.endpoint,
          deployment: opts.deployment,
          api_version: opts.apiVersion,
          key,
        };
      }
      try {
        setAzureConfig(azureConfig);
        console.log(`Stored azure-openai config in Keychain (service com.recall.llm).`);
        console.log(`  endpoint:    ${azureConfig.endpoint}`);
        console.log(`  deployment:  ${azureConfig.deployment}`);
        console.log(`  api_version: ${azureConfig.api_version}`);
      } catch (err) {
        console.error(`Failed to store azure config: ${(err as Error).message}`);
        process.exit(1);
      }
      return;
    }

    console.error(`Provider must be "openai", "anthropic", or "azure", got "${providerArg}".`);
    process.exit(1);
  });

credentialsCmd
  .command("clear")
  .description("Remove provider credentials from the macOS Keychain")
  .argument("<provider>", "openai|anthropic|azure")
  .action(async (providerArg: string) => {
    const { deleteApiKey } = await import("./credentials/keychain.js");
    const provider = providerArg === "azure" ? "azure-openai" : providerArg;
    if (provider !== "openai" && provider !== "anthropic" && provider !== "azure-openai") {
      console.error(`Provider must be "openai", "anthropic", or "azure", got "${providerArg}".`);
      process.exit(1);
    }
    const removed = deleteApiKey(provider);
    if (removed) console.log(`Removed ${provider} credentials from Keychain.`);
    else console.log(`No ${provider} credentials found in Keychain.`);
  });

maintenanceCmd
  .command("dispatch")
  .description("Run the daemon-owned dispatcher once against pending maintenance tasks (requires a configured LLM provider)")
  .option("--provider <provider>", "openai|anthropic|azure-openai (defaults to whichever is configured)")
  .option("--model <model>", "Model override")
  .option("--kind <kind>", "Restrict to a single task kind (repeatable)", (value: string, acc: string[] = []) => [...acc, value], [] as string[])
  .option("--repo <repo>", "Restrict to a single repo")
  .option("--max <n>", "Max tasks to run this round", "5")
  .option("--dry-run", "Show which tasks would be dispatched; do not call the LLM")
  .option("--preview", "Show the actual prompts that would be sent (no provider needed; no LLM call)")
  .option("--json", "Emit the raw JSON report")
  .action(async (opts) => {
    const { dispatchPendingTasks, formatDispatchReport, buildPrompt } = await import("./maintenance/dispatcher.js");
    const { listTasks } = await import("./maintenance/tasks.js");
    const db = initDb();

    if (opts.preview) {
      const pending = listTasks(db, {
        status: "pending",
        kinds: opts.kind.length > 0 ? opts.kind : undefined,
        repo: opts.repo,
        limit: parseInt(opts.max, 10),
      });
      const previews = pending.map((task) => ({
        task_id: task.id,
        kind: task.kind,
        repo: task.repo,
        prompt: buildPrompt(task),
      }));
      if (opts.json) {
        console.log(JSON.stringify(previews, null, 2));
        return;
      }
      if (previews.length === 0) {
        console.log("No pending tasks to preview.");
        return;
      }
      for (const p of previews) {
        console.log(`# ${p.task_id.slice(0, 8)}  ${p.kind}  ${p.repo ?? "-"}`);
        if (!p.prompt) {
          console.log("  (no prompt builder for this kind)\n");
          continue;
        }
        console.log(`## system\n${p.prompt.system}\n`);
        console.log(`## user\n${p.prompt.user}\n`);
        if (p.prompt.max_output_tokens) console.log(`## max_output_tokens\n${p.prompt.max_output_tokens}\n`);
        console.log("---");
      }
      return;
    }

    const report = await dispatchPendingTasks(db, {
      provider: opts.provider,
      model: opts.model,
      kinds: opts.kind.length > 0 ? opts.kind : undefined,
      repo: opts.repo,
      maxTasks: parseInt(opts.max, 10),
      dryRun: Boolean(opts.dryRun),
    });
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(formatDispatchReport(report));
  });

maintenanceCmd
  .command("quarantine-generated")
  .description("Preview memories supported only by generated messages; preserve them outside injection")
  .option("--apply", "Quarantine matching memories with reversible audit snapshots")
  .action(async (opts) => {
    const { quarantineGeneratedMemories } = await import("./maintenance/provenance.js");
    const ids = quarantineGeneratedMemories(initDb(), Boolean(opts.apply));
    console.log(JSON.stringify({ applied: Boolean(opts.apply), count: ids.length, memory_ids: ids }, null, 2));
  });

maintenanceCmd
  .command("cleanup")
  .description("Run deterministic, LLM-free cleanup for duplicate, low-quality, stale, and mis-scoped memories")
  .option("--apply", "Persist changes (default is dry-run)")
  .option("--only <action>", "Restrict to one action: dedupe_exact_merge|reject_fragment_candidate|promote_repeat_correction|suppress_unproductive_command|globalize_cross_repo|reject_test_fixture_repo|reject_invalid_scope|reject_generic_scanned_tooling|reject_agent_authored")
  .option("--revert <run-id>", "Revert a previous cleanup run (id or 8-char prefix)")
  .option("--list", "List recent cleanup runs")
  .option("--json", "Emit the raw JSON report")
  .action(async (opts) => {
    const { runDeterministicCleanup, formatCleanupReport, revertCleanupRun, listCleanupRuns } = await import("./maintenance/cleanup.js");
    const db = initDb();

    if (opts.list) {
      const runs = listCleanupRuns(db);
      if (opts.json) {
        console.log(JSON.stringify(runs, null, 2));
        return;
      }
      if (runs.length === 0) {
        console.log("No cleanup runs recorded.");
        return;
      }
      for (const r of runs) {
        const flag = r.reverted === r.total && r.total > 0 ? " [reverted]" : r.reverted > 0 ? ` [partial-revert ${r.reverted}/${r.total}]` : "";
        const actions = Object.entries(r.by_action).map(([k, v]) => `${k}=${v}`).join(" ");
        console.log(`${r.run_id.slice(0, 8)}  ${r.finished_at.slice(0, 19)}  total=${r.total}  ${actions}${flag}`);
      }
      return;
    }

    if (opts.revert) {
      const all = listCleanupRuns(db, 10_000);
      const match = all.find((r) => r.run_id === opts.revert || r.run_id.startsWith(opts.revert));
      if (!match) {
        console.error(`No cleanup run matching "${opts.revert}".`);
        process.exit(1);
      }
      const result = revertCleanupRun(db, match.run_id);
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log(`Reverted ${result.reverted} entries from run ${result.run_id.slice(0, 8)}; skipped ${result.skipped}.`);
      for (const [reason, count] of Object.entries(result.reasons)) {
        console.log(`  ${reason}: ${count}`);
      }
      return;
    }

    const report = runDeterministicCleanup(db, {
      dryRun: !opts.apply,
      only: opts.only,
    });
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(formatCleanupReport(report));
  });

maintenanceCmd
  .command("quality")
  .description("Show injection outcome distribution and followed-rate over a window")
  .option("--since <iso>", "Window start (default: last 14 days)")
  .option("--snapshot", "Persist this report as a baseline for later comparison")
  .option("--value-eval", "Include telemetry-derived retrieval eval metrics when snapshotting")
  .option("--note <text>", "Optional note attached to a snapshot")
  .option("--history", "List recent snapshots and the diff against the latest one")
  .option("--json", "Emit raw JSON")
  .action(async (opts) => {
    const {
      computeQualityReport,
      formatQualityReport,
      recordQualitySnapshot,
      listQualitySnapshots,
      diffQualitySnapshots,
    } = await import("./maintenance/quality.js");
    const db = initDb();

    if (opts.history) {
      const snaps = listQualitySnapshots(db);
      if (opts.json) {
        console.log(JSON.stringify(snaps, null, 2));
        return;
      }
      if (snaps.length === 0) {
        console.log("No quality snapshots recorded.");
        return;
      }
      for (const s of snaps) {
        const rate = s.followed_rate_resolved != null ? `${(s.followed_rate_resolved * 100).toFixed(1)}%` : "n/a";
        const valueRecall = `${(s.value_eval_recall_at_k * 100).toFixed(1)}%`;
        console.log(`${s.taken_at.slice(0, 19)}  followed=${rate}  value_recall=${valueRecall}  value_cases=${s.value_eval_cases}  resolved=${s.injections_resolved}  history=${s.history_injections_total}  rules=${s.active_rule_count}  cand=${s.candidate_correction_count}${s.notes ? `  (${s.notes})` : ""}`);
      }
      if (snaps.length >= 2) {
        const diff = diffQualitySnapshots(snaps[snaps.length - 1], snaps[0]);
        console.log("");
        console.log(`Δ since first snapshot (${diff.days_apart.toFixed(1)}d):`);
        console.log(`  followed rate:   ${diff.followed_rate_delta_pp >= 0 ? "+" : ""}${diff.followed_rate_delta_pp.toFixed(1)}pp`);
        console.log(`  resolved:        ${diff.resolved_delta >= 0 ? "+" : ""}${diff.resolved_delta}`);
        console.log(`  followed:        ${diff.followed_delta >= 0 ? "+" : ""}${diff.followed_delta}`);
        console.log(`  contradicted:    ${diff.contradicted_delta >= 0 ? "+" : ""}${diff.contradicted_delta}`);
        console.log(`  active rules:    ${diff.active_rule_delta >= 0 ? "+" : ""}${diff.active_rule_delta}`);
        console.log(`  candidates:      ${diff.candidate_delta >= 0 ? "+" : ""}${diff.candidate_delta}`);
        console.log(`  history injects: ${diff.history_injections_delta >= 0 ? "+" : ""}${diff.history_injections_delta}`);
        console.log(`  history snippets:${diff.history_snippets_delta >= 0 ? "+" : ""}${diff.history_snippets_delta}`);
        console.log(`  value cases:     ${diff.value_eval_cases_delta >= 0 ? "+" : ""}${diff.value_eval_cases_delta}`);
        console.log(`  value recall:    ${diff.value_eval_recall_at_k_delta_pp >= 0 ? "+" : ""}${diff.value_eval_recall_at_k_delta_pp.toFixed(1)}pp`);
        console.log(`  value mrr:       ${diff.value_eval_mrr_delta >= 0 ? "+" : ""}${diff.value_eval_mrr_delta.toFixed(3)}`);
        console.log(`  value override:  ${diff.value_eval_override_rate_delta_pp >= 0 ? "+" : ""}${diff.value_eval_override_rate_delta_pp.toFixed(1)}pp`);
      }
      return;
    }

    const report = computeQualityReport(db, { sinceIso: opts.since });

    if (opts.snapshot) {
      const valueEval = opts.valueEval
        ? summarizeValueRetrievalEval(await runValueRetrievalEval(db, {
          sinceIso: report.window_start,
        }))
        : undefined;
      const row = recordQualitySnapshot(db, report, opts.note, valueEval);
      if (opts.json) {
        console.log(JSON.stringify({ snapshot: row, report }, null, 2));
        return;
      }
      console.log(formatQualityReport(report));
      console.log("");
      console.log(`Recorded snapshot ${row.id.slice(0, 8)} at ${row.taken_at.slice(0, 19)}`);
      return;
    }

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(formatQualityReport(report));
  });

maintenanceCmd
  .command("value-backfill")
  .description("Backfill memory value events from historical injection outcomes")
  .option("--since <iso>", "Only backfill injections at or after this timestamp")
  .option("--apply", "Persist changes (default is dry-run)")
  .option("--json", "Emit raw JSON report")
  .action(async (opts) => {
    const {
      backfillMemoryValueEvents,
      formatMemoryValueBackfillReport,
    } = await import("./models/memory-value.js");
    const db = initDb();
    const report = backfillMemoryValueEvents(db, {
      sinceIso: opts.since,
      dryRun: !opts.apply,
    });
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(formatMemoryValueBackfillReport(report));
  });

maintenanceCmd
  .command("usage")
  .description("Summarize LLM API usage (tokens, cost) across recent maintenance runs")
  .option("--since <iso>", "Window start (default: last 30 days)")
  .option("--limit <n>", "Recent-call rows to show", "10")
  .option("--json", "Emit raw JSON summary")
  .action(async (opts) => {
    const { summarizeUsage, formatUsageReport } = await import("./llm/usage.js");
    const db = initDb();
    const summary = summarizeUsage(db, {
      sinceIso: opts.since,
      recentLimit: parseInt(opts.limit, 10),
    });
    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    console.log(formatUsageReport(summary));
  });

async function readStdinKey(): Promise<string | null> {
  const raw = await readStdinText();
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function readStdinText(): Promise<string | null> {
  if (process.stdin.isTTY) return null;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf-8");
  return text.length > 0 ? text : null;
}

// --- Helpers ---

function loadSyncConfig(): SyncConfig | null {
  const url = process.env.RECALL_SYNC_URL;
  const key = process.env.RECALL_SYNC_KEY;
  if (!url || !key) return null;
  return {
    remote_url: url,
    api_key: key,
    team_id: process.env.RECALL_TEAM_ID,
    auto_sync: false,
    sync_interval_seconds: 300,
  };
}

function formatSetupStep(step: { enabled: boolean; ok: boolean; message: string }) {
  if (!step.enabled) return `skipped (${step.message})`;
  return step.ok ? `ok (${step.message})` : `error (${step.message})`;
}

const AGENT_LABELS: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  "github-copilot": "GitHub Copilot",
  opencode: "opencode",
  cursor: "Cursor",
  windsurf: "Windsurf",
  "gemini-cli": "Gemini CLI",
  qwen: "Qwen",
};

function formatAgentName(agent: string) {
  return AGENT_LABELS[agent] ?? agent;
}

function collectAgents(value: string, previous: string[]) {
  return [...previous, value];
}

function collectMemoryIds(value: string, previous: string[]) {
  return [...previous, value];
}

function resolveMemoryIdPrefixes(prefixes: string[]): string[] {
  const db = initDb();
  return prefixes.map((prefix) => {
    const mem = findByPrefix(db, prefix);
    if (!mem) throw new Error(`Memory not found: ${prefix}`);
    return mem.id;
  });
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

async function confirmLocalDataPurge(): Promise<boolean> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    console.log(
      "This permanently erases Recall databases, backups, logs, model caches, " +
      "Keychain credentials, generated repo context, daemon service, hooks, rules, and MCP registrations.",
    );
    const answer = await rl.question('Type "PURGE" to continue: ');
    return answer.trim() === "PURGE";
  } finally {
    rl.close();
  }
}

function printLocalDataPurgeResult(result: LocalDataPurgeResult): void {
  console.log(result.dry_run ? "Recall local data purge plan:" : "Recall local data purge:");
  for (const action of result.actions) {
    const detail = action.detail ? ` (${action.detail})` : "";
    console.log(`  ${action.status.padEnd(8)} ${action.target}${detail}`);
  }
  if (result.dry_run) {
    console.log("No changes made. Run with --yes to permanently erase these items.");
  } else if (result.failures === 0) {
    console.log("Local Recall data erased.");
  } else {
    console.error(`Purge incomplete: ${result.failures} action(s) failed.`);
  }
}

function findByPrefix(db: ReturnType<typeof initDb>, prefix: string) {
  // Try exact match first
  const exact = getMemory(db, prefix);
  if (exact) return exact;

  // Try prefix match
  const all = listMemories(db);
  const matches = all.filter((m) => m.id.startsWith(prefix));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    console.error(`Ambiguous prefix "${prefix}". Matches:`);
    for (const m of matches) console.error(`  ${m.id}`);
    process.exit(1);
  }
  return undefined;
}

export { program };

export function isDirectCliInvocation(moduleUrl: string, argvPath?: string): boolean {
  if (!argvPath) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(argvPath);
  } catch {
    return false;
  }
}

if (isDirectCliInvocation(import.meta.url, process.argv[1])) {
  setCloudQueryBackgroundEnabled(false);
  await program.parseAsync(process.argv);
}
