import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { createMemory, getMemory } from "../src/models/memory.js";
import { retrievalText } from "../src/models/retrieval-text.js";
import { produceMergeDuplicateTasks } from "../src/maintenance/task-producers.js";
import { applyMergeDuplicates } from "../src/maintenance/appliers-memory.js";
import { listTasks } from "../src/maintenance/task-queue.js";
import { buildSessionList, SESSION_LIST_CONFIRMED_HEADING, SESSION_LIST_WAITING_HEADING } from "../src/compiler/session-list.js";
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
  const set = (db: RecallDb, id: string, values: object) => db.update(memories).set(values as never).where(eq(memories.id, id)).run();

  it("what he said before the same in other words, whichever one the model picks", () => {
    for (const pick of [0, 1]) {
      const db = freshDb();
      const ids = [on(db, "Use pnpm for installs", 1), on(db, "Install packages with pnpm", 2)] as const;
      const outcome = merge(db, ids[pick]!, ids[1 - pick]!);
      expect(isGone(db, ...ids)).toEqual([true, false]);
      expect(getMemory(db, ids[0])!.supersedes).toBe(ids[1]);
      expect(outcome).toMatchObject({ target_id: ids[1], changed_fields: [`loser:${ids[0]}`] });
      expect(lines(db)).toEqual(["Install packages with pnpm"]);
    }
  });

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

  it("and it confirms nothing, because a model can take a change of mind for a repeat", () => {
    const db = freshDb();
    const [before, after] = [on(db, "I pay the invoices myself.", 1), on(db, "Pay the invoices yourself.", 2)];
    const was = getMemory(db, after)!;
    merge(db, before, after);
    expect(isGone(db, before, after)).toEqual([true, false]);
    expect(getMemory(db, after)).toEqual(was);
    const { text } = buildSessionList(db, { repo: "acme/shop" }).parts[0]!;
    expect(text).not.toContain(SESSION_LIST_CONFIRMED_HEADING);
    expect(text).toContain(SESSION_LIST_WAITING_HEADING);
  });

  it("nothing that he confirmed or said twice, and only the older ones of the others", () => {
    const db = freshDb();
    const ids = [on(db, "Use pnpm for installs", 1, 2), on(db, "Install packages with pnpm", 3), on(db, "Use pnpm for package installs", 4)] as const;
    merge(db, ids[0], ids[1], ids[2]);
    expect(isGone(db, ...ids)).toEqual([false, true, false]);
    expect(lines(db)).toEqual(["Use pnpm for installs", "Use pnpm for package installs"]);
  });

  it("nothing active for one that is not, because that would be missing where only active ones are given", () => {
    const db = freshDb();
    const [helped, later] = [on(db, "Use pnpm for installs", 1), on(db, "Install packages with pnpm", 2)];
    set(db, helped, { status: "active", confidence: 0.8 });
    merge(db, later, helped);
    expect(isGone(db, helped, later)).toEqual([false, false]);
    set(db, later, { status: "active", confidence: 0.8 });
    merge(db, later, helped);
    expect(isGone(db, helped, later)).toEqual([true, false]);
  });

  it("nothing that stands on the list for one that does not, also when that one was said later", () => {
    const db = freshDb();
    const [there, away] = [on(db, "Install packages with pnpm", 1), on(db, "Use pnpm for installs", 2)];
    set(db, away, { auto_inject: false });
    merge(db, away, there);
    expect(isGone(db, there, away)).toEqual([false, false]);
    expect(lines(db)).toEqual(["Install packages with pnpm"]);
  });

  it("nothing of which only one of the two has a known place", () => {
    for (const [first, second] of [[1, 2], [2, 1]] as const) {
      const db = freshDb();
      const [nowhere, there] = [on(db, "Use pnpm for installs", first), on(db, "Install packages with pnpm", second)];
      set(db, nowhere, { capture_context: { scope_unresolved: true } });
      merge(db, nowhere, there);
      expect(isGone(db, nowhere, there)).toEqual([false, false]);
    }
  });

  it("the older one of two also when he said the same later, and nobody knows for which project", () => {
    const db = freshDb();
    const [first, second, nowhere] = [on(db, "Use pnpm for installs", 1), on(db, "Install packages with pnpm", 2), on(db, "Use pnpm for package installs", 3)];
    set(db, nowhere, { capture_context: { scope_unresolved: true } });
    merge(db, nowhere, first, second);
    expect(isGone(db, first, second, nowhere)).toEqual([true, false, false]);
  });

  it("a report before his own words, also when it came later and neither stands on the list", () => {
    const db = freshDb();
    const own = on(db, "Install packages with pnpm", 1);
    const report = say(db, "Use pnpm for installs", { confidence: 0.5, evidence: [{ ...userEvidence("s9", "2026-01-09T09:00:00Z"), reported_by_agent: true } as EvidenceEntry] });
    set(db, own, { auto_inject: false });
    merge(db, report, own);
    expect(isGone(db, own, report)).toEqual([false, true]);
  });

  it("the older one of two choices leaves the later one in its place", () => {
    const db = freshDb();
    const [first, yarn, back] = [on(db, "Use pnpm for installs", 1), on(db, "Use yarn for installs", 2, 3), on(db, "Install packages with pnpm", 4)];
    merge(db, first, back);
    expect(isGone(db, first, yarn, back)).toEqual([true, false, false]);
    expect(lines(db)).toEqual(["Use yarn for installs", "Install packages with pnpm"]);
  });

  it("and the model never puts his own words into others, because it could write the older ones", () => {
    const db = freshDb();
    const [wish, change] = [on(db, "Keep answers short.", 1), on(db, "Give long, detailed answers.", 2)];
    for (const byAgent of [false, true]) {
      const outcome = applyMergeDuplicates(db, mergeTask([change, wish].map((id) => ({ id, text: "" }))), { winner_id: change, same_ids: [wish], winner_text: "Keep answers short." }, byAgent);
      expect(outcome.target_id).toBe(change);
      set(db, wish, { status: "candidate" });
    }
    expect(getMemory(db, change)).toMatchObject({ text: "Give long, detailed answers.", evidence: [{ session: "day-2", timestamp: "2026-01-02T09:00:00Z" }] });
    expect(getMemory(db, change)!.evidence[0]).not.toHaveProperty("reported_by_agent");
  });

  it("but it may put a report into better words, when they are meant for that one", () => {
    for (const rejected of [false, true]) {
      const db = freshDb();
      const [picked, next, last] = ["Use pnpm for installs", "Install packages with pnpm", "Install with pnpm"].map((text) =>
        say(db, text, { confidence: 0.5, evidence: [{ ...userEvidence("s1", "2026-01-01T09:00:00Z"), reported_by_agent: true } as EvidenceEntry] })) as [string, string, string];
      if (rejected) set(db, picked, { status: "rejected" });
      applyMergeDuplicates(db, mergeTask([picked, next, last].map((id) => ({ id, text: "" }))), { winner_id: picked, same_ids: [next, last], winner_text: "Use pnpm for all installs" });
      expect(isGone(db, picked, next, last)).toEqual([rejected, !rejected, true]);
      expect(getMemory(db, picked)!.text).toBe(rejected ? "Use pnpm for installs" : "Use pnpm for all installs");
      expect(getMemory(db, next)!.text).toBe("Install packages with pnpm");
    }
  });
});
