import { and, desc, gte, inArray, isNotNull, lt, ne, sql } from "drizzle-orm";
import { isFinishedWork } from "../capture/provenance.js";
import type { RecallDb } from "../db/client.js";
import { memories } from "../db/schema.js";
import { rowToMemory } from "./memory-row.js";
import type { MemoryItem } from "../types.js";

const MARKED_AT = sql`json_extract(${memories.capture_context}, '$.finished_work.at')`;
const MARKED_SESSION = sql`json_extract(${memories.capture_context}, '$.finished_work.session')`;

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
    .map(rowToMemory)
    .filter(isFinishedWork);
}
