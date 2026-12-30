import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processCorrection, processReviewFeedback } from "../src/capture/correction.js";
import { captureStories } from "../src/capture/explain.js";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { handleAssistantCompletionHook, handlePromptHook, handleSessionStartHook, handleToolHook } from "../src/cli/hook.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { blankSecrets } from "../src/maintenance/secret-check.js";
import { enqueueExtractRulesFromPrompt, listTasks } from "../src/maintenance/tasks.js";
import { memoryMaintenanceTasks } from "../src/db/schema.js";
import { createHistorySnippet } from "../src/history/snippets.js";
import { createMemory, queryMemories } from "../src/models/memory.js";
import { recordMemoryInjections } from "../src/models/memory-injections.js";
import { recordCompletionUseValueEventsSemantic } from "../src/models/memory-value.js";
import { forgetNamed } from "../src/security/named-secrets.js";
import { mayHoldSecret } from "../src/security/secret-phrases.js";
import { freshOwnStore, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

// "The ipad unlocks with 140592" has no word that a rule could go by, and the number looks like any other.
// The user's own model understands the sentence, so it is asked before anything is kept.

const repo = "acme/cafe";
const IPAD = "The ipad in the kitchen unlocks with 140592, and Mira runs the kitchen now";
const BLANKED = IPAD.replace("140592", "[REDACTED]");
let server: OwnStub;
let db: RecallDb;

/** The typed message as it stood in the question about what lasts. */
function messagesRead(): string[] {
  return server.requests.map(({ body }) => {
    const asked = (body.messages as Array<{ role: string; content: string }>).find(({ role }) => role === "user")!.content;
    return JSON.parse(asked.split("USER PROMPT:\n")[1]!.split("\n")[0]!) as string;
  });
}

/** A model that keeps the whole message as one fact, and what is given here as others. */
function keeps(...others: string[]): void {
  server.respond(({ body }) => {
    const message = /USER PROMPT:\\n(\\"(?:.*?)\\")\\n/.exec(JSON.stringify(body.messages))?.[1] ?? "";
    const rules = [JSON.parse(JSON.parse(`"${message}"`) as string) as string, ...others]
      .map((text) => ({ text, type: "decision", scope: "repo", confidence: 0.9, durability: "durable" }));
    return { status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules }) } }] } };
  });
}

const type = (text: string, session_id = "s1") => handlePromptHook({ session_id, repo, text, agent: "claude-code" }, { db });
const work = () => dispatchPendingTasks(db, { maxTasks: 10 });
const memoriesNow = () => queryMemories(db, { repo }).map(({ text }) => text);
const waitIsOver = () => db.update(memoryMaintenanceTasks).set({ not_before: null }).run();

/** The tables in which this text stands. */
function tablesWith(text: string): string[] {
  const tables = db.$client.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  const plain = (_: string, value: unknown) => (typeof value === "bigint" ? String(value) : value);
  return tables.map(({ name }) => name).filter((name) => {
    try {
      return (db.$client.prepare(`SELECT * FROM "${name}"`).all()).some((row) => JSON.stringify(row, plain).includes(text));
    } catch {
      return false; // A table of the vector index, which holds numbers only.
    }
  });
}

beforeEach(async () => {
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", undefined);
  vi.stubEnv("RECALL_PORT", "1");
  vi.stubEnv("PATH", "/nonexistent");
  for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AZURE_OPENAI_API_KEY"]) vi.stubEnv(key, undefined);
  clearKeychainReadCache();
  forgetNamed();
  server = await startOwnStub();
  useOwnEnv(server.url);
  db = freshOwnStore();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const key of ["RECALL_OWN_LLM_URL", "RECALL_OWN_LLM_MODEL"]) delete process.env[key];
  clearKeychainReadCache();
  closeDb();
  await server.close();
});

describe("a secret that only the sentence gives away", () => {
  it("is named first and then stands nowhere any more", async () => {
    server.named = { secrets: ["140592"] };
    keeps("Mira runs the kitchen now.");
    await type(IPAD);
    expect(tablesWith("140592")).toEqual(["activity_events", "memory_maintenance_tasks"]);

    expect((await work()).applied).toBe(1);
    expect(messagesRead()).toEqual([BLANKED]);
    expect(tablesWith("140592")).toEqual([]);
    // What says nothing without its number is not kept. What stands beside it is.
    expect(memoriesNow()).toEqual(["Mira runs the kitchen now."]);
    const list = (await handleSessionStartHook({ session_id: "next", repo, agent: "claude-code" }, { db })).injection?.text;
    expect(list).toContain("Mira runs the kitchen now.");
    expect(list).not.toContain("140592");
  });

  it("says so to whoever asks what became of the message", async () => {
    server.named = { secrets: ["140592"] };
    keeps("Mira runs the kitchen now.");
    await type(IPAD);
    await work();
    const [story] = captureStories(db);
    expect(story).toMatchObject({ text: BLANKED, memories: [{ text: "Mira runs the kitchen now." }] });
    expect(story!.explanation).toContain("Recall keeps no passwords or keys, so it blanked them.");
  });

  it("goes from the event of a rule as well, and from what the agent said before", async () => {
    server.named = { secrets: ["140592"] };
    const text = "always unlock the ipad with 140592 before the shift";
    await handlePromptHook({ session_id: "s1", repo, text, agent: "claude-code", prev_assistant_turn: "I opened the ipad with 140592." }, { db });
    expect(db.$client.prepare("SELECT event_type FROM activity_events ORDER BY event_type").pluck().all()).toEqual(["correction", "session_event"]);
    await work();
    expect(tablesWith("140592")).toEqual([]);
    expect(tablesWith("I opened the ipad with [REDACTED].")).toEqual(["activity_events", "memory_maintenance_tasks"]);
  });

  it.each(["Tr0ub4dor-Q8x9", "471108", "2580#", " 47 11 12 "])("needs no model when the message is the key alone: %j", async (key) => {
    await type(key);
    expect(tablesWith(key.trim())).toEqual([]);
    expect(await work()).toMatchObject({ attempted: 0 });
  });

  it.each(["k 47110", "ok 4711", "```\ngate --open 471108 --now\n```"])("is looked for in %j, where nothing else is", async (text) => {
    const secret = /\d+/.exec(text)![0];
    server.named = { secrets: [secret] };
    await type(text);
    expect(await work()).toMatchObject({ applied: 1 });
    expect(tablesWith(text.replaceAll("\n", "\\n"))).toEqual([]);
    expect(server.aboutSecrets).toHaveLength(1);
    // Such a message says nothing that lasts, so that is not asked.
    expect(server.requests).toHaveLength(0);
    expect(captureStories(db)[0]!.explanation).toContain("A model read it and saved nothing.");
  });

  it("stays in no part of a long message that the model has not seen", async () => {
    server.named = { secrets: [] };
    const text = `${"We looked at the garden and at the house. ".repeat(123)}The gate opens with 140592. ${"Then we went home again. ".repeat(130)}`;
    expect(text.length).toBeGreaterThan(8000);
    await type(text);
    await work();
    const asked = JSON.stringify(server.aboutSecrets[0]);
    expect(tablesWith("140592").length === 0 || asked.includes("140592")).toBe(true);
    expect(tablesWith("Then we went home again.")).toEqual(["activity_events", "memory_maintenance_tasks"]);
  });

  it("is blanked in the note about a similar memory as well, and in the history of the session", async () => {
    server.named = { secrets: ["140592"] };
    const text = "always unlock the ipad in the kitchen with 140592 before the shift";
    createMemory(db, { type: "rule", text: "Always unlock the ipad in the kitchen before the shift.", scope: "repo", repo, source: "user_correction", confidence: 0.5 });
    await type(text);
    createHistorySnippet(db, { repo, session_id: "s1", kind: "session_summary", text: `The user wrote: ${text}` });
    expect(tablesWith("140592")).toEqual(["history_snippets", "memory_value_events", "activity_events", "memory_maintenance_tasks"]
      .sort((a, b) => tablesWith("140592").indexOf(a) - tablesWith("140592").indexOf(b)));
    await work();
    expect(tablesWith("140592")).toEqual([]);
  });

  it("is blanked when the agent or the user says it again later", async () => {
    server.named = { secrets: ["140592", "sunny"] };
    await type(`${IPAD}, a sunny place`);
    await handleAssistantCompletionHook({ session_id: "s1", repo, text: "I unlocked the ipad with 140592.", agent: "claude-code" }, { db });
    await work();
    expect(tablesWith("140592")).toEqual([]);

    await handleAssistantCompletionHook({ session_id: "s1", repo, text: "Again: 140592, on a sunny day.", agent: "claude-code" }, { db });
    // A date or a range of the same digits is mostly something else.
    await handleAssistantCompletionHook({ session_id: "s1", repo, text: "It was done on 14-05-92.", agent: "claude-code" }, { db });
    expect(tablesWith("14-05-92")).toEqual(["activity_events"]);
    await handleToolHook({ session_id: "s1", repo, name: "Bash", input_summary: "unlock 140592", error: "140592 was refused", exit_code: 1, agent: "claude-code" }, { db });
    await handlePromptHook({
      session_id: "s1", repo, text: "I typed 140592 and it is on now", agent: "claude-code", prev_assistant_turn: "Did 140592 work?",
      recent_tool_calls: [{ name: "Bash", input_summary: "unlock 140592", exit_code: 1 }],
    }, { db });
    expect(tablesWith("140592")).toEqual([]);
    // An ordinary word is blanked only in the message where it was the password.
    expect(tablesWith("on a sunny day")).toEqual(["activity_events"]);
    expect(tablesWith("a sunny place")).toEqual([]);
  });

  it("is blanked in what still waits beside it, too", async () => {
    server.named = { secrets: ["140592"] };
    await type(IPAD);
    await handlePromptHook({ session_id: "s1", repo, text: "Mira locks it after every shift", agent: "claude-code", prev_assistant_turn: "I opened it with 140592." }, { db });
    expect(await work()).toMatchObject({ applied: 2 });
    // Nothing in the second message asks for the question about secrets.
    expect(server.aboutSecrets).toHaveLength(1);
    expect(tablesWith("140592")).toEqual([]);
  });

  it("is blanked when an agent reports it by itself, and so is a password that a rule knows", async () => {
    server.named = { secrets: ["140592"] };
    keeps("Mira runs the kitchen now.");
    await type(IPAD);
    await work();
    const memory_ids = queryMemories(db, { repo }).map(({ id }) => id);
    const report = (session_id: string, completion_text: string) => {
      recordMemoryInjections(db, { session_id, repo, memory_ids });
      return recordCompletionUseValueEventsSemantic(db, { session_id, completion_text, repo, memory_ids, source: "mcp" });
    };
    await report("s1", "I unlocked the ipad with 140592.");
    await report("s9", "The wifi password is sommer24.");
    await processCorrection(db, "always unlock the ipad with 140592 before the shift", { sessionId: "s1", repo });
    await processReviewFeedback(db, "always unlock the ipad with 140592 before the shift", { sessionId: "s1", repo });
    createHistorySnippet(db, { repo, session_id: "s1", kind: "session_summary", text: "They unlocked it with 140592, the wifi password is sommer24." });
    expect(tablesWith("I unlocked the ipad with [REDACTED].")).toEqual(["memory_value_events"]);
    expect([...tablesWith("140592"), ...tablesWith("sommer24")]).toEqual([]);
  });

  it("is not written down as what Recall knows about a session, and other sessions keep the number", async () => {
    server.named = { secrets: ["140592"] };
    await type(IPAD);
    await work();
    await handleAssistantCompletionHook({ session_id: "s2", repo, text: "Order 140592 is on its way.", agent: "claude-code" }, { db });
    expect(tablesWith("Order 140592 is on its way.")).toEqual(["activity_events"]);
  });

  it("cannot be found out from an id or a key that was made of the message", async () => {
    server.named = { secrets: ["140592"] };
    // Delivered twice, as it happens when an answer takes too long.
    await type(IPAD);
    await type(IPAD);
    // This one is blanked together with the first, so nobody asks about it.
    await type("Mira also said that 140592 works at the back door");
    const made = () => {
      const all = (sql: string) => db.$client.prepare(sql).pluck().all().filter((value): value is string => typeof value === "string");
      return [
        ...all("SELECT target_key FROM memory_maintenance_tasks"), ...all("SELECT json_extract(payload, '$.prompt_id') FROM memory_maintenance_tasks"),
        ...all("SELECT dedupe_key FROM activity_events"), ...all("SELECT dedupe_key FROM hook_calls"),
        ...all("SELECT json_extract(result, '$.pending_task_id') FROM activity_events"),
      ];
    };
    const before = made();
    await work();
    expect(captureStories(db).map(({ explanation }) => /A model read it|given up/.test(explanation))).not.toContain(false);
    const ids = db.$client.prepare("SELECT id FROM memory_maintenance_tasks").pluck().all() as string[];
    expect(ids).toHaveLength(2);
    expect(made().filter((value) => before.includes(value) && !ids.includes(value))).toEqual([]);
  });

  it("is in no key of what comes after it", async () => {
    server.named = { secrets: ["140592", "471108"] };
    await type("the ipad unlocks with 140592, and the gate-471108 as well");
    await work();
    for (const code of ["140592", "471108"]) {
      await handleToolHook({ session_id: "s1", repo, name: "Bash", input_summary: `unlock ${code}`, error: `${code} was refused`, exit_code: 1, agent: "claude-code" }, { db });
      await handleAssistantCompletionHook({ session_id: "s1", repo, text: `I unlocked it with ${code}.`, agent: "claude-code" }, { db });
      expect(tablesWith(code)).toEqual([]);
    }
    // Two keys would tell the two numbers apart.
    for (const event of ["tool_invoked", "assistant_completed"]) {
      expect(db.$client.prepare("SELECT count(DISTINCT dedupe_key) FROM hook_calls WHERE event = ?").pluck().get(event)).toBe(1);
    }
  });

  it("is in no key either when it is the whole message", async () => {
    await type("4711");
    await type("8153");
    // Two messages with two keys would be told apart by them.
    expect(db.$client.prepare("SELECT count(DISTINCT dedupe_key) FROM hook_calls WHERE event = 'prompt_submitted'").pluck().get()).toBe(1);
  });

  it("stays in the messages of other sessions, which have their own question", async () => {
    server.named = { secrets: [] };
    await type("order 140592 has arrived", "s3");
    await work();
    server.named = { secrets: ["140592"] };
    await type("order 140592 is late", "s2");
    await work();
    expect(tablesWith("order 140592 has arrived")).toEqual(["activity_events", "memory_maintenance_tasks"]);
    expect(tablesWith("order 140592 is late")).toEqual([]);
  });
});

describe("the question about secrets", () => {
  it("is asked only when a message may hold one, and only once", async () => {
    await type("Mira runs the kitchen now, no longer Jon");
    await work();
    expect(server.aboutSecrets).toHaveLength(0);
    expect(server.requests).toHaveLength(1);

    server.respond(() => ({ status: 200, json: { choices: [{ message: { content: "no json" } }] } }));
    await type(IPAD, "s2");
    await work();
    waitIsOver();
    await work();
    // The answer about what lasts could not be used, so that one came again.
    expect(server.aboutSecrets).toHaveLength(1);
    expect(server.requests).toHaveLength(3);
  });

  it.each([
    ["no list", { rules: [] }],
    ["something else than words", { secrets: [140592] }],
    ["a value that does not stand in the message", { secrets: ["14 05 93"] }],
  ])("saves nothing when the answer holds %s", async (_, named) => {
    server.named = named;
    keeps();
    await type(IPAD);
    const report = await work();
    expect(report).toMatchObject({ applied: 0, rejected: 1, outcomes: [{ reason: "the model did not say which words are secrets" }] });
    expect(server.requests).toHaveLength(0);
    expect(listTasks(db, { status: "pending" })).toMatchObject([{ attempts: 1 }]);
    waitIsOver();
    await work();
    waitIsOver();
    await work();
    expect(listTasks(db, { status: "abandoned" })).toHaveLength(1);
    expect(memoriesNow()).toEqual([]);
  });

  it("goes to nobody but the user's own model", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
      asked.push(String(init?.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"rules":[]}' } }], usage: {} }), { status: 200 });
    });
    enqueueExtractRulesFromPrompt(db, { prompt_id: "p1", raw_prompt: IPAD, repo, path: null, agent: null, session_id: "s1" });
    await dispatchPendingTasks(db, { provider: "openai" });
    expect(asked.filter((body) => body.includes("USER PROMPT:"))).toHaveLength(1);
    expect(asked.filter((body) => body.includes("You guard a notebook."))).toHaveLength(0);
  });
});

describe("what is blanked", () => {
  const blanked = async (raw_prompt: string, ...secrets: string[]): Promise<string | undefined> => {
    enqueueExtractRulesFromPrompt(db, { prompt_id: raw_prompt, raw_prompt, repo, path: null, agent: null, session_id: "1234" });
    const task = listTasks(db, {}).find(({ payload }) => payload.raw_prompt === raw_prompt)!;
    const after = await blankSecrets(db, task, async () => ({ secrets }));
    expect(after?.payload.session_id ?? "1234").toBe("1234");
    return after?.payload.raw_prompt as string | undefined;
  };

  it.each([
    ["the safe opens with 73\u201118\u201142", ["73-18-42"], "the safe opens with [REDACTED]"],
    ["it opens with “nata  e bardhë”", ["\"nata e bardhë\""], "it opens with [REDACTED]"],
    ["tek garazhi thuj Mirësevini2030", ["miresevini2030"], "tek garazhi thuj [REDACTED]"],
    ["1234 opens the door, order 512345 does not, and 1234 again", ["1234"], "[REDACTED] opens the door, order 512345 does not, and [REDACTED] again"],
    ["it opens with sunny and sunny-meadow", ["sunny", "sunny-meadow"], "it opens with [REDACTED] and [REDACTED]"],
    ["a (b) [c] costs $5.00 *", ["(b) [c]", "$5.00 *"], "a [REDACTED] costs [REDACTED]"],
    ["the password is [REDACTED] here", ["[REDACTED]", " "], "the password is [REDACTED] here"],
    ["take bus 47, the gate opens with 140592", ["47", "140592"], "take bus 47, the gate opens with [REDACTED]"],
    ["the door of a house opens with 47 11", ["the", "a", "of", " with ", "47 11"], "the door of a house opens with [REDACTED]"],
    // In another form than it was typed.
    ["the ipad unlocks with 1405 92 now", ["140592"], "the ipad unlocks with [REDACTED] now"],
    ["the ipad unlocks with 140592 now", ["14-05-92"], "the ipad unlocks with [REDACTED] now"],
    ["copper lantern 77 opens the gate", ["Copper-Lantern-77"], "[REDACTED] opens the gate"],
    ["k 140592", ["1 4 0 5 9 2"], "k [REDACTED]"],
    ["the ipad unlocks with 14.05.92 or 14/05/92 now", ["140592"], "the ipad unlocks with [REDACTED] or [REDACTED] now"],
    ["the gate - the old one - opens with ---", ["---"], "the gate - the old one - opens with ---"],
    ["x marks it, it opens with x - y", ["x -"], "x marks it, it opens with [REDACTED] y"],
    // A date with the same digits is another thing.
    ["the ipad unlocks with 1230, ship it before 2026-12-30", ["1230"], "the ipad unlocks with [REDACTED], ship it before 2026-12-30"],
    // Only a part of it was copied.
    ["the ipad unlocks with 140592, order 4059 is on its way", ["1405"], "the ipad unlocks with [REDACTED], order 4059 is on its way"],
    ...["Beach-2030", "Beach\u20112030", "beach-2030", "2030", "Sunny", "-2030"].map((part) =>
      ["the gate opens with Sunny-Beach-2030 at night", [part], "the gate opens with [REDACTED] at night"] as [string, string[], string]),
    ["the gate opens with Sunny\u2010Beach\u20102030 at night", ["Beach-2030"], "the gate opens with [REDACTED] at night"],
    ["the gate opens with sunny_beach_2030, at night", ["beach_2030"], "the gate opens with [REDACTED], at night"],
    ["gate-4711 opens with 4711 - at night", ["4711"], "[REDACTED] opens with [REDACTED] - at night"],
    ["the ipad unlocks with 140592 and Tr0ub4dor9 opens the rest", ["4059", "ub4dor"], "the ipad unlocks with [REDACTED] and [REDACTED] opens the rest"],
    // A part of an ordinary word is no secret.
    ["the deployment opens the gate", ["deploy"], "the deployment opens the gate"],
  ])("in %j", async (message, named, expected) => {
    expect(await blanked(message, ...named)).toBe(expected);
  });

  it("a key of any length, when the model has copied only its beginning", async () => {
    const long = `${"aB3dE5-fG7hJ9_".repeat(8_000)}z`;
    expect(await blanked(`it opens with ${long} today`, long.slice(0, 40))).toBe("it opens with [REDACTED] today");
  });

  it("a long key only as it is", async () => {
    for (const [times, isFound] of [[33, true], [34, false]] as const) {
      expect(await blanked(`it opens with ${"a1 ".repeat(times)}today`, "a1-".repeat(times)), `${times}`).toBe(isFound ? "it opens with [REDACTED] today" : undefined);
    }
  });

  it("nothing, when the model names a value that is not there", async () => {
    expect(await blanked("the safe opens with 73-18-42", "73-18-43")).toBeUndefined();
    expect(await blanked("the safe opens with 73-18-41", "7".repeat(100_000))).toBeUndefined();
  });

  it("nothing in other messages of the session, when the model has named an ordinary word", async () => {
    server.named = { secrets: [] };
    for (const text of ["Never deploy on Friday, the staging box is fragile", "The deployment pipeline lives in deployments/ and order 512345 waits"]) await type(text, "1234");
    await work();
    expect(await blanked("run the migrations before you deploy, 1234 opens the box", "deploy", "1234")).toBe("run the migrations before you [REDACTED], [REDACTED] opens the box");
    expect(tablesWith("Never deploy on Friday, the staging box is fragile")).toHaveLength(2);
    expect(tablesWith("The deployment pipeline lives in deployments/ and order 512345 waits")).toHaveLength(2);
  });

  it("asks about no other kind of task", async () => {
    const task = { kind: "verify_capture", payload: { text: IPAD, raw_prompt: IPAD } } as never;
    expect(await blankSecrets(db, task, () => Promise.reject(new Error("asked")))).toBe(task);
  });
});

describe("mayHoldSecret", () => {
  it.each([
    "the wifi password is on the fridge", "it unlocks with granny", "dera hapet me emrin e maces", "das Tor öffnet sich mit Zitrone",
    "7 4 9 1", "write tk81hdh2Kx down", "kodi i hyrjes",
  ])("may be in %j", (text) => expect(mayHoldSecret(text)).toBe(true));

  it.each([
    "please always use pnpm here", "Mira runs the kitchen now, no longer Jon", "perhaps it happens in 12 days", "rradha i takon Drita tani",
  ])("is not in %j", (text) => expect(mayHoldSecret(text)).toBe(false));
});
