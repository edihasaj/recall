import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";

import { initStandaloneDb } from "../src/db/client.js";
import { compileContextHybrid } from "../src/compiler/context.js";
import { hybridSearch } from "../src/embeddings/embeddings.js";
import { createMemory } from "../src/models/memory.js";
import { searchMemoryFtsIndex, syncMemoryFtsIndex } from "../src/vector/sqlite-fts.js";
import { resetRerankerCache, setRerankScorerForTests } from "../src/embeddings/reranker.js";
import { setLlmJudgeForTests } from "../src/embeddings/llm-judge.js";

afterEach(() => {
  vi.unstubAllEnvs();
  setRerankScorerForTests(null);
  setLlmJudgeForTests(null);
  resetRerankerCache();
});

function freshDb() {
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("RECALL_RETRIEVAL_MODE", "lexical-first");
  return initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-lexical-policy-")), "recall.db"));
}

function seed(db: ReturnType<typeof freshDb>, repo: string, text: string, extra: Record<string, unknown> = {}) {
  const id = createMemory(db, {
    repo, type: "rule", scope: "repo", source: "user_correction", confidence: 0.9, text, ...extra,
  } as Parameters<typeof createMemory>[1]);
  syncMemoryFtsIndex(db, id);
  return id;
}

describe("lexical-first policy and graders", () => {
  it("keeps Unicode results inside the compiler-authorized repository and path", async () => {
    const db = freshDb();
    const repo = "review/allowed";
    const allowed = seed(db, repo, "北京部署使用配置。", { scope: "path", path_scope: "src/**" });
    const foreign = seed(db, "other/private", "北京部署使用配置。北京部署使用配置。");
    for (let index = 0; index < 120; index++) {
      seed(db, "other/private", "北京部署使用配置。北京部署使用配置。北京部署使用配置。", { dedupe: false });
    }
    const wrongPath = seed(db, repo, "北京部署使用配置。北京部署使用配置。", { scope: "path", path_scope: "private/**" });
    const wrongSession = seed(db, repo, "北京部署使用配置。北京部署使用配置。", {
      scope: "session",
      evidence: [{ type: "session_correction", session: "other", context: "User correction: use Beijing deployment.", timestamp: new Date().toISOString() }],
    });
    expect(searchMemoryFtsIndex(db, "北京部署使用配置", { queryStrategy: "plain", limit: 80 })
      .map((match) => match.memory_id)).not.toContain(allowed);

    const pack = await compileContextHybrid(db, {
      repo, path: "src/app.ts", session_id: "current", query_text: "北京部署使用配置", embedding_config: null,
    });

    expect(pack.memories_included).toEqual([allowed]);
    expect(pack.memories_included).not.toContain(foreign);
    expect(pack.memories_included).not.toContain(wrongPath);
    expect(pack.memories_included).not.toContain(wrongSession);
  });

  it("applies enabled reranker and judge verdicts, while preserving raw BM25 on grader failure", async () => {
    const db = freshDb();
    const repo = "review/graders";
    const id = seed(db, repo, "Project silverglen uses pnpm.");
    const request = { repo, session_id: "grader", query_text: "silverglen unknownport", embedding_config: null };
    vi.stubEnv("RECALL_RERANK", "true");
    vi.stubEnv("RECALL_RERANK_MIN_SCORE", "0.5");

    setRerankScorerForTests(async () => [0.1]);
    expect((await compileContextHybrid(db, request)).memories_included).toEqual([]);
    setRerankScorerForTests(async () => [0.9]);
    expect((await compileContextHybrid(db, { ...request, session_id: "high" })).memories_included).toEqual([id]);
    setRerankScorerForTests(async () => { throw new Error("reranker unavailable"); });
    expect((await compileContextHybrid(db, { ...request, session_id: "failed" })).memories_included).toEqual([id]);
    setRerankScorerForTests(async () => [Number.NaN]);
    expect((await compileContextHybrid(db, { ...request, session_id: "malformed" })).memories_included).toEqual([id]);

    vi.stubEnv("RECALL_RELEVANCE_LLM", "true");
    setRerankScorerForTests(async () => [0.1]);
    setLlmJudgeForTests(async (_query, candidates) => new Map(candidates.map((memory) => [memory.id, 3])));
    expect((await compileContextHybrid(db, { ...request, session_id: "judged" })).memories_included).toEqual([id]);
    setLlmJudgeForTests(async () => null);
    expect((await compileContextHybrid(db, { ...request, session_id: "judge-failed" })).memories_included).toEqual([]);
    setRerankScorerForTests(async () => { throw new Error("reranker unavailable"); });
    expect((await compileContextHybrid(db, { ...request, session_id: "both-failed" })).memories_included).toEqual([id]);
  });

  it("reranks the full lexical candidate window before applying the final limit", async () => {
    const db = freshDb();
    const repo = "review/limit";
    seed(db, repo, "Project silverglen uses pnpm.");
    const desired = seed(db, repo, "Project silverglen raremarker uses yarn.");
    vi.stubEnv("RECALL_RERANK", "true");
    vi.stubEnv("RECALL_RERANK_MIN_SCORE", "0.5");
    const documents: string[][] = [];
    setRerankScorerForTests(async (_query, values) => {
      documents.push(values);
      return values.map((value) => value.includes("raremarker") ? 0.9 : 0.1);
    });

    const results = await hybridSearch(db, "silverglen", null, { repo, limit: 1 });
    expect(documents[0]).toHaveLength(2);
    expect(results.map((result) => result.memory.id)).toEqual([desired]);
  });

  it("keeps native BM25 order in the final lexical pack", async () => {
    const db = freshDb();
    const repo = "review/bm25";
    const first = seed(db, repo, "Silverglen migration uses a green circuit safely.");
    const second = seed(db, repo, "Silverglen workers use a blue route.");

    const pack = await compileContextHybrid(db, {
      repo, session_id: "bm25", query_text: "silverglen migration", embedding_config: null,
    });

    expect(pack.memories_included).toEqual([first, second]);
  });
});
