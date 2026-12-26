import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordAudit } from "../src/audit/trail.js";
import { captureStories } from "../src/capture/explain.js";
import { initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { handlePromptHook } from "../src/hooks/hook-handlers.js";
import { claimTask, peekTasks, submitTask } from "../src/maintenance/tasks.js";
import { createActivityEvent, listActivityEvents } from "../src/models/activity.js";
import { queryMemories, rejectMemory } from "../src/models/memory.js";

const repo = "test/repo";

function freshDb(): RecallDb {
  return initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-explain-")), "recall.db"));
}

function say(db: RecallDb, text: string, session_id = "s1", automated = false) {
  return handlePromptHook({ session_id, repo, text, automated }, { db });
}

/** Answer the waiting extraction the way the daemon's dispatcher does. */
function extract(db: RecallDb, result: unknown): void {
  const [task] = peekTasks(db, { kinds: ["extract_rules_from_prompt"] });
  claimTask(db, task!.id, "test");
  submitTask(db, task!.id, "test", result);
}

beforeEach(() => {
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", "true");
  // Nothing listens here, so a queued capture cannot wake the daemon of the person running the tests.
  vi.stubEnv("RECALL_PORT", "1");
});
afterEach(() => vi.unstubAllEnvs());

describe("what became of a sentence", () => {
  it.each([
    ["no_rule_signal", "the button should be green"],
    ["question_only", "how do I run the tests?"],
    ["agent_authored", "[routed worker] role: implementer. Always use pnpm."],
    ["session_only", "just for now, always use spaces"],
  ])("says %s and saves nothing", async (reason, text) => {
    const db = freshDb();
    await say(db, text);
    expect(captureStories(db, { text })).toMatchObject([{ reason, text, repo, memories: [] }]);
    expect(queryMemories(db, {})).toHaveLength(0);
  });

  it("says that an automated prompt teaches nothing", async () => {
    const db = freshDb();
    await say(db, "always use pnpm not npm", "s1", true);
    expect(captureStories(db)).toMatchObject([{ reason: "automated", memories: [] }]);
  });

  it("names the memory, and its state now", async () => {
    const db = freshDb();
    await say(db, "always use pnpm not npm");
    const [memory] = queryMemories(db, { repo });
    expect(captureStories(db)).toMatchObject([{ reason: "stored", memories: [{ id: memory!.id, status: "candidate" }] }]);
    rejectMemory(db, memory!.id);
    expect(captureStories(db)[0]!.memories).toMatchObject([{ id: memory!.id, status: "rejected" }]);
  });

  it("tells a repeat from a first save, and keeps one event for a prompt that is delivered twice", async () => {
    const db = freshDb();
    await say(db, "always use pnpm not npm", "monday");
    await say(db, "always use pnpm not npm", "monday");
    await say(db, "always use pnpm not npm", "tuesday");
    const stories = captureStories(db, { text: "use pnpm" });
    expect(stories.map((story) => story.reason)).toEqual(["repeated", "stored"]);
    expect(stories[0]!.memories[0]!.id).toBe(stories[1]!.memories[0]!.id);
  });

  it("says that a rejected rule blocked it", async () => {
    const db = freshDb();
    await say(db, "always squash merge every branch", "s1");
    const [memory] = queryMemories(db, { repo });
    rejectMemory(db, memory!.id);
    recordAudit(db, memory!.id, "rejected", "cli", "user rejected");
    await say(db, "always squash merge every branch", "s2");
    expect(captureStories(db)[0]).toMatchObject({ reason: "similar_to_rejected", memories: [] });
  });

  it("finds part of a long prompt, whatever its case and spacing, newest first", async () => {
    const db = freshDb();
    await say(db, "Please look at the build.\nThe   Button should be GREEN, and the title too.", "s1");
    await say(db, "the button should be green again", "s2");
    await say(db, "something else entirely", "s3");
    expect(captureStories(db, { text: "the button should be green." }).map((story) => story.text)).toEqual([
      "the button should be green again",
      "Please look at the build.\nThe   Button should be GREEN, and the title too.",
    ]);
    expect(captureStories(db, { limit: 1 })).toMatchObject([{ text: "something else entirely" }]);
    expect(captureStories(db, { text: "never said" })).toEqual([]);
  });

  it("does not guess about events from before reasons were kept", () => {
    const db = freshDb();
    createActivityEvent(db, {
      session_id: "old", repo, source: "hook", event_type: "correction",
      request: { text: "always use tabs" }, result: { created: [] },
    });
    expect(captureStories(db)).toMatchObject([{ reason: null, explanation: "This was recorded before Recall kept reasons." }]);
  });

  it("adds no events of its own", async () => {
    const db = freshDb();
    await say(db, "the button should be green");
    const before = listActivityEvents(db);
    expect(before.map((event) => event.request.name)).toEqual(["prompt_submitted"]);
    captureStories(db, { text: "button" });
    expect(listActivityEvents(db)).toEqual(before);
  });
});

describe("a sentence that was handed to a model", () => {
  const text = "always use tabs in Go files";
  const rule = { text: "Always use tabs in Go files.", type: "rule", scope: "repo", confidence: 0.9 };

  beforeEach(() => {
    vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", "false");
    vi.stubEnv("OPENAI_API_KEY", "fixture-key");
  });

  const explanation = (db: RecallDb) => captureStories(db, { text })[0]!.explanation;

  it("says that it waits, and that no model is connected", async () => {
    const db = freshDb();
    await say(db, text);
    expect(captureStories(db)).toMatchObject([{ reason: "queued", memories: [] }]);
    expect(explanation(db)).toMatch(/still waiting\.$/u);
    vi.stubEnv("OPENAI_API_KEY", undefined);
    expect(explanation(db)).toMatch(/no model is connected to read it/u);
  });

  it("names what the model saved", async () => {
    const db = freshDb();
    await say(db, text);
    extract(db, { rules: [rule] });
    expect(captureStories(db)[0]).toMatchObject({ memories: [{ status: "candidate", text: rule.text }] });
    expect(explanation(db)).toMatch(/found a lasting rule/u);
  });

  it.each([
    [{ rules: [] }, /found no lasting rule/u],
    [{ rules: [{ ...rule, scope: "session" }] }, /only instructions for that session/u],
  ])("says why the model saved nothing (%#)", async (result, expected) => {
    const db = freshDb();
    await say(db, text);
    extract(db, result);
    expect(explanation(db)).toMatch(expected);
    expect(captureStories(db)[0]!.memories).toEqual([]);
  });

  it("says that the extraction was given up", async () => {
    const db = freshDb();
    await say(db, text);
    for (let attempt = 0; attempt < 3; attempt++) extract(db, { rules: "not a list" });
    expect(explanation(db)).toMatch(/given up: rules/u);
  });
});

it("explains a correction made on the command line", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "recall-explain-cli-"));
  const recall = (...args: string[]) => {
    const run = spawnSync(process.execPath, [resolve("node_modules/tsx/dist/cli.mjs"), resolve("src/cli.ts"), ...args], {
      env: { ...process.env, RECALL_DATA_DIR: dataDir },
      encoding: "utf8",
    });
    expect(run.stderr).toBe("");
    return run.stdout;
  };
  recall("correct", "always use pnpm not npm", "--repo", repo);
  expect(JSON.parse(recall("explain", "USE pnpm", "--json"))).toMatchObject([{ reason: "stored", source: "cli", repo }]);
  expect(recall("explain", "pnpm")).toMatch(/Saved\.\n {2}\w{8} candidate \(waiting for you: repeat it in another session or confirm it\)/u);
  expect(recall("explain", "yarn")).toContain("Recall has no record of that.");
}, 40_000);
