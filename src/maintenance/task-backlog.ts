import { and, eq, inArray, lt, sql, type SQL } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { memoryMaintenanceTasks } from "../db/schema.js";
import type { MaintenanceTaskKind } from "../types.js";
import type { EnqueueConfig } from "./task-queue.js";

// Pending work that waits: expiry, the backlog caps and the wait after a failed call.

/** A task that is over. What an agent wrote, and the messages behind its report, were only for the questions about it, so they go now. */
export const over = (status: "completed" | "abandoned", completed_at = new Date().toISOString()) => ({
  status, completed_at, payload: sql`json_remove(${memoryMaintenanceTasks.payload}, '$.agent_said', '$.answer', '$.his_words')`,
});

/** Tasks queued for the own model wait 14 days at most, whatever the summary window says. */
export const USER_WORDS_MAX_AGE_DAYS = 14;

const QUEUED_FOR_OWN = sql`json_extract(${memoryMaintenanceTasks.payload}, '$.queued_for') IS 'own'`;
export const NOT_QUEUED_FOR_OWN = sql`json_extract(${memoryMaintenanceTasks.payload}, '$.queued_for') IS NOT 'own'`;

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
  const expire = (kindFilter: SQL | undefined, days: number) => db.update(memoryMaintenanceTasks)
    .set({ ...over("abandoned", now.toISOString()), failure_reason: "expired_no_dispatcher" })
    .where(and(
      eq(memoryMaintenanceTasks.status, "pending"),
      lt(memoryMaintenanceTasks.created_at, isoDaysBefore(now, days)),
      kindFilter,
    ))
    .run().changes;
  // Only tasks queued for the own model have the fixed 14 days; others use the given window.
  return expire(NOT_QUEUED_FOR_OWN, maxAgeDays)
    + expire(QUEUED_FOR_OWN, USER_WORDS_MAX_AGE_DAYS);
}

function isoDaysBefore(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString();
}

/** Keep the task out of the dispatcher until `untilIso`; used after a failed call. */
export function deferPendingTask(db: RecallDb, taskId: string, untilIso: string): void {
  db.update(memoryMaintenanceTasks)
    .set({ not_before: untilIso })
    .where(and(
      eq(memoryMaintenanceTasks.id, taskId),
      eq(memoryMaintenanceTasks.status, "pending"),
    ))
    .run();
}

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
    .where(and(eq(memoryMaintenanceTasks.status, "pending"), NOT_QUEUED_FOR_OWN))
    .groupBy(memoryMaintenanceTasks.kind)
    .all();

  for (const { kind, count } of overKindRows) {
    if (count <= config.max_per_kind) continue;
    const toDrop = count - config.max_per_kind;
    dropped += dropLowestPriorityPending(db, toDrop, { kind: kind as MaintenanceTaskKind });
  }

  const pendingCount = db.select({ n: sql<number>`count(*)` })
    .from(memoryMaintenanceTasks)
    .where(and(eq(memoryMaintenanceTasks.status, "pending"), NOT_QUEUED_FOR_OWN))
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
  const conditions: (SQL | undefined)[] = [
    eq(memoryMaintenanceTasks.status, "pending"),
    NOT_QUEUED_FOR_OWN,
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
