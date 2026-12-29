import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { eq } from "drizzle-orm";
import { initStandaloneDb } from "../src/db/client.js";
import { memories, memoryMaintenanceTasks } from "../src/db/schema.js";
import { confirmMemory, createMemory, getMemory, incrementMemoryRepetition, queryMemories, rejectMemory } from "../src/models/memory.js";
import { processCorrection, processReviewFeedback } from "../src/capture/correction.js";
import { findDuplicateMemory } from "../src/capture/correction-rejected.js";
import { closestStatement } from "../src/capture/merge-guard.js";
import { applyExtractRulesFromPrompt } from "../src/maintenance/appliers.js";
import { applyMergeDuplicates, applyRefineCandidate, applyVerifyCapture } from "../src/maintenance/appliers-memory.js";
import { produceMergeDuplicateTasks, produceRefineCandidateTasks } from "../src/maintenance/task-producers.js";
import { buildPrompt } from "../src/maintenance/dispatcher-prompts.js";
import { listTasks } from "../src/maintenance/task-queue.js";
import { DEFAULT_ENQUEUE_CONFIG } from "../src/maintenance/task-queue.js";
import { flushEmbeddingJobs, storeEmbedding } from "../src/embeddings/embeddings.js";
import { retrievalText } from "../src/models/retrieval-text.js";
import type { EmbeddingConfig, EvidenceEntry } from "../src/types.js";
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
    ["must", "may", "You must sign every commit on the release branch of the shop with your own hardware key"],
    ["Arben when Drita", "Drita when Arben", "Always cc Arben when Drita opens an incident in the billing service"],
    ["client must validate the server", "server must validate the client", "The client must validate the server certificate before it sends anything"],
    ["staging server was", "staging server is", "The staging server was in the Frankfurt office beside the old printer and the coffee machine"],
  ])("does not confirm the old one when %j has become %j", async (before, after, first) => {
    const second = first.replace(before, after);
    for (const type of ["rule", "decision"] as const) {
      const db = freshDb();
      [first, second, second].forEach((text, index) => applyExtractRulesFromPrompt(db, extractTask(`s${index}`), {
        rules: [{ text, type, scope: "repo", confidence: 0.9, durability: "durable" }],
      }));
      expect(queryMemories(db, { repo: "test/repo" }).map(({ text, status }) => [text, status]).sort())
        .toEqual([[first, "candidate"], [second, "active"]].sort());
    }
    const db = freshDb();
    for (const [index, text] of [first, second].entries()) await processCorrection(db, text, { sessionId: `s${index}`, repo: "test/repo", force_semantic_capture: true });
    expect(queryMemories(db, { repo: "test/repo" }).map(({ status }) => status)).toEqual(["candidate", "candidate"]);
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

  it.each([[0, 1], [1, 0]])("compares with the most similar one first, in whatever order they came", async (...order) => {
    const db = freshDb();
    const said = ["Use pnpm for all unit tests in the shop and its docs", "Use pnpm for all unit tests in the shop"];
    for (const at of order) ordinary(db, said[at]!);
    const text = "Use yarn for all unit tests in the shop";
    const found = await findDuplicateMemory(db, { type: "rule", text, scope: "repo", repo: "test/repo" }, 0.5);
    expect(found?.conflict).toBeTruthy();
    expect(found?.memory.text).toBe(said[1]);
  });

  it("takes the same words for the same, with or without a capital", () => {
    const db = freshDb();
    const memory = getMemory(db, ordinary(db, "US customers pay in dollars"))!;
    expect(closestStatement([memory], { ...memory, text: "us customers pay in dollars" })).toEqual({ memory, conflict: null });
  });

  it.each([
    ["a model", (db: ReturnType<typeof freshDb>, session: string, text: string, type: "rule" | "decision", path_scope: string | null) =>
      applyExtractRulesFromPrompt(db, extractTask(session), { rules: [{ text, type, scope: path_scope ? "path" : "repo", path_scope, confidence: 0.9, durability: "durable" }] })],
    ["the search for a typed one", async (db: ReturnType<typeof freshDb>, _session: string, text: string, type: "rule" | "decision", path_scope: string | null) => {
      const found = await findDuplicateMemory(db, { type, text, scope: path_scope ? "path" : "repo", path_scope, repo: "test/repo" }, 0.5);
      if (found && !found.conflict) incrementMemoryRepetition(db, found.memory.id);
      else createMemory(db, { type, text, scope: path_scope ? "path" : "repo", path_scope, repo: "test/repo", source: "user_correction", confidence: 0.5 });
    }],
  ] as const)("knows it again by what it says and where it holds, whatever kind it is called, with %s", async (_, say) => {
    const db = freshDb();
    const now = () => queryMemories(db, { repo: "test/repo" }).map(({ path_scope, repetition_count }) => [path_scope, repetition_count]);
    await say(db, "s1", "Use staging.", "decision", null);
    await say(db, "s2", "use staging!", "rule", null);
    expect(now()).toEqual([[null, 1]]);
    // For the whole repo it holds in the folder as well, but not the other way round.
    await say(db, "s3", "Use tabs for the tables.", "rule", "packages/api");
    await say(db, "s4", "Use tabs for the tables", "rule", null);
    await say(db, "s5", "Use tabs for the tables", "decision", "packages/api");
    expect(now().map(([path]) => path).sort()).toEqual([null, null, "packages/api"].sort());
    expect(now().map(([, count]) => count).sort()).toEqual([0, 1, 1]);
    await say(db, "s6", "Use staging", "rule", "packages/api");
    expect(now().map(([, count]) => count).sort()).toEqual([0, 1, 2]);
  });

  it("counts it for the folder when it was said for the folder, and else for the whole repo", () => {
    const db = freshDb();
    const at = (path_scope: string | null, text: string) => getMemory(db, createMemory(db, {
      type: "rule", text, scope: path_scope ? "path" : "repo", path_scope, repo: "test/repo", source: "user_correction", confidence: 0.5,
    }))!;
    const [everywhere, inApi, other] = [at(null, "Always use tabs"), at("packages/api", "Use tabs"), at("packages/api", "Use tabs in tables")];
    const said = { text: "Please use tabs", path_scope: "packages/api" };
    expect(closestStatement([other, everywhere, inApi], said)).toEqual({ memory: inApi, conflict: null });
    expect(closestStatement([other, everywhere], said)).toEqual({ memory: everywhere, conflict: null });
    expect(closestStatement([other], said)).toMatchObject({ memory: other, conflict: { reason: "changed detail: in" } });
  });

  it("does not take what holds for one session, or what a reviewer wants, for what the user says", async () => {
    const db = freshDb();
    const text = "Use tabs for the tables.";
    createMemory(db, { type: "rule", text, scope: "session", repo: "test/repo", source: "user_correction", confidence: 0.5 });
    createMemory(db, { type: "review_pattern", text, scope: "repo", repo: "test/repo", source: "user_reported_review", confidence: 0.5 });
    await expect(findDuplicateMemory(db, { type: "rule", text, scope: "repo", repo: "test/repo" }, 0.5)).resolves.toBeUndefined();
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


const storedConfig: EmbeddingConfig = { provider: "all-MiniLM-L6-v2", model: "test-model", dimensions: 3, version: "test-v1", similarity_threshold: 0.9 };
function embedStored(db: ReturnType<typeof freshDb>, id: string) {
  storeEmbedding(db, id, retrievalText(getMemory(db, id)!), Float32Array.from([1, 0, 0]), storedConfig);
}
function stubStoredConfig() {
  return import("../src/embeddings/embeddings.js").then((embeddings) =>
    vi.spyOn(embeddings, "loadEmbeddingConfigFromEnv").mockReturnValue(storedConfig));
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
    // He said it later, and a model can take a change for a repeat. So it stays as well.
    expect(getMemory(db, once)).toMatchObject({ status: "active", text: "Use pnpm for every install" });
  });

  it("keeps two that the user has confirmed or said twice, whatever the model says", () => {
    const db = freshDb();
    const said = ["Use pnpm for installs", "Install with pnpm", "Install packages with pnpm"];
    const [confirmed, twice, once] = [ordinary(db, said[0]!, "s1"), ordinary(db, said[1]!, "s2", "s3"), ordinary(db, said[2]!, "s4")] as [string, string, string];
    confirmMemory(db, confirmed);
    applyMergeDuplicates(db, mergeTask([confirmed, twice, once].map((id) => ({ id, text: "" }))), { winner_id: confirmed, same_ids: [twice, once] });
    // Only the one said once gives way, because he confirmed the first one after it.
    expect([confirmed, twice, once].map((id) => getMemory(db, id)!.status === "rejected")).toEqual([false, false, true]);
  });

  it.each([
    ["Arben owns the support queue.", "Drita owns the support queue."],
    ["The client asks the server for a new key.", "The server asks the client for a new key."],
    ["Use pnpm in this package", "Use pnpm in that package"],
  ])("keeps %j beside %j when a model takes them for the same", (one, other) => {
    const db = freshDb();
    const [winner, loser] = [ordinary(db, one, "s1"), ordinary(db, other, "s2")];
    applyMergeDuplicates(db, mergeTask([winner, loser].map((id) => ({ id, text: "" }))), { winner_id: winner, same_ids: [loser] });
    expect(getMemory(db, loser)!.status).not.toBe("rejected");
  });

  it("lets nothing take the place of what holds in more places", () => {
    const at = (db: ReturnType<typeof freshDb>, path_scope: string | null, text: string, day: number) => createMemory(db, {
      type: "rule", text, scope: path_scope ? "path" : "repo", path_scope, repo: "test/repo", source: "user_correction", confidence: 0.9, dedupe: false,
      evidence: [{ type: "session_correction", session: text, timestamp: `2026-01-0${day}T09:00:00Z`, context: text }],
    });
    const task = (ids: string[]) => mergeTask(ids.map((id) => ({ id, text: "" })));
    const one = freshDb();
    const [before, onlyThere] = [at(one, null, "Check input with zod", 1), at(one, "packages/api", "Use zod for input", 2)];
    applyMergeDuplicates(one, task([onlyThere, before]), { winner_id: onlyThere, same_ids: [before] });
    expect([before, onlyThere].map((id) => getMemory(one, id)!.status)).toEqual(["active", "active"]);
    // The other way round it holds there as well. A model may put a report in better words, but it never moves it.
    for (const reported_by_agent of [undefined, true] as const) {
      const db = freshDb();
      const [inApi, everywhere] = [at(db, "packages/api", "Use zod for input", 1), at(db, null, "Check input with zod", 2)];
      const reports = [{ type: "session_correction", session: "s1", timestamp: "2026-01-03T09:00:00Z", context: "", reported_by_agent }] as EvidenceEntry[];
      if (reported_by_agent) db.update(memories).set({ evidence: reports }).run();
      applyMergeDuplicates(db, task([everywhere, inApi]), {
        winner_id: everywhere, same_ids: [inApi], winner_text: "Check all input with zod", winner_scope: "path", winner_path_scope: "packages/api",
      });
      expect(getMemory(db, inApi)!.status).toBe("rejected");
      expect(getMemory(db, everywhere)).toMatchObject({ text: reported_by_agent ? "Check all input with zod" : "Check input with zod", scope: "repo", path_scope: null });
    }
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
    await stubStoredConfig();
    ids.forEach((id) => embedStored(db, id));
    const ask = () => produceMergeDuplicateTasks(db, { merge_similarity_threshold: 0.9 });
    await expect(ask()).resolves.toBe(1);
    db.update(memoryMaintenanceTasks).set({ status: "completed" }).run();
    await expect(ask()).resolves.toBe(0);
    ids.push(ordinary(db, texts[2]!));
    embedStored(db, ids[2]!);
    await expect(ask()).resolves.toBe(1);
    // All of them are the question, whichever id happens to be the first.
    const [asked] = listTasks(db, { kinds: ["merge_duplicates"], status: ["pending"] });
    expect(ids.filter((id) => asked!.target_key.includes(id))).toEqual(ids);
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
    await stubStoredConfig();
    embedStored(db, first);
    embedStored(db, second);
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
    await stubStoredConfig();
    embedStored(db, first);
    embedStored(db, second);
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
    reword(fine, "Ask Drita before touching the 3 billing tables.");
    reword(noName, "Ask before touching the 3 billing tables.");
    applyVerifyCapture(db, about("verify_capture", otherNumber), { verdict: "rewrite", cleaned_text: "Ask Drita before touching the 4 billing tables." });
    expect([fine, noName, otherNumber].map((id) => getMemory(db, id)!.text)).toEqual(["Ask Drita before touching the 3 billing tables.", said, said]);
  });

  it("takes a name that was said beside it, but none of its own", () => {
    const db = freshDb();
    const say = (context: string) => createMemory(db, {
      type: "rule", text: "ask her before a release", scope: "repo", repo: "test/repo", source: "user_correction", confidence: 0.9, dedupe: false,
      evidence: [{ type: "session_correction", session: context, timestamp: new Date().toISOString(), context }],
    });
    const [known, unknown] = [say("Drita is back. ask her before a release"), say("ask her before a release")];
    for (const id of [known, unknown]) applyRefineCandidate(db, about("refine_candidate", id), { refined_text: "Ask Drita before a release.", scope: "repo" });
    expect([known, unknown].map((id) => getMemory(db, id)!.text)).toEqual(["Ask Drita before a release.", "ask her before a release"]);
  });

  it.each([
    ["The cache depends on the database", "The database depends on the cache"],
    ["Arben owns the support queue.", "Drita owns the support queue."],
    ["always ask arben before deploying the api", "Always ask Drita before deploying the API."],
    ["Use the eu bucket for the exports", "Use the us bucket for the exports"],
    ["Deploy only on Fridays", "Deploy on Fridays"],
    ["Never push to main without a review", "Push to main without a review"],
    ["Use tabs in the api package", "Avoid tabs in the whole api package"],
    ["You need not sign the commits", "Do not sign the commits"],
    ["Drita owns the support queue.", "Drita and Arben own the support queue."],
    ["We deploy on Fridays.", "They deploy on Fridays."],
  ])("keeps %j when the better words say %j", (said, other) => {
    const db = freshDb();
    const [refined, checked, chosen, twin] = [said, said, said, said].map((text) => ordinary(db, text)) as [string, string, string, string];
    applyRefineCandidate(db, about("refine_candidate", refined), { refined_text: other, scope: "repo" });
    applyVerifyCapture(db, about("verify_capture", checked), { verdict: "rewrite", cleaned_text: other });
    applyMergeDuplicates(db, mergeTask([chosen, twin].map((id) => ({ id, text: said }))), { winner_id: chosen, same_ids: [twin], winner_text: other });
    expect([refined, checked, chosen].map((id) => getMemory(db, id)!.text)).toEqual([said, said, said]);
    expect(getMemory(db, twin)!.status).toBe("rejected");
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
