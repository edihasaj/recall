import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { memoryMaintenanceTasks } from "../src/db/schema.js";
import { handlePromptHook } from "../src/hooks/hook-handlers.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { listTasks } from "../src/maintenance/tasks.js";
import { createMemory, queryMemories } from "../src/models/memory.js";
import { clearOwnEnv, freshOwnStore, startOwnStub, useOwnEnv, type OwnStub, type StubRequest } from "./helpers/own-server.js";

// After "It should always be on top, I think. Shall I print them now?" a yes prints them, and says nothing about the top.

const repo = "acme/shop";
let stub: OwnStub;
let db: RecallDb;
let dir: string;
let files = 0;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "recall-his-decision-"));
  stub = await startOwnStub();
  useOwnEnv(stub.url);
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", undefined);
  // Not the Keychain of the person who runs the tests.
  vi.stubEnv("PATH", "/nonexistent");
  clearKeychainReadCache();
  db = freshOwnStore();
});
afterEach(async () => {
  closeDb();
  await stub.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  clearOwnEnv();
  clearKeychainReadCache();
  rmSync(dir, { recursive: true, force: true });
});

/** A session of Claude Code in which the agent wrote this last. */
function session(said: string): string {
  const file = join(dir, `session-${files += 1}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: said }] } })}\n`);
  return file;
}
const type = (text: string, transcript_path?: string) =>
  handlePromptHook({ text, transcript_path, repo, session_id: "today", agent: "claude-code", typed: true }, { db });
const dispatch = () => dispatchPendingTasks(db, { provider: "own" });
const texts = () => queryMemories(db, { repo }).map(({ text }) => text);
/** A model that finds these rules. */
function finds(...rules: object[]): void {
  const found = rules.map((rule) => ({ type: "decision", scope: "repo", confidence: 0.9, durability: "durable", ...rule }));
  stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules: found }) } }] } }));
}
/** He has said this on another day. */
const older = (text: string) => createMemory(db, {
  type: "decision", text, scope: "repo", repo, source: "user_correction", confidence: 0.5, dedupe: false,
  evidence: [{ type: "session_correction", session: "day-1", timestamp: new Date(Date.now() - 86_400_000).toISOString(), context: text, typed: true }],
});

describe("the question whether he has decided it", () => {
  const AT_WORK = "The order number should always be on top, I think. Shall I print the invoices now?";
  const [top, paper] = [{ text: "The order number is on top.", durability_evidence: "yes" }, { text: "Invoices are printed.", durability_evidence: "yes" }];

  it("comes after an answer of a few words, and leaves out what he did not decide", async () => {
    finds(top, paper, { text: "Today is a good day.", durability: "ephemeral", durability_evidence: "yes" });
    stub.decided = { question: "Shall I print the invoices now?", decided: [false, true] };
    await type("yes", session(AT_WORK));
    await dispatch();
    expect(texts()).toEqual(["Invoices are printed."]);
    const [system, user] = stub.aboutDecisions[0]!.body.messages as Array<{ content: string }>;
    expect(system!.content).toContain("What the agent thinks, proposes, has done or will do beside that question is no decision of his");
    // As a changed line reads.
    expect(system!.content).toContain("A note that ends with 'now, no longer …' says what holds from now on");
    expect(user!.content).toContain(`WHAT THE AGENT WROTE:\n${JSON.stringify(AT_WORK)}\n\nHIS ANSWER:\n"yes"\n\nTHE NEW NOTES:\n1. The order number is on top.\n2. Invoices are printed.\n\nReturn JSON`);
  });

  it("lets nothing in when its answer is of no use", async () => {
    finds(top);
    for (const [place, decided] of [{}, { decided: "yes" }, { decided: [1] }, { decided: ["true"] }, { decided: [] }, null].entries()) {
      stub.decided = decided;
      await type("yes", session(`${AT_WORK} ${place}?`));
      await dispatch();
    }
    expect(stub.aboutDecisions).toHaveLength(6);
    expect(texts()).toEqual([]);
  });

  it("is asked again later when nobody answers it, so that what he decided is not lost", async () => {
    const answers = (status: number) => stub.respond(({ body }) => (JSON.stringify(body).includes("You check the notebook")
      ? { status, json: { error: "too long" } }
      : { status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules: [{ type: "decision", scope: "repo", confidence: 0.9, ...top }] }) } }] } }));
    answers(400);
    for (const [asked, decided] of [["Shall it?", {}], ["Shall it be so?", null]] as const) {
      stub.decided = decided;
      await type("yes", session(`The order number could always be on top. ${asked}`));
      await dispatch();
    }
    expect([texts(), listTasks(db, { status: "pending" }).map(({ attempts }) => attempts)]).toEqual([[], [1, 1]]);
    stub.decided = { decided: [true] };
    db.update(memoryMaintenanceTasks).set({ not_before: null }).run();
    await dispatch();
    expect([texts(), listTasks(db, { status: "pending" })]).toEqual([["The order number is on top."], []]);
  });

  it("holds for a line that changes as well", async () => {
    older("The gym opens at 8.");
    stub.changed = { changed: [{ note: 1, words: "yes", now: "The gym opens at 9 now, no longer at 8." }] };
    stub.decided = { decided: [false] };
    await type("yes", session("Others open the gym at 9. Shall I print the sign of the gym now?"));
    await dispatch();
    expect(texts()).toEqual(["The gym opens at 8."]);
  });

  it("does not come when his message speaks for itself, when nothing was found, or without the agent", async () => {
    stub.decided = { decided: [false] };
    await type("yes", session(AT_WORK));
    await dispatch();
    finds({ text: "The exporter does not run on elm.", durability_evidence: "not on elm" });
    await type("not on elm, keep that one clean", session("The exporter is written. Shall it run on elm, next to the database, or on ash?"));
    await dispatch();
    finds({ text: "Use pnpm.", durability_evidence: "pnpm" });
    await type("use pnpm!");
    await dispatch();
    expect(stub.aboutDecisions).toEqual([]);
    expect(texts().sort()).toEqual(["The exporter does not run on elm.", "Use pnpm."]);
    stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: '{"rules":[]}' } }] } }));
    await type("yes please do", session(`${AT_WORK} Yes or no?`));
    await dispatch();
    // Nor is a message read once more for that: one question for each of the four, and a second look at the first and the last.
    expect([stub.requests.length, stub.secondLooks.length]).toEqual([4, 2]);
  });
});

describe("a line that he did not decide by his short answer", () => {
  const isAlone = ({ body }: StubRequest) => !JSON.stringify(body).includes("WHAT THE AGENT WROTE BEFORE IT");
  const readAlone = () => stub.requests.filter(isAlone);
  /** What the model finds in a message with the agent's text before it, and what in the message alone. It goes by these words. */
  const reads = (durability_evidence: string, together: string[], alone: string[], durability = "durable") => stub.respond((request) => {
    const rules = (isAlone(request) ? alone : together).map((text) => ({
      type: "decision", scope: "repo", confidence: 0.9, durability: isAlone(request) ? durability : "durable", text, durability_evidence,
    }));
    return { status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules }) } }] } };
  });
  beforeEach(() => { stub.decided = { decided: [false, false] }; });

  it("gives way to what his message says by itself", async () => {
    reads("never force-push", ["Never force-push the gallery branch."], ["Never force-push."]);
    await type("never force-push!", session("The gallery branch is rebased. Shall I open the pull request now?"));
    await dispatch();
    expect(texts()).toEqual(["Never force-push."]);
    expect(readAlone()).toHaveLength(1);
    expect(JSON.stringify(readAlone())).toContain("never force-push!");
    expect(JSON.stringify(readAlone())).not.toContain("pull request");
    // A sentence without the agent's is seldom made of the same words.
    reads("english commits only", ["Write all commit messages in English only."], ["Use English for commit messages."]);
    await type("english commits only", session("Dark mode is a must, I think. Shall I fix the footer first?"));
    await dispatch();
    expect(texts()).toContain("Use English for commit messages.");
  });

  it("is only left out when his message says nothing by itself that lasts", async () => {
    const asked = session("It is rebased. Shall I open the pull request now?");
    reads("after lunch", ["Pull requests are opened after lunch."], []);
    await type("yes, after lunch", asked);
    await dispatch();
    reads("before lunch", ["Pull requests are opened before lunch."], ["Lunch comes before that."], "ephemeral");
    await type("ok, before lunch", asked);
    await dispatch();
    expect([texts(), readAlone().length]).toEqual([[], 2]);
    // A mere yes is not even read alone, nor is anything else that short.
    for (const message of ["yes", "go slow"]) {
      reads(message, ["Pull requests go slow."], ["Go slow."]);
      await type(message, asked);
      await dispatch();
    }
    expect([texts(), readAlone().length]).toEqual([[], 2]);
  });

  it("is only left out, too, when he picks what the agent has named", async () => {
    older("The gym opens at 8.");
    const picks = [
      ["Shall I write these release notes in English or in German?", "english release notes", "Release notes are in English."],
      ["Shall I run this one test on staging or on production?", "yes, use staging", "Use staging."],
      ["Shall I book the gym at 9 today?", "gym 9 now", "The gym is at 9."],
    ] as const;
    stub.changed = { changed: [{ note: 1, words: "gym 9 now", now: "The gym opens at 9 now, no longer at 8." }] };
    for (const [question, message, rule] of picks) {
      reads(message, [rule], [rule]);
      await type(message, session(question));
      await dispatch();
    }
    expect([texts(), readAlone()]).toEqual([["The gym opens at 8."], []]);
    // "Never" and "from now on" are no part of a pick, whatever the agent has named.
    for (const [message, rule] of [["Never use staging", "Never use staging."], ["production from now", "Use production."]] as const) {
      reads(message, [`${rule.slice(0, -1)} for the tests.`], [rule]);
      await type(message, session("Shall I run this one test on staging or on production?"));
      await dispatch();
    }
    expect(texts().sort()).toEqual(["Never use staging.", "The gym opens at 8.", "Use production."]);
    // What it wrote long before its question does not count.
    reads("squash the merges", ["Squash the merges of the gallery."], ["Squash the merges."]);
    await type("squash the merges", session(`I squash the merges. ${"The invoices have a new head now. ".repeat(15)}Shall I open the pull request?`));
    await dispatch();
    expect(texts()).toContain("Squash the merges.");
  });

  it("brings in no sentence of the agent, whatever his message says by itself", async () => {
    reads("gym 9 now", ["The gym is closed on Sundays.", "The gym opens at 9 on all days."], ["The gym is at 9."]);
    await type("gym 9 now", session("The gym is closed on Sundays, I think. Shall I update the sign?"));
    await dispatch();
    expect(texts()).toEqual(["The gym is at 9."]);
    // Read alone it is a rule. Next to the question it is none, and no line speaks of it.
    for (const [message, alone] of [["use staging", "Use staging."], ["staging reports", "Reports are on staging."], ["no tables, ever", "Never do it."]] as const) {
      reads(message, ["Reports are always sent as PDF."], [alone]);
      await type(message, session("Reports should always go out as PDF, I think. Where shall I run this one test?"));
      await dispatch();
    }
    expect(texts()).toEqual(["The gym is at 9."]);
    expect(readAlone()).toHaveLength(4);
  });

  it("does not take the place of one that he did decide", async () => {
    const asked = session("Backups should be encrypted from now on, I think. Shall they?");
    stub.decided = { decided: [true, false] };
    reads("yes, never rebase", ["Backups are encrypted from now on.", "Never rebase the gallery branch."], ["Never rebase."]);
    await type("yes, never rebase", asked);
    await dispatch();
    expect(texts().sort()).toEqual(["Backups are encrypted from now on.", "Never rebase."]);
    // Nor does the same come in twice.
    reads("ok, never squash", ["Never squash on main.", "Never squash or merge on Fridays."], ["Never squash."]);
    await type("ok, never squash", asked);
    await dispatch();
    expect(texts()).toHaveLength(3);
    expect(texts()).toContain("Never squash on main.");
    // And what he decided is not read once more.
    stub.decided = { decided: [true] };
    reads("squash always", ["Always squash pull requests."], ["Always squash."]);
    await type("squash always", asked);
    await dispatch();
    expect(texts()).toContain("Always squash pull requests.");
    expect(readAlone()).toHaveLength(2);
  });

  it("takes none with it that he did decide when his message alone brings no answer", async () => {
    stub.decided = { decided: [true, false] };
    stub.respond((request) => ({ status: 200, json: { choices: [{ message: { content: isAlone(request) ? "We have to look at it" : JSON.stringify({ rules:
      ["Backups are encrypted from now on.", "Never rebase the gallery branch."].map((text) => ({ type: "decision", scope: "repo", confidence: 0.9, text, durability_evidence: "yes, never rebase" })) }) } }] } }));
    await type("yes, never rebase", session("Backups should be encrypted from now on, I think. Shall they?"));
    await dispatch();
    expect(readAlone()).toHaveLength(1);
    expect(texts()).toEqual(["Backups are encrypted from now on."]);
  });

  it("changes an older line all the same when his message alone does", async () => {
    older("The gym opens at 8.");
    stub.changed = { changed: [{ note: 1, words: "gym 9 now", now: "The gym opens at 9 now, no longer at 8." }] };
    await type("gym 9 now", session("The gym is closed on Sundays, I think. Shall I update the sign?"));
    await dispatch();
    expect(texts()).toContain("The gym opens at 9 now, no longer at 8.");
    expect(stub.aboutChanges.map(({ body }) => JSON.stringify(body).includes("WHAT THE AGENT WROTE"))).toEqual([true, false]);
  });

  it("is no line at all when the model returns something else", async () => {
    stub.decided = { decided: [true] };
    stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules: [null, "no", { type: "decision", scope: "repo", confidence: 0.9, text: "Never squash.", durability_evidence: "never squash" }] }) } }] } }));
    await type("never squash", session("It is rebased. Shall I open the pull request now?"));
    await dispatch();
    expect(texts()).toEqual(["Never squash."]);
  });
});
