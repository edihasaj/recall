import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { enqueueExtractRulesFromPrompt, listTasks } from "../src/maintenance/tasks.js";
import { createMemory, queryMemories } from "../src/models/memory.js";
import { clearOwnEnv, freshOwnStore, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

// A message orders some work and settles something beside it. Only what he settles stands on the page of every later session.

const repo = "acme/shop";
const MESSAGE = "fix the failing login and then send the orders with the new courier, the old one is always late";
const [ERRAND, LASTING] = ["Fix the failing login.", "Orders go out with the new courier, because the old one is always late."];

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

const found = (...texts: string[]) => ({
  rules: texts.map((text) => ({ text, type: "rule", scope: "repo", confidence: 0.9, durability: "durable", durability_evidence: MESSAGE })),
});
const isSecond = (body: unknown): boolean => JSON.stringify(body).includes("A first reader found nothing in this prompt.");
/** What is saved when the model finds these lines at first, and these when it looks once more. */
async function saves(first: string[], second: string[] = [], over: object = {}): Promise<string[]> {
  stub.respond(({ body }) => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify(found(...(isSecond(body) ? second : first))) } }] } }));
  enqueueExtractRulesFromPrompt(db, { prompt_id: "m-1", raw_prompt: MESSAGE, repo, path: null, agent: "claude-code", session_id: "s1", queued_for: "own", typed: true, ...over });
  await dispatchPendingTasks(db, { provider: "own" });
  expect(listTasks(db, { status: "pending" })).toEqual([]);
  return queryMemories(db, { repo }).map(({ text }) => text);
}
const kinds = (...given: string[]) => ({ notes: given.map((kind, at) => ({ note: at + 1, kind })) });
const asked = () => JSON.stringify(stub.aboutLasting[0]?.body ?? "");

describe("a line that was found in a message", () => {
  it.each(["errand", "session", "moment", "asked", "pasted", "joke"])("is not saved when it is of the kind '%s', and the one beside it is", async (kind) => {
    stub.lasting = kinds(kind, "holds");
    expect(await saves([ERRAND, LASTING])).toEqual([LASTING]);
    for (const shown of [MESSAGE, `1. ${ERRAND}`, `2. ${LASTING}`]) expect(asked()).toContain(shown);
  });

  it.each([["nothing", {}], ["no list", { notes: "none" }], ["an unknown kind", kinds("rule", "fact")], ["notes that are none", { notes: [null, 3, { note: 9, kind: "errand" }] }], ["an answer that was cut off", "We have to look at"]])(
    "stays when the model says %s", async (_, answer) => {
      stub.lasting = answer;
      expect(await saves([ERRAND, LASTING])).toEqual([ERRAND, LASTING]);
    });

  it("does not come back when the second look has no usable answer", async () => {
    stub.lasting = kinds("errand");
    stub.respond(({ body }) => (isSecond(body) ? { status: 200, json: { choices: [{ message: { content: "We have to look at" }, finish_reason: "length" }] } }
      : { status: 200, json: { choices: [{ message: { content: JSON.stringify(found(ERRAND)) } }] } }));
    enqueueExtractRulesFromPrompt(db, { prompt_id: "m-1", raw_prompt: MESSAGE, repo, path: null, agent: "claude-code", session_id: "s1", queued_for: "own", typed: true });
    await dispatchPendingTasks(db, { provider: "own" });
    expect([stub.secondLooks.length, stub.aboutLasting.length]).toEqual([1, 1]);
    expect(queryMemories(db, { repo })).toEqual([]);
  });

  it("makes the model look once more when none of them holds, and what it finds then is asked about, too", async () => {
    stub.lasting = kinds("errand", "holds");
    expect(await saves([ERRAND], ["Check the login first.", LASTING])).toEqual([LASTING]);
    expect([stub.secondLooks.length, stub.aboutLasting.length]).toEqual([1, 2]);
  });

  it("is not asked about when there is none", async () => {
    expect(await saves([])).toEqual([]);
    expect(stub.aboutLasting).toHaveLength(0);
  });

  it("is not asked about when it changes an older one, when an agent reports it, and after a few words", async () => {
    stub.lasting = kinds("moment", "moment");
    createMemory(db, {
      type: "decision", text: "Orders go out with the old courier.", scope: "repo", repo, source: "user_correction", confidence: 0.5,
      evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-12-01T10:00:00.000Z", context: "orders go with the old courier" }],
    });
    const now = "Orders go out with the new courier now, no longer with the old courier.";
    stub.changed = { changed: [{ note: 1, words: "send the orders with the new courier", now }] };
    expect(await saves([])).toContain(now);
    stub.changed = { changed: [] };
    expect(await saves(["Parcels are wrapped in blue paper."], [], { prompt_id: "m-2", reported_by_agent: true })).toContain("Parcels are wrapped in blue paper.");
    expect(await saves([MESSAGE], [], { prompt_id: "m-3", raw_prompt: "yes do", agent_said: "Shall orders always go out with the new courier?" })).not.toContain("Parcels are red.");
    expect(stub.aboutLasting).toHaveLength(0);
  });
});
