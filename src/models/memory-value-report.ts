import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { memories, memoryValueEvents } from "../db/schema.js";

export interface MemoryValueReport {
  window_start: string;
  window_end: string;
  events_total: number;
  injections: number;
  used: number;
  outcomes: Record<string, number>;
  retrieval_misses: number;
  injected_tokens_estimate: number;
  saved_tokens_estimate: number;
  net_tokens_estimate: number;
  top_savers: Array<{
    memory_id: string;
    text: string;
    saved_tokens_estimate: number;
    used: number;
    followed: number;
  }>;
}

export function computeMemoryValueReport(
  db: RecallDb,
  opts: { sinceIso?: string } = {},
): MemoryValueReport {
  const now = new Date();
  const start = opts.sinceIso ?? new Date(now.getTime() - 14 * 86_400_000).toISOString();
  const end = now.toISOString();

  const totals = db.select({
    events_total: sql<number>`count(*)`.as("events_total"),
    injections: sql<number>`sum(case when ${memoryValueEvents.event_type} = 'injected' then 1 else 0 end)`.as("injections"),
    used: sql<number>`sum(case when ${memoryValueEvents.event_type} = 'used' then 1 else 0 end)`.as("used"),
    retrieval_misses: sql<number>`sum(case when ${memoryValueEvents.event_type} = 'retrieval_miss' then 1 else 0 end)`.as("retrieval_misses"),
    injected_tokens_estimate: sql<number>`coalesce(sum(${memoryValueEvents.injected_tokens_estimate}), 0)`.as("injected_tokens_estimate"),
    saved_tokens_estimate: sql<number>`coalesce(sum(${memoryValueEvents.saved_tokens_estimate}), 0)`.as("saved_tokens_estimate"),
  })
    .from(memoryValueEvents)
    .where(gte(memoryValueEvents.created_at, start))
    .get();

  const outcomeRows = db.select({
    outcome: memoryValueEvents.event_type,
    count: sql<number>`count(*)`.as("count"),
  })
    .from(memoryValueEvents)
    .where(and(
      gte(memoryValueEvents.created_at, start),
      inArray(memoryValueEvents.event_type, ["followed", "overridden", "ignored", "contradicted"]),
    ))
    .groupBy(memoryValueEvents.event_type)
    .all();

  const topRows = db.select({
    memory_id: memoryValueEvents.memory_id,
    text: memories.text,
    saved_tokens_estimate: sql<number>`coalesce(sum(${memoryValueEvents.saved_tokens_estimate}), 0)`.as("saved_tokens_estimate"),
    used: sql<number>`sum(case when ${memoryValueEvents.event_type} = 'used' then 1 else 0 end)`.as("used"),
    followed: sql<number>`sum(case when ${memoryValueEvents.event_type} = 'followed' then 1 else 0 end)`.as("followed"),
  })
    .from(memoryValueEvents)
    .leftJoin(memories, eq(memoryValueEvents.memory_id, memories.id))
    .where(and(
      gte(memoryValueEvents.created_at, start),
      inArray(memoryValueEvents.event_type, ["followed", "used"]),
      inArray(memories.status, ["active", "candidate"]),
    ))
    .groupBy(memoryValueEvents.memory_id, memories.text)
    .orderBy(desc(sql`coalesce(sum(${memoryValueEvents.saved_tokens_estimate}), 0)`))
    .limit(5)
    .all();

  const outcomes: Record<string, number> = {};
  for (const row of outcomeRows) outcomes[row.outcome] = row.count;

  const injectedTokens = Number(totals?.injected_tokens_estimate ?? 0);
  const savedTokens = Number(totals?.saved_tokens_estimate ?? 0);

  return {
    window_start: start,
    window_end: end,
    events_total: Number(totals?.events_total ?? 0),
    injections: Number(totals?.injections ?? 0),
    used: Number(totals?.used ?? 0),
    outcomes,
    retrieval_misses: Number(totals?.retrieval_misses ?? 0),
    injected_tokens_estimate: injectedTokens,
    saved_tokens_estimate: savedTokens,
    net_tokens_estimate: savedTokens - injectedTokens,
    top_savers: topRows
      .filter((row) => row.memory_id && row.text)
      .map((row) => ({
        memory_id: row.memory_id!,
        text: row.text!,
        saved_tokens_estimate: Number(row.saved_tokens_estimate ?? 0),
        used: Number(row.used ?? 0),
        followed: Number(row.followed ?? 0),
      })),
  };
}
