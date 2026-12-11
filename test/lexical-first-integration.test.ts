import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";

import { initStandaloneDb } from "../src/db/client.js";
import { compileContextHybrid } from "../src/compiler/context.js";
import { hybridSearch } from "../src/embeddings/embeddings.js";
import { setEmbeddingObserver } from "../src/embeddings/embedding-observer.js";
import { createMemory } from "../src/models/memory.js";
import { createHistorySnippet } from "../src/history/snippets.js";
import { syncMemoryFtsIndex } from "../src/vector/sqlite-fts.js";
import { ensureMemoryVecIndex } from "../src/vector/sqlite-vec.js";
import { syncHistoryFtsIndex } from "../src/vector/sqlite-fts-history.js";
import { installMockEmbeddingProvider } from "./helpers/mock-embedding-provider.js";
import type { EmbeddingConfig } from "../src/types.js";

const config: EmbeddingConfig = {
  provider: "nomic",
  model: "test-model",
  dimensions: 3,
  version: "test",
  similarity_threshold: 0.8,
};

afterEach(() => {
  delete process.env.RECALL_RETRIEVAL_MODE;
  delete process.env.RECALL_EMBEDDINGS_DISABLED;
  vi.restoreAllMocks();
  setEmbeddingObserver(null);
});

function freshDb() {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  return initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-lexical-first-")), "recall.db"));
}

describe("lexical-first retrieval", () => {
  it("injects an authorized literal hit without dispatching an embedding", async () => {
    const db = freshDb();
    const id = createMemory(db, {
      repo: "fixture/lexical", type: "rule", scope: "repo", source: "user_correction",
      confidence: 0.9, text: "Use pnpm workspace filters for the release command.",
    });
    syncMemoryFtsIndex(db, id);
    delete process.env.RECALL_EMBEDDINGS_DISABLED;
    process.env.RECALL_RETRIEVAL_MODE = "lexical-first";
    installMockEmbeddingProvider(() => { throw new Error("embedding must not run"); });
    const events: string[] = [];
    setEmbeddingObserver((event) => events.push(event.type));

    const result = await compileContextHybrid(db, {
      repo: "fixture/lexical", query_text: "pnpm workspace filters", embedding_config: config,
    });

    expect(result.memories_included).toEqual([id]);
    expect(events).toContain("retrieval_branch");
    expect(events).not.toContain("dispatch");
  });

  it("does not load a model for an empty authorized set or filler-only query", async () => {
    const db = freshDb();
    delete process.env.RECALL_EMBEDDINGS_DISABLED;
    process.env.RECALL_RETRIEVAL_MODE = "lexical-first";
    installMockEmbeddingProvider(() => { throw new Error("embedding must not run"); });

    await expect(hybridSearch(db, "explain how", config, { eligibleIds: [] })).resolves.toEqual([]);
    await expect(hybridSearch(db, "explain how", config, { eligibleIds: ["allowed"] })).resolves.toEqual([]);
  });

  it("includes a lexical history hit even when its raw BM25 score is tiny", async () => {
    const db = freshDb();
    const historyId = createHistorySnippet(db, {
      repo: "fixture/history", kind: "decision_summary", text: "Repo: fixture/history\nUse pnpm workspaces.",
    });
    syncHistoryFtsIndex(db, historyId);
    delete process.env.RECALL_EMBEDDINGS_DISABLED;
    process.env.RECALL_RETRIEVAL_MODE = "lexical-first";
    installMockEmbeddingProvider(() => { throw new Error("embedding must not run"); });

    const result = await compileContextHybrid(db, {
      repo: "fixture/history", query_text: "pnpm", embedding_config: config,
    });

    expect(result.history_included).toEqual([historyId]);
  });

  it("uses one semantic query dispatch only after an authorized lexical miss", async () => {
    const db = freshDb();
    const repo = "fixture/fallback";
    const id = createMemory(db, {
      repo, type: "rule", scope: "repo", source: "user_correction", confidence: 0.9,
      text: "Use uv for package management.",
    });
    syncMemoryFtsIndex(db, id);
    ensureMemoryVecIndex(db, 3);
    db.$client.prepare(`
      insert into vec_memory_index (embedding, memory_id, repo, status, type, scope)
      values (?, ?, ?, ?, ?, ?)
    `).run(Float32Array.from([1, 0, 0]), id, repo, "active", "rule", "repo");
    delete process.env.RECALL_EMBEDDINGS_DISABLED;
    process.env.RECALL_RETRIEVAL_MODE = "lexical-first";
    installMockEmbeddingProvider(() => [1, 0, 0]);
    const events: Array<{ type: string; purpose?: string; count?: number; branch?: string }> = [];
    setEmbeddingObserver((event) => events.push(event));

    const results = await hybridSearch(db, "silverglen", config, { repo, eligibleIds: [id] });

    expect(results.map((result) => result.memory.id)).toEqual([id]);
    expect(events).toEqual(expect.arrayContaining([
      { type: "retrieval_branch", branch: "semanticFallback" },
      { type: "dispatch", purpose: "query", count: 1 },
    ]));
    expect(events.filter((event) => event.type === "dispatch")).toHaveLength(1);
  });

  it("falls back to semantic retrieval when the lexical index is unavailable", async () => {
    const db = freshDb();
    const repo = "fixture/fts-unavailable";
    const id = createMemory(db, {
      repo, type: "rule", scope: "repo", source: "user_correction", confidence: 0.9,
      text: "Use uv for package management.",
    });
    ensureMemoryVecIndex(db, 3);
    db.$client.prepare(`
      insert into vec_memory_index (embedding, memory_id, repo, status, type, scope)
      values (?, ?, ?, ?, ?, ?)
    `).run(Float32Array.from([0.6, 0.8, 0]), id, repo, "active", "rule", "repo");
    delete process.env.RECALL_EMBEDDINGS_DISABLED;
    process.env.RECALL_RETRIEVAL_MODE = "lexical-first";
    installMockEmbeddingProvider(() => [1, 0, 0]);
    const fts = await import("../src/vector/sqlite-fts.js");
    vi.spyOn(fts, "searchMemoryFtsIndex").mockImplementation(() => { throw new Error("FTS unavailable"); });
    const events: Array<{ type: string; branch?: string }> = [];
    setEmbeddingObserver((event) => events.push(event));

    const result = await compileContextHybrid(db, {
      repo, session_id: "fts-unavailable", query_text: "uv package", embedding_config: config,
    });

    // Vector similarity is 0.6, below config.similarity_threshold (0.8), so
    // this reaches the compiler's lazy authorized-corpus coverage gate.
    expect(result.memories_included).toEqual([id]);
    expect(events).toEqual(expect.arrayContaining([
      { type: "retrieval_branch", branch: "error" },
      { type: "retrieval_branch", branch: "semanticFallback" },
    ]));
  });
});
