import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { memories } from "../src/db/schema.js";
import {
  ensureMemoryFtsIndex,
  rebuildMemoryFtsIndex,
  searchMemoryFtsIndex,
} from "../src/vector/sqlite-fts.js";

let counter = 0;

function freshDb(): RecallDb {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  const dir = mkdtempSync(join(tmpdir(), `recall-lexical-fts-`));
  return initStandaloneDb(join(dir, `test-${counter++}.db`));
}

function seed(db: RecallDb, rows: Array<{ id: string; text: string; repo?: string }>) {
  const now = new Date().toISOString();
  for (const row of rows) {
    db.insert(memories)
      .values({
        id: row.id,
        type: "rule",
        text: row.text,
        scope: "repo",
        repo: row.repo ?? "x",
        status: "active",
        source: "user_correction",
        confidence: 0.9,
        evidence: [],
        created_at: now,
        updated_at: now,
      })
      .run();
  }
  rebuildMemoryFtsIndex(db);
}

function ids(rows: Array<{ memory_id: string }>) {
  return rows.map((row) => row.memory_id);
}

afterEachCleanup();

function afterEachCleanup() {
  delete process.env.RECALL_FTS_MODE;
}

describe("plain FTS query strategy", () => {
  it("OR-joins deduped Unicode letter/number tokens without prefix or synonyms", () => {
    const db = freshDb();
    seed(db, [
      { id: "a", text: "Always run pytest before merging" },
      { id: "b", text: "Use pnpm for installs" },
      { id: "c", text: "Über config handling" },
    ]);

    // `pyteste` only matches via a prefix wildcard in the expanded builder; the
    // plain strategy is literal, so it must not reach row `a`'s stem.
    expect(ids(searchMemoryFtsIndex(db, "pytest pytest pnpm", { queryStrategy: "plain", limit: 10 })).sort()).toEqual(["a", "b"]);
    expect(ids(searchMemoryFtsIndex(db, "uber", { queryStrategy: "plain", limit: 10 }))).toEqual(["c"]);
    expect(searchMemoryFtsIndex(db, "!!! ???", { queryStrategy: "plain" })).toEqual([]);
  });

  it("treats FTS operators and punctuation as literal text, not DSL", () => {
    const db = freshDb();
    seed(db, [
      { id: "quoted", text: 'The word AND and the word OR live here' },
      { id: "plainrow", text: "Nothing relevant in this row" },
      { id: "stars", text: "prefix matching example" },
    ]);

    // `AND`/`OR`/`*`/`:` are quoted as ordinary terms; none of them can turn the
    // query into a boolean DSL expression or a syntax error.
    expect(() =>
      searchMemoryFtsIndex(db, 'AND OR NOT NEAR "unbalanced * : ^ -', { queryStrategy: "plain", limit: 10 }),
    ).not.toThrow();
    expect(ids(searchMemoryFtsIndex(db, "AND OR", { queryStrategy: "plain", limit: 10 }))).toEqual(["quoted"]);
  });

  it("ignores AND overrides for the plain strategy but leaves the expanded builder unchanged", () => {
    const db = freshDb();
    seed(db, [
      { id: "both", text: "alpha beta" },
      { id: "alphaonly", text: "alpha alone" },
    ]);

    expect(ids(searchMemoryFtsIndex(db, "alpha beta", { queryStrategy: "plain", mode: "and", limit: 10 })).sort()).toEqual(["alphaonly", "both"]);
    expect(ids(searchMemoryFtsIndex(db, "alpha beta", { mode: "and", limit: 10 }))).toEqual(["both"]);

    process.env.RECALL_FTS_MODE = "and";
    expect(ids(searchMemoryFtsIndex(db, "alpha beta", { queryStrategy: "plain", limit: 10 })).sort()).toEqual(["alphaonly", "both"]);
    expect(ids(searchMemoryFtsIndex(db, "alpha beta", { limit: 10 }))).toEqual(["both"]);
    delete process.env.RECALL_FTS_MODE;

    process.env.RECALL_FTS_MODE = "or";
    expect(ids(searchMemoryFtsIndex(db, "alpha beta", { limit: 10 })).sort()).toEqual(["alphaonly", "both"]);
    delete process.env.RECALL_FTS_MODE;
  });

  it("keeps a large authorization allowlist intact instead of dropping ids", () => {
    const db = freshDb();
    const authorized = ["target"];
    for (let i = 0; i < 33_000; i++) {
      authorized.push(`authorized-but-absent-${i}`);
    }
    seed(db, [{ id: "target", text: "shared keyword marker" }]);

    const hits = searchMemoryFtsIndex(db, "keyword", { queryStrategy: "plain", memoryIds: authorized, limit: 25 });
    expect(ids(hits)).toEqual(["target"]);
    expect(searchMemoryFtsIndex(db, "keyword", { queryStrategy: "plain", memoryIds: [], limit: 25 })).toEqual([]);
    expect(searchMemoryFtsIndex(db, "keyword", { queryStrategy: "plain", memoryIds: authorized, limit: 100_000 }).length).toBe(1);
  });
});
