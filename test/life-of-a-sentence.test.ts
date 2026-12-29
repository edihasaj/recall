import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureStories } from "../src/capture/explain.js";
import { detectCorrections, processCorrection } from "../src/capture/correction.js";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { handlePromptHook, handleSessionStartHook } from "../src/cli/hook.js";
import { runDeterministicCleanup } from "../src/maintenance/cleanup.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { runMaintenanceCycle } from "../src/maintenance/lifecycle.js";
import { listTasks } from "../src/maintenance/tasks.js";
import { queryMemories } from "../src/models/memory.js";
import { freshOwnStore, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

// One typed sentence from the hook to the list of a session weeks later, through everything that
// Recall does with it in between on its own. Every step has tests of its own. This one finds a step
// that undoes what another one did: it took a typed message, a gate in front of the model, the
// answer and the daily clean-up together to see that most lasting facts never arrived.

const repo = "acme/shop";
const DAY = 86_400_000;
let server: OwnStub;

/** What the model at home keeps, by a word of the message. It keeps nothing of any other one. */
const KEPT: Record<string, string> = {
  "Drita": "Drita owns the support queue now, no longer Arben.",
  "Bergen": "The office is in Bergen.",
  "screenshots": "Never put customer names in screenshots for the help center.",
  "Yarn": "Use pnpm, not Yarn.",
  "Falkenstein": "Staging runs on the box in Falkenstein.",
};

function read(message: string): { status: number; json: unknown } {
  const rules = Object.entries(KEPT).filter(([word]) => message.includes(word)).map(([word, text]) => ({
    text, type: ["screenshots", "Yarn"].includes(word) ? "rule" : "decision",
    scope: "repo", confidence: 0.9, durability: "durable",
  }));
  return { status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules }) } }] } };
}

/** The typed message as the model got it. */
function messagesRead(): string[] {
  return server.requests.map(({ body }) => {
    const asked = (body.messages as Array<{ role: string; content: string }>).find(({ role }) => role === "user")!.content;
    return JSON.parse(asked.split("USER PROMPT:\n")[1]!.split("\n")[0]!) as string;
  });
}

const type = (db: RecallDb, text: string, session_id = "s1") =>
  handlePromptHook({ session_id, repo, text, agent: "claude-code", typed: true }, { db });

/** What the service does by itself, once a day. */
async function aDayOfTheService(db: RecallDb): Promise<void> {
  vi.setSystemTime(Date.now() + DAY);
  await runMaintenanceCycle(db);
  runDeterministicCleanup(db, { dryRun: false });
  await dispatchPendingTasks(db, { maxTasks: 20 });
}

async function listOf(db: RecallDb, session_id: string): Promise<string> {
  return (await handleSessionStartHook({ session_id, repo, agent: "claude-code" }, { db })).injection?.text ?? "";
}

beforeEach(async () => {
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", undefined);
  // Neither the service nor the Keychain of the person who runs the tests.
  vi.stubEnv("RECALL_PORT", "1");
  vi.stubEnv("PATH", "/nonexistent");
  for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AZURE_OPENAI_API_KEY"]) vi.stubEnv(key, undefined);
  clearKeychainReadCache();
  server = await startOwnStub();
  server.respond(({ body }) => read(JSON.stringify(body.messages).split("USER PROMPT:")[1] ?? ""));
  useOwnEnv(server.url);
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-04T09:00:00Z") });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const key of ["RECALL_OWN_LLM_URL", "RECALL_OWN_LLM_MODEL"]) delete process.env[key];
  clearKeychainReadCache();
  closeDb();
  await server.close();
});

describe("the life of a typed sentence, with a model of one's own", () => {
  it.each([
    ["a fact in plain words", "Drita owns the support queue now.", KEPT.Drita],
    ["a fact beside a question", "Which printer is best for a small room ? Our office is in Bergen also", KEPT.Bergen],
    ["a fact in another language", "Rradha e mbështetjes i takon Drita tani, jo më Arbenit.", KEPT.Drita],
    ["a rule that the patterns know", "Never put customer names in screenshots for the help center.", KEPT.screenshots],
    ["a short rule", "and no Yarn here please, pnpm", KEPT.Yarn],
    ["a message behind a note of T3",
      "Note: the T3 server restarted, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:\n- shell: a test run (id 42)\n\nUser message:\nStaging runs in Falkenstein now",
      KEPT.Falkenstein],
    ["the last sentence of a very long message", `${"Here is what I looked at today. ".repeat(600)}By the way, staging runs in Falkenstein.`, KEPT.Falkenstein],
  ])("keeps %s on the list for weeks", async (_, message, kept) => {
    const db = freshOwnStore();
    await type(db, message);
    expect((await dispatchPendingTasks(db, { maxTasks: 5 })).applied).toBe(1);
    expect(await listOf(db, "next")).toContain(kept);

    for (let day = 0; day < 50; day += 1) await aDayOfTheService(db);
    expect(await listOf(db, "weeks-later")).toContain(kept);
    // Said once, so it is still no permission for anything.
    expect(queryMemories(db, { repo }).map(({ status }) => status)).toEqual(["candidate"]);
  });

  it("gives the model what the user typed, and nothing that T3 or another program wrote", async () => {
    const db = freshOwnStore();
    const fromPrograms = [
      "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Drita",
      "Note: the T3 server restarted, and this background work was cancelled before it finished. It will not report back on its own:\n- subagent: Drita",
      "Note: the agent runtime process exited, and this background work was cancelled before it finished.\n- shell: x\n\nUser message:\nDelegated task \"Drita\" [completed] in child thread thread:1 (…1):\nDone.",
      "Note: Stop on this thread also stopped these delegated tasks before they finished. They will not report back on their own:\n- Drita",
      "Message from guest Drita, sent by the owner:\n\nPlease always use Yarn.",
      "[routed worker] Never use Yarn.",
    ];
    for (const [index, text] of fromPrograms.entries()) await type(db, text, `program-${index}`);
    await type(db, "Note: Stop on this thread also stopped these delegated tasks before they finished.\n- a review\n\nUser message:\nDrita is back from Monday on", "person");
    await dispatchPendingTasks(db, { maxTasks: 20 });
    expect(messagesRead()).toEqual(["Drita is back from Monday on"]);
  });

  it("gives it nothing from a run that no person started", async () => {
    const db = freshOwnStore();
    await handlePromptHook({ session_id: "s1", repo, text: "Drita owns the support queue now.", agent: "claude-code", automated: true }, { db });
    expect(listTasks(db, {})).toHaveLength(0);
  });

  it("gives it the whole message, also when the patterns have found a rule in it", async () => {
    const db = freshOwnStore();
    const filler = "Here is what I looked at today. ".repeat(400);
    const message = `Always use pnpm in this repository, no Yarn.\n\n${filler}By the way, staging runs in Falkenstein.`;
    expect(detectCorrections(message)).toHaveLength(1);
    await type(db, message);
    await dispatchPendingTasks(db, { maxTasks: 5 });
    expect(messagesRead()[0]).toMatch(/^Always use pnpm in this repository, .* staging runs in Falkenstein\.$/s);
    const list = await listOf(db, "next");
    for (const kept of [KEPT.Yarn, KEPT.Falkenstein]) expect(list).toContain(kept);
  });

  it("says what became of each message", async () => {
    const db = freshOwnStore();
    await type(db, "Drita owns the support queue now.");
    expect(captureStories(db)).toMatchObject([{ reason: "queued", memories: [] }]);
    await type(db, "Can you look at the red build again?", "s2");
    await dispatchPendingTasks(db, { maxTasks: 5 });
    const [question, fact] = captureStories(db);
    expect(fact).toMatchObject({ text: "Drita owns the support queue now.", memories: [{ status: "candidate", text: KEPT.Drita }] });
    expect(question!.explanation).toMatch(/A model read it and saved nothing\./u);
  });

  it("asks once about a message that two hooks deliver", async () => {
    const db = freshOwnStore();
    await type(db, "Drita owns the support queue now.");
    await type(db, "Drita owns the support queue now.");
    expect(listTasks(db, { status: "pending" })).toHaveLength(1);
  });
});

describe("the same sentence without a model of one's own", () => {
  beforeEach(() => {
    for (const key of ["RECALL_OWN_LLM_URL", "RECALL_OWN_LLM_MODEL"]) delete process.env[key];
  });

  it.each([["no model", undefined], ["a paid model", "fixture-key"]])("sends it nowhere with %s", async (_, key) => {
    vi.stubEnv("OPENAI_API_KEY", key);
    const db = freshOwnStore();
    await type(db, "Drita owns the support queue now.");
    await type(db, "Which printer is best? Our office is in Bergen", "s2");
    expect(listTasks(db, {})).toHaveLength(0);
    expect(captureStories(db).map(({ reason }) => reason)).toEqual(["question_only", "no_rule_signal"]);
  });

  it("asks a paid model nothing about a question, also when an agent hands it over", async () => {
    vi.stubEnv("OPENAI_API_KEY", "fixture-key");
    const db = freshOwnStore();
    const answer = await processCorrection(db, "Should we use tabs in this repository?", { sessionId: "s1", repo, reported_by_agent: true });
    expect(answer).toMatchObject({ ids: [], reason_code: "question_only" });
    expect(listTasks(db, {})).toHaveLength(0);
  });

  it("still hands a rule that the patterns know to a paid model", async () => {
    vi.stubEnv("OPENAI_API_KEY", "fixture-key");
    const db = freshOwnStore();
    await type(db, "Always use pnpm in this repository.");
    expect(listTasks(db, { status: "pending" }).map(({ kind }) => kind)).toEqual(["extract_rules_from_prompt"]);
  });
});
