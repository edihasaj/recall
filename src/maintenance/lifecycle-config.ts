import {
  DEFAULT_ENQUEUE_CONFIG,
  type EnqueueConfig,
} from "./tasks.js";

export interface MaintenanceConfig {
  enabled: boolean;
  interval_seconds: number;
  stale_days: number;
  candidate_unconfirmed_days: number;
  candidate_max_age_days: number;
  min_health_score: number;
  activity_retention_days: number;
  hook_call_retention_days: number;
  feedback_retention_days: number;
  signal_retention_days: number;
  rejected_retention_days: number;
  transient_retention_days: number;
  history_session_retention_days: number;
  sqlite_analyze_enabled: boolean;
  sqlite_optimize_enabled: boolean;
  sqlite_wal_checkpoint_enabled: boolean;
  sqlite_wal_truncate_bytes: number;
  sqlite_vacuum_enabled: boolean;
  sqlite_vacuum_min_free_pages: number;
  sqlite_vacuum_min_free_ratio: number;
  llm_tasks_enabled: boolean;
  llm_task_config: EnqueueConfig;
}

export interface MaintenanceResult {
  prune_total: number;
  stale_archived: number;
  unconfirmed_candidates_archived: number;
  rejected_pruned: number;
  transient_pruned: number;
  unhealthy_demoted: number;
  scanned_memories_normalized: number;
  scanned_memories_demoted: number;
  scanned_memories_rejected: number;
  activity_pruned: number;
  hook_calls_pruned: number;
  feedback_pruned: number;
  signals_pruned: number;
  embeddings_refreshed: number;
  vector_rows_rebuilt: number;
  lexical_rows_rebuilt: number;
  embedding_stale: number;
  vector_drift: number;
  lexical_drift: number;
  history_snippets_created: number;
  history_summaries_created: number;
  history_session_deleted: number;
  history_embeddings_refreshed: number;
  history_vector_drift: number;
  history_lexical_drift: number;
  candidates_promoted: number;
  sqlite_analyze_ran: boolean;
  sqlite_optimize_ran: boolean;
  sqlite_checkpoint_ran: boolean;
  sqlite_vacuum_ran: boolean;
  sqlite_page_count: number;
  sqlite_freelist_count: number;
  maintenance_tasks_enqueued: number;
  maintenance_leases_swept: number;
  maintenance_tasks_dropped: number;
  maintenance_tasks_expired: number;
  maintenance_tasks_invalid: number;
}

export const DAY_MS = 86_400_000;

export function loadMaintenanceConfigFromEnv(): MaintenanceConfig {
  return {
    enabled: process.env.RECALL_MAINTENANCE_ENABLED !== "false",
    interval_seconds: parseInt(process.env.RECALL_MAINTENANCE_INTERVAL_SECONDS ?? "3600", 10),
    stale_days: parseInt(process.env.RECALL_MAINTENANCE_STALE_DAYS ?? "90", 10),
    candidate_unconfirmed_days: parseInt(process.env.RECALL_CANDIDATE_UNCONFIRMED_DAYS ?? "30", 10),
    candidate_max_age_days: parseInt(process.env.RECALL_CANDIDATE_MAX_AGE_DAYS ?? "60", 10),
    min_health_score: parseFloat(process.env.RECALL_MAINTENANCE_MIN_HEALTH_SCORE ?? "0.2"),
    activity_retention_days: parseInt(process.env.RECALL_ACTIVITY_RETENTION_DAYS ?? "30", 10),
    hook_call_retention_days: parseInt(process.env.RECALL_HOOK_CALL_RETENTION_DAYS ?? "30", 10),
    feedback_retention_days: parseInt(process.env.RECALL_FEEDBACK_RETENTION_DAYS ?? "180", 10),
    signal_retention_days: parseInt(process.env.RECALL_SIGNAL_RETENTION_DAYS ?? "180", 10),
    rejected_retention_days: parseInt(process.env.RECALL_REJECTED_RETENTION_DAYS ?? "90", 10),
    transient_retention_days: parseInt(process.env.RECALL_TRANSIENT_RETENTION_DAYS ?? "7", 10),
    history_session_retention_days: parseInt(process.env.RECALL_HISTORY_SESSION_RETENTION_DAYS ?? "30", 10),
    sqlite_analyze_enabled: process.env.RECALL_SQLITE_ANALYZE_ENABLED !== "false",
    sqlite_optimize_enabled: process.env.RECALL_SQLITE_OPTIMIZE_ENABLED !== "false",
    sqlite_wal_checkpoint_enabled: process.env.RECALL_SQLITE_CHECKPOINT_ENABLED !== "false",
    sqlite_wal_truncate_bytes: parseInt(
      process.env.RECALL_SQLITE_WAL_TRUNCATE_BYTES ?? String(32 * 1024 * 1024),
      10,
    ),
    // Enabled by default: retention sweeps (activity, hook calls, rejected
    // memories) delete a lot of rows, and without a vacuum those pages are
    // freed inside the file but never returned to the disk — the database
    // only ever grows. The thresholds below keep this rare: it runs from the
    // background maintenance cycle, and only when at least 10% of the file is
    // actually reclaimable. Set RECALL_SQLITE_VACUUM_ENABLED=false to opt out.
    sqlite_vacuum_enabled: process.env.RECALL_SQLITE_VACUUM_ENABLED !== "false",
    sqlite_vacuum_min_free_pages: parseInt(process.env.RECALL_SQLITE_VACUUM_MIN_FREE_PAGES ?? "100", 10),
    sqlite_vacuum_min_free_ratio: parseFloat(process.env.RECALL_SQLITE_VACUUM_MIN_FREE_RATIO ?? "0.1"),
    llm_tasks_enabled: process.env.RECALL_MAINTENANCE_LLM_DISABLED !== "true",
    llm_task_config: {
      max_pending: parseInt(process.env.RECALL_MAINTENANCE_MAX_PENDING ?? String(DEFAULT_ENQUEUE_CONFIG.max_pending), 10),
      max_per_kind: parseInt(process.env.RECALL_MAINTENANCE_MAX_PER_KIND ?? String(DEFAULT_ENQUEUE_CONFIG.max_per_kind), 10),
      refine_min_repetition: parseInt(process.env.RECALL_MAINTENANCE_REFINE_MIN_REPETITION ?? String(DEFAULT_ENQUEUE_CONFIG.refine_min_repetition), 10),
      summary_max_age_days: parseInt(process.env.RECALL_MAINTENANCE_SUMMARY_MAX_AGE_DAYS ?? String(DEFAULT_ENQUEUE_CONFIG.summary_max_age_days), 10),
      merge_similarity_threshold: parseFloat(process.env.RECALL_MAINTENANCE_MERGE_SIMILARITY_THRESHOLD ?? String(DEFAULT_ENQUEUE_CONFIG.merge_similarity_threshold)),
      session_min_activity_events: parseInt(process.env.RECALL_MAINTENANCE_SESSION_MIN_EVENTS ?? String(DEFAULT_ENQUEUE_CONFIG.session_min_activity_events), 10),
      repo_synthesis_min_memories: parseInt(process.env.RECALL_MAINTENANCE_REPO_SYNTHESIS_MIN_MEMORIES ?? String(DEFAULT_ENQUEUE_CONFIG.repo_synthesis_min_memories), 10),
      repo_synthesis_refresh_days: parseInt(process.env.RECALL_MAINTENANCE_REPO_SYNTHESIS_REFRESH_DAYS ?? String(DEFAULT_ENQUEUE_CONFIG.repo_synthesis_refresh_days), 10),
    },
  };
}
