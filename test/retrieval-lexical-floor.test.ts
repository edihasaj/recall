import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initStandaloneDb } from "../src/db/client.js";
import { createMemory } from "../src/models/memory.js";
import { flushEmbeddingJobs } from "../src/embeddings/embeddings.js";
import { compileContextHybrid } from "../src/compiler/context.js";
import type { RecallDb } from "../src/db/client.js";

let dbCounter = 0;
function freshDb() {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  const dir = mkdtempSync(join(tmpdir(), "recall-lexical-floor-"));
  return initStandaloneDb(join(dir, `test-${dbCounter++}.db`));
}

afterEach(async () => {
  await flushEmbeddingJobs();
  vi.restoreAllMocks();
  delete process.env.RECALL_EMBEDDINGS_DISABLED;
});

// Conversational prompts used to clear the lexical relevance floor by sharing
// filler words with an unrelated rule: "fix" (from "fixed"), the
// negation-normalized "not" (from "never") and "one" (from "ones"). The
// retrieval score must discount all three.
const TUNNEL_RULE =
  "Always use the fixed tunnel domain example.test when asked for a tunnel; " +
  "never use a random domain unless a request names one.";

async function compileWithRule(db: RecallDb, query: string) {
  return compileContextHybrid(db, {
    repo: "test/repo",
    query_text: query,
    embedding_config: null,
    config: { confidence_threshold: 0.6 },
  });
}

function seededDb() {
  const db = freshDb();
  const id = createMemory(db, {
    type: "rule",
    text: TUNNEL_RULE,
    scope: "repo",
    repo: "test/repo",
    source: "user_correction",
    confidence: 0.9,
  });
  return { db, id };
}

describe("query lexical relevance floor", () => {
  for (const query of [
    "fix these other ones not fixed as well",
    "anything else I can use it for no?",
    "ok let's do that and verify",
  ]) {
    it(`does not inject an unrelated rule for filler-only overlap: "${query}"`, async () => {
      const { db, id } = seededDb();
      const result = await compileWithRule(db, query);
      expect(result.memories_included).not.toContain(id);
      expect(result.text).not.toContain("example.test");
    });
  }

  for (const query of [
    "set up a tunnel with the fixed domain",
    "which tunnel domain should I use",
  ]) {
    it(`still injects the rule for a distinctive-token query: "${query}"`, async () => {
      const { db, id } = seededDb();
      const result = await compileWithRule(db, query);
      expect(result.memories_included).toContain(id);
      expect(result.text).toContain("example.test");
    });
  }
});
