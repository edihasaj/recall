import { and, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import { maintenanceCleanupLog, memories } from "../db/schema.js";
import { getMemory } from "../models/memory.js";
import { recordAuditWithSnapshot } from "../audit/trail.js";
import { isGenericScannedToolingMemory } from "../scanner/signal.js";
import {
  DEFAULT_ACTOR,
  type RejectGenericScannedToolingPlan,
  type RejectInvalidScopePlan,
  type RejectTestFixtureRepoPlan,
} from "./cleanup-types.js";
import { clearFragmentReasons } from "./cleanup-quality.js";

// --- rejectTestFixtureRepos ----------------------------------------------

const TEST_FIXTURE_REPO_RE = /^test\/recall-[a-z0-9-]+-repo-[a-z0-9]+$/i;

export function planRejectTestFixtureRepos(db: RecallDb): RejectTestFixtureRepoPlan[] {
  const rows = db.select({
    id: memories.id,
    repo: memories.repo,
    text: memories.text,
    status: memories.status,
  })
    .from(memories)
    .where(inArray(memories.status, ["active", "candidate"]))
    .all();

  return rows
    .filter((row) => row.repo != null && TEST_FIXTURE_REPO_RE.test(row.repo))
    .map((row) => ({
      kind: "reject_test_fixture_repo",
      memory_id: row.id,
      repo: row.repo!,
      text: row.text,
    }));
}

export function applyRejectTestFixtureRepo(db: RecallDb, runId: string, plan: RejectTestFixtureRepoPlan) {
  const before = getMemory(db, plan.memory_id);
  if (!before || !["active", "candidate"].includes(before.status)) return;

  const now = new Date().toISOString();
  db.update(memories)
    .set({ status: "rejected", dedupe_key: null, updated_at: now })
    .where(eq(memories.id, plan.memory_id))
    .run();

  const after = getMemory(db, plan.memory_id);
  recordAuditWithSnapshot(
    db,
    plan.memory_id,
    "rejected",
    DEFAULT_ACTOR,
    `cleanup_test_fixture_repo:${plan.repo}:run:${runId}`,
    before,
    after ?? null,
  );

  db.insert(maintenanceCleanupLog).values({
    id: randomUUID(),
    run_id: runId,
    action: "reject_test_fixture_repo",
    memory_id: plan.memory_id,
    related_memory_id: null,
    before_snapshot: before as unknown as any,
    after_snapshot: after as unknown as any,
    details: { repo: plan.repo } as any,
    reverted: false,
    reverted_at: null,
    created_at: now,
  }).run();
}

// --- rejectInvalidScopes --------------------------------------------------

function isTempPath(path: string | null): boolean {
  if (!path) return false;
  return path.startsWith("/tmp/") || path.startsWith("/private/tmp/") || path.includes("/tmp/");
}

export function isWorkspaceRootAlias(repo: string | null): boolean {
  return repo === "Projects";
}

export function planRejectInvalidScopes(db: RecallDb): RejectInvalidScopePlan[] {
  const rows = db.select({
    id: memories.id,
    scope: memories.scope,
    repo: memories.repo,
    path_scope: memories.path_scope,
    text: memories.text,
    status: memories.status,
    source: memories.source,
  })
    .from(memories)
    .where(inArray(memories.status, ["active", "candidate"]))
    .all();

  const out: RejectInvalidScopePlan[] = [];
  for (const row of rows) {
    if (row.source !== "user_correction") continue;
    if (clearFragmentReasons(row.text).length > 0) continue;
    const reasons: string[] = [];
    if (row.scope === "path" && !row.path_scope) reasons.push("path_scope_without_path");
    if (row.scope === "path" && isTempPath(row.path_scope)) reasons.push("temp_path_scope");
    if (row.scope === "repo" && isTempPath(row.path_scope)) reasons.push("temp_repo_path_scope");
    if (row.repo && isTempPath(row.repo)) reasons.push("repo_field_is_temp_path");
    if (isWorkspaceRootAlias(row.repo)) reasons.push("workspace_root_repo_alias");
    if (reasons.length === 0) continue;
    out.push({
      kind: "reject_invalid_scope",
      memory_id: row.id,
      scope: row.scope,
      repo: row.repo,
      path_scope: row.path_scope,
      text: row.text,
      reasons,
    });
  }
  return out;
}

export function applyRejectInvalidScope(db: RecallDb, runId: string, plan: RejectInvalidScopePlan) {
  const before = getMemory(db, plan.memory_id);
  if (!before || !["active", "candidate"].includes(before.status)) return;

  const now = new Date().toISOString();
  db.update(memories)
    .set({ status: "rejected", dedupe_key: null, updated_at: now })
    .where(eq(memories.id, plan.memory_id))
    .run();

  const after = getMemory(db, plan.memory_id);
  recordAuditWithSnapshot(
    db,
    plan.memory_id,
    "rejected",
    DEFAULT_ACTOR,
    `cleanup_invalid_scope:${plan.reasons.join(",")}:run:${runId}`,
    before,
    after ?? null,
  );

  db.insert(maintenanceCleanupLog).values({
    id: randomUUID(),
    run_id: runId,
    action: "reject_invalid_scope",
    memory_id: plan.memory_id,
    related_memory_id: null,
    before_snapshot: before as unknown as any,
    after_snapshot: after as unknown as any,
    details: {
      scope: plan.scope,
      repo: plan.repo,
      path_scope: plan.path_scope,
      reasons: plan.reasons,
    } as any,
    reverted: false,
    reverted_at: null,
    created_at: now,
  }).run();
}

// --- rejectGenericScannedTooling -----------------------------------------

export function planRejectGenericScannedTooling(db: RecallDb): RejectGenericScannedToolingPlan[] {
  const rows = db.select({
    id: memories.id,
    text: memories.text,
    type: memories.type,
    source: memories.source,
    status: memories.status,
  })
    .from(memories)
    .where(and(
      inArray(memories.status, ["active", "candidate"]),
      eq(memories.source, "config_parse"),
    ))
    .all();

  return rows
    .filter((row) =>
      isGenericScannedToolingMemory({
        text: row.text,
        type: row.type,
        source: row.source,
      })
    )
    .map((row) => ({
      kind: "reject_generic_scanned_tooling",
      memory_id: row.id,
      text: row.text,
      source: row.source,
      memory_type: row.type,
    }));
}

export function applyRejectGenericScannedTooling(db: RecallDb, runId: string, plan: RejectGenericScannedToolingPlan) {
  const before = getMemory(db, plan.memory_id);
  if (!before || !["active", "candidate"].includes(before.status)) return;

  const now = new Date().toISOString();
  db.update(memories)
    .set({ status: "rejected", dedupe_key: null, updated_at: now })
    .where(eq(memories.id, plan.memory_id))
    .run();

  const after = getMemory(db, plan.memory_id);
  recordAuditWithSnapshot(
    db,
    plan.memory_id,
    "rejected",
    DEFAULT_ACTOR,
    `cleanup_generic_scanned_tooling:run:${runId}`,
    before,
    after ?? null,
  );

  db.insert(maintenanceCleanupLog).values({
    id: randomUUID(),
    run_id: runId,
    action: "reject_generic_scanned_tooling",
    memory_id: plan.memory_id,
    related_memory_id: null,
    before_snapshot: before as unknown as any,
    after_snapshot: after as unknown as any,
    details: {
      source: plan.source,
      memory_type: plan.memory_type,
    } as any,
    reverted: false,
    reverted_at: null,
    created_at: now,
  }).run();
}
