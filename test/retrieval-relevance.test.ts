import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { passesRetrievalRelevance, retrievalQueryTokens, retrievalRelevance } from "../src/text/retrieval-relevance.js";
import { initStandaloneDb } from "../src/db/client.js";
import { createMemory } from "../src/models/memory.js";
import { hybridSearch } from "../src/embeddings/embeddings.js";
import { resetRerankerCache, setRerankScorerForTests } from "../src/embeddings/reranker.js";
import { compileContextHybrid } from "../src/compiler/context.js";
import { setLlmJudgeForTests } from "../src/embeddings/llm-judge.js";

function freshDb() {
  return initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-relevance-")), "recall.db"));
}

afterEach(() => {
  setRerankScorerForTests(null);
  setLlmJudgeForTests(null);
  resetRerankerCache();
  vi.unstubAllEnvs();
});

describe("offline retrieval relevance", () => {
  it("drops grammatical question filler before token normalization", () => {
    expect(retrievalQueryTokens("What does pnpm use when it installs packages?")).toEqual([
      "pnpm", "install", "package",
    ]);
  });

  it("requires the unknown property as well as a shared entity", () => {
    const corpus = [
      "Project Atlas deploys with pnpm.",
      "Project Atlas stores backups in S3.",
    ];
    const relevance = retrievalRelevance(
      "What port does Project Atlas use?",
      corpus[0],
      corpus,
    );

    expect(relevance.matched_tokens).toContain("project");
    expect(relevance.coverage).toBeLessThan(0.6);
    expect(passesRetrievalRelevance("What port does Project Atlas use?", corpus[0], corpus)).toBe(false);
  });

  it("keeps camel-case entity terms when rejecting an unknown property", () => {
    const document = "ProjectAtlas uses pnpm.";
    expect(passesRetrievalRelevance("What port does ProjectAtlas use?", document, [document])).toBe(false);
  });

  it("supports exact short tools, identifiers, and numeric terms", () => {
    const corpus = [
      "Use uv for Python packages.",
      "Run pnpm --filter api test.",
      "Use APIv2 on port 127.",
    ];

    expect(passesRetrievalRelevance("uv", corpus[0], corpus)).toBe(true);
    expect(passesRetrievalRelevance("pnpm filter api", corpus[1], corpus)).toBe(true);
    expect(passesRetrievalRelevance("apiv2 port 127", corpus[2], corpus)).toBe(true);
  });

  it("keeps runtime versions and one-digit values distinct", () => {
    const corpus = [
      "Run the service with ES2022 and keep retry count at 2.",
      "Run the service with ES2021 and keep retry count at 3.",
    ];

    expect(passesRetrievalRelevance("ES2022 retry 2", corpus[0], corpus)).toBe(true);
    expect(passesRetrievalRelevance("ES2022 retry 2", corpus[1], corpus)).toBe(false);
  });

  it("does not retain a collapsed version alias alongside its exact token", () => {
    const corpus = ["Use ES2021 as the package manager runtime."];
    expect(passesRetrievalRelevance("ES2022 package manager", corpus[0], corpus)).toBe(false);
  });

  it("preserves formatted versions and one-letter identifiers", () => {
    expect(passesRetrievalRelevance("__ES2022__", "Use ES2022.", ["Use ES2022."])).toBe(true);
    expect(passesRetrievalRelevance(
      "What package manager does _R_ use?",
      "Use Python for package management.",
      ["Use Python for package management."],
    )).toBe(false);
  });

  it("keeps an absent one-letter identifier in the coverage denominator", () => {
    const corpus = ["Use Python for package management."];
    expect(passesRetrievalRelevance("What package manager does R use?", corpus[0], corpus)).toBe(false);
  });

  it("matches a one-letter identifier on both the query and candidate", () => {
    const corpus = ["Use R for package management."];
    expect(passesRetrievalRelevance("What package manager does R use?", corpus[0], corpus)).toBe(true);
  });

  it("does not turn a contraction suffix into an unknown identifier", () => {
    const corpus = ["Never use pnpm."];
    expect(passesRetrievalRelevance("Don't use pnpm", corpus[0], corpus)).toBe(true);
    expect(passesRetrievalRelevance("Can't use pnpm", corpus[0], corpus)).toBe(true);
  });

  it("does not turn possessive or question apostrophes into an s identifier", () => {
    expect(retrievalQueryTokens("What's Forge's R version?")).not.toContain("s");
    expect(passesRetrievalRelevance(
      "What's Forge's R version?",
      "Forge uses R version 2.",
      ["Forge uses R version 2."],
    )).toBe(true);
  });

  it("keeps absent substantive terms in the coverage denominator", () => {
    const corpus = ["Use pnpm for package commands."];
    expect(passesRetrievalRelevance("pnpm lockfile migration", corpus[0], corpus)).toBe(false);
  });

  it("deduplicates identical retrieval text before document-frequency weighting", () => {
    const query = "atlas port";
    const document = "Atlas deploys with pnpm.";
    expect(retrievalRelevance(query, document, [document, document]).coverage)
      .toBe(retrievalRelevance(query, document, [document]).coverage);
  });

  it("uses OR only for hybrid candidates, then filters before the final limit", async () => {
    vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
    const db = freshDb();
    const repo = "fixture/relevance";
    const exact = createMemory(db, {
      repo, type: "command", scope: "repo", source: "user_correction", confidence: 0.9,
      text: "Use pnpm to install packages.",
    });
    createMemory(db, {
      repo, type: "rule", scope: "repo", source: "user_correction", confidence: 0.9,
      text: "Use pnpm for release scripts.",
    });

    const results = await hybridSearch(db, "What does pnpm install?", null, { repo, limit: 1 });
    expect(results.map((result) => result.memory.id)).toEqual([exact]);

    vi.stubEnv("RECALL_FTS_MODE", "and");
    expect(await hybridSearch(db, "What does pnpm install?", null, { repo, limit: 1 })).toEqual([]);
  });

  it("falls back to the conservative gate after reranker failure", async () => {
    vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
    vi.stubEnv("RECALL_RERANK", "true");
    const db = freshDb();
    const repo = "fixture/rerank-failure";
    const exact = createMemory(db, {
      repo, type: "command", scope: "repo", source: "user_correction", confidence: 0.9,
      text: "Run pnpm lockfile migration.",
    });
    createMemory(db, {
      repo, type: "rule", scope: "repo", source: "user_correction", confidence: 0.9,
      text: "Use pnpm for release scripts.",
    });
    setRerankScorerForTests(async () => { throw new Error("model unavailable"); });

    const results = await hybridSearch(db, "pnpm lockfile migration", null, { repo, limit: 2 });
    expect(results.map((result) => result.memory.id)).toEqual([exact]);
  });

  it.each([
    { name: "a NaN", scores: [Number.NaN, 0.9] },
    { name: "the wrong number of", scores: [] },
  ])("falls back to the conservative gate after %s reranker scores", async ({ scores }) => {
    vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
    vi.stubEnv("RECALL_RERANK", "true");
    const db = freshDb();
    const repo = "fixture/rerank-malformed";
    const exact = createMemory(db, {
      repo, type: "command", scope: "repo", source: "user_correction", confidence: 0.9,
      text: "Run pnpm lockfile migration.",
    });
    createMemory(db, {
      repo, type: "rule", scope: "repo", source: "user_correction", confidence: 0.9,
      text: "Use pnpm for release scripts.",
    });
    setRerankScorerForTests(async () => scores);

    const results = await hybridSearch(db, "pnpm lockfile migration", null, { repo, limit: 2 });
    expect(results.map((result) => result.memory.id)).toEqual([exact]);
  });

  it("lets a valid judge replace a low reranker score and restores the cutoff when it fails", async () => {
    vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
    vi.stubEnv("RECALL_RERANK", "true");
    vi.stubEnv("RECALL_RELEVANCE_LLM", "true");
    const db = freshDb();
    const repo = "fixture/combined-gates";
    const base = {
      repo, type: "rule" as const, scope: "repo" as const,
      source: "user_correction" as const, confidence: 0.9,
    };
    const relevant = createMemory(db, { ...base, text: "Never run load tests against staging." });
    const weakOverlap = createMemory(db, { ...base, text: "Staging deployments need a release note." });
    setRerankScorerForTests(async (_query, documents) => documents.map(() => 0.00001));
    const judged: string[][] = [];
    setLlmJudgeForTests(async (_query, memories) => {
      judged.push(memories.map((memory) => memory.id));
      return new Map(memories.map((memory) => [memory.id, memory.id === relevant ? 3 : 0]));
    });

    const pack = await compileContextHybrid(db, {
      repo, session_id: "combined-gates", query_text: "load tests against staging",
    });

    expect(judged[0]).toEqual(expect.arrayContaining([relevant, weakOverlap]));
    expect(pack.memories_included).toEqual([relevant]);
    setLlmJudgeForTests(async () => null);
    const fallback = await compileContextHybrid(db, {
      repo, session_id: "combined-gates-fallback", query_text: "load tests against staging",
    });
    expect(fallback.memories_included).not.toContain(relevant);
  });
});
