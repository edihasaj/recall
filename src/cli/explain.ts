import { Command } from "commander";
import { initDb } from "../db/client.js";
import {
  describeCaptureTask,
  explainCapture,
  excerptForReceipt,
  listCaptureReceipts,
  memoryStatusesForReceipt,
  type CaptureReceipt,
  type ExplainResult,
} from "../capture/receipts.js";

function firstLine(result: ExplainResult): string {
  switch (result.reason_code) {
    case "stored_candidate":
      return "This would be stored as a candidate (stored_candidate).";
    case "stored_active":
      return "This would be stored as an active memory (stored_active).";
    case "queued_for_extraction":
    case "already_queued":
      return `This would be queued for extraction (${result.reason_code}).`;
    case "duplicate_of_existing":
      return "This would be recorded as a duplicate of an existing memory (duplicate_of_existing).";
    default:
      return `This would not be saved (${result.reason_code}).`;
  }
}

function receiptDetail(db: ReturnType<typeof initDb>, r: CaptureReceipt): string {
  const parts = [`${r.created_at}  repo:${r.repo ?? "-"}  ${r.stage}/${r.outcome}  ${r.reason_code}  hash:${r.prompt_hash.slice(0, 12)}  ${excerptForReceipt(db, r)}`];
  if (r.outcome === "queued" && r.task_id) {
    const task = describeCaptureTask(db, r.task_id);
    if (task) {
      parts.push(task.state === "failed" && task.failure_reason
        ? `  task ${(task.task_id ?? "").slice(0, 8)}: failed (${task.status}) — ${task.failure_reason}`
        : `  task ${(task.task_id ?? "").slice(0, 8)}: ${task.state} (${task.status ?? "missing"})`);
    }
  }
  const statuses = memoryStatusesForReceipt(db, r);
  if (Object.keys(statuses).length > 0) {
    parts.push(`  memories: ${Object.entries(statuses).map(([id, s]) => `${id.slice(0, 8)}=${s}`).join(", ")}`);
  }
  return parts.join("\n");
}

export function registerExplainCommands(program: Command): void {
  program
    .command("explain [text]")
    .description("Explain what Recall would do with a sentence, without writing anything or calling an LLM")
    .option("-r, --repo <repo>", "Repo context (owner/name) for the duplicate check")
    .option("--last [n]", "List recent capture receipts instead (default 20)")
    .option("--json", "Output JSON")
    .action(async (text: string | undefined, opts: { repo?: string; last?: string | true; json?: boolean }) => {
      const db = initDb();
      if (opts.last !== undefined) {
        const n = opts.last === true ? 20 : Math.max(1, parseInt(String(opts.last), 10) || 20);
        const receipts = listCaptureReceipts(db, undefined, n);
        if (opts.json) {
          console.log(JSON.stringify(receipts.map((r) => ({
            ...r, excerpt: excerptForReceipt(db, r),
            task: r.outcome === "queued" ? describeCaptureTask(db, r.task_id) : null,
            memory_statuses: memoryStatusesForReceipt(db, r),
          })), null, 2));
          return;
        }
        if (receipts.length === 0) {
          console.log("No capture receipts yet.");
          return;
        }
        for (const r of receipts) console.log(receiptDetail(db, r));
        return;
      }
      if (!text) {
        console.error('Usage: recall explain "<text>" [--repo owner/name] [--json]  or  recall explain --last [n]');
        process.exitCode = 2;
        return;
      }
      const result = await explainCapture(db, text, { repo: opts.repo });
      if (opts.json) {
        console.log(JSON.stringify({
          ...result,
          past_receipts: result.past_receipts.map((r) => ({
            ...r, excerpt: excerptForReceipt(db, r),
            task: r.outcome === "queued" ? describeCaptureTask(db, r.task_id) : null,
            memory_statuses: memoryStatusesForReceipt(db, r),
          })),
        }, null, 2));
        return;
      }
      console.log(firstLine(result));
      console.log(result.explanation);
      console.log(`prompt_hash: ${result.prompt_hash}`);
      if (result.past_receipts.length > 0) {
        console.log("\nPast receipts for this prompt:");
        for (const r of result.past_receipts) console.log(`  ${receiptDetail(db, r).replace(/\n/g, "\n  ")}`);
      }
    });
}
