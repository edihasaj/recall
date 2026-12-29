import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { eq } from "drizzle-orm";
import { changesAmong, lastChangeOf, saysTheSame } from "../src/capture/outdated.js";
import { buildSessionList } from "../src/compiler/session-list.js";
import { closeDb, initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { memories } from "../src/db/schema.js";
import { confirmMemory, createMemory, getMemory, rejectMemory, type CreateMemoryInput } from "../src/models/memory.js";
import { formatPruneReport, pruneMemories } from "../src/pruning/pruner.js";

// "The gym opens on Friday now, no longer on Monday" takes back "The gym opens on Monday".

const repo = "acme/shop";
const MONDAY = "The gym opens on Monday.";
const FRIDAY = "The gym opens on Friday now, no longer on Monday.";
const SUNDAY = "The gym opens on Sunday now, no longer on Friday.";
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
    ["Deliver on Tuesday and Friday, and order by noon.", "Deliver on Tuesday, no longer on Friday, and order by noon now."],
    ["The API runs on port 8080.", "The API runs on port 80 now, no longer on port 8080."],
    ["The library is in the libra-web repo.", "The library is in the biblio repo now, no longer in the libra-web repo."],
    ["The shop is on shop.old.test.", "The shop is on shop.new.test now, no longer on shop.old.test. It has a map."],
  ])("%s -> %s", (older, newer) => expect(instead(older, newer)).toBe(true));

  it.each<[string, string, string]>([
    ["it says more", "The gym opens on Monday at 8.", FRIDAY],
    ["it is about another thing", "The pool opens on Monday.", FRIDAY],
    ["it says the opposite", "The gym never opens on Monday.", FRIDAY],
    ["it holds", "The gym opens on Friday.", FRIDAY],
    ["another number is over", "The API runs on port 80.", "The API runs on port 81 now, no longer on port 8080."],
    ["the later one takes nothing back", MONDAY, "The gym opens on Monday and Friday."],
  ])("but not when %s", (_, older, newer) => expect(instead(older, newer)).toBe(false));

  it.each<[string, Parameters<typeof said>[2], object]>([
    ["an agent reported it", {}, { reported_by_agent: true }],
    ["it holds only for some files", { scope: "path", path_scope: "src/gym" }, {}],
  ])("and not when %s", (_, more, evidence) => {
    const [a, b] = [said(MONDAY, 9), said(FRIDAY, 2, more, evidence)].map((id) => getMemory(db, id)!);
    expect(lastChangeOf(a!, changesAmong([a!, b!]))).toBeNull();
  });

  it("also for the same files, but not for what he said again since", () => {
    const [a, b] = [said(MONDAY, 9, { scope: "path", path_scope: "src/gym" }), said(FRIDAY, 5, { scope: "path", path_scope: "src/gym" })].map((id) => getMemory(db, id)!);
    expect(lastChangeOf(a!, changesAmong([a!, b!]))?.id).toBe(b!.id);
    const again = getMemory(db, said(MONDAY, 2))!;
    expect(lastChangeOf(again, changesAmong([again, b!]))).toBeNull();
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

  it("stays also when it changes a change", () => {
    said(MONDAY, 90, { twice: true });
    const ids = [said("The gym opens on Friday at eight now.", 80), said("It is Sunday at eight now that the gym opens, no longer Friday.", 70)];
    expect(pruneMemories(db).later_words_kept.sort()).toEqual([...ids].sort());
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
  ])("but not %s -> %s", (older, newer) => expect(saysTheSame(older, newer)).toBe(false));
});

it("a confirmation counts for the change like for any other line", () => {
  said(MONDAY, 9, { twice: true });
  const later = said(FRIDAY, 5);
  confirmMemory(db, later);
  expect(listed()).toHaveLength(1);
});
