import { and, desc, gte, inArray, isNotNull, lt, ne, sql } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { memories } from "../db/schema.js";
import { rowToMemory } from "./memory-row.js";
import type { MemoryItem } from "../types.js";

const MARKED_AT = sql`json_extract(${memories.capture_context}, '$.finished_work.at')`;
const MARKED_SESSION = sql`json_extract(${memories.capture_context}, '$.finished_work.session')`;

/** Whether a capture_context carries the finished-work marker. Works on stored rows and decoded memories. */
export function isFinishedWorkCaptureContext(context: unknown): boolean {
  if (typeof context === "string") {
    try { context = JSON.parse(context); } catch { return false; }
  }
  return Boolean(context && typeof context === "object" && !Array.isArray(context)
    && (context as { finished_work?: unknown }).finished_work && typeof (context as { finished_work?: unknown }).finished_work === "object");
}

export const isFinishedWorkMemory = (memory: Pick<MemoryItem, "capture_context">): boolean =>
  isFinishedWorkCaptureContext(memory.capture_context);

export interface FinishedWorkQuery {
  /** Only lines noted in this session. */
  session?: string;
  /** Only these repo names. Callers pass every alias of one project. */
  repos?: string[];
  /** Only lines noted at or after this ISO time. */
  since?: string;
  /** Only lines noted before this ISO time. */
  before?: string;
  limit?: number;
}

/** Marked, non-rejected lines, newest first. Selected in SQL, so a big store stays cheap. */
export function finishedWorkMemories(db: RecallDb, query: FinishedWorkQuery = {}): MemoryItem[] {
  const conditions = [isNotNull(MARKED_AT), ne(memories.status, "rejected")];
  if (query.session) conditions.push(sql`${MARKED_SESSION} = ${query.session}`);
  if (query.repos && query.repos.length > 0) conditions.push(inArray(memories.repo, query.repos));
  if (query.since) conditions.push(gte(MARKED_AT, query.since));
  if (query.before) conditions.push(lt(MARKED_AT, query.before));
  return db.select().from(memories)
    .where(and(...conditions))
    .orderBy(desc(MARKED_AT))
    .limit(query.limit ?? 1000)
    .all()
    .map(rowToMemory);
}
