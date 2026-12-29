import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initStandaloneDb } from "../src/db/client.js";
import { handleSessionStartHook } from "../src/cli/hook.js";
import { SESSION_LIST_CONFIRMED_HEADING } from "../src/compiler/session-list.js";
import { applyExtractRulesFromPrompt } from "../src/maintenance/appliers.js";
import { applyMergeDuplicates } from "../src/maintenance/appliers-memory.js";
import { produceMergeDuplicateTasks } from "../src/maintenance/task-producers.js";
import { getMemory, queryMemories } from "../src/models/memory.js";
import { retrievalText } from "../src/models/retrieval-text.js";
import { flushEmbeddingJobs, storeEmbedding } from "../src/embeddings/embeddings.js";
import * as embeddingsModule from "../src/embeddings/embeddings.js";
import { listTasks } from "../src/maintenance/task-queue.js";
import type { EmbeddingConfig, MaintenanceTask } from "../src/types.js";

const repo = "acme/shop";
const config: EmbeddingConfig = {
  provider: "all-MiniLM-L6-v2", model: "test-model", dimensions: 3, version: "test-v1", similarity_threshold: 0.9,
};

let counter = 0;
function freshDb() {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  return initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-merge-life-")), `test-${counter++}.db`));
}

function extractTask(sessionId: string): MaintenanceTask {
  const at = new Date().toISOString();
  return {
    id: `task-${sessionId}`, kind: "extract_rules_from_prompt", status: "submitted", priority: 14,
    repo, target_key: `prompt:${sessionId}`,
    payload: { repo, path: null, session_id: sessionId, raw_prompt: "record this" },
    result: null, failure_reason: null, claimed_by: "test", claimed_at: at, claim_expires_at: null,
    submitted_at: at, completed_at: null, created_at: at, attempts: 1, max_attempts: 3,
  };
}
afterEach(async () => {
  vi.restoreAllMocks();
  await flushEmbeddingJobs();
  delete process.env.RECALL_EMBEDDINGS_DISABLED;
});

describe("two sentences in two sessions, one merge", () => {
  it("leaves one line under what was said more than once in a new session", async () => {
    vi.spyOn(embeddingsModule, "loadEmbeddingConfigFromEnv").mockReturnValue(config);
    const db = freshDb();
    const first = "Use pnpm for installs";
    const second = "Install packages with pnpm";
    applyExtractRulesFromPrompt(db, extractTask("s1"), { rules: [{ text: first, type: "rule", scope: "repo", confidence: 0.9, durability: "durable" }] });
    applyExtractRulesFromPrompt(db, extractTask("s2"), { rules: [{ text: second, type: "rule", scope: "repo", confidence: 0.9, durability: "durable" }] });
    const memories = queryMemories(db, { repo });
    expect(memories).toHaveLength(2);
    for (const memory of memories) storeEmbedding(db, memory.id, retrievalText(memory), Float32Array.from([1, 0, 0]), config);

    expect(await produceMergeDuplicateTasks(db, { merge_similarity_threshold: 0.9 })).toBe(1);
    const [task] = listTasks(db, { kinds: ["merge_duplicates"] });
    const candidates = (task!.payload as { candidates: Array<{ id: string; text: string }> }).candidates;
    const winner = candidates.find((c) => c.text === first)!;
    const loser = candidates.find((c) => c.text === second)!;
    applyMergeDuplicates(db, task!, { winner_id: winner.id, same_ids: [loser.id] });

    expect(memories.map((m) => getMemory(db, m.id)!.status).sort()).toEqual(["active", "rejected"]);
    const list = (await handleSessionStartHook({ session_id: "s3", repo, agent: "claude-code" }, { db })).injection?.text ?? "";
    const confirmed = list.split(`${SESSION_LIST_CONFIRMED_HEADING}\n`)[1] ?? "";
    expect(confirmed).toContain(first);
    expect(confirmed.match(/Use pnpm for installs/g)).toHaveLength(1);
  });
});
