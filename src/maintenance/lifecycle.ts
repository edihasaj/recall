import { withMemoryIndexLock } from "../embeddings/index-lock.js";
import type { RecallDb } from "../db/client.js";
import {
  bootstrapEmbeddings,
  loadEmbeddingConfigFromEnv,
  rebuildEmbeddingIndexResponsive,
  verifyEmbeddings,
} from "../embeddings/embeddings.js";
import { bootstrapHistoryEmbeddings, verifyHistoryEmbeddings } from "../history/retrieval.js";
import { pruneMemories } from "../pruning/pruner.js";
import { enqueueMaintenanceTasks } from "./tasks.js";
import {
  loadMaintenanceConfigFromEnv,
  type MaintenanceConfig,
  type MaintenanceResult,
} from "./lifecycle-config.js";
import {
  promoteRepetitionCandidates,
  pruneOldActivityEvents,
  pruneOldFeedbackEvents,
  pruneOldHookCalls,
  pruneOldImplicitSignals,
  reconcileScannedMemories,
} from "./lifecycle-pruning.js";
import { runSqliteMaintenance } from "./lifecycle-sqlite.js";
import {
  cleanupSessionHistory,
  rollupSessionHistory,
  summarizeHistorySnippets,
} from "./lifecycle-history.js";

export type { MaintenanceConfig, MaintenanceResult } from "./lifecycle-config.js";
export { loadMaintenanceConfigFromEnv } from "./lifecycle-config.js";
export {
  promoteRepetitionCandidates,
  pruneOldActivityEvents,
  pruneOldFeedbackEvents,
  pruneOldHookCalls,
  pruneOldImplicitSignals,
  reconcileScannedMemories,
} from "./lifecycle-pruning.js";
export { runSqliteMaintenance } from "./lifecycle-sqlite.js";
export {
  cleanupSessionHistory,
  rollupSessionHistory,
  summarizeHistorySnippets,
} from "./lifecycle-history.js";

export async function runMaintenanceCycle(
  db: RecallDb,
  config: MaintenanceConfig = loadMaintenanceConfigFromEnv(),
): Promise<MaintenanceResult> {
  const prune = pruneMemories(db, {
    candidate_unconfirmed_days: config.candidate_unconfirmed_days,
    candidate_max_age_days: config.candidate_max_age_days,
    stale_days: config.stale_days,
    min_health_score: config.min_health_score,
    rejected_retention_days: config.rejected_retention_days,
    transient_retention_days: config.transient_retention_days,
  });
  const scannedMemoryCleanup = reconcileScannedMemories(db);
  const candidates_promoted = promoteRepetitionCandidates(db);

  const activity_pruned = pruneOldActivityEvents(db, config.activity_retention_days);
  const hook_calls_pruned = pruneOldHookCalls(db, config.hook_call_retention_days);
  const feedback_pruned = pruneOldFeedbackEvents(db, config.feedback_retention_days);
  const signals_pruned = pruneOldImplicitSignals(db, config.signal_retention_days);
  const sqliteMaintenance = runSqliteMaintenance(db, config);

  let embeddings_refreshed = 0;
  let vector_rows_rebuilt = 0;
  let lexical_rows_rebuilt = 0;
  let embedding_stale = 0;
  let vector_drift = 0;
  let lexical_drift = 0;
  const history_snippets_created = rollupSessionHistory(db);
  const history_summaries_created = summarizeHistorySnippets(db);
  const history_session_deleted = cleanupSessionHistory(db, config.history_session_retention_days);
  let history_embeddings_refreshed = 0;
  let history_vector_drift = 0;
  let history_lexical_drift = 0;

  const embeddingConfig = loadEmbeddingConfigFromEnv();
  if (embeddingConfig) {
    await withMemoryIndexLock(db, async () => {
      const verify = verifyEmbeddings(db, embeddingConfig);
      embedding_stale = verify.stale;
      vector_drift = verify.index_drift;
      lexical_drift = verify.lexical_drift;

      if (embedding_stale > 0) {
        embeddings_refreshed = await bootstrapEmbeddings(db, embeddingConfig);
      }

      if (vector_drift !== 0 || lexical_drift !== 0) {
        const rebuilt = await rebuildEmbeddingIndexResponsive(db, embeddingConfig);
        vector_rows_rebuilt = rebuilt.vector_rows;
        lexical_rows_rebuilt = rebuilt.lexical_rows;
      }
    });

    const historyVerify = verifyHistoryEmbeddings(db, embeddingConfig);
    history_vector_drift = historyVerify.index_drift;
    history_lexical_drift = historyVerify.lexical_drift;
    if (
      historyVerify.stale > 0 ||
      history_snippets_created > 0 ||
      history_summaries_created > 0 ||
      history_session_deleted > 0
    ) {
      history_embeddings_refreshed = await bootstrapHistoryEmbeddings(db, embeddingConfig);
    }
  }

  const tasks = config.llm_tasks_enabled
    ? await enqueueMaintenanceTasks(db, config.llm_task_config)
    : {
        tasks_enqueued: 0,
        per_kind: {},
        expired_leases_swept: 0,
        dropped_over_cap: 0,
        expired_pending_tasks: 0,
        invalid_tasks_abandoned: 0,
      };

  return {
    prune_total: prune.total,
    stale_archived: prune.stale_archived.length,
    unconfirmed_candidates_archived: prune.unconfirmed_archived.length,
    rejected_pruned: prune.rejected_pruned.length,
    transient_pruned: prune.transient_pruned.length,
    unhealthy_demoted: prune.unhealthy_demoted.length,
    scanned_memories_normalized: scannedMemoryCleanup.normalized,
    scanned_memories_demoted: scannedMemoryCleanup.demoted,
    scanned_memories_rejected: scannedMemoryCleanup.rejected,
    activity_pruned,
    hook_calls_pruned,
    feedback_pruned,
    signals_pruned,
    embeddings_refreshed,
    vector_rows_rebuilt,
    lexical_rows_rebuilt,
    embedding_stale,
    vector_drift,
    lexical_drift,
    history_snippets_created,
    history_summaries_created,
    history_session_deleted,
    history_embeddings_refreshed,
    history_vector_drift,
    history_lexical_drift,
    candidates_promoted,
    sqlite_analyze_ran: sqliteMaintenance.analyze_ran,
    sqlite_optimize_ran: sqliteMaintenance.optimize_ran,
    sqlite_checkpoint_ran: sqliteMaintenance.checkpoint_ran,
    sqlite_vacuum_ran: sqliteMaintenance.vacuum_ran,
    sqlite_page_count: sqliteMaintenance.page_count,
    sqlite_freelist_count: sqliteMaintenance.freelist_count,
    maintenance_tasks_enqueued: tasks.tasks_enqueued,
    maintenance_leases_swept: tasks.expired_leases_swept,
    maintenance_tasks_dropped: tasks.dropped_over_cap,
    maintenance_tasks_expired: tasks.expired_pending_tasks,
    maintenance_tasks_invalid: tasks.invalid_tasks_abandoned,
  };
}
