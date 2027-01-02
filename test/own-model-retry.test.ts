import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { memoryMaintenanceTasks } from "../src/db/schema.js";
import { closeDb } from "../src/db/client.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { dispatchBatchNeedsContinuation } from "../src/maintenance/dispatch-scheduling.js";
import { claimTask, DEFAULT_ENQUEUE_CONFIG, enqueueExtractRulesFromPrompt, enqueueMaintenanceTasks, listTasks, insertTaskIdempotent, expireStalePendingTasks } from "../src/maintenance/tasks.js";
import { getTask, nextWaitingAt } from "../src/maintenance/task-queue.js";
import { OWN_LEASE_SECONDS } from "../src/maintenance/own-retry.js";
import {
  OK_ANSWER, clearOwnEnv, freshOwnStore, keepEnv, startOwnStub, useOwnEnv, type OwnStub,
} from "./helpers/own-server.js";
import { initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

keepEnv();
let stub: OwnStub;

const MINUTE = 60_000;
const DAY = 86_400_000;
const HOUR = 60 * MINUTE;

function enqueue(db: RecallDb, id: string, text: string, queued_for?: "own") {
  enqueueExtractRulesFromPrompt(db, { prompt_id: `prompt:own-retry:${id}`, raw_prompt: text, repo: null, path: null, agent: null, session_id: "s1", ...(queued_for ? { queued_for } : {}) });
}

function messageSent(req: { body: Record<string, unknown> }): boolean {
  return JSON.stringify(req.body).includes("TOO LONG");
}

/** Simulate that the wait is over, without sleeping. */
function letWaitEnd(db: RecallDb) {
  db.update(memoryMaintenanceTasks).set({ not_before: new Date(Date.now() - 1000).toISOString() }).run();
}

function allTasks(db: RecallDb) {
  return db.select().from(memoryMaintenanceTasks).all();
}

beforeEach(async () => {
  stub = await startOwnStub();
  clearOwnEnv();
  useOwnEnv(stub.url);
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  process.env.PATH = "/nonexistent";
});

afterEach(async () => {
  closeDb();
  await stub.close();
  vi.unstubAllGlobals();
});

describe("a message that has to wait", () => {
  const start = new Date();

  it("says when it can be read, and nobody waits for one that can be read now", async () => {
    const db = freshOwnStore();
    expect(nextWaitingAt(db, start)).toBeNull();
    enqueue(db, "one", "we use pnpm in this repo", "own");
    expect(nextWaitingAt(db, start)).toBeNull();
    stub.respond(() => ({ status: 503, json: {} }));
    await dispatchPendingTasks(db, { provider: "own" });
    const { id, not_before } = allTasks(db)[0]!;
    expect(Date.parse(not_before!) - Date.now()).toBeGreaterThan(14 * MINUTE);
    enqueue(db, "two", "the office is closed on fridays", "own");
    expect(nextWaitingAt(db, start)).toBe(not_before);
    expect(nextWaitingAt(db, start, { kinds: ["extract_rules_from_prompt"] })).toBe(not_before);
    expect([nextWaitingAt(db, start, { kinds: ["summarize_session"] }), nextWaitingAt(db, start, { excludeOwnQueued: true })]).toEqual([null, null]);
    // Whoever has read it at that time does not wait for it.
    expect(nextWaitingAt(db, new Date(not_before!))).toBeNull();
    letWaitEnd(db);
    const { task } = claimTask(db, id, "recall:dispatcher", 60);
    expect(nextWaitingAt(db, start)).toBe(task.claim_expires_at);
  });

  it("waits until the right time, in whatever zone it is written", () => {
    const db = freshOwnStore();
    enqueue(db, "one", "we use pnpm in this repo", "own");
    const at = (not_before: string): string | null => {
      db.$client.prepare("update memory_maintenance_tasks set not_before = ?").run(not_before);
      return nextWaitingAt(db, new Date("2027-01-02T10:00:00.000Z"));
    };
    expect([at("2027-01-02T11:00:00+02:00"), at("2027-01-02T09:00:00-02:00")]).toEqual([null, "2027-01-02T11:00:00.000Z"]);
  });

  it("is read again when the service was restarted while it read it", async () => {
    const db = freshOwnStore();
    enqueue(db, "one", "we use pnpm in this repo", "own");
    claimTask(db, allTasks(db)[0]!.id, "recall:dispatcher", 60);
    expect((await dispatchPendingTasks(db, { provider: "own" })).attempted).toBe(0);
    db.update(memoryMaintenanceTasks).set({ claim_expires_at: new Date(Date.now() - 1_000).toISOString() }).run();
    expect((await dispatchPendingTasks(db, { provider: "own" })).applied).toBe(1);
    // After three of them it is given up.
    enqueue(db, "two", "the office is closed on fridays", "own");
    const { id } = allTasks(db).find(({ status }) => status === "pending")!;
    claimTask(db, id, "recall:dispatcher", 60);
    db.update(memoryMaintenanceTasks).set({ claim_expires_at: new Date(Date.now() - 1_000).toISOString(), attempts: 2 }).where(eq(memoryMaintenanceTasks.id, id)).run();
    expect((await dispatchPendingTasks(db, { provider: "own" })).attempted).toBe(0);
    expect(getTask(db, id)?.status).toBe("abandoned");
  });
});

describe("own model retry: a message the server refuses", () => {
  it("does not hold back the good message behind five refused ones", async () => {
    const db = freshOwnStore();
    stub.respond((req) => (messageSent(req) ? { status: 400, json: { error: "too long" } } : OK_ANSWER));
    for (let i = 0; i < 5; i++) enqueue(db, `long-${i}`, `TOO LONG ${i} ${"x ".repeat(50)}`);
    // The good message is queued after the refused ones, so it sits behind them.
    db.update(memoryMaintenanceTasks).set({ created_at: new Date(Date.now() - MINUTE).toISOString() }).run();
    enqueue(db, "good", "we use pnpm in this repo");

    const first = await dispatchPendingTasks(db, { provider: "own", maxTasks: 5 });
    expect(first.attempted).toBe(5);
    expect(first.applied).toBe(0);
    expect(listTasks(db, { status: "pending", takeableAt: new Date().toISOString() })).toHaveLength(1);

    const second = await dispatchPendingTasks(db, { provider: "own", maxTasks: 5 });
    expect(second.applied).toBe(1);
    expect(listTasks(db, { status: "pending" })).toHaveLength(5);
  });

  it("counts one attempt and waits a day for each refused message", async () => {
    const db = freshOwnStore();
    stub.respond((req) => (messageSent(req) ? { status: 400, json: {} } : OK_ANSWER));
    enqueue(db, "long", "TOO LONG message");
    const before = Date.now();
    await dispatchPendingTasks(db, { provider: "own" });
    const [task] = allTasks(db);
    expect(task.attempts).toBe(1);
    expect(task.status).toBe("pending");
    const waitMs = new Date(task.not_before!).getTime() - before;
    expect(waitMs).toBeGreaterThan(DAY - MINUTE);
    expect(waitMs).toBeLessThanOrEqual(DAY + MINUTE);
  });

  it("gives up after max_attempts with a reason that names the status and not the text", async () => {
    const db = freshOwnStore();
    stub.respond((req) => (messageSent(req) ? { status: 400, json: {} } : OK_ANSWER));
    enqueue(db, "long", "TOO LONG secret-looking text");
    for (let round = 0; round < 3; round++) {
      letWaitEnd(db);
      await dispatchPendingTasks(db, { provider: "own" });
    }
    const [task] = allTasks(db);
    expect(task.status).toBe("abandoned");
    expect(task.failure_reason).toContain("400");
    expect(task.failure_reason).not.toContain("TOO LONG");
    expect(task.failure_reason).not.toContain("secret-looking");
  });
});

describe("own model retry: a server that cannot be used now", () => {
  it("ends the round after one call, counts nothing and waits 15 minutes", async () => {
    const db = freshOwnStore();
    stub.respond(() => ({ status: 500, json: {} }));
    for (let i = 0; i < 3; i++) enqueue(db, `m-${i}`, `we use tool ${i}`);
    const before = Date.now();
    const report = await dispatchPendingTasks(db, { provider: "own", maxTasks: 5 });
    expect(stub.requests).toHaveLength(1);
    expect(report.server_unavailable).toBe(true);
    expect(dispatchBatchNeedsContinuation(report, 5)).toBe(false);
    const [tried] = allTasks(db).filter((t) => t.not_before !== null);
    expect(tried.attempts).toBe(0);
    expect(tried.status).toBe("pending");
    const waitMs = new Date(tried.not_before!).getTime() - before;
    expect(waitMs).toBeGreaterThan(15 * MINUTE - MINUTE);
    expect(waitMs).toBeLessThanOrEqual(15 * MINUTE + MINUTE);
    // The messages that were not tried yet keep their place and attempts.
    expect(allTasks(db).filter((t) => t.attempts !== 0 || t.not_before === null)).toHaveLength(2);
  });

  it("starts no next round, even when the one call was a full batch", async () => {
    const db = freshOwnStore();
    stub.respond(() => ({ status: 500, json: {} }));
    for (let i = 0; i < 3; i++) enqueue(db, `m-${i}`, `we use tool ${i}`);
    const report = await dispatchPendingTasks(db, { provider: "own", maxTasks: 1 });
    expect(report).toMatchObject({ attempted: 1, server_unavailable: true });
    expect(dispatchBatchNeedsContinuation(report, 1)).toBe(false);
  });

  it.each([401, 403, 404, 408, 429])("treats a %i as away, not as a fault of the message", async (status) => {
    const db = freshOwnStore();
    stub.respond(() => ({ status, json: {} }));
    enqueue(db, "m-1", "we use tool one");
    const report = await dispatchPendingTasks(db, { provider: "own" });
    expect(report.server_unavailable).toBe(true);
    expect(allTasks(db)[0].attempts).toBe(0);
  });

  it("gets all the messages back once the server answers again", async () => {
    const db = freshOwnStore();
    stub.respond(() => ({ status: 503, json: {} }));
    for (let i = 0; i < 3; i++) enqueue(db, `m-${i}`, `we use tool ${i}`);
    await dispatchPendingTasks(db, { provider: "own", maxTasks: 5 });
    expect(listTasks(db, { status: "pending" })).toHaveLength(3);

    stub.respond(() => OK_ANSWER);
    letWaitEnd(db);
    const report = await dispatchPendingTasks(db, { provider: "own", maxTasks: 5 });
    expect(report.applied).toBe(3);
    expect(report.server_unavailable).toBe(false);
  });
});

describe("own model retry: an answer that is not usable", () => {
  it("counts an attempt and waits an hour before the next one", async () => {
    const db = freshOwnStore();
    stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: "I cannot do that." } }] } }));
    enqueue(db, "m-1", "we use tool one");
    const before = Date.now();
    await dispatchPendingTasks(db, { provider: "own" });
    const [task] = allTasks(db);
    expect(task.attempts).toBe(1);
    expect(task.status).toBe("pending");
    const waitMs = new Date(task.not_before!).getTime() - before;
    expect(waitMs).toBeGreaterThan(HOUR - MINUTE);
    expect(waitMs).toBeLessThanOrEqual(HOUR + MINUTE);
    const again = await dispatchPendingTasks(db, { provider: "own" });
    expect(again.attempted).toBe(0);
  });

  it("does not make a paid provider wait, as before the own model", async () => {
    clearOwnEnv();
    process.env.OPENAI_API_KEY = "sk-test";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "I cannot do that." } }] }))));
    const db = freshOwnStore();
    enqueue(db, "m-1", "we use tool one");
    await dispatchPendingTasks(db, { provider: "openai" });
    expect(allTasks(db)[0]).toMatchObject({ status: "pending", not_before: null });
  });
});

describe("own model retry: lease and expiry", () => {
  it("has a lease longer than four full calls, so a slow server cannot lose a message", async () => {
    expect(OWN_LEASE_SECONDS).toBeGreaterThan(4 * 120);
    const db = freshOwnStore();
    enqueue(db, "m-1", "we use tool one");
    let leaseSeconds = 0;
    stub.respond(() => {
      const [task] = allTasks(db);
      leaseSeconds = (Date.parse(task.claim_expires_at!) - Date.parse(task.claimed_at!)) / 1000;
      return OK_ANSWER;
    });
    await dispatchPendingTasks(db, { provider: "own" });
    expect(leaseSeconds).toBe(OWN_LEASE_SECONDS);
  });

  it("gives up a marked task after 14 days, whatever the summary window says", () => {
    const db = freshOwnStore();
    const old = new Date(Date.now() - 15 * DAY).toISOString();
    enqueue(db, "old-words", "we use tool one", "own");
    insertTaskIdempotent(db, { kind: "summarize_history", target: "h-1", repo: null, payload: {} });
    db.update(memoryMaintenanceTasks).set({ created_at: old }).where(eq(memoryMaintenanceTasks.kind, "extract_rules_from_prompt")).run();
    db.update(memoryMaintenanceTasks).set({ created_at: old }).where(eq(memoryMaintenanceTasks.kind, "summarize_history")).run();

    expect(expireStalePendingTasks(db, 100)).toBe(1);
    const left = allTasks(db).filter((t) => t.status === "pending").map((t) => t.kind);
    expect(left).toEqual(["summarize_history"]);
  });

  it("keeps a marked task for 13 days even when the window is short", () => {
    const db = freshOwnStore();
    enqueue(db, "recent-words", "we use tool one", "own");
    db.update(memoryMaintenanceTasks).set({ created_at: new Date(Date.now() - 13 * DAY).toISOString() }).run();
    expect(expireStalePendingTasks(db, 1)).toBe(0);
    expect(getTask(db, allTasks(db)[0].id)?.status).toBe("pending");
  });

  it("expires an unmarked task by the given window, not the 14 days", () => {
    const db = freshOwnStore();
    enqueue(db, "unmarked", "we use tool one");
    db.update(memoryMaintenanceTasks).set({ created_at: new Date(Date.now() - 13 * DAY).toISOString() }).run();
    expect(expireStalePendingTasks(db, 1)).toBe(1);
    expect(getTask(db, allTasks(db)[0].id)?.status).toBe("abandoned");
  });
});

describe("own model retry: a store from before the update", () => {
  it("gets the not_before column when it is opened, and the own model works", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "recall-own-old-")), "old.db");
    const before = initStandaloneDb(path);
    // Put the store back to what it was before this column existed.
    before.$client.exec("ALTER TABLE memory_maintenance_tasks DROP COLUMN not_before");
    before.$client.exec("DELETE FROM __drizzle_migrations WHERE created_at >= 1798467350433"); // 0014_own_model_not_before and later
    before.$client.exec("DROP TABLE finished_work"); // 0016_finished_work
    before.$client.pragma("user_version = 14");
    before.$client.close();

    const db = initStandaloneDb(path);
    const columns = db.$client.pragma("table_info(memory_maintenance_tasks)") as Array<{ name: string }>;
    expect(columns.map((c) => c.name)).toContain("not_before");

    stub.respond(() => ({ status: 500, json: {} }));
    enqueue(db, "old-store", "we use tool one");
    const report = await dispatchPendingTasks(db, { provider: "own" });
    expect(report.server_unavailable).toBe(true);
    expect(allTasks(db)[0].not_before).not.toBeNull();
  });
});

describe("backlog caps never drop a task queued for the own model", () => {
  const config = { ...DEFAULT_ENQUEUE_CONFIG, max_per_kind: 10, max_pending: 100 };
  const seedTyped = (db: RecallDb, queued_for?: "own") => {
    for (let i = 0; i < 12; i++) enqueue(db, `typed-${i}`, `we use tool ${i}`, queued_for);
  };

  it("caps unmarked tasks for a paid provider, as before the own model", async () => {
    clearOwnEnv();
    process.env.OPENAI_API_KEY = "sk-test";
    const db = freshOwnStore();
    seedTyped(db);
    const counts = await enqueueMaintenanceTasks(db, config);
    expect(counts.dropped_over_cap).toBe(2);
    expect(listTasks(db, { status: "pending" })).toHaveLength(10);
  });

  it("keeps 15 marked tasks in a maintenance run without any own setting", async () => {
    clearOwnEnv();
    delete process.env.OPENAI_API_KEY;
    const db = freshOwnStore();
    for (let i = 0; i < 15; i++) enqueue(db, `marked-${i}`, `we use tool ${i}`, "own");
    const counts = await enqueueMaintenanceTasks(db, { ...DEFAULT_ENQUEUE_CONFIG, max_per_kind: 10, max_pending: 100 });
    expect(counts.dropped_over_cap).toBe(0);
    expect(listTasks(db, { status: "pending" })).toHaveLength(15);
  });

  it("keeps marked tasks while the own model is chosen", async () => {
    const db = freshOwnStore();
    seedTyped(db, "own");
    const counts = await enqueueMaintenanceTasks(db, config);
    expect(counts.dropped_over_cap).toBe(0);
    expect(listTasks(db, { status: "pending" })).toHaveLength(12);
  });
});
