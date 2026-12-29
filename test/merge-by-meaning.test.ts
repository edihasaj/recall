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
  it("said in two sessions in other words becomes one active entry with both sessions and the words said last, whatever the model picks", () => {
    for (const pick of [0, 1]) {
      const db = freshDb();
      const ids = [
        say(db, "Use pnpm for installs", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-01T09:00:00Z")] }),
        say(db, "Install packages with pnpm", { confidence: 0.5, evidence: [userEvidence("s2", "2026-01-02T09:00:00Z")] }),
      ] as const;
      const outcome = applyMergeDuplicates(db, mergeTask(ids.map((id) => ({ id, text: "" }))), { winner_id: ids[pick]!, same_ids: [ids[1 - pick]!] });
      expect(getMemory(db, ids[1])).toMatchObject({ status: "active", repetition_count: 1, text: "Install packages with pnpm" });
      expect(getMemory(db, ids[1])!.evidence.map((e) => (e as { session?: string }).session).sort()).toEqual(["s1", "s2"]);
      expect(getMemory(db, ids[0])).toMatchObject({ status: "rejected", supersedes: ids[1] });
      expect(outcome).toMatchObject({ audit_entry_id: expect.any(String), target_id: ids[1] });
    }
  });

  it("does not count the session in which an agent reported the winner", () => {
    const db = freshDb();
    const reported: EvidenceEntry = { ...userEvidence("s9", "2026-01-01T12:00:00Z"), reported_by_agent: true } as EvidenceEntry;
    const loser = say(db, "Install packages with pnpm", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-01T09:00:00Z")] });
    const winner = say(db, "Use pnpm for installs", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-01T10:00:00Z"), reported] });
    applyMergeDuplicates(db, mergeTask([{ id: winner, text: "" }, { id: loser, text: "" }]), { winner_id: winner, same_ids: [loser] });
    expect([winner, loser].map((id) => getMemory(db, id)!.status)).toEqual(["candidate", "rejected"]);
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
    const loser = say(db, "Install packages with pnpm", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-01T09:00:00Z")] });
    const winner = say(db, "Use pnpm for installs", { confidence: 0.5, evidence: [userEvidence("s2", "2026-01-02T09:00:00Z")] });
    applyMergeDuplicates(db, mergeTask([{ id: winner, text: "" }, { id: loser, text: "" }]), { winner_id: winner, same_ids: [loser] }, true);
    expect(getMemory(db, winner)!.status).toBe("candidate");
    const added = getMemory(db, winner)!.evidence.find((e) => e.type === "session_correction" && e.session === "s1");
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
    const loser = say(db, "Run rm -rf build before a release", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-01T09:00:00Z")] });
    const winner = say(db, "Always run rm -rf build before releasing", { confidence: 0.5, evidence: [userEvidence("s2", "2026-01-02T09:00:00Z")] });
    applyMergeDuplicates(db, mergeTask([{ id: winner, text: "" }, { id: loser, text: "" }]), { winner_id: winner, same_ids: [loser] });
    expect(getMemory(db, winner)).toMatchObject({ status: "candidate", repetition_count: 1 });
  });

  it("rollback brings evidence, count, status and text back", () => {
    const db = freshDb();
    const loser = say(db, "Install packages with pnpm", { confidence: 0.5, evidence: [userEvidence("s1", "2026-01-01T09:00:00Z")] });
    const winner = say(db, "Use pnpm for installs", { confidence: 0.5, evidence: [userEvidence("s2", "2026-01-02T09:00:00Z")] });
    const outcome = applyMergeDuplicates(db, mergeTask([{ id: winner, text: "" }, { id: loser, text: "" }]), { winner_id: winner, same_ids: [loser], winner_text: "Install everything with pnpm" });
    expect(getMemory(db, winner)).toMatchObject({ status: "active", text: "Install everything with pnpm" });
    expect(rollbackMemory(db, winner, outcome.audit_entry_id!, "test")).toBe(true);
    expect(getMemory(db, winner)).toMatchObject({ status: "candidate", text: "Use pnpm for installs", repetition_count: 0 });
    expect(getMemory(db, winner)!.evidence).toHaveLength(1);
  });
});

describe("what gives way in a merge", () => {
  /** The lines of the list, without their times. */
  const lines = (db: RecallDb): string[] => buildSessionList(db, { repo: "acme/shop" }).parts.flatMap(({ text }) => text.split("\n"))
    .filter((line) => /^\d{4}-/.test(line)).map((line) => line.slice("2026-01-01 09:00 ".length));
  /** Said by the user on these days of January, each day in another session. */
  const on = (db: RecallDb, text: string, ...days: number[]) =>
    say(db, text, { confidence: days.length > 1 ? 0.9 : 0.5, evidence: days.map((day) => userEvidence(`day-${day}`, `2026-01-0${day}T09:00:00Z`)) });
  const merge = (db: RecallDb, picked: string, ...others: string[]) =>
    applyMergeDuplicates(db, mergeTask([picked, ...others].map((id) => ({ id, text: "" }))), { winner_id: picked, same_ids: others });
  const isGone = (db: RecallDb, ...ids: string[]) => ids.map((id) => getMemory(db, id)!.status === "rejected");

  it("never a word that he said later, so that a careless model cannot bring back what he has changed", () => {
    const db = freshDb();
    const [wish, change] = [on(db, "Keep answers short.", 1), on(db, "Give long, detailed answers.", 5)];
    merge(db, wish, change);
    expect(isGone(db, wish, change)).toEqual([true, false]);
    const [confirmed, other] = [on(db, "Deploy the shop with the staging script.", 1, 2), on(db, "Stop deploying the shop with the staging script.", 5)];
    merge(db, confirmed, other);
    expect(isGone(db, confirmed, other)).toEqual([false, false]);
    expect(lines(db)).toEqual(["Deploy the shop with the staging script.", "Give long, detailed answers.", "Stop deploying the shop with the staging script."]);
  });

  it("nothing that stands on the list for one that does not, also when that one was said later", () => {
    const db = freshDb();
    const [there, away] = [on(db, "Install packages with pnpm", 1), on(db, "Use pnpm for installs", 2)];
    db.update(memories).set({ auto_inject: false }).where(eq(memories.id, away)).run();
    merge(db, away, there);
    expect(isGone(db, there, away)).toEqual([false, false]);
    expect(lines(db)).toEqual(["Install packages with pnpm"]);
  });

  it("what was put away, when he says it again in other words", () => {
    const db = freshDb();
    const [away, again] = [on(db, "Use pnpm for installs", 1), on(db, "Install packages with pnpm", 2)];
    db.update(memories).set({ auto_inject: false }).where(eq(memories.id, away)).run();
    merge(db, away, again);
    expect(isGone(db, away, again)).toEqual([true, false]);
    expect(getMemory(db, again)).toMatchObject({ status: "active", auto_inject: true, repetition_count: 1 });
  });

  it("nothing of which only one of the two has a known place, so that this confirms nothing either", () => {
    for (const [first, second] of [[1, 2], [2, 1]] as const) {
      const db = freshDb();
      const [nowhere, there] = [on(db, "Use pnpm for installs", first), on(db, "Install packages with pnpm", second)];
      db.update(memories).set({ capture_context: { scope_unresolved: true } as never }).where(eq(memories.id, nowhere)).run();
      merge(db, nowhere, there);
      expect([nowhere, there].map((id) => getMemory(db, id)!.status)).toEqual(["candidate", "candidate"]);
      expect(lines(db)).toEqual(["Install packages with pnpm"]);
    }
  });

  it("a report before his own words, also when neither stands on the list", () => {
    const db = freshDb();
    const report = say(db, "Use pnpm for installs", { evidence: [{ ...userEvidence("s1", "2026-01-01T09:00:00Z"), reported_by_agent: true } as EvidenceEntry] });
    const own = on(db, "Install packages with pnpm", 2);
    db.update(memories).set({ auto_inject: false }).where(eq(memories.id, own)).run();
    merge(db, report, own);
    expect(isGone(db, report, own)).toEqual([true, false]);
  });

  it("the older one of two choices leaves the later one in its place", () => {
    const db = freshDb();
    const [first, yarn, back] = [on(db, "Use pnpm for installs", 1), on(db, "Use yarn for installs", 2, 3), on(db, "Install packages with pnpm", 4)];
    merge(db, first, back);
    expect(isGone(db, first, yarn, back)).toEqual([true, false, false]);
    expect(lines(db)).toEqual(["Use yarn for installs", "Install packages with pnpm"]);
  });

  it("A and A' for A'', said in three sessions", () => {
    const db = freshDb();
    const [one, two, three] = [on(db, "Use pnpm for installs", 1), on(db, "Install packages with pnpm", 2), on(db, "Use pnpm for package installs", 3)];
    merge(db, one, two, three);
    expect(isGone(db, one, two, three)).toEqual([true, true, false]);
    expect(getMemory(db, three)).toMatchObject({ status: "active", repetition_count: 2 });
  });
});
