import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processCorrection } from "../src/capture/correction-capture.js";
import { captureStories } from "../src/capture/explain.js";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { memoryMaintenanceTasks } from "../src/db/schema.js";
import { handleAssistantCompletionHook, handlePromptHook } from "../src/hooks/hook-handlers.js";
import { readClaudeCodePromptInputFromStdin, readCodexPromptInputFromStdin } from "../src/hooks/hook-input.js";
import { handleAgentHttpHook } from "../src/hooks/http-agent.js";
import { buildPrompt } from "../src/maintenance/dispatcher-prompts.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { abandonClaimedTask, abandonInvalidOpenTasks, abandonOverAttemptTasks, claimTask, expireStalePendingTasks, listTasks } from "../src/maintenance/tasks.js";
import { createMemory, queryMemories } from "../src/models/memory.js";
import type { MaintenanceTask } from "../src/types.js";
import { clearOwnEnv, freshOwnStore, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

// "Not on elm, keep that one clean" is about the exporter only for somebody who has read the question before it.

const repo = "acme/shop";
const ASKED = "The exporter is written. Shall it run on elm, next to the database, or on ash?";
const ANSWER = "not on elm, keep that one clean";
let stub: OwnStub;
let db: RecallDb;
let dir: string;
/** Another one for each test, because a PIN that was named stays named for its session. */
let session_id = "";
let count = 0;

beforeEach(async () => {
  session_id = `today-${count += 1}`;
  dir = mkdtempSync(join(tmpdir(), "recall-agent-said-"));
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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearOwnEnv();
  clearKeychainReadCache();
  rmSync(dir, { recursive: true, force: true });
});

let files = 0;
/** A session of Claude Code in which the agent wrote this last. */
function session(said: string): string {
  const file = join(dir, `session-${files += 1}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: said }] } })}\n`);
  return file;
}
const type = (text: string, transcript_path?: string) =>
  handlePromptHook({ text, transcript_path, repo, session_id, agent: "claude-code", typed: true }, { db });
const waiting = () => listTasks(db, { status: "pending" }).filter(({ kind }) => kind === "extract_rules_from_prompt").map(({ payload }) => payload as Record<string, unknown>);
const everythingKept = (): string => {
  const { $client } = db as unknown as { $client: { prepare(sql: string): { all(): Array<Record<string, unknown>> } } };
  return $client.prepare("select name from sqlite_master where type = 'table' and name not like '%_fts%'").all()
    .map(({ name }) => { try { return JSON.stringify($client.prepare(`select * from "${String(name)}"`).all()); } catch { return ""; } }).join("\n");
};

const texts = () => queryMemories(db, { repo }).map(({ text }) => text);
/** A model that finds these rules. */
function finds(...rules: object[]): void {
  const found = rules.map((rule) => ({ type: "decision", scope: "repo", confidence: 0.9, durability: "durable", ...rule }));
  stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules: found }) } }] } }));
}

describe("a short answer", () => {
  it("is read together with what the agent wrote before it", async () => {
    await type(ANSWER, session(ASKED));
    expect(waiting()).toMatchObject([{ raw_prompt: ANSWER, agent_said: ASKED, queued_for: "own" }]);
    await dispatchPendingTasks(db, { provider: "own" });
    const [{ body }] = stub.requests as unknown as Array<{ body: { messages: Array<{ content: string }> } }>;
    expect(body!.messages[1]!.content).toContain(`WHAT THE AGENT WROTE BEFORE IT:\n${JSON.stringify(ASKED)}\n\nUSER PROMPT:\n${JSON.stringify(ANSWER)}`);
  });

  it("is kept without what the agent wrote", async () => {
    finds({ text: "The exporter does not run on elm.", durability_evidence: "not on elm" });
    await type(ANSWER, session(ASKED));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(texts()).toEqual(["The exporter does not run on elm."]);
    expect(everythingKept()).toContain(ANSWER);
    expect(everythingKept()).not.toContain("next to the database");
  });

  it("saves nothing that only the agent wrote, whatever the model says", async () => {
    finds(
      { text: "The database is on elm.", durability_evidence: "elm, next to the database" },
      { text: "The exporter is written.", durability_evidence: null },
      { text: "The exporter does not run on elm.", durability_evidence: "Not on Elm – keep that one clean" },
    );
    await type(ANSWER, session(ASKED));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(texts()).toEqual(["The exporter does not run on elm."]);
  });

  it("keeps nothing of what the model set aside, and still says what came of the message", async () => {
    finds({ text: "The exporter does not run on elm.", durability_evidence: "not on elm", rationale: "He answers whether it runs next to the database." }, { text: "The exporter runs next to the database today.", durability: "ephemeral", durability_evidence: ANSWER });
    await type(ANSWER, session(ASKED));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(everythingKept()).not.toContain("next to the database");
    expect(captureStories(db).map(({ memories }) => memories.map(({ text }) => text))).toEqual([["The exporter does not run on elm."]]);
    // Read alone, the whole answer stays, as before.
    await type("keep the other one clean as well");
    await dispatchPendingTasks(db, { provider: "own" });
    expect(everythingKept()).toContain("next to the database today");
  });

  it("leaves no trace of the agent's words in the file either", async () => {
    // Long enough to need pages of its own, which are only set free later.
    await type(`${ANSWER}. ${"And the third one stays as it is. ".repeat(150)}`, session(`${"We looked at the garden wall. ".repeat(45)}${ASKED}`));
    const file = (): string => { db.$client.pragma("wal_checkpoint(TRUNCATE)"); return readFileSync(db.$client.name, "latin1"); };
    expect(file()).toContain("garden wall");
    await dispatchPendingTasks(db, { provider: "own" });
    expect(listTasks(db, {}).map(({ status }) => status)).toEqual(["completed"]);
    expect(file()).not.toContain("garden wall");
  });

  it("is read that way too when it looks like a correction", async () => {
    await type("no, always put that one on ash", session(ASKED));
    expect(waiting()).toMatchObject([{ agent_said: ASKED }]);
  });

  it("leaves nothing of what the agent wrote, however the question ends", async () => {
    const set = (values: object) => db.update(memoryMaintenanceTasks).set(values).run();
    const dispatch = () => dispatchPendingTasks(db, { provider: "own" });
    const says = (content: string, status = 200) => stub.respond(() => ({ status, json: { choices: [{ message: { content } }] } }));
    const ends: Record<string, (id: string) => unknown> = {
      "given up": (id) => { claimTask(db, id, "somebody"); abandonClaimedTask(db, id, "somebody", "gone"); },
      "tried too often": () => { set({ attempts: 3 }); abandonOverAttemptTasks(db); },
      "too old": () => expireStalePendingTasks(db, 14, new Date(Date.now() + 15 * 86_400_000)),
      "of no project": () => { set({ repo: "Projects" }); abandonInvalidOpenTasks(db); },
      "refused by the server": () => { says("", 400); return dispatch(); },
      "not answered": () => { says("I do not know."); return dispatch(); },
    };
    for (const [how, end] of Object.entries(ends)) {
      closeDb();
      db = freshOwnStore();
      await type(ANSWER, session(ASKED));
      set({ max_attempts: 1 });
      expect(everythingKept(), how).toContain("next to the database");
      await end(listTasks(db, { status: "pending" })[0]!.id);
      expect(listTasks(db).map(({ status, completed_at }) => [status, typeof completed_at]), how).toEqual([["abandoned", "string"]]);
      expect(everythingKept(), how).toContain(ANSWER);
      expect(everythingKept(), how).not.toContain("next to the database");
    }
  });

  it("keeps it while the question comes again", async () => {
    stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: "I do not know." } }] } }));
    await type(ANSWER, session(ASKED));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(waiting()).toMatchObject([{ agent_said: ASKED }]);
  });

  it("is another one after another question, and the same one after the same", async () => {
    await type("the second one please", session("Red or blue?"));
    await type("the second one please", session("Red or blue?"));
    await type("the second one please", session("Large or small?"));
    expect(waiting().map(({ agent_said }) => agent_said).sort()).toEqual(["Large or small?", "Red or blue?"]);
  });

  it("is read alone when the agent wrote nothing before it", async () => {
    await type(ANSWER);
    await type("keep the other one clean too", join(dir, "none.jsonl"));
    expect(waiting().map((payload) => "agent_said" in payload)).toEqual([false, false]);
  });

  it("is read also when it is only a yes, but not when the agent had asked nothing", async () => {
    const question = "It is pushed. Shall I run the tests before every push from now on?";
    const rule = { text: "Run the tests before every push.", type: "rule", scope: "repo", confidence: 0.9, durability: "durable", durability_evidence: "po" };
    stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules: [rule] }) } }] } }));
    await type("yes", session("It is pushed."));
    expect(waiting()).toEqual([]);
    await type("po", session(question));
    expect(waiting()).toMatchObject([{ raw_prompt: "po", agent_said: question }]);
    await dispatchPendingTasks(db, { provider: "own" });
    const [saved] = queryMemories(db, { repo });
    expect(saved).toMatchObject({ text: "Run the tests before every push.", evidence: [{ context: "po", typed: true }] });
    expect(saved!.evidence[0]).not.toHaveProperty("own_words");
  });

  it("is not read when it is only a no and the agent was at work", async () => {
    const asked = session("Shall I switch every repo from now on? I look at the lockfile first.");
    appendFileSync(asked, `${JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash" }] } })}\n`);
    await type("no", asked);
    expect(waiting()).toEqual([]);
    await type(ANSWER, asked);
    expect(waiting()).toMatchObject([{ raw_prompt: ANSWER, agent_said: "Shall I switch every repo from now on? I look at the lockfile first." }]);
  });

  it("is read also when it is a mere number, which might as well be a PIN", async () => {
    finds({ text: "Old drafts are deleted after 120 days.", durability_evidence: "120" });
    await type("120", session("The cleanup runs. After how many days shall it delete old drafts from now on?"));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(texts()).toEqual(["Old drafts are deleted after 120 days."]);
  });

  it("comes without the passwords in what the agent wrote", async () => {
    await type(ANSWER, session(`The key is sk-ant-api03-${"a".repeat(80)}. Shall it run on elm?`));
    expect(waiting()[0]!.agent_said).toBe("The key is [REDACTED]. Shall it run on elm?");
  });
});

describe("what the agent wrote", () => {
  it("comes without the PIN that only the sentence of the user gives away", async () => {
    stub.named = (asked: string) => ({ secrets: asked.includes('"yes, the ipad') ? ["140592"] : [] });
    await type("yes, the ipad unlocks with 140592", session("The ipad is set up. Is 140592 right?"));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(stub.requests).toHaveLength(1);
    expect(JSON.stringify(stub.requests)).toContain("Is [REDACTED] right?");
    expect(JSON.stringify(stub.requests)).not.toContain("140592");
  });

  it("comes without a PIN that only the agent wrote, and the same number of the user stays", async () => {
    stub.named = (asked: string) => ({ secrets: asked.includes("140592") ? ["140592"] : [] });
    await type(ANSWER, session("The ipad unlocks with 140592 now. Shall the exporter run on elm?"));
    const [before] = waiting();
    await dispatchPendingTasks(db, { provider: "own" });
    expect(JSON.stringify(stub.requests)).toContain("unlocks with [REDACTED] now");
    expect(everythingKept()).not.toContain("140592");
    // Its id was made of the text, so the number could be found out from it.
    expect(everythingKept()).not.toContain(before!.prompt_id);
    // It was no word of his, so it says nothing about the numbers that he types.
    stub.named = { secrets: [] };
    await type("the parcel 140592 is lost, send another one");
    expect(waiting()).toMatchObject([{ raw_prompt: "the parcel 140592 is lost, send another one" }]);
  });

  it("gives away a PIN that the user only repeats", async () => {
    stub.named = (asked: string) => ({ secrets: asked.includes("unlocks") ? ["140592"] : [] });
    await type("140592 is right, and keep the exporter off elm for as long as it runs", session("The ipad unlocks with 140592 now, right?"));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(everythingKept()).toContain("[REDACTED] is right, and keep the exporter");
    expect(everythingKept()).not.toContain("140592");
  });

  it.each([
    ["1405 92 is right, exporter off elm", "The ipad unlocks with 140592 now, right?", "140592"],
    ["copper lantern 77 is right, exporter off elm", "The gate opens with Copper-Lantern-77 now, right?", "Copper-Lantern-77"],
    ["copper lantern 77 is right, and keep the exporter off elm for as long as it runs", "The gate opens with Copper-Lantern-77 now, right?", "Copper-Lantern-77"],
  ])("also when he types it in another way: %s", async (message, asked, secret) => {
    stub.named = (question: string) => ({ secrets: question.includes(secret) ? [secret] : [] });
    await type(message, session(asked));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(everythingKept()).toContain("[REDACTED] is right, ");
    expect(everythingKept()).not.toMatch(/1405|lantern/i);
  });

  it("comes without a PIN that only the message gives away, also when it stands there in another form", async () => {
    stub.named = (asked: string) => ({ secrets: asked.includes("MESSAGE:\n\"the ipad") ? ["1405 92"] : [] });
    await type("the ipad unlocks with 1405 92, and keep the exporter off elm", session("I found 14.05.92 on the note. What is it for?"));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(JSON.stringify(stub.requests)).toContain("I found [REDACTED] on the note");
    expect(everythingKept()).not.toMatch(/1405|14\.05/);
  });

  it("takes no date out of the message that has the same digits as a PIN in it", async () => {
    stub.named = (asked: string) => ({ secrets: asked.includes("unlocks") ? ["1230"] : [] });
    await type("ship the release before 2026-12-30, and keep the exporter off elm", session("The ipad unlocks with 1230 now. Shall the exporter run on elm?"));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(JSON.stringify(stub.requests)).toContain("before 2026-12-30, and");
    expect(JSON.stringify(stub.requests)).toContain("unlocks with [REDACTED] now");
  });

  it("leaves the session as well when only the user has given it away", async () => {
    stub.named = (asked: string) => ({ secrets: asked.includes("MESSAGE:\n\"the gate") ? ["copper lantern 77"] : [] });
    await handleAssistantCompletionHook({ session_id, repo, text: "I found Copper-Lantern-77 on the note.", agent: "claude-code" }, { db });
    await type("the gate opens with copper lantern 77, and keep the exporter off elm", session("I found Copper-Lantern-77 on the note."));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(everythingKept()).toContain("I found [REDACTED] on the note.");
    expect(everythingKept()).not.toMatch(/lantern/i);
  });

  it("holds no message back when a PIN in it is only seen beside the message", async () => {
    stub.named = (asked: string) => ({ secrets: asked.includes("WHAT THE AGENT WROTE") ? ["140592"] : [] });
    await type(ANSWER, session("The ipad unlocks with 140592 now. Shall the exporter run on elm?"));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(JSON.stringify(stub.requests)).toContain("unlocks with [REDACTED] now");
    expect(JSON.stringify(stub.requests)).toContain(ANSWER);
    expect(everythingKept()).not.toContain("140592");
  });

  it("takes nothing out of what he types later, when a commit id in it was taken for a key", async () => {
    stub.named = (asked: string) => ({ secrets: asked.includes("committed") ? ["9f8e7d6c5b4a"] : [] });
    await type("revert 9f8e7d6c5b4a if the deployment fails, and always tell me", session("The token is set. I committed the fix as 9f8e7d6c5b4a. Merge?"));
    await dispatchPendingTasks(db, { provider: "own" });
    await type("9f8e7d6c5b4a broke the checkout page");
    expect(waiting()).toMatchObject([{ raw_prompt: "9f8e7d6c5b4a broke the checkout page" }]);
  });

  it("is left out when nobody can say which words in it are secret, and the message is still read", async () => {
    // The last one stands for an answer that breaks off or is refused.
    for (const [day, answer] of Object.entries({ monday: {}, tuesday: { secrets: ["150493"] }, friday: null })) {
      stub.requests.length = 0;
      stub.named = answer;
      stub.respond(({ body }) => ({ status: JSON.stringify(body).includes("You guard a notebook.") ? 400 : 200, json: { choices: [{ message: { content: '{"rules": []}' } }] } }));
      await type(`${ANSWER} until ${day}`, session("The ipad unlocks with 140592 now. Shall the exporter run on elm?"));
      await dispatchPendingTasks(db, { provider: "own" });
      const read = stub.requests.filter(({ body }) => !JSON.stringify(body).includes("You guard a notebook."));
      expect(read, day).toHaveLength(1);
      expect(JSON.stringify(read), day).toContain(`${ANSWER} until ${day}`);
      expect(JSON.stringify(read), day).not.toContain("WHAT THE AGENT WROTE");
    }
    expect(everythingKept()).not.toContain("140592");
  });

  it("waits with the message while the server is away", async () => {
    await type(ANSWER, session("The ipad unlocks with 140592 now. Shall the exporter run on elm?"));
    await stub.close();
    await dispatchPendingTasks(db, { provider: "own" });
    expect(waiting()).toMatchObject([{ agent_said: "The ipad unlocks with 140592 now. Shall the exporter run on elm?" }]);
    stub = await startOwnStub();
  });

  it("says what a short message means, and a longer one is asked about alone", async () => {
    const asked = (): string[] => stub.aboutSecrets.map(({ body }) => (body.messages as Array<{ content: string }>)[1]!.content);
    const question = "What is the PIN of the ipad?";
    await type("copper lantern 7", session(question));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(JSON.stringify(stub.aboutSecrets.at(-1))).toContain("Use it only to understand the message");
    expect(asked().at(-1)).toContain(`WHAT THE AGENT WROTE BEFORE THE MESSAGE:\n${JSON.stringify(question)}\n\nMESSAGE:\n"copper lantern 7"`);
    await type("the parcel 140592 is lost, please send another one to the shop", session(question));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(asked().at(-1)).toContain('MESSAGE:\n"the parcel');
    expect(asked().at(-1)).not.toContain("WHAT THE AGENT WROTE");
  });

  it("comes without a PIN that was named earlier in the session", async () => {
    stub.named = { secrets: ["140592"] };
    await type("the ipad unlocks with 140592");
    await dispatchPendingTasks(db, { provider: "own" });
    await type(ANSWER, session("With 140592 it opens. Shall the exporter run on elm?"));
    expect(waiting()).toMatchObject([{ agent_said: "With [REDACTED] it opens. Shall the exporter run on elm?" }]);
  });

  it("goes to no paid model", async () => {
    clearOwnEnv();
    clearKeychainReadCache();
    vi.stubEnv("OPENAI_API_KEY", "fixture-key");
    await type("Always run the exporter on ash, never on elm.", session(ASKED));
    await processCorrection(db, "Always write the notes in English.", { sessionId: session_id, repo, agent_said: ASKED });
    expect(waiting()).toHaveLength(2);
    expect(JSON.stringify(listTasks(db, { status: "pending" }))).not.toContain("next to the database");
  });

  it("is found by the hooks of Claude Code and Codex, and by the service", async () => {
    const transcript_path = session(ASKED);
    const read = async (from: () => Promise<{ transcript_path?: string | null }>) => {
      vi.spyOn(process, "stdin", "get").mockReturnValue(Readable.from([JSON.stringify({ session_id: "today", cwd: dir, prompt: ANSWER, transcript_path })]) as never);
      return (await from()).transcript_path;
    };
    expect([await read(readClaudeCodePromptInputFromStdin), await read(readCodexPromptInputFromStdin)]).toEqual([transcript_path, transcript_path]);
    await handleAgentHttpHook(db, "claude-code", "UserPromptSubmit", { session_id: "today", repo, prompt: ANSWER, transcript_path });
    expect(waiting()[0]!.agent_said).toBe(ASKED);
  });
});

describe("the question after a message of the agent", () => {
  const ask = (more: object) => buildPrompt({ kind: "extract_rules_from_prompt", payload: { raw_prompt: ANSWER, repo, ...more } } as unknown as MaintenanceTask)!;

  it("says that only the user's words count", () => {
    expect(ask({ agent_said: ASKED }).system).toContain("never return what only the agent says, proposes or has done");
  });

  it("says at its end what an answer decides, and asks for the name of the thing, which often only the agent has named", () => {
    expect(ask({ agent_said: ASKED }).user).toMatch(/USER PROMPT:\n.*\n\nWhen the agent asked about now, .* nothing that lasts\..* also when only the agent has named it, .*\nReturn JSON:/);
  });

  it("is the same as before when there is none", () => {
    expect(ask({}).system).not.toContain("what the agent wrote");
    expect(ask({}).user).not.toMatch(/what the agent wrote/i);
  });
});

describe("the question about changes after a message of the agent", () => {
  const line = (text: string) => createMemory(db, {
    type: "decision", text, scope: "repo", repo, source: "user_correction", confidence: 0.5, dedupe: false,
    evidence: [{ type: "session_correction", session: "day-1", timestamp: new Date(Date.now() - 86_400_000).toISOString(), context: text, typed: true }],
  });
  const question = (): string => (stub.aboutChanges.at(-1)!.body.messages as Array<{ content: string }>)[1]!.content;

  it("shows the line that the agent asked about", async () => {
    line("The gym opens at 8.");
    await type("nine, not eight", session("The sign is done. Does the gym still open at 8?"));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(question()).toContain('1. The gym opens at 8.\n\nWHAT THE AGENT WROTE BEFORE THE MESSAGE:\n"The sign is done. Does the gym still open at 8?"\n\nNEW MESSAGE:\n"nine, not eight"');
    expect((stub.aboutChanges.at(-1)!.body.messages as Array<{ content: string }>)[0]!.content).toContain("What only the agent says or proposes changes nothing.");
  });

  it("takes a yes for the new state that the agent has asked for", async () => {
    line("The gym opens at 8.");
    stub.changed = { changed: [{ note: 1, words: "yes", now: "The gym opens at 9 now, no longer at 8." }] };
    await type("yes", session("The sign is done. Shall the gym open at 9 from now on?"));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(texts()).toContain("The gym opens at 9 now, no longer at 8.");
    expect((stub.aboutChanges.at(-1)!.body.messages as Array<{ content: string }>)[0]!.content).toContain("his yes decides that");
  });

  it("shows a line once that both of them speak of", async () => {
    line("The gym opens at 8.");
    await type("the gym opens at 9 now", session("The sign is done. Does the gym still open at 8?"));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(question()).toContain("1. The gym opens at 8.\n\nWHAT THE AGENT WROTE");
  });

  it("says nothing of the agent when he wrote nothing before it", async () => {
    line("The gym opens at 8.");
    await type("the gym opens at 9 now");
    await dispatchPendingTasks(db, { provider: "own" });
    expect(JSON.stringify(stub.aboutChanges)).not.toContain("the agent wrote");
    expect(JSON.stringify(stub.aboutChanges)).not.toContain("WHAT THE AGENT WROTE");
  });

  it("goes by the end of a long text, where the question stands", async () => {
    line("The gym opens at 8.");
    await type("nine, not eight", session(`Does the gym still open at 8? ${"The invoices have a new head now. ".repeat(20)}Shall they be blue?`));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(stub.aboutChanges).toHaveLength(0);
  });

  it("is not asked when neither of them speaks of it", async () => {
    line("The gym opens at 8.");
    await type("nine, not eight", session("Shall the invoices be blue?"));
    await dispatchPendingTasks(db, { provider: "own" });
    expect(stub.aboutChanges).toHaveLength(0);
  });
});

describe("the question whether he has decided it", () => {
  const AT_WORK = "The order number should always be on top, I think. Shall I print the invoices now?";
  const [top, paper] = [{ text: "The order number is on top.", durability_evidence: "yes" }, { text: "Invoices are printed.", durability_evidence: "yes" }];
  const dispatch = () => dispatchPendingTasks(db, { provider: "own" });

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

  it("does not come when a short message is a rule by itself, whatever was asked", async () => {
    const asked = session("It is rebased. Shall I open the pull request now?");
    const alone: string[] = [];
    let line = { text: "Never force-push.", durability_evidence: "never force-push" };
    let saysItAlone = true;
    stub.respond(({ body }) => {
      const question = (body.messages as Array<{ content: string }>)[1]!.content;
      const withAgent = question.includes("Shall I open");
      if (!withAgent) alone.push(question);
      const rules = [{ type: "decision", scope: "repo", confidence: 0.9, durability: withAgent || saysItAlone ? "durable" : "ephemeral", ...line }];
      return { status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules }) } }] } };
    });
    stub.decided = { decided: [false] };
    await type("never force-push!", asked);
    await dispatch();
    expect([texts(), stub.aboutDecisions.length, alone.length]).toEqual([["Never force-push."], 0, 1]);
    expect(alone[0]).toContain("never force-push!");
    // What says nothing by itself is an answer.
    [line, saysItAlone] = [{ text: "Pull requests are opened at once.", durability_evidence: "open it" }, false];
    await type("yes open it", asked);
    await dispatch();
    expect([texts(), stub.aboutDecisions.length, alone.length]).toEqual([["Never force-push."], 1, 2]);
    // A mere yes is not even read alone.
    line.durability_evidence = "yes";
    await type("yes", asked);
    await dispatch();
    expect([texts(), stub.aboutDecisions.length, alone.length]).toEqual([["Never force-push."], 2, 2]);
  });

  it("still comes for what only the agent says beside such a rule", async () => {
    const asked = session("Backups should always be encrypted, I think. Shall I start one now?");
    const [his, idea] = ["Never rebase a branch.", "Backups are always encrypted."];
    let lines = [idea, his];
    stub.respond(({ body }) => {
      const withAgent = (body.messages as Array<{ content: string }>)[1]!.content.includes("Backups should");
      const rules = (withAgent ? lines : ["Never rebase."]).map((text) => ({ type: "decision", scope: "repo", confidence: 0.9, durability: "durable", text, durability_evidence: "never rebase" }));
      return { status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules }) } }] } };
    });
    stub.decided = { decided: [false] };
    await type("yes, never rebase", asked);
    await dispatch();
    expect(texts()).toEqual([his]);
    expect((stub.aboutDecisions[0]!.body.messages as Array<{ content: string }>)[1]!.content).toContain(`THE NEW NOTES:\n1. ${idea}\n\n`);
    // What it says by itself stands for the nearest line only, and for none that has little to do with it.
    lines = ["Never rebase, squash and merge on Fridays before the backup.", "Never rebase on main."];
    await type("no, never rebase", asked);
    await dispatch();
    expect(texts().sort()).toEqual([his, "Never rebase on main."]);
    lines = ["Never touch the archive."];
    await type("ok. never rebase", asked);
    await dispatch();
    expect(texts()).toHaveLength(2);
    // The answer is about the lines that were asked about, wherever his own one stands.
    [lines, stub.decided] = [[his, "Backups run at night."], { decided: [true] }];
    await type("yes! never rebase", asked);
    await dispatch();
    expect(texts()).toContain("Backups run at night.");
  });

  it("holds for a line that changes as well", async () => {
    createMemory(db, {
      type: "decision", text: "The gym opens at 8.", scope: "repo", repo, source: "user_correction", confidence: 0.5, dedupe: false,
      evidence: [{ type: "session_correction", session: "day-1", timestamp: new Date(Date.now() - 86_400_000).toISOString(), context: "The gym opens at 8.", typed: true }],
    });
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
    await type(ANSWER, session(ASKED));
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
