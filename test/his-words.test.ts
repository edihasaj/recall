import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSessionList } from "../src/compiler/session-list.js";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { memoryMaintenanceTasks } from "../src/db/schema.js";
import { handlePromptHook, handleToolHook } from "../src/hooks/hook-handlers.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { claimTask, submitTask, listTasks } from "../src/maintenance/tasks.js";
import { captureCorrectionFallback } from "../src/mcp/fallback.js";
import { createMemory, queryMemories } from "../src/models/memory.js";
import { clearOwnEnv, freshOwnStore, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

// An agent reports what lasts in better words than any message holds. It is the user's word only when he has said it.

const repo = "acme/shop";
const MESSAGE = "no not those they have more settings, we do them by hand";
const REPORT = "Never create a workplace in the time system, because workplaces carry 14 more settings.";
const LINE = "Never create a workplace in the time system, because workplaces have more settings.";

let stub: OwnStub;
let db: RecallDb;

beforeEach(async () => {
  stub = await startOwnStub();
  useOwnEnv(stub.url);
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", undefined);
  // Not the Keychain of the person who runs the tests.
  vi.stubEnv("PATH", "/nonexistent");
  clearKeychainReadCache();
  db = freshOwnStore();
});
afterEach(async () => { closeDb(); await stub.close(); vi.useRealTimers(); vi.unstubAllEnvs(); clearOwnEnv(); clearKeychainReadCache(); });

const read = () => dispatchPendingTasks(db, { provider: "own", kinds: ["extract_rules_from_prompt"] });
const finds = (...texts: string[]) => {
  const rules = texts.map((text) => ({ text, type: "rule", scope: "repo", confidence: 0.9, durability: "durable", durability_evidence: text }));
  stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules }) } }] } }));
};
/** A message with nothing in it that the model finds. */
async function types(text: string, over: object = {}): Promise<void> {
  finds();
  await handlePromptHook({ text, repo, session_id: "s1", agent: "claude-code", typed: true, ...over }, { db });
  await read();
}
async function reports(text = REPORT, session_id?: string): Promise<void> {
  finds(text);
  await captureCorrectionFallback(db, { text, repo, session_id, agent: "claude-code" }, "mcp:claude-code");
  await read();
}
const list = () => buildSessionList(db, { repo }).parts.map(({ text }) => text).join("\n");
const lines = () => queryMemories(db, { repo }).map(({ text }) => text);
/** His messages, as the model gets them. */
const shown = () => [...JSON.stringify(stub.aboutHisWords.at(-1)?.body ?? "").matchAll(/\d+\. \\+"(.*?)\\+"/g)].map(([, text]) => text);
const goesBackTo = (over: object = {}) => ({ notes: [{ note: 1, message: 1, words: MESSAGE, for_good: true, line: LINE, known: null, ...over }] });

describe("what an agent reports", () => {
  it("is the user's word when he has said it: no more than he said, with his message and its time behind it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-28T17:00:00Z") });
    await types(MESSAGE);
    vi.setSystemTime(new Date("2026-12-28T17:20:00Z"));
    stub.said = goesBackTo();
    await reports();
    expect(queryMemories(db, { repo })).toMatchObject([{ text: LINE, evidence: [{ session: "s1", context: MESSAGE, typed: true, timestamp: expect.stringMatching(/^2026-12-28T17:00/) }] }]);
    expect(queryMemories(db, { repo })[0]!.evidence[0]).not.toHaveProperty("reported_by_agent");
    expect(list()).toContain(LINE);
    expect(JSON.stringify(stub.aboutHisWords[0]!.body)).toContain(REPORT);
  });

  it.each([
    ["no message says it", { message: null, words: null, line: null }],
    ["it was only an order for now", { for_good: false }],
    ["the quote stands in no message", { words: "workplaces are never created" }],
    ["the quote holds a word that turns it into its opposite", { words: "never do them by hand" }],
    ["the quote is a piece of another word", { words: "set" }],
    ["the line is a whole text", { line: "Never create a workplace. ".repeat(30) }],
    ["the message does not exist", { message: 7 }],
    ["there is no line", { line: " " }],
  ])("stays a report when %s", async (_, over) => {
    await types(MESSAGE);
    stub.said = goesBackTo(over);
    await reports();
    expect(queryMemories(db, { repo })).toMatchObject([{ text: REPORT, evidence: [{ reported_by_agent: true }] }]);
    expect(list()).not.toContain("workplace");
  });

  it("stays a report when the answer is no answer, and nothing waits", async () => {
    await types(MESSAGE);
    for (const said of [{}, { notes: "none" }, { notes: [null, 3] }, "We have to look at each note. The first one"]) { stub.said = said; await reports(`${REPORT} ${JSON.stringify(said)}`); }
    expect(queryMemories(db, { repo }).map(({ evidence }) => evidence[0])).toEqual(Array(4).fill(expect.objectContaining({ reported_by_agent: true })));
    expect(listTasks(db, { status: "pending" })).toEqual([]);
  });

  it("is read again later when nobody can read what the model found, and no message is looked for", async () => {
    await types(MESSAGE);
    for (const rules of [["Never create a workplace."], [{ rule: REPORT }]]) {
      await captureCorrectionFallback(db, { text: `${REPORT} ${rules.length}${typeof rules[0]}`, repo, agent: "claude-code" }, "mcp:claude-code");
      stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules }) } }] } }));
      await read();
    }
    expect([lines(), stub.aboutHisWords.length]).toEqual([[], 0]);
    expect(listTasks(db, { status: "pending" }).map(({ attempts }) => attempts)).toEqual([1, 1]);
  });

  it("makes no second line of a message that has brought one", async () => {
    await handlePromptHook({ text: MESSAGE, repo, session_id: "s1", agent: "claude-code", typed: true }, { db });
    finds("Workplaces are made by hand.");
    await read();
    stub.said = goesBackTo({ known: 1 });
    await reports();
    expect(lines()).toEqual(["Workplaces are made by hand."]);
    expect(JSON.stringify(stub.aboutHisWords[0]!.body)).toContain("1. (message 1) Workplaces are made by hand.");
  });

  it.each([1, null])("makes none either when the model only says which one it is, of message %s", async (message) => {
    await handlePromptHook({ text: MESSAGE, repo, session_id: "s1", agent: "claude-code", typed: true }, { db });
    finds("Workplaces are made by hand.");
    await read();
    stub.said = goesBackTo({ known: 1, message, line: null, words: null });
    await reports();
    expect(lines()).toEqual(["Workplaces are made by hand."]);
  });

  it("ends no line of his: only his own word does that", async () => {
    createMemory(db, { type: "rule", text: "Workplaces are made on Mondays.", scope: "repo", repo, source: "user_correction", confidence: 0.9, evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-12-01T00:00:00.000Z", context: "workplaces are made on mondays" }] });
    stub.changed = { changed: [{ note: 1, text: "Workplaces are made on Fridays now, no longer on Mondays.", quote: "on fridays", over: true }] };
    await reports("Workplaces are made on Fridays.");
    expect(stub.aboutChanges).toEqual([]);
    expect(lines()).toEqual(["Workplaces are made on Mondays.", "Workplaces are made on Fridays."]);
  });

  it("counts as said once, also when the message has brought the same line", async () => {
    await handlePromptHook({ text: MESSAGE, repo, session_id: "s1", agent: "claude-code", typed: true }, { db });
    finds(LINE);
    await read();
    stub.said = goesBackTo();
    await reports();
    expect(queryMemories(db, { repo })).toMatchObject([{ text: LINE, repetition_count: 0 }]);
    expect(list()).toContain("Said once so far");
    expect(list()).not.toContain("Said more than once");
  });
});

describe("the messages that are looked at", () => {
  it("are those that he typed in the hours before, in their order, and nothing that a program or an agent wrote", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-28T10:00:00Z") });
    await types("the old shop is closed on mondays");
    vi.setSystemTime(new Date("2026-12-28T17:00:00Z"));
    await types("please add all missing ones to the time system");
    await types("yes please");
    await types("write the notes of the release and nothing else", { automated: true, typed: undefined });
    await types("[routed worker] write the notes of the release and nothing else");
    await types(MESSAGE, { session_id: "s2", repo: "acme/other" });
    vi.setSystemTime(new Date("2026-12-28T17:30:00Z"));
    await reports();
    expect(shown()).toEqual(["please add all missing ones to the time system", MESSAGE]);
    await types("and now the next one of them");
    expect(stub.aboutHisWords).toHaveLength(1);
  });

  it("are first those of the same session, when there are many", async () => {
    await types("workplaces are made by hand in this house");
    for (let n = 0; n < 25; n += 1) await types(`please count the boxes in row number ${n}`, { session_id: "s2" });
    await reports(REPORT, "s1");
    expect(shown()).toHaveLength(20);
    expect(shown()[0]).toBe("workplaces are made by hand in this house");
    await reports(`${REPORT} Ever.`);
    expect(shown()).not.toContain("workplaces are made by hand in this house");
  });

  it("are shown with their beginning and their end when they are long", async () => {
    await types(`always two decimals ${"and so on ".repeat(300)} never three`);
    await reports();
    expect(shown()[0]!.length).toBeLessThan(1_600);
    expect(shown()[0]).toMatch(/^always two decimals .* … .* never three$/);
  });

  it.each([["they bring their own lines", ""], ["their passwords still stand in them", " and the door opens with 140592"]])("are not those that wait to be read themselves: %s", async (_, more) => {
    await handlePromptHook({ text: `${MESSAGE}${more}`, repo, session_id: "s1", agent: "claude-code", typed: true }, { db });
    await captureCorrectionFallback(db, { text: REPORT, repo }, "mcp:claude-code");
    const [message, report] = listTasks(db, { status: "pending" }).sort((a, b) => Number(a.payload.reported_by_agent === true) - Number(b.payload.reported_by_agent === true));
    finds(REPORT);
    db.$client.prepare("update memory_maintenance_tasks set not_before = '2099-01-01T00:00:00.000Z' where id = ?").run(message!.id);
    stub.said = goesBackTo();
    await read();
    expect(listTasks(db, { status: "completed" }).map(({ id }) => id)).toEqual([report!.id]);
    expect(stub.aboutHisWords).toEqual([]);
    expect(JSON.stringify(queryMemories(db, { repo }))).not.toContain("140592");
  });

  it("are not those that may hold a password and that nobody has read", async () => {
    await handlePromptHook({ text: `${MESSAGE} and the door opens with 140592`, repo, session_id: "s1", agent: "claude-code", typed: true }, { db });
    db.$client.prepare("update memory_maintenance_tasks set status = 'abandoned'").run();
    await types("we make all of the 120 workplaces by hand");
    await reports();
    expect(shown()).toEqual(["we make all of the 120 workplaces by hand"]);
  });

  it("are also those beside which a short one waits, or a report in the same words", async () => {
    await types(MESSAGE);
    await handlePromptHook({ text: "settings", repo, session_id: "s1", agent: "claude-code", typed: true }, { db });
    db.$client.prepare("update memory_maintenance_tasks set not_before = '2099-01-01T00:00:00.000Z' where status = 'pending'").run();
    finds(MESSAGE);
    await captureCorrectionFallback(db, { text: MESSAGE, repo: "shop", session_id: "s1" }, "mcp:claude-code");
    await read();
    expect(shown()).toEqual([MESSAGE]);
  });

  it.each([["what he wrote on a card himself", false, [MESSAGE]], ["not a way that he picked there: an agent wrote that", true, []]])("are also %s", async (_, picked, expected) => {
    await types("ok please");
    finds();
    await handleToolHook({ name: "AskUserQuestion", exit_code: 0, session_id: "s1", repo, agent: "claude-code", typed: true, answers: [{ asked: "How do we make workplaces?", text: MESSAGE, picked }] }, { db });
    await read();
    await reports();
    expect(shown()).toEqual(expected);
  });

  it("do not count any more when a second try finds none", async () => {
    await types(MESSAGE);
    await captureCorrectionFallback(db, { text: REPORT, repo }, "mcp:claude-code");
    const [task] = listTasks(db, { status: "pending" });
    const his_words = [{ line: REPORT, message: { session: "s1", at: "2026-12-28T17:00:00Z", text: MESSAGE, typed: true } }];
    db.update(memoryMaintenanceTasks).set({ payload: { ...task!.payload, his_words } }).where(eq(memoryMaintenanceTasks.id, task!.id)).run();
    db.$client.prepare("delete from activity_events").run();
    finds(REPORT);
    await read();
    expect(queryMemories(db, { repo })).toMatchObject([{ text: REPORT, evidence: [{ reported_by_agent: true }] }]);
  });

  it("are not looked at without any, and not when nothing was found in the report", async () => {
    await reports();
    await types(MESSAGE);
    finds();
    await captureCorrectionFallback(db, { text: "I have moved the button a bit.", repo }, "mcp:claude-code");
    await read();
    expect(stub.aboutHisWords).toEqual([]);
  });
});

it("an agent that works off the task itself cannot say that it was the user", async () => {
  await types(MESSAGE);
  await captureCorrectionFallback(db, { text: REPORT, repo }, "mcp:claude-code");
  const [task] = listTasks(db, { status: "pending", kinds: ["extract_rules_from_prompt"] });
  claimTask(db, task!.id, "an-agent", 60);
  const his_words = [{ line: LINE, message: { session: "s1", at: "2026-12-28T17:00:00Z", text: MESSAGE, typed: true } }];
  submitTask(db, task!.id, "an-agent", { his_words, rules: [{ text: LINE, type: "rule", scope: "repo", confidence: 0.9, durability: "durable", his_words }] }, { by_agent: true });
  expect(queryMemories(db, { repo })).toMatchObject([{ text: LINE, evidence: [{ reported_by_agent: true }] }]);
  expect(list()).not.toContain(LINE);
});
