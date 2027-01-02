import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeDb, initStandaloneDb } from "../src/db/client.js";
import { createMemory } from "../src/models/memory.js";
import {
  formatInjectionContext,
  handlePromptHook,
  handleSessionStartHook,
} from "../src/cli/hook.js";
import { SESSION_LIST_REMINDER } from "../src/compiler/session-list.js";

let dbCounter = 0;
function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "recall-session-list-reminder-"));
  return initStandaloneDb(join(dir, `test-${dbCounter++}.db`));
}

function addActive(db: ReturnType<typeof freshDb>, text: string) {
  return createMemory(db, {
    type: "rule", text, scope: "repo", repo: "owner/widget",
    source: "user_correction", confidence: 0.9, evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }], dedupe: false,
  });
}

async function startSession(db: ReturnType<typeof freshDb>, sessionId = "s1", agent = "claude-code") {
  return handleSessionStartHook(
    { session_id: sessionId, agent, repo: "owner/widget" }, { db });
}

beforeEach(() => {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  delete process.env.RECALL_HOOK_INJECT_CONTEXT;
  delete process.env.RECALL_HOOK_INJECT_PROMPT;
  delete process.env.RECALL_SESSION_LIST;
  delete process.env.RECALL_HOOK_INJECT_STYLE;
});
afterEach(() => {
  closeDb();
  delete process.env.RECALL_HOOK_INJECT_CONTEXT;
  delete process.env.RECALL_HOOK_INJECT_PROMPT;
  delete process.env.RECALL_SESSION_LIST;
});

describe("session list reminder", () => {
  it("uses the exact reminder wording", () => {
    expect(SESSION_LIST_REMINDER).toBe(
      "Before you answer: go through all that Recall told you at the start of this session. When a line fits this request, follow it. When a later line says something else, follow the later one. A line about something else changes nothing in your answer, and you leave it unsaid.");
  });

  it("reminds on every later message after a session with a list, and not before", async () => {
    const db = freshDb();
    addActive(db, "use spaces for indentation");
    const before = await handlePromptHook(
      { text: "hello", session_id: "s1", repo: "owner/widget", agent: "claude-code" }, { db });
    expect(before.injection).toBeUndefined();

    await startSession(db);

    for (const text of ["hello", "another request"]) {
      const result = await handlePromptHook(
        { text, session_id: "s1", repo: "owner/widget", agent: "claude-code" }, { db });
      expect(result.injection?.text).toBe(SESSION_LIST_REMINDER);
      expect(result.injection?.memories_included).toEqual([]);
      expect(formatInjectionContext(result.injection!)).toBe(SESSION_LIST_REMINDER);
    }
  });

  it("does not remind when the session never got a list (no memories)", async () => {
    const db = freshDb();
    await startSession(db, "empty-session");
    const result = await handlePromptHook(
      { text: "hello", session_id: "empty-session", repo: "owner/widget", agent: "claude-code" }, { db });
    expect(result.injection).toBeUndefined();
  });

  it("does not remind when the setting is off", async () => {
    const db = freshDb();
    addActive(db, "use spaces for indentation");
    await startSession(db);
    process.env.RECALL_SESSION_LIST = "off";
    const result = await handlePromptHook(
      { text: "hello", session_id: "s1", repo: "owner/widget", agent: "claude-code" }, { db });
    expect(result.injection).toBeUndefined();
  });

  it("does not remind when either inject switch is off", async () => {
    const db = freshDb();
    addActive(db, "use spaces for indentation");
    await startSession(db);
    for (const [key, value] of [["RECALL_HOOK_INJECT_PROMPT", "false"], ["RECALL_HOOK_INJECT_CONTEXT", "false"]] as const) {
      process.env[key] = value;
      const result = await handlePromptHook(
        { text: "hello", session_id: "s1", repo: "owner/widget", agent: "claude-code" }, { db });
      expect(result.injection).toBeUndefined();
      delete process.env[key];
    }
  });

  it("puts matches first, then an empty line, then the reminder", async () => {
    const db = freshDb();
    addActive(db, "use spaces for indentation");
    await startSession(db);
    // Added after the start, so it is not in the list and can match now.
    addActive(db, "Never mention internal verification infrastructure in a PR review.");
    const result = await handlePromptHook(
      { text: "let's do a review of the PR, please check internal verification infrastructure", session_id: "s1", repo: "owner/widget", agent: "claude-code" }, { db });
    expect(result.injection).toBeDefined();
    expect(result.injection!.text).toContain("Never mention internal verification infrastructure");
    expect(result.injection!.text.endsWith(`\n\n${SESSION_LIST_REMINDER}`)).toBe(true);
    expect(result.injection!.memories_included.length).toBeGreaterThan(0);
    // The reminder itself is not counted as a handed-out memory.
    expect(result.injection!.text.split(SESSION_LIST_REMINDER)).toHaveLength(2);
  });

  it("does not give a memory of the list once more as a match", async () => {
    const db = freshDb();
    addActive(db, "Never mention internal verification infrastructure in a PR review.");
    const ask = (session_id: string) => handlePromptHook(
      { text: "let's do a review of the PR, please check internal verification infrastructure", session_id, repo: "owner/widget", agent: "claude-code" }, { db });
    await startSession(db);
    expect((await ask("s1")).injection?.text).toBe(SESSION_LIST_REMINDER);
    // It would match in a session without a list.
    expect((await ask("no-list")).injection?.text).toContain("internal verification infrastructure");
  });

  it("does not remind a message that a program wrote", async () => {
    const db = freshDb();
    addActive(db, "use spaces for indentation");
    await startSession(db);
    const result = await handlePromptHook(
      { text: "<task-notification>The build is done.</task-notification>", session_id: "s1", repo: "owner/widget", agent: "claude-code" }, { db });
    expect(result.injection).toBeUndefined();
  });

  it("reminds for Codex sessions too", async () => {
    const db = freshDb();
    addActive(db, "use spaces for indentation");
    await startSession(db, "cx1", "codex");
    const result = await handlePromptHook(
      { text: "hello", session_id: "cx1", repo: "owner/widget", agent: "codex" }, { db });
    expect(result.injection?.text).toBe(SESSION_LIST_REMINDER);
  });

  it("resume after a list gives no list again but the reminder goes on", async () => {
    const db = freshDb();
    addActive(db, "resume reminder rule");
    await startSession(db);
    const resumed = await handleSessionStartHook(
      { session_id: "s1", agent: "claude-code", repo: "owner/widget", source: "resume" }, { db });
    expect(resumed.injection).toBeUndefined();
    const result = await handlePromptHook(
      { text: "hello", session_id: "s1", repo: "owner/widget", agent: "claude-code" }, { db });
    expect(result.injection?.text).toBe(SESSION_LIST_REMINDER);
  });

  it("resume without a previous list gives the list again", async () => {
    const db = freshDb();
    addActive(db, "resume fresh rule");
    // Prompt first: a memory injection alone is not a session list.
    await handlePromptHook(
      { text: "hello", session_id: "s1", repo: "owner/widget", agent: "claude-code" }, { db });
    const resumed = await handleSessionStartHook(
      { session_id: "s1", agent: "claude-code", repo: "owner/widget", source: "resume" }, { db });
    expect(resumed.injection?.text).toContain("resume fresh rule");
  });

  it("after clear and compact the list comes again and the reminder goes on", async () => {
    const db = freshDb();
    addActive(db, "clear compact rule");
    await startSession(db);
    for (const source of ["clear", "compact"]) {
      const again = await handleSessionStartHook(
        { session_id: "s1", agent: "claude-code", repo: "owner/widget", source }, { db });
      expect(again.injection?.text).toContain("clear compact rule");
      const result = await handlePromptHook(
        { text: "hello", session_id: "s1", repo: "owner/widget", agent: "claude-code" }, { db });
      expect(result.injection?.text).toBe(SESSION_LIST_REMINDER);
    }
  });
});
