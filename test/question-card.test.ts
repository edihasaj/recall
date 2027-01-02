import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureStories } from "../src/capture/explain.js";
import { ownWordsOf } from "../src/capture/own-words.js";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { handlePromptHook, handleToolHook } from "../src/hooks/hook-handlers.js";
import { readClaudeCodeToolInputFromStdin, readCodexToolInputFromStdin } from "../src/hooks/hook-input.js";
import { handleAgentHttpHook } from "../src/hooks/http-agent.js";
import { answersOnCard } from "../src/hooks/question-card.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { listTasks } from "../src/maintenance/tasks.js";
import { listActivityEvents } from "../src/models/activity.js";
import { queryMemories } from "../src/models/memory.js";
import { clearOwnEnv, freshOwnStore, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

// Claude Code asks with cards. What the user picks there is a decision as much as what he types, and no message.

// An agent may run these tests. Then the processes above say so, and here only the name is looked at.
vi.mock("../src/hooks/started-by.js", async (load) => ({ ...await load<object>(), readProcesses: () => null }));

const repo = "acme/shop";
const NOTES = {
  question: "Where shall release notes go from now on?",
  header: "Notes",
  options: [{ label: "Changelog (Recommended)", description: "One file next to the code" }, { label: "Wiki", description: "A page for each release" }],
  multiSelect: false,
};
const DAYS = { question: "On which days may we deploy?", header: "Days", options: [{ label: "Monday", description: "calm" }, { label: "Friday", description: "" }], multiSelect: true };
const ASKED = "- Changelog: One file next to the code\n- Wiki: A page for each release\nWhere shall release notes go from now on?";
/** What Claude Code 2.1 gives its hook after such a card. */
const payload = (answers: Record<string, unknown>, more: object = {}) => ({
  session_id, cwd: "/nowhere", hook_event_name: "PostToolUse", tool_name: "AskUserQuestion",
  tool_input: { questions: [NOTES, DAYS], answers }, tool_response: { questions: [NOTES, DAYS], answers }, repo, ...more,
});

let stub: OwnStub;
let db: RecallDb;
let session_id = "";
let count = 0;

beforeEach(async () => {
  session_id = `card-${count += 1}`;
  stub = await startOwnStub();
  useOwnEnv(stub.url);
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", undefined);
  vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "cli");
  vi.stubEnv("CLAUDE_CODE_STARTER_SAVES_NOTHING", undefined);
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
});

const type = (text: string) => handlePromptHook({ text, repo, session_id, agent: "claude-code", typed: true }, { db });
/** The card as the hook command of Claude Code gets it. */
async function answer(answers: Record<string, unknown>, more: object = {}): Promise<void> {
  vi.spyOn(process, "stdin", "get").mockReturnValue(Readable.from([JSON.stringify(payload(answers, more))]) as never);
  await handleToolHook({ ...await readClaudeCodeToolInputFromStdin(), repo }, { db });
}
const waiting = () => listTasks(db, { status: "pending" }).filter(({ kind }) => kind === "extract_rules_from_prompt").map(({ payload: { raw_prompt, agent_said, typed } }) => ({ raw_prompt, agent_said, typed }));
const events = () => listActivityEvents(db, { session_id }).map(({ request }) => request.name);
const everythingKept = (): string => {
  const { $client } = db as unknown as { $client: { prepare(sql: string): { all(): Array<Record<string, unknown>> } } };
  return $client.prepare("select name from sqlite_master where type = 'table' and name not like '%_fts%'").all()
    .map(({ name }) => { try { return JSON.stringify($client.prepare(`select * from "${String(name)}"`).all()); } catch { return ""; } }).join("\n");
};
/** A model that finds this line. */
function finds(rule: object): void {
  const rules = [{ type: "decision", scope: "repo", confidence: 0.9, durability: "durable", ...rule }];
  stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules }) } }] } }));
}

describe("what stands on a card", () => {
  it("is each answer with its question behind the ways that it offers", () => {
    const answers = { [NOTES.question]: "Changelog (Recommended)", [DAYS.question]: "Monday, only before noon" };
    expect(answersOnCard({ questions: [NOTES, DAYS], answers })).toEqual([
      { asked: ASKED, text: "Changelog", picked: true },
      { asked: "- Monday: calm\n- Friday\nOn which days may we deploy?", text: "Monday, only before noon", picked: false },
    ]);
  });

  it("is a way that he picks only when he has written nothing himself", () => {
    const labels = ["Never", "Never rebase a branch", "Squash, then merge (Recommended)", "Yes"];
    const isPicked = (text: string) => answersOnCard({ questions: [{ ...DAYS, options: labels.map((label) => ({ label })) }], answers: { [DAYS.question]: text } })[0]!.picked;
    const picks = ["Never", "Never rebase a branch", "Squash, then merge", "Squash, then merge (Recommended)", "Yes, Never", "Never rebase a branch, Never", "Never, Never rebase a branch, Yes"];
    expect(picks.filter((text) => !isPicked(text))).toEqual([]);
    const own = ["never rebase", "Never rebase a branch on Fridays", "Yes, never", "yes", "Yesterday", "Never, Never", "Squash"];
    expect(own.filter(isPicked)).toEqual([]);
  });

  it("ends with the question also when the ways are long", () => {
    const [found] = answersOnCard({ questions: [{ ...NOTES, options: [{ label: "Wiki", description: "x".repeat(3_000) }] }], answers: { [NOTES.question]: "Wiki" } });
    expect(found!.asked).toHaveLength(1_500);
    expect(found!.asked.endsWith(NOTES.question)).toBe(true);
  });

  it("is nothing where he answered nothing, and nothing of another kind", () => {
    const { question } = NOTES;
    for (const answers of [{}, { [question]: " " }, { [question]: ["Wiki"] }, null, undefined]) expect(answersOnCard({ questions: [NOTES], answers })).toEqual([]);
    for (const other of [null, undefined, "Wiki", {}, { questions: "x", answers: {} }, { questions: [null, "x", {}], answers: { undefined: "Wiki" } }]) expect(answersOnCard(other)).toEqual([]);
    expect(answersOnCard({ questions: [{ question, options: [null, "x", { label: "Wiki" }] }], answers: { [question]: "Wiki" } })).toMatchObject([{ text: "Wiki" }]);
    expect(answersOnCard({ questions: [{ question }], answers: { [question]: "in the shop" } })).toEqual([{ asked: question, text: "in the shop", picked: false }]);
  });
});

describe("an answer on a card", () => {
  it("is read like a message, together with its question", async () => {
    await type("please write the release notes");
    await answer({ [NOTES.question]: "Changelog (Recommended)", [DAYS.question]: "Monday" });
    expect(waiting()).toEqual(expect.arrayContaining([
      { raw_prompt: "Changelog", agent_said: ASKED, typed: true },
      { raw_prompt: "Monday", agent_said: "- Monday: calm\n- Friday\nOn which days may we deploy?", typed: true },
    ]));
  });

  it("becomes a line, and nothing of the question is kept", async () => {
    await type("please write the release notes");
    await dispatchPendingTasks(db, { provider: "own" });
    finds({ text: "Release notes go into the changelog.", durability_evidence: "Changelog" });
    await answer({ [NOTES.question]: "Changelog (Recommended)" });
    await dispatchPendingTasks(db, { provider: "own" });
    const [saved] = queryMemories(db, { repo });
    expect(saved).toMatchObject({ text: "Release notes go into the changelog.", evidence: [{ context: "Changelog", typed: true }] });
    expect(everythingKept()).not.toMatch(/next to the code|A page for each|Where shall/);
    expect(events().sort()).toEqual(["prompt_submitted", "question_answered"]);
    expect(captureStories(db, { text: "Changelog" })).toMatchObject([{ text: "Changelog", memories: [{ text: "Release notes go into the changelog." }] }]);
  });

  it("carries no words of his own behind the line when he picked it, only when he wrote it", async () => {
    await type("please write the release notes");
    await dispatchPendingTasks(db, { provider: "own" });
    finds({ text: "Die Notizen stehen nur im Buch.", durability_evidence: "One page for each release" });
    await answer({ [NOTES.question]: "One page for each release" }, { tool_response: { questions: [{ ...NOTES, options: [{ label: "One page for each release" }] }], answers: { [NOTES.question]: "One page for each release" } } });
    await dispatchPendingTasks(db, { provider: "own" });
    const ownWords = () => queryMemories(db, { repo }).map((memory) => ownWordsOf(memory));
    expect(ownWords()).toEqual([null]);
    finds({ text: "The notes hang in the shop called pear.", durability_evidence: "die hängen im laden birne" });
    await answer({ [NOTES.question]: "die hängen im laden birne" });
    await dispatchPendingTasks(db, { provider: "own" });
    expect(ownWords()).toContain("die hängen im laden birne");
  });

  it("has to be what he decides, also when the way that he picks is long", async () => {
    await type("please write the release notes");
    await dispatchPendingTasks(db, { provider: "own" });
    stub.decided = { decided: [false] };
    finds({ text: "Notes belong next to the code.", durability_evidence: "One file next to the code" });
    const card = { questions: [{ ...NOTES, options: [{ label: "One file next to the code" }] }] };
    await answer({}, { tool_response: { ...card, answers: { [NOTES.question]: "One file next to the code" } } });
    await dispatchPendingTasks(db, { provider: "own" });
    expect([stub.aboutDecisions.length, queryMemories(db, { repo })]).toEqual([1, []]);
    // What he writes himself speaks for itself.
    await answer({}, { tool_response: { ...card, answers: { [NOTES.question]: "one file next to the code, for every shop" } } });
    await dispatchPendingTasks(db, { provider: "own" });
    expect([stub.aboutDecisions.length, queryMemories(db, { repo }).length]).toEqual([1, 1]);
  });

  it("is asked about after several picks as well, in whatever order they come", async () => {
    await type("please write the release notes");
    await dispatchPendingTasks(db, { provider: "own" });
    stub.decided = { decided: [false] };
    finds({ text: "Branches are never rebased.", durability_evidence: "Never rebase a branch" });
    const card = { questions: [{ ...DAYS, options: [{ label: "Always squash the commits" }, { label: "Never rebase a branch" }] }] };
    await answer({}, { tool_response: { ...card, answers: { [DAYS.question]: "Never rebase a branch, Always squash the commits" } } });
    await dispatchPendingTasks(db, { provider: "own" });
    expect([stub.aboutDecisions.length, queryMemories(db, { repo })]).toEqual([1, []]);
  });

  it("is a rule of his own when he writes it, also in the words of the card", async () => {
    await type("please write the release notes");
    await dispatchPendingTasks(db, { provider: "own" });
    stub.decided = { decided: [false] };
    const says = async (text: string, description = "") => {
      const card = { questions: [{ ...DAYS, options: [{ label: "Rebase it now" }, { label: "Never touch the config", description }] }] };
      finds({ text: "Never rebase.", durability_evidence: text });
      await answer({}, { tool_response: { ...card, answers: { [DAYS.question]: text } } });
      await dispatchPendingTasks(db, { provider: "own" });
      return queryMemories(db, { repo }).length;
    };
    expect(await says("Rebase it now")).toBe(0);
    // On a long card the way that he picks stands far from its question.
    expect(await says("Rebase it now", "Everybody goes on as today. ".repeat(20))).toBe(0);
    expect(await says("never rebase")).toBe(1);
    expect(stub.aboutDecisions).toHaveLength(3);
  });

  it("comes in through the service too", async () => {
    await type("please write the release notes");
    const body = payload({ [NOTES.question]: "Wiki" });
    expect(await handleAgentHttpHook(db, "claude-code", "PostToolUse", body, { "x-claude-code-entrypoint": "cli" })).toEqual({});
    expect(waiting()).toContainEqual({ raw_prompt: "Wiki", agent_said: ASKED, typed: true });
    expect(events()).not.toContain("tool_invoked");
  });

  it("counts only where a person has begun or typed last, because an agent can answer the cards of another one", async () => {
    const byAgent = (text: string) => handlePromptHook({ text, repo, session_id, agent: "claude-code", automated: true }, { db });
    let page = 0;
    const read = async (): Promise<number> => {
      const before = events().filter((name) => name === "question_answered").length;
      await answer({ [NOTES.question]: `Wiki, page ${page += 1}` });
      return events().filter((name) => name === "question_answered").length - before;
    };
    expect(await read()).toBe(0);
    await byAgent("write the release notes");
    expect(await read()).toBe(0);
    await handlePromptHook({ text: "please count the boxes", repo, session_id: `${session_id}-other`, agent: "claude-code", typed: true }, { db });
    expect(await read()).toBe(0);
    await type("no, wait for the wiki");
    expect(await read()).toBe(1);
    // The agent goes on with it.
    await byAgent("go on with the notes");
    expect(await read()).toBe(0);

    session_id = `${session_id}-his`;
    await type("please write the release notes");
    await byAgent("and now the index");
    expect(await read()).toBe(1);
    expect(waiting()).toContainEqual({ raw_prompt: `Wiki, page ${page}`, agent_said: ASKED, typed: true });
  });

  it("counts for nothing in a program that has no person at it", async () => {
    await type("please write the release notes");
    for (const start of ["sdk-cli", "mcp"]) {
      vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", start);
      await answer({ [NOTES.question]: "Wiki" });
      await handleAgentHttpHook(db, "claude-code", "PostToolUse", payload({ [NOTES.question]: "Wiki" }), { "x-claude-code-entrypoint": start });
    }
    expect(waiting()).toHaveLength(1);
    expect(events()).toEqual(["prompt_submitted"]);
  });

  it("goes to nobody without a model of one's own", async () => {
    clearOwnEnv();
    vi.stubEnv("OPENAI_API_KEY", "fixture-key");
    clearKeychainReadCache();
    await type("please write the release notes");
    await answer({ [NOTES.question]: "Always write them into the Changelog" });
    expect(waiting()).toEqual([]);
    expect(events()).toEqual(["prompt_submitted"]);
  });

  it("is blanked like a message", async () => {
    stub.named = (asked: string) => ({ secrets: asked.includes("unlocks") ? ["140592"] : [] });
    await type("the ipad unlocks with 140592");
    await dispatchPendingTasks(db, { provider: "own" });
    const question = "The ipad has 140592. Which one shall it be from now on?";
    const card = { questions: [{ question, options: [{ label: "Keep 140592 for good" }, { label: "Another one" }] }] };
    await answer({}, { tool_response: { ...card, answers: { [question]: "Keep 140592 for good" } } });
    expect(waiting()).toMatchObject([{ raw_prompt: "Keep [REDACTED] for good", agent_said: "- Keep [REDACTED] for good\n- Another one\nThe ipad has [REDACTED]. Which one shall it be from now on?" }]);
    expect(everythingKept()).not.toContain("140592");
  });

  it("is none when it is nothing but a secret", async () => {
    const question = "What opens the gate?";
    const says = (text: string) => answer({}, { tool_response: { questions: [{ question, options: [] }], answers: { [question]: text } } });
    stub.named = (asked: string) => ({ secrets: asked.includes("shed") ? ["copper lantern"] : [] });
    await type("the shed opens with copper lantern");
    await dispatchPendingTasks(db, { provider: "own" });
    for (const secret of ["copper lantern", "140592"]) await says(secret);
    expect(waiting()).toEqual([]);
    expect(everythingKept()).not.toMatch(/copper lantern|140592/);
    await says("the blue key");
    expect(waiting()).toMatchObject([{ raw_prompt: "the blue key" }]);
  });

  it("is not looked for in another tool or another agent", async () => {
    await type("please write the release notes");
    await answer({ [NOTES.question]: "Wiki" }, { tool_name: "Bash", tool_input: { command: "ls" } });
    expect(events().sort()).toEqual(["prompt_submitted", "tool_invoked"]);
    vi.spyOn(process, "stdin", "get").mockReturnValue(Readable.from([JSON.stringify(payload({ [NOTES.question]: "Wiki" }))]) as never);
    expect(await readCodexToolInputFromStdin()).not.toHaveProperty("answers");
    await handleAgentHttpHook(db, "codex", "PostToolUse", payload({ [NOTES.question]: "Wiki" }), { "x-claude-code-entrypoint": "cli" });
    expect(waiting()).toMatchObject([{ raw_prompt: "please write the release notes" }]);
  });
});
