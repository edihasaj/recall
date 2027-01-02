import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { kosovoWords } from "../src/maintenance/kosovo-words.js";
import { enqueueExtractRulesFromPrompt } from "../src/maintenance/tasks.js";
import { freshOwnStore, keepEnv, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

// A small model misreads some words that people in Kosovo type every day, so the question about a message explains them.

describe("the words of Kosovo in a message", () => {
  it.each([
    ["naten po e zgjoj krejt shpinë", ["'shpine' = house"]], ["Mshele dritën n’korridor", ["'mshele' = close"]], ["qita mos e prek", ["'qita' = this one"]],
    ["mos e prek letrën, osht e imja", ["'letren' = paper"]], ["ma mirë ni undo poshte se dy pop-up-a per ni send", ["'ni send' = one thing"]],
    ["bojleri s'bon te rrije kallun", ["'kallun' = turn on", "'rrije' = stay", "'s bon' = it is not allowed"]], ["rruga e lire osht me tren", ["'lire' = cheap"]],
    ["mos ma qit tash", ["'qit' = put"]], ["kom me e ndrru n'mars", ["'kom me' = I will"]], ["generated at release, qita fixtures keep outside git", ["'qita' = this one"]],
  ])("are explained: %s", (message, meanings) => {
    for (const meaning of meanings) expect(kosovoWords(message)).toContain(meaning);
  });

  it.each([
    "Jane, send it to the other lane", "i don't want him to send me that, put it in the trash", "we need QES for the contracts with Holl, and tash agrees", "il ne s'appelle pas Jean, n'oublie pas de lire la lettre, s'bon",
    "para se inscrever, mas sem a lana", "bo za dużo", "det er håpet, kom og send filen", "nuk ka problem, vazhdo", "const qet = send(lane);", "",
  ])("are not looked for in other text: %s", (message) => {
    expect(kosovoWords(message)).toBeNull();
  });
});

describe("a question to the own model", () => {
  keepEnv();
  let stub: OwnStub;
  let db: RecallDb;
  beforeEach(async () => {
    stub = await startOwnStub();
    useOwnEnv(stub.url);
    vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
    db = freshOwnStore();
  });
  afterEach(async () => { closeDb(); await stub.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  const read = async (raw_prompt: string, provider: "own" | "openai" = "own"): Promise<void> => {
    enqueueExtractRulesFromPrompt(db, { prompt_id: "m-1", raw_prompt, repo: "acme/shop", path: null, agent: "claude-code", session_id: "s1", typed: true, ...(provider === "own" ? { queued_for: "own" } : {}) });
    await dispatchPendingTasks(db, { provider });
  };
  const explained = ({ body }: { body: unknown }): boolean => JSON.stringify(body).includes("that people speak in Kosovo");

  it("explains them each time that it asks about the message", async () => {
    await read("jo tinguj per qita, naten po e zgjoj krejt shpine.");
    const asked = [stub.requests, stub.secondLooks, stub.proofread];
    expect(asked.map((some) => [some.length, some.every(explained)])).toEqual([[1, true], [1, true], [1, true]]);
  });

  it("explains nothing when the message has none of them", async () => {
    await read("no sounds for this one, at night they wake the whole house");
    expect([...stub.requests, ...stub.secondLooks, ...stub.proofread].some(explained)).toBe(false);
  });

  it("leaves a paid model alone, which knows them", async () => {
    const asked: string[] = [];
    vi.stubEnv("OPENAI_API_KEY", "test-key-not-real");
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      asked.push(init.body);
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"rules":[]}' } }] }), { status: 200 });
    });
    await read("jo tinguj per qita, naten po e zgjoj krejt shpine.", "openai");
    expect(asked.map((body) => explained({ body }))).toEqual([false]);
  });
});
