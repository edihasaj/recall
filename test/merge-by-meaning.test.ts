import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { createMemory, getMemory } from "../src/models/memory.js";
import { retrievalText } from "../src/models/retrieval-text.js";
import { produceMergeDuplicateTasks } from "../src/maintenance/task-producers.js";
import { applyMergeDuplicates } from "../src/maintenance/appliers-memory.js";
import { listTasks } from "../src/maintenance/task-queue.js";
import { rollbackMemory } from "../src/audit/trail.js";
import { flushEmbeddingJobs, storeEmbedding } from "../src/embeddings/embeddings.js";
import type { EmbeddingConfig, EvidenceEntry, MaintenanceTask, MemoryType } from "../src/types.js";

const config: EmbeddingConfig = {
  provider: "all-MiniLM-L6-v2", model: "test-model", dimensions: 3, version: "test-v1", similarity_threshold: 0.9,
};

let counter = 0;
function freshDb() {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  return initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-merge-meaning-")), `test-${counter++}.db`));
}

function stubConfig() {
  return vi.spyOn(awaitEmbeddings(), "loadEmbeddingConfigFromEnv").mockReturnValue(config);
}
// Imported lazily so the spy lands on the same module the producer uses.
import * as embeddingsModule from "../src/embeddings/embeddings.js";
function awaitEmbeddings() { return embeddingsModule; }

function embed(db: RecallDb, id: string, vector: number[]) {
  storeEmbedding(db, id, retrievalText(getMemory(db, id)!), Float32Array.from(vector), config);
}

function say(db: RecallDb, text: string, options: {
  repo?: string | null; type?: MemoryType; scope?: string; path_scope?: string | null;
  confidence?: number; evidence?: EvidenceEntry[];
} = {}) {
  return createMemory(db, {
    type: options.type ?? "rule", text,
    scope: (options.scope ?? (options.repo === null ? "global" : "repo")) as never,
    path_scope: options.path_scope ?? null, repo: options.repo ?? "acme/shop",
    source: "user_correction", confidence: options.confidence ?? 0.9, dedupe: false,
    evidence: options.evidence,
  });
}

function userEvidence(session: string, timestamp: string, context = "said it"): EvidenceEntry {
  return { type: "session_correction", session, timestamp, context };
}

function mergeTask(candidates: Array<{ id: string; text: string }>): MaintenanceTask {
  const at = new Date().toISOString();
  return {
    id: randomUUID(), kind: "merge_duplicates", status: "claimed", priority: 8,
    repo: "acme/shop", target_key: `merge:${candidates[0]!.id}`,
    payload: { repo: "acme/shop", type: "rule", candidates: candidates.map((c) => ({ ...c, scope: "repo", path_scope: null })) },
    result: null, failure_reason: null, claimed_by: "test", claimed_at: null, claim_expires_at: null,
    submitted_at: null, completed_at: null, created_at: at, attempts: 1, max_attempts: 3,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await flushEmbeddingJobs();
  delete process.env.RECALL_EMBEDDINGS_DISABLED;
});

describe("producer compares stored vectors within groups", () => {
  it("compares entries without a repo among themselves, not with those of a repo", async () => {
    stubConfig();
    const db = freshDb();
    const first = say(db, "Never add emojis to commit messages", { repo: null });
    const second = say(db, "Do not put emojis in commit messages", { repo: null });
    const repoOne = say(db, "Never add emojis to commit messages", { repo: "acme/shop" });
    for (const id of [first, second, repoOne]) embed(db, id, [1, 0, 0]);
    await expect(produceMergeDuplicateTasks(db, { merge_similarity_threshold: 0.9 })).resolves.toBe(1);
    const tasks = listTasks(db, { kinds: ["merge_duplicates"] });
    expect(tasks).toHaveLength(1);
    expect((tasks[0]!.payload as { candidates: Array<{ id: string }> }).candidates.map((c) => c.id).sort()).toEqual([first, second].sort());
  });

  it("meets a rule and a decision, but not a review pattern or a session entry", async () => {
    stubConfig();
    const db = freshDb();
    const rule = say(db, "Use pnpm for installs", { type: "rule" });
    const decision = say(db, "Install packages with pnpm", { type: "decision" });
    const review = say(db, "Use pnpm for installs", { type: "review_pattern" });
    const session = say(db, "Use pnpm for installs", { scope: "session" });
    for (const id of [rule, decision, review, session]) embed(db, id, [1, 0, 0]);
    await expect(produceMergeDuplicateTasks(db, { merge_similarity_threshold: 0.9 })).resolves.toBe(1);
    const task = listTasks(db, { kinds: ["merge_duplicates"] })[0]!;
    expect((task.payload as { candidates: Array<{ id: string }> }).candidates.map((c) => c.id).sort()).toEqual([rule, decision].sort());
  });

  it("does not pair two paths, and does not pair a plain difference", async () => {
    stubConfig();
    const db = freshDb();
    const api = say(db, "Use zod for input", { path_scope: "packages/api" });
    const web = say(db, "Check input with zod", { path_scope: "packages/web" });
    const hundred = say(db, "The service accepts 100 requests per minute", {});
    const twoHundred = say(db, "The service accepts 200 requests per minute", {});
    for (const id of [api, web, hundred, twoHundred]) embed(db, id, [1, 0, 0]);
    await expect(produceMergeDuplicateTasks(db, { merge_similarity_threshold: 0.9 })).resolves.toBe(0);
  });
});

describe("applier keeps the evidence of a merge", () => {
  it("said in two sessions in other words becomes one active entry with both sessions", () => {
    const db = freshDb();
    const winner = say(db, "Use pnpm for installs", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-01T09:00:00Z")] });
    const loser = say(db, "Install packages with pnpm", { confidence: 0.5, evidence: [userEvidence("s2", "2026-01-02T09:00:00Z")] });
    const outcome = applyMergeDuplicates(db, mergeTask([{ id: winner, text: "" }, { id: loser, text: "" }]), { winner_id: winner, same_ids: [loser] });
    expect(getMemory(db, winner)).toMatchObject({ status: "active", repetition_count: 1 });
    expect(getMemory(db, winner)!.evidence.map((e) => (e as { session?: string }).session).sort()).toEqual(["s1", "s2"]);
    expect(getMemory(db, loser)!.status).toBe("rejected");
    expect(outcome.audit_entry_id).toBeTruthy();
  });

  it("a loser that an agent reported brings nothing, and byAgent confirms nothing", () => {
    const db = freshDb();
    const winner = say(db, "Use pnpm for installs", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-01T09:00:00Z")] });
    const loser = say(db, "Install packages with pnpm", { confidence: 0.5, evidence: [{ type: "session_correction", session: "s2", timestamp: "2026-01-02T09:00:00Z", context: "said it", reported_by_agent: true }] });
    applyMergeDuplicates(db, mergeTask([{ id: winner, text: "" }, { id: loser, text: "" }]), { winner_id: winner, same_ids: [loser] });
    expect(getMemory(db, winner)).toMatchObject({ status: "candidate", repetition_count: 0 });
    expect(getMemory(db, winner)!.evidence).toHaveLength(1);
  });

  it("byAgent does not promote even when the loser was user-written", () => {
    const db = freshDb();
    const winner = say(db, "Use pnpm for installs", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-01T09:00:00Z")] });
    const loser = say(db, "Install packages with pnpm", { confidence: 0.5, evidence: [userEvidence("s2", "2026-01-02T09:00:00Z")] });
    applyMergeDuplicates(db, mergeTask([{ id: winner, text: "" }, { id: loser, text: "" }]), { winner_id: winner, same_ids: [loser] }, true);
    expect(getMemory(db, winner)!.status).toBe("candidate");
    const added = getMemory(db, winner)!.evidence.find((e) => e.type === "session_correction" && e.session === "s2");
    expect(added).toMatchObject({ reported_by_agent: true });
  });

  it("a high-risk rule stays unconfirmed", () => {
    const db = freshDb();
    const winner = say(db, "Always run rm -rf build before releasing", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-01T09:00:00Z")] });
    const loser = say(db, "Run rm -rf build before a release", { confidence: 0.5, evidence: [userEvidence("s2", "2026-01-02T09:00:00Z")] });
    applyMergeDuplicates(db, mergeTask([{ id: winner, text: "" }, { id: loser, text: "" }]), { winner_id: winner, same_ids: [loser] });
    expect(getMemory(db, winner)!.status).toBe("candidate");
  });

  it("rollback brings evidence, count, status and text back", () => {
    const db = freshDb();
    const winner = say(db, "Use pnpm for installs", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-01T09:00:00Z")] });
    const loser = say(db, "Install packages with pnpm", { confidence: 0.5, evidence: [userEvidence("s2", "2026-01-02T09:00:00Z")] });
    const outcome = applyMergeDuplicates(db, mergeTask([{ id: winner, text: "" }, { id: loser, text: "" }]), { winner_id: winner, same_ids: [loser], winner_text: "Install everything with pnpm" });
    expect(getMemory(db, winner)).toMatchObject({ status: "active", text: "Install everything with pnpm" });
    expect(rollbackMemory(db, winner, outcome.audit_entry_id!, "test")).toBe(true);
    expect(getMemory(db, winner)).toMatchObject({ status: "candidate", text: "Use pnpm for installs", repetition_count: 0 });
    expect(getMemory(db, winner)!.evidence).toHaveLength(1);
  });
});

describe("applier does not hide what was said in between", () => {
  function setup(db: RecallDb) {
    stubConfig();
    const winner = say(db, "Use pnpm for installs", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-01T09:00:00Z")] });
    const between = say(db, "Use yarn for installs", { confidence: 0.9, evidence: [userEvidence("s2", "2026-01-02T09:00:00Z")] });
    const loser = say(db, "Install packages with pnpm", { confidence: 0.5, evidence: [userEvidence("s3", "2026-01-03T09:00:00Z")] });
    embed(db, winner, [1, 0, 0]);
    embed(db, between, [1, 0, 0]);
    embed(db, loser, [1, 0, 0]);
    return { winner, between, loser };
  }

  it("A, B, A' keeps all three", () => {
    const db = freshDb();
    const { winner, between, loser } = setup(db);
    applyMergeDuplicates(db, mergeTask([{ id: winner, text: "" }, { id: loser, text: "" }]), { winner_id: winner, same_ids: [loser] });
    expect([winner, between, loser].map((id) => getMemory(db, id)!.status === "rejected")).toEqual([false, false, false]);
  });

  it("A, A', A'' said in three sessions become one", () => {
    stubConfig();
    const db = freshDb();
    const winner = say(db, "Use pnpm for installs", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-01T09:00:00Z")] });
    const loser = say(db, "Install packages with pnpm", { confidence: 0.5, evidence: [userEvidence("s2", "2026-01-02T09:00:00Z")] });
    const third = say(db, "Use pnpm for package installs", { confidence: 0.5, evidence: [userEvidence("s3", "2026-01-03T09:00:00Z")] });
    for (const id of [winner, loser, third]) embed(db, id, [1, 0, 0]);
    applyMergeDuplicates(db, mergeTask([{ id: winner, text: "" }, { id: loser, text: "" }, { id: third, text: "" }]), { winner_id: winner, same_ids: [loser, third] });
    expect([loser, third].map((id) => getMemory(db, id)!.status)).toEqual(["rejected", "rejected"]);
    expect(getMemory(db, winner)).toMatchObject({ status: "active", repetition_count: 2 });
  });
});
