import { and, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import { memories, memoryMaintenanceTasks } from "../db/schema.js";
import { isNonUserCaptureContext } from "../capture/context.js";
import type {
  MaintenanceTask,
  MaintenanceTaskKind,
  MaintenanceTaskStatus,
} from "../types.js";

const OPEN_STATUSES: MaintenanceTaskStatus[] = ["pending", "claimed", "submitted"];
const ACTIVE_STATUSES: MaintenanceTaskStatus[] = [...OPEN_STATUSES, "completed"];

export const DEFAULT_LEASE_SECONDS = 600;

export const DEFAULT_PRIORITIES: Record<MaintenanceTaskKind, number> = {
  // extract_rules_from_prompt runs at higher priority than verify_capture
  // because it is the primary capture path when an LLM provider is
  // configured — its output IS the candidate creation. Without it, real
  // rules never enter the queue at all.
  extract_rules_from_prompt: 14,
  verify_capture: 12,
  refine_candidate: 10,
  merge_duplicates: 8,
  summarize_history: 5,
  // Notes for memories saved before notes existed, or saved without one.
  note_memory: 4,
  summarize_session: 3,
  synthesize_repo: 1,
};

export interface EnqueueConfig {
  max_pending: number;
  max_per_kind: number;
  refine_min_repetition: number;
  summary_max_age_days: number;
  merge_similarity_threshold: number;
  session_min_activity_events: number;
  repo_synthesis_min_memories: number;
  repo_synthesis_refresh_days: number;
}

export const DEFAULT_ENQUEUE_CONFIG: EnqueueConfig = {
  max_pending: 50,
  max_per_kind: 10,
  refine_min_repetition: 1,
  summary_max_age_days: 7,
  merge_similarity_threshold: 0.9,
  session_min_activity_events: 5,
  repo_synthesis_min_memories: 20,
  repo_synthesis_refresh_days: 30,
};

export interface EnqueueCounts {
  tasks_enqueued: number;
  per_kind: Partial<Record<MaintenanceTaskKind, number>>;
  expired_leases_swept: number;
  dropped_over_cap: number;
  expired_pending_tasks: number;
  invalid_tasks_abandoned: number;
}

type TaskRow = typeof memoryMaintenanceTasks.$inferSelect;

function rowToTask(row: TaskRow): MaintenanceTask {
  return {
    id: row.id,
    kind: row.kind as MaintenanceTaskKind,
    status: row.status as MaintenanceTaskStatus,
    priority: row.priority,
    repo: row.repo,
    target_key: row.target_key,
    payload: (row.payload ?? {}) as Record<string, unknown>,
    result: (row.result ?? null) as Record<string, unknown> | null,
    failure_reason: row.failure_reason,
    claimed_by: row.claimed_by,
    claimed_at: row.claimed_at,
    claim_expires_at: row.claim_expires_at,
    submitted_at: row.submitted_at,
    completed_at: row.completed_at,
    created_at: row.created_at,
    attempts: row.attempts,
    max_attempts: row.max_attempts,
  };
}

export function targetKey(kind: MaintenanceTaskKind, target: string): string {
  return `${kind}:${target}`;
}

export function hasActiveTaskForTarget(
  db: RecallDb,
  kind: MaintenanceTaskKind,
  target: string,
): boolean {
  const row = db.select({ id: memoryMaintenanceTasks.id })
    .from(memoryMaintenanceTasks)
    .where(and(
      eq(memoryMaintenanceTasks.kind, kind),
      eq(memoryMaintenanceTasks.target_key, targetKey(kind, target)),
      inArray(memoryMaintenanceTasks.status, ACTIVE_STATUSES),
    ))
    .limit(1)
    .get();
  return Boolean(row);
}

export interface InsertTaskInput {
  kind: MaintenanceTaskKind;
  target: string;
  repo?: string | null;
  payload: Record<string, unknown>;
  priority?: number;
  max_attempts?: number;
}

export function insertTaskIdempotent(
  db: RecallDb,
  input: InsertTaskInput,
): string | null {
  if (hasActiveTaskForTarget(db, input.kind, input.target)) return null;
  const id = randomUUID();
  db.insert(memoryMaintenanceTasks).values({
    id,
    kind: input.kind,
    status: "pending",
    priority: input.priority ?? DEFAULT_PRIORITIES[input.kind] ?? 0,
    repo: input.repo ?? null,
    target_key: targetKey(input.kind, input.target),
    payload: input.payload as any,
    result: null,
    failure_reason: null,
    claimed_by: null,
    claimed_at: null,
    claim_expires_at: null,
    submitted_at: null,
    completed_at: null,
    created_at: new Date().toISOString(),
    attempts: 0,
    max_attempts: input.max_attempts ?? 3,
  }).run();
  return id;
}

export function deleteTask(db: RecallDb, id: string): boolean {
  const result = db.delete(memoryMaintenanceTasks)
    .where(eq(memoryMaintenanceTasks.id, id))
    .run();
  return result.changes > 0;
}

export interface TaskStats {
  total: number;
  by_status: Record<MaintenanceTaskStatus, number>;
  by_kind: Record<MaintenanceTaskKind, number>;
  by_kind_status: Record<string, number>;
  pending_oldest_created_at: string | null;
  completed_last_24h: number;
  abandoned_last_24h: number;
  mean_completion_ms: number | null;
}

export function getTaskStats(db: RecallDb): TaskStats {
  const rows = db.select().from(memoryMaintenanceTasks).all();

  const by_status = { pending: 0, claimed: 0, submitted: 0, completed: 0, abandoned: 0 } as Record<MaintenanceTaskStatus, number>;
  const by_kind = { verify_capture: 0, refine_candidate: 0, merge_duplicates: 0, summarize_history: 0, summarize_session: 0, synthesize_repo: 0, extract_rules_from_prompt: 0, note_memory: 0 } as Record<MaintenanceTaskKind, number>;
  const by_kind_status: Record<string, number> = {};

  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  let completed_last_24h = 0;
  let abandoned_last_24h = 0;
  let pending_oldest: string | null = null;
  let completionDurations: number[] = [];

  for (const row of rows) {
    by_status[row.status as MaintenanceTaskStatus] += 1;
    by_kind[row.kind as MaintenanceTaskKind] += 1;
    const key = `${row.kind}:${row.status}`;
    by_kind_status[key] = (by_kind_status[key] ?? 0) + 1;

    if (row.status === "pending") {
      if (!pending_oldest || row.created_at < pending_oldest) pending_oldest = row.created_at;
    }
    if (row.completed_at && row.completed_at >= dayAgo) {
      if (row.status === "completed") completed_last_24h += 1;
      if (row.status === "abandoned") abandoned_last_24h += 1;
    }
    if (row.status === "completed" && row.completed_at) {
      const delta = new Date(row.completed_at).getTime() - new Date(row.created_at).getTime();
      if (Number.isFinite(delta) && delta >= 0) completionDurations.push(delta);
    }
  }

  const mean_completion_ms = completionDurations.length
    ? completionDurations.reduce((a, b) => a + b, 0) / completionDurations.length
    : null;

  return {
    total: rows.length,
    by_status,
    by_kind,
    by_kind_status,
    pending_oldest_created_at: pending_oldest,
    completed_last_24h,
    abandoned_last_24h,
    mean_completion_ms,
  };
}

export function getTask(db: RecallDb, id: string): MaintenanceTask | undefined {
  const row = db.select().from(memoryMaintenanceTasks)
    .where(eq(memoryMaintenanceTasks.id, id))
    .get();
  return row ? rowToTask(row) : undefined;
}

export interface ListTasksQuery {
  status?: MaintenanceTaskStatus | MaintenanceTaskStatus[];
  kinds?: MaintenanceTaskKind[];
  repo?: string;
  limit?: number;
}

export function listTasks(db: RecallDb, query: ListTasksQuery = {}): MaintenanceTask[] {
  const conditions = [];
  if (query.status) {
    const statuses = Array.isArray(query.status) ? query.status : [query.status];
    conditions.push(inArray(memoryMaintenanceTasks.status, statuses));
  }
  if (query.kinds?.length) {
    conditions.push(inArray(memoryMaintenanceTasks.kind, query.kinds));
  }
  if (query.repo) {
    conditions.push(eq(memoryMaintenanceTasks.repo, query.repo));
  }

  let stmt = db.select().from(memoryMaintenanceTasks).$dynamic();
  if (conditions.length) stmt = stmt.where(and(...conditions));
  stmt = stmt
    .orderBy(sql`${memoryMaintenanceTasks.priority} DESC`, memoryMaintenanceTasks.created_at)
    .limit(query.limit ?? 50);
  return stmt.all().map(rowToTask);
}

export function sweepExpiredLeases(db: RecallDb, now: Date = new Date()): number {
  const nowIso = now.toISOString();
  const result = db.update(memoryMaintenanceTasks)
    .set({
      status: "pending",
      claimed_by: null,
      claimed_at: null,
      claim_expires_at: null,
      attempts: sql`${memoryMaintenanceTasks.attempts} + 1`,
    })
    .where(and(
      eq(memoryMaintenanceTasks.status, "claimed"),
      lt(memoryMaintenanceTasks.claim_expires_at, nowIso),
    ))
    .run();
  return result.changes;
}

/**
 * Abandon pending tasks that have been waiting longer than `maxAgeDays`. The
 * usual cause is that no LLM provider is configured, so the dispatcher never
 * picked them up. Stale source data makes the eventual run useless anyway.
 */
export function expireStalePendingTasks(
  db: RecallDb,
  maxAgeDays: number,
  now: Date = new Date(),
): number {
  const cutoff = new Date(now.getTime() - maxAgeDays * 86_400_000).toISOString();
  const result = db.update(memoryMaintenanceTasks)
    .set({
      status: "abandoned",
      failure_reason: "expired_no_dispatcher",
      completed_at: now.toISOString(),
    })
    .where(and(
      eq(memoryMaintenanceTasks.status, "pending"),
      lt(memoryMaintenanceTasks.created_at, cutoff),
    ))
    .run();
  return result.changes;
}

export function abandonOverAttemptTasks(db: RecallDb): number {
  const nowIso = new Date().toISOString();
  const result = db.update(memoryMaintenanceTasks)
    .set({
      status: "abandoned",
      failure_reason: "max_attempts_exceeded",
      completed_at: nowIso,
    })
    .where(and(
      inArray(memoryMaintenanceTasks.status, ["pending", "claimed"] as MaintenanceTaskStatus[]),
      sql`${memoryMaintenanceTasks.attempts} >= ${memoryMaintenanceTasks.max_attempts}`,
    ))
    .run();
  return result.changes;
}

const TEST_FIXTURE_REPO_RE = /^test\/recall-[a-z0-9-]+-repo-[a-z0-9]+$/i;

function isTempPath(value: string | null): boolean {
  if (!value) return false;
  return value.startsWith("/tmp/") || value.startsWith("/private/tmp/") || value.includes("/tmp/");
}

function invalidTaskScopeReasons(repo: string | null): string[] {
  const reasons: string[] = [];
  if (repo === "Projects") reasons.push("workspace_root_repo_alias");
  if (repo && TEST_FIXTURE_REPO_RE.test(repo)) reasons.push("test_fixture_repo");
  if (isTempPath(repo)) reasons.push("repo_field_is_temp_path");
  return reasons;
}

// Producers must not enqueue work the janitor will immediately abandon.
// Idempotency only spans OPEN tasks, so an invalid-scope source used to loop
// forever: enqueue → invalid_task abandon → re-enqueue next cycle. One month
// of that produced 19k abandoned summarize tasks from ~100 bad snippets.
export function isInvalidTaskRepo(repo: string | null): boolean {
  return invalidTaskScopeReasons(repo).length > 0;
}

function payloadString(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === "string" && value.trim() ? value : null;
}

function taskTargetReasons(db: RecallDb, task: TaskRow): string[] {
  const payload = (task.payload ?? {}) as Record<string, unknown>;
  if (task.kind === "verify_capture" || task.kind === "refine_candidate") {
    const memoryId = payloadString(payload, "memory_id");
    if (!memoryId) return ["target_memory_id_missing"];
    const row = db.select({ status: memories.status })
      .from(memories)
      .where(eq(memories.id, memoryId))
      .get();
    if (!row) return ["target_memory_missing"];
    if (row.status === "rejected") return ["target_memory_rejected"];
  }

  if (task.kind === "merge_duplicates") {
    const rawCandidates = Array.isArray(payload.candidates) ? payload.candidates : [];
    const ids = rawCandidates
      .map((candidate) => {
        if (!candidate || typeof candidate !== "object") return null;
        const id = (candidate as { id?: unknown }).id;
        return typeof id === "string" && id.trim() ? id : null;
      })
      .filter((id): id is string => id != null);

    if (ids.length < 2) return ["merge_candidates_insufficient"];
    const live = db.select({ id: memories.id })
      .from(memories)
      .where(and(
        inArray(memories.id, ids),
        inArray(memories.status, ["active", "candidate"]),
      ))
      .all();
    if (live.length < 2) return ["merge_candidates_not_live"];
  }

  if (task.kind === "extract_rules_from_prompt") {
    const rawPrompt = payloadString(payload, "raw_prompt");
    if (rawPrompt && isNonUserCaptureContext(rawPrompt)) {
      return ["non_user_capture_context"];
    }
  }

  return [];
}

/**
 * Abandon open tasks that can no longer produce useful work. This keeps the
 * agent-facing queue truthful after deterministic cleanup rejects fixture rows
 * or after older repo detection bugs put tasks under aliases like "Projects".
 */
export function abandonInvalidOpenTasks(db: RecallDb, now: Date = new Date()): number {
  const rows = db.select().from(memoryMaintenanceTasks)
    .where(inArray(memoryMaintenanceTasks.status, OPEN_STATUSES))
    .all();

  let changed = 0;
  const nowIso = now.toISOString();
  for (const row of rows) {
    const reasons = [
      ...invalidTaskScopeReasons(row.repo),
      ...taskTargetReasons(db, row),
    ];
    if (reasons.length === 0) continue;

    const result = db.update(memoryMaintenanceTasks)
      .set({
        status: "abandoned",
        failure_reason: `invalid_task:${[...new Set(reasons)].join(",")}`.slice(0, 500),
        claimed_by: null,
        claimed_at: null,
        claim_expires_at: null,
        completed_at: nowIso,
      })
      .where(and(
        eq(memoryMaintenanceTasks.id, row.id),
        inArray(memoryMaintenanceTasks.status, OPEN_STATUSES),
      ))
      .run();
    changed += result.changes;
  }
  return changed;
}

/**
 * Such a task holds what the user typed, and nothing can make it again. While
 * the model is away it waits; only its age ends it (expireStalePendingTasks).
 */
const USER_WORDS_KIND = "extract_rules_from_prompt" satisfies MaintenanceTaskKind;

export function applyBacklogCaps(
  db: RecallDb,
  config: Pick<EnqueueConfig, "max_pending" | "max_per_kind">,
): number {
  let dropped = 0;

  const overKindRows = db.select({
    kind: memoryMaintenanceTasks.kind,
    count: sql<number>`count(*)`.as("count"),
  })
    .from(memoryMaintenanceTasks)
    .where(eq(memoryMaintenanceTasks.status, "pending"))
    .groupBy(memoryMaintenanceTasks.kind)
    .all();

  for (const { kind, count } of overKindRows) {
    if (count <= config.max_per_kind) continue;
    const toDrop = count - config.max_per_kind;
    dropped += dropLowestPriorityPending(db, toDrop, { kind: kind as MaintenanceTaskKind });
  }

  const pendingCount = db.select({ n: sql<number>`count(*)` })
    .from(memoryMaintenanceTasks)
    .where(and(eq(memoryMaintenanceTasks.status, "pending"), ne(memoryMaintenanceTasks.kind, USER_WORDS_KIND)))
    .get()?.n ?? 0;

  if (pendingCount > config.max_pending) {
    dropped += dropLowestPriorityPending(db, pendingCount - config.max_pending);
  }

  return dropped;
}

function dropLowestPriorityPending(
  db: RecallDb,
  limit: number,
  filter: { kind?: MaintenanceTaskKind } = {},
): number {
  const conditions = [
    eq(memoryMaintenanceTasks.status, "pending"),
    ne(memoryMaintenanceTasks.kind, USER_WORDS_KIND),
  ];
  if (filter.kind) conditions.push(eq(memoryMaintenanceTasks.kind, filter.kind));

  const ids = db.select({ id: memoryMaintenanceTasks.id })
    .from(memoryMaintenanceTasks)
    .where(and(...conditions))
    .orderBy(memoryMaintenanceTasks.priority, sql`${memoryMaintenanceTasks.created_at} DESC`)
    .limit(limit)
    .all()
    .map((r) => r.id);

  if (!ids.length) return 0;

  const result = db.delete(memoryMaintenanceTasks)
    .where(inArray(memoryMaintenanceTasks.id, ids))
    .run();
  return result.changes;
}
