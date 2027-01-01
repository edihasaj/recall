import { Command } from "commander";
import { initDb } from "../db/client.js";
import { join } from "node:path";
import { getHookCallStats } from "../hooks/calls.js";
import {
  dispatchCodexNotify,
  executeAssistantCompletionHook,
  executePromptHook,
  executeSessionEndHook,
  executeSessionListHook,
  executeSessionStartHook,
  executeToolHook,
  formatInjectionContext,
  formatSessionStartContext,
  parseInteger,
  parseRecentToolCallsOption,
  readClaudeCodePromptInputFromStdin,
  readClaudeCodeSessionEndInputFromStdin,
  readClaudeCodeSessionListInputFromStdin,
  readClaudeCodeSessionStartInputFromStdin,
  readClaudeCodeToolInputFromStdin,
  readCodexPromptInputFromStdin,
  readCodexSessionEndInputFromStdin,
  readCodexSessionListInputFromStdin,
  readCodexSessionStartInputFromStdin,
  readCodexToolInputFromStdin,
  readClaudeCodeAnswerInputFromStdin,
  readCodexAnswerInputFromStdin,
  executeAnswerHook,
} from "./hook.js";
import { findByPrefix, readStdinText } from "./shared.js";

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

export function registerHookCommands(program: Command): void {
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
        const text = formatSessionStartContext(result);
        if (text) {
          const output = {
            hookSpecificOutput: {
              hookEventName: "SessionStart",
              additionalContext: text,
            },
          };
          process.stdout.write(`${JSON.stringify(output)}\n`);
        }
      }
    }));

  hookCmd
    .command("session-list")
    .description("Give one extra part of the session-start memory list")
    .requiredOption("--part <n>", "Part number (2, 3 or 4)")
    .option("--session <id>", "Session ID")
    .option("--agent <agent>", "Agent name")
    .option("--repo <repo>", "Repository slug")
    .option("--repo-path <path>", "Repository path")
    .option("--path <path>", "File path context")
    .option("--claude-code-stdin", "Read Claude Code hook JSON from stdin")
    .option("--codex-stdin", "Read Codex hook JSON from stdin")
    .action(safeHookAction("session-list", async (opts) => {
      const stdinAgent = opts.claudeCodeStdin ? "claude-code" : opts.codexStdin ? "codex" : null;
      const part = parseInteger(opts.part, "part");
      const input = stdinAgent === "claude-code"
        ? await readClaudeCodeSessionListInputFromStdin(part)
        : stdinAgent === "codex"
          ? await readCodexSessionListInputFromStdin(part)
          : {
              session_id: opts.session,
              agent: opts.agent,
              repo: opts.repo,
              repo_path: opts.repoPath,
              path: opts.path,
              part,
            };
      const result = await executeSessionListHook(input);
      if (stdinAgent && result.text) {
        const output = {
          hookSpecificOutput: {
            hookEventName: "SessionStart",
            additionalContext: result.text,
          },
        };
        process.stdout.write(`${JSON.stringify(output)}\n`);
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
    .command("answer")
    .description("Note what the agent finished at the end of a turn")
    .option("--session <id>", "Session ID")
    .option("--agent <agent>", "Agent name")
    .option("--repo-path <path>", "Repository path")
    .option("--claude-code-stdin", "Read Claude Code hook JSON from stdin")
    .option("--codex-stdin", "Read Codex hook JSON from stdin")
    .action(safeHookAction("answer", async (opts) => {
      const input = opts.claudeCodeStdin
        ? await readClaudeCodeAnswerInputFromStdin()
        : opts.codexStdin
          ? await readCodexAnswerInputFromStdin()
          : { session_id: opts.session, agent: opts.agent, repo_path: opts.repoPath };
      await executeAnswerHook(input);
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

}
