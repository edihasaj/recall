import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isQuoteOf, isTypedIn, ownWordsBehind, ownWordsOf } from "../src/capture/own-words.js";
import { closeDb, type RecallDb } from "../src/db/client.js";
import { compileContext, compileContextHybrid } from "../src/compiler/context.js";
import { renderOwnWords } from "../src/compiler/context-render.js";
import { buildSessionList } from "../src/compiler/session-list.js";
import { dispatchPendingTasks } from "../src/maintenance/dispatcher.js";
import { handlePromptHook } from "../src/cli/hook.js";
import { confirmMemory, queryMemories } from "../src/models/memory.js";
import type { MemoryItem } from "../src/types.js";
import { clearOwnEnv, freshOwnStore, startOwnStub, useOwnEnv, type OwnStub } from "./helpers/own-server.js";

// Each line is written in English. A name that is also a word gets lost on the way: "Birne" is a shop, and the
// translation makes a pear of it. So the user's own sentence stays with the line and stands behind it.

const MESSAGE = "schau kurz warum der test rot ist. die lieferung bei birne kostet jetzt 2,50 statt 3";
const LINE = "The delivery at the pear costs 2.50 now instead of 3.";
const QUOTE = "die lieferung bei birne kostet jetzt 2,50 statt 3";

describe("whether the user has typed a quote", () => {
  it.each([
    ["as it stands there", "kostet jetzt 2,50", true],
    ["with other signs and spaces", "Kostet  jetzt 2,50!", true],
    ["without its accents", "andere keinen", true],
    ["with one word of four in another way", "lieferung bei birne costs", true],
    ["with two words of four in another way", "delivery bei birne costs", false],
    ["of somebody else", "der server ash ist neu", false],
    ["with a word written in two", "die Liefer-ung bei Birne kostet", true],
    ["that begins and ends inside of words", "ferung bei bir", false],
    ["with words that stand elsewhere in it", "jetzt kostet die lieferung rot", false],
    ["that is empty", "", false],
    ["that has no word", "…", false],
  ])("%s", (_, quote, expected) => {
    expect(isTypedIn(`${MESSAGE}. ändere keinen ohne ihn`, quote)).toBe(expected);
  });

  it("counts what was blanked as no word of his", () => {
    expect([isTypedIn("[REDACTED]", "[REDACTED]"), isTypedIn("the gate opens with [REDACTED], keep it shut", "[REDACTED], keep it shut")]).toEqual([false, true]);
  });

  it("works for a language that writes no spaces", () => {
    expect([isTypedIn("请以后都用中文回答，谢谢", "以后都用中文"), isTypedIn("别用elm，保持干净", "别用 elm"), isTypedIn("请以后都用中文回答", "部署到新服务器")]).toEqual([true, true, false]);
  });
});

describe("whether every word of a quote is the user's", () => {
  it.each([
    ["please use the shop", "use the shop"],
    ["dont ask me every single time", "don't ask me every single time"],
    ["and dont touch the prices", "don\u2019t touch the prices"],
    ["fix everth8ng and teh recieved mails", "Fix everything and the received mails"],
    ["keep it in the front end", "keep it in the frontend"],
    ["the bussines opens tommorow at nine", "the business opens tomorrow"],
    ["no, use the shp of nora", "use the shop of nora"],
    ["do it by hand or not. ok then do it by hnad", "do it by hand"],
    ["teh frontend has to look the same as the app", "the front end has to look the same as the app"],
    ["send an e-mail only on fridays", "send an email only on fridays"],
    ["never mind, use the shop of nora", "use the shop of nora"],
    ["no i need the report on friday", "i need the report on friday"],
    ["no, not those, they carry more settings", "no, not those, they carry more settings"],
    ["no use the shop of nora", "no, use the shop of nora"],
    ["jo, perdor dyqanin e nores", "perdor dyqanin e nores"],
    ["dont. use the shop of nora", "use the shop of nora"],
    ["fix it. send the report, then call him. and dont wait for nora", "send the report, then call him. and dont wait"],
    ["did they ever use the shop of nora", "use the shop of nora"],
    ["benutze den laden von nora nicht nur montags", "benutze den laden von nora"],
    ["benutze den laden von nora, nicht den markt", "benutze den laden von nora"],
    ["use the shop. never use the shop on friday", "use the shop"],
    ["dont use npm use pnpm in the web app", "use pnpm in the web app"],
    ["not today. in any case use the shop of nora", "use the shop of nora"],
    ["请以后都用中文回答，谢谢", "以后都用中文"],
    ["别用旧商店。以后都使用新商店", "使用新商店"],
    ["别。以后都使用新商店", "以后都使用新商店"],
    ["新しい店を使ってください", "新しい店を使って"],
    ["this knot 新商店", "新商店"],
  ])("%s: %s", (message, quote) => {
    expect(isQuoteOf(message, quote)).toBe(true);
  });

  it.each([
    ["please use the shop", "never use the shop"],
    ["the work on it is done for now", "the work on it is dont for now"],
    ["did you ever ask me that before", "did you never ask me that before"],
    ["the agent can read the mails here", "the arent can read the mails here"],
    ["ist das eine kleine rechnung für uns", "ist das keine rechnung für uns"],
    ["please deliver the boxes to him today", "please delete the boxes to him today"],
    ["the store opens the door at nine", "the stop opens the door at nine"],
    ["please reactivate the account of nora", "please deactivate the account of nora"],
    ["commit the change before you go", "comment the change before you go"],
    ["check the format of this file", "check the force of this file"],
    ["we pay 4500 for the year in all", "we pay 4600 for the year in all"],
    ["put it on the list for me", "put it no the list for me"],
    ["nora pays the shop", "the shop pays nora"],
    ["always use pnpm in this repo, and please do not ask me about it", "not always use pnpm"],
    ["please do not use the shop of nora", "please do use the shop of nora"],
    ["never use the shop of nora", "use the shop of nora"],
    ["dont use teh shop of nora", "use the shop of nora"],
    ["ship the boxes of nora today", "skip the boxes of nora today"],
    ["send the report on friday please", "send report friday please thereport"],
    ["always deploy to staging first. i never want mails on sundays", "never deploy to staging"],
    ["the canon event is on friday", "none vent"],
    ["please use the shop", "e the sho"],
    ["use pnpm, except in web", "use pnpm in web"],
    ["use pnpm instead of npm", "use npm"],
    ["dont ask me every single time", "dont ask me every time"],
    ["put it into box2 at nine", "put it into box at nine"],
    ["do not automatically merge the requests of nora", "merge the requests of nora"],
    ["i dont want you to just merge the requests", "merge the requests"],
    ["never again use the shop of nora", "use the shop of nora"],
    ["dont always use the shop of nora", "use the shop of nora"],
    ["avoid using the shop of nora", "using the shop of nora"],
    ["we no longer use the shop of nora", "use the shop of nora"],
    ["mos e bej merge pa mu pyt", "bej merge pa mu pyt"],
    ["nuk du me perdor dyqanin e nores", "perdor dyqanin e nores"],
    ["sduhet me perdor dyqanin e nores", "perdor dyqanin e nores"],
    ["sduhet te perdor dyqanin e nores", "perdor dyqanin e nores"],
    ["nuk dua ta perdor dyqanin e nores", "perdor dyqanin e nores"],
    ["mos ta dergo raportin e nores", "dergo raportin e nores"],
    ["mos i dergo raportet e nores", "dergo raportet e nores"],
    ["mos ma dergo raportin e nores", "dergo raportin e nores"],
    ["you dont need to use the shop of nora", "use the shop of nora"],
    ["you dont have to use the shop of nora", "use the shop of nora"],
    ["dont try to use the shop of nora", "use the shop of nora"],
    ["nie mehr den laden von nora benutzen", "den laden von nora benutzen"],
    ["jo vetem dyqani i nores", "vetem dyqani i nores"],
    ["jo ne dyqanin e nores", "ne dyqanin e nores"],
    ["no deploys on friday please", "deploys on friday"],
    ["no more deploys on friday please", "deploys on friday"],
    ["never let him use the shop of nora", "use the shop of nora"],
    ["donot use the shop of nora", "use the shop of nora"],
    ["nora is not to be used for it", "used for it"],
    ["dont ever use the shop of nora", "use the shop of nora"],
    ["never in a million years use the shop of nora", "use the shop of nora"],
    ["do not under any circumstances use the shop of nora", "use the shop of nora"],
    ["i never in my life use the shop of nora", "use the shop of nora"],
    ["do not at any time use the shop of nora", "use the shop of nora"],
    ["dont you dare to. i dont want you to please use the shop of nora", "use the shop of nora"],
    ["auf keinen fall den laden von nora benutzen", "den laden von nora benutzen"],
    ["unter keinen umständen den laden von nora benutzen", "den laden von nora benutzen"],
    ["do not use the shop", "shop"],
    ["call him instead of using the shop of nora", "using the shop of nora"],
    ["call him rather than using the shop of nora", "using the shop of nora"],
    ["never:\n- use the shop of nora\n- call him", "use the shop of nora"],
    ["benutze niemals den laden von nora", "den laden von nora"],
    ["benutze keinesfalls den laden von nora", "den laden von nora"],
    ["benutze den laden von nora nicht mehr. danke dir", "benutze den laden von nora"],
    ["benutze den laden von nora nicht am freitag", "benutze den laden von nora"],
    ["benutze den laden von nora nie wieder", "benutze den laden von nora"],
    ["use the shop xundefined", "use the shop x"],
    ["use the shop", "use the shopundefined"],
    ["请以后都用中文回答，谢谢", "以后都用英文"],
    ["请以后都用中文回答，谢谢", "用"],
    ["请不要使用旧商店", "使用旧商店"],
    ["别使用旧商店", "使用旧商店"],
    ["不要再使用旧商店", "使用旧商店"],
    ["以后 never 使用旧商店", "使用旧商店"],
    ["please never 使用旧商店", "使用旧商店"],
    ["do not automatically use 新商店", "use 新商店"],
    ["古い店を使わないでください", "古い店を使わ"],
    ["古い店を使ってはいけない", "古い店を使って"],
    ["古い店を使うな", "古い店を使う"],
    ["อย่าใช้ร้านเก่า", "ใช้ร้านเก่า"],
  ])("not in %s: %s", (message, quote) => {
    expect(isQuoteOf(message, quote)).toBe(false);
  });
});

describe("which words of the user stay with a line", () => {
  it("is his sentence with the quote, and not the order beside it", () => {
    expect(ownWordsBehind(LINE, MESSAGE, [QUOTE])).toBe(QUOTE);
    expect(ownWordsBehind(LINE, MESSAGE, ["kostet jetzt 2,50"])).toBe(QUOTE);
    expect(ownWordsBehind(LINE, `Hallo!\n\n${MESSAGE}\nDanke.`, ["Kostet  jetzt 2,50"])).toBe(QUOTE);
  });

  it("is nothing when the line is in his own language", () => {
    expect(ownWordsBehind("Delivery at Birne costs 2.50 now, no longer 3.", "delivery at birne costs 2.50 now, no longer 3", ["delivery at birne costs 2.50"])).toBeNull();
    expect(ownWordsBehind("Use pnpm, not Yarn.", "and no yarn here please, use pnpm", ["no yarn here"])).toBeNull();
  });

  it("holds the sentences behind the other lines of the message too, because the name often stands there", () => {
    const message = "bei birne macht valon die preise. ändere keinen ohne ihn. und mach den knopf grün";
    const quotes = ["ändere keinen ohne ihn", "bei birne macht valon die preise"];
    expect(ownWordsBehind("Never change a price without asking Valon first.", message, quotes)).toBe("bei birne macht valon die preise. ändere keinen ohne ihn.");
  });

  it("is only the sentence behind this line when all of them are too long", () => {
    const long = `der laden birne hat ${"viele ".repeat(50)}preise.`;
    const message = `ändere keinen ohne ihn. ${long}`;
    expect(ownWordsBehind("Never change a price without asking first.", message, ["ändere keinen ohne ihn", "der laden birne"])).toBe("ändere keinen ohne ihn.");
    const cut = ownWordsBehind("The shop has many prices.", message, ["der laden birne"])!;
    expect([cut.length, cut.endsWith("…")]).toEqual([240, true]);
  });

  it.each([["no quote", []], ["an empty one", [""]], ["words that are not in the message", ["die lieferung kostet nichts"]], ["such words, also when those of another line are there", ["die lieferung kostet nichts", QUOTE]]])("is nothing with %s", (_, quotes) => {
    expect(ownWordsBehind(LINE, MESSAGE, quotes)).toBeNull();
  });

  it("is nothing when he says only a few words, which mean nothing without the question", () => {
    for (const few of ["die lieferung jetzt", "ja klar, so"]) expect(ownWordsBehind(LINE, few, [few])).toBeNull();
    expect(ownWordsBehind(LINE, "die lieferung kostet jetzt", ["die lieferung kostet jetzt"])).toBe("die lieferung kostet jetzt");
    expect([ownWordsBehind("Answer in Chinese.", "用中文", ["用中文"]), ownWordsBehind("Always answer in Chinese.", "以后都用中文回答", ["以后都用中文回答"])]).toEqual([null, "以后都用中文回答"]);
  });

  it("is nothing when the line holds his words already, numbers aside", () => {
    const line = "Bookings of the gym are kept for a day; then remind twice and cancel after 3 days.";
    for (const same of ["remind twice, then cancel after 3 days", "remind twice, then cancel it after 3 days please"]) expect(ownWordsBehind(line, same, ["remind twice"])).toBeNull();
    expect(ownWordsBehind(line, "remind twice, then cancel, that is what vesa wants after 3 days", ["remind twice"])).toBe("remind twice, then cancel, that is what vesa wants after 3 days");
    expect(ownWordsBehind("At the pear it costs 2.50 instead of 3.20 now.", "birne 2,50 statt 3,20", ["birne 2,50"])).toBe("birne 2,50 statt 3,20");
  });

  it("works without spaces between the words", () => {
    const message = "请看一下测试。梨子店的运费现在是2.50。谢谢！";
    expect(ownWordsBehind("The delivery at the pear shop costs 2.50 now.", message, ["梨子店的运费现在是2.50"])).toBe("梨子店的运费现在是2.50。");
  });
});

describe("which of them stand behind the line now", () => {
  const said = (timestamp: string, own_words?: string, more: object = {}) =>
    ({ type: "session_correction" as const, session: timestamp, timestamp, context: "x", ...(own_words ? { own_words } : {}), ...more });
  const [monday, tuesday] = ["2027-01-04T09:00:00Z", "2027-01-05T09:00:00Z"];

  it("are the last ones", () => {
    expect(ownWordsOf({ evidence: [said(tuesday, "neu"), said(monday, "alt")] })).toBe("neu");
    expect(ownWordsOf({ evidence: [said(monday, "alt", { said_again_at: "2027-01-06T09:00:00Z" }), said(tuesday, "neu")] })).toBe("alt");
  });

  it("are none when he said it last in the language of the line", () => {
    expect(ownWordsOf({ evidence: [said(monday, "alt"), said(tuesday)] })).toBeNull();
  });

  it("stay when he confirms the line, and never come from an agent", () => {
    expect(ownWordsOf({ evidence: [said(monday, "alt"), said(tuesday, undefined, { context: "user explicitly confirmed" })] })).toBe("alt");
    expect(ownWordsOf({ evidence: [said(monday, "alt", { reported_by_agent: true })] })).toBeNull();
  });
});

describe("a translated line on its way to an agent", () => {
  let stub: OwnStub;
  let db: RecallDb;
  const repo = "acme/shop";

  beforeEach(async () => {
    stub = await startOwnStub();
    useOwnEnv(stub.url);
    vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
    vi.stubEnv("RECALL_LLM_CAPTURE_DISABLED", undefined);
    db = freshOwnStore();
  });
  afterEach(async () => {
    closeDb();
    await stub.close();
    vi.unstubAllEnvs();
    clearOwnEnv();
  });

  async function type(text: string, line: string, quote: string, session_id = "s1"): Promise<void> {
    const rules = [{ text: line, type: "decision", scope: "repo", confidence: 0.9, durability: "durable", durability_evidence: quote }];
    stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules }) } }] } }));
    await handlePromptHook({ session_id, repo, text, agent: "claude-code", typed: true }, { db });
    expect((await dispatchPendingTasks(db, { provider: "own" })).applied).toBe(1);
  }
  const list = (): string => buildSessionList(db, { repo }).parts.map(({ text }) => text).join("\n");

  it("stands on the list of a session with his words behind it, and one sentence says what they are", async () => {
    await type(MESSAGE, LINE, QUOTE);
    expect(list()).toContain(`${LINE} (own words: "${QUOTE}")`);
    expect(list()).toContain("A line with own words behind it is a translation.");
    confirmMemory(db, queryMemories(db, { repo })[0]!.id);
    expect(list()).toContain(`${LINE} (own words: "${QUOTE}")`);
  });

  it("changes nothing on a list without a translation", async () => {
    await type("delivery at birne costs 2.50 now, no longer 3", "Delivery at Birne costs 2.50 now, no longer 3.", "delivery at birne costs 2.50 now");
    expect(list()).toMatch(/no longer 3\.$/);
    expect(list()).not.toContain("own words");
  });

  it("comes with them to an agent that asks", async () => {
    await type(MESSAGE, LINE, QUOTE);
    const answer = await compileContextHybrid(db, { repo, session_id: "s2", query_text: "What does the delivery at the pear cost?" });
    expect(answer.text).toContain(`${LINE} (own words: "${QUOTE}")`);
    expect(answer.text).toContain("A line with own words behind it is a translation.");
  });

  it("keeps the words behind each of two lines apart when together they are too long", async () => {
    const [first, second] = [`beim laden birne ist ${"immer ".repeat(20)}zu am montag.`, `und valon macht ${"immer ".repeat(20)}die preise.`];
    const rules = [["The shop is closed on Monday.", first], ["Valon sets the prices.", second]].map(([text, quote]) =>
      ({ text, type: "decision", scope: "repo", confidence: 0.9, durability: "durable", durability_evidence: quote!.slice(0, 20) }));
    stub.respond(() => ({ status: 200, json: { choices: [{ message: { content: JSON.stringify({ rules }) } }] } }));
    await handlePromptHook({ session_id: "s1", repo, text: `${first} ${second}`, agent: "claude-code", typed: true }, { db });
    await dispatchPendingTasks(db, { provider: "own" });
    expect(new Map(queryMemories(db, { repo }).map((memory) => [memory.text, ownWordsOf(memory)]))).toEqual(new Map([["The shop is closed on Monday.", first], ["Valon sets the prices.", second]]));
  });

  it("stands in a pack without a question too", async () => {
    await type(MESSAGE, LINE, QUOTE);
    confirmMemory(db, queryMemories(db, { repo })[0]!.id);
    expect(compileContext(db, { repo, session_id: "s3" }).text).toContain(`${LINE} (own words: "${QUOTE}")`);
  });

  it("is made without the name of the repository, which is the name of nothing in the message", async () => {
    await type(MESSAGE, LINE, QUOTE);
    const [, question] = stub.requests[0]!.body.messages as Array<{ content: string }>;
    expect(question!.content).toContain("Repo: the one this session runs in");
    expect(question!.content).not.toContain(repo);
  });

  it("shows no password that stands in them", async () => {
    stub.named = { secrets: ["140592"] };
    await type("die lieferung bei birne kostet 2,50, und das tor geht mit 140592 auf", LINE, "die lieferung bei birne kostet 2,50");
    expect(list()).toContain('(own words: "die lieferung bei birne kostet 2,50, und das tor geht mit [REDACTED] auf")');
    // One that an older version of Recall did not know as such.
    const [memory] = queryMemories(db, { repo });
    const evidence = memory!.evidence.map((entry) => ({ ...entry, own_words: "der schlüssel ist AKIAIOSFODNN7EXAMPLE" }));
    expect(renderOwnWords({ ...memory!, evidence: evidence as MemoryItem["evidence"] })).toBe(' (own words: "der schlüssel ist [REDACTED]")');
  });
});
