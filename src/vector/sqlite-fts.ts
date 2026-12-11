import type { RecallDb } from "../db/client.js";
import { eq } from "drizzle-orm";
import { memories } from "../db/schema.js";
import { getSynonyms } from "./synonyms.js";
import { retrievalText } from "../models/retrieval-text.js";
import { BACKGROUND_INDEX_BATCH_SIZE, processInResponsiveBatches } from "../embeddings/responsive-batches.js";

const FTS_MEMORY_INDEX = "fts_memory_index";

// Porter stemming so `degree`≈`degrees`, `graduate`≈`graduated`. Closes most
// of the single-session-user gap in LongMemEval-S. Coupled with unicode61 +
// diacritic folding so accented inputs match unaccented index rows.
const FTS_TOKENIZER = `porter unicode61 remove_diacritics 2`;

type MemoryRow = typeof memories.$inferSelect;

function getSqlite(db: RecallDb) {
  return db.$client;
}

function shouldIndexLexically(
  memory: Pick<MemoryRow, "status" | "confidence">,
) {
  return memory.status !== "rejected" && memory.status !== "transient";
}

// Stem-safe identifier shape: alphabetic only and ≥4 chars. Tokens with
// digits, dots, slashes, etc. are kept as exact phrases (no prefix '*').
function isPrefixable(token: string) {
  return token.length >= 4 && /^[A-Za-z]+$/.test(token);
}

function emitToken(token: string, prefixDisabled: boolean): string {
  return !prefixDisabled && isPrefixable(token)
    ? `"${token}"*`
    : `"${token}"`;
}

function expandTokenWithSynonyms(
  token: string,
  prefixDisabled: boolean,
  synonymsDisabled: boolean,
): string {
  const base = emitToken(token, prefixDisabled);
  if (synonymsDisabled) return base;
  const syns = getSynonyms(token);
  if (syns.length === 0) return base;
  const alts = syns.map((s) => emitToken(s, prefixDisabled));
  return `(${[base, ...alts].join(" OR ")})`;
}

/**
 * Which tokeniser/DSL a lexical query uses.
 *
 * `expanded` (default) is the shipped builder: stemmed phrases, prefix
 * wildcards for identifier-like tokens, synonym groups, and AND/OR joining.
 * `plain` is the authorization-safe strategy used when a query must not gain
 * terms it did not contain: every Unicode letter/number run becomes one
 * quoted phrase term, deduplicated, joined with OR, no prefixes, no synonyms,
 * and no AND override.
 */
export type FtsQueryStrategy = "expanded" | "plain";

const PLAIN_TOKEN_RE = /[\p{L}\p{N}]+/gu;

function quoteFtsPhrase(token: string) {
  return `"${token.replace(/"/g, '""')}"`;
}

/** Plain Unicode token bag-of-words: literal terms only, OR-joined. */
function buildPlainFtsQuery(query: string): string | null {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const match of query.matchAll(PLAIN_TOKEN_RE)) {
    const token = match[0];
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(quoteFtsPhrase(token));
  }
  return terms.length > 0 ? terms.join(" OR ") : null;
}

/** True when the literal Unicode token strategy has work to do. */
export function hasPlainFtsTerms(query: string): boolean {
  return buildPlainFtsQuery(query) !== null;
}

const RETRIEVAL_FILLER_TERMS = new Set([
  "a", "am", "an", "are", "always", "can", "could", "did", "do", "does",
  "explain", "for", "how", "i", "is", "it", "may", "me", "please", "should",
  "tell", "that", "the", "this", "to", "was", "we", "were", "what", "when",
  "where", "which", "who", "why", "will", "would", "you",
]);

/** A Unicode-safe empty-query guard which still preserves IDs and numbers. */
export function hasMeaningfulPlainFtsTerms(query: string): boolean {
  return [...query.matchAll(PLAIN_TOKEN_RE)].some((match) => {
    const token = match[0];
    return /\p{N}/u.test(token) || !RETRIEVAL_FILLER_TERMS.has(token.toLowerCase());
  });
}

function buildFtsQuery(query: string, mode?: "and" | "or") {
  const tokens = query
    .match(/[A-Za-z0-9_.:/-]+/g)
    ?.map((token) => token.replace(/"/g, '""'))
    .filter(Boolean) ?? [];

  if (tokens.length === 0) return null;
  // Default is AND-of-phrase tokens, which is the right call for the short
  // coding-rule queries we ship for. Set RECALL_FTS_MODE=or for natural-
  // language haystacks (e.g. LongMemEval) where AND is too strict.
  // FTS5 needs an explicit `AND` keyword when joining a parenthesized
  // synonym group with the next token (implicit-AND via whitespace is only
  // valid between bare phrases) — use the keyword form universally so both
  // shapes work.
  const join = (mode ?? (process.env.RECALL_FTS_MODE === "or" ? "or" : "and")) === "or" ? " OR " : " AND ";
  const prefixDisabled = process.env.RECALL_FTS_PREFIX === "false";
  const synonymsDisabled = process.env.RECALL_SYNONYMS === "false";
  return tokens
    .map((token) =>
      expandTokenWithSynonyms(token, prefixDisabled, synonymsDisabled),
    )
    .join(join);
}

function getFtsCreateSql(db: RecallDb, table: string): string | null {
  const row = getSqlite(db)
    .prepare("select sql from sqlite_master where type = 'table' and name = ?")
    .get(table) as { sql: string } | undefined;
  return row?.sql ?? null;
}

export function ensureMemoryFtsIndex(db: RecallDb) {
  const sqlite = getSqlite(db);
  const existing = getFtsCreateSql(db, FTS_MEMORY_INDEX);
  const needsMigration = existing !== null && !existing.includes("porter");
  if (needsMigration) {
    sqlite.exec(`drop table if exists ${FTS_MEMORY_INDEX};`);
  }
  sqlite.exec(`
    create virtual table if not exists ${FTS_MEMORY_INDEX} using fts5(
      memory_id UNINDEXED,
      text,
      repo UNINDEXED,
      status UNINDEXED,
      type UNINDEXED,
      scope UNINDEXED,
      path_scope UNINDEXED,
      tokenize="${FTS_TOKENIZER}"
    );
  `);
  if (needsMigration) {
    rebuildMemoryFtsIndex(db);
  }
}

export function dropMemoryFtsIndex(db: RecallDb) {
  getSqlite(db).exec(`drop table if exists ${FTS_MEMORY_INDEX};`);
}

export function removeMemoryFtsRow(
  db: RecallDb,
  memoryId: string,
) {
  const sqlite = getSqlite(db);
  const exists = sqlite
    .prepare("select 1 from sqlite_master where type = 'table' and name = ?")
    .get(FTS_MEMORY_INDEX);
  if (!exists) return;
  sqlite.prepare(`delete from ${FTS_MEMORY_INDEX} where memory_id = ?`).run(memoryId);
}

export function upsertMemoryFtsRow(
  db: RecallDb,
  memory: Pick<MemoryRow, "id" | "text" | "note" | "repo" | "status" | "type" | "scope" | "path_scope" | "confidence">,
) {
  ensureMemoryFtsIndex(db);

  if (!shouldIndexLexically(memory)) {
    removeMemoryFtsRow(db, memory.id);
    return;
  }

  const sqlite = getSqlite(db);
  sqlite.prepare(`delete from ${FTS_MEMORY_INDEX} where memory_id = ?`).run(memory.id);
  sqlite.prepare(`
    insert into ${FTS_MEMORY_INDEX} (
      memory_id,
      text,
      repo,
      status,
      type,
      scope,
      path_scope
    ) values (?, ?, ?, ?, ?, ?, ?)
  `).run(
    memory.id,
    retrievalText(memory),
    memory.repo ?? "",
    memory.status,
    memory.type,
    memory.scope,
    memory.path_scope ?? "",
  );
}

export function syncMemoryFtsIndex(
  db: RecallDb,
  memoryId: string,
) {
  const memory = db
    .select()
    .from(memories)
    .where(eq(memories.id, memoryId))
    .get();

  if (!memory) {
    removeMemoryFtsRow(db, memoryId);
    return "removed";
  }

  upsertMemoryFtsRow(db, memory);
  return shouldIndexLexically(memory) ? "stored" : "removed";
}

export function rebuildMemoryFtsIndex(
  db: RecallDb,
  options: { repo?: string } = {},
): number {
  if (options.repo) {
    ensureMemoryFtsIndex(db);
    getSqlite(db)
      .prepare(`delete from ${FTS_MEMORY_INDEX} where repo = ?`)
      .run(options.repo);
  } else {
    dropMemoryFtsIndex(db);
    ensureMemoryFtsIndex(db);
  }

  const rows = db.select().from(memories).all()
    .filter((row) => !options.repo || row.repo === options.repo)
    .filter((row) => shouldIndexLexically(row));

  const sqlite = getSqlite(db);
  const stmt = sqlite.prepare(`
    insert into ${FTS_MEMORY_INDEX} (
      memory_id,
      text,
      repo,
      status,
      type,
      scope,
      path_scope
    ) values (?, ?, ?, ?, ?, ?, ?)
  `);

  const insertMany = sqlite.transaction((batch: typeof rows) => {
    for (const row of batch) {
      stmt.run(
        row.id,
        retrievalText(row),
        row.repo ?? "",
        row.status,
        row.type,
        row.scope,
        row.path_scope ?? "",
      );
    }
  });

  insertMany(rows);
  return rows.length;
}

export async function rebuildMemoryFtsIndexResponsive(
  db: RecallDb,
  options: { repo?: string } = {},
): Promise<number> {
  if (options.repo) {
    ensureMemoryFtsIndex(db);
    getSqlite(db).prepare(`delete from ${FTS_MEMORY_INDEX} where repo = ?`).run(options.repo);
  } else {
    dropMemoryFtsIndex(db);
    ensureMemoryFtsIndex(db);
  }
  const rows = db.select().from(memories).all()
    .filter((row) => !options.repo || row.repo === options.repo)
    .filter((row) => shouldIndexLexically(row));
  const sqlite = getSqlite(db);
  const stmt = sqlite.prepare(`
    insert into ${FTS_MEMORY_INDEX} (memory_id, text, repo, status, type, scope, path_scope)
    values (?, ?, ?, ?, ?, ?, ?)
  `);
  const insertMany = sqlite.transaction((batch: typeof rows) => {
    for (const row of batch) {
      stmt.run(row.id, retrievalText(row), row.repo ?? "", row.status, row.type, row.scope, row.path_scope ?? "");
    }
  });
  await processInResponsiveBatches(rows, async (batch) => { insertMany(batch); }, {
    batchSize: BACKGROUND_INDEX_BATCH_SIZE,
  });
  return rows.length;
}

export function verifyMemoryFtsIndex(
  db: RecallDb,
  options: { repo?: string } = {},
) {
  const sqlite = getSqlite(db);
  const exists = sqlite
    .prepare("select 1 from sqlite_master where type = 'table' and name = ?")
    .get(FTS_MEMORY_INDEX);

  const expected = db.select().from(memories).all()
    .filter((row) => !options.repo || row.repo === options.repo)
    .filter((row) => shouldIndexLexically(row)).length;

  let indexed = 0;
  if (exists) {
    if (options.repo) {
      const result = sqlite
        .prepare(`select count(*) as count from ${FTS_MEMORY_INDEX} where repo = ?`)
        .get(options.repo) as { count: number };
      indexed = result.count;
    } else {
      const result = sqlite
        .prepare(`select count(*) as count from ${FTS_MEMORY_INDEX}`)
        .get() as { count: number };
      indexed = result.count;
    }
  }

  return {
    expected,
    indexed,
    drift: expected - indexed,
  };
}

export function searchMemoryFtsIndex(
  db: RecallDb,
  query: string,
  options: {
    repo?: string;
    limit?: number;
    mode?: "and" | "or";
    queryStrategy?: FtsQueryStrategy;
    memoryIds?: readonly string[];
  } = {},
): Array<{ memory_id: string; lexical_rank: number }> {
  ensureMemoryFtsIndex(db);

  const sqlite = getSqlite(db);
  const limit = options.limit ?? 10;
  const ftsQuery =
    options.queryStrategy === "plain"
      ? buildPlainFtsQuery(query)
      : buildFtsQuery(query, options.mode);
  if (!ftsQuery) return [];
  if (options.memoryIds?.length === 0) return [];
  // One bound JSON array instead of thousands of placeholders: the allowlist
  // is an equality filter evaluated before `limit`, so a large authorization
  // set can neither blow the statement parameter cap nor truncate results.
  const allowlistJson = options.memoryIds ? JSON.stringify([...options.memoryIds]) : null;
  const idClause = allowlistJson === null ? "" : ` and memory_id in (select value from json_each(?))`;
  const params = options.repo
    ? [ftsQuery, options.repo, ...(allowlistJson === null ? [] : [allowlistJson]), limit]
    : [ftsQuery, ...(allowlistJson === null ? [] : [allowlistJson]), limit];

  if (options.repo) {
    return sqlite.prepare(`
      select memory_id, bm25(${FTS_MEMORY_INDEX}) as lexical_rank
      from ${FTS_MEMORY_INDEX}
      where ${FTS_MEMORY_INDEX} match ?
        and repo = ?
        ${idClause}
      order by lexical_rank
      limit ?
    `).all(...params) as Array<{ memory_id: string; lexical_rank: number }>;
  }

  return sqlite.prepare(`
    select memory_id, bm25(${FTS_MEMORY_INDEX}) as lexical_rank
    from ${FTS_MEMORY_INDEX}
    where ${FTS_MEMORY_INDEX} match ?
      ${idClause}
    order by lexical_rank
    limit ?
  `).all(...params) as Array<{ memory_id: string; lexical_rank: number }>;
}
