import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isUsersOwn } from "../src/capture/provenance.js";
import { initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { appendEvidence, confirmMemory, createMemory, queryMemories, reactivateMemory, rejectMemory } from "../src/models/memory.js";
import type { EvidenceEntry, MemoryItem } from "../src/types.js";

// What the user does with the same two lines on several computers, in a random order, while each of them syncs now and
// then. Whatever happened: in the end all have the same, and what he did last holds. Each history has a number. To read
// what happened in number 17 on 3 computers: RECALL_HISTORY=3:17 npx vitest run test/cloud-random-histories.test.ts

const engine = await import(/* @vite-ignore */ pathToFileURL(resolve(process.env.RECALL_SYNC_ENGINE ?? "vendor/recall-cloud-sync/recall-sync.mjs")).href);
const NAMES = ["mac", "studio", "server"];
const LINES = ["Use Resend for all mails.", "Deploy only on Mondays."];
const SECOND = 1_000, HOUR = 3_600_000;
type Cursor = { updatedAt: string; id: string };
type Record_ = { externalId: string; updatedAt: string; status: string; contentPlaintext: string; metadata: { recall: { evidence: EvidenceEntry[] } } };
type Event = { what: "says" | "throws out" | "lets an agent bring back" | "a clean-up"; session: string; at: number };

let dir = "";
let stores: RecallDb[] = [];
beforeEach(() => {
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.useFakeTimers({ toFake: ["Date"] });
  dir = mkdtempSync(join(tmpdir(), "recall-random-"));
  stores = NAMES.map((name) => initStandaloneDb(join(dir, `${name}.db`)));
});
afterEach(() => {
  for (const db of stores) db.$client.close();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const isHis = (entry: EvidenceEntry) => entry.type === "session_correction" && !entry.reported_by_agent;
const lastTime = (entry: EvidenceEntry) => (entry.type === "session_correction" ? Date.parse(entry.said_again_at ?? entry.timestamp) : 0);

/** Plays one history and returns what is wrong in the end, and the history itself. */
function play(history: number, computers: number): { wrong: string[]; story: string[] } {
  let seed = (history * 2_654_435_761) % 4_294_967_296;
  const random = () => (seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296) / 4_294_967_296;
  const oneOf = <T>(all: readonly T[]): T => all[Math.floor(random() * all.length)]!;
  const wait = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const now = () => new Date().toISOString();
  const all = stores.slice(0, computers);
  const story: string[] = [], wrong: string[] = [];
  const tell = (db: RecallDb, what: string) => story.push(`${now().slice(11, 19)} ${NAMES[stores.indexOf(db)]} ${what}`);
  for (const db of all) for (const table of ["audit_trail", "memories"]) db.$client.prepare(`DELETE FROM ${table}`).run();
  vi.setSystemTime(Date.parse("2027-01-02T08:00:00.000Z"));

  const rowsOf = (db: RecallDb, line: string) => queryMemories(db, {}).filter(({ text }) => text === line);
  const live = (db: RecallDb, line: string) => rowsOf(db, line).filter(({ status }) => status !== "rejected");
  const events = new Map<string, Event[]>(LINES.map((line) => [line, []]));
  const last = (line: string) => events.get(line)!.at(-1);
  const cloud = new Map<string, Record_>();
  const cursors = new Map<RecallDb, { push?: Cursor; pull?: Cursor; lookedFarBack: number }>(all.map((db) => [db, { lookedFarBack: 0 }]));
  let sessions = 0;

  /** As the watcher does it: gets what is new there, then sends what is new here. */
  function sync(db: RecallDb, full = false): number {
    const name = NAMES[stores.indexOf(db)]!, cursor = cursors.get(db)!;
    const far = Date.now() - cursor.lookedFarBack >= HOUR;
    if (far) cursor.lookedFarBack = Date.now();
    const from: { since?: string } = full || !cursor.pull ? {} : engine.pullStart(cursor.pull, far, undefined);
    const got = [...cloud.values()].filter(({ updatedAt }) => !from.since || updatedAt > from.since)
      .sort((one, other) => one.updatedAt.localeCompare(other.updatedAt) || one.externalId.localeCompare(other.externalId));
    const { imported, updated } = engine.applyPulledRecords(db.$client.name, got, { deviceId: name, now: Date.now() });
    if (got.length > 0) cursor.pull = { updatedAt: got.at(-1)!.updatedAt, id: got.at(-1)!.externalId };
    const since = full || !cursor.push ? {} : { after: cursor.push.updatedAt, afterId: cursor.push.id };
    const sent = engine.readRecallMemories(db.$client.name, new Set(["active", "candidate", "rejected"]), 500, since);
    for (const record of sent.map((row: object) => JSON.parse(JSON.stringify(engine.toCloudRecord(row, name)))) as Record_[]) {
      if ((cloud.get(record.externalId)?.updatedAt ?? "") < record.updatedAt) cloud.set(record.externalId, record);
    }
    if (sent.length > 0) cursor.push = { updatedAt: sent.at(-1).updated_at, id: sent.at(-1).id };
    tell(db, `syncs: got ${got.length}, new ${imported}, changed ${updated}, sent ${sent.length}`);
    return imported + updated;
  }

  function add(db: RecallDb, line: string, entry: EvidenceEntry, source: "user_correction" | "repo_scan" = "user_correction"): void {
    const [there] = live(db, line);
    if (there) appendEvidence(db, there.id, entry);
    else createMemory(db, { type: "rule", text: line, scope: "repo", repo: "acme/shop", source, confidence: 0.35, evidence: [entry] });
  }
  const entry = (session: string, over: object): EvidenceEntry => ({ type: "session_correction", session, timestamp: now(), context: "use resend", ...over }) as EvidenceEntry;
  const sessionOf = new Map<string, string>();
  const acts: [number, (db: RecallDb, line: string, there: MemoryItem | undefined) => Omit<Event, "at"> | null][] = [
    [24, (db, line) => {
      // Now and then in the same session as the last time.
      const place = `${NAMES[stores.indexOf(db)]} ${line}`, session = random() < 0.3 && sessionOf.get(place) || `s${(sessions += 1)}`;
      sessionOf.set(place, session);
      add(db, line, entry(session, { typed: true }));
      return { what: "says", session };
    }],
    [13, (db, _line, there) => {
      if (!there || !(there.source === "user_correction" || isUsersOwn(there))) return null;
      rejectMemory(db, there.id, "cli");
      return { what: "throws out", session: "" };
    }],
    [5, (db, _line, there) => (there && confirmMemory(db, there.id) ? { what: "says", session: "cli" } : null)],
    [5, (db, line, there) => {
      const gone = rowsOf(db, line).filter(({ status, confidence }) => status === "rejected" && confidence === 0).at(-1);
      const back = gone && !there && reactivateMemory(db, gone.id, entry("mcp", { reported_by_agent: true, brought_back: true }));
      return back ? { what: "lets an agent bring back", session: "mcp" } : null;
    }],
    [3, (db, line, there) => {
      const [other] = live(db, LINES.find((one) => one !== line)!);
      if (!there || !other) return null;
      db.$client.prepare("UPDATE memories SET status = 'rejected', supersedes = ?, dedupe_key = NULL, updated_at = ? WHERE id = ?").run(other.id, now(), there.id);
      return { what: "a clean-up", session: "" };
    }],
    [3, (_db, line) => {
      // In the portal. There is one cloud, and no computer knows of it before it asks.
      const seen = [...cloud.values()].find(({ status, contentPlaintext, metadata }) => status !== "rejected" && contentPlaintext === line && metadata.recall.evidence.some(isHis));
      if (!seen) return null;
      const recall = { ...seen.metadata.recall, lastValidatedAt: now() };
      cloud.set(seen.externalId, { ...seen, status: "rejected", confidence: 0, updatedAt: now(), metadata: { ...seen.metadata, recall } } as Record_);
      return { what: "throws out", session: "in the portal" };
    }],
    [2, (db, _line, there) => (there && rejectMemory(db, there.id, "maintenance:lifecycle") ? { what: "a clean-up", session: "" } : null)],
    [5, (db, line, there) => {
      if (there) db.$client.prepare("UPDATE memories SET injection_count = injection_count + 1, updated_at = ? WHERE id = ?").run(now(), there.id), tell(db, `uses: ${line}`);
      return null;
    }],
    [6, (db, line) => (add(db, line, entry(`s${(sessions += 1)}`, { reported_by_agent: true })), tell(db, `an agent reports: ${line}`), null)],
    [5, (db, line) => {
      if (rowsOf(db, line).length === 0) add(db, line, { type: "repo_scan", file: "package.json" } as EvidenceEntry, "repo_scan"), tell(db, `a scan finds: ${line}`);
      return null;
    }],
  ];
  for (let step = 0; step < 30; step++) {
    wait(SECOND + Math.round(random() ** 4 * 4 * HOUR));
    const db = oneOf(all), line = oneOf(LINES);
    let dice = random() * 100;
    const act = acts.find(([odds]) => (dice -= odds) < 0)?.[1];
    if (!act) { sync(db, random() < 0.1); continue; }
    const event = act(db, line, live(db, line)[0]);
    if (!event) continue;
    events.get(line)!.push({ ...event, at: Date.now() });
    tell(db, `${event.what}: ${line} ${event.session}`);
  }

  for (let quiet = 0, round = 0; quiet < 2 * computers; round++) {
    if (round > 15 * computers) { wrong.push("they never come to rest"); break; }
    wait(2 * SECOND);
    quiet = sync(all[round % computers]!, true) === 0 ? quiet + 1 : 0;
  }
  for (const line of LINES) {
    const his = all.map((db) => live(db, line).filter(isUsersOwn));
    const what = his.map((rows) => rows.map(({ evidence }) => evidence.filter(isHis).map((one) => `${"session" in one ? one.session : ""}@${lastTime(one)}`).sort().join(" ")).join(" and ") || "-");
    if (his.some((rows) => rows.length > 1)) wrong.push(`twice on one computer: ${line}`);
    if (new Set(what).size > 1) wrong.push(`not the same on all: ${line} ${what.join(" / ")}`);
    const event = last(line);
    if (event?.what === "says" && !his.every(([row]) => row?.evidence.some((one) => isHis(one) && lastTime(one) === event.at))) wrong.push(`he said it last, and it is lost: ${line}`);
    if (event?.what === "throws out" && his.some((rows) => rows.length > 0)) wrong.push(`he threw it out last, and it came back: ${line}`);
    if (event?.what === "lets an agent bring back" && !all.every((db) => live(db, line).length > 0)) wrong.push(`it was brought back last, and it is gone: ${line}`);
  }
  return { wrong, story };
}

it.each([[2, 250], [3, 150]])("on %i computers what he did last holds on all of them, in %i random histories", (computers, many) => {
  const [on, number] = (process.env.RECALL_HISTORY ?? "").split(":").map(Number);
  if (on === computers) {
    const { wrong, story } = play(number!, computers);
    throw new Error([...wrong, ...story].join("\n"));
  }
  const failures = Array.from({ length: many }, (_, history) => ({ history, ...play(history, computers) })).filter(({ wrong }) => wrong.length > 0);
  expect(failures.map(({ history, wrong }) => `${history}: ${wrong.join("; ")}`)).toEqual([]);
}, 60_000);
