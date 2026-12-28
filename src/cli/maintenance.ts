import { Command } from "commander";
import { initDb } from "../db/client.js";
import { runValueRetrievalEval, summarizeValueRetrievalEval } from "../eval/retrieval.js";
import { readStdinText } from "./shared.js";

async function readStdinKey(): Promise<string | null> {
  const raw = await readStdinText();
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function registerMaintenanceCommands(program: Command): void {
  // --- Tier-2 maintenance tasks ---

  const maintenanceCmd = program
    .command("maintenance")
    .description("Inspect and manage the delegated maintenance task queue");

  maintenanceCmd
    .command("stats")
    .description("Show backlog counts, completion stats, and mean latency")
    .action(async () => {
      const { getTaskStats } = await import("../maintenance/tasks.js");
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
      const { listTasks } = await import("../maintenance/tasks.js");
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
      const { deleteTask, listTasks } = await import("../maintenance/tasks.js");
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
      const { listCredentials } = await import("../credentials/keychain.js");
      const creds = listCredentials();
      if (creds.length === 0) {
        console.log("No API keys configured. Set one with:");
        console.log("  recall maintenance credentials set openai <key>");
        console.log("  recall maintenance credentials set anthropic <key>");
        console.log("  recall maintenance credentials set own --url http://127.0.0.1:11434/v1 --model my-model");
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
    .argument("<provider>", "openai|anthropic|azure|own")
    .argument("[key]", "API key (prompts via stdin if omitted; required for openai/anthropic and for azure unless --stdin-json is used; optional for own)")
    .option("--endpoint <url>", "Azure OpenAI resource endpoint (e.g. https://myresource.openai.azure.com)")
    .option("--deployment <name>", "Azure OpenAI deployment name")
    .option("--api-version <version>", "Azure OpenAI api-version (e.g. 2024-10-21)")
    .option("--url <url>", "Own model server address ending in /v1 (e.g. http://127.0.0.1:11434/v1)")
    .option("--model <name>", "Own model name (e.g. my-model)")
    .option("--key <key>", "Own model server key, if the server wants one (prefer --key-file: this stays in the shell history)")
    .option("--key-file <path>", "File that holds the key of the own model server, read again for each call")
    .option("--body <json>", 'Own model extra request body as a JSON object, e.g. {"reasoning_effort":"none"}')
    .option("--answer-start <text>", "Own model answer prefix for servers that continue a prefilled assistant message")
    .option("--stdin-json", "Read the azure or own config as a JSON object from stdin")
    .action(async (providerArg: string, keyArg: string | undefined, opts) => {
      const { setApiKey, setAzureConfig, setOwnConfig } = await import("../credentials/keychain.js");
      const provider = providerArg === "azure" ? "azure-openai" : providerArg;

      if (provider === "own") {
        let ownConfig;
        if (opts.stdinJson) {
          const body = await readStdinText();
          if (!body) {
            console.error("No JSON payload received on stdin.");
            process.exit(1);
          }
          try {
            ownConfig = JSON.parse(body) as { url: string; model: string; key?: string; key_file?: string; body?: Record<string, unknown>; answer_start?: string };
          } catch (err) {
            console.error(`Failed to parse stdin JSON: ${(err as Error).message}`);
            process.exit(1);
          }
        } else {
          if (!opts.url || !opts.model) {
            console.error(
              "Own model setup requires --url and --model.\n" +
                "Example: recall maintenance credentials set own \\\n" +
                "  --url http://127.0.0.1:11434/v1 \\\n" +
                "  --model my-model",
            );
            process.exit(1);
          }
          ownConfig = {
            url: opts.url,
            model: opts.model,
            key: opts.key ?? keyArg,
            ...(opts.keyFile ? { key_file: opts.keyFile } : {}),
            ...(opts.body ? { body: opts.body } : {}),
            ...(opts.answerStart !== undefined ? { answer_start: opts.answerStart } : {}),
          };
        }
        try {
          setOwnConfig(ownConfig);
          console.log(`Stored own model config in Keychain (service com.recall.llm).`);
          console.log(`  url:   ${ownConfig.url}`);
          console.log(`  model: ${ownConfig.model}`);
        } catch (err) {
          console.error(`Failed to store own model config: ${(err as Error).message}`);
          process.exit(1);
        }
        return;
      }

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
                "  --deployment gpt-6-luna \\\n" +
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

      console.error(`Provider must be "openai", "anthropic", "azure", or "own", got "${providerArg}".`);
      process.exit(1);
    });

  credentialsCmd
    .command("clear")
    .description("Remove provider credentials from the macOS Keychain")
    .argument("<provider>", "openai|anthropic|azure|own")
    .action(async (providerArg: string) => {
      const { deleteApiKey } = await import("../credentials/keychain.js");
      const provider = providerArg === "azure" ? "azure-openai" : providerArg;
      if (provider !== "openai" && provider !== "anthropic" && provider !== "azure-openai" && provider !== "own") {
        console.error(`Provider must be "openai", "anthropic", "azure", or "own", got "${providerArg}".`);
        process.exit(1);
      }
      const removed = deleteApiKey(provider);
      if (removed) console.log(`Removed ${provider} credentials from Keychain.`);
      else console.log(`No ${provider} credentials found in Keychain.`);
    });

  maintenanceCmd
    .command("dispatch")
    .description("Run the daemon-owned dispatcher once against pending maintenance tasks (requires a configured LLM provider)")
    .option("--provider <provider>", "own|anthropic|azure-openai|openai (defaults to whichever is configured)")
    .option("--model <model>", "Model override")
    .option("--kind <kind>", "Restrict to a single task kind (repeatable)", (value: string, acc: string[] = []) => [...acc, value], [] as string[])
    .option("--repo <repo>", "Restrict to a single repo")
    .option("--max <n>", "Max tasks to run this round", "5")
    .option("--dry-run", "Show which tasks would be dispatched; do not call the LLM")
    .option("--preview", "Show the actual prompts that would be sent (no provider needed; no LLM call)")
    .option("--json", "Emit the raw JSON report")
    .action(async (opts) => {
      const { dispatchPendingTasks, formatDispatchReport, buildPrompt } = await import("../maintenance/dispatcher.js");
      const { listTasks } = await import("../maintenance/tasks.js");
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
    .description("Preview memories with non-durable provenance, including generated or agent-written evidence")
    .option("--apply", "Quarantine matching memories with reversible audit snapshots")
    .action(async (opts) => {
      const { quarantineGeneratedMemories } = await import("../maintenance/provenance.js");
      const ids = quarantineGeneratedMemories(initDb(), Boolean(opts.apply));
      console.log(JSON.stringify({ applied: Boolean(opts.apply), reason: "non-durable provenance: generated or agent-written evidence, or task-limited or fixed-reply rules", count: ids.length, memory_ids: ids }, null, 2));
    });

  maintenanceCmd
    .command("cleanup")
    .description("Run deterministic, LLM-free cleanup for duplicate, low-quality, stale, and mis-scoped memories")
    .option("--apply", "Persist changes (default is dry-run)")
    .option("--only <action>", "Restrict to one action: dedupe_exact_merge|reject_fragment_candidate|promote_repeat_correction|suppress_unproductive_command|globalize_cross_repo|reject_test_fixture_repo|reject_invalid_scope|reject_generic_scanned_tooling|reject_agent_authored|quarantine_non_durable (the last runs only when named)")
    .option("--revert <run-id>", "Revert a previous cleanup run (id or 8-char prefix)")
    .option("--list", "List recent cleanup runs")
    .option("--json", "Emit the raw JSON report")
    .action(async (opts) => {
      const { runDeterministicCleanup, formatCleanupReport, revertCleanupRun, listCleanupRuns } = await import("../maintenance/cleanup.js");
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
      } = await import("../maintenance/quality.js");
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
      } = await import("../models/memory-value.js");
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
      const { summarizeUsage, formatUsageReport } = await import("../llm/usage.js");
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

}
