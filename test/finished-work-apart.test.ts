import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processCorrection } from "../src/capture/correction.js";
import { buildSessionList } from "../src/compiler/session-list.js";
import { finishedWorkBlock } from "../src/compiler/finished-work.js";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { noteFinishedWorkFromAnswer } from "../src/hooks/answer-hook.js";
import { executeAnswerHook } from "../src/hooks/hook-client.js";
import { handlePromptHook, handleSessionStartHook } from "../src/cli/hook.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { applyNoteFinishedWork } from "../src/maintenance/finished-work.js";
import { enqueueNoteFinishedWork, listTasks, produceNoteMemoryTasks } from "../src/maintenance/tasks.js";
import { confirmMemory, getMemory, queryMemories } from "../src/models/memory.js";
import { pruneMemories } from "../src/pruning/pruner.js";
import { forgetNamed } from "../src/security/named-secrets.js";
import { bumpSyncVersion, pushMemories } from "../src/sync/client.js";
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

/** A note of finished work, as the applier stores it. */
function note(text = NOTE, where = repo, at = AN_HOUR_AGO): string | undefined {
  const payload = { session_id: "s1", repo: where, agent: "claude-code", at, answer: text, prior: [] };
  return applyNoteFinishedWork(db, { id: "t", kind: "note_finished_work", repo: where, payload, created_at: at } as never, { lines: [{ text, quote: text, replaces: [] }] }).memory_ids![0];
}
const list = (): string => buildSessionList(db, { repo }).parts.map(({ text }) => text).join("\n");
const says = (json: unknown) => stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify(json) } }] } }));
const types = (text: string, over: object = {}) => handlePromptHook({ text, repo, session_id: "s1", agent: "claude-code", typed: true, ...over }, { db });
const dispatch = () => dispatchPendingTasks(db, { provider: "own", maxTasks: 5 });

describe("what the user says himself", () => {
  it("is a line of his own, also in the very words of a note, and stays when the note goes", async () => {
    const noted = note()!;
    says({ rules: [{ text: NOTE, type: "decision", scope: "repo", confidence: 0.9, durability: "durable", durability_evidence: "the price list is online" }] });
    await types("the price list of our cafe is online now, by the way, and it stays there");
    await dispatch();
    const his = queryMemories(db, { repo }).find(({ id }) => id !== noted)!;
    expect(his.evidence[0]).toMatchObject({ typed: true });
    expect(list()).toContain(NOTE);
    expect(getMemory(db, noted)!.evidence).toHaveLength(1);
    vi.useFakeTimers({ toFake: ["Date"], now: IN_40_DAYS });
    expect(pruneMemories(db).finished_work_rejected).toEqual([noted]);
    expect([getMemory(db, noted)!.status, getMemory(db, his.id)!.status]).toEqual(["rejected", "candidate"]);
    expect(list()).toContain(NOTE);
  });

  it("is a line of his own without a model, too", async () => {
    const noted = note()!;
    clearOwnEnv();
    const { ids } = await processCorrection(db, NOTE, { sessionId: "s2", repo, force_semantic_capture: true });
    expect(ids).toEqual([expect.not.stringMatching(noted)]);
    expect(getMemory(db, noted)!.evidence).toHaveLength(1);
    expect(list()).toContain(NOTE);
  });

  it("is no yes to a note: it becomes no rule", () => {
    const noted = note()!;
    expect(confirmMemory(db, noted)).toBe(false);
    expect(getMemory(db, noted)).toMatchObject({ status: "candidate", auto_inject: false });
    expect(list()).toBe("");
  });

  it("needs the reminder in a session, and a note alone does not", async () => {
    note();
    expect((await handleSessionStartHook({ session_id: "s2", agent: "claude-code", repo }, { db })).injection!.text).toContain(NOTE);
    expect((await types("what is left to do here?", { session_id: "s2" })).injection).toBeUndefined();
  });
});

describe("a note", () => {
  it("stands there once, whoever finishes the same thing again", () => {
    note();
    expect(note()).toBeUndefined();
    expect(queryMemories(db, { repo })).toHaveLength(1);
    // The same key as a line of the user would make one entry of both, here and on his other computers.
    expect(db.$client.prepare("select count(*) as n from memories where dedupe_key is not null").get()).toEqual({ n: 0 });
  });

  it("goes after 30 days only in the project that is cleaned up", () => {
    const long_ago = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const [here, there] = [note(NOTE, repo, long_ago), note(NOTE, "acme/other", long_ago)];
    expect(pruneMemories(db, { repo }).finished_work_rejected).toEqual([here]);
    expect(getMemory(db, there!)!.status).toBe("candidate");
  });

  it("goes to no paid model and to no team", async () => {
    bumpSyncVersion(db, note()!);
    expect(produceNoteMemoryTasks(db, { max_per_kind: 10 })).toBe(0);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await pushMemories(db, { remote_url: "https://sync.example.com", api_key: "k", team_id: "t", auto_sync: false, sync_interval_seconds: 300 })).toMatchObject({ pushed: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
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
    expect(queryMemories(db, { repo })).toEqual([]);
  });

  it("is shown nowhere but in the block", () => {
    note();
    expect(finishedWorkBlock(db, repo)).toContain(NOTE);
    expect(list()).toBe("");
  });
});
