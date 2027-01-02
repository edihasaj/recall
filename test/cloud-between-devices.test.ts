import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finishedWorkBlock } from "../src/compiler/finished-work.js";
import { buildSessionList } from "../src/compiler/session-list.js";
import { initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { addFinishedWork, finishedWorkNotes, removeFinishedWork } from "../src/models/finished-work.js";
import { applySupersession } from "../src/contradictions/supersession.js";
import { applyVerifyCapture } from "../src/maintenance/appliers-memory.js";
import { collectPromotionEvidence } from "../src/maintenance/promotion-score.js";
import { appendEvidence, confirmMemory, createMemory, demoteGlobalMemory, queryMemories, rejectMemory, type CreateMemoryInput } from "../src/models/memory.js";
import type { EvidenceEntry } from "../src/types.js";

// Two computers of one user, with their real stores and the engine that the app uses. What the user says on one of them
// holds on both, and what an agent finished on one of them is known on both.

const engine = await import(/* @vite-ignore */ pathToFileURL(resolve("vendor/recall-cloud-sync/recall-sync.mjs")).href);
const repo = "acme/shop";
const TEXT = "Use Resend for all mails.";
type Record_ = { status: string; metadata: object };

let dir = "";
let mac: RecallDb;
let studio: RecallDb;
beforeEach(() => {
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  dir = mkdtempSync(join(tmpdir(), "recall-two-devices-"));
  [mac, studio] = ["mac", "studio"].map((name) => initStandaloneDb(join(dir, `${name}.db`))) as [RecallDb, RecallDb];
});
afterEach(() => {
  for (const db of [mac, studio]) db.$client.close();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const nameOf = (db: RecallDb): string => (db === mac ? "mac" : "studio");
const ALL = new Set(["active", "candidate", "rejected"]);
/** Everything that a computer holds, as it sends it. */
const sent = (db: RecallDb): Record_[] => [
  ...engine.readRecallMemories(db.$client.name, ALL, 500).map((row: object) => engine.toCloudRecord(row, nameOf(db))),
  ...engine.readFinishedWorkRows(db.$client.name, ALL, 500).map((row: object) => engine.toFinishedWorkRecord(row, nameOf(db))),
];
const gets = (db: RecallDb, records: readonly object[]) => engine.applyPulledRecords(db.$client.name, records, { deviceId: nameOf(db) });
const said = (session: string, over: object = {}): EvidenceEntry =>
  ({ type: "session_correction", session, timestamp: new Date().toISOString(), context: "use resend for the mails", typed: true, ...over }) as EvidenceEntry;
const says = (db: RecallDb, text = TEXT, over: Partial<CreateMemoryInput> = {}): string =>
  createMemory(db, { type: "rule", text, scope: "repo", repo, source: "user_correction", confidence: 0.35, evidence: [said(`${nameOf(db)}-${text}`)], ...over });
const list = (db: RecallDb): string => buildSessionList(db, { repo }).parts.map(({ text }) => text).join("\n");

describe("what the user says on one computer", () => {
  it("stands on the list of the other one, and there it is the same line when he says it again", () => {
    // Recall and the engine each have a function that makes the key of a line.
    const texts = [TEXT, "Ruf  Valon an, nie Nora!?", "`pnpm` ist Pflicht;", "请以后都用中文回答。", "İstanbul shops open at 9:00."];
    for (const text of texts) says(mac, text);
    says(mac, "Only in this folder.", { scope: "path", path_scope: "web" });
    says(mac, "Everywhere.", { scope: "global", repo: null });
    gets(studio, sent(mac));
    for (const text of texts) expect(list(studio)).toContain(text.replace(/\s+/g, " "));
    const before = queryMemories(studio, {}).length;
    for (const text of texts) says(studio, text);
    says(studio, "Only in this folder.", { scope: "path", path_scope: "web" });
    says(studio, "Everywhere.", { scope: "global", repo: null });
    expect(queryMemories(studio, {})).toHaveLength(before);
  });

  it("stands on no project's list of the other one either when nobody knows its project", () => {
    says(mac, TEXT, { scope: "global", repo: null, capture_context: { scope_unresolved: true, scope_reason: "taste" } });
    gets(studio, sent(mac));
    for (const db of [mac, studio]) expect([list(db), buildSessionList(db, { repo: null }).parts.length]).toEqual(["", 1]);
  });

  it("stands in each project of both once he has said yes to it on one of them", () => {
    const id = says(mac, TEXT, { scope: "global", repo: null, capture_context: { scope_unresolved: true, scope_reason: "taste" } });
    confirmMemory(mac, id);
    gets(studio, sent(mac));
    for (const db of [mac, studio]) expect(list(db)).toContain(TEXT);
    expect(collectPromotionEvidence(studio, queryMemories(studio, {})[0]!.id)?.guards.scope_unresolved).toBe(false);
  });

  it("stays when a line with the same words was rejected in the cloud before, on both", () => {
    says(mac);
    const [record] = sent(mac);
    const rejected = { ...record!, status: "rejected", updatedAt: new Date(Date.now() + 1_000).toISOString() };
    for (const db of [mac, studio]) gets(db, [rejected]);
    expect([list(mac), list(studio)]).toEqual(["", ""]);
    // An older version has left it with the key of its words.
    const { dedupeKey } = (record!.metadata as { recall: { dedupeKey: string } }).recall;
    mac.$client.prepare("update memories set dedupe_key = ?").run(dedupeKey);
    says(studio);
    gets(mac, sent(studio));
    for (const db of [mac, studio]) expect(list(db)).toContain(TEXT);
  });

  it("stands there as his word when only an agent had reported it on the other one", () => {
    says(studio, TEXT, { confidence: 0.9, evidence: [said("a", report)] });
    says(mac);
    expect(list(studio)).toBe("");
    const [his, theirs] = [sent(mac), sent(studio)];
    gets(studio, his);
    gets(mac, theirs);
    for (const db of [mac, studio]) expect(list(db)).toContain(TEXT);
  });

  const report = { typed: undefined, reported_by_agent: true };
  const inAMinute = () => vi.useFakeTimers({ toFake: ["Date"], now: new Date(Date.now() + 60_000) });

  // Each way has to write down when it was. Without it only his old words have a time, and the newer ones bring it back.
  it.each([
    ["when he throws it out on one", (id: string) => rejectMemory(studio, id, "cli")],
    ["when it holds nowhere any more", (id: string) => demoteGlobalMemory(studio, id)],
  ])("is gone on both %s, until he says it again", (_, throwOut) => {
    const id = says(mac, TEXT, { scope: "global", repo: null });
    gets(studio, sent(mac));
    inAMinute();
    appendEvidence(mac, id, said("mac-later"));
    inAMinute();
    throwOut(id);
    const [his, thrownOut] = [sent(mac), sent(studio)];
    gets(studio, his);
    gets(mac, thrownOut);
    expect([list(mac), list(studio)]).toEqual(["", ""]);
    inAMinute();
    says(studio, TEXT, { scope: "global", repo: null, evidence: [said("studio-again")] });
    gets(mac, sent(studio));
    for (const db of [mac, studio]) expect(list(db)).toContain(TEXT);
  });

  // Nobody who tidies up here knows what he says on the other computer in the meantime.
  it.each([
    ["a model finds that it says nothing", (id: string) => applyVerifyCapture(studio, { kind: "verify_capture", payload: { memory_id: id } } as never, { verdict: "reject", reason: "says nothing" })],
    ["a clean-up takes it away", (id: string) => rejectMemory(studio, id, "maintenance:lifecycle")],
    // He says on the Studio that he does it otherwise now. Recall reads that message a minute later.
    ["he changed his mind before that", (id: string) => {
      const now = new Date().toISOString();
      vi.setSystemTime(Date.now() - 90_000);
      const newer = says(studio, "Use pnpm instead of npm.");
      vi.setSystemTime(Date.parse(now));
      expect(applySupersession(studio, newer)).toMatchObject([{ memory_id: id }]);
    }],
  ])("is gone on both when %s, and stays when he says it again on the other one", (_, takeAway) => {
    for (const again of [false, true]) {
      for (const db of [mac, studio]) db.$client.exec("delete from audit_trail; delete from memories");
      inAMinute();
      const line = "Use npm as the package manager.";
      const id = says(mac, line);
      gets(studio, sent(mac));
      inAMinute();
      inAMinute();
      if (again) appendEvidence(mac, id, said("mac-again"));
      inAMinute();
      takeAway(id);
      const [his, tidy] = [sent(mac), sent(studio)];
      gets(studio, his);
      gets(mac, tidy);
      for (const db of [mac, studio]) expect(list(db).includes(line)).toBe(again);
    }
  });

  it("is gone on both when he changes his mind on one that did not know his word, and stays when only an agent says so", () => {
    for (const changes of [true, false]) {
      for (const db of [mac, studio]) db.$client.exec("delete from audit_trail; delete from memories");
      const line = "Use npm as the package manager.";
      const id = says(mac, line, { evidence: [said("mac-1", report)] });
      gets(studio, sent(mac));
      inAMinute();
      appendEvidence(mac, id, said("mac-himself"));
      inAMinute();
      applySupersession(studio, says(studio, "Use pnpm instead of npm.", { evidence: [said("studio-1", changes ? {} : report)] }));
      const [his, superseded] = [sent(mac), sent(studio)];
      gets(studio, his);
      gets(mac, superseded);
      for (const db of [mac, studio]) expect(list(db).includes(line)).toBe(!changes);
    }
  });
});

describe("what an agent finished on one computer", () => {
  const NOTE = "The price list of the shop is online.";
  const note = (db: RecallDb, at = new Date().toISOString()) => addFinishedWork(db, { text: NOTE, quote: "it is online", repo, agent: "codex", session: "s1", at })!;

  it("is known on the other one, beside the lines of the user and in none of his lists", () => {
    note(mac);
    expect(gets(studio, sent(mac))).toMatchObject({ finishedWorkImported: 1, imported: 0 });
    expect(finishedWorkBlock(studio, repo)).toContain(NOTE);
    expect([queryMemories(studio, {}), list(studio)]).toEqual([[], ""]);
    // What came from there goes back unchanged.
    expect(gets(mac, sent(studio))).toMatchObject({ finishedWorkImported: 0, finishedWorkUpdated: 0 });
  });

  it("is gone on both when he throws it out on one", () => {
    const id = note(mac);
    gets(studio, sent(mac));
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(Date.now() + 60_000) });
    removeFinishedWork(studio, id);
    gets(mac, sent(studio));
    expect([finishedWorkNotes(mac), finishedWorkNotes(studio)]).toEqual([[], []]);
  });

  it("does not travel when it is over", () => {
    note(mac, new Date(Date.now() - 31 * 86_400_000).toISOString());
    expect(gets(studio, sent(mac))).toMatchObject({ finishedWorkImported: 0, finishedWorkSkipped: 1 });
  });
});
