import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initStandaloneDb } from "../src/db/client.js";
import {
  flushEmbeddingJobs,
  hybridSearch,
  loadEmbeddingConfigFromEnv,
} from "../src/embeddings/embeddings.js";
import { createMemory } from "../src/models/memory.js";
import { compileContextHybridLocal } from "../src/compiler/context-hybrid.js";
import { installMockEmbeddingProvider } from "./helpers/mock-embedding-provider.js";

let dbCounter = 0;

function freshDb() {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  const dir = mkdtempSync(join(tmpdir(), "recall-fts-phase3-"));
  return initStandaloneDb(join(dir, `test-${dbCounter++}.db`));
}

function vectorForText(text: string) {
  const normalized = text.toLowerCase();
  if (normalized.includes("pytest -q")) return [1, 1, 0];
  if (normalized.includes("pytest")) return [0.95, 0.9, 0];
  if (normalized.includes("pnpm")) return [1, 0, 0];
  return [0, 0, 1];
}

function installEmbeddingMock() {
  installMockEmbeddingProvider((text) => vectorForText(text));
}

afterEach(async () => {
  await flushEmbeddingJobs();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete process.env.RECALL_EMBEDDINGS_DISABLED;
  delete process.env.RECALL_EMBEDDING_DIMS;
  delete process.env.RECALL_EMBEDDING_VERSION;
});

describe("phase 3 lexical index", () => {
  it("supports lexical-only search when embeddings are disabled", async () => {
    const db = freshDb();

    createMemory(db, {
      type: "command",
      text: "Run pytest -q",
      scope: "repo",
      repo: "test/repo",
      source: "user_correction",
      confidence: 0.8,
    });

    await flushEmbeddingJobs();

    const results = await hybridSearch(db, "pytest", null, {
      repo: "test/repo",
      limit: 5,
    });

    expect(results).toHaveLength(1);
    expect(results[0].memory.text).toBe("Run pytest -q");
    expect(results[0].lexical_score).toBeGreaterThan(0);
    expect(results[0].similarity).toBe(0);
  });

  it.each([
    ["pass", "passes"],
    ["class", "classes"],
    ["status", "statuses"],
  ])("retrieves memories written with %s or %s from either query", async (singular, plural) => {
    const db = freshDb();
    const repo = "test/repo";
    vi.stubEnv("RECALL_FTS_PREFIX", "false");
    vi.stubEnv("RECALL_SYNONYMS", "false");
    const texts = [`Put the current ${singular} in the report.`, `Review previous ${plural} in the ledger.`];
    const ids = texts.map((text) => createMemory(db, {
      type: "rule",
      text,
      scope: "repo",
      repo,
      source: "user_correction",
      confidence: 0.9,
    })).sort();

    // Exercise the lexical relevance gate with embeddings enabled and no indexed vectors.
    delete process.env.RECALL_EMBEDDINGS_DISABLED;
    process.env.RECALL_EMBEDDING_DIMS = "3";
    process.env.RECALL_EMBEDDING_VERSION = "test-v1";
    installEmbeddingMock();

    for (const query_text of [singular, `${plural.toUpperCase()}.`]) {
      const matches = await hybridSearch(db, query_text, null, { repo });
      expect.soft(matches.map(({ memory }) => memory.id).sort()).toEqual(ids);

      const result = await compileContextHybridLocal(db, { repo, query_text });
      expect.soft(result.memories_included.sort()).toEqual(ids);
      for (const text of texts) expect.soft(result.text).toContain(text);
    }

    const [match] = await hybridSearch(db, `current ${plural}`, null, { repo });
    expect(match?.memory.text).toBe(texts[0]);
  });

  it("lets lexical rank break ties between semantically similar matches", async () => {
    const db = freshDb();
    delete process.env.RECALL_EMBEDDINGS_DISABLED;
    installEmbeddingMock();
    process.env.RECALL_EMBEDDING_DIMS = "3";
    process.env.RECALL_EMBEDDING_VERSION = "test-v1";

    createMemory(db, {
      type: "command",
      text: "Run pytest -q",
      scope: "repo",
      repo: "test/repo",
      source: "user_correction",
      confidence: 0.8,
    });
    createMemory(db, {
      type: "decision",
      text: "Use pytest for local test runs",
      scope: "repo",
      repo: "test/repo",
      source: "user_correction",
      confidence: 0.8,
    });

    await flushEmbeddingJobs();

    const config = loadEmbeddingConfigFromEnv();
    const results = await hybridSearch(db, "pytest -q", config, {
      repo: "test/repo",
      limit: 5,
    });

    expect(results).toHaveLength(2);
    expect(results[0].memory.text).toBe("Run pytest -q");
    expect(results[0].lexical_score).toBeGreaterThan(results[1].lexical_score);
    expect(results[0].score).toBeGreaterThan(results[1].score);
  });

  it("drops low-similarity vector matches from hybrid search", async () => {
    const db = freshDb();
    delete process.env.RECALL_EMBEDDINGS_DISABLED;
    installEmbeddingMock();
    process.env.RECALL_EMBEDDING_DIMS = "3";
    process.env.RECALL_EMBEDDING_VERSION = "test-v1";

    createMemory(db, {
      type: "command",
      text: "Run pytest -q",
      scope: "repo",
      repo: "test/repo",
      source: "user_correction",
      confidence: 0.8,
    });
    createMemory(db, {
      type: "rule",
      text: "Use pnpm as package manager",
      scope: "repo",
      repo: "test/repo",
      source: "user_correction",
      confidence: 0.99,
    });

    await flushEmbeddingJobs();

    const config = loadEmbeddingConfigFromEnv();
    const results = await hybridSearch(db, "pytest -q", config, {
      repo: "test/repo",
      limit: 5,
    });

    expect(results).toHaveLength(1);
    expect(results[0].memory.text).toBe("Run pytest -q");
    expect(results[0].similarity).toBeGreaterThanOrEqual(0.8);
  });
});
