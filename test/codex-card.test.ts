import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { codexCardAnswers } from "../src/hooks/codex-card.js";
import { handlePromptHook } from "../src/hooks/hook-handlers.js";
import { readCodexPromptInputFromStdin } from "../src/hooks/hook-input.js";
import { handleAgentHttpHook } from "../src/hooks/http-agent.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { listTasks } from "../src/maintenance/tasks.js";
import { listActivityEvents } from "../src/models/activity.js";
import { queryMemories } from "../src/models/memory.js";
import { clearOwnEnv, freshOwnStore, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

// A card in Codex gives its answers back as a message that holds the questions of the agent once more.

const repo = "acme/shop";
const dir = mkdtempSync(join(tmpdir(), "recall-codex-card-"));
const NOTES = { title: "Shall release notes always go into the changelog?", options: ["Yes, always (Recommended)", "Only for the shop"] };
const DAYS = { title: "On which days may we deploy?", options: [{ label: "Monday", description: "calm" }, { label: "Friday" }] };
const ASKED = "- Yes, always\n- Only for the shop\nShall release notes always go into the changelog?";

let count = 0;
const call = (questions: unknown, name = "request_user_input_async") =>
  JSON.stringify({ type: "response_item", payload: { type: "function_call", name, arguments: JSON.stringify({ questions }) } });
/** The file in which Codex keeps the session. */
function rollout(...lines: string[]): string {
  const path = join(dir, `rollout-${count += 1}.jsonl`);
  writeFileSync(path, [JSON.stringify({ type: "session_meta", payload: { source: "vscode", originator: "T3 Code" } }), ...lines].join("\n"));
  return path;
}
const texts = (path: unknown, message: string) => codexCardAnswers(path, message)?.map(({ text }) => text) ?? null;

describe("a message that is a card of Codex", () => {
  it("holds each answer below its question", () => {
    const path = rollout(call([NOTES, DAYS]), "{}");
    expect(codexCardAnswers(path, `${NOTES.title}\nYes, always (Recommended)\n\n${DAYS.title}\nMonday, only before noon\n\nand never at night`)).toEqual([
      { asked: ASKED, text: "Yes, always", picked: true },
      { asked: "- Monday: calm\n- Friday\nOn which days may we deploy?", text: "Monday, only before noon\n\nand never at night", picked: false },
    ]);
    expect(texts(rollout(call([{ question: "Which shop?" }], "request_user_input")), "Which shop?\nthe old one")).toEqual(["the old one"]);
  });

  it("can have a blank line in an answer, a question twice, and a question without an answer", () => {
    const path = rollout(call([DAYS, DAYS, NOTES]));
    expect(texts(path, `${DAYS.title}\nFriday\n\nor Monday\n\n${DAYS.title}\n\n\n${NOTES.title}\nno`)).toEqual(["Friday\n\nor Monday", "no"]);
  });

  it("is found behind later cards and hours of other work", () => {
    const work = JSON.stringify({ type: "response_item", payload: { type: "function_call_output", output: "ä".repeat(3_000_000) } });
    const path = rollout(call([NOTES]), call([DAYS]), call("no list"), work, `{"payload":{"text":"request_user_input`);
    expect(texts(path, `${NOTES.title}\nno`)).toEqual(["no"]);
  });

  it("is none when a question is missing, when it only speaks about one, and when nobody knows the session", () => {
    const path = rollout(call([NOTES, DAYS]), JSON.stringify({ payload: { type: "message", name: "request_user_input", arguments: call([NOTES]) } }));
    const card = `${NOTES.title}\nno\n\n${DAYS.title}\nFriday`;
    for (const message of [`${NOTES.title}\nno`, NOTES.title, `About this: ${card}`, "release notes go into the changelog\nplease"]) expect(texts(path, message)).toBeNull();
    for (const file of [null, undefined, join(dir, "missing.jsonl"), join(dir, "rollout.jsonl.zst")]) expect(texts(file, card)).toBeNull();
    expect(texts(path, card)).toHaveLength(2);
  });
});

describe("what he answers on a card of Codex", () => {
  let stub: OwnStub;
  let db: RecallDb;
  let session_id = "";

  beforeEach(async () => {
    session_id = `codex-card-${count += 1}`;
    stub = await startOwnStub();
    useOwnEnv(stub.url);
    vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
    vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", undefined);
    // Not the Keychain of the person who runs the tests.
    vi.stubEnv("PATH", "/nonexistent");
    clearKeychainReadCache();
    db = freshOwnStore();
  });
  afterEach(async () => { closeDb(); await stub.close(); vi.unstubAllEnvs(); vi.restoreAllMocks(); clearOwnEnv(); clearKeychainReadCache(); });

  async function send(prompt: string, transcript_path: string): Promise<void> {
    vi.spyOn(process, "stdin", "get").mockReturnValue(Readable.from([JSON.stringify({ session_id, cwd: "/nowhere", prompt, transcript_path })]) as never);
    await handlePromptHook({ ...await readCodexPromptInputFromStdin(), repo }, { db });
  }
  const waiting = () => listTasks(db, { status: "pending" }).filter(({ kind }) => kind === "extract_rules_from_prompt")
    .map(({ payload: { raw_prompt, agent_said, typed } }) => ({ raw_prompt, agent_said, typed }));
  const events = () => listActivityEvents(db, { session_id });

  it("is read by itself, and no question of the agent becomes his word", async () => {
    const path = rollout(call([NOTES]));
    await send("please write the release notes", path);
    await dispatchPendingTasks(db, { provider: "own" });
    await send(`${NOTES.title}\nYes, always (Recommended)`, path);
    expect(waiting()).toEqual([{ raw_prompt: "Yes, always", agent_said: ASKED, typed: true }]);
    expect(queryMemories(db, {})).toEqual([]);
    expect(events().map(({ request, result }) => [request.name, result.text, result.capture_skipped]).sort()).toEqual([
      ["prompt_submitted", "Yes, always", "card_answer"], ["prompt_submitted", "please write the release notes", undefined], ["question_answered", "Yes, always", undefined],
    ]);
  });

  it("is read the same way through the service, also with a thread attached", async () => {
    const path = rollout(call([NOTES]));
    await send("please write the release notes", path);
    const prompt = `${NOTES.title}\nonly for the old shop\n\n<t3_context version="1">\n<context kind="thread">\nAlways read it.\n</context>\n</t3_context>`;
    await handleAgentHttpHook(db, "codex", "UserPromptSubmit", { session_id, cwd: "/nowhere", repo, prompt, transcript_path: path });
    expect(waiting()).toContainEqual({ raw_prompt: "only for the old shop", agent_said: ASKED, typed: true });
    expect(JSON.stringify(events())).not.toContain("Always read it");
  });

  it("is nobody's where an agent began the session, however many cards were answered", async () => {
    const path = rollout(call([NOTES]));
    await handlePromptHook({ text: "write the release notes", repo, session_id, agent: "codex", automated: true }, { db });
    for (const answer of ["no", "Yes, always", "only on Mondays"]) await send(`${NOTES.title}\n${answer}`, path);
    expect(waiting()).toEqual([]);
    await send("and now the wiki, please", path);
    await send(`${NOTES.title}\nonly on Fridays`, path);
    expect(waiting().map(({ raw_prompt }) => raw_prompt)).toEqual(expect.arrayContaining(["and now the wiki, please", "only on Fridays"]));
  });

  it("is kept without what was named as secret in the session, as is its question", async () => {
    stub.named = (asked: string) => ({ secrets: asked.includes("unlocks") ? ["140592"] : [] });
    const KEEP = { title: "The ipad has 140592. Which one shall it be from now on?", options: ["Keep 140592 for good", "Another one"] };
    const path = rollout(call([KEEP]));
    await send("the ipad unlocks with 140592", path);
    await dispatchPendingTasks(db, { provider: "own" });
    await send(`${KEEP.title}\nKeep 140592 for good`, path);
    expect(waiting()).toMatchObject([{ raw_prompt: "Keep [REDACTED] for good", agent_said: expect.stringContaining("The ipad has [REDACTED].") }]);
    expect(JSON.stringify([events(), listTasks(db)])).not.toContain("140592");
  });

  it("goes to nobody without a model of one's own", async () => {
    clearOwnEnv();
    vi.stubEnv("OPENAI_API_KEY", "fixture-key");
    clearKeychainReadCache();
    const path = rollout(call([NOTES]));
    await send("please write the release notes", path);
    await send(`${NOTES.title}\nalways use the changelog for the shop`, path);
    expect([waiting(), queryMemories(db, {})]).toEqual([[], []]);
  });
});
