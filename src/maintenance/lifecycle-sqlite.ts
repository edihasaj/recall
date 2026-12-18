import { statSync } from "node:fs";
import type { RecallDb } from "../db/client.js";
import type { MaintenanceConfig } from "./lifecycle-config.js";

export function runSqliteMaintenance(
  db: RecallDb,
  config: Pick<
    MaintenanceConfig,
    | "sqlite_analyze_enabled"
    | "sqlite_optimize_enabled"
    | "sqlite_wal_checkpoint_enabled"
    | "sqlite_wal_truncate_bytes"
    | "sqlite_vacuum_enabled"
    | "sqlite_vacuum_min_free_pages"
    | "sqlite_vacuum_min_free_ratio"
  >,
) {
  const sqlite = db.$client;

  const pageCount = Number((sqlite.pragma("page_count", { simple: true }) as number | bigint) ?? 0);
  const freelistCount = Number((sqlite.pragma("freelist_count", { simple: true }) as number | bigint) ?? 0);
  const freeRatio = pageCount > 0 ? freelistCount / pageCount : 0;

  const analyzeRan = false;
  let optimizeRan = false;
  let checkpointRan = false;
  let vacuumRan = false;

  if (config.sqlite_wal_checkpoint_enabled) {
    const mode = shouldTruncateWal(sqlite, config.sqlite_wal_truncate_bytes)
      ? "TRUNCATE"
      : "PASSIVE";
    sqlite.pragma(`wal_checkpoint(${mode})`);
    checkpointRan = true;
  }

  // A bare ANALYZE scans every index. On large stores that can take longer
  // than the maintenance interval and keep the daemon CPU-bound indefinitely.
  // PRAGMA optimize applies a temporary analysis limit and only updates the
  // tables whose planner statistics need work. Treat the legacy ANALYZE flag
  // as an opt-in to the safe optimizer so existing configuration keeps working.
  if (config.sqlite_analyze_enabled || config.sqlite_optimize_enabled) {
    sqlite.pragma("optimize");
    optimizeRan = true;
  }

  if (
    config.sqlite_vacuum_enabled &&
    freelistCount >= config.sqlite_vacuum_min_free_pages &&
    freeRatio >= config.sqlite_vacuum_min_free_ratio
  ) {
    sqlite.exec("VACUUM;");
    vacuumRan = true;
  }

  return {
    analyze_ran: analyzeRan,
    optimize_ran: optimizeRan,
    checkpoint_ran: checkpointRan,
    vacuum_ran: vacuumRan,
    page_count: pageCount,
    freelist_count: freelistCount,
  };
}

function shouldTruncateWal(
  sqlite: { name: string },
  thresholdBytes: number,
): boolean {
  if (!Number.isFinite(thresholdBytes) || thresholdBytes <= 0) return false;
  try {
    return statSync(`${sqlite.name}-wal`).size >= thresholdBytes;
  } catch {
    return false;
  }
}
