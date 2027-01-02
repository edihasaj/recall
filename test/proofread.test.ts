import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { enqueueExtractRulesFromPrompt, listTasks } from "../src/maintenance/tasks.js";
import { createMemory, queryMemories } from "../src/models/memory.js";
import { clearOwnEnv, freshOwnStore, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

// A line can be about the right thing and say something else than he did. So the model compares each one with his message.

const repo = "acme/shop";
const MESSAGE = "send the offer to nora. the contracts i sign myself, and every price goes on the right, not only in this list. drita decides on discounts";
const [ORDER, NARROW] = ["Sign the contracts.", "Prices go on the right in the list of offers."];
const [HIS, WIDE, LEFT_OUT] = ["The user signs the contracts himself.", "Every price goes on the right.", "Drita decides on discounts."];

let stub: OwnStub;
let db: RecallDb;

beforeEach(async () => {
  stub = await startOwnStub();
  useOwnEnv(stub.url);
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("PATH", "/nonexistent");
  clearKeychainReadCache();
  db = freshOwnStore();
});
afterEach(async () => { closeDb(); await stub.close(); vi.unstubAllEnvs(); clearOwnEnv(); clearKeychainReadCache(); });

/** What is saved when the model finds these lines at first. */
async function saves(lines: string[], over: { raw_prompt?: string; [field: string]: unknown } = {}, place: object = {}, waiting = 0): Promise<string[]> {
  const durability_evidence = over.raw_prompt?.slice(0, 50) ?? "the contracts i sign myself";
  const rules = lines.map((text) => ({ text, type: "rule", scope: "repo", confidence: 0.9, durability: "durable", durability_evidence, ...place }));
  stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules }) } }] } }));
  enqueueExtractRulesFromPrompt(db, { prompt_id: "m-1", raw_prompt: MESSAGE, repo, path: null, agent: "claude-code", session_id: "s1", queued_for: "own", typed: true, ...over });
  await dispatchPendingTasks(db, { provider: "own" });
  expect(listTasks(db, { status: "pending" })).toHaveLength(waiting);
  return queryMemories(db, { repo }).map(({ text }) => text).sort();
}
const note = (at: number, fault: string | null, text: unknown) => ({ note: at, fault, text });
const left = (text: unknown, words: unknown = "drita decides on discounts") => ({ notes: [], left_out: [{ text, words }] });

describe("a line that does not say what he said", () => {
  it.each(["who", "narrow", "wide", "turned", "unclear", "added", "bare"])("is put right when its fault is '%s', and the one beside it stays", async (fault) => {
    stub.corrected = { notes: [note(1, fault, HIS), note(2, null, WIDE)] };
    expect(await saves([ORDER, NARROW])).toEqual([NARROW, HIS].sort());
  });

  it("is compared twice, because nobody has compared yet what the model has written itself", async () => {
    const [again, right] = ["The user is one of two children.", "The user has two children."];
    stub.corrected = [{ notes: [note(1, "who", again)] }, { notes: [note(1, "who", right)] }];
    expect(await saves(["Have two children."])).toEqual([right]);
    expect(stub.proofread.map(({ body }) => JSON.stringify(body).includes(again))).toEqual([false, true]);
  });

  it("holds for more than one file when he said so, and else only there", async () => {
    stub.corrected = { notes: [note(1, "narrow", WIDE), note(2, "who", HIS)] };
    await saves([NARROW, ORDER], {}, { scope: "path", path_scope: "src/offers.ts" });
    const places = Object.fromEntries(queryMemories(db, { repo }).map(({ text, scope, path_scope }) => [text, [scope, path_scope]]));
    expect(places).toEqual({ [WIDE]: ["repo", null], [HIS]: ["path", "src/offers.ts"] });
  });

  it.each([["stays when the server refuses the question", 400, [ORDER], 0], ["waits with its message when the server is away", 503, [], 1]])("%s", async (_, status, saved, waiting) => {
    stub.corrected = status;
    expect(await saves([ORDER], {}, {}, waiting)).toEqual(saved);
  });

  it("is compared with the message and with what the agent wrote before it", async () => {
    await saves([ORDER, NARROW], { agent_said: "The offer for Nora is ready." });
    const asked = JSON.stringify(stub.proofread.map(({ body }) => body));
    for (const shown of [MESSAGE, "The offer for Nora is ready.", `1. ${ORDER}`, `2. ${NARROW}`]) expect(asked).toContain(shown);
    expect(stub.proofread).toHaveLength(2);
  });

  it.each([
    ["nothing", {}], ["no list", { notes: "none" }], ["an unknown fault", { notes: [note(1, "ugly", HIS)] }], ["an answer that was cut off", "We have to look at"],
    ["no text", { notes: [note(1, "who", null)] }], ["an empty text", { notes: [note(1, "who", " ")] }], ["a whole story", { notes: [note(1, "who", HIS.repeat(20))] }],
    ["notes that are none", { notes: [null, 3, note(9, "who", HIS)] }],
  ])("stays when the model says %s", async (_, answer) => {
    stub.corrected = answer;
    expect(await saves([ORDER])).toEqual([ORDER]);
  });

  it("is the only thing about which the model thinks first", async () => {
    vi.stubEnv("RECALL_OWN_LLM_ANSWER_START", "<think>\\n\\n</think>");
    await saves([ORDER]);
    const thinks = ({ body }: { body: Record<string, unknown> }): boolean => body.continue_final_message === undefined;
    expect([stub.proofread, stub.requests, stub.aboutLasting].map((asked) => asked.map(thinks))).toEqual([[true, true], [false], [false]]);
  });

  it("stays when the model has not thought about it", async () => {
    stub.corrected = { notes: [note(1, "who", HIS)], left_out: [{ text: LEFT_OUT, words: "drita decides on discounts" }] };
    stub.thoughts = "";
    expect(await saves([ORDER])).toEqual([ORDER]);
  });

  it("is not looked for where his message does not say all that it holds", async () => {
    stub.corrected = { notes: [note(1, "who", HIS)], left_out: [{ text: LEFT_OUT, words: "drita decides on discounts" }] };
    expect(await saves([ORDER], { reported_by_agent: true })).toEqual([ORDER]);
    expect(await saves(["Ask Nora."], { prompt_id: "m-2", raw_prompt: "ask nora" })).toContain("Ask Nora.");
    expect(await saves(["Long texts stay."], { prompt_id: "m-3", raw_prompt: MESSAGE.repeat(12) })).toContain("Long texts stay.");
    expect(stub.proofread).toHaveLength(0);
  });

  it.each([["the one beside it is put right", [ORDER], [HIS], 2], ["alone it is not looked at", [], [], 0]])(
    "stays when it changes an older one, because that holds what he said before, and %s", async (_, lines, right, times) => {
      createMemory(db, {
        type: "decision", text: "Arben decides on discounts, and he asks Nora first.", scope: "repo", repo, source: "user_correction", confidence: 0.5,
        evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-12-01T10:00:00.000Z", context: "arben decides on discounts, he asks nora first" }],
      });
      const now = "Drita decides on discounts now, no longer Arben, and she asks Nora first.";
      stub.changed = { changed: [{ note: 1, words: "drita decides on discounts", now }] };
      stub.corrected = { notes: [note(1, "added", LEFT_OUT), note(2, "who", HIS)] };
      expect(await saves(lines)).toEqual(expect.arrayContaining([now, ...right]));
      expect(stub.proofread).toHaveLength(times);
    });
});

describe("what he said and no line says", () => {
  it("is saved, too", async () => {
    stub.corrected = left(LEFT_OUT);
    expect(await saves([HIS, WIDE])).toEqual([HIS, WIDE, LEFT_OUT].sort());
    expect(JSON.stringify(stub.aboutLasting.at(-1)!.body)).toContain(`1. ${LEFT_OUT}`);
  });

  it.each([
    ["he has not typed its words", left("Arben decides on discounts.", "arben decides on refunds")], ["it has no words", left(LEFT_OUT, null)], ["it has no text", left(null)],
    ["a line says it already", left("That the user signs the contracts is settled.", "the contracts i sign myself")],
    ["a line says it with another ending", left("The signing of contracts is the user's.", "the contracts i sign myself")],
    ["it is no list", { notes: [], left_out: LEFT_OUT }], ["it is a list of nothing", { notes: [], left_out: [null, 7] }],
  ])("is not saved when %s", async (_, answer) => {
    stub.corrected = answer;
    expect(await saves([HIS])).toEqual([HIS]);
  });

  it("is saved when he only says yes to it, beside something else", async () => {
    stub.corrected = left(WIDE, "yes");
    expect(await saves([HIS], { raw_prompt: "yes, and the contracts i sign myself", agent_said: "Shall every price go on the right?" })).toEqual([HIS, WIDE].sort());
  });

  it("is not saved when it is over with the work of the message", async () => {
    stub.corrected = left("Send the offer to Nora.", "send the offer to nora");
    stub.respond(() => ({ status: 200, json: {} }));
    const errand = { notes: [{ note: 1, kind: "errand" }] };
    const kinds = [{ notes: [] }, errand, errand];
    Object.defineProperty(stub, "lasting", { get: () => kinds.shift() });
    expect(await saves([HIS])).toEqual([HIS]);
    expect(kinds).toEqual([]);
  });

  it("is saved once, in whatever words the model says it twice", async () => {
    stub.corrected = { notes: [], left_out: [LEFT_OUT, "Drita decides on all discounts."].map((text) => ({ text, words: "drita decides on discounts" })) };
    expect(await saves([HIS])).toEqual([HIS, LEFT_OUT].sort());
  });

  it("is not saved when he reports it as a fault", async () => {
    const older = "Arben decides on discounts.";
    createMemory(db, { type: "decision", text: older, scope: "repo", repo, source: "user_correction", confidence: 0.5, evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-12-01T10:00:00.000Z", context: older }] });
    stub.changed = { changed: [], faults: [{ note: 1, words: "drita decides on discounts" }] };
    stub.corrected = left(LEFT_OUT);
    expect(await saves([HIS])).toEqual([HIS, older].sort());
  });

  it("does not push out a line that was found, and no more than ten are saved", async () => {
    const lines = ["Red", "Blue", "Green", "Brown", "White", "Black", "Pink", "Grey", "Gold", "Cyan"].map((name) => `${name} boxes go to ${name}ville.`);
    stub.corrected = left(LEFT_OUT);
    expect(await saves(lines)).toEqual([...lines].sort());
  });
});
