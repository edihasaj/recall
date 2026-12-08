import { Command } from "commander";
import { initDb } from "../db/client.js";
import { recordSignal, getSignalStats } from "../feedback/implicit.js";
import { inferScope } from "../capture/scope.js";
import { createActivityEvent } from "../models/activity.js";
import { findByPrefix } from "./shared.js";

export function registerSearchCommands(program: Command): void {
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
}
