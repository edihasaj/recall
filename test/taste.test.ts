import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import { buildSessionList } from "../src/compiler/session-list.js";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { enqueueExtractRulesFromPrompt, listTasks } from "../src/maintenance/tasks.js";
import { createMemory, queryMemories } from "../src/models/memory.js";
import { clearOwnEnv, freshOwnStore, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

// "way too long, two lines are enough" changes one answer. Whoever knows him writes the next one that way at once.

const repo = "acme/shop";
const MESSAGE = "way too long, two lines are enough";
const GOT = "The export failed. Here is what happened, in five paragraphs.";
const LINE = "Explain a failure in two lines.";
const taste = (over: object = {}) => ({ kind: "taste", words: "two lines", line: LINE, ...over });

let stub: OwnStub;
let db: RecallDb;

beforeEach(async () => {
  stub = await startOwnStub();
  useOwnEnv(stub.url);
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("PATH", "/nonexistent");
  clearKeychainReadCache();
  db = freshOwnStore();
  stub.taste = taste();
});
afterEach(async () => { closeDb(); await stub.close(); vi.unstubAllEnvs(); clearOwnEnv(); clearKeychainReadCache(); });

/** What is saved of a message in which the first question finds these lines. */
async function saves(lines: string[] = [], over: Record<string, unknown> = {}, durability = "durable") {
  const rules = lines.map((text) => ({ text, type: "rule", scope: "repo", confidence: 0.9, durability, durability_evidence: MESSAGE }));
  stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules }) } }] } }));
  enqueueExtractRulesFromPrompt(db, { prompt_id: "m-1", raw_prompt: MESSAGE, repo, path: null, agent: "claude-code", session_id: "s1", queued_for: "own", typed: true, agent_said: GOT, ...over });
  await dispatchPendingTasks(db, { provider: "own" });
  expect(listTasks(db, { status: "pending" })).toEqual([]);
  return queryMemories(db, {});
}

describe("what he says about the form of an answer, a text or a page", () => {
  it("is saved as his word, and the model has thought about it", async () => {
    expect(await saves()).toMatchObject([{ text: LINE, scope: "repo", repo, source: "user_correction", evidence: [{ type: "session_correction", session: "s1", context: MESSAGE, typed: true }] }]);
    const [first, second, ...more] = stub.aboutTaste.map(({ body }) => body as { messages: Array<{ content: string }>; max_tokens: number });
    for (const shown of [JSON.stringify(GOT), JSON.stringify(MESSAGE)]) expect(first!.messages[1]!.content).toContain(shown);
    expect([second!.messages, first!.max_tokens, second!.max_tokens, more]).toEqual([first!.messages, 400, 6_000, []]);
  });

  it.each([
    ["at first it looks like something else", [{ kind: "detail" }, taste()], 1], ["on second thoughts it is something else", [taste(), { kind: "detail", line: LINE, words: "two lines" }], 2],
    ["there is no line", taste({ line: null }), 1], ["the line is a whole story", taste({ line: LINE.repeat(20) }), 1],
    ["he has not typed its words", taste({ words: "in five paragraphs" }), 1], ["it has no words", taste({ words: null }), 1],
    ["the answer was cut off", "We have to look at", 1],
  ])("is not saved when %s", async (_, answer, times) => {
    stub.taste = answer;
    expect(await saves()).toEqual([]);
    expect(stub.aboutTaste).toHaveLength(times);
  });

  it("is not saved when the model has not thought about it", async () => {
    stub.thoughts = "";
    expect(await saves()).toEqual([]);
    expect(stub.aboutTaste).toHaveLength(2);
  });

  it("is not looked for when something that lasts was found", async () => {
    expect((await saves(["Exports run at night."])).map(({ text }) => text)).toEqual(["Exports run at night."]);
    expect(stub.aboutTaste).toHaveLength(0);
  });

  it("is looked for when all that was found holds only now", async () => {
    expect((await saves(["Cut the last paragraph."], {}, "ephemeral")).map(({ text }) => text)).toEqual([LINE]);
  });

  it.each([["there is nothing that he could mean", { agent_said: undefined }], ["an agent wrote it", { reported_by_agent: true }], ["he picked it on a card", { picked: true }], ["he says only a few words", { raw_prompt: "two lines enough" }]])(
    "is not looked for when %s", async (_, over) => {
      expect(await saves([], over)).toEqual([]);
      expect(stub.aboutTaste).toHaveLength(0);
    });

  it("holds only outside of projects when he says it there", async () => {
    await saves([], { repo: null });
    const list = (project: string | null): string => JSON.stringify(buildSessionList(db, { repo: project }).parts);
    expect([list(null), list(repo)].map((text) => text.includes(LINE))).toEqual([true, false]);
  });

  it("holds in a project that he names outside of it", async () => {
    createMemory(db, { type: "rule", text: "The export runs at night.", scope: "repo", repo: "acme/widgets", source: "user_correction", confidence: 0.5 });
    const named = "Explain a failure in the widgets repo in two lines.";
    stub.taste = taste({ line: named });
    await saves([], { repo: null });
    const list = (project: string): string => JSON.stringify(buildSessionList(db, { repo: project }).parts);
    expect([list("acme/widgets"), list(repo)].map((text) => text.includes(named))).toEqual([true, false]);
  });

  it("holds in all projects when he says everywhere", async () => {
    stub.taste = taste({ words: "two lines everywhere" });
    await saves([], { repo: null, raw_prompt: "way too long, two lines everywhere please" });
    expect(JSON.stringify(buildSessionList(db, { repo }).parts)).toContain(LINE);
  });

  it("holds in all projects once he says so, also when Recall knew more about the first time", async () => {
    await saves([], { repo: null, recent_tool_calls: [{ name: "Edit", path: "src/export.ts" }] });
    stub.taste = taste({ words: "two lines everywhere" });
    await saves([], { repo: null, prompt_id: "m-2", session_id: "s2", raw_prompt: "way too long, two lines everywhere please" });
    expect(queryMemories(db, {})).toHaveLength(1);
    expect(JSON.stringify(buildSessionList(db, { repo }).parts)).toContain(LINE);
  });

  it("is not looked for when the first answer is not usable, because the message is read again", async () => {
    stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: "{}" } }] } }));
    enqueueExtractRulesFromPrompt(db, { prompt_id: "m-1", raw_prompt: MESSAGE, repo, path: null, agent: "claude-code", session_id: "s1", queued_for: "own", typed: true, agent_said: GOT });
    await dispatchPendingTasks(db, { provider: "own" });
    expect([listTasks(db, { status: "pending" }).length, stub.aboutTaste.length]).toEqual([1, 0]);
  });
});
