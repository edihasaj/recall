import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { createMemory, getMemory } from "../src/models/memory.js";
import { retrievalText } from "../src/models/retrieval-text.js";
import { produceMergeDuplicateTasks } from "../src/maintenance/task-producers.js";
import { applyMergeDuplicates } from "../src/maintenance/appliers-memory.js";
import { listTasks } from "../src/maintenance/task-queue.js";
import { rollbackMemory } from "../src/audit/trail.js";
import { buildSessionList } from "../src/compiler/session-list.js";
import { memories } from "../src/db/schema.js";
import * as embeddingsModule from "../src/embeddings/embeddings.js";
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
  return vi.spyOn(embeddingsModule, "loadEmbeddingConfigFromEnv").mockReturnValue(config);
}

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

  const asked = (db: RecallDb) => listTasks(db, { kinds: ["merge_duplicates"] })
    .map((task) => (task.payload as { candidates: Array<{ id: string }> }).candidates.map(({ id }) => id).sort());

  it("compares a command only with commands, and with a lower bar", async () => {
    stubConfig();
    const db = freshDb();
    const commands = ["test: vitest run", "test: `vitest run`"].map((text) => say(db, text, { type: "command" }));
    const rules = ["Use pnpm for installs", "Install packages with pnpm"].map((text) => say(db, text));
    // 0.87 between the two of each kind, and a rule is as near to a command as can be.
    for (const [one, other] of [commands, rules]) { embed(db, one!, [1, 0, 0]); embed(db, other!, [0.87, Math.sqrt(1 - 0.87 ** 2), 0]); }
    await produceMergeDuplicateTasks(db, { merge_similarity_threshold: 0.9 });
    expect(asked(db)).toEqual([commands.sort()]);
  });

  it("lets the oldest ask, once for all that are near to it", async () => {
    stubConfig();
    const db = freshDb();
    // The first one said is near to both others, which are not near to each other.
    const [first, left, right] = ["Use pnpm for installs", "Install packages with pnpm", "Use pnpm for package installs"].map((text, day) => {
      const id = say(db, text);
      db.update(memories).set({ created_at: `2026-01-0${day + 1}T09:00:00.000Z` }).where(eq(memories.id, id)).run();
      return id;
    }) as [string, string, string];
    embed(db, first, [1, 0, 0]);
    embed(db, left, [0.92, Math.sqrt(1 - 0.92 ** 2), 0]);
    embed(db, right, [0.92, -Math.sqrt(1 - 0.92 ** 2), 0]);
    await produceMergeDuplicateTasks(db, { merge_similarity_threshold: 0.9 });
    expect(asked(db)).toEqual([[first, left, right].sort()]);
  });

  it("leaves a protocol record alone", async () => {
    stubConfig();
    const db = freshDb();
    const [record, own] = ["Use pnpm for installs", "Install packages with pnpm"].map((text) => say(db, text)) as [string, string];
    db.update(memories).set({ capture_context: { ump_record: { ump: "1.0" } } as never }).where(eq(memories.id, record)).run();
    for (const id of [record, own]) embed(db, id, [1, 0, 0]);
    await expect(produceMergeDuplicateTasks(db, { merge_similarity_threshold: 0.9 })).resolves.toBe(0);
  });

  it("asks about ten at most", async () => {
    stubConfig();
    const db = freshDb();
    for (let nth = 0; nth < 14; nth++) embed(db, say(db, `${"please ".repeat(nth)}use pnpm for installs`), [1, 0, 0]);
    await produceMergeDuplicateTasks(db, { merge_similarity_threshold: 0.9 });
    expect(asked(db)[0]).toHaveLength(10);
  });

  it("does not let plainly different ones take the places of others", async () => {
    stubConfig();
    const db = freshDb();
    // The nearest ones differ in a number. They must not take the places of those that may say the same.
    const asks = say(db, "Keep 5 backups of the shop database");
    embed(db, asks, [1, 0, 0]);
    for (let count = 10; count < 22; count++) embed(db, say(db, `Keep ${count} backups of the shop database`), [1, 0.001, 0]);
    const same = ["Always keep 5 backups", "Keep 5 copies", "Please keep 5 backups"].map((start) => say(db, `${start} of the shop database`));
    for (const id of same) embed(db, id, [1, 0.1, 0]);
    await produceMergeDuplicateTasks(db, { merge_similarity_threshold: 0.9 });
    expect(asked(db).find((ids) => ids.includes(asks))).toEqual([asks, ...same].sort());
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

  it("counts each new session once, and none that is known", () => {
    const db = freshDb();
    const saidIn = (text: string, session: string) => say(db, text, { confidence: 0.5, evidence: [userEvidence(session, "2026-01-01T09:00:00Z")] });
    const merge = (winner: string, ...losers: string[]) =>
      applyMergeDuplicates(db, mergeTask([winner, ...losers].map((id) => ({ id, text: "" }))), { winner_id: winner, same_ids: losers });
    const one = saidIn("Use pnpm for installs", "s1");
    merge(one, saidIn("Install packages with pnpm", "s1"));
    expect(getMemory(db, one)).toMatchObject({ status: "candidate", repetition_count: 0 });
    merge(one, saidIn("Install packages with pnpm", "s2"), saidIn("Use pnpm for package installs", "s2"));
    expect(getMemory(db, one)).toMatchObject({ status: "active", repetition_count: 1 });
  });

  it("does not confirm what nobody knows the place of, and makes nothing surer that is confirmed already", () => {
    const db = freshDb();
    const [one, other, sure, again] = ["Use pnpm for installs", "Install packages with pnpm", "Deploy on Fridays", "Fridays are for deploys"].map((text, nth) =>
      say(db, text, { confidence: nth === 2 ? 0.75 : 0.5, evidence: [userEvidence(`s${nth}`, "2026-01-01T09:00:00Z")] })) as [string, string, string, string];
    db.update(memories).set({ capture_context: { scope_unresolved: true } as never }).where(inArray(memories.id, [one, other])).run();
    db.update(memories).set({ status: "active" }).where(eq(memories.id, sure)).run();
    for (const [winner, loser] of [[one, other], [sure, again]] as const) applyMergeDuplicates(db, mergeTask([{ id: winner, text: "" }, { id: loser, text: "" }]), { winner_id: winner, same_ids: [loser] });
    expect(getMemory(db, one)).toMatchObject({ status: "candidate", repetition_count: 1 });
    expect(getMemory(db, sure)).toMatchObject({ status: "active", confidence: 0.75, repetition_count: 1 });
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

describe("applier keeps on the list what stood there", () => {
  const listed = (db: RecallDb) => buildSessionList(db, { repo: "acme/shop" }).parts.map(({ text }) => text).join("\n");
  const merge = (db: RecallDb, winner: string, loser: string) =>
    applyMergeDuplicates(db, mergeTask([{ id: winner, text: "" }, { id: loser, text: "" }]), { winner_id: winner, same_ids: [loser] });

  it("brings one back that was put away, when it is said again in other words", () => {
    const db = freshDb();
    const away = say(db, "test: pnpm test", { type: "command", evidence: [userEvidence("s1", "2026-01-01T09:00:00Z"), userEvidence("s2", "2026-01-02T09:00:00Z")] });
    const again = say(db, "test: `pnpm test`", { type: "command", evidence: [userEvidence("s3", "2026-01-03T09:00:00Z")] });
    db.update(memories).set({ auto_inject: false }).where(eq(memories.id, away)).run();
    merge(db, again, away);
    expect(getMemory(db, again)!.status).toBe("rejected");
    expect(getMemory(db, away)).toMatchObject({ auto_inject: true, repetition_count: 1 });
    expect(listed(db)).toContain("pnpm test");
  });

  it("does not bring one back when the other was put away as well", () => {
    const db = freshDb();
    const [one, other] = ["Use pnpm for installs", "Install packages with pnpm"].map((text, day) =>
      say(db, text, { evidence: [userEvidence("s1", `2026-01-0${day + 1}T09:00:00Z`)] })) as [string, string];
    db.update(memories).set({ auto_inject: false }).run();
    merge(db, one, other);
    expect(getMemory(db, one)!.auto_inject).toBe(false);
  });

  it("chooses the one that stands there, whatever the model picks", () => {
    const db = freshDb();
    const nowhere = say(db, "Use pnpm for installs", { evidence: [userEvidence("s1", "2026-01-01T09:00:00Z")] });
    const there = say(db, "Install packages with pnpm", { evidence: [userEvidence("s1", "2026-01-02T09:00:00Z")] });
    db.update(memories).set({ capture_context: { scope_unresolved: true } as never }).where(eq(memories.id, nowhere)).run();
    merge(db, nowhere, there);
    expect([nowhere, there].map((id) => getMemory(db, id)!.status === "rejected")).toEqual([true, false]);
    expect(listed(db)).toContain("Install packages with pnpm");
  });

  it("lets nothing give way to one that cannot stand there", () => {
    const db = freshDb();
    // Confirmed, so it wins, but nobody knows which project it is for.
    const nowhere = say(db, "Use pnpm for installs", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-01T09:00:00Z"), userEvidence("s2", "2026-01-02T09:00:00Z")] });
    const there = say(db, "Install packages with pnpm", { confidence: 0.5, evidence: [userEvidence("s3", "2026-01-03T09:00:00Z")] });
    db.update(memories).set({ capture_context: { scope_unresolved: true } as never }).where(eq(memories.id, nowhere)).run();
    merge(db, nowhere, there);
    expect([nowhere, there].map((id) => getMemory(db, id)!.status)).toEqual(["candidate", "candidate"]);
    expect(listed(db)).toContain("Install packages with pnpm");
  });
});

describe("applier keeps the last time", () => {
  /** The lines of the list, without their times. */
  const lines = (db: RecallDb): string[] => buildSessionList(db, { repo: "acme/shop" }).parts[0]!.text
    .split("\n").filter((line) => /^\d{4}-/.test(line)).map((line) => line.slice("2026-01-01 09:00 ".length));

  it.each([
    ["that he came back to in other words", "2026-01-03T09:00:00Z", ["Use yarn for installs", "Use pnpm for installs"]],
    ["that he had left before he chose another one", "2026-01-01T19:00:00Z", ["Use pnpm for installs", "Use yarn for installs"]],
  ])("so that the later one of two choices is still the later one, for one %s", (_, saidAgain, inOrder) => {
    const db = freshDb();
    const winner = say(db, "Use pnpm for installs", { evidence: [userEvidence("s1", "2026-01-01T09:00:00Z")] });
    say(db, "Use yarn for installs", { evidence: [userEvidence("s2", "2026-01-02T09:00:00Z"), userEvidence("s4", "2026-01-02T10:00:00Z")] });
    const loser = say(db, "Install packages with pnpm", { confidence: 0.5, evidence: [userEvidence("s3", saidAgain)] });
    applyMergeDuplicates(db, mergeTask([{ id: winner, text: "" }, { id: loser, text: "" }]), { winner_id: winner, same_ids: [loser] });
    expect(lines(db)).toEqual(inOrder);
  });

  it("also when both were said in the same session", () => {
    const db = freshDb();
    const winner = say(db, "Use pnpm for installs", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-01T09:00:00Z")] });
    const loser = say(db, "Install packages with pnpm", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-03T09:00:00Z")] });
    applyMergeDuplicates(db, mergeTask([{ id: winner, text: "" }, { id: loser, text: "" }]), { winner_id: winner, same_ids: [loser] });
    expect(getMemory(db, winner)).toMatchObject({
      status: "candidate", repetition_count: 0,
      evidence: [{ session: "s1", timestamp: "2026-01-01T09:00:00Z", said_again_at: "2026-01-03T09:00:00Z" }],
    });
  });

  it("A, A', A'' said in three sessions become one", () => {
    const db = freshDb();
    const winner = say(db, "Use pnpm for installs", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-01T09:00:00Z")] });
    const loser = say(db, "Install packages with pnpm", { confidence: 0.5, evidence: [userEvidence("s2", "2026-01-02T09:00:00Z")] });
    const third = say(db, "Use pnpm for package installs", { confidence: 0.5, evidence: [userEvidence("s3", "2026-01-03T09:00:00Z")] });
    applyMergeDuplicates(db, mergeTask([{ id: winner, text: "" }, { id: loser, text: "" }, { id: third, text: "" }]), { winner_id: winner, same_ids: [loser, third] });
    expect([loser, third].map((id) => getMemory(db, id)!.status)).toEqual(["rejected", "rejected"]);
    expect(getMemory(db, winner)).toMatchObject({ status: "active", repetition_count: 2 });
  });
});
