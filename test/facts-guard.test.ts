import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { eq } from "drizzle-orm";
import { initStandaloneDb } from "../src/db/client.js";
import { memories } from "../src/db/schema.js";
import { createMemory, getMemory, queryMemories } from "../src/models/memory.js";
import { applyExtractRulesFromPrompt } from "../src/maintenance/appliers.js";
import { applyMergeDuplicates } from "../src/maintenance/appliers-memory.js";
import { produceMergeDuplicateTasks, produceRefineCandidateTasks } from "../src/maintenance/task-producers.js";
import { listTasks } from "../src/maintenance/task-queue.js";
import { DEFAULT_ENQUEUE_CONFIG } from "../src/maintenance/task-queue.js";
import { flushEmbeddingJobs } from "../src/embeddings/embeddings.js";
import type { MaintenanceTask } from "../src/types.js";

let counter = 0;
function freshDb() {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  const dir = mkdtempSync(join(tmpdir(), "recall-facts-guard-"));
  return initStandaloneDb(join(dir, `test-${counter++}.db`));
}

afterEach(async () => {
  vi.restoreAllMocks();
  await flushEmbeddingJobs();
  delete process.env.RECALL_EMBEDDINGS_DISABLED;
});

function extractTask(sessionId: string): MaintenanceTask {
  const at = new Date().toISOString();
  return {
    id: `task-${sessionId}`, kind: "extract_rules_from_prompt", status: "submitted", priority: 14,
    repo: "test/repo", target_key: `prompt:${sessionId}`,
    payload: { repo: "test/repo", path: null, session_id: sessionId, raw_prompt: "record this fact" },
    result: null, failure_reason: null, claimed_by: "test", claimed_at: at, claim_expires_at: null,
    submitted_at: at, completed_at: null, created_at: at, attempts: 1, max_attempts: 3,
  };
}

function extract(db: ReturnType<typeof freshDb>, sessionId: string, text: string) {
  applyExtractRulesFromPrompt(db, extractTask(sessionId), {
    rules: [{ text, type: "decision", scope: "repo", confidence: 0.9, durability: "durable" }],
  });
}

describe("capture keeps a changed detail as its own memory", () => {
  const pairs: Array<[string, string]> = [
    [
      "The billing database at Acme is led by Arben this quarter and next",
      "The billing database at Acme is led by Drita this quarter and next",
    ],
    [
      "The service accepts 100 requests per minute from the client",
      "The service accepts 200 requests per minute from the client",
    ],
    [
      "The nightly release is scheduled for 12 January in the production environment only",
      "The nightly release is scheduled for 19 January in the production environment only",
    ],
  ];

  for (const [first, second] of pairs) {
    it(`splits ${JSON.stringify(first)} from ${JSON.stringify(second)}`, () => {
      const db = freshDb();
      extract(db, "s1", first);
      extract(db, "s2", second);
      const found = queryMemories(db, { repo: "test/repo" });
      expect(found).toHaveLength(2);
      expect(found.every((m) => m.status !== "active")).toBe(true);
      expect(found.every((m) => m.repetition_count === 0)).toBe(true);
    });
  }

  it("counts the same fact word for word in a second session as one repetition", () => {
    const db = freshDb();
    const text = "The billing database at Acme is led by Arben this quarter and next";
    extract(db, "s1", text);
    extract(db, "s2", text);
    const found = queryMemories(db, { repo: "test/repo" });
    expect(found).toHaveLength(1);
    expect(found[0]!.repetition_count).toBe(1);
  });
});

function mergeTask(candidates: Array<{ id: string; text: string }>): MaintenanceTask {
  return {
    id: randomUUID(), kind: "merge_duplicates", status: "claimed", priority: 8,
    repo: "test/repo", target_key: `merge_duplicates:${candidates[0]!.id}`,
    payload: {
      repo: "test/repo", type: "rule",
      candidates: candidates.map((c) => ({ id: c.id, text: c.text, scope: "repo", path_scope: null })),
    },
    result: null, failure_reason: null, claimed_by: "test", claimed_at: null, claim_expires_at: null,
    submitted_at: null, completed_at: null, created_at: new Date().toISOString(),
    attempts: 1, max_attempts: 3,
  };
}

function ordinary(db: ReturnType<typeof freshDb>, text: string) {
  return createMemory(db, {
    type: "rule", text, scope: "repo", repo: "test/repo",
    source: "user_correction", confidence: 0.9, dedupe: false,
  });
}

describe("merge step", () => {
  it("rejects nothing for an old task whose pair differs only in a number", () => {
    const db = freshDb();
    const winner = ordinary(db, "The service accepts 100 requests per minute from the client");
    const loser = ordinary(db, "The service accepts 200 requests per minute from the client");
    applyMergeDuplicates(db, mergeTask([
      { id: winner, text: "The service accepts 100 requests per minute from the client" },
      { id: loser, text: "The service accepts 200 requests per minute from the client" },
    ]), { winner_id: winner });
    expect(getMemory(db, loser)?.status).not.toBe("rejected");
    expect(getMemory(db, winner)?.text).toBe("The service accepts 100 requests per minute from the client");
  });

  it("does not take a winner_text that loses a number, but still merges the duplicate", () => {
    const db = freshDb();
    const winner = ordinary(db, "The service accepts 100 requests per minute from the client");
    const loser = ordinary(db, "The service accepts 100 requests per minute from the client");
    applyMergeDuplicates(db, mergeTask([
      { id: winner, text: "The service accepts 100 requests per minute from the client" },
      { id: loser, text: "The service accepts 100 requests per minute from the client" },
    ]), {
      winner_id: winner,
      winner_text: "The service accepts requests per minute from the client",
    });
    expect(getMemory(db, winner)?.text).toBe("The service accepts 100 requests per minute from the client");
    expect(getMemory(db, loser)?.status).toBe("rejected");
  });

  it("still merges a plain duplicate", () => {
    const db = freshDb();
    const winner = ordinary(db, "Use pnpm for package installs");
    const loser = ordinary(db, "Use pnpm for package installs");
    applyMergeDuplicates(db, mergeTask([
      { id: winner, text: "Use pnpm for package installs" },
      { id: loser, text: "Use pnpm for package installs" },
    ]), { winner_id: winner });
    expect(getMemory(db, loser)?.status).toBe("rejected");
    expect(getMemory(db, winner)?.status).not.toBe("rejected");
  });

  it("produces no task for a pair differing only in a number", async () => {
    const db = freshDb();
    const first = ordinary(db, "The service accepts 100 requests per minute from the client");
    const second = ordinary(db, "The service accepts 200 requests per minute from the client");
    const embeddings = await import("../src/embeddings/embeddings.js");
    vi.spyOn(embeddings, "loadEmbeddingConfigFromEnv").mockReturnValue({
      provider: "nomic", model: "test-model", dimensions: 3, version: "test-v1", similarity_threshold: 0.9,
    });
    vi.spyOn(embeddings, "findSemanticDuplicates").mockImplementation(async () => [
      { id: second, text: "The service accepts 200 requests per minute from the client", similarity: 0.97 },
      { id: first, text: "The service accepts 100 requests per minute from the client", similarity: 0.97 },
    ]);
    await expect(produceMergeDuplicateTasks(db, { merge_similarity_threshold: 0.9 })).resolves.toBe(0);
    expect(listTasks(db, { kinds: ["merge_duplicates"] })).toHaveLength(0);
  });

  it("still produces a task for a plain duplicate", async () => {
    const db = freshDb();
    // Fixed ids fix the cluster-walk order, as in ump-dedupe.test.ts.
    const first = "11111111-0000-4000-8000-000000000002";
    const second = "22222222-0000-4000-8000-000000000003";
    const now = new Date().toISOString();
    for (const id of [first, second]) {
      db.insert(memories).values({
        id, type: "rule", text: "Use pnpm for package installs", scope: "repo",
        path_scope: null, repo: "test/repo", status: "active", confidence: 0.9,
        source: "user_correction", evidence: [], capture_context: null, note: null,
        supersedes: null, dedupe_key: null, created_at: now, updated_at: now,
        last_validated_at: null, last_injected_at: null, injection_count: 0,
        override_count: 0, repetition_count: 0, auto_inject: true,
      }).run();
    }
    const embeddings = await import("../src/embeddings/embeddings.js");
    vi.spyOn(embeddings, "loadEmbeddingConfigFromEnv").mockReturnValue({
      provider: "nomic", model: "test-model", dimensions: 3, version: "test-v1", similarity_threshold: 0.9,
    });
    vi.spyOn(embeddings, "findSemanticDuplicates").mockImplementation(async () => [
      { id: second, text: "Use pnpm for package installs", similarity: 0.97 },
      { id: first, text: "Use pnpm for package installs", similarity: 0.97 },
    ]);
    await expect(produceMergeDuplicateTasks(db, { merge_similarity_threshold: 0.9 })).resolves.toBe(1);
  });
});

describe("refine step", () => {
  it("makes no task for a repeated decision and still makes one for a repeated rule", () => {
    const db = freshDb();
    const decision = createMemory(db, {
      type: "decision", text: "Drita owns the queue", scope: "repo", path_scope: null,
      repo: "test/repo", source: "user_correction", confidence: 0.5,
    });
    const rule = createMemory(db, {
      type: "rule", text: "always use strict mode", scope: "repo", path_scope: null,
      repo: "test/repo", source: "user_correction", confidence: 0.5,
    });
    for (const id of [decision, rule]) {
      db.update(memories).set({ repetition_count: 2, status: "candidate" }).where(eq(memories.id, id)).run();
    }
    expect(produceRefineCandidateTasks(db, { refine_min_repetition: DEFAULT_ENQUEUE_CONFIG.refine_min_repetition })).toBe(1);
    const tasks = listTasks(db, { kinds: ["refine_candidate"] });
    expect(tasks).toHaveLength(1);
    expect((tasks[0].payload as { memory_id: string }).memory_id).toBe(rule);
  });
});
