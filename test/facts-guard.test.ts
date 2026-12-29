import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { eq } from "drizzle-orm";
import { initStandaloneDb } from "../src/db/client.js";
import { memories, memoryMaintenanceTasks } from "../src/db/schema.js";
import { confirmMemory, createMemory, getMemory, queryMemories, rejectMemory } from "../src/models/memory.js";
import { processCorrection, processReviewFeedback } from "../src/capture/correction.js";
import { applyExtractRulesFromPrompt } from "../src/maintenance/appliers.js";
import { applyMergeDuplicates, applyRefineCandidate, applyVerifyCapture } from "../src/maintenance/appliers-memory.js";
import { produceMergeDuplicateTasks, produceRefineCandidateTasks } from "../src/maintenance/task-producers.js";
import { buildPrompt } from "../src/maintenance/dispatcher-prompts.js";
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
    [
      "The full test suite of the shop runs weekly on the staging server before the numbers go out",
      "The full test suite of the shop runs monthly on the staging server before the numbers go out",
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

  it("keeps a rule about another tool, and counts the same rule in other words", () => {
    const db = freshDb();
    const say = (sessionId: string, text: string) => applyExtractRulesFromPrompt(db, extractTask(sessionId), {
      rules: [{ text, type: "rule", scope: "repo", confidence: 0.9, durability: "durable" }],
    });
    say("s1", "Use pytest for all unit tests in the billing service and keep them next to the code they test");
    say("s2", "Use unittest for all unit tests in the billing service and keep them next to the code they test");
    say("s3", "Always use pytest for all unit tests in the billing service and keep them next to the code they test");
    expect(queryMemories(db, { repo: "test/repo" }).map(({ text, repetition_count }) => [text.split(" ")[1], repetition_count]))
      .toEqual(expect.arrayContaining([["pytest", 1], ["unittest", 0]]));
    expect(queryMemories(db, { repo: "test/repo" })).toHaveLength(2);
  });

  it.each([
    ["a rule that the user types", processCorrection],
    ["a review that he passes on", processReviewFeedback],
  ])("keeps both when one ordinary word is another one, in %s", async (_, capture) => {
    const db = freshDb();
    for (const [session, how] of [["s1", "weekly"], ["s2", "monthly"]] as const) {
      await capture(db, `Always run the full test suite of the shop ${how} before the numbers go out`, { sessionId: session, repo: "test/repo" });
    }
    const found = queryMemories(db, { repo: "test/repo" });
    expect(found.map(({ text }) => /weekly|monthly/.exec(text)?.[0]).sort()).toEqual(["monthly", "weekly"]);
  });

  it("saves nothing that another program wrote, whatever a model finds in it", () => {
    const db = freshDb();
    const task = extractTask("s1");
    task.payload = { ...task.payload, raw_prompt: "[routed worker] Always use pnpm in this repository." };
    applyExtractRulesFromPrompt(db, task, { rules: [{ text: "Always use pnpm in this repository.", type: "rule", scope: "repo", confidence: 0.9, durability: "durable" }] });
    expect(queryMemories(db, {})).toHaveLength(0);
  });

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

function ordinary(db: ReturnType<typeof freshDb>, text: string, ...saidIn: string[]) {
  return createMemory(db, {
    type: "rule", text, scope: "repo", repo: "test/repo",
    source: "user_correction", confidence: 0.9, dedupe: false,
    evidence: saidIn.map((session) => ({ type: "session_correction" as const, session, timestamp: new Date().toISOString(), context: text })),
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
    ]), { winner_id: winner, same_ids: [loser] });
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
      same_ids: [loser],
      winner_text: "The service accepts requests per minute from the client",
    });
    expect(getMemory(db, winner)?.text).toBe("The service accepts 100 requests per minute from the client");
    expect(getMemory(db, loser)?.status).toBe("rejected");
  });

  it("merges what the model calls the same and keeps the others", () => {
    const db = freshDb();
    const [winner, same, other] = ["Staging runs on the old box", "The old box is where staging runs", "Staging runs on the new box"]
      .map((text) => ordinary(db, text)) as [string, string, string];
    const task = mergeTask([winner, same, other].map((id) => ({ id, text: "" })));
    applyMergeDuplicates(db, task, { winner_id: winner, same_ids: [] });
    expect([same, other].map((id) => getMemory(db, id)!.status)).not.toContain("rejected");
    applyMergeDuplicates(db, task, { winner_id: winner, same_ids: [same] });
    expect([winner, same, other].map((id) => getMemory(db, id)!.status === "rejected")).toEqual([false, true, false]);
  });

  it.each([
    ["confirmed", []],
    ["said in two sessions", ["s1", "s2"]],
  ])("does not let something said once take the place of what the user %s", (_, sessions) => {
    const db = freshDb();
    const confirmed = ordinary(db, "Use pnpm for installs", ...sessions);
    if (sessions.length === 0) confirmMemory(db, confirmed);
    const once = ordinary(db, "Use pnpm for every install", "s3");
    const task = mergeTask([confirmed, once].map((id) => ({ id, text: "" })));
    applyMergeDuplicates(db, task, { winner_id: once, same_ids: [confirmed], winner_text: "Use pnpm for all installs" });
    expect(getMemory(db, confirmed)).toMatchObject({ status: "active", text: "Use pnpm for installs" });
    expect(getMemory(db, once)!.status).toBe("rejected");
  });

  it("merges nothing into one that the user has rejected meanwhile", () => {
    const db = freshDb();
    const [gone, first, second] = ["Use pnpm for installs", "Use pnpm for every install", "Install with pnpm"].map((text) => ordinary(db, text)) as [string, string, string];
    rejectMemory(db, gone);
    applyMergeDuplicates(db, mergeTask([gone, first, second].map((id) => ({ id, text: "" }))), { winner_id: gone, same_ids: [first, second] });
    expect([gone, first, second].map((id) => getMemory(db, id)!.status === "rejected")).toEqual([true, false, true]);
  });

  it("asks again when another one has joined, and not before", async () => {
    const db = freshDb();
    const texts = ["Use pnpm for installs", "Use pnpm for every install", "Install with pnpm"];
    const ids = texts.slice(0, 2).map((text) => ordinary(db, text));
    const embeddings = await import("../src/embeddings/embeddings.js");
    vi.spyOn(embeddings, "loadEmbeddingConfigFromEnv").mockReturnValue({
      provider: "nomic", model: "test-model", dimensions: 3, version: "test-v1", similarity_threshold: 0.9,
    });
    vi.spyOn(embeddings, "findSemanticDuplicates").mockImplementation(async () => ids.map((id, index) => ({ id, text: texts[index]!, similarity: 0.97 })));
    const ask = () => produceMergeDuplicateTasks(db, { merge_similarity_threshold: 0.9 });
    await expect(ask()).resolves.toBe(1);
    db.update(memoryMaintenanceTasks).set({ status: "completed" }).run();
    await expect(ask()).resolves.toBe(0);
    ids.push(ordinary(db, texts[2]!));
    await expect(ask()).resolves.toBe(1);
  });

  it("asks the model which ones say the same", () => {
    const { system, user } = buildPrompt(mergeTask([{ id: randomUUID(), text: "Use pnpm" }, { id: randomUUID(), text: "Install with pnpm" }]))!;
    expect(system).toContain("list in same_ids the other ones that say the same thing as the winner. Only those give way to it, and every other one is kept.");
    expect(user).toContain('"same_ids": [uuid]');
  });

  it("still merges a plain duplicate", () => {
    const db = freshDb();
    const winner = ordinary(db, "Use pnpm for package installs");
    const loser = ordinary(db, "Use pnpm for package installs");
    applyMergeDuplicates(db, mergeTask([
      { id: winner, text: "Use pnpm for package installs" },
      { id: loser, text: "Use pnpm for package installs" },
    ]), { winner_id: winner, same_ids: [loser] });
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
  const about = (kind: MaintenanceTask["kind"], memory_id: string): MaintenanceTask => ({ ...mergeTask([{ id: memory_id, text: "" }]), kind, payload: { memory_id } });

  it("does not throw out what the user confirmed", () => {
    const db = freshDb();
    const [confirmed, once] = [ordinary(db, "Use pnpm for installs"), ordinary(db, "Use pnpm, thing, installs")] as [string, string];
    confirmMemory(db, confirmed);
    applyVerifyCapture(db, about("verify_capture", confirmed), { verdict: "reject", reason: "unclear" });
    for (const id of [confirmed, once]) applyRefineCandidate(db, about("refine_candidate", id), { refined_text: "x", scope: "repo", verdict: "reject" });
    expect(getMemory(db, confirmed)!.status).toBe("active");
    expect(getMemory(db, once)!.status).toBe("rejected");
  });

  it("takes better words, but not when a name is gone or a number is another one", () => {
    const db = freshDb();
    const said = "um ask Drita before you touch the 3 billing tables";
    const [fine, noName, otherNumber] = [said, said, said].map((text) => ordinary(db, text)) as [string, string, string];
    const reword = (id: string, refined_text: string) => applyRefineCandidate(db, about("refine_candidate", id), { refined_text, scope: "repo" });
    reword(fine, "Ask Drita before touching the 3 billing tables in Postgres.");
    reword(noName, "Ask before touching the 3 billing tables.");
    applyVerifyCapture(db, about("verify_capture", otherNumber), { verdict: "rewrite", cleaned_text: "Ask Drita before touching the 4 billing tables." });
    expect([fine, noName, otherNumber].map((id) => getMemory(db, id)!.text)).toEqual(["Ask Drita before touching the 3 billing tables in Postgres.", said, said]);
  });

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
