import { and, eq, inArray, lt, ne, sql, type SQL } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { memoryMaintenanceTasks } from "../db/schema.js";
import type { MaintenanceTaskKind } from "../types.js";
import type { EnqueueConfig } from "./task-queue.js";

// Pending work that waits: expiry, the backlog caps and the wait after a failed call.

/**
 * Holds what the user typed. Nothing can make it again, so while the model is
 * away it waits; only its age ends it (expireStalePendingTasks).
 */
const USER_WORDS_KIND = "extract_rules_from_prompt" satisfies MaintenanceTaskKind;
export const USER_WORDS_MAX_AGE_DAYS = 14;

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
    .set({
      status: "abandoned",
      failure_reason: "expired_no_dispatcher",
      completed_at: now.toISOString(),
    })
    .where(and(
      eq(memoryMaintenanceTasks.status, "pending"),
      lt(memoryMaintenanceTasks.created_at, isoDaysBefore(now, days)),
      kindFilter,
    ))
    .run().changes;
  // What the user typed has its own, fixed age, whatever the summary window says.
  return expire(ne(memoryMaintenanceTasks.kind, USER_WORDS_KIND), maxAgeDays)
    + expire(eq(memoryMaintenanceTasks.kind, USER_WORDS_KIND), USER_WORDS_MAX_AGE_DAYS);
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

export interface BacklogCapOptions {
  /** Tasks of what the user typed are not dropped. Only when the own model is chosen. */
  exemptUserWords?: boolean;
}

export function applyBacklogCaps(
  db: RecallDb,
  config: Pick<EnqueueConfig, "max_pending" | "max_per_kind">,
  options: BacklogCapOptions = {},
): number {
  const exempt = options.exemptUserWords === true;
  let dropped = 0;

  const overKindRows = db.select({
    kind: memoryMaintenanceTasks.kind,
    count: sql<number>`count(*)`.as("count"),
  })
    .from(memoryMaintenanceTasks)
    .where(and(eq(memoryMaintenanceTasks.status, "pending"), exemptKindFilter(exempt)))
    .groupBy(memoryMaintenanceTasks.kind)
    .all();

  for (const { kind, count } of overKindRows) {
    if (count <= config.max_per_kind) continue;
    const toDrop = count - config.max_per_kind;
    dropped += dropLowestPriorityPending(db, toDrop, { kind: kind as MaintenanceTaskKind, exempt });
  }

  const pendingCount = db.select({ n: sql<number>`count(*)` })
    .from(memoryMaintenanceTasks)
    .where(and(eq(memoryMaintenanceTasks.status, "pending"), exemptKindFilter(exempt)))
    .get()?.n ?? 0;

  if (pendingCount > config.max_pending) {
    dropped += dropLowestPriorityPending(db, pendingCount - config.max_pending, { exempt });
  }

  return dropped;
}

function exemptKindFilter(exempt: boolean): SQL | undefined {
  return exempt ? ne(memoryMaintenanceTasks.kind, USER_WORDS_KIND) : undefined;
}

function dropLowestPriorityPending(
  db: RecallDb,
  limit: number,
  filter: { kind?: MaintenanceTaskKind; exempt?: boolean } = {},
): number {
  const conditions: (SQL | undefined)[] = [
    eq(memoryMaintenanceTasks.status, "pending"),
    exemptKindFilter(filter.exempt === true),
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
