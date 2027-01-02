import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withoutInstructions } from "../src/capture/attached.js";
import { clearKeychainReadCache } from "../src/credentials/keychain.js";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { answerAntigravity, type AntigravityEvent } from "../src/hooks/antigravity.js";
import { readConversation } from "../src/hooks/antigravity-file.js";
import { lastAnswerIn } from "../src/hooks/last-answer.js";
import { antigravityPromptWriter } from "../src/hooks/prompt-writer.js";
import { answersInText } from "../src/hooks/question-card.js";
import type { ProcessInfo } from "../src/hooks/started-by.js";
import { listTasks } from "../src/maintenance/tasks.js";
import { listActivityEvents } from "../src/models/activity.js";
import { confirmMemory, createMemory } from "../src/models/memory.js";
import { clearOwnEnv, freshOwnStore, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

// Google Antigravity calls its hooks before each call of its model. The shapes here are those that `agy acp` 1.6.4 gave.

let processes: ProcessInfo[] | null = null;
vi.mock("../src/hooks/started-by.js", async (load) => ({ ...await load<object>(), readProcesses: () => processes }));

let dir: string;
let file: string;
let step = 0;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "recall-antigravity-"));
  file = join(dir, "transcript_full.jsonl");
  writeFileSync(file, "");
  step = 0;
  processes = null;
  vi.stubEnv("HOME", dir);
  vi.stubEnv("RECALL_DATA_DIR", join(dir, "data"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** One line, a second after the one before. */
function add(source: string, type: string, more: object = {}): void {
  const created_at = new Date(Date.UTC(2027, 0, 2, 14, 0, step)).toISOString().replace(".000", "");
  appendFileSync(file, `${JSON.stringify({ step_index: step, source, type, status: "DONE", created_at, ...more })}\n`);
  step += 1;
}
const types = (text: string) => add("USER_EXPLICIT", "USER_INPUT", { content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2027-01-02T15:00:00+01:00.\n</ADDITIONAL_METADATA>` });
const says = (content: string, more: object = {}) => add("MODEL", "PLANNER_RESPONSE", { content, ...more });
const calls = (name = "run_command") => add("MODEL", "PLANNER_RESPONSE", { thinking: "I look first.", tool_calls: [{ name, args: { CommandLine: "ls" } }] });
const gets = (content: string) => add("MODEL", "GENERIC", { content });
const note = (text: string) => add("SYSTEM_SDK", "SYSTEM_MESSAGE", { content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n${text}\n</SYSTEM_MESSAGE>` });
const shortened = () => add("SYSTEM", "CHECKPOINT", { content: "# Resuming from a compaction\n\nYou have lost access to the full conversation history." });

const INSTRUCTIONS = "<t3_code_instructions>\n## T3 Code interaction mode: Default\n\nAlways ask before you deploy.\n</t3_code_instructions>";
const MORE = "<runtime_info>In case you're asked: you are running in T3 Code.</runtime_info>\nUse `t3_feedback` only when the user asks.";
const inT3 = (text: string) => `<user_request>\n${text}\n</user_request>\n\n${INSTRUCTIONS}${MORE}`;
const inOlderT3 = (text: string) => `${INSTRUCTIONS}\n\n<user_request>\n${text}\n</user_request>${MORE}`;

describe("the instructions of T3 Code around the first message", () => {
  it.each([
    "From now on deploy on Mondays.",
    "two\nlines\n\nand a third",
    "",
    "I pasted </user_request>\n\n<t3_code_instructions>\nx\n</t3_code_instructions> here",
  ])("are no part of it: %j", (text) => {
    expect(withoutInstructions(inT3(text))).toBe(text);
    expect(withoutInstructions(inOlderT3(text))).toBe(text);
  });

  it("are no part of it with other spaces between the tags either", () => {
    const [request, text] = ["<user_request>From now on deploy on Mondays.</user_request>", "From now on deploy on Mondays."];
    for (const message of [`${INSTRUCTIONS}\n${request}`, `${INSTRUCTIONS}${request}${MORE}`, `\n${request}\n${INSTRUCTIONS}`, `${request}   ${INSTRUCTIONS}${MORE}`]) {
      expect(withoutInstructions(message)).toBe(text);
    }
  });

  it.each(["<user_request>\nmy own tags\n</user_request>", "deploy it", "<t3_code_instructions>\nbroken off"])("are not looked for in %j", (text) => {
    expect(withoutInstructions(text)).toBe(text);
  });
});

describe("the file of a conversation", () => {
  const texts = (readUntil: string | null) => readConversation(file, readUntil)?.fresh.map(({ text }) => text);
  const until = () => readConversation(file, null)!.last!.at;

  it("says what was typed since", () => {
    types("first");
    const first = until();
    expect(texts(first)).toEqual([]);
    says("ok");
    types("second");
    expect(texts(first)).toEqual(["second"]);
    expect(texts(until())).toEqual([]);
  });

  it("finds a message that came while the model was writing, also when its answer stands behind it", () => {
    types("first");
    const first = until();
    calls();
    gets("a.txt");
    types("no, on elm");
    types("and always on elm");
    calls();
    gets("b.txt");
    expect(texts(first)).toEqual(["no, on elm", "and always on elm"]);
  });

  it("takes a message after he went back for a new one, although its number is lower", () => {
    for (const text of ["first", "second", "third"]) types(text);
    const third = until();
    appendFileSync(file, `${JSON.stringify({ step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2027-01-02T15:00:00Z", content: "<USER_REQUEST>\nanother second\n</USER_REQUEST>" })}\n`);
    expect(texts(third)).toEqual(["another second"]);
  });

  it("is not misled by what a tool gave back, by other senders or by a broken line", () => {
    types("first");
    const first = until();
    appendFileSync(file, '{"step_index":1,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQ\n');
    gets(JSON.stringify({ source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2027-01-02T16:00:00Z", content: "quoted" }));
    gets(JSON.stringify({ type: "CHECKPOINT" }));
    add("USER_IMPLICIT", "USER_INPUT", { content: "a page that is open" });
    expect(readConversation(file, first)).toMatchObject({ last: { text: "first" }, fresh: [], hasList: false, isShortened: false });
  });

  it("says whether the list still stands there", () => {
    types("first");
    expect(readConversation(file, null)?.hasList).toBe(false);
    note("Recall (acme/shop):\nDeploy on Mondays.");
    gets("Recall: what the user has told you about working with them.");
    expect(readConversation(file, null)?.hasList).toBe(false);
    note("Recall (acme/shop), part 1 of 2: what the user has told you about this project and about working with them.");
    says("ok");
    types("second");
    expect(readConversation(file, null)?.hasList).toBe(true);
    shortened();
    expect(readConversation(file, null)).toMatchObject({ hasList: false, isShortened: true });
    says("I go on.");
    expect(readConversation(file, null)).toMatchObject({ hasList: false, isShortened: false });
    note("Finished lately, as agents reported it at the end of their work. These are not the user's words.");
    expect(readConversation(file, null)?.hasList).toBe(true);
  });

  it("is nothing when it cannot be read", () => {
    expect(readConversation(join(dir, "gone.jsonl"), null)).toBeNull();
    expect(readConversation(undefined, null)).toBeNull();
  });
});

describe("what the agent wrote last in Antigravity", () => {
  it("is its last text, and no thought and no call of a tool", () => {
    types("first");
    says("Shall it go on elm or on ash?");
    calls();
    gets('"assistant"');
    types("on ash");
    expect(lastAnswerIn(file)).toBe("Shall it go on elm or on ash?");
    expect(lastAnswerIn(file, true)).toBeNull();
  });

  it("is an end when it stopped there by itself", () => {
    says("Shall it go on elm or on ash?", { thinking: "elm" });
    types("on ash");
    expect(lastAnswerIn(file, true)).toBe("Shall it go on elm or on ash?");
  });

  it("is no end when he stopped it", () => {
    says("Shall it go on", { status: "CANCELED" });
    types("no");
    expect(lastAnswerIn(file, true)).toBeNull();
  });
});

describe("the answers on a card of Antigravity", () => {
  const card = { questions: [{ question: "Where shall it go?", options: ["(Recommended) Elm — the quick one", "Ash"], is_multi_select: false }, { question: "When?", options: ["Monday", "Friday"], is_multi_select: true }] };
  const on = (result: unknown, args: unknown = card) => answersInText(args, result).map(({ text, picked }) => ({ text: text.trim(), picked }));

  it("are read one by one", () => {
    expect(on("A1: Ash\nA2: Monday, Friday")).toEqual([{ text: "Ash", picked: true }, { text: "Monday, Friday", picked: true }]);
    expect(on("A1: (Recommended) Elm — the quick one\nA2: Friday")).toEqual([{ text: "Elm — the quick one", picked: true }, { text: "Friday", picked: true }]);
    expect(answersInText(card, "A1: Ash\nA2: Friday")[0]!.asked.trim()).toMatch(/Elm — the quick one[\s\S]*- Ash\nWhere shall it go\?$/);
  });

  it("can hold his own words, also in several lines and with numbers like those of the answers", () => {
    expect(on("A1: Ash, and never on elm,\nA3: because it is slow\nA2: Monday")).toEqual([{ text: "Ash, and never on elm,\nA3: because it is slow", picked: false }, { text: "Monday", picked: true }]);
    expect(on("A1: User Skipped\nA2: Friday, from now on\nA1: always Friday")).toEqual([{ text: "Friday, from now on\nA1: always Friday", picked: false }]);
  });

  it("are not there when he left the questions open, and not when something else came back", () => {
    for (const result of ["A1: User Skipped\nA2: User Skipped", "", "Step was canceled", undefined]) expect(on(result)).toEqual([]);
    for (const args of [undefined, null, {}, { questions: "Where?" }, { questions: [null, { question: 1 }] }]) expect(answersInText(args, "A1: Ash")).toEqual([]);
  });
});

describe("who types in Antigravity", () => {
  const HOOK = 100;
  const chain = (...lines: string[]): ProcessInfo[] => lines.map((line, at) => ({
    pid: HOOK + at, ppid: at === lines.length - 1 ? 1 : HOOK + at + 1, has_terminal: line.endsWith("@"), args: line.replace(/ ?@$/, "").split(" "),
  }));
  const writer = (...lines: string[]) => antigravityPromptWriter(() => chain(...lines), HOOK);
  const PROGRAM = "/opt/homebrew/Caskroom/antigravity-cli/1.6.4,4620199824064512/antigravity";
  const IN_T3 = `${PROGRAM} acp --gemini-dir /Users/u/.t3/userdata/providers/antigravity/ac0a --app-data-dir antigravity-acp`;
  const AGENT = "/Users/u/.local/bin/claude --output-format stream-json --verbose --input-format stream-json";

  it.each([
    ["T3 Code", [IN_T3, "node server.js", "T3 Code"]],
    ["T3 Code, with a shell for the hook", ["sh -c hook", IN_T3, "T3 Code"]],
    ["an editor", ["agy acp", "/Applications/Zed.app/Contents/MacOS/zed"]],
    ["a terminal", ["agy @", "-zsh @", "login @"]],
    ["a terminal, with a first question", ["agy --prompt-interactive look at this @", "-zsh @"]],
    ["a terminal, with a first question about a flag", ["agy --model m -i explain the -p flag of mkdir @", "-zsh @"]],
  ])("is a person in %s", (_, lines) => {
    expect(writer(...lines)).toBe("person");
  });

  it.each([
    ["it is asked once", [`${PROGRAM} --output-format json --model m -p=Write the notes.`, "timeout 60 agy", "-zsh @"]],
    ["it is asked once in a terminal", ["agy --print Write the notes. @", "-zsh @"]],
    ["an agent starts it in its shell", ["agy acp", "python3 drive.py", "zsh", AGENT, "T3 Code"]],
    ["another Antigravity starts it", ["agy @", "zsh", IN_T3, "T3 Code"]],
  ])("is a program when %s", (_, lines) => {
    expect(writer(...lines)).toBe("program");
  });

  it.each([
    ["its own app", ["/Applications/Antigravity.app/Contents/Resources/bin/language_server_macos_arm --x", "/Applications/Antigravity.app/Contents/MacOS/Antigravity"]],
    ["the server for several terminals", ["agy server run @", "-zsh @"]],
  ])("is not known in %s", (_, lines) => {
    expect(writer(...lines)).toBeNull();
  });

  it("is not known without the processes", () => {
    expect(antigravityPromptWriter(() => null, HOOK)).toBeNull();
  });
});

describe("the hooks of Antigravity", () => {
  const conversationId = "5d1c02b1-be76-4b57-9732-6aa607e782ff";
  let stub: OwnStub;
  let db: RecallDb;
  let atWork: string;

  beforeEach(async () => {
    stub = await startOwnStub();
    useOwnEnv(stub.url);
    vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
    vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", undefined);
    // Not the Keychain of the person who runs the tests.
    vi.stubEnv("PATH", "/nonexistent");
    vi.stubEnv("RECALL_REPO_OVERRIDE", "acme/shop");
    clearKeychainReadCache();
    db = freshOwnStore();
    atWork = join(dir, "data", "antigravity", conversationId);
    processes = [{ pid: process.ppid, ppid: 1, has_terminal: false, args: ["/opt/bin/antigravity", "acp"] }];
  });
  afterEach(async () => {
    closeDb();
    await stub.close();
    clearOwnEnv();
    clearKeychainReadCache();
  });

  const hook = async (hookEventName: string, more: Partial<AntigravityEvent> = {}, options: object = {}) => {
    const { injectSteps = [] } = await answerAntigravity({ hookEventName, conversationId, rootConversationId: conversationId, cwd: "/nowhere", transcriptPath: file, ...more }, { db, ...options });
    return injectSteps.map(({ systemMessage }) => systemMessage.systemMessage);
  };
  const before = (invocationNum: number, lastUserInput?: string, options?: object) => hook("PreInvocation", { invocationNum, lastUserInput }, options);
  const prompts = () => listActivityEvents(db, { session_id: conversationId, limit: 50 }).filter(({ request }) => request.name === "prompt_submitted");
  const waiting = (kind = "extract_rules_from_prompt") => listTasks(db, { status: "pending" }).filter((task) => task.kind === kind).map(({ payload }) => payload);
  /** He has said it in another session. */
  const remembers = (text: string) => createMemory(db, {
    type: "rule", text, scope: "repo", repo: "acme/shop", source: "user_correction", confidence: 0.9, dedupe: false,
    evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: text }],
  });
  const LIST = /^Recall \(acme\/shop\): what the user has told you about this project/;
  const REMINDER = /^Before you answer: go through all that Recall told you/;

  it("give the list once, and the reminder with each message", async () => {
    remembers("Deploy the shop on Mondays only.");
    types(inT3("Please look at the shop."));
    const first = await before(0, inT3("Please look at the shop."));
    expect(first).toEqual([expect.stringMatching(LIST), expect.stringMatching(REMINDER)]);
    expect(first[0]).toContain("Deploy the shop on Mondays only.");
    first.forEach(note);
    calls();
    gets("a.txt");
    expect(await before(1, inT3("Please look at the shop."))).toEqual([]);
    says("It looks fine.");
    types("And the cart?");
    expect(await before(0, "And the cart?")).toEqual([expect.stringMatching(REMINDER)]);
  });

  it("give the list to a conversation that was there before Recall, without reading its old messages", async () => {
    remembers("Deploy the shop on Mondays only.");
    types("From now on deploy the old shop on Sundays.");
    says("ok");
    types("Please look at the cart of the shop.");
    expect(await before(0, "Please look at the cart of the shop.")).toEqual([expect.stringMatching(LIST), expect.stringMatching(REMINDER)]);
    expect(waiting()).toMatchObject([{ raw_prompt: "Please look at the cart of the shop.", typed: true, agent_said: "ok" }]);
  });

  it("give the list again when the conversation was made shorter, also in the middle of a turn", async () => {
    remembers("Deploy the shop on Mondays only.");
    types("Please look at the shop.");
    (await before(0, "Please look at the shop.")).forEach(note);
    calls();
    gets("a.txt");
    shortened();
    const again = await before(1, "Please look at the shop.");
    expect(again).toEqual([expect.stringMatching(LIST)]);
    again.forEach(note);
    calls();
    expect(await before(2, "Please look at the shop.")).toEqual([]);
    expect(prompts()).toHaveLength(1);
  });

  it("hand over each message once, as he typed it, with what the agent had said", async () => {
    types(inT3("From now on deploy the shop on Mondays."));
    await before(0, inT3("From now on deploy the shop on Mondays."));
    await before(0, inT3("From now on deploy the shop on Mondays."));
    says("Shall the cart go out on Mondays, too?");
    types("yes");
    await before(0, "yes");
    expect(waiting()).toMatchObject([
      { raw_prompt: "From now on deploy the shop on Mondays.", agent: "antigravity", typed: true },
      { raw_prompt: "yes", agent_said: "Shall the cart go out on Mondays, too?", typed: true },
    ]);
  });

  it("hand over what he types while the agent works", async () => {
    types("Please look at the shop.");
    await before(0, "Please look at the shop.");
    calls();
    types("And never deploy the shop on Fridays.");
    types("Always ask Mira first.");
    calls();
    gets("a.txt");
    await before(1, "Always ask Mira first.");
    await before(2, "Always ask Mira first.");
    expect(waiting().map(({ raw_prompt }) => raw_prompt)).toEqual(["Please look at the shop.", "And never deploy the shop on Fridays.", "Always ask Mira first."]);
  });

  it("do not take a message of an agent for his", async () => {
    const brief = '[T3 Code: the agent in T3 thread "a1" sent this message, not the user.]\n\nFrom now on deploy the shop on Sundays.';
    types(inT3(brief));
    await before(0, inT3(brief));
    expect(waiting()).toEqual([]);
    expect(prompts()).toMatchObject([{ result: { capture_skipped: "agent_authored" } }]);
  });

  it("do not take the question of a script for his", async () => {
    processes = [{ pid: process.ppid, ppid: 1, has_terminal: false, args: ["/opt/bin/antigravity", "-p=From", "now", "on", "deploy", "on", "Sundays."] }];
    types("From now on deploy the shop on Sundays.");
    await before(0, "From now on deploy the shop on Sundays.");
    expect(waiting()).toEqual([]);
    expect(prompts()).toMatchObject([{ result: { capture_skipped: "automated" } }]);
  });

  it("say nothing to a subagent and read nothing of it", async () => {
    remembers("Deploy the shop on Mondays only.");
    types("Deploy the shop on Sundays from now on.");
    expect(await hook("PreInvocation", { invocationNum: 0, rootConversationId: "another" })).toEqual([]);
    expect(prompts()).toEqual([]);
  });

  it("read nothing when he sent only a picture", async () => {
    types(inT3(""));
    await before(0, inT3(""));
    expect(prompts()).toEqual([]);
  });

  it("do not take a command for the program for a message, but one with words behind it", async () => {
    for (const text of ["/compact", "/plan deploy the shop on Mondays from now on"]) {
      types(text);
      await before(0, text);
    }
    expect(waiting().map(({ raw_prompt }) => raw_prompt)).toEqual(["/plan deploy the shop on Mondays from now on"]);
  });

  it("work without the file, as well as they can", async () => {
    remembers("Deploy the shop on Mondays only.");
    const gone = { transcriptPath: join(dir, "gone.jsonl") };
    const message = (text: string, invocationNum = 0) => hook("PreInvocation", { ...gone, invocationNum, lastUserInput: text });
    expect(await message("Never deploy the shop on Fridays.")).toEqual([expect.stringMatching(LIST), expect.stringMatching(REMINDER)]);
    expect(await message("Never deploy the shop on Fridays.", 1)).toEqual([]);
    expect(await message("Always ask Mira first.")).toEqual([expect.stringMatching(REMINDER)]);
    expect(waiting().map(({ raw_prompt }) => raw_prompt)).toEqual(["Never deploy the shop on Fridays.", "Always ask Mira first."]);
  });

  it("read messages also when he wants nothing said to them, and then nothing counts as said", async () => {
    vi.stubEnv("RECALL_SESSION_LIST", "off");
    confirmMemory(db, remembers("Deploy the shop on Mondays only."));
    const given = () => db.$client.prepare("select count(*) n from memory_injections").get() as { n: number };
    types("On which day do we deploy the shop?");
    const start = await before(0, "On which day do we deploy the shop?", { silentOnMessages: true });
    expect([start.length, given().n]).toEqual([1, 1]);
    types("Do we deploy the shop on Fridays?");
    expect([await before(0, "Do we deploy the shop on Fridays?", { silentOnMessages: true }), given().n]).toEqual([[], 1]);
    expect(waiting()).toHaveLength(2);
  });

  it("give what comes without the list only once, too", async () => {
    vi.stubEnv("RECALL_SESSION_LIST", "off");
    confirmMemory(db, remembers("Deploy the shop on Mondays only."));
    const START = /^Recall \(acme\/shop\):\n[\s\S]*Deploy the shop on Mondays only/;
    const turn = async (text: string) => { types(text); return before(0, text, { silentOnMessages: true }); };
    expect(await turn("Please look at the shop.")).toEqual([expect.stringMatching(START)]);
    expect(await turn("And at the cart.")).toEqual([]);
    shortened();
    expect(await before(1, "And at the cart.", { silentOnMessages: true })).toEqual([expect.stringMatching(START)]);
    expect(await turn("And at the till.")).toEqual([]);
  });

  it("hand over what he types while the agent works also when the file came late", async () => {
    const at = (seconds: number) => ({ created_at: new Date(Date.now() + seconds * 1_000).toISOString().replace(/\.\d+/, "") });
    rmSync(file);
    await before(0, "Please look at the shop.");
    add("USER_EXPLICIT", "USER_INPUT", { content: "Please look at the shop.", ...at(-5) });
    calls();
    add("USER_EXPLICIT", "USER_INPUT", { content: "And never deploy the shop on Fridays.", ...at(5) });
    await before(1, "And never deploy the shop on Fridays.");
    expect(waiting().map(({ raw_prompt }) => raw_prompt)).toEqual(["Please look at the shop.", "And never deploy the shop on Fridays."]);
  });

  it("read his answers on a card", async () => {
    types("Please look at the shop.");
    await before(0, "Please look at the shop.");
    const args = { questions: [{ question: "On which day shall the shop go out from now on?", options: ["Monday", "Friday"], is_multi_select: false }] };
    await hook("PostToolUse", { toolCall: { name: "ask_question", args }, result: "A1: User Skipped" });
    await hook("PostToolUse", { toolCall: { name: "run_command", args }, result: "A1: Friday" });
    await hook("PostToolUse", { toolCall: { name: "ask_question", args }, result: "A1: Friday, and never before noon" });
    expect(waiting().slice(1)).toMatchObject([{ raw_prompt: "Friday, and never before noon", agent: "antigravity", agent_said: "- Monday\n- Friday\nOn which day shall the shop go out from now on?" }]);
  });

  it("note what the agent finished, and not when he stopped it", async () => {
    const done = "I deployed version 4 of the shop to the server in Prishtina and all 12 checks passed there.";
    types("Please deploy version 4 of the shop.");
    await before(0, "Please deploy version 4 of the shop.");
    says(done);
    await hook("Stop", { terminationReason: "USER_CANCELED" });
    await hook("Stop", { terminationReason: "ERROR" });
    expect(waiting("note_finished_work")).toEqual([]);
    await hook("Stop", { terminationReason: "NO_TOOL_CALL" });
    expect(waiting("note_finished_work")).toMatchObject([{ answer: done, agent: "antigravity", repo: "acme/shop" }]);
  });

  it("keep one small file for each conversation, and forget it after months", async () => {
    const old = join(dir, "data", "antigravity", "old");
    mkdirSync(join(dir, "data", "antigravity"), { recursive: true });
    writeFileSync(old, "x");
    utimesSync(old, new Date(0), new Date(0));
    types("first");
    await before(0, "first");
    expect(readdirSync(join(dir, "data", "antigravity"))).toEqual([conversationId]);
    expect(readFileSync(atWork, "utf-8")).toBe("2027-01-02T14:00:00Z 000000000");
  });

  it("take no name of a file from outside", async () => {
    types("Never deploy the shop on Fridays.");
    for (const name of ["../escape", "a/b", "", undefined]) {
      expect(await hook("PreInvocation", { invocationNum: 0, conversationId: name, rootConversationId: name })).toEqual([]);
    }
    expect(existsSync(join(dir, "data", "antigravity"))).toBe(false);
  });

  it("go on with the rest when one part fails", async () => {
    remembers("Deploy the shop on Mondays only.");
    types("Never deploy the shop on Fridays.");
    writeFileSync(join(dir, "data"), "a file where the folder should be");
    expect(await before(0, "Never deploy the shop on Fridays.")).toEqual([expect.stringMatching(LIST), expect.stringMatching(REMINDER)]);
    expect(readFileSync(join(dir, ".recall", "logs", "hook-errors.log"), "utf-8")).toContain("antigravity mark");
  });
});

describe("the program of the hooks", () => {
  let server: Server;
  let asked: { path: string; body: Record<string, unknown> }[];
  /** So many of the next messages the service cannot take. */
  let faults: number;
  beforeEach(async () => {
    asked = [];
    faults = 0;
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (part) => { body += part; }).on("end", () => {
        asked.push({ path: req.url!, body: JSON.parse(body) });
        if (req.url === "/hook/prompt" && faults-- > 0) return res.writeHead(500).end(JSON.stringify({ error: "the store is busy" }));
        const text = req.url === "/hook/session-start" ? "the list" : "the reminder";
        res.setHeader("Content-Type", "application/json").end(JSON.stringify(req.url === "/hook/session-list" ? {} : { injection: { text, as_it_is: true } }));
      });
    });
    await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
  });
  afterEach(() => new Promise((done) => { server.closeAllConnections(); server.close(done); }));

  /** As Antigravity starts it. */
  const run = (input: string, ...args: string[]) => new Promise<{ code: number | null; said: string }>((done) => {
    const child = spawn(process.execPath, [resolve("node_modules/tsx/dist/cli.mjs"), resolve("src/antigravity-hook.ts"), ...args], {
      env: { PATH: process.env.PATH, HOME: dir, RECALL_PORT: String((server.address() as AddressInfo).port) }, stdio: ["pipe", "pipe", "ignore"],
    });
    let said = "";
    child.stdout.setEncoding("utf-8").on("data", (part: string) => { said += part; });
    child.on("close", (code) => done({ code, said }));
    child.stdin.end(input);
  });
  const event = (more: object = {}) => JSON.stringify({ hookEventName: "PreInvocation", conversationId: "c1", rootConversationId: "c1", cwd: dir, transcriptPath: file, invocationNum: 0, lastUserInput: "first", ...more });

  it("answers with the steps that Antigravity puts in front of its model", async () => {
    types("first");
    const { code, said } = await run(event());
    expect(code).toBe(0);
    expect(JSON.parse(said)).toEqual({ injectSteps: [{ systemMessage: { systemMessage: "the list" } }, { systemMessage: { systemMessage: "the reminder" } }] });
    expect(asked.map(({ path }) => path)).toEqual(["/hook/session-start", "/hook/session-list", "/hook/session-list", "/hook/session-list", "/hook/prompt"]);
    expect(asked.at(-1)!.body).toMatchObject({ agent: "antigravity", session_id: "c1", text: "first", repo_path: dir, transcript_path: file });
  });

  it("asks the service for nothing in a call that brings nothing new", async () => {
    types("first");
    await run(event());
    asked = [];
    calls();
    expect(await run(event({ invocationNum: 1 }))).toEqual({ code: 0, said: "{}\n" });
    expect(asked).toEqual([]);
  });

  it("brings a message again that the service could not take, and all behind it, for ten minutes", async () => {
    const minutesAgo = (minutes: number) => ({ created_at: new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d+/, "") });
    const typed = (content: string, minutes: number) => add("USER_EXPLICIT", "USER_INPUT", { content, ...minutesAgo(minutes) });
    const texts = () => asked.splice(0).filter(({ path }) => path === "/hook/prompt").map(({ body }) => body.text);
    faults = 1;
    typed("first", 2);
    await run(event());
    expect(texts()).toEqual(["first"]);
    typed("second", 1);
    faults = 1;
    await run(event({ invocationNum: 1, lastUserInput: "second" }));
    expect(texts()).toEqual(["first"]);
    await run(event({ invocationNum: 2, lastUserInput: "second" }));
    await run(event({ invocationNum: 3, lastUserInput: "second" }));
    expect(texts()).toEqual(["first", "second"]);
    // One that no service can take must not hold up the others for good.
    const late = { conversationId: "c2", rootConversationId: "c2", transcriptPath: file };
    writeFileSync(file, "");
    typed("first", 30);
    faults = 1;
    await run(event(late));
    await run(event({ ...late, invocationNum: 1 }));
    expect(texts()).toEqual(["first"]);
  }, 30_000);

  it("keeps quiet about messages when he wants that", async () => {
    types("first");
    expect(JSON.parse((await run(event(), "--no-prompt-injection")).said)).toEqual({ injectSteps: [{ systemMessage: { systemMessage: "the list" } }] });
    expect(asked.at(-1)).toMatchObject({ path: "/hook/prompt", body: { text: "first", silent: true } });
  });

  it("never stands in the way of Antigravity", async () => {
    for (const input of ["", "no json", "[]", "null", "{}"]) expect(await run(input)).toEqual({ code: 0, said: "{}\n" });
  });
});
