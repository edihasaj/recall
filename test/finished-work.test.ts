import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import type { RecallDb } from "../src/db/client.js";
import { createActivityEvent } from "../src/models/activity.js";
import { createMemory } from "../src/models/memory.js";
import { handleSessionListHook, handleSessionStartHook } from "../src/cli/hook.js";
import { noteFinishedWorkFromAnswer } from "../src/hooks/answer-hook.js";
import { lastAnswerIn } from "../src/hooks/last-answer.js";
import { blankSecrets } from "../src/maintenance/secret-check.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import {
  applyNoteFinishedWork, keptFinishedWorkLines, truncateFinishedWorkAnswer,
} from "../src/maintenance/finished-work.js";
import { enqueueNoteFinishedWork, listTasks, peekTasks } from "../src/maintenance/tasks.js";
import { memoryMaintenanceTasks } from "../src/db/schema.js";
import { toldLines } from "../src/compiler/session-list.js";
import { finishedWorkBlock } from "../src/compiler/finished-work.js";
import { installClaudeCodeHooks, uninstallClaudeCodeHooks } from "../src/agents/claude-code.js";
import { freshOwnStore, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";
import { createServer, type Server } from "node:http";
import { eq } from "drizzle-orm";
import { handleHooksRoutes } from "../src/daemon/routes/hooks.js";
import { executeAnswerHook } from "../src/hooks/hook-client.js";
import { handleSessionEndHook } from "../src/cli/hook.js";
import { finishedWorkNotes } from "../src/models/finished-work.js";
import { finishedWork, memories } from "../src/db/schema.js";
import { pruneMemories } from "../src/pruning/pruner.js";

const ANSWER = "I deployed Recall 1.4.0 to the MacBook and ran the smoke tests. All 12 checks passed.";
/** An hour ago: finished work is shown for 30 days. */
const AT = new Date(Date.now() - 3_600_000).toISOString();
let server: OwnStub | null = null;
let db: RecallDb;

function fresh() { db = freshOwnStore(); }
/** The notes that stand there, the oldest first. */
const texts = (): string[] => finishedWorkNotes(db).reverse().map(({ text }) => text);
function typed(session_id: string, skipped?: string) {
  createActivityEvent(db, {
    session_id, source: "hook", event_type: "session_event", repo: "acme/cafe",
    request: { name: "prompt_submitted", typed: true },
    result: skipped ? { capture_skipped: skipped } : {},
  });
}
function apply(answer = ANSWER, text = "Recall 1.4.0 was deployed to the MacBook.", replaces: number[] = [], prior: Array<{ id: string; text: string }> = []) {
  return applyNoteFinishedWork(db, {
    id: "task-1", kind: "note_finished_work", status: "claimed", priority: 13, repo: "acme/cafe",
    target_key: "note_finished_work:x", payload: { session_id: "s1", repo: "acme/cafe", agent: "claude-code", at: AT, answer, prior },
    result: null, failure_reason: null, claimed_by: "test", claimed_at: null, claim_expires_at: null,
    submitted_at: null, completed_at: null, created_at: AT, attempts: 0, max_attempts: 3,
  } as never, { lines: [{ text, quote: "I deployed Recall 1.4.0 to the MacBook", replaces }] });
}

beforeEach(() => {
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", undefined);
  vi.stubEnv("PATH", "/nonexistent");
  delete process.env.RECALL_FINISHED_WORK;
  clearKeychainReadCache();
  fresh();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  if (server) await server.close();
  server = null;
  delete process.env.RECALL_OWN_LLM_URL;
  delete process.env.RECALL_OWN_LLM_MODEL;
});

describe("finished work", () => {
  it("keeps the custom length of lastAnswerIn and keeps 1,500 by default", () => {
    const file = join(mkdtempSync(join(tmpdir(), "fw-")), "s.jsonl");
    writeFileSync(file, `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `${"a".repeat(5000)} end` }] } })}\n`);
    expect(lastAnswerIn(file)!.length).toBe(1500);
    expect(lastAnswerIn(file, false, 20000)!.length).toBe(5004);
  });

  it("truncates a long answer to first 3,000 and last part within 8,000", () => {
    const answer = `${"a".repeat(3000)}MIDDLE${"b".repeat(9000)}`;
    const cut = truncateFinishedWorkAnswer(answer);
    expect(cut.length).toBeLessThanOrEqual(8000);
    expect(cut.startsWith("aaa")).toBe(true);
    expect(cut.endsWith("bbb")).toBe(true);
    expect(cut).not.toContain("MIDDLE");
  });

  it("queues once per session and answer, for the own model only", () => {
    const payload = { session_id: "s1", repo: "acme/cafe", agent: "claude-code", at: AT, answer: ANSWER };
    expect(enqueueNoteFinishedWork(db, payload)).toBeTruthy();
    expect(enqueueNoteFinishedWork(db, payload)).toBeNull();
    expect(listTasks(db, { kinds: ["note_finished_work"] })[0]!.payload.queued_for).toBe("own");
    expect(listTasks(db, { kinds: ["note_finished_work"] })[0]!.payload.answer).toBe(ANSWER);
  });

  it("drops lines whose quote, digit token, length or secret fails", () => {
    const good = { text: "Recall 1.4.0 was deployed to the MacBook.", quote: "I deployed Recall 1.4.0 to the MacBook", replaces: [] };
    expect(keptFinishedWorkLines({ lines: [good] }, ANSWER)).toHaveLength(1);
    expect(keptFinishedWorkLines({ lines: [{ ...good, quote: "I released it yesterday" }] }, ANSWER)).toHaveLength(0);
    expect(keptFinishedWorkLines({ lines: [{ ...good, text: "Recall 9.9.9 was deployed to the MacBook." }] }, ANSWER)).toHaveLength(0);
    expect(keptFinishedWorkLines({ lines: [{ text: "Merged the fix in pull request #118.", quote: "I merged the fix in pull request #118 and deployed it", replaces: [] }] }, "I merged the fix in pull request #118 and deployed it.")).toHaveLength(1);
    expect(keptFinishedWorkLines({ lines: [{ ...good, text: "x".repeat(301) }] }, ANSWER)).toHaveLength(0);
    expect(keptFinishedWorkLines({ lines: [{ ...good, text: "The token sk-abcdefghijklmnopqrstuvwxyz123456 was deployed." }] }, ANSWER)).toHaveLength(0);
  });

  it("keeps a note in a table of its own, and a later one takes its place", () => {
    apply();
    const [note] = finishedWorkNotes(db);
    expect(note).toMatchObject({
      text: "Recall 1.4.0 was deployed to the MacBook.", quote: "I deployed Recall 1.4.0 to the MacBook",
      repo: "acme/cafe", agent: "claude-code", session: "s1", at: AT, removed_at: null, external_id: null,
    });
    // Nothing that searches, confirms, merges or sends the lines of the user can find it.
    expect(db.select().from(memories).all()).toEqual([]);
    expect(toldLines(db, { repo: "acme/cafe", mode: "all" })).toHaveLength(0);
    expect(finishedWorkBlock(db, "acme/cafe")!).toContain("Recall 1.4.0 was deployed");
    apply(ANSWER, "Recall 1.4.0 was deployed to the MacBook and checked.", [1], [{ id: note!.id, text: note!.text }]);
    expect(texts()).toEqual(["Recall 1.4.0 was deployed to the MacBook and checked."]);
    // The row stays, so that other devices learn of it.
    expect(db.select().from(finishedWork).all().find(({ id }) => id === note!.id)!.removed_at).toBeTruthy();
  });

  it("queues only with a typed prompt, a long answer and the own model", async () => {
    server = await startOwnStub();
    useOwnEnv(server.url);
    noteFinishedWorkFromAnswer(db, { session_id: "s1", agent: "claude-code", last_assistant_message: ANSWER });
    expect(peekTasks(db, { kinds: ["note_finished_work"] })).toHaveLength(0);
    typed("s1", "automated");
    noteFinishedWorkFromAnswer(db, { session_id: "s1", agent: "claude-code", last_assistant_message: ANSWER });
    expect(peekTasks(db, { kinds: ["note_finished_work"] })).toHaveLength(0);
    typed("s1");
    noteFinishedWorkFromAnswer(db, { session_id: "s1", agent: "claude-code", last_assistant_message: ANSWER });
    expect(peekTasks(db, { kinds: ["note_finished_work"] })).toHaveLength(1);
    noteFinishedWorkFromAnswer(db, { session_id: "s1", agent: "claude-code", last_assistant_message: "short" });
    expect(peekTasks(db, { kinds: ["note_finished_work"] })).toHaveLength(1);
    delete process.env.RECALL_OWN_LLM_URL;
    clearKeychainReadCache();
    noteFinishedWorkFromAnswer(db, { session_id: "s2", agent: "claude-code", last_assistant_message: ANSWER });
    expect(peekTasks(db, { kinds: ["note_finished_work"] })).toHaveLength(1);
  });

  it("stores no answer on a computer whose background service leaves this work out", async () => {
    server = await startOwnStub();
    useOwnEnv(server.url);
    typed("s1");
    const end = () => noteFinishedWorkFromAnswer(db, { session_id: "s1", agent: "claude-code", last_assistant_message: ANSWER });
    vi.stubEnv("RECALL_DISPATCHER_KINDS", "extract_rules_from_prompt");
    end();
    expect(peekTasks(db, { kinds: ["note_finished_work"] })).toHaveLength(0);
    vi.stubEnv("RECALL_DISPATCHER_KINDS", "extract_rules_from_prompt,note_finished_work");
    end();
    expect(peekTasks(db, { kinds: ["note_finished_work"] })).toHaveLength(1);
  });

  it("gives the block as its own part, and as part one when the list is empty", async () => {
    createMemory(db, {
      type: "rule", text: "Always use pnpm.", scope: "repo", repo: "acme/cafe", source: "user_correction",
      confidence: 0.9, evidence: [{ type: "session_correction", session: "u1", timestamp: "2027-01-01T09:00:00.000Z", typed: true }],
    });
    apply();
    expect((await handleSessionListHook({ session_id: "s2", agent: "claude-code", repo: "acme/cafe", part: 2 }, { db })).text).toContain("Finished lately");
    const empty = freshOwnStore();
    applyNoteFinishedWork(empty, { id: "t", kind: "note_finished_work", status: "claimed", priority: 13, repo: "acme/cafe", target_key: "x", payload: { session_id: "s1", repo: "acme/cafe", agent: "claude-code", at: AT, answer: ANSWER }, result: null, failure_reason: null, claimed_by: "t", claimed_at: null, claim_expires_at: null, submitted_at: null, completed_at: null, created_at: AT, attempts: 0, max_attempts: 3 } as never, { lines: [{ text: "Recall 1.4.0 was deployed to the MacBook.", quote: "I deployed Recall 1.4.0 to the MacBook", replaces: [] }] });
    expect((await handleSessionStartHook({ session_id: "s2", agent: "claude-code", repo: "acme/cafe" }, { db: empty })).injection?.text).toContain("Finished lately");
  });

  it("installs and removes the Claude Stop answer hook", () => {
    const path = join(mkdtempSync(join(tmpdir(), "fw-claude-")), "settings.json");
    installClaudeCodeHooks({ configPath: path, cliPath: "/bin/recall", nodePath: "/bin/node" });
    expect(readFileSync(path, "utf8")).toContain("hook answer --agent claude-code --claude-code-stdin");
    expect(JSON.parse(readFileSync(path, "utf8")).hooks.Stop).toBeTruthy();
    uninstallClaudeCodeHooks({ configPath: path });
    expect(readFileSync(path, "utf8")).not.toContain("hook answer");
  });

  it("blanks secrets in a finished-work answer before the own model reads it", async () => {
    enqueueNoteFinishedWork(db, { session_id: "s1", repo: "acme/cafe", agent: "claude-code", at: AT, answer: "I deployed Recall 1.4.0 to the MacBook, the ipad unlocks with 140592 and tests passed" });
    const [task] = listTasks(db, { kinds: ["note_finished_work"] });
    const blanked = await blankSecrets(db, task!, async () => ({ secrets: ["140592"] }));
    expect(blanked!.payload.answer).toContain("[REDACTED]");
    expect(String(blanked!.payload.answer)).not.toContain("140592");
  });

  it("runs end to end: Stop queues, dispatcher notes, session start shows it, answer leaves the task", async () => {
    server = await startOwnStub();
    useOwnEnv(server.url);
    server.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify({ lines: [{ text: "Recall 1.4.0 was deployed to the MacBook.", quote: "I deployed Recall 1.4.0 to the MacBook", replaces: [] }] }) } }] } }));
    typed("s1");
    noteFinishedWorkFromAnswer(db, { session_id: "s1", agent: "claude-code", repo: "acme/cafe", last_assistant_message: ANSWER });
    expect(peekTasks(db, { kinds: ["note_finished_work"] })).toHaveLength(1);
    const report = await dispatchPendingTasks(db, { provider: "own", maxTasks: 5 });
    expect(report.applied).toBe(1);
    expect(texts()).toEqual(["Recall 1.4.0 was deployed to the MacBook."]);
    const [task] = listTasks(db, { kinds: ["note_finished_work"] });
    expect(task!.status).toBe("completed");
    expect("answer" in task!.payload).toBe(false);
    expect((await handleSessionStartHook({ session_id: "s2", agent: "claude-code", repo: "acme/cafe" }, { db })).injection?.text).toContain("Finished lately");
    expect(db.select().from(memoryMaintenanceTasks).all().some((row) => JSON.stringify(row.payload).includes(ANSWER))).toBe(false);
  });

  const two = { lines: [
    { text: "Recall 1.4.0 was deployed to the MacBook.", quote: "I deployed Recall 1.4.0 to the MacBook", replaces: [] },
    { text: "All 12 checks passed.", quote: "All 12 checks passed.", replaces: [] },
  ] };
  async function notes(verdicts: unknown): Promise<string[]> {
    server = await startOwnStub();
    useOwnEnv(server.url);
    server.finished = verdicts;
    server.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify(two) } }] } }));
    typed("s1");
    noteFinishedWorkFromAnswer(db, { session_id: "s1", agent: "claude-code", repo: "acme/cafe", last_assistant_message: ANSWER });
    await dispatchPendingTasks(db, { provider: "own", maxTasks: 5 });
    expect(listTasks(db, { kinds: ["note_finished_work"] })[0]!.status).toBe("completed");
    return texts();
  }

  it.each(["open", "other", "empty"])("keeps the note that the answer calls finished, and not the one that is '%s'", async (verdict) => {
    expect(await notes({ notes: [{ note: 1, says: "I deployed Recall", verdict: "done" }, { note: 2, says: "All 12", verdict }] })).toEqual([two.lines[0]!.text]);
    const asked = JSON.stringify(server!.aboutFinished[0]!.body);
    for (const shown of [ANSWER, `1. ${two.lines[0]!.text}`, `2. ${two.lines[1]!.text}`]) expect(asked).toContain(shown);
  });

  it.each([["nothing", {}], ["no list", { notes: "done" }], ["notes that are none", { notes: [null, 3, { note: 9, verdict: "done" }] }], ["an answer that was cut off", "We have to look at"]])(
    "keeps no note when the model says %s about it", async (_, verdicts) => {
      expect(await notes(verdicts)).toEqual([]);
    });

  it("hands the answer to the service over POST /hook/answer, and 400s without a session", async () => {
    server = await startOwnStub();
    useOwnEnv(server.url);
    typed("s1");
    const seen: string[] = [];
    const svc: Server = createServer((req, res) => void handleHooksRoutes({ req, res, db, method: req.method!, path: req.url! } as never));
    await new Promise<void>((r) => svc.listen(0, "127.0.0.1", r));
    const port = (svc.address() as { port: number }).port;
    try {
      await executeAnswerHook({ session_id: "s1", agent: "claude-code", repo: "acme/cafe", last_assistant_message: ANSWER }, { daemonOrigin: `http://127.0.0.1:${port}` });
      expect(listTasks(db, { kinds: ["note_finished_work"] })).toHaveLength(1);
      const noSession = await fetch(`http://127.0.0.1:${port}/hook/answer`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      expect(noSession.status).toBe(400);
      // An older service answers 404: nothing is queued locally.
      await executeAnswerHook({ session_id: "s1", agent: "claude-code", last_assistant_message: ANSWER }, { daemonOrigin: `http://127.0.0.1:${port}`, daemonTimeoutMs: 500 });
      expect(listTasks(db, { kinds: ["note_finished_work"] })).toHaveLength(1);
      void seen;
    } finally { svc.close(); }
  });

  it("does nothing on 404 from the service instead of falling back locally", async () => {
    server = await startOwnStub();
    useOwnEnv(server.url);
    typed("s1");
    const svc: Server = createServer((_req, res) => { res.statusCode = 404; res.end("{}"); });
    await new Promise<void>((r) => svc.listen(0, "127.0.0.1", r));
    try {
      await executeAnswerHook({ session_id: "s1", agent: "claude-code", last_assistant_message: ANSWER }, { daemonOrigin: `http://127.0.0.1:${(svc.address() as { port: number }).port}` });
      expect(listTasks(db, { kinds: ["note_finished_work"] })).toHaveLength(0);
    } finally { svc.close(); }
  });

  it("wakes the dispatcher when a task is queued", async () => {
    server = await startOwnStub();
    useOwnEnv(server.url);
    typed("s1");
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: unknown) => { calls.push(String(url)); return new Response("{}"); });
    noteFinishedWorkFromAnswer(db, { session_id: "s1", agent: "claude-code", last_assistant_message: ANSWER });
    expect(calls.some((url) => url.includes("/dispatch/wake"))).toBe(true);
  });

  it("replaces by id, not by a place read at queue time, and nothing of another session", () => {
    const ids = ["First line about the MacBook.", "Second line about the MacBook."].map((text) => { apply(ANSWER, text); return finishedWorkNotes(db)[0]!.id; });
    apply(ANSWER, "Third line about the MacBook.");
    db.update(finishedWork).set({ session: "s9" }).where(eq(finishedWork.id, ids[0]!)).run();
    apply(ANSWER, "New line about the MacBook.", [1, 2], ids.map((id) => ({ id, text: "" })));
    expect(texts()).toEqual(["First line about the MacBook.", "Third line about the MacBook.", "New line about the MacBook."]);
  });

  it("finds the project under its short name, too", () => {
    apply();
    expect(finishedWorkBlock(db, "cafe")).toContain("Recall 1.4.0 was deployed");
  });

  it("shows in a project what an agent finished for it in another folder, and nothing else of that folder", () => {
    apply();
    for (const text of ["The billing page of acme/menu is live.", "The menu project has its own domain now.", "The price list is sent to the printer."]) apply(ANSWER, text);
    const block = finishedWorkBlock(db, "acme/menu")!;
    for (const shown of ["The billing page", "The menu project"]) expect(block).toContain(shown);
    for (const other of ["Recall 1.4.0", "The price list"]) expect(block).not.toContain(other);
    expect(finishedWorkBlock(db, null)!).toContain("The price list is sent to the printer. (from a session in acme/cafe)");
    expect(finishedWorkBlock(db, "other/shop")).toBeNull();
  });

  it("is deleted after 30 days, and a dry run changes nothing", () => {
    apply();
    const { id } = finishedWorkNotes(db)[0]!;
    const atDay = (days: number) => db.update(finishedWork).set({ at: new Date(Date.now() - days * 86_400_000).toISOString() }).run();
    atDay(29);
    expect(pruneMemories(db).finished_work_deleted).toEqual([]);
    atDay(31);
    expect(pruneMemories(db, { dry_run: true })).toMatchObject({ finished_work_deleted: [id], total: 1 });
    expect(db.select().from(finishedWork).all()).toHaveLength(1);
    expect(pruneMemories(db).finished_work_deleted).toEqual([id]);
    expect(db.select().from(finishedWork).all()).toEqual([]);
  });

  it("handleSessionEndHook notes only with a last assistant turn, never from a transcript", async () => {
    server = await startOwnStub();
    useOwnEnv(server.url);
    typed("s1");
    const dir = mkdtempSync(join(tmpdir(), "fw-end-"));
    const transcript = join(dir, "s.jsonl");
    writeFileSync(transcript, `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: ANSWER }] } })}\n`);
    await handleSessionEndHook({ session_id: "s1", agent: "claude-code", repo: "acme/cafe" }, { db });
    expect(listTasks(db, { kinds: ["note_finished_work"] })).toHaveLength(0);
    await handleSessionEndHook({ session_id: "s1", agent: "claude-code", repo: "acme/cafe", last_assistant_turn: ANSWER }, { db });
    expect(listTasks(db, { kinds: ["note_finished_work"] })).toHaveLength(1);
  });
});
