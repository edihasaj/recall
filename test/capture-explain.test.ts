import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { recordAudit } from "../src/audit/trail.js";
import { processCorrection } from "../src/capture/correction-capture.js";
import { processReviewFeedback } from "../src/capture/correction-review.js";
import { captureStories } from "../src/capture/explain.js";
import { initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { activityEvents, memories, memoryMaintenanceTasks } from "../src/db/schema.js";
import { handlePromptHook } from "../src/hooks/hook-handlers.js";
import { revertCleanupRun, runDeterministicCleanup } from "../src/maintenance/cleanup.js";
import { claimTask, peekTasks, submitTask } from "../src/maintenance/tasks.js";
import { createActivityEvent, listActivityEvents } from "../src/models/activity.js";
import { createMemory, queryMemories, rejectMemory } from "../src/models/memory.js";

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

function save(db: RecallDb, text: string, place = repo): string {
  return createMemory(db, { type: "rule", text, scope: "repo", repo: place, source: "user_correction", confidence: 0.9 });
}

function recordSaved(db: RecallDb, ...created: string[]): void {
  createActivityEvent(db, {
    session_id: "s", repo, source: "cli", event_type: "correction",
    request: { text: "always use pnpm" }, result: { created, reason_code: "stored" },
  });
}

/** What the applier of a model's merge leaves behind. */
function merge(db: RecallDb, loser: string, winner: string): void {
  db.update(memories).set({ status: "rejected", supersedes: winner }).where(eq(memories.id, loser)).run();
  recordAudit(db, loser, "rejected", "system", `merged_into:${winner}:task`);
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

  it("keeps no rule with a password in it, and says so", async () => {
    const db = freshDb();
    await say(db, "always use the password sommer24 on staging. Always use pnpm there.");
    const [story] = captureStories(db);
    expect(story).toMatchObject({ reason: "stored", text: "always use the password [REDACTED] on staging. Always use pnpm there." });
    expect(story!.memories.map(({ text }) => text)).toEqual(["Always use pnpm there."]);
    expect(story!.explanation).toContain("It is about a password or key, and Recall keeps none.");

    await say(db, "always use the password sommer24 on staging", "s2");
    expect(captureStories(db)[0]).toMatchObject({ reason: "holds_secret", memories: [] });
    expect(await processReviewFeedback(db, "Always log in with the password sommer24.", { sessionId: "s3", repo })).toEqual([]);
    expect(await processReviewFeedback(db, "the password sommer24 stands in the code", { sessionId: "s3", repo })).toEqual([]);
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
    expect(explanation(db)).toMatch(/found something that lasts/u);
  });

  it.each([
    { rules: [] },
    { rules: [{ ...rule, scope: "session" }] },
  ])("says a model read it and saved nothing (%#)", async (result) => {
    const db = freshDb();
    await say(db, text);
    extract(db, result);
    expect(explanation(db)).toMatch(/A model read it and saved nothing\./u);
    expect(captureStories(db)[0]!.memories).toEqual([]);
  });

  it("says a completed extraction from before this version was not recorded", () => {
    const db = freshDb();
    db.insert(memoryMaintenanceTasks).values({
      id: "old-task", kind: "extract_rules_from_prompt", status: "completed", priority: 0,
      repo, target_key: "extract_rules_from_prompt:prompt:old", payload: {}, result: { rules: [rule] },
      failure_reason: null, claimed_by: null, claimed_at: null, claim_expires_at: null,
      submitted_at: null, completed_at: null, created_at: "2020-01-01T00:00:00.000Z", attempts: 0, max_attempts: 3,
    }).run();
    createActivityEvent(db, { session_id: "old", repo, source: "hook", event_type: "correction",
      request: { text }, result: { created: [], pending_task_id: "old-task", reason_code: "queued" } });
    expect(captureStories(db, { text })[0]!.explanation).toMatch(/A model read it\. Which memories came from it was not recorded then\./u);
  });

  it("says a picked-up task has no result yet", async () => {
    const db = freshDb();
    await say(db, text);
    const [task] = peekTasks(db, { kinds: ["extract_rules_from_prompt"] });
    claimTask(db, task!.id, "test");
    expect(explanation(db)).toMatch(/It was picked up but has no result yet\./u);
  });

  it.each([
    ["the newest one before it", [{ on: "01", saved: false }, { on: "06", saved: true }, { on: "12", saved: false }], /found something that lasts/u],
    ["not one that had been given up by then", [{ on: "01", given_up: "02" }], /no longer kept/u],
    ["also one that was given up later", [{ on: "01", given_up: "12" }], /given up: unreadable/u],
  ])("follows a sentence that was already queued to the task it met: %s", (_which, tasks, expected) => {
    const db = freshDb();
    const memoryId = save(db, rule.text);
    const month = (value: string) => `2020-${value}-01T00:00:00.000Z`;
    for (const task of tasks as Array<{ on: string; saved?: boolean; given_up?: string }>) {
      db.insert(memoryMaintenanceTasks).values({
        id: task.on, kind: "extract_rules_from_prompt", target_key: "extract_rules_from_prompt:prompt:shared", payload: {},
        status: task.given_up ? "abandoned" : "completed",
        failure_reason: task.given_up ? "unreadable" : null,
        result: { rules: [], memory_ids: task.saved ? [memoryId] : [] },
        created_at: month(task.on), completed_at: month(task.given_up ?? task.on),
      }).run();
    }
    const id = createActivityEvent(db, { session_id: "s", repo, source: "hook", event_type: "correction",
      request: { text }, result: { created: [], pending_task_id: "dedup:prompt:shared", reason_code: "already_queued" } });
    db.update(activityEvents).set({ created_at: month("08") }).where(eq(activityEvents.id, id)).run();
    expect(explanation(db)).toMatch(expected);
  });

  it("says that the extraction was given up", async () => {
    const db = freshDb();
    await say(db, text);
    for (let attempt = 0; attempt < 3; attempt++) extract(db, { rules: "not a list" });
    expect(explanation(db)).toMatch(/given up: rules/u);
  });
});

describe("a memory that changed after it was saved", () => {
  it("is followed to the memory it was merged into, through later merges, without looping", () => {
    const db = freshDb();
    const [first, second, third] = ["Use pnpm.", "Use pnpm here.", "Use pnpm in this repo."].map((wording) => save(db, wording));
    merge(db, first!, second!);
    merge(db, second!, third!);
    recordSaved(db, first!);
    expect(captureStories(db)[0]!.memories).toEqual([
      { id: first, status: "merged", text: "Use pnpm.", merged_into: second },
      { id: second, status: "merged", text: "Use pnpm here.", merged_into: third },
      { id: third, status: "active", text: "Use pnpm in this repo." },
    ]);
    merge(db, third!, first!);
    expect(captureStories(db)[0]!.memories.map((memory) => memory.id)).toEqual([first, second, third]);
  });

  it("names the rule for every repo that took its place, until that is undone", () => {
    const db = freshDb();
    const text = "Always use uv for Python.";
    const ids = ["r1", "r2", "r3"].map((place) => save(db, text, place));
    const { run_id } = runDeterministicCleanup(db, { dryRun: false, only: "globalize_cross_repo" });
    const winner = queryMemories(db, {}).find((memory) => memory.scope === "global")!.id;
    const loser = ids.find((id) => id !== winner)!;
    recordSaved(db, loser);
    expect(captureStories(db)[0]!.memories).toEqual([
      { id: loser, status: "merged", text, merged_into: winner },
      { id: winner, status: "active", text },
    ]);
    revertCleanupRun(db, run_id);
    expect(captureStories(db)[0]!.memories).toEqual([{ id: loser, status: "active", text }]);
    rejectMemory(db, loser, "cli");
    expect(captureStories(db)[0]!.memories).toEqual([{ id: loser, status: "rejected", text }]);
  });

  it("is not called merged when it had replaced an older one and was rejected later", () => {
    const db = freshDb();
    const older = save(db, "Use npm.");
    const newer = save(db, "Use pnpm.");
    db.update(memories).set({ supersedes: older }).where(eq(memories.id, newer)).run();
    rejectMemory(db, newer);
    recordSaved(db, newer);
    expect(captureStories(db)[0]!.memories).toEqual([{ id: newer, status: "rejected", text: "Use pnpm." }]);
  });

  it("is shown as deleted when Recall no longer has it", () => {
    const db = freshDb();
    const id = save(db, "Use pnpm.");
    recordSaved(db, id);
    db.delete(memories).where(eq(memories.id, id)).run();
    expect(captureStories(db)[0]!.memories).toEqual([{ id, status: "deleted", text: "" }]);
  });
});

describe("a text with several rules", () => {
  it.each([
    ["squash merge every branch", "It is too close to something you rejected."],
    ["do that", "It looked like a rule, but it was too unclear to keep."],
  ])("says why another rule in it was not saved (%s)", async (wording, why) => {
    const db = freshDb();
    await say(db, "always squash merge every branch", "s1");
    const [rejected] = queryMemories(db, { repo });
    rejectMemory(db, rejected!.id);
    recordAudit(db, rejected!.id, "rejected", "cli", "user rejected");
    const text = `always ${wording}.\nalways use pnpm not npm`;
    await say(db, text, "s2");
    const [story] = captureStories(db, { text });
    expect(story).toMatchObject({ reason: "stored", explanation: `Saved. About another part of it: Not saved. ${why}` });
    expect(story!.memories).toHaveLength(1);
    await say(db, text, "s2");
    expect(captureStories(db, { text })).toHaveLength(1);
  });
});

it("gives every reason when nothing in a text was saved", async () => {
  const db = freshDb();
  await say(db, "always squash merge every branch", "s1");
  const [rejected] = queryMemories(db, { repo });
  rejectMemory(db, rejected!.id, "cli");
  await say(db, "always do that.\nalways squash merge every branch.", "s2");
  expect(captureStories(db)[0]).toMatchObject({
    reason: "similar_to_rejected",
    explanation: "Not saved. It is too close to something you rejected. "
      + "About another part of it: Not saved. It looked like a rule, but it was too unclear to keep.",
  });
});

it("does not say that a part was left out when an explicit correction was saved whole", async () => {
  const db = freshDb();
  const { reason_code, unsaved_reason_codes } = await processCorrection(db, "always this. never that.", {
    sessionId: "s1", repo, force_semantic_capture: true,
  });
  expect({ reason_code, unsaved_reason_codes }).toEqual({ reason_code: "stored", unsaved_reason_codes: undefined });
});

it("counts a rule that is repeated with other punctuation at the end", async () => {
  const db = freshDb();
  await say(db, "always use pnpm for installs.\nalways run vitest before a push.", "s1");
  await say(db, "always use pnpm for installs!\nalways run vitest before a push!", "s2");
  expect(queryMemories(db, { repo }).map((memory) => memory.repetition_count)).toEqual([1, 1]);
  expect(captureStories(db).map((story) => story.reason)).toEqual(["repeated", "stored"]);
});

it("counts a rule for every repo that is repeated inside one", async () => {
  const db = freshDb();
  await say(db, "for me always use pnpm for installs.", "s1");
  await say(db, "for me always use pnpm for installs.", "s2");
  expect(queryMemories(db, {})).toMatchObject([{ scope: "global", repo: null, repetition_count: 1 }]);
  expect(captureStories(db).map((story) => story.reason)).toEqual(["repeated", "stored"]);
});

it("does not take a rule for one folder as a repeat of the same rule for another", async () => {
  const db = freshDb();
  await processCorrection(db, "always use tabs for indenting.", { sessionId: "s1", repo, path: "src/frontend/app.ts" });
  await processCorrection(db, "always use tabs for indenting!", { sessionId: "s2", repo, path: "src/backend/server.ts" });
  expect(queryMemories(db, { repo }).map((memory) => memory.path_scope).sort()).toEqual(["src/backend/**", "src/frontend/**"]);
});

it("stops reading at the limit and shows the newest first", async () => {
  const db = freshDb();
  for (const tool of ["pnpm", "vitest", "biome"]) await say(db, `always use ${tool} here`, tool);
  expect(captureStories(db, { limit: 2 }).map((story) => story.text)).toEqual(["always use biome here", "always use vitest here"]);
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

  // Two that went into the same memory: each names it, wherever it stands in the list.
  const db = initStandaloneDb(join(dataDir, "recall.db"));
  const [first, second, winner, other] = ["Use vitest.", "Run vitest.", "Use vitest here.", "Use biome."].map((wording) => save(db, wording));
  merge(db, first!, winner!);
  merge(db, second!, winner!);
  recordSaved(db, first!, second!, other!);
  const short = (id: string | undefined) => id!.slice(0, 8);
  expect(recall("explain", "--limit", "1")).toContain([
    `  ${short(first)} merged (now part of ${short(winner)}): Use vitest.`,
    `  ${short(winner)} active (in use): Use vitest here.`,
    `  ${short(second)} merged (now part of ${short(winner)}): Run vitest.`,
    `  ${short(other)} active (in use): Use biome.`,
  ].join("\n"));
}, 180_000); // Starts the program five times, and each start can take 10 seconds or more on a busy computer.
