import { eq, and, gte, like, sql } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { memories } from "../db/schema.js";
import { rowToMemory } from "./memory-row.js";
import {
  type MemoryItem,
  type MemoryQuery,
} from "../types.js";



export function getMemory(
  db: RecallDb,
  id: string,
): MemoryItem | undefined {
  const row = db.select().from(memories).where(eq(memories.id, id)).get();
  if (!row) return undefined;
  return rowToMemory(row);
}

export function queryMemories(
  db: RecallDb,
  query: MemoryQuery,
): MemoryItem[] {
  const conditions = [];

  if (query.repo) conditions.push(eq(memories.repo, query.repo));
  if (query.status) conditions.push(eq(memories.status, query.status));
  if (query.type) conditions.push(eq(memories.type, query.type));
  if (query.scope) conditions.push(eq(memories.scope, query.scope));
  if (query.min_confidence != null)
    conditions.push(gte(memories.confidence, query.min_confidence));
  if (query.path) conditions.push(like(memories.path_scope, `%${query.path}%`));
  if (query.auto_inject != null) conditions.push(eq(memories.auto_inject, query.auto_inject));

  let statement = db.select().from(memories).$dynamic();
  if (conditions.length > 0) {
    statement = statement.where(and(...conditions));
  }
  if (query.offset != null) {
    statement = statement.offset(query.offset);
  }
  if (query.limit != null) {
    statement = statement.limit(query.limit);
  }

  const rows = statement.all();

  return rows.map(rowToMemory);
}

export function listMemories(
  db: RecallDb,
  repo?: string,
  options: Pick<MemoryQuery, "limit" | "offset"> = {},
): MemoryItem[] {
  return queryMemories(db, {
    repo,
    limit: options.limit,
    offset: options.offset,
  });
}

export function listRepos(db: RecallDb): string[] {
  return [...new Set(
    db.select({ repo: memories.repo }).from(memories)
      .where(sql`${memories.status} != 'rejected'`)
      .all()
      .map((row) => row.repo)
      .filter((repo): repo is string => Boolean(repo)),
  )].sort();
}

