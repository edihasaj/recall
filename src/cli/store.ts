import { Command } from "commander";
import { initDb, getDbPath, resetDb } from "../db/client.js";
import { runRecallSetup } from "../setup/local.js";
import { formatDoctorReport, getDoctorReport } from "../doctor/report.js";
import { ownServerIsFailure } from "../doctor/report-format.js";
import { unregisterStrayApps } from "../doctor/app-registrations.js";
import { ensureDailyBackup, listBackups, restoreBackup } from "../backups/snapshot.js";
import { purgeLocalData, type LocalDataPurgeResult } from "../data/purge.js";
import { formatAgentName, formatSetupStep } from "./shared.js";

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

export function registerStoreCommands(program: Command): void {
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
      if (finalReport.dispatcher?.selected_provider === "own") {
        const { checkOwnLlmServer } = await import("../llm/client.js");
        finalReport.dispatcher.own_server = await checkOwnLlmServer();
        // Answering without a model list is still a server; only a missing or refusing one fails.
        if (ownServerIsFailure(finalReport.dispatcher.own_server)) process.exitCode = 1;
      }
      const codexEntry = finalReport.agents.find((agent) => agent.agent === "codex" && agent.detected);
      if (codexEntry) {
        const { inspectCodexTrust } = await import("../doctor/codex-trust.js");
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

}
