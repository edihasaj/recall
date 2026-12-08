import { Command } from "commander";
import { initDb } from "../db/client.js";
import { computeMetrics, formatMetricsReport, startEvalSession, endEvalSession } from "../eval/harness.js";
import {
  formatRetrievalEvalReport,
  formatValueRetrievalEvalReport,
  loadRetrievalEvalFile,
  runRetrievalEval,
  runValueRetrievalEval,
  summarizeValueRetrievalEval,
} from "../eval/retrieval.js";

export function registerEvalCommands(program: Command): void {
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
        const { computeQualityReport, recordQualitySnapshot } = await import("../maintenance/quality.js");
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

}
