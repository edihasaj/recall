import { existsSync } from "node:fs";
import Database from "better-sqlite3";
import { LLM_PROVIDER_ORDER, hasProviderConfigured, ownConfigIssue, resolveLlmProvider } from "../credentials/keychain.js";
import type { CleanupHealth, DispatcherHealth } from "./report-types.js";

export function readDispatcherHealth(dbPath: string): DispatcherHealth | null {
  if (!existsSync(dbPath)) return null;
  let sqlite: Database.Database | null = null;
  try {
    sqlite = new Database(dbPath, { readonly: true, fileMustExist: true });
    const tables = sqlite.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('memory_maintenance_tasks','llm_usage')",
    ).all() as Array<{ name: string }>;
    const names = new Set(tables.map((t) => t.name));

    const ownIssue = ownConfigIssue();
    const providers = LLM_PROVIDER_ORDER.filter(hasProviderConfigured);

    const pending: Record<string, number> = {};
    if (names.has("memory_maintenance_tasks")) {
      const rows = sqlite.prepare(
        "SELECT kind, COUNT(*) AS n FROM memory_maintenance_tasks WHERE status='pending' GROUP BY kind",
      ).all() as Array<{ kind: string; n: number }>;
      for (const r of rows) pending[r.kind] = r.n;
    }

    let lastAt: string | null = null;
    let lastOk: "ok" | "error" | null = null;
    let lastCheck: DispatcherHealth["last_check"] = null;
    if (names.has("llm_usage")) {
      const row = sqlite.prepare(
        "SELECT created_at, ok FROM llm_usage WHERE provider <> 'check' ORDER BY created_at DESC LIMIT 1",
      ).get() as { created_at: string; ok: number } | undefined;
      if (row) {
        lastAt = row.created_at;
        lastOk = row.ok ? "ok" : "error";
      }
      lastCheck = sqlite.prepare(
        "SELECT created_at AS at, error FROM llm_usage WHERE provider = 'check' ORDER BY created_at DESC LIMIT 1",
      ).get() as DispatcherHealth["last_check"] ?? null;
    }

    return {
      providers_configured: providers,
      selected_provider: resolveLlmProvider(),
      own_issue: ownIssue,
      own_server: providers.includes("own") ? null : undefined,
      pending_tasks: pending,
      last_dispatch_at: lastAt,
      last_dispatch_outcome: lastOk,
      last_check: lastCheck,
    };
  } catch {
    return null;
  } finally {
    sqlite?.close();
  }
}

export function readCleanupHealth(dbPath: string): CleanupHealth | null {
  if (!existsSync(dbPath)) return null;
  let sqlite: Database.Database | null = null;
  try {
    sqlite = new Database(dbPath, { readonly: true, fileMustExist: true });

    const tables = sqlite.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('maintenance_cleanup_log','memories','memory_injections')",
    ).all() as Array<{ name: string }>;
    const names = new Set(tables.map((t) => t.name));
    if (!names.has("maintenance_cleanup_log")) return null;

    const totals = sqlite.prepare(
      "SELECT COUNT(DISTINCT run_id) AS runs, MAX(created_at) AS last_at FROM maintenance_cleanup_log",
    ).get() as { runs: number; last_at: string | null };

    let lastRunId: string | null = null;
    const actions: Record<string, number> = {};
    if (totals.last_at) {
      const lastRow = sqlite.prepare(
        "SELECT run_id FROM maintenance_cleanup_log WHERE created_at = ? LIMIT 1",
      ).get(totals.last_at) as { run_id: string } | undefined;
      lastRunId = lastRow?.run_id ?? null;
      if (lastRunId) {
        const rows = sqlite.prepare(
          "SELECT action, COUNT(*) as c FROM maintenance_cleanup_log WHERE run_id = ? GROUP BY action",
        ).all(lastRunId) as Array<{ action: string; c: number }>;
        for (const r of rows) actions[r.action] = r.c;
      }
    }

    let pending = 0;
    if (names.has("memories")) {
      const row = sqlite.prepare(
        "SELECT COUNT(*) AS n FROM memories WHERE status='candidate' AND source='user_correction'",
      ).get() as { n: number };
      pending = row.n;
    }

    let followedRate: number | null = null;
    let resolvedInjections = 0;
    let totalInjections = 0;
    if (names.has("memory_injections")) {
      const since = new Date(Date.now() - 14 * 86_400_000).toISOString();
      const rows = sqlite.prepare(
        "SELECT outcome, COUNT(*) as c FROM memory_injections WHERE injected_at >= ? GROUP BY outcome",
      ).all(since) as Array<{ outcome: string | null; c: number }>;
      let followed = 0;
      for (const r of rows) {
        totalInjections += r.c;
        if (!r.outcome) continue;
        resolvedInjections += r.c;
        if (r.outcome === "followed") followed += r.c;
      }
      followedRate = resolvedInjections > 0 ? followed / resolvedInjections : null;
    }

    return {
      last_run_id: lastRunId,
      last_run_at: totals.last_at,
      last_run_actions: actions,
      total_runs: totals.runs,
      pending_candidate_corrections: pending,
      followed_rate_resolved: followedRate,
      resolved_injections: resolvedInjections,
      total_injections: totalInjections,
    };
  } catch {
    return null;
  } finally {
    sqlite?.close();
  }
}
