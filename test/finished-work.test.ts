import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import type { RecallDb } from "../src/db/client.js";
import { createActivityEvent } from "../src/models/activity.js";
import { createMemory, queryMemories } from "../src/models/memory.js";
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
import { unconfirmedLabel } from "../src/compiler/context-query.js";
import { installClaudeCodeHooks, uninstallClaudeCodeHooks } from "../src/agents/claude-code.js";
import { freshOwnStore, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";
import { createServer, type Server } from "node:http";
import { eq } from "drizzle-orm";
import { handleHooksRoutes } from "../src/daemon/routes/hooks.js";
import { executeAnswerHook } from "../src/hooks/hook-client.js";
import { handleSessionEndHook } from "../src/cli/hook.js";
import { finishedWorkMemories } from "../src/models/finished-work.js";
import { planDedupeExact } from "../src/maintenance/cleanup-dedupe.js";
import { planPromotions } from "../src/maintenance/promote.js";
import { isSimilarToRejectedFragment } from "../src/capture/correction-rejected.js";
import { auditTrail, memories } from "../src/db/schema.js";
import { pruneMemories } from "../src/pruning/pruner.js";

const ANSWER = "I deployed Recall 1.4.0 to the MacBook and ran the smoke tests. All 12 checks passed.";
/** An hour ago: finished work is shown for 30 days. */
const AT = new Date(Date.now() - 3_600_000).toISOString();
let server: OwnStub | null = null;
let db: RecallDb;

function fresh() { db = freshOwnStore(); }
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

  it("stores a marked candidate, never a user word, and replaces only marked lines", () => {
    const made = apply();
    expect(made.memory_ids).toHaveLength(1);
    const [mem] = queryMemories(db, { repo: "acme/cafe" });
    expect(mem).toMatchObject({ type: "decision", source: "user_correction", status: "candidate", auto_inject: false });
    expect(mem!.capture_context!.finished_work).toEqual({ at: AT, session: "s1" });
    expect(mem!.evidence[0]).toMatchObject({ type: "session_correction", reported_by_agent: true });
    expect(toldLines(db, { repo: "acme/cafe", mode: "all" })).toHaveLength(0);
    expect(unconfirmedLabel(mem!)).toContain("finished work");
    expect(finishedWorkBlock(db, "acme/cafe")!).toContain("Recall 1.4.0 was deployed");
    // A second line replacing it removes the first.
    apply(ANSWER, "Recall 1.4.0 was deployed to the MacBook and checked.", [1], [{ id: made.memory_ids![0]!, text: "Recall 1.4.0 was deployed to the MacBook." }]);
    const all = queryMemories(db, { repo: "acme/cafe" });
    expect(all.filter((m) => m.status !== "rejected")).toHaveLength(1);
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
    expect(queryMemories(db, { repo: "acme/cafe" }).some((m) => m.text === "Recall 1.4.0 was deployed to the MacBook.")).toBe(true);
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
    return queryMemories(db, { repo: "acme/cafe" }).map(({ text }) => text);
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

  it("replaces by id, not by a place read at queue time", () => {
    const a = apply(ANSWER, "First line about the MacBook.").memory_ids![0]!;
    const b = apply(ANSWER, "Second line about the MacBook.").memory_ids![0]!;
    apply(ANSWER, "Third line about the MacBook.");
    apply(ANSWER, "New line about the MacBook.", [2], [{ id: a, text: "First line about the MacBook." }, { id: b, text: "Second line about the MacBook." }]);
    const live = queryMemories(db, { repo: "acme/cafe" }).filter((m) => m.status !== "rejected").map((m) => m.text);
    expect(live).toContain("First line about the MacBook.");
    expect(live).not.toContain("Second line about the MacBook.");
    expect(live).toContain("Third line about the MacBook.");
    expect(live).toContain("New line about the MacBook.");
  });

  it("finds marked lines in SQL past 200 unmarked memories, by alias", () => {
    for (let i = 0; i < 250; i++) {
      createMemory(db, { type: "rule", text: `Rule number ${i} for the cafe.`, scope: "repo", repo: "acme/cafe", source: "user_correction", confidence: 0.9, evidence: [{ type: "session_correction", session: `u${i}`, timestamp: "2027-01-01T09:00:00.000Z", typed: true }] });
    }
    apply();
    expect(finishedWorkMemories(db, { repos: ["acme/cafe"] })).toHaveLength(1);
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

  it("prunes finished work older than 30 days, dry run changes nothing", () => {
    const oldAt = new Date(Date.now() - 40 * 86_400_000).toISOString();
    applyNoteFinishedWork(db, { id: "t", kind: "note_finished_work", status: "claimed", priority: 13, repo: "acme/cafe", target_key: "x", payload: { session_id: "s1", repo: "acme/cafe", agent: "claude-code", at: oldAt, answer: ANSWER }, result: null, failure_reason: null, claimed_by: "t", claimed_at: null, claim_expires_at: null, submitted_at: null, completed_at: null, created_at: oldAt, attempts: 0, max_attempts: 3 } as never, { lines: [{ text: "Recall 1.4.0 was deployed to the MacBook.", quote: "I deployed Recall 1.4.0 to the MacBook", replaces: [] }] });
    const oldId = queryMemories(db, { repo: "acme/cafe" })[0]!.id;
    const dry = pruneMemories(db, { dry_run: true });
    expect(dry.finished_work_rejected).toContain(oldId);
    expect(queryMemories(db, { repo: "acme/cafe" }).find((m) => m.id === oldId)!.status).not.toBe("rejected");
    const done = pruneMemories(db, {});
    expect(done.finished_work_rejected).toContain(oldId);
    expect(queryMemories(db, { repo: "acme/cafe" }).find((m) => m.id === oldId)!.status).toBe("rejected");
    expect(db.select().from(auditTrail).where(eq(auditTrail.memory_id, oldId)).all().some((r) => r.reason === "finished_work_over")).toBe(true);
  });

  it("a rejected finished-work line does not block the user's words", () => {
    const id = createMemory(db, { type: "decision", text: "Recall 1.4.0 was deployed to the MacBook.", scope: "repo", repo: "acme/cafe", source: "user_correction", confidence: 0.35, auto_inject: false, evidence: [{ type: "session_correction", session: "s1", timestamp: AT, reported_by_agent: true }], capture_context: { finished_work: { at: AT, session: "s1" } } });
    db.update(memories).set({ status: "rejected", confidence: 0, dedupe_key: null }).where(eq(memories.id, id)).run();
    db.insert(auditTrail).values({ id: "audit-1", memory_id: id, action: "rejected", actor: "mcp", reason: null, timestamp: new Date().toISOString() }).run();
    expect(isSimilarToRejectedFragment(db, "Recall 1.4.0 was deployed to the MacBook.")).toBe(false);
  });

  it("other makers leave marked memories alone: dedupe and promotion", () => {
    const text = "Recall 1.4.0 was deployed to the MacBook.";
    const [noted] = apply(ANSWER, text).memory_ids!;
    const his = createMemory(db, { type: "decision", text, scope: "repo", repo: "acme/cafe", source: "user_correction", confidence: 0.9, evidence: [{ type: "session_correction", session: "u1", timestamp: "2027-01-01T09:00:00.000Z", typed: true }] });
    expect(his).not.toBe(noted);
    expect(planDedupeExact(db)).toHaveLength(0);
    db.update(memories).set({ repetition_count: 2 }).where(eq(memories.repo, "acme/cafe")).run();
    expect(planPromotions(db, { fragmentReasons: () => [] }).map(({ memory_id }) => memory_id)).not.toContain(noted);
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
