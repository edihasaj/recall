import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryMaintenanceTasks } from "../src/db/schema.js";
import { closeDb } from "../src/db/client.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { dispatchBatchNeedsContinuation } from "../src/maintenance/dispatch-scheduling.js";
import { enqueueExtractRulesFromPrompt, getTask, listTasks } from "../src/maintenance/tasks.js";
import { processCorrection } from "../src/capture/correction-capture.js";
import { clearOwnEnv, freshOwnStore, keepEnv, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

keepEnv();
let stub: OwnStub;

beforeEach(async () => {
  stub = await startOwnStub();
  clearOwnEnv();
  useOwnEnv(stub.url);
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.RECALL_LLM_CAPTURE_DISABLED;
  process.env.PATH = "/nonexistent";
});

afterEach(async () => {
  closeDb();
  await stub.close();
  vi.unstubAllGlobals();
});

function enqueue(db: ReturnType<typeof freshOwnStore>, id: string, text: string, queued_for?: "own") {
  enqueueExtractRulesFromPrompt(db, { prompt_id: `prompt:queued:${id}`, raw_prompt: text, repo: null, path: null, agent: null, session_id: "s1", ...(queued_for ? { queued_for } : {}) });
}

describe("a task queued for the own model goes to nobody else", () => {
  it.each([
    ["a plain message", "we use pnpm in this repo", {}],
    ["one with a word that a paid model would be asked for", "always use pnpm in this repo", {}],
    ["a short one that an agent hands over", "use pnpm", { force_semantic_capture: true }],
    ["one of a few letters", "no npm", { force_semantic_capture: true }],
  ])("marks %s while the own model is chosen", async (_what, text, more) => {
    const db = freshOwnStore();
    await processCorrection(db, text, { sessionId: "s1", repo: "test/repo", ...more });
    const [task] = listTasks(db, { kinds: ["extract_rules_from_prompt"] });
    expect(task.payload.queued_for).toBe("own");
  });

  it("marks nothing while a paid model is chosen", async () => {
    process.env.OPENAI_API_KEY = "sk-test";
    clearOwnEnv();
    const db = freshOwnStore();
    const result = await processCorrection(db, "always use pnpm in this repo", { sessionId: "s1", repo: "test/repo" });
    expect(result.pendingTaskId).toBeTruthy();
    const [task] = listTasks(db, { kinds: ["extract_rules_from_prompt"] });
    expect(task.payload.queued_for).toBeUndefined();
  });

  it("sends nothing and leaves the task untouched with only a paid key", async () => {
    clearOwnEnv();
    process.env.OPENAI_API_KEY = "sk-test";
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"rules":[]}' } }] })));
    vi.stubGlobal("fetch", fetchMock);
    const db = freshOwnStore();
    enqueue(db, "marked", "we use pnpm", "own");
    const before = getTask(db, listTasks(db)[0].id)!;
    const report = await dispatchPendingTasks(db);
    expect(report.provider).toBe("openai");
    expect(report.attempted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getTask(db, before.id)).toEqual(before);
    expect(dispatchBatchNeedsContinuation(report, 5)).toBe(false);
  });

  it("sends nothing with --provider openai either", async () => {
    clearOwnEnv();
    process.env.OPENAI_API_KEY = "sk-test";
    const fetchMock = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    const db = freshOwnStore();
    enqueue(db, "marked", "we use pnpm", "own");
    const before = getTask(db, listTasks(db)[0].id)!;
    const report = await dispatchPendingTasks(db, { provider: "openai" });
    expect(report.attempted).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getTask(db, before.id)).toEqual(before);
  });

  it("works off an unmarked task in the same round", async () => {
    clearOwnEnv();
    process.env.OPENAI_API_KEY = "sk-test";
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"rules":[]}' } }] })));
    vi.stubGlobal("fetch", fetchMock);
    const db = freshOwnStore();
    // More of them than one round takes do not hold up the others.
    for (const id of ["a", "b", "c"]) enqueue(db, `marked-${id}`, `we use pnpm ${id}`, "own");
    enqueue(db, "plain", "we use yarn");
    const report = await dispatchPendingTasks(db, { provider: "openai", maxTasks: 2 });
    expect(report.attempted).toBe(1);
    expect(fetchMock).toHaveBeenCalledOnce();
    const rows = db.select().from(memoryMaintenanceTasks).all();
    expect(rows.find((r) => (r.payload as Record<string, unknown>).queued_for === "own")?.status).toBe("pending");
  });

  it("still gives a marked task to the own provider", async () => {
    const db = freshOwnStore();
    enqueue(db, "marked", "we use pnpm", "own");
    const report = await dispatchPendingTasks(db, { provider: "own" });
    expect(report.applied).toBe(1);
    expect(stub.requests).toHaveLength(1);
  });
});
