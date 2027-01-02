import { execFile } from "node:child_process";
import type { RecallDb } from "../db/client.js";
import { emit as emitEvent } from "./events.js";
import { loadMaintenanceConfigFromEnv, runMaintenanceCycle } from "../maintenance/lifecycle.js";
import { formatMaintenanceSummary, shouldLogMaintenance } from "../maintenance/logging.js";
import { dispatchPendingTasks, parseDispatcherKinds } from "../maintenance/dispatcher.js";
import { nextWaitingAt } from "../maintenance/task-queue.js";
import {
  dispatchBatchNeedsContinuation,
  dispatcherDormantMessage,
  dispatchRounds,
  maintenanceCreatedDispatchableTasks,
  scheduleDispatcherStartupWake,
} from "../maintenance/dispatch-scheduling.js";
import { runDeterministicCleanup } from "../maintenance/cleanup.js";
import { computeQualityReport, listQualitySnapshots, recordQualitySnapshot } from "../maintenance/quality.js";
import { runValueRetrievalEval, summarizeValueRetrievalEval } from "../eval/retrieval.js";
import { ownConfigIssue, resolveLlmProvider } from "../credentials/keychain.js";
import { countContradictionCandidates, detectContradictions } from "../contradictions/detector.js";
import type { ReliabilityProbeResult } from "../reliability/probe.js";
import {
  loadReliabilityVerdictConfigFromEnv,
  readReliabilityVerdict,
  reliabilityVerdictDataDir,
  runReliabilityVerdictCycle,
  type ReliabilityVerdict,
} from "../reliability/verdict.js";

let db: RecallDb;
let cliPath = "";

const maintenanceConfig = loadMaintenanceConfigFromEnv();
let maintenanceRunning = false;

const dispatcherConfig = {
  enabled: process.env.RECALL_DISPATCHER_ENABLED !== "false",
  intervalSeconds: parseInt(process.env.RECALL_DISPATCHER_INTERVAL_SECONDS ?? "86400", 10),
  maxTasksPerRun: parseInt(process.env.RECALL_DISPATCHER_MAX_TASKS_PER_RUN ?? "5", 10),
};

const cleanupConfig = {
  enabled: process.env.RECALL_CLEANUP_ENABLED !== "false",
  intervalSeconds: parseInt(process.env.RECALL_CLEANUP_INTERVAL_SECONDS ?? "86400", 10),
};
let cleanupRunning = false;

const qualitySnapshotConfig = {
  enabled: process.env.RECALL_QUALITY_SNAPSHOT_ENABLED !== "false",
  intervalSeconds: parseInt(process.env.RECALL_QUALITY_SNAPSHOT_INTERVAL_SECONDS ?? "604800", 10),
};
let qualitySnapshotRunning = false;

const reliabilityProbeConfig = {
  enabled: process.env.RECALL_RELIABILITY_PROBE_ENABLED !== "false",
  intervalSeconds: parseInt(process.env.RECALL_RELIABILITY_PROBE_INTERVAL_SECONDS ?? "86400", 10),
  realEmbeddings: process.env.RECALL_RELIABILITY_PROBE_REAL_EMBEDDINGS !== "false",
};
let reliabilityProbeRunning = false;
let lastReliabilityProbe: ReliabilityProbeResult | null = null;

const parsedBackgroundContradictionLimit = parseInt(
  process.env.RECALL_BACKGROUND_CONTRADICTION_LIMIT ?? "2000",
  10,
);
const backgroundContradictionLimit = Number.isFinite(parsedBackgroundContradictionLimit)
  ? Math.max(0, parsedBackgroundContradictionLimit)
  : 2000;

function scheduleMaintenanceLoop() {
  if (!maintenanceConfig.enabled) return;

  const run = async () => {
    if (maintenanceRunning) return;
    maintenanceRunning = true;
    try {
      const result = await runMaintenanceCycle(db, maintenanceConfig);
      if (shouldLogMaintenance(result)) {
        console.log(formatMaintenanceSummary(result));
      }
      if (maintenanceCreatedDispatchableTasks(result)) {
        wakeDispatcherDebounced();
      }
    } catch (error) {
      const message = error instanceof Error ? error.stack ?? error.message : String(error);
      console.error(`[recall] maintenance failed: ${message}`);
    } finally {
      maintenanceRunning = false;
    }
  };

  const intervalMs = Math.max(30, maintenanceConfig.interval_seconds) * 1000;
  // Defer first run so startup health checks can succeed before embedding
  // verification or history refresh work can occupy the event loop.
  setTimeout(() => void run(), intervalMs).unref?.();
  const timer = setInterval(() => {
    void run();
  }, intervalMs);
  timer.unref?.();
}

let dispatcherDormantLogged = false;

/** When the next task that has to wait can be taken. */
async function dispatchRound(): Promise<string | null> {
  const provider = resolveLlmProvider();
  if (provider == null) {
    if (!dispatcherDormantLogged) {
      console.log(dispatcherDormantMessage(ownConfigIssue()));
      dispatcherDormantLogged = true;
    }
    return null;
  }
  dispatcherDormantLogged = false;

  const kinds = parseDispatcherKinds(process.env.RECALL_DISPATCHER_KINDS);
  const started = new Date();
  try {
    const report = await dispatchPendingTasks(db, { kinds, maxTasks: dispatcherConfig.maxTasksPerRun });
    if (report.attempted > 0 || report.applied > 0) {
      console.log(
        `[recall] dispatcher ${report.provider}: attempted=${report.attempted} applied=${report.applied} rejected=${report.rejected} released=${report.released}`,
      );
      emitEvent("dispatcher.tick", {
        provider: report.provider ?? "unknown",
        attempted: report.attempted,
        applied: report.applied,
        rejected: report.rejected,
      });
    }
    if (dispatchBatchNeedsContinuation(report, dispatcherConfig.maxTasksPerRun)) {
      wakeDispatcherDebounced();
    }
  } catch (error) {
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    console.error(`[recall] dispatcher failed: ${message}`);
  }
  return nextWaitingAt(db, started, { kinds, excludeOwnQueued: provider !== "own" });
}

const dispatcherRounds = dispatchRounds(dispatchRound);

/** Wake-up: triggered by the hook after enqueuing a task. */
export function wakeDispatcherDebounced(): void {
  if (dispatcherConfig.enabled) dispatcherRounds.wake();
}

function scheduleDispatcherLoop() {
  if (!dispatcherConfig.enabled) return;
  scheduleDispatcherStartupWake(() => void dispatcherRounds.run());
  const timer = setInterval(() => {
    void dispatcherRounds.run();
  }, Math.max(60, dispatcherConfig.intervalSeconds) * 1000);
  timer.unref?.();
}

function scheduleCleanupLoop() {
  if (!cleanupConfig.enabled) return;

  const run = async () => {
    if (cleanupRunning) return;
    cleanupRunning = true;
    try {
      const report = runDeterministicCleanup(db, { dryRun: false });
      const c = report.counts;
      const total =
        c.dedupe_clusters +
        c.fragment_rejections +
        c.repeat_promotions +
        c.command_suppressions +
        c.globalizations +
        c.test_fixture_rejections +
        c.invalid_scope_rejections +
        c.generic_scanned_tooling_rejections +
        c.agent_authored_rejections;
      if (total > 0) {
        console.log(
          `[recall] cleanup run=${report.run_id.slice(0, 8)} merges=${c.dedupe_clusters}/${c.dedupe_losers} fragments=${c.fragment_rejections} promotions=${c.repeat_promotions} suppress=${c.command_suppressions} globalize=${c.globalizations}/${c.globalize_losers} test_repos=${c.test_fixture_rejections} invalid_scope=${c.invalid_scope_rejections} generic_tooling=${c.generic_scanned_tooling_rejections} agent_authored=${c.agent_authored_rejections}`,
        );
        emitEvent("cleanup.tick", {
          run_id: report.run_id,
          merges: c.dedupe_clusters,
          promotions: c.repeat_promotions,
          suppressions: c.command_suppressions,
        });
      }
      // Surface logical conflicts after each tick. The detector is all-pairs,
      // so never let an automatic maintenance run monopolize the daemon's
      // single event loop on a large store. Explicit CLI/MCP scans remain
      // available when a full scan is intentionally requested.
      const contradictionCandidates = countContradictionCandidates(db);
      const newContradictions = contradictionCandidates <= backgroundContradictionLimit
        ? detectContradictions(db)
        : [];
      if (contradictionCandidates > backgroundContradictionLimit) {
        console.log(
          `[recall] background contradiction scan skipped: ${contradictionCandidates} candidates exceed limit ${backgroundContradictionLimit}`,
        );
      }
      if (newContradictions.length > 0) {
        console.log(
          `[recall] contradictions detected: ${newContradictions.length} new pair(s)`,
        );
        for (const c of newContradictions.slice(0, 5)) {
          console.log(`  [${c.severity}] ${c.contradiction_type}: ${c.description.slice(0, 120)}`);
        }
        for (const c of newContradictions) {
          emitEvent("contradiction.detected", {
            contradiction_id: c.id,
            memory_a: c.memory_a_id,
            memory_b: c.memory_b_id,
            severity: c.severity,
          });
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.stack ?? error.message : String(error);
      console.error(`[recall] cleanup failed: ${message}`);
    } finally {
      cleanupRunning = false;
    }
  };

  // Defer the first run so we don't fight startup migrations.
  setTimeout(() => void run(), 30_000).unref?.();
  const timer = setInterval(() => {
    void run();
  }, Math.max(60, cleanupConfig.intervalSeconds) * 1000);
  timer.unref?.();
}

function scheduleQualitySnapshotLoop() {
  if (!qualitySnapshotConfig.enabled) return;

  const intervalMs = Math.max(60, qualitySnapshotConfig.intervalSeconds) * 1000;

  const run = async () => {
    if (qualitySnapshotRunning) return;
    qualitySnapshotRunning = true;
    try {
      // Only snapshot if the most recent snapshot is older than the interval.
      const last = listQualitySnapshots(db, 1)[0];
      if (last) {
        const ageMs = Date.now() - new Date(last.taken_at).getTime();
        if (ageMs < intervalMs) return;
      }
      const report = computeQualityReport(db);
      const valueEval = summarizeValueRetrievalEval(await runValueRetrievalEval(db));
      const row = recordQualitySnapshot(db, report, "auto", valueEval);
      console.log(
        `[recall] quality snapshot ${row.id.slice(0, 8)} followed=${row.followed_rate_resolved != null ? (row.followed_rate_resolved * 100).toFixed(1) + "%" : "n/a"} value_recall=${(row.value_eval_recall_at_k * 100).toFixed(1)}% value_cases=${row.value_eval_cases} resolved=${row.injections_resolved} history=${row.history_injections_total} rules=${row.active_rule_count} cand=${row.candidate_correction_count}`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.stack ?? error.message : String(error);
      console.error(`[recall] quality snapshot failed: ${message}`);
    } finally {
      qualitySnapshotRunning = false;
    }
  };

  setTimeout(() => void run(), 60_000).unref?.();
  // Re-check hourly; the age gate keeps actual writes weekly.
  const timer = setInterval(() => void run(), 3600 * 1000);
  timer.unref?.();
}

function scheduleReliabilityProbeLoop() {
  if (!reliabilityProbeConfig.enabled) return;
  const run = async () => {
    if (reliabilityProbeRunning) return;
    reliabilityProbeRunning = true;
    try {
      lastReliabilityProbe = await runReliabilityProbeSubprocess(
        reliabilityProbeConfig.realEmbeddings,
      );
      console.log(
        `[recall] reliability probe ok=${lastReliabilityProbe.ok} db=${lastReliabilityProbe.database_integrity} backup=${lastReliabilityProbe.backup_integrity} canary=${lastReliabilityProbe.canary_ok} measured=${lastReliabilityProbe.reliability_overall} duration_ms=${lastReliabilityProbe.duration_ms}`,
      );
    } catch (error) {
      console.error(`[recall] reliability probe failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      reliabilityProbeRunning = false;
    }
  };
  setTimeout(() => void run(), 120_000).unref?.();
  const timer = setInterval(
    () => void run(),
    Math.max(300, reliabilityProbeConfig.intervalSeconds) * 1000,
  );
  timer.unref?.();
}

let lastReliabilityVerdict: ReliabilityVerdict | null = null;
let reliabilityVerdictNotify = false;
let reliabilityVerdictRunning = false;

// Persists the measured 14-day reliability verdict daily so a FAIL that lasts
// for weeks is surfaced (stderr, /health, doctor). The daemon never posts
// desktop notifications itself: AppleScript notifications are attributed to
// Script Editor. The Recall app reads `/health` and notifies natively.
function scheduleReliabilityVerdictLoop() {
  const config = loadReliabilityVerdictConfigFromEnv();
  const dataDir = reliabilityVerdictDataDir();
  lastReliabilityVerdict = readReliabilityVerdict(dataDir);
  // A cached verdict may reflect the previous build or an already fixed check.
  // Keep it visible to diagnostics, but wait for a fresh measurement to alert.
  reliabilityVerdictNotify = false;
  if (!config.enabled) return;
  const run = async () => {
    if (reliabilityVerdictRunning) return;
    reliabilityVerdictRunning = true;
    try {
      lastReliabilityVerdict = await runReliabilityVerdictCycle(db, dataDir);
      reliabilityVerdictNotify = config.notify;
      console.log(
        `[recall] reliability verdict overall=${lastReliabilityVerdict.overall} fail_days=${lastReliabilityVerdict.consecutive_fail_days} sustained=${lastReliabilityVerdict.sustained_fail}`,
      );
    } catch (error) {
      console.error(`[recall] reliability verdict failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      reliabilityVerdictRunning = false;
    }
  };
  setTimeout(() => void run(), config.delayMs).unref?.();
  const timer = setInterval(() => void run(), config.intervalMs);
  timer.unref?.();
}

// The start of the service makes the backup of the day, and it can run for weeks. Made in a process of its own, because
// hooks would wait for a large store. A day that has its backup gets no second one.
const BACKUP_INTERVAL_MS = 6 * 3_600_000;

function scheduleDailyBackupLoop() {
  const timer = setInterval(() => {
    execFile(process.execPath, [cliPath, "db", "backup"], { env: process.env, timeout: 600_000 }, (error) => {
      if (error) console.error(`[recall] daily backup failed: ${error.message}`);
    });
  }, BACKUP_INTERVAL_MS);
  timer.unref?.();
}

function runReliabilityProbeSubprocess(realEmbeddings: boolean): Promise<ReliabilityProbeResult> {
  const args = [cliPath, "reliability", "--probe"];
  if (realEmbeddings) args.push("--real-embeddings");
  return new Promise((resolve, reject) => {
    execFile(process.execPath, args, {
      env: process.env,
      timeout: 300_000,
      maxBuffer: 2 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`Reliability probe process failed: ${stderr.trim() || error.message}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as ReliabilityProbeResult;
        if (typeof parsed.ok !== "boolean" || typeof parsed.database_integrity !== "boolean") {
          throw new Error("missing reliability probe fields");
        }
        resolve(parsed);
      } catch {
        reject(new Error("Reliability probe process returned invalid JSON"));
      }
    });
  });
}


// The entry file resolves the CLI path: after bundling, this module's
// import.meta.url is a dist/ chunk, not a stable neighbour of dist/cli.js.
export function startBackgroundLoops(recallDb: RecallDb, recallCliPath: string): void {
  db = recallDb;
  cliPath = recallCliPath;
  scheduleMaintenanceLoop();
  scheduleDispatcherLoop();
  scheduleCleanupLoop();
  scheduleQualitySnapshotLoop();
  scheduleReliabilityProbeLoop();
  scheduleReliabilityVerdictLoop();
  scheduleDailyBackupLoop();
}

export function reliabilityState(): { probe: ReliabilityProbeResult | null; verdict: ReliabilityVerdict | null; notify: boolean } {
  return {
    probe: lastReliabilityProbe,
    verdict: lastReliabilityVerdict,
    notify: reliabilityVerdictNotify,
  };
}
