import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { eq } from "drizzle-orm";
import { changesAmong, lastChangeOf, saysTheSame } from "../src/capture/outdated.js";
import { saidAfter } from "../src/compiler/later-words.js";
import { buildSessionList } from "../src/compiler/session-list.js";
import { closeDb, initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { memories } from "../src/db/schema.js";
import { storeEmbedding } from "../src/embeddings/embeddings.js";
import { confirmMemory, createMemory, getMemory, rejectMemory, type CreateMemoryInput } from "../src/models/memory.js";
import { retrievalText } from "../src/models/retrieval-text.js";
import { formatPruneReport, pruneMemories } from "../src/pruning/pruner.js";

// "The gym opens on Friday now, no longer on Monday" takes back "The gym opens on Monday".

const repo = "acme/shop";
const MONDAY = "The gym opens on Monday.";
const FRIDAY = "The gym opens on Friday now, no longer on Monday.";
const SUNDAY = "The gym opens on Sunday now, no longer on Friday.";
const BOTH = "The gym and the pool open on Monday.";
const DAY = 86_400_000;
let db: RecallDb;

beforeEach(() => {
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  db = initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-outdated-")), "o.db"));
});
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
});

/** What he said so many days ago, once or twice. */
function said(text: string, days: number, more: Partial<Omit<CreateMemoryInput, "evidence">> & { twice?: boolean } = {}, evidence: object = {}): string {
  const { twice, ...input } = more;
  const at = new Date(Date.now() - days * DAY).toISOString();
  const entry = { type: "session_correction" as const, timestamp: at, context: text, typed: true as const, ...evidence };
  const id = createMemory(db, {
    type: "rule", text, scope: "repo", repo, source: "user_correction", confidence: twice ? 0.9 : 0.5, dedupe: false,
    evidence: [{ ...entry, session: `a${days}` }, ...(twice ? [{ ...entry, session: `b${days}` }] : [])], ...input,
  });
  db.update(memories).set({ created_at: at, updated_at: at, last_validated_at: at, ...(twice ? { status: "active" as const } : {}) }).where(eq(memories.id, id)).run();
  return id;
}
const time = (days: number): string => {
  const at = new Date(Date.now() - days * DAY), two = (part: number): string => String(part).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
};
const listed = (mode?: "confirmed"): string[] =>
  buildSessionList(db, { repo, ...(mode ? { mode } : {}) }).parts.flatMap(({ text }) => text.split("\n").filter((line) => /^\d{4}-/.test(line)));

describe("a later line takes an older one back", () => {
  const instead = (older: string, newer: string): boolean => {
    const [a, b] = [said(older, 9), said(newer, 2)].map((id) => getMemory(db, id)!);
    return lastChangeOf(a!, changesAmong([a!, b!])) !== null;
  };

  it.each([
    [MONDAY, FRIDAY],
    ["The gym has a sauna.", "The gym no longer has a sauna."],
    [FRIDAY, SUNDAY],
    [FRIDAY, "The gym opens on Sunday, no longer on Friday."],
    ["The shop delivers on Fridays.", "The shop no longer delivers on a Friday."],
    ["Deliver on Tuesday and Friday, and order by noon.", "Deliver on Tuesday, no longer on Friday, and order by noon now."],
    ["The API runs on port 8080.", "The API runs on port 80 now, no longer on port 8080."],
    ["The library is in the libra-web repo.", "The library is in the biblio repo now, no longer in the libra-web repo."],
    ["The shop is on shop.old.test.", "The shop is on shop.new.test now, no longer on shop.old.test."],
    ["Ask Alexander for the keys.", "Ask Alexandra for the keys now, no longer Alexander."],
    ["The call is every Tuesday at 10.", "The call is every Thursday at 10 now, no longer on Tuesday."],
    ["Invoices are sent on Monday.", "The invoice is sent on Friday now, no longer on Monday."],
    ["The gym opens on Monday and closes on Friday.", "The gym opens on Sunday now and no longer on Monday, and closes on Friday."],
    ["Do deploys on Monday.", "No longer do deploys on Monday."],
    ["Karin does the invoices, send her the export.", "Matti does the invoices now, send him the export, no longer Karin."],
    ["Karin does the invoices.", "Matti does the invoices now, no longer Karin."],
    ["The app is iOS only.", "The app is iOS and Android now, no longer iOS only."],
    ["The server uses HTTP.", "The server uses HTTPS now, no longer HTTP."],
    ["The sale ends on the 20th of May.", "The sale ends on the 3rd of June now, no longer on the 20th of May."],
    [MONDAY, "The gym no longer opens on Monday, it opens on Friday in summer."],
    ["Deliver on Tuesday and Friday.", "Deliver on Tuesday now, no longer on Friday."],
    [MONDAY, "The gym will open on Friday now, no longer on Monday."],
    ["The gym has a sauna.", "The gym no longer opens on Monday and no longer has a sauna."],
    [MONDAY, "The gym no longer opens on Monday and the pool no longer opens on Friday."],
    [MONDAY, "The gym opens on Friday now but no longer on Monday."],
    ["Mira packs the orders on Monday.", "Tom packs the orders on Friday now, no longer Mira and no longer on Monday."],
    ["Karin does the invoices.", "Karin no longer does the invoices, Matti does them now."],
    ["Mira ships the orders.", "Mira packs and no longer ships the orders."],
    ["Logs are kept for 7 days.", "Logs are kept for 30 days. No longer for 7 days."],
    ["The app has a referral program.", "The app has no referral program now, no longer has a referral program."],
    [MONDAY, "The gym has a sauna. It no longer opens on Monday."],
    [BOTH, "The gym and the pool no longer open on Monday."],
    ["The contact is Jonas Weber.", "The contact is Priya Nair now, no longer Jonas Weber."],
    ["The contact is Jonas Weber.", "The contact is Priya now, no longer Jonas Weber."],
    ["The gym opens on Monday and Tuesday.", "The gym no longer opens on Monday and Tuesday."],
    ["The gym opens on Monday and Tuesday.", "The gym no longer opens on Monday and Tuesday, the pool no longer opens on Friday."],
  ])("%s -> %s", (older, newer) => expect(instead(older, newer)).toBe(true));

  it.each<[string, string, string]>([
    ["it says more", "The gym opens on Monday at 8.", FRIDAY],
    ["it is about another thing", "The pool opens on Monday.", FRIDAY],
    ["it says the opposite", "The gym never opens on Monday.", FRIDAY],
    ["it holds", "The gym opens on Friday.", FRIDAY],
    ["it holds beside what is over", "Order by noon.", "Deliver on Tuesday, no longer on Friday, and order by noon now."],
    ["another number is over", "The API runs on port 80.", "The API runs on port 81 now, no longer on port 8080."],
    ["the later one takes nothing back", MONDAY, "The gym opens on Monday and Friday."],
    ["only a part of the year is over", MONDAY, "The gym no longer opens on Monday in summer."],
    ["only the word 'only' is over", MONDAY, "The gym no longer opens only on Monday."],
    ["only some branches are meant", "Ask before deleting branches.", "Agents no longer need to ask before deleting merged branches."],
    ["somebody with a name like that is over", "Ask Alexander for the keys.", "Ask Nora for the keys now, no longer Alexandra."],
    ["another word begins the same", "Import orders every night.", "Important: orders no longer ship every night."],
    ["another path is over", "The guides are in docs/pages.", "The guides are in docs/new now, no longer in docs/page."],
    ["it is over for another thing", FRIDAY, "The pool no longer opens on Friday; the gym does."],
    ["another thing stands behind an 'and'", "The pool opens on Tuesday.", "The gym opens on Friday now, no longer on Monday and the pool opens on Tuesday."],
    ["the later one holds for a part of the year", MONDAY, "The gym opens on Friday in summer now, no longer on Monday."],
    ["the later one holds in one case", "Reviews are done by Mira.", "Reviews are done by Ada when it is urgent, no longer by Mira."],
    ["nothing but a little word is over", "Pay by card.", "Pay with a card now, no longer by."],
    ["the later one holds for a time only", MONDAY, "The gym opens on Friday this week, no longer on Monday."],
    ["it is over for a time only", MONDAY, "The gym no longer opens on Monday, it is closed temporarily."],
    ["it is over for one week only", MONDAY, "The gym no longer opens on Monday, it is closed this week."],
    ["one word more says which of them are meant", "Ask Nora for reviews.", "Ask Pavel for design reviews now, no longer Nora."],
    ["that word stands between two changes", "Mira packs the orders on Monday.", "Tom packs large orders on Friday now, no longer Mira and no longer on Monday."],
    ["it says more than what is over", "The shop sells tea and coffee.", "The shop no longer sells tea."],
    ["that word stands first", "Orders are packed by Mira.", "Large orders are packed by Tom now, no longer by Mira."],
    ["that word stands last", "Mira packs the orders.", "Tom packs the orders abroad now, no longer Mira."],
    ["that word is also the new value", "Answer customers in English.", "Answer German customers in German now, no longer in English."],
    ["it is said in another order", "Mira packs the orders.", "Urgent orders are packed by Tom now, no longer Mira."],
    ["it is over for the second of two things", "The gym opens on Friday.", "The gym no longer opens on Monday and the pool no longer opens on Friday."],
    ["another one no longer does it", "Mira ships the orders.", "Mira no longer packs and Tom no longer ships the orders."],
    ["he is the one who still does it", "Tom reviews PRs.", "Everyone but Tom no longer reviews PRs."],
    ["the name of the other thing has an 'and' in it", "Spencer delivers on Monday.", "Marks and Spencer no longer delivers on Monday."],
    ["that name stands in the second half", "Spencer delivers on Monday.", "The gym no longer opens on Friday and Marks and Spencer no longer delivers on Monday."],
    ["two words say which ones are meant", "Slow tests run on every push.", "Large and slow tests no longer run on every push."],
    ["it is about both of them", BOTH, "The gym no longer opens on Monday and the pool no longer opens on Friday."],
    ["the other one still does it", "Tom and Mira review PRs.", "Tom no longer reviews PRs, Mira merges them."],
    ["a case stands before it", MONDAY, "In summer, the gym no longer opens on Monday."],
    ["the case is something new", MONDAY, "We are on summer hours now, the gym no longer opens on Monday."],
    ["a case stands behind it", MONDAY, "The gym no longer opens on Monday, for now."],
    ["a case stands in the next sentence", "Ask before deleting files.", "No longer ask before deleting files. It is so in the sandbox only."],
    ["a case can stand before the new value", "Mira packs the orders.", "Sundays Tom packs the orders now, no longer Mira."],
    ["a case stands behind the new value", "Ship orders with DHL.", "Ship orders with UPS abroad now, no longer with DHL."],
    ["a case stands there in the middle", "Ship orders with DHL on Monday.", "Ship orders with UPS abroad on Monday now, no longer with DHL."],
    ["a case stands before a new value and much is over", "Mira packs on Monday mornings at eight.", "Sundays Tom packs now, no longer Mira and no longer on Monday mornings at eight."],
    ["a case takes the place of the hour", "The gym opens on Monday at 8.", "The gym opens on Friday in summer now, no longer on Monday at 8."],
    ["the new value holds for one thing only", "Ask Nora.", "Ask Pavel about design now, no longer Nora."],
    ["the later one is about those that are over", "Products that are sold stay in the list.", "Products that are no longer sold stay in the list."],
    ["nothing of it is said again", "Use tabs.", "Go has spaces now, no longer use tabs."],
    ["two things are over only together", "The shop sells tea.", "The shop no longer sells tea and coffee in one box."],
    ["and another thing is over after them", "The shop sells tea.", "The shop no longer sells tea and coffee in one box; the gym no longer opens on Monday."],
    ["and in the next sentence", "The shop sells tea.", "The shop no longer sells tea and coffee in one box. The gym no longer opens on Monday."],
    ["it is the other way round", "Nora reports to Pavel.", "Pavel no longer reports to Nora."],
    ["it is the other way round without a name before it", "Merge main into develop.", "No longer merge develop into main."],
    ["it names what is over without the thing", "Use tabs.", "Go code has spaces in it now, no longer use tabs."],
  ])("but not when %s", (_, older, newer) => expect(instead(older, newer)).toBe(false));

  it.each<[string, object, object]>([
    ["the later one holds only for some files", {}, { scope: "path", path_scope: "src/gym" }],
    ["the older one is about some files", { scope: "path", path_scope: "src/gym" }, {}],
    ["the older one is about one project and the later one about all", {}, { scope: "global", repo: null }],
    ["they are about two projects", {}, { repo: "acme/other" }],
    ["two owners have a project of that name", { repo: "acme/app" }, { repo: "other/app" }],
  ])("and not when %s", (_, older, newer) => {
    const [a, b] = [said(MONDAY, 9, older), said(FRIDAY, 2, newer)].map((id) => getMemory(db, id)!);
    expect(lastChangeOf(a!, changesAmong([a!, b!]))).toBeNull();
  });

  it("reads a long line as fast as a short one", () => {
    const began = performance.now();
    instead(MONDAY, `The gym no longer opens on Monday ${"a".repeat(40_000)} ${"and so on ".repeat(40_000)}`);
    // It took many seconds when each place of the line, or each "and", was looked at from the beginning of the line.
    expect(performance.now() - began).toBeLessThan(1_000);
  });

  it("also when the project was named without its owner once", () => {
    const [a, b] = [said(MONDAY, 9, { repo: "acme/app" }), said(FRIDAY, 2, { repo: "app" })].map((id) => getMemory(db, id)!);
    expect(lastChangeOf(a!, changesAmong([a!, b!]))?.id).toBe(b!.id);
    const c = getMemory(db, said("The gym opens on Sunday now, no longer on Friday.", 1, { repo: "acme/app" }))!;
    expect(lastChangeOf(b!, changesAmong([b!, c]))?.id).toBe(c.id);
  });

  it("but in one project for what holds in all of them", () => {
    const [a, b] = [said(MONDAY, 9, { scope: "global", repo: null }), said(FRIDAY, 2)].map((id) => getMemory(db, id)!);
    expect(lastChangeOf(a!, changesAmong([a!, b!]))?.id).toBe(b!.id);
  });

  it("also for the same files, but not for what he said again since", () => {
    const [a, b] = [said(MONDAY, 9, { scope: "path", path_scope: "src/gym" }), said(FRIDAY, 5, { scope: "path", path_scope: "src/gym" })].map((id) => getMemory(db, id)!);
    expect(lastChangeOf(a!, changesAmong([a!, b!]))?.id).toBe(b!.id);
    const again = getMemory(db, said(MONDAY, 2))!;
    expect(lastChangeOf(again, changesAmong([again, b!]))).toBeNull();
  });

  it("gives the last one when there are two", () => {
    const [first, last, second] = [said(MONDAY, 9), said("The gym opens on Sunday now, no longer on Monday.", 2), said(FRIDAY, 5)].map((id) => getMemory(db, id)!);
    expect(lastChangeOf(first!, changesAmong([first!, last!, second!]))?.id).toBe(last!.id);
    expect(lastChangeOf(first!, changesAmong([first!, second!, last!]))?.id).toBe(last!.id);
  });

  it("follows him when he changes his mind again, also back", () => {
    const [first, second, third] = [said(MONDAY, 9), said(FRIDAY, 5), said("The gym opens on Monday again now, no longer on Friday.", 2)].map((id) => getMemory(db, id)!);
    const changes = changesAmong([first!, second!, third!]);
    expect([first, second, third].map((line) => lastChangeOf(line!, changes)?.id)).toEqual([third!.id, third!.id, undefined]);
  });
});

describe("the list", () => {
  it("shows what holds now, and the older line again when he rejects the later one", () => {
    said(MONDAY, 9);
    const later = said(FRIDAY, 2);
    expect(listed()).toEqual([`${time(2)} ${FRIDAY}`]);
    rejectMemory(db, later, "wrong");
    expect(listed()).toEqual([`${time(9)} ${MONDAY}`]);
  });

  it("keeps a confirmed line for as long as the later one is not confirmed, and says where to look", () => {
    said(MONDAY, 9, { twice: true });
    const later = said(FRIDAY, 5);
    said(SUNDAY, 2);
    expect(listed()).toEqual([`${time(9)} ${MONDAY} (no longer holds, see the line of ${time(2)})`, `${time(2)} ${SUNDAY}`]);
    rejectMemory(db, later, "wrong");
    expect(listed()).toEqual([`${time(9)} ${MONDAY}`, `${time(2)} ${SUNDAY}`]);
  });

  it("shows the later one alone when he confirmed it", () => {
    said(MONDAY, 9, { twice: true });
    said(FRIDAY, 5, { twice: true });
    expect(listed()).toEqual([`${time(5)} ${FRIDAY}`]);
    expect(listed("confirmed")).toEqual([`${time(5)} ${FRIDAY}`]);
  });

  it("gives a confirmed line alone when only those are wanted", () => {
    said(MONDAY, 9, { twice: true });
    said(FRIDAY, 5);
    expect(listed("confirmed")).toEqual([`${time(9)} ${MONDAY}`]);
  });

  it("lets no agent take back what he said", () => {
    said(MONDAY, 9);
    said(FRIDAY, 5, {}, { reported_by_agent: true });
    expect(listed()).toEqual([`${time(9)} ${MONDAY}`]);
  });

  it("keeps a translated line, because a name may stand only there", () => {
    said(MONDAY, 9, {}, { own_words: "palestra kali hapet te henen" });
    said(FRIDAY, 5);
    expect(listed()).toEqual([`${time(9)} ${MONDAY} (own words: "palestra kali hapet te henen") (no longer holds, see the line of ${time(5)})`, `${time(5)} ${FRIDAY}`]);
  });

  it("counts the last time of a line that stands there twice", () => {
    said(MONDAY, 9, { twice: true });
    said(FRIDAY, 5);
    said(MONDAY, 2, { scope: "global", repo: null });
    expect(listed()).toEqual([`${time(2)} ${MONDAY}`, `${time(5)} ${FRIDAY}`]);
    said(FRIDAY, 1, { scope: "global", repo: null });
    expect(listed()).toEqual([`${time(2)} ${MONDAY} (no longer holds, see the line of ${time(1)})`, `${time(1)} ${FRIDAY}`]);
  });
});

describe("what he said once after something confirmed", () => {
  const isShown = (id: string): boolean => getMemory(db, id)!.auto_inject;

  it.each([70, 100])("stays as long as the older line, also after %i days", (days) => {
    const older = said(MONDAY, days + 9, { twice: true });
    const [later, other] = [said(FRIDAY, days), said("Invoices go out on the first.", days)];
    const result = pruneMemories(db);
    expect([result.later_words_kept, result.total]).toEqual([[later], 1]);
    expect([later, other].map(isShown)).toEqual([true, false]);
    expect(formatPruneReport(result, false)).toContain("Later words kept:  1");

    rejectMemory(db, older, "wrong");
    expect(pruneMemories(db).later_words_kept).toEqual([]);
    expect(isShown(later)).toBe(false);
  });

  it("stays also when it changes a change, in whichever order they are read", () => {
    const [older, first, second] = [said("Deploy on Monday.", 90, { twice: true }), said("Deploy on Friday now, no longer on Monday.", 80), said("Deploy on Sunday now, no longer on Friday.", 70)].map((id) => getMemory(db, id)!);
    expect([...saidAfter(db, [older!], [second!, first!], null)].sort()).toEqual([first!.id, second!.id].sort());
    expect([...saidAfter(db, [older!], [second!], null)]).toEqual([]);
  });

  it("stays also when it takes back a line that is not much like it", () => {
    const config = { provider: "all-MiniLM-L6-v2", model: "test-model", dimensions: 2, version: "test-v1", similarity_threshold: 0.8 } as const;
    const lines = [said(MONDAY, 90, { twice: true }), said(FRIDAY, 80), said("Order by noon.", 80)].map((id) => getMemory(db, id)!);
    for (const [at, vector] of [[1, 0], [0.6, 0.8], [0.5, 0.866]].entries()) storeEmbedding(db, lines[at]!.id, retrievalText(lines[at]!), Float32Array.from(vector), config);
    expect([...saidAfter(db, [lines[0]!], lines.slice(1), config)]).toEqual([lines[1]!.id]);
  });

  it("goes when it is only like a line that is like the confirmed one", () => {
    said("Run the tests with vitest before each push.", 120, { twice: true });
    const [near, , far] = [said("Run the tests with vitest on each merge.", 100), said("Run the tests with biome on each merge.", 100), said("Run the linter with biome on each merge.", 100)];
    const { later_words_kept: kept } = pruneMemories(db);
    expect([kept.includes(near), kept.includes(far)]).toEqual([true, false]);
  });

  it("stays also when it became active without a word of his, and nothing used it", () => {
    said(MONDAY, 109, { twice: true });
    const later = said(FRIDAY, 100);
    db.update(memories).set({ status: "active", confidence: 0.9 }).where(eq(memories.id, later)).run();
    expect(pruneMemories(db)).toMatchObject({ later_words_kept: [later], stale_archived: [] });
  });

  it.each<[string, () => unknown]>([
    ["the older line was said once too", () => said(MONDAY, 80)],
    ["the older line came later", () => said(MONDAY, 60, { twice: true })],
    ["the older line is about another project", () => said(MONDAY, 80, { twice: true, repo: "acme/other" })],
    ["the list shows only what is confirmed", () => { vi.stubEnv("RECALL_SESSION_LIST", "confirmed"); said(MONDAY, 80, { twice: true }); }],
  ])("leaves like all others when %s", (_, prepare) => {
    prepare();
    const later = said(FRIDAY, 70);
    expect(pruneMemories(db).later_words_kept).toEqual([]);
    expect(isShown(later)).toBe(false);
  });

  it("is only counted when nothing may be changed", () => {
    said(MONDAY, 80, { twice: true });
    const later = said(FRIDAY, 70);
    expect(pruneMemories(db, { dry_run: true }).later_words_kept).toEqual([later]);
  });
});

describe("a new line that only repeats the older one", () => {
  it.each([
    [MONDAY, "the gym opens on Monday now, no longer on Monday"],
    ["Sync only on Wi-Fi, never on mobile data.", "Sync only on Wi-Fi, never on mobile data, no longer only on Wi-Fi, never on mobile data."],
  ])("%s", (older, newer) => expect(saysTheSame(older, newer)).toBe(true));

  it.each([
    [MONDAY, FRIDAY],
    ["Ada does the shop and Ben the app.", "Ben does the shop and Ada the app, no longer the other way round."],
    ["The gym has a sauna.", "The gym no longer has a sauna."],
    ["The server uses HTTP.", "The server uses HTTPS now, no longer HTTP."],
  ])("but not %s -> %s", (older, newer) => expect(saysTheSame(older, newer)).toBe(false));
});

it("a confirmation counts for the change like for any other line", () => {
  said(MONDAY, 9, { twice: true });
  const later = said(FRIDAY, 5);
  confirmMemory(db, later);
  expect(listed()).toHaveLength(1);
});
