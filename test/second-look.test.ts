import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAuditTrail } from "../src/audit/trail.js";
import { buildSessionList } from "../src/compiler/session-list.js";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { secondLook } from "../src/maintenance/second-look.js";
import { readRules } from "../src/maintenance/task-protocol.js";
import { enqueueExtractRulesFromPrompt, listTasks } from "../src/maintenance/tasks.js";
import { createMemory, queryMemories } from "../src/models/memory.js";
import type { MaintenanceTask } from "../src/types.js";
import { freshOwnStore, keepEnv, startOwnStub, useOwnEnv, type OwnStub, type StubAnswer, type StubRequest } from "./helpers/own-server.js";

// A small model at home overlooks a plain fact now and then. When it found nothing, it reads the message once more.

const SENTENCE = "A first reader found nothing in this prompt.";
const MESSAGE = "Drita owns the support queue now.";
const found = (text: string, durability = "durable") => ({ text, type: "decision", scope: "repo", confidence: 0.9, durability });
const answer = (content: unknown): StubAnswer => ({
  status: 200, json: { choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) } }] },
});
const isSecond = ({ body }: StubRequest): boolean => JSON.stringify(body).includes(SENTENCE);

keepEnv();
let stub: OwnStub;
let db: RecallDb;

beforeEach(async () => {
  stub = await startOwnStub();
  useOwnEnv(stub.url);
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  db = freshOwnStore();
  enqueueExtractRulesFromPrompt(db, { prompt_id: "m-1", raw_prompt: MESSAGE, repo: "acme/shop", path: null, agent: "claude-code", session_id: "s1", queued_for: "own" });
});
afterEach(async () => {
  closeDb();
  await stub.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** What the model says at first and at the second look. */
async function read(first: unknown, second: unknown): Promise<string[]> {
  stub.respond((request) => answer(isSecond(request) ? second : first));
  await dispatchPendingTasks(db, { provider: "own" });
  return queryMemories(db, { repo: "acme/shop" }).map(({ text }) => text);
}
const questions = (request: StubRequest) => (request.body.messages as Array<{ role: string; content: string }>);

describe("the second look", () => {
  it("finds what the first one overlooked, with the same question", async () => {
    expect(await read({ rules: [] }, { rules: [found("Drita owns the support queue.")] })).toEqual(["Drita owns the support queue."]);
    expect([stub.requests.length, stub.secondLooks.length]).toEqual([1, 1]);
    const [first, second] = [questions(stub.requests[0]!), questions(stub.secondLooks[0]!)];
    expect(second[0]).toEqual(first[0]);
    expect(second[1]!.content.startsWith(`${first[1]!.content}\n${SENTENCE}`)).toBe(true);
  });

  it("is not needed when the model only misspelled a field, and the line is saved as it usually is", async () => {
    const line = { ...found("Drita owns the support queue.", "dustainable"), type: "descision", scope: "project", confidence: "high", durability_evidence: MESSAGE.repeat(20), affects: "a".repeat(700), rationale: [], repo: 3 };
    // Without a text, or with a place that nobody can read, one is no rule. The others stay.
    const unreadable = [{ ...line, text: null }, { ...line, text: 7 }, { ...line, text: "The queue is open at night.", path_scope: { in: "src" } }];
    expect(await read({ rules: [...unreadable, line], dropped_reason: "b".repeat(600) }, { rules: [] })).toEqual(["Drita owns the support queue."]);
    expect(queryMemories(db, {})).toMatchObject([{ type: "rule", scope: "repo", path_scope: null, status: "candidate", note: "a".repeat(600) }]);
    expect([stub.secondLooks.length, listTasks(db, { status: "pending" }).length]).toEqual([0, 0]);
  });

  it.each([{ durability: "ephemral" }, { durability: "disposable" }, { durability: null }, { scope: "seession" }, { scope: "this session only" }, { scope: "current_task" }, { scope: "temporary" }])("saves nothing that was perhaps meant for now: %j", async (field) => {
    expect(await read({ rules: [{ ...found("Drita owns the support queue."), ...field }] }, { rules: [] })).toEqual([]);
    expect(listTasks(db, { status: "pending" })).toHaveLength(0);
  });

  it("reads a misspelled field as the word that it means", () => {
    const fields = (field: object) => readRules({ rules: [{ ...found("Drita owns the support queue."), ...field }] })?.rules[0];
    for (const durability of ["durable", "Durable.", "durabel", "durrable", "dustainable"]) expect(fields({ durability })?.durability).toBe("durable");
    for (const durability of ["dubious", "maybe", "not durable", ""]) expect(fields({ durability })?.durability).toBe("ambiguous");
    for (const scope of ["global", "Global", "globl", "globally"]) expect(fields({ scope })?.scope).toBe("global");
  });

  it.each(["unknown", "knowledge", "nowhere", "template", "use_cases", "businesses"])("saves a line for this project when the model makes up the scope %s", async (scope) => {
    expect(await read({ rules: [{ ...found("Drita owns the support queue."), scope }] }, { rules: [] })).toEqual(["Drita owns the support queue."]);
  });

  it.each([["when it is not clear whether it is risky", "Drita owns the support queue.", "true"], ["when its words are risky", "Delete old branches after a merge.", false]])("leaves a line for his yes %s", async (_, text, is_destructive_risky) => {
    stub.respond(() => answer({ rules: [{ ...found(text), is_destructive_risky }] }));
    for (const session of ["s1", "s2", "s3"]) {
      enqueueExtractRulesFromPrompt(db, { prompt_id: `m-${session}`, raw_prompt: MESSAGE, repo: "acme/shop", path: null, agent: "claude-code", session_id: session, queued_for: "own" });
      await dispatchPendingTasks(db, { provider: "own" });
    }
    const saved = queryMemories(db, {});
    expect(saved).toMatchObject([{ status: "candidate", repetition_count: 2 }]);
    expect(getAuditTrail(db, saved[0]!.id).map(({ action }) => action)).not.toContain("promoted");
  });

  it.each([[[], null], [false, null], ["", null], [[false], null], [[""], null], ["src/**", "src/**"], [["src/**"], "src/**"], [["src/**", "lib/**"], null]])("reads the place %j as %j", (path_scope, place) => {
    expect(readRules({ rules: [{ ...found("Drita owns the support queue."), path_scope }] })?.rules).toMatchObject([{ path_scope: place }]);
  });

  it.each([[[null]], [[""]], [[{ text: "" }]], [[{ text: null, type: "rule" }]], [null], ["none"]])("takes %j for nothing", async (rules) => {
    expect(await read({ rules }, { rules })).toEqual([]);
    expect([stub.secondLooks.length, listTasks(db, { status: "pending" }).length]).toEqual([1, 0]);
  });

  describe.each([["it has no text", { ...found("x"), text: undefined, rule: "Drita owns the support queue." }], ["it is only a text", "Drita owns the support queue."]])("when nobody can read what it found, because %s", (_, rule) => {
    const text = "Drita owns the support queue.";
    const unreadable = { rules: [rule] };
    const changesTheGym = (): string => {
      closeDb();
      db = freshOwnStore();
      createMemory(db, { type: "decision", text: "The gym opens on Monday.", scope: "repo", repo: "acme/shop", source: "user_correction", confidence: 0.5, evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-12-01T10:00:00.000Z", context: "the gym opens on monday" }] });
      const now = "The gym opens on Friday now, no longer on Monday.";
      stub.changed = { changed: [{ note: 1, words: "The gym opens on Friday now", now }] };
      enqueueExtractRulesFromPrompt(db, { prompt_id: "m-3", raw_prompt: "The gym opens on Friday now, and Drita owns the support queue.", repo: "acme/shop", path: null, agent: "claude-code", session_id: "s3", queued_for: "own", typed: true });
      return now;
    };

    it("takes what the second look finds", async () => {
      expect(await read(unreadable, { rules: [found(text)] })).toEqual([text]);
      expect(listTasks(db, { status: "pending" })).toHaveLength(0);
    });

    it("looks once more when it says something beside a change of an older line", async () => {
      const now = changesTheGym();
      expect(await read(unreadable, { rules: [found(text)] })).toEqual(expect.arrayContaining([now, text]));
      expect(listTasks(db, { status: "pending" })).toHaveLength(0);
    });

    it("reads the message again later when it stands beside a change of an older line, and the second look finds nothing", async () => {
      changesTheGym();
      await read(unreadable, { rules: [] });
      expect(listTasks(db, { status: "pending" })).toHaveLength(1);
    });

    it("saves at least the change of the older line when nobody can read it the last time", async () => {
      const now = changesTheGym();
      db.$client.prepare("update memory_maintenance_tasks set attempts = 2").run();
      expect(await read(unreadable, { rules: [] })).toContain(now);
      expect(listTasks(db, {}).map(({ status }) => status)).toEqual(["completed"]);
    });

    it("thinks about the message when nobody can read the last answer either", async () => {
      stub.corrected = { notes: [], left_out: [{ text, words: MESSAGE }] };
      db.$client.prepare("update memory_maintenance_tasks set attempts = 2").run();
      expect(await read(unreadable, { rules: [] })).toEqual([text]);
      expect(listTasks(db, {}).map(({ status }) => status)).toEqual(["completed"]);
    });

    it("gives the message up when nothing can be read the last time, and does not look for his taste in its place", async () => {
      stub.taste = { kind: "taste", words: MESSAGE, line: "Keep it short." };
      closeDb();
      db = freshOwnStore();
      enqueueExtractRulesFromPrompt(db, { prompt_id: "m-2", raw_prompt: MESSAGE, repo: "acme/shop", path: null, agent: "claude-code", session_id: "s2", queued_for: "own", typed: true, agent_said: "The page is ready." });
      db.$client.prepare("update memory_maintenance_tasks set attempts = 2").run();
      expect(await read(unreadable, { rules: [] })).toEqual([]);
      expect(listTasks(db, {})).toMatchObject([{ status: "abandoned", attempts: 3, failure_reason: expect.stringContaining("rules") }]);
    });

    it("reads the message again later when the first answer holds no list at all, also beside a change of an older line", async () => {
      changesTheGym();
      await read({ summary: "He speaks about the queue." }, { rules: [] });
      expect(listTasks(db, { status: "pending" })).toHaveLength(1);
    });

    it("does not look for his taste in its place", async () => {
      stub.taste = { kind: "taste", words: MESSAGE, line: "Keep it short." };
      closeDb();
      db = freshOwnStore();
      enqueueExtractRulesFromPrompt(db, { prompt_id: "m-2", raw_prompt: MESSAGE, repo: "acme/shop", path: null, agent: "claude-code", session_id: "s2", queued_for: "own", typed: true, agent_said: "The page is ready." });
      const misspelled = { rules: [typeof rule === "string" ? rule : { ...rule, durability: "dustainable" }] };
      expect(await read(misspelled, { rules: [] })).toEqual([]);
      expect([stub.aboutTaste.length, listTasks(db, { status: "pending" }).length]).toEqual([0, 1]);
    });

    it("reads the message again later when only the second look finds it", async () => {
      expect(await read({ rules: [] }, unreadable)).toEqual([]);
      expect(listTasks(db, { status: "pending" })).toHaveLength(1);
    });

    it("reads the message again later when the second look finds nothing", async () => {
      expect(await read(unreadable, { rules: [] })).toEqual([]);
      expect([stub.requests.length, stub.secondLooks.length, listTasks(db, { status: "pending" }).length]).toEqual([1, 1, 1]);
      db.$client.prepare("update memory_maintenance_tasks set not_before = null").run();
      expect(await read({ rules: [found(text)] }, { rules: [] })).toEqual([text]);
      expect(listTasks(db, { status: "pending" })).toHaveLength(0);
    });
  });

  it("reads the message again later when the first answer holds no list at all and nobody finds anything", async () => {
    expect(await read({ summary: "He speaks about the queue." }, { rules: [] })).toEqual([]);
    expect(listTasks(db, { status: "pending" })).toHaveLength(1);
  });

  it("takes the first ten of more lines than an answer may bring", () => {
    const lines = Array.from({ length: 11 }, (_, at) => found(`Shop ${at} is open.`));
    expect(readRules({ rules: [null, ...lines] })?.rules.map(({ text }) => text)).toEqual(lines.slice(0, 10).map(({ text }) => text));
    expect(readRules({ lines })).toBeNull();
  });

  it("is not needed when something was found", async () => {
    expect(await read({ rules: [found("Drita owns the support queue.")] }, { rules: [found("Something else.")] })).toEqual(["Drita owns the support queue."]);
    expect(stub.secondLooks).toHaveLength(0);
  });

  it("keeps no line about the session in which it was said, but what the message says beside it", async () => {
    const message = "let's keep this session on the invoices, they are a product of their own";
    enqueueExtractRulesFromPrompt(db, { prompt_id: "m-2", raw_prompt: message, repo: "acme/shop", path: null, agent: "claude-code", session_id: "s2", queued_for: "own", typed: true });
    const lines = ["Keep this session on the invoices.", "The invoices are a product of their own."].map((text) => found(text));
    expect(await read({ rules: lines }, { rules: [] })).toEqual([lines[1]!.text]);
    expect(buildSessionList(db, { repo: "acme/shop" }).parts.map(({ text }) => text).join("\n")).toContain(lines[1]!.text);
  });

  it("comes also when all that was found holds only now", async () => {
    expect(await read({ rules: [found("Drita is on the train.", "ephemeral")] }, { rules: [found("Drita owns the support queue.")] })).toEqual(["Drita owns the support queue."]);
  });

  it("saves nothing of a way that he picked on a card when nobody knows the question any more", async () => {
    closeDb();
    db = freshOwnStore();
    enqueueExtractRulesFromPrompt(db, { prompt_id: "m-2", raw_prompt: "Drita owns the support queue from now on", repo: "acme/shop", path: null, agent: "claude-code", session_id: "s2", queued_for: "own", picked: true });
    expect(await read({ rules: [found("Drita owns the support queue.")] }, { rules: [] })).toEqual([]);
    expect([stub.proofread.length, listTasks(db, { status: "pending" }).length]).toEqual([0, 0]);
  });

  it.each([["nothing either", { rules: [] }], ["words that are no answer", "I am sorry, there is nothing."]])(
    "ends the task when it brings %s", async (_, second) => {
      expect(await read({ rules: [] }, second)).toEqual([]);
      expect([stub.secondLooks.length, stub.proofread.length]).toEqual([1, 1]);
      expect(listTasks(db, { status: "pending" })).toHaveLength(0);
    });

  describe("when it finds nothing either", () => {
    const LINE = "Drita owns the support queue.";
    const overlooked = { notes: [], left_out: [{ text: LINE, words: "Drita owns the support queue now" }] };

    it("lets the model think about the message, and saves what it finds then", async () => {
      Object.assign(stub, { corrected: overlooked, taste: { kind: "taste", words: MESSAGE, line: "Keep it short." } });
      closeDb();
      db = freshOwnStore();
      enqueueExtractRulesFromPrompt(db, { prompt_id: "m-2", raw_prompt: MESSAGE, repo: "acme/shop", path: null, agent: "claude-code", session_id: "s2", queued_for: "own", typed: true, agent_said: "The page is ready." });
      expect(await read({ rules: [] }, { rules: [] })).toEqual([LINE]);
      // What it has written itself is compared with the message once more.
      const [alone, again, ...more] = stub.proofread.map((request) => questions(request)[1]!.content);
      expect(alone).toContain("None. A first reader found nothing that lasts");
      expect([again!.includes(`1. ${LINE}`), again!.includes("None. A first reader"), more]).toEqual([true, false, []]);
      expect(JSON.stringify(stub.aboutLasting.map(({ body }) => body))).toContain(`1. ${LINE}`);
      expect(stub.aboutTaste).toHaveLength(0);
    });

    it.each([["an errand", { notes: [{ note: 1, kind: "errand" }] }, "He says", overlooked], ["found without a thought", { notes: [] }, "", overlooked],
      ["the agent's, because he only says ok to it", { notes: [] }, "He says", { notes: [], left_out: [{ text: LINE, words: "ok" }] }],
      ["the agent's, because he only says sounds good to it", { notes: [] }, "He says", { notes: [], left_out: [{ text: LINE, words: "sounds good" }] }],
      ["the agent's, because he only says no thanks to it", { notes: [] }, "He says", { notes: [], left_out: [{ text: LINE, words: "no thanks" }] }]])("saves nothing that is %s", async (_, lasting, thoughts, corrected) => {
      Object.assign(stub, { corrected, lasting, thoughts });
      enqueueExtractRulesFromPrompt(db, { prompt_id: "m-2", raw_prompt: "ok sounds good, no thanks, what is the idea here?", repo: "acme/shop", path: null, agent: "claude-code", session_id: "s2", queued_for: "own", agent_said: "Shall Drita own the support queue? Just say ok." });
      expect(await read({ rules: [] }, { rules: [] })).toEqual([]);
      expect(listTasks(db, { status: "pending" })).toHaveLength(0);
    });

    it("takes no sentence of the agent from his ok when it finds something else, too", async () => {
      stub.corrected = { notes: [], left_out: [{ text: LINE, words: "Drita owns the support queue now" }, { text: "Backups are always encrypted.", words: "ok" }] };
      closeDb();
      db = freshOwnStore();
      enqueueExtractRulesFromPrompt(db, { prompt_id: "m-2", raw_prompt: `ok, and ${MESSAGE}`, repo: "acme/shop", path: null, agent: "claude-code", session_id: "s2", queued_for: "own", typed: true, agent_said: "Backups should always be encrypted. Shall I go on?" });
      expect(await read({ rules: [] }, { rules: [] })).toEqual([LINE]);
      expect(stub.proofread).toHaveLength(2);
    });

    it.each(["no sounds please", "this is not good", "don't go on", "no, keep it", "no"])("takes %j for more than an ok", async (words) => {
      stub.corrected = { notes: [], left_out: [{ text: LINE, words }] };
      closeDb();
      db = freshOwnStore();
      enqueueExtractRulesFromPrompt(db, { prompt_id: "m-2", raw_prompt: `ok the page is there, ${words}`, repo: "acme/shop", path: null, agent: "claude-code", session_id: "s2", queued_for: "own", typed: true, agent_said: "The page is ready. Shall I go on?" });
      expect(await read({ rules: [] }, { rules: [] })).toEqual([LINE]);
    });

    it("does not think about what an agent reports, what he picked on a card, a few words, and a long text", async () => {
      stub.corrected = overlooked;
      await read({ rules: [found(LINE)] }, { rules: [] });
      stub.proofread.length = 0;
      const others = [{ raw_prompt: MESSAGE, reported_by_agent: true }, { raw_prompt: "Push both commits to the main branch of the private manager repository", agent_said: "Where should I push?", picked: true as const }, { raw_prompt: "go on" }, { raw_prompt: `${MESSAGE} ${"Go on with the page. ".repeat(80)}` }];
      for (const [at, other] of others.entries()) {
        enqueueExtractRulesFromPrompt(db, { prompt_id: `o-${at}`, repo: "acme/shop", path: null, agent: "claude-code", session_id: "s2", queued_for: "own", ...other });
      }
      await read({ rules: [] }, { rules: [] });
      expect([stub.proofread.length, listTasks(db, { status: "pending" }).length]).toEqual([0, 0]);
    });
  });

  it("comes again later when the server goes away in between", async () => {
    stub.respond((request) => (isSecond(request) ? { status: 503, json: {} } : answer({ rules: [] })));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(listTasks(db, { status: "pending" })).toHaveLength(1);
  });

  it("is asked of no paid model", async () => {
    const asked: string[] = [];
    vi.stubEnv("OPENAI_API_KEY", "test-key-not-real");
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      asked.push(init.body);
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"rules":[]}' } }] }), { status: 200 });
    });
    closeDb();
    db = freshOwnStore();
    enqueueExtractRulesFromPrompt(db, { prompt_id: "m-2", raw_prompt: MESSAGE, repo: "acme/shop", path: null, agent: "claude-code", session_id: "s1" });
    await dispatchPendingTasks(db, { provider: "openai" });
    expect(asked).toHaveLength(1);
  });

  it("belongs to typed messages only, and to an answer with a list", () => {
    const question = { system: "a", user: "b" };
    const task = (kind: string) => ({ kind }) as MaintenanceTask;
    expect(secondLook(task("merge_duplicates"), question, { rules: [] })).toBeNull();
    expect(secondLook(task("extract_rules_from_prompt"), question, { dropped_reason: "nothing" })).toBeNull();
    expect(secondLook(task("extract_rules_from_prompt"), question, { rules: [{ text: "x" }] })).toBeNull();
    expect(secondLook(task("extract_rules_from_prompt"), question, { rules: [] })?.system).toBe("a");
  });
});
