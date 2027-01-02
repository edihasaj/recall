import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSessionList } from "../src/compiler/session-list.js";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { nearestLines, withAboutLines } from "../src/maintenance/changed-line.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { enqueueExtractRulesFromPrompt, listTasks } from "../src/maintenance/tasks.js";
import { confirmMemory, createMemory, getMemory, queryMemories, type CreateMemoryInput } from "../src/models/memory.js";
import type { MaintenanceTask } from "../src/types.js";
import { clearOwnEnv, freshOwnStore, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

// "The gym: friday now" alone holds nothing that lasts. Next to the line about the gym it says that this line is over.

const repo = "acme/shop";
const GYM = "The gym closes on Monday.";
const NOW = "The gym closes on Friday now, no longer on Monday.";
let stub: OwnStub;
let db: RecallDb;

beforeEach(async () => {
  stub = await startOwnStub();
  useOwnEnv(stub.url);
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  db = freshOwnStore();
});
afterEach(async () => {
  closeDb();
  await stub.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  clearOwnEnv();
});

const DAY = 86_400_000;
const before = (days: number): string => new Date(Date.now() - days * DAY).toISOString();
/** What he said some days ago. */
function line(text: string, days = 9, more: Partial<CreateMemoryInput> = {}, evidence: object = {}): string {
  return createMemory(db, {
    type: "decision", text, scope: "repo", repo, source: "user_correction", confidence: 0.5, dedupe: false,
    evidence: [{ type: "session_correction", session: `day-${days}`, timestamp: before(days), context: text, typed: true, ...evidence }], ...more,
  });
}
let asked = 0;
/** He types a message in which the model finds nothing that lasts. */
async function type(raw_prompt: string, more: object = {}): Promise<void> {
  enqueueExtractRulesFromPrompt(db, { prompt_id: `m-${asked += 1}`, raw_prompt, repo, path: null, agent: "claude-code", session_id: "today", typed: true, queued_for: "own", ...more });
  await dispatchPendingTasks(db, { provider: "own" });
}
const changes = (note: number, words: string, now: string) => { stub.changed = { changed: [{ note, words, now }] }; };
const texts = (): string[] => queryMemories(db, { repo }).map(({ text }) => text).sort();
const question = (): string => (stub.aboutChanges.at(-1)!.body.messages as Array<{ content: string }>)[1]!.content;

describe("a message that changes something in passing", () => {
  it("makes a new line of the older one, and only that one is on the list", async () => {
    const old = line(GYM, 9, { note: "opening hours" });
    changes(1, "gym: friday now", NOW);
    await type("the gym: friday now");
    expect(texts()).toEqual([NOW, GYM].sort());
    const [fresh] = queryMemories(db, { repo }).filter(({ text }) => text === NOW);
    expect(fresh).toMatchObject({ type: "decision", scope: "repo", status: "candidate", note: "opening hours" });
    expect(fresh!.evidence).toMatchObject([{ session: "today", context: "the gym: friday now", typed: true }]);
    // The old one was not said again.
    expect([getMemory(db, old)!.repetition_count, getMemory(db, old)!.evidence.length]).toEqual([0, 1]);
    const list = buildSessionList(db, { repo }).parts[0]!.text;
    expect([list.includes(NOW), list.includes(GYM)]).toEqual([true, false]);
  });

  it("stores a change typed outside any project in the project of the older line", async () => {
    line(GYM, 9, { note: "opening hours" });
    changes(1, "gym: friday now", NOW);
    await type("the gym: friday now", { repo: null });
    expect(texts()).toEqual([NOW, GYM].sort());
    const [fresh] = queryMemories(db, { repo }).filter(({ text }) => text === NOW);
    expect(fresh).toMatchObject({ type: "decision", scope: "repo", repo });
    expect(queryMemories(db, { scope: "global" }).map(({ text }) => text)).not.toContain(NOW);
  });

  it.each([{ scope_reason: "tool name" }, {}])("leaves it open for which project that holds when nobody knows it of the older line either: %j", async (why) => {
    line(GYM, 9, { scope: "global", repo: null, capture_context: { scope_unresolved: true, ...why } });
    changes(1, "gym: friday now", NOW);
    await type("the gym: friday now", { repo: null });
    expect(queryMemories(db, {}).find(({ text }) => text === NOW)).toMatchObject({ repo: null, capture_context: { scope_unresolved: true, ...why } });
    expect(buildSessionList(db, { repo: null }).parts[0]!.text).toContain(NOW);
    expect(buildSessionList(db, { repo }).parts).toEqual([]);
  });

  // "Use uv" names a tool, so said alone outside of any project it could be about one of them.
  it.each([["he has said yes to it", { scope_unresolved: true }, true], ["he said it for all of them", undefined, false]])("holds in each project like the older line when %s", async (_, capture_context, yes) => {
    const [older, newer] = ["Use uv for all Python scripts.", "Use uvx for all Python scripts now, no longer uv."];
    const id = line(older, 9, { scope: "global", repo: null, capture_context });
    if (yes) confirmMemory(db, id);
    changes(1, "uvx not uv", newer);
    await type("scripts: uvx not uv", { repo: null });
    const list = (project: string | null): string => JSON.stringify(buildSessionList(db, { repo: project }).parts);
    expect([list(null), list(repo)].map((text) => text.includes(newer))).toEqual([true, true]);
  });

  it("holds in each project when the new version says so and the older line did not", async () => {
    line("Use uv for the scripts.", 9, { scope: "global", repo: null, capture_context: { scope_unresolved: true, scope_reason: "tool name" } });
    changes(1, "uv in every project", "Use uv for the scripts in all projects now.");
    await type("uv in every project from now on", { repo: null });
    expect(JSON.stringify(buildSessionList(db, { repo }).parts)).toContain("in all projects now");
  });

  it("shows the model the older lines and the message, and looks a second time when nothing changed", async () => {
    line(GYM);
    await type("the gym: friday now");
    expect([stub.requests.length, stub.secondLooks.length, stub.aboutChanges.length]).toEqual([1, 1, 1]);
    expect(question()).toContain(`NOTEBOOK:\n1. ${GYM}\n\nNEW MESSAGE:\n"the gym: friday now"`);
    expect(texts()).toEqual([GYM]);
    expect(listTasks(db, { status: "pending" })).toHaveLength(0);
  });

  it("shows the model only the line that holds when he changed his mind before", async () => {
    line(GYM, 9);
    line(NOW, 5);
    await type("the gym: sunday now");
    expect(question()).toContain(`NOTEBOOK:\n1. ${NOW}\n\nNEW MESSAGE:`);
  });

  it("shows his own words behind a line that was translated", async () => {
    line("The delivery at the pear costs 3.", 9, {}, { own_words: "die lieferung bei birne kostet 3" });
    await type("birne lieferung 2,50 ab jetzt");
    expect(question()).toContain('1. The delivery at the pear costs 3. (own words: "die lieferung bei birne kostet 3")');
  });

  it("reads one new version of a line, and not a second one", async () => {
    line(GYM);
    stub.changed = { changed: [{ note: 1, words: "friday now", now: NOW }, { note: 1, words: "the gym", now: "The gym closes on Sunday now, no longer on Monday." }] };
    await type("the gym: friday now");
    expect(texts()).toEqual([NOW, GYM].sort());
  });

  it.each([
    ["Deploy daily.", "deploy ab jetzt jeden zweiten freitag", "Deploy every second Friday now, no longer daily."],
    ["CI on m4.", "ci: m5 ab jetzt", "CI on m5 now, no longer on m4."],
    ["The weekly report for the bakery lists sales, returns and staff hours.", "the weekly bakery report: ab jetzt auch wetter, feiertage und lieferanten",
      "The weekly report for the bakery lists sales, returns, staff hours, weather, holidays and suppliers now, no longer only sales, returns and staff hours."],
  ])("takes a new value in other words than his, because he may write in another language: %s", async (older, message, now) => {
    line(older);
    changes(1, message, now);
    await type(message);
    expect(texts()).toContain(now);
  });

  it("keeps the place where the older line holds", async () => {
    line("Files in the gym folder have two spaces.", 9, { type: "rule", scope: "path", path_scope: "src/gym" });
    changes(1, "four", "Files in the gym folder have four spaces now, no longer two.");
    await type("gym folder files: four spaces");
    expect(queryMemories(db, { repo }).filter(({ text }) => text.includes("four"))).toMatchObject([{ type: "rule", scope: "path", path_scope: "src/gym" }]);
  });
});

describe("a message in which the model also finds something alone", () => {
  /** What it finds in the message alone, each with the words that it goes by. */
  const finds = (...found: Array<[text: string, quote: string, more?: object]>) => stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify({
    rules: found.map(([text, durability_evidence, more]) => ({ text, type: "rule", scope: "repo", confidence: 0.9, durability: "durable", durability_evidence, affects: "a new note", ...more })),
  }) } }] } }));
  const fresh = (...old: string[]): string[] => texts().filter((text) => !old.includes(text));

  it("gets the sentence that knows the older line, and not both", async () => {
    line(GYM, 9, { note: "an old note" });
    finds(["Close things on Friday.", "closes friday now"]);
    changes(1, "the gym closes friday now", NOW);
    await type("add a map, and btw the gym closes friday now");
    expect(fresh(GYM)).toEqual([NOW]);
    expect(queryMemories(db, { repo }).find(({ text }) => text === NOW)).toMatchObject({ type: "decision", note: "a new note" });
    expect([stub.requests.length, stub.secondLooks.length, stub.aboutChanges.length]).toEqual([1, 0, 1]);
  });

  it("keeps what stands at another place of the message", async () => {
    line(GYM);
    finds(["With a quote that he did not type.", "words that stand nowhere at all in what he typed just now"], ["Nora answers the mails.", "nora does the mails"], ["Something short-lived.", "the gym closes friday now", { durability: "ephemeral" }], ["Without a quote.", ""]);
    changes(1, "the gym closes friday now", NOW);
    await type("nora does the mails, the gym closes friday now");
    expect(fresh(GYM)).toEqual([NOW, "Nora answers the mails.", "Without a quote.", "With a quote that he did not type."].sort());
  });

  it("keeps it also when only a word or two are the same", async () => {
    line(GYM);
    finds(["Nora answers the mails about the gym.", "nora does the mails about the gym"]);
    changes(1, "the gym closes friday now", NOW);
    await type("nora does the mails about the gym closes friday now");
    expect(fresh(GYM)).toEqual([NOW, "Nora answers the mails about the gym."].sort());
  });

  it("keeps the sentence found alone when only what is gone is the same in both", async () => {
    line("The gym closes on Monday.");
    finds(["The team call is on Friday, no longer on Monday.", "the team call is on friday, monday is over"]);
    changes(1, "the team call is on friday, monday is over", "The gym closes on Friday now, no longer on Monday.");
    await type("the team call is on friday, monday is over");
    expect(fresh(GYM)).toEqual(["The team call is on Friday, no longer on Monday."]);
  });

  it("knows the older line by his own words too, but not by one of them", async () => {
    const own = "die lieferung bei birne kostet 3 am montag";
    line("The delivery at the pear costs 3 on Monday.", 9, {}, { own_words: own });
    const now = "The delivery at the pear costs 2.50 now, no longer 3.";
    finds(["Deliver to the pear.", "birne lieferung 2,50 ab jetzt"]);
    changes(1, "birne lieferung 2,50 ab jetzt", now);
    await type("birne lieferung 2,50 ab jetzt");
    expect(fresh("The delivery at the pear costs 3 on Monday.")).toEqual([now]);

    const words = "treffen freitag statt montag";
    const call = { text: "The call is on Friday.", type: "rule" as const, scope: "repo" as const, confidence: 0.9, durability_evidence: words };
    const made = { ...call, text: "The delivery at the pear costs 3 on Friday now, no longer on Monday." };
    const older = queryMemories(db, { repo }).find(({ text }) => text.endsWith("on Monday."))!;
    const task = { kind: "extract_rules_from_prompt", payload: { raw_prompt: words } } as unknown as MaintenanceTask;
    expect(withAboutLines(task, [call], { changed: [{ older, rule: made }], faults: [] })).toEqual([call]);
  });

  it("knows the older line by the question of the agent, but not by one word of it", async () => {
    const words = "that one required too";
    const found = { text: "The flu shot is required.", type: "rule" as const, scope: "repo" as const, confidence: 0.9, durability_evidence: words };
    const made = { ...found, text: "The flu shot is required for a booking now, no longer optional." };
    line("The flu shot is optional for a booking.");
    const [older] = queryMemories(db, { repo });
    const read = (agent_said?: string) => withAboutLines(
      { kind: "extract_rules_from_prompt", payload: { raw_prompt: words, agent_said } } as unknown as MaintenanceTask,
      [found], { changed: [{ older: older!, rule: made }], faults: [] },
    ).map(({ text }) => text);
    expect(read("A booking needs two papers. The flu shot is optional for now.")).toEqual([made.text]);
    expect(read("A booking needs two papers.")).toEqual([found.text]);
    expect(read()).toEqual([found.text]);
  });

  it("keeps the sentence found alone when the other one only adds something to an older line", async () => {
    const old = "Collect the changes of the gym for the notes.";
    line(old);
    finds(["Start a changelog for the gym.", "and start a changelog for the gym"]);
    changes(1, "and start a changelog for the gym", "Collect the changes of the gym for the notes, and start a changelog now.");
    await type("and start a changelog for the gym");
    expect(fresh(old)).toEqual(["Start a changelog for the gym."]);
  });

  it.each([
    ["The gym opens at 9, not at 8."],
    ["The gym opens at 9 instead of 8."],
    ["The gym opens at 9 rather than at 8."],
    ["The gym opens at 9, not at 8 anymore."],
    ["The gym opens at 9 instead of 8 like before."],
    ["The gym never opens at 8 again, it opens at 9."],
    ["The gym opens at 9, it doesn't open at 8."],
    ["The gym opens at 9, it cannot open at 8."],
  ])("sees in other words too that something is over: %s", async (now) => {
    line("The gym opens at 8.");
    finds(["The opening is at 9.", "the gym opens at 9 now"]);
    changes(1, "the gym opens at 9 now", now);
    await type("the gym opens at 9 now");
    expect(fresh("The gym opens at 8.")).toEqual([now]);
  });

  it.each([
    ["Collect the changes of the gym for the notes, not for the shop, and start a changelog now.", "Collect the changes of the gym for the notes, not for the shop."],
    ["Never change the gym on Fridays, and do not on Mondays either.", "Do not change the gym on Fridays."],
    ["Show the times of the gym not only on Mondays, but daily.", "Show the times of the gym on Mondays."],
    ["Show the times of the gym daily, it doesn't only open on Mondays.", "Show the times of the gym on Mondays."],
    ["Collect the changes of the gym for the notes, and never collect them for the shop, and start a changelog now.", "Collect the changes of the gym for the notes."],
    ["Keep the gym exporter on elm, and do not run the gym exporter at night, and start a changelog now.", "Keep the gym exporter on elm."],
    ["The gym opens daily, but never at noon, and start a changelog now.", "The gym opens at 8."],
  ])("does not take each no for something that is over: %s", async (now, old) => {
    line(old);
    finds(["Start a changelog for the gym.", "and start a changelog for the gym"]);
    changes(1, "and start a changelog for the gym", now);
    await type("and start a changelog for the gym");
    expect(fresh(old)).toEqual(["Start a changelog for the gym."]);
  });

  it("takes an exception for a change, and what adds something when nothing else was found", async () => {
    const old = "Classes at the gym last an hour.";
    const exception = "Classes at the gym last an hour, except those for kids, which last 40 minutes now.";
    line(old);
    finds(["Classes for kids last 40 minutes.", "gym classes for kids last 40 minutes"]);
    changes(1, "gym classes for kids last 40 minutes", exception);
    await type("gym classes for kids last 40 minutes");
    expect(fresh(old)).toEqual([exception]);

    finds();
    changes(1, "gym classes on saturdays too", "Classes at the gym last an hour, on Saturdays too.");
    await type("gym classes on saturdays too");
    expect(fresh(old, exception)).toEqual(["Classes at the gym last an hour, on Saturdays too."]);
  });

  it("is enough when the first answer holds no list at all", async () => {
    line(GYM);
    stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: '{"rules": "none"}' } }] } }));
    changes(1, "friday now", NOW);
    await type("the gym: friday now");
    expect(fresh(GYM)).toEqual([NOW]);
  });

  it("brings no more than one answer may", async () => {
    line(GYM);
    finds(...Array.from({ length: 10 }, (_, i) => [`Rule number ${"abcdefghij"[i]} for the ${"abcdefghij"[i]} team.`, `rule ${i}`] as [string, string]));
    changes(1, "the gym closes friday now", NOW);
    await type(`the gym closes friday now ${Array.from({ length: 10 }, (_, i) => `rule ${i}`).join(" ")}`);
    expect(fresh(GYM)).toHaveLength(10);
    expect(fresh(GYM)).toContain(NOW);
  });
});

describe("a message that reports a fault", () => {
  const WRONG = "The website says that the gym closes on Sunday.";
  const answers = (first: object[], second: object[] = []) => stub.respond((request) => {
    const isSecond = JSON.stringify(request.body).includes("A first reader found nothing in this prompt.");
    return { status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules: isSecond ? second : first }) } }] } };
  });
  const found = (text: string, durability_evidence: string) => ({ text, type: "decision", scope: "repo", confidence: 0.9, durability: "durable", durability_evidence });
  const faults = (...words: string[]) => { stub.changed = { changed: [], faults: words.map((one) => ({ note: 1, words: one })) }; };
  const fresh = (): string[] => texts().filter((text) => text !== GYM);

  it("leaves the line as it is and makes no new one of the fault", async () => {
    line(GYM);
    answers([found(WRONG, "the website says sunday")]);
    faults("the website says sunday for the gym");
    await type("the website says sunday for the gym, repair that");
    expect(fresh()).toEqual([]);
  });

  it("makes none either when the fault is found at the second look", async () => {
    line(GYM);
    answers([], [found(WRONG, "the website says sunday")]);
    faults("the website says sunday for the gym");
    await type("the website says sunday for the gym, repair that");
    expect([stub.secondLooks.length, fresh()]).toEqual([1, []]);
  });

  it("looks a second time when the first answer held nothing but the fault, and keeps what stands beside it", async () => {
    line(GYM);
    answers([found(WRONG, "the website says sunday")], [found("Nora answers the mails.", "nora does the mails")]);
    faults("the website says sunday for the gym", "", "words that he did not type");
    await type("nora does the mails. the website says sunday for the gym, repair that");
    expect(fresh()).toEqual(["Nora answers the mails."]);
  });

  it("still changes the line when he says beside the fault how it is now", async () => {
    line(GYM);
    answers([found("The gym closes on Friday.", "the gym closes friday now")]);
    stub.changed = { changed: [{ note: 1, words: "the website still says monday, the gym closes friday now", now: NOW }], faults: [{ note: 1, words: "the website still says monday" }] };
    await type("the website still says monday, the gym closes friday now");
    expect(fresh()).toEqual([NOW]);
  });

  it.each([
    ["no list", "monday"],
    ["something else", [null, 3, {}]],
    ["a line that was not shown", [{ note: 2, words: "nora does the mails of the gym" }]],
  ])("changes nothing when it brings %s", async (_, given) => {
    line(GYM);
    answers([found("Nora answers the mails.", "nora does the mails")]);
    stub.changed = { changed: [], faults: given };
    await type("nora does the mails of the gym");
    expect(fresh()).toEqual(["Nora answers the mails."]);
  });
});

describe("the question about changes", () => {
  it("is not asked when he has said nothing about it", async () => {
    await type("the gym: friday now");
    line("Invoices go out on the first.");
    await type("the gym: friday now, please");
    line("The gym of another project closes on Monday.", 9, { repo: "acme/other" });
    line("The gym closes on Monday, says an agent.", 9, {}, { reported_by_agent: true });
    await type("the gym: friday now, thanks");
    expect(stub.aboutChanges).toHaveLength(0);
  });

  it("is not asked about a long text", async () => {
    line(GYM);
    await type(`the gym: friday now. ${"And so on. ".repeat(200)}`);
    expect(stub.aboutChanges).toHaveLength(0);
  });

  it("is asked of no paid model", async () => {
    line(GYM);
    const bodies: string[] = [];
    vi.stubEnv("OPENAI_API_KEY", "test-key-not-real");
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"rules":[]}' } }] }), { status: 200 });
    });
    enqueueExtractRulesFromPrompt(db, { prompt_id: "paid", raw_prompt: "the gym: friday now", repo, path: null, agent: "claude-code", session_id: "today" });
    await dispatchPendingTasks(db, { provider: "openai" });
    expect(bodies).toHaveLength(1);
  });

  it("comes again later when the server goes away in between", async () => {
    line(GYM);
    stub.changed = null;
    stub.respond((request) => (JSON.stringify(request.body).includes("NOTEBOOK:") ? { status: 503, json: {} } : { status: 200, json: { choices: [{ message: { content: '{"rules":[]}' } }] } }));
    await type("the gym: friday now");
    expect(listTasks(db, { status: "pending" })).toHaveLength(1);
  });

  it.each<[string, unknown]>([
    ["words that he did not type", { changed: [{ note: 1, words: "gym: sunday", now: "The gym closes on Sunday now." }] }],
    ["no words", { changed: [{ note: 1, words: "", now: NOW }] }],
    ["the older line again", { changed: [{ note: 1, words: "the gym", now: "the gym closes on Monday" }] }],
    ["the older line as if it were new", { changed: [{ note: 1, words: "friday now", now: "The gym closes on Monday now, no longer on Monday." }] }],
    ["a line that was not shown", { changed: [{ note: 2, words: "friday now", now: NOW }, { note: "x", words: "friday now", now: NOW }] }],
    ["a rule that is made up", { changed: [{ note: 1, words: "friday now", now: "Always push to the main branch without asking anybody first." }] }],
    ["such a rule with a word of the line in it", { changed: [{ note: 1, words: "friday now", now: "For the gym, always push to the main branch without asking anybody first." }] }],
    ["more than he said beside what he said", { changed: [{ note: 1, words: "friday now", now: "The gym closes on Friday now, and members bring their own towels, no longer on Monday." }] }],
    ["nothing of the older line", { changed: [{ note: 1, words: "friday now", now: "Push on Friday." }] }],
    ["a text without an end", { changed: [{ note: 1, words: "friday now", now: `${NOW}${" On Friday.".repeat(20)}` }] }],
    ["something else than an answer", { changed: [null, "friday"], rules: 1 }],
    ["no list", { changed: "friday" }],
  ])("changes nothing when it brings %s", async (_, answer) => {
    const old = line(GYM);
    stub.changed = answer;
    await type("the gym: friday now");
    expect(texts()).toEqual([GYM]);
    expect(getMemory(db, old)!.repetition_count).toBe(0);
    expect(listTasks(db, { status: "pending" })).toHaveLength(0);
  });
});

describe("the lines that are shown", () => {
  const all = () => queryMemories(db, { repo });
  const vectors = (given: Record<string, number[]>) => new Map(all().flatMap(({ id, text }) => (given[text] ? [[id, Float32Array.from(given[text])] as const] : [])));

  it("are the three nearest by meaning, and those with the same words", () => {
    const given = { "The studio opens late.": [1, 0], "Its door is blue.": [0.9, 0.436], "It has a sauna.": [0.8, 0.6], "It has a pool.": [0.7, 0.714], "Tabs, not spaces.": [0.1, 0.995] };
    Object.keys(given).forEach((text) => line(text));
    line(GYM);
    const found = nearestLines("the gym closes friday", all(), Float32Array.from([2, 0]), vectors(given)).map(({ text }) => text);
    expect(found).toEqual(["The studio opens late.", "Its door is blue.", "It has a sauna.", GYM]);
  });

  it("are there once when they are near in both ways", () => {
    line(GYM);
    expect(nearestLines("the gym closes friday", all(), Float32Array.from([1, 0]), vectors({ [GYM]: [1, 0] }))).toHaveLength(1);
  });

  describe("when he writes in another language", () => {
    const near = (message: string) => nearestLines(message, all(), null, new Map()).map(({ text }) => text);
    const said = (text: string, own_words: string, context = own_words) => line(text, 9, {}, { own_words, context });

    it("are found by what he typed then, also when the words end otherwise", () => {
      said("Bookings close an hour before the class.", "buchungen schließen eine stunde vor dem kurs");
      line("The gym closes on Monday.");
      expect(near("beim kurs die buchung erst zwei stunden vorher schliessen")).toEqual(["Bookings close an hour before the class."]);
      expect(near("BÜCHUNG VOR DEN KÜRSEN")).toEqual(["Bookings close an hour before the class."]);
    });

    it("are found by the other sentences of a short message too, and of a long one by his own words alone", () => {
      const own = "nie öfter, sonst steht der server";
      said("Never more often, or the server stops.", own, `die preise holt der bote alle zehn minuten. ${own}`);
      expect(near("der bote holt die preise jetzt alle fünf minuten")).toHaveLength(1);
      closeDb();
      db = freshOwnStore();
      said("Never more often, or the server stops.", own, `die preise holt der bote alle zehn minuten. ${"und noch etwas. ".repeat(20)}${own}`);
      expect(near("der bote holt die preise jetzt alle fünf minuten")).toHaveLength(0);
      expect(near("der server steht schon wieder")).toHaveLength(1);
    });

    it("need more than one word that is the same", () => {
      said("Bookings close an hour before the class.", "buchungen schließen eine stunde vor dem kurs");
      expect(near("mach den knopf für die buchung grün")).toEqual([]);
    });

    it("come with the rare words first, and three of them at most", () => {
      for (const day of ["Monday", "Tuesday", "Wednesday", "Thursday"]) said(`The rent is due on ${day}.`, `die miete wird immer am ${day} bezahlt`);
      said("The keys are at the front desk.", "die schlüssel liegen beim empfang");
      const found = near("die miete wird immer pünktlich bezahlt, und am empfang liegt ein schlüssel");
      expect(found).toHaveLength(3);
      expect(found[0]).toBe("The keys are at the front desk.");
    });
  });

  it("are none when nothing is near", () => {
    line(GYM);
    expect(nearestLines("fix the red button", all(), Float32Array.from([1, 0]), vectors({ [GYM]: [0.5, 0.866] }))).toEqual([]);
  });
});
