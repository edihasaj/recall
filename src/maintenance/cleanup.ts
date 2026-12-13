import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import { maintenanceCleanupLog, memories } from "../db/schema.js";
import { getMemory } from "../models/memory.js";
import { recordAuditWithSnapshot } from "../audit/trail.js";
import {
  applyRejectAgentAuthored,
  planRejectAgentAuthored,
} from "./agent-authored.js";
import { applyPromoteRepeat, formatPromoteLine } from "./promote.js";
import { DEFAULT_ACTOR } from "./cleanup-types.js";
import type {
  CleanupOptions,
  CleanupPlanItem,
  CleanupReport,
  CleanupRunSummary,
  RevertReport,
} from "./cleanup-types.js";
import { applyDedupeExact, planDedupeExact } from "./cleanup-dedupe.js";
import { applyRejectFragment, planRejectFragments } from "./cleanup-quality.js";
import {
  applyQuarantineNonDurable,
  getRevertedQuarantineIds,
  planQuarantineNonDurableMemories,
} from "./provenance.js";
import {
  applyRejectGenericScannedTooling,
  applyRejectInvalidScope,
  applyRejectTestFixtureRepo,
  planRejectGenericScannedTooling,
  planRejectInvalidScopes,
  planRejectTestFixtureRepos,
} from "./cleanup-scope.js";
import {
  applyGlobalizeCrossRepo,
  applySuppressCommand,
  planGlobalizeCrossRepo,
  planPromoteRepeats,
  planSuppressCommands,
} from "./cleanup-promotion.js";

export type { PromoteRepeatPlan } from "./promote.js";

export type {
  CleanupOptions,
  CleanupActionKind,
  DedupeExactPlan,
  RejectFragmentPlan,
  SuppressCommandPlan,
  GlobalizeCrossRepoPlan,
  RejectTestFixtureRepoPlan,
  RejectInvalidScopePlan,
  RejectGenericScannedToolingPlan,
  CleanupPlanItem,
  CleanupReport,
  RevertReport,
  CleanupRunSummary,
} from "./cleanup-types.js";
export { planDedupeExact } from "./cleanup-dedupe.js";
export { planRejectFragments, qualityReasons } from "./cleanup-quality.js";
export {
  planRejectTestFixtureRepos,
  isWorkspaceRootAlias,
  planRejectInvalidScopes,
  planRejectGenericScannedTooling,
} from "./cleanup-scope.js";
export {
  planPromoteRepeats,
  planSuppressCommands,
  planGlobalizeCrossRepo,
} from "./cleanup-promotion.js";

// Phase-1 deterministic, LLM-free cleanup. Three actions:
//   * dedupeExact            — merge memories with identical normalized text within scope
//   * rejectFragmentCandidates — reject low-quality voice/typing-fragment captures
//   * promoteRepeatCorrections — promote candidates on repetition or evidence score (promote.ts)
//
// All actions write to maintenance_cleanup_log so they can be reviewed and
// reverted later. Dry-run produces the same plan without mutating the DB.

export function runDeterministicCleanup(
  db: RecallDb,
  opts: CleanupOptions = { dryRun: true },
): CleanupReport {
  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  const plan: CleanupPlanItem[] = [];

  if (!opts.only || opts.only === "dedupe_exact_merge") {
    plan.push(...planDedupeExact(db));
  }
  if (!opts.only || opts.only === "reject_fragment_candidate") {
    plan.push(...planRejectFragments(db));
  }
  if (!opts.only || opts.only === "promote_repeat_correction") {
    plan.push(...planPromoteRepeats(db));
  }
  if (!opts.only || opts.only === "suppress_unproductive_command") {
    plan.push(...planSuppressCommands(db));
  }
  if (!opts.only || opts.only === "globalize_cross_repo") {
    plan.push(...planGlobalizeCrossRepo(db));
  }
  if (!opts.only || opts.only === "reject_test_fixture_repo") {
    plan.push(...planRejectTestFixtureRepos(db));
  }
  if (!opts.only || opts.only === "reject_invalid_scope") {
    plan.push(...planRejectInvalidScopes(db));
  }
  if (!opts.only || opts.only === "reject_generic_scanned_tooling") {
    plan.push(...planRejectGenericScannedTooling(db));
  }
  if (!opts.only || opts.only === "reject_agent_authored") {
    plan.push(...planRejectAgentAuthored(db));
  }
  if (!opts.only || opts.only === "quarantine_non_durable") {
    // A memory another action in this run already touches waits for the next
    // tick. Each quarantine snapshot is then the pre-run state, so reverting
    // the run cannot replay a scope, merge or rejection made by that action.
    const touched = touchedMemoryIds(plan);
    plan.push(...planQuarantineNonDurableMemories(db)
      .filter((item) => !touched.has(item.memory_id)));
  }

  const counts = summarize(plan);

  if (!opts.dryRun) {
    const revertedQuarantineIds = getRevertedQuarantineIds(db);
    for (const item of plan) {
      switch (item.kind) {
        case "dedupe_exact_merge":
          applyDedupeExact(db, runId, item);
          break;
        case "reject_fragment_candidate":
          applyRejectFragment(db, runId, item);
          break;
        case "promote_repeat_correction":
          applyPromoteRepeat(db, runId, item);
          break;
        case "suppress_unproductive_command":
          applySuppressCommand(db, runId, item);
          break;
        case "globalize_cross_repo":
          applyGlobalizeCrossRepo(db, runId, item);
          break;
        case "reject_test_fixture_repo":
          applyRejectTestFixtureRepo(db, runId, item);
          break;
        case "reject_invalid_scope":
          applyRejectInvalidScope(db, runId, item);
          break;
        case "reject_generic_scanned_tooling":
          applyRejectGenericScannedTooling(db, runId, item);
          break;
        case "reject_agent_authored":
          applyRejectAgentAuthored(db, runId, item);
          break;
        case "quarantine_non_durable":
          applyQuarantineNonDurable(db, item, { runId, revertedIds: revertedQuarantineIds });
          break;
      }
    }
  }

  return {
    run_id: runId,
    dry_run: opts.dryRun,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    counts,
    plan,
  };
}

function touchedMemoryIds(plan: CleanupPlanItem[]): Set<string> {
  const ids = new Set<string>();
  for (const item of plan) {
    if ("memory_id" in item) ids.add(item.memory_id);
    if ("winner_id" in item) ids.add(item.winner_id);
    if ("loser_ids" in item) for (const id of item.loser_ids) ids.add(id);
  }
  return ids;
}

function summarize(plan: CleanupPlanItem[]): CleanupReport["counts"] {
  let dedupeClusters = 0;
  let dedupeLosers = 0;
  let fragmentRejections = 0;
  let repeatPromotions = 0;
  let commandSuppressions = 0;
  let globalizations = 0;
  let globalizeLosers = 0;
  let testFixtureRejections = 0;
  let invalidScopeRejections = 0;
  let genericScannedToolingRejections = 0;
  let agentAuthoredRejections = 0;
  let nonDurableQuarantines = 0;
  let e2eArtifactRejections = 0;
  for (const p of plan) {
    if (p.kind === "dedupe_exact_merge") {
      dedupeClusters += 1;
      dedupeLosers += p.loser_ids.length;
    } else if (p.kind === "reject_fragment_candidate") {
      fragmentRejections += 1;
    } else if (p.kind === "promote_repeat_correction") {
      repeatPromotions += 1;
    } else if (p.kind === "suppress_unproductive_command") {
      commandSuppressions += 1;
    } else if (p.kind === "globalize_cross_repo") {
      globalizations += 1;
      globalizeLosers += p.loser_ids.length;
    } else if (p.kind === "reject_test_fixture_repo") {
      testFixtureRejections += 1;
    } else if (p.kind === "reject_invalid_scope") {
      invalidScopeRejections += 1;
    } else if (p.kind === "reject_agent_authored") {
      agentAuthoredRejections += 1;
    } else if (p.kind === "quarantine_non_durable") {
      nonDurableQuarantines += 1;
    } else {
      genericScannedToolingRejections += 1;
    }
    if (p.kind === "reject_fragment_candidate" && p.reasons.includes("e2e_verification_artifact")) {
      e2eArtifactRejections += 1;
    }
  }
  return {
    dedupe_clusters: dedupeClusters,
    dedupe_losers: dedupeLosers,
    fragment_rejections: fragmentRejections,
    repeat_promotions: repeatPromotions,
    command_suppressions: commandSuppressions,
    globalizations,
    globalize_losers: globalizeLosers,
    test_fixture_rejections: testFixtureRejections,
    invalid_scope_rejections: invalidScopeRejections,
    generic_scanned_tooling_rejections: genericScannedToolingRejections,
    agent_authored_rejections: agentAuthoredRejections,
    non_durable_quarantines: nonDurableQuarantines,
    e2e_artifact_rejections: e2eArtifactRejections,
  };
}

// --- Revert -------------------------------------------------------------

interface MemorySnapshot {
  id?: string;
  status?: string;
  text?: string;
  scope?: string;
  path_scope?: string | null;
  repo?: string | null;
  confidence?: number;
  injection_count?: number;
  override_count?: number;
  repetition_count?: number;
  supersedes?: string | null;
  auto_inject?: boolean;
}

/**
 * Revert a cleanup run by restoring `before_snapshot` for every log row in the
 * run that hasn't already been reverted. Memory injections / feedback events
 * re-pointed during dedupe stay where they are — they're cheap to re-collect
 * and reverting them risks unique-key collisions with subsequent traffic.
 */
export function revertCleanupRun(db: RecallDb, runId: string): RevertReport {
  const rows = db.select().from(maintenanceCleanupLog)
    .where(eq(maintenanceCleanupLog.run_id, runId))
    .all();

  if (rows.length === 0) {
    return { run_id: runId, reverted: 0, skipped: 0, reasons: { not_found: 1 } };
  }

  const reasons: Record<string, number> = {};
  let reverted = 0;
  let skipped = 0;
  const now = new Date().toISOString();

  for (const row of rows) {
    if (row.reverted) {
      skipped += 1;
      reasons.already_reverted = (reasons.already_reverted ?? 0) + 1;
      continue;
    }

    const before = row.before_snapshot as unknown as MemorySnapshot | null;
    if (!before || !before.status) {
      skipped += 1;
      reasons.no_snapshot = (reasons.no_snapshot ?? 0) + 1;
      continue;
    }

    const current = getMemory(db, row.memory_id);
    if (!current) {
      skipped += 1;
      reasons.memory_missing = (reasons.memory_missing ?? 0) + 1;
      continue;
    }

    db.update(memories)
      .set({
        status: before.status as any,
        text: before.text ?? current.text,
        scope: (before.scope as any) ?? current.scope,
        path_scope: before.path_scope ?? current.path_scope,
        repo: before.repo !== undefined ? before.repo : current.repo,
        confidence: before.confidence ?? current.confidence,
        injection_count: before.injection_count ?? current.injection_count,
        override_count: before.override_count ?? current.override_count,
        repetition_count: before.repetition_count ?? current.repetition_count,
        supersedes: before.supersedes ?? null,
        auto_inject: before.auto_inject ?? current.auto_inject,
        updated_at: now,
      })
      .where(eq(memories.id, row.memory_id))
      .run();

    const after = getMemory(db, row.memory_id);
    recordAuditWithSnapshot(
      db,
      row.memory_id,
      "rolled_back",
      DEFAULT_ACTOR,
      `cleanup_revert:run:${runId}:log:${row.id}`,
      current,
      after ?? null,
    );

    db.update(maintenanceCleanupLog)
      .set({ reverted: true, reverted_at: now })
      .where(eq(maintenanceCleanupLog.id, row.id))
      .run();

    reverted += 1;
  }

  return { run_id: runId, reverted, skipped, reasons };
}

export function listCleanupRuns(db: RecallDb, limit = 10): CleanupRunSummary[] {
  const rows = db.select().from(maintenanceCleanupLog).all();
  const byRun = new Map<string, CleanupRunSummary>();
  for (const row of rows) {
    let entry = byRun.get(row.run_id);
    if (!entry) {
      entry = {
        run_id: row.run_id,
        started_at: row.created_at,
        finished_at: row.created_at,
        total: 0,
        by_action: {},
        reverted: 0,
      };
      byRun.set(row.run_id, entry);
    }
    entry.total += 1;
    entry.by_action[row.action] = (entry.by_action[row.action] ?? 0) + 1;
    if (row.reverted) entry.reverted += 1;
    if (row.created_at < entry.started_at) entry.started_at = row.created_at;
    if (row.created_at > entry.finished_at) entry.finished_at = row.created_at;
  }
  return [...byRun.values()]
    .sort((a, b) => b.finished_at.localeCompare(a.finished_at))
    .slice(0, limit);
}

export function formatCleanupReport(report: CleanupReport): string {
  const lines: string[] = [];
  lines.push(`Cleanup ${report.dry_run ? "DRY-RUN" : "APPLY"} run=${report.run_id.slice(0, 8)}`);
  lines.push(`  dedupe_clusters:      ${report.counts.dedupe_clusters}`);
  lines.push(`  dedupe_losers:        ${report.counts.dedupe_losers}`);
  lines.push(`  fragment_rejections:  ${report.counts.fragment_rejections}`);
  lines.push(`  repeat_promotions:    ${report.counts.repeat_promotions}`);
  lines.push(`  command_suppressions: ${report.counts.command_suppressions}`);
  lines.push(`  globalizations:       ${report.counts.globalizations} (losers=${report.counts.globalize_losers})`);
  lines.push(`  test_fixture_rejects: ${report.counts.test_fixture_rejections}`);
  lines.push(`  invalid_scope_rejects:${report.counts.invalid_scope_rejections}`);
  lines.push(`  generic_tool_rejects: ${report.counts.generic_scanned_tooling_rejections}`);
  lines.push(`  agent_authored_rejects: ${report.counts.agent_authored_rejections}`);
  lines.push(`  non_durable_quarantines: ${report.counts.non_durable_quarantines}`);
  lines.push(`  e2e_artifact_rejects: ${report.counts.e2e_artifact_rejections}`);
  if (report.plan.length === 0) {
    lines.push("  (no actions)");
    return lines.join("\n");
  }
  lines.push("");
  for (const item of report.plan) {
    if (item.kind === "dedupe_exact_merge") {
      lines.push(`  merge: keep ${item.winner_id.slice(0, 8)}  drop ${item.loser_ids.length}  inj=${item.total_injection_count}`);
      lines.push(`         "${truncate(item.winner_text, 80)}"`);
    } else if (item.kind === "reject_fragment_candidate") {
      lines.push(`  reject: ${item.memory_id.slice(0, 8)}  reasons=${item.reasons.join(",")}`);
      lines.push(`          "${truncate(item.text, 80)}"`);
    } else if (item.kind === "promote_repeat_correction") {
      lines.push(formatPromoteLine(item));
      lines.push(`           "${truncate(item.text, 80)}"`);
    } else if (item.kind === "suppress_unproductive_command") {
      lines.push(`  suppress: ${item.memory_id.slice(0, 8)}  inj=${item.injection_count}  followed=${item.followed_count}`);
      lines.push(`            "${truncate(item.text, 80)}"`);
    } else if (item.kind === "globalize_cross_repo") {
      lines.push(`  globalize: keep ${item.winner_id.slice(0, 8)}  drop ${item.loser_ids.length}  repos=[${item.repos.join(",")}]`);
      lines.push(`             "${truncate(item.winner_text, 80)}"`);
    } else if (item.kind === "reject_test_fixture_repo") {
      lines.push(`  reject-test-repo: ${item.memory_id.slice(0, 8)}  repo=${item.repo}`);
      lines.push(`                    "${truncate(item.text, 80)}"`);
    } else if (item.kind === "reject_invalid_scope") {
      lines.push(`  reject-invalid-scope: ${item.memory_id.slice(0, 8)}  scope=${item.scope} repo=${item.repo ?? "-"} path=${item.path_scope ?? "-"} reasons=${item.reasons.join(",")}`);
      lines.push(`                        "${truncate(item.text, 80)}"`);
    } else if (item.kind === "reject_agent_authored") {
      lines.push(`  reject-agent-authored: ${item.memory_id.slice(0, 8)}  sources=${[...new Set(item.sessions.map((s) => s.source))].join(",")} sessions=${item.sessions.length}`);
      lines.push(`                         "${truncate(item.text, 80)}"`);
    } else if (item.kind === "quarantine_non_durable") {
      lines.push(`  quarantine-non-durable: ${item.memory_id.slice(0, 8)}`);
      lines.push(`                          "${truncate(item.text, 80)}"`);
    } else {
      lines.push(`  reject-generic-tooling: ${item.memory_id.slice(0, 8)}  source=${item.source} type=${item.memory_type}`);
      lines.push(`                          "${truncate(item.text, 80)}"`);
    }
  }
  return lines.join("\n");
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n - 1) + "…";
}
