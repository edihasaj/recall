import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { processCorrection } from "../src/capture/correction.js";
import { registerMemoryCommands } from "../src/cli/memory.js";
import { buildSessionList } from "../src/compiler/session-list.js";
import { finishedWorkBlock } from "../src/compiler/finished-work.js";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import { closeDb, initDb, type RecallDb } from "../src/db/client.js";
import { finishedWork } from "../src/db/schema.js";
import { noteFinishedWorkFromAnswer } from "../src/hooks/answer-hook.js";
import { executeAnswerHook } from "../src/hooks/hook-client.js";
import { handlePromptHook, handleSessionStartHook } from "../src/cli/hook.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { applyNoteFinishedWork } from "../src/maintenance/finished-work.js";
import { enqueueNoteFinishedWork, listTasks } from "../src/maintenance/tasks.js";
import { finishedWorkNotes } from "../src/models/finished-work.js";
import { queryMemories } from "../src/models/memory.js";
import { pruneMemories } from "../src/pruning/pruner.js";
import { forgetNamed } from "../src/security/named-secrets.js";
import { clearOwnEnv, freshOwnStore, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

// What an agent finished stands beside the lines of the user. It is never one of them, and it never gets in their way.

const repo = "acme/cafe";
const AN_HOUR_AGO = new Date(Date.now() - 3_600_000).toISOString();
const IN_40_DAYS = new Date(Date.now() + 40 * 86_400_000);
const NOTE = "The price list of the cafe is online.";

let stub: OwnStub;
let db: RecallDb;

beforeEach(async () => {
  stub = await startOwnStub();
  useOwnEnv(stub.url);
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", undefined);
  vi.stubEnv("PATH", "/nonexistent");
  clearKeychainReadCache();
  forgetNamed();
  db = freshOwnStore();
});
afterEach(async () => { closeDb(); await stub.close(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); clearOwnEnv(); clearKeychainReadCache(); });

/** Notes it as the applier does. */
function note(text = NOTE, where = repo, at = AN_HOUR_AGO): void {
  const payload = { session_id: "s1", repo: where, agent: "claude-code", at, answer: text, prior: [] };
  applyNoteFinishedWork(db, { id: "t", kind: "note_finished_work", repo: where, payload, created_at: at } as never, { lines: [{ text, quote: text, replaces: [] }] });
}
const list = (): string => buildSessionList(db, { repo }).parts.map(({ text }) => text).join("\n");
const says = (json: unknown) => stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify(json) } }] } }));
const types = (text: string, over: object = {}) => handlePromptHook({ text, repo, session_id: "s1", agent: "claude-code", typed: true, ...over }, { db });
const dispatch = () => dispatchPendingTasks(db, { provider: "own", maxTasks: 5 });

describe("what the user says himself", () => {
  it("is a line of his own, also in the very words of a note, and stays when the note goes", async () => {
    note();
    says({ rules: [{ text: NOTE, type: "decision", scope: "repo", confidence: 0.9, durability: "durable", durability_evidence: "the price list is online" }] });
    await types("the price list of our cafe is online now, by the way, and it stays there");
    await dispatch();
    expect(queryMemories(db, {})).toMatchObject([{ text: NOTE, evidence: [{ typed: true }] }]);
    vi.useFakeTimers({ toFake: ["Date"], now: IN_40_DAYS });
    expect(pruneMemories(db).finished_work_deleted).toHaveLength(1);
    expect(list()).toContain(NOTE);
  });

  it("is a line of his own without a model, too", async () => {
    note();
    clearOwnEnv();
    expect((await processCorrection(db, NOTE, { sessionId: "s2", repo, force_semantic_capture: true })).ids).toHaveLength(1);
    expect(list()).toContain(NOTE);
  });

  it("needs the reminder in a session, and a note alone does not", async () => {
    note();
    expect((await handleSessionStartHook({ session_id: "s2", agent: "claude-code", repo }, { db })).injection!.text).toContain(NOTE);
    expect((await types("what is left to do here?", { session_id: "s2" })).injection).toBeUndefined();
  });
});

describe("a note", () => {
  it("stands there once, whoever finishes the same thing again, and under each name of the project", () => {
    note();
    note();
    note("the price list of the cafe is online", "cafe");
    expect(finishedWorkNotes(db)).toHaveLength(1);
    note(NOTE, "other/shop");
    expect(finishedWorkNotes(db)).toHaveLength(2);
  });

  it("is shown for 30 days, also when nobody has cleaned up", () => {
    note(NOTE, repo, new Date(Date.now() - 31 * 86_400_000).toISOString());
    note("The shop takes cards now.", repo, new Date(Date.now() - 29 * 86_400_000).toISOString());
    expect(finishedWorkBlock(db, repo)).toContain("cards");
    expect(finishedWorkBlock(db, repo)).not.toContain(NOTE);
  });

  it("goes after 30 days only in the project that is cleaned up, whatever name it has there", () => {
    const long_ago = new Date(Date.now() - 40 * 86_400_000).toISOString();
    note(NOTE, "cafe", long_ago);
    note(NOTE, "acme/other", long_ago);
    expect(pruneMemories(db, { repo }).finished_work_deleted).toHaveLength(1);
    expect(db.select().from(finishedWork).all()).toMatchObject([{ repo: "acme/other" }]);
  });

  it("can be written down again when the one with the same words is over", () => {
    note(NOTE, repo, new Date(Date.now() - 31 * 86_400_000).toISOString());
    note();
    expect(finishedWorkNotes(db)).toMatchObject([{ text: NOTE, at: AN_HOUR_AGO }]);
  });

  it("is listed and thrown out by a command", async () => {
    vi.stubEnv("RECALL_DATA_DIR", mkdtempSync(join(tmpdir(), "recall-finished-")));
    closeDb();
    db = initDb();
    note();
    note("The shop takes cards now.", "acme/shop");
    const [shop, cafe] = finishedWorkNotes(db).map(({ id }) => id);
    const said = vi.spyOn(console, "log").mockImplementation(() => {});
    const refused = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("exit"); });
    const runs = async (...args: string[]): Promise<string> => {
      said.mockClear();
      const program = new Command();
      registerMemoryCommands(program);
      await program.parseAsync(["node", "recall", "finished", ...args]);
      return said.mock.calls.join("\n");
    };
    expect(await runs()).toMatch(/acme\/shop {2}The shop takes cards now\.\n.*acme\/cafe {2}The price list/);
    expect(await runs("--repo", "cafe")).not.toContain("shop");
    await expect(runs("--remove", "none")).rejects.toThrow("exit");
    expect(refused.mock.calls.join()).toContain("Note not found: none");
    await runs("--remove", shop!.slice(0, 8));
    await expect(runs("--remove", "")).rejects.toThrow("exit");
    expect(finishedWorkNotes(db).map(({ id }) => id)).toEqual([cafe]);
    vi.restoreAllMocks();
  });
});

describe("the text at the end of a turn", () => {
  const ANSWER = "The new lock is set up. The door of the store opens with 140592, and order 91405923 is paid. The price list is online.";
  const queue = (answer = ANSWER) => enqueueNoteFinishedWork(db, { session_id: "s1", repo, agent: "claude-code", at: AN_HOUR_AGO, answer });
  const payloads = () => listTasks(db, { kinds: ["note_finished_work"] }).map(({ payload }) => String(payload.answer));

  it("is read only in a session in which a person has typed, and not when nobody knows who did", async () => {
    const ends = () => noteFinishedWorkFromAnswer(db, { session_id: "s1", agent: "codex", repo, last_assistant_message: ANSWER });
    await types("write the notes of the release and nothing else", { typed: undefined });
    ends();
    expect(payloads()).toEqual([]);
    await types("write the notes of the release and nothing else");
    ends();
    expect(payloads()).toHaveLength(1);
  });

  it("loses a password that the model names, but not a longer number with the same digits in it", async () => {
    queue();
    const before = listTasks(db, { kinds: ["note_finished_work"] })[0]!.target_key;
    stub.named = { secrets: ["140592"] };
    says({ lines: [] });
    await dispatch();
    const asked = JSON.stringify(stub.requests.at(-1)!.body);
    expect(asked).toContain("opens with [REDACTED]");
    expect(asked).toContain("order 91405923");
    expect(listTasks(db, { kinds: ["note_finished_work"] })[0]!.target_key).not.toBe(before);
    // It was no word of the user. What he types later stays as he typed it.
    await types("please look at ticket 140592 again and tell me what it is about");
    expect(JSON.stringify(listTasks(db, { kinds: ["extract_rules_from_prompt"] })[0]!.payload)).toContain("140592");
  });

  it("loses a password that the user has typed in the same session", async () => {
    await types("the door of the store opens with 140592, tell nobody");
    queue();
    stub.named = { secrets: ["140592"] };
    await dispatchPendingTasks(db, { provider: "own", kinds: ["extract_rules_from_prompt"] });
    expect(payloads()[0]).toContain("opens with [REDACTED]");
    noteFinishedWorkFromAnswer(db, { session_id: "s1", agent: "codex", repo, last_assistant_message: `${ANSWER} The code 140592 works.` });
    expect(payloads().join()).not.toMatch(/\b140592\b/);
  });

  it("loses it also where it is noted already, and no key tells it", async () => {
    note("The door of the store opens with 140592 now.");
    queue();
    const before = listTasks(db, { kinds: ["note_finished_work"] })[0]!.target_key;
    await types("the door of the store opens with 140592, tell nobody");
    stub.named = { secrets: ["140592"] };
    await dispatchPendingTasks(db, { provider: "own", kinds: ["extract_rules_from_prompt"] });
    expect(db.select().from(finishedWork).all()).toMatchObject([{ text: "The door of the store opens with [REDACTED] now.", quote: "The door of the store opens with [REDACTED] now." }]);
    // Whoever knows the rest of the text could find the number with the old key.
    expect(listTasks(db, { kinds: ["note_finished_work"] })[0]!.target_key).not.toBe(before);
  });

  it("loses it also when its task is over and holds no text any more", async () => {
    queue("The new lock is set up, and the door of the store opens now with 140592 every day.");
    says({ lines: [] });
    await dispatch();
    const over = () => listTasks(db, { kinds: ["note_finished_work"] })[0]!;
    const before = over();
    expect(JSON.stringify(before)).not.toContain("140592");
    await types("the door of the store opens with 140592, tell nobody");
    stub.named = { secrets: ["140592"] };
    await dispatchPendingTasks(db, { provider: "own", kinds: ["extract_rules_from_prompt"] });
    expect([before.status, over().target_key === before.target_key]).toEqual(["completed", false]);
  });

  it("holds no agent up when the service is busy", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    vi.stubGlobal("fetch", (_: unknown, { signal }: { signal: AbortSignal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
    let isOver = false;
    void executeAnswerHook({ session_id: "s1", agent: "codex", repo, last_assistant_message: ANSWER }, { db, daemonOrigin: "http://127.0.0.1:9" }).then(() => { isOver = true; });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(isOver).toBe(true);
  });

  it("waits like any other when the server refuses the question about passwords", async () => {
    queue();
    stub.named = "We have to look at";
    expect((await dispatch()).outcomes).toMatchObject([{ reason: expect.not.stringContaining("undefined") }]);
    expect(finishedWorkNotes(db)).toEqual([]);
  });

  it("is shown nowhere but in the block", () => {
    note();
    expect(finishedWorkBlock(db, repo)).toContain(NOTE);
    expect(list()).toBe("");
  });
});
