import { and, eq, sql } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { activityEvents } from "../db/schema.js";
import type { ActivitySource } from "../types.js";
import { createActivityEvent } from "./activity.js";
import { listInjectedMemoryIdsForSession } from "./memory-injections.js";

const EVENT_NAME = "session_list_delivered";

/**
 * One entry for each part, and none for each memory. Every session gets the list,
 * so standing on it is no sign that a memory is right or was used. Entries in
 * memory_injections would say so, and confirm or weaken it after a few sessions.
 */
export function recordSessionListPart(
  db: RecallDb,
  given: { session_id: string; repo: string | null; source: ActivitySource; part: number; memory_ids: string[] },
): void {
  createActivityEvent(db, {
    session_id: given.session_id,
    repo: given.repo,
    source: given.source,
    event_type: "session_event",
    memory_ids: given.memory_ids,
    request: { name: EVENT_NAME, part: given.part },
    result: { delivered_at: new Date().toISOString() },
  });
}

/** The parts of the list that a session was given, and for which project. Without one it is null. */
export function sessionListParts(
  db: RecallDb,
  sessionId: string,
): Array<{ part: number; repo: string | null; memory_ids: string[] }> {
  return db.select({
    repo: activityEvents.repo,
    part: sql<number>`json_extract(${activityEvents.request}, '$.part')`,
    memory_ids: activityEvents.memory_ids,
  })
    .from(activityEvents)
    .where(and(
      eq(activityEvents.session_id, sessionId),
      eq(activityEvents.event_type, "session_event"),
      sql`json_extract(${activityEvents.request}, '$.name') = ${EVENT_NAME}`,
    ))
    .all()
    .map((row) => ({ part: row.part, repo: row.repo, memory_ids: row.memory_ids as unknown as string[] }));
}

/** Every memory that a session has seen, from the list or as a match of a message. */
export function memoriesGivenInSession(db: RecallDb, sessionId: string): Set<string> {
  const given = listInjectedMemoryIdsForSession(db, sessionId);
  for (const { memory_ids } of sessionListParts(db, sessionId)) for (const id of memory_ids) given.add(id);
  return given;
}
