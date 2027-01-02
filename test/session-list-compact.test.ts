import { describe, expect, it, afterEach, beforeEach, onTestFinished, vi } from "vitest";
import { initStandaloneDb } from "../src/db/client.js";
import { createMemory, getMemory } from "../src/models/memory.js";
import {
  buildSessionList,
  memoriesOnList,
  toldLines,
} from "../src/compiler/session-list.js";
import { searchMemoryFtsIndex } from "../src/vector/sqlite-fts.js";

const REPO = "owner/widget";

function freshDb() {
  const db = initStandaloneDb(":memory:");
  onTestFinished(() => { db.$client.close(); });
  return db;
}

beforeEach(() => {
  vi.stubEnv("RECALL_EMBEDDINGS_DISABLED", "true");
  vi.stubEnv("RECALL_SESSION_LIST_COMPACT", "true");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const at = (day: number, second = 0): string =>
  new Date(Date.UTC(2026, 0, 1 + day) + second * 1000).toISOString();

/** Two sessions make it confirmed; the last time said is the later one. */
function addConfirmed(db: ReturnType<typeof freshDb>, text: string, day: number): string {
  return createMemory(db, {
    type: "rule", text, scope: "repo", repo: REPO, source: "user_correction", confidence: 0.9,
    evidence: [
      { type: "session_correction", session: "s0", timestamp: at(day), context: "x" },
      { type: "session_correction", session: "s1", timestamp: at(day, 1), context: "x" },
    ],
    dedupe: false,
  });
}

function addWaiting(db: ReturnType<typeof freshDb>, text: string, day: number): string {
  return createMemory(db, {
    type: "rule", text, scope: "repo", repo: REPO, source: "user_correction", confidence: 0.5,
    evidence: [{ type: "session_correction", session: "s0", timestamp: at(day), context: "x" }],
    dedupe: false,
  });
}

const shownIds = (list: ReturnType<typeof buildSessionList>): string[] =>
  list.parts.flatMap((part) => part.memory_ids);
const joined = (list: ReturnType<typeof buildSessionList>): string =>
  list.parts.map((part) => part.text).join("\n");

describe("compact session list", () => {
  it("caps at 120 ids, newest confirmed first, newest waiting filling the remainder", () => {
    const db = freshDb();
    const confirmed = Array.from({ length: 80 }, (_, i) => addConfirmed(db, `confirmed rule ${i}`, i));
    const waiting = Array.from({ length: 80 }, (_, i) => addWaiting(db, `waiting rule ${i}`, 100 + i));

    const list = buildSessionList(db, { repo: REPO, mode: "all" });
    const ids = shownIds(list);

    expect(ids).toHaveLength(120);
    expect(new Set(ids).size).toBe(120);
    expect(new Set(ids)).toEqual(new Set([...confirmed, ...waiting.slice(40)]));
    expect(list.omitted_count).toBe(40);
    expect(joined(list)).toContain("40 older ones are not shown.");
    expect(joined(list).length).toBeLessThanOrEqual(20_000);
    for (const part of list.parts) expect(part.text.length).toBeLessThanOrEqual(9_000);
    // Deterministic: a second build is identical.
    expect(buildSessionList(db, { repo: REPO, mode: "all" })).toEqual(list);
  });

  it("lets the 20000-char cap bind before 120 ids", () => {
    const db = freshDb();
    const pad = "x".repeat(210);
    const confirmed = Array.from({ length: 150 }, (_, i) => addConfirmed(db, `confirmed ${i} ${pad}`, i));

    const list = buildSessionList(db, { repo: REPO, mode: "all" });
    const ids = shownIds(list);

    expect(ids.length).toBeGreaterThan(0);
    expect(ids.length).toBeLessThan(120);
    expect(new Set(ids)).toEqual(new Set(confirmed.slice(confirmed.length - ids.length)));
    expect(list.omitted_count).toBe(150 - ids.length);
    expect(joined(list)).toContain(`${list.omitted_count} older ones are not shown.`);
    expect(joined(list).length).toBeLessThanOrEqual(20_000);
    for (const part of list.parts) expect(part.text.length).toBeLessThanOrEqual(9_000);
  });

  it("keeps the full list when disabled, set to false, or unset", () => {
    const db = freshDb();
    const pad = "x".repeat(210);
    const confirmed = Array.from({ length: 70 }, (_, i) => addConfirmed(db, `confirmed ${i} ${pad}`, i));
    const waiting = Array.from({ length: 5 }, (_, i) => addWaiting(db, `waiting rule ${i}`, 100 + i));
    const all = [...confirmed, ...waiting];

    for (const value of ["false", "1", "True", undefined] as const) {
      if (value === undefined) delete process.env.RECALL_SESSION_LIST_COMPACT;
      else process.env.RECALL_SESSION_LIST_COMPACT = value;
      const list = buildSessionList(db, { repo: REPO, mode: "all" });
      expect(new Set(shownIds(list))).toEqual(new Set(all));
      expect(list.omitted_count).toBe(0);
      expect(joined(list).length).toBeGreaterThan(12_000);
    }
  });

  it("honours off and confirmed modes, and shows everything under the cap", () => {
    const db = freshDb();
    const confirmed = [addConfirmed(db, "compact confirmed one", 0), addConfirmed(db, "compact confirmed two", 1)];
    const waiting = [addWaiting(db, "compact waiting one", 2), addWaiting(db, "compact waiting two", 3)];

    expect(buildSessionList(db, { repo: REPO, mode: "off" })).toEqual({ repo: REPO, parts: [], omitted_count: 0 });

    const onlyConfirmed = buildSessionList(db, { repo: REPO, mode: "confirmed" });
    expect(new Set(shownIds(onlyConfirmed))).toEqual(new Set(confirmed));
    expect(joined(onlyConfirmed)).not.toContain("compact waiting");

    const all = buildSessionList(db, { repo: REPO, mode: "all" });
    expect(new Set(shownIds(all))).toEqual(new Set([...confirmed, ...waiting]));
    expect(all.omitted_count).toBe(0);
  });

  it("keeps omitted items told, eligible and searchable, without editing them", () => {
    const db = freshDb();
    const confirmed = Array.from({ length: 80 }, (_, i) => addConfirmed(db, `confirmed rule ${i}`, i));
    const waiting = Array.from({ length: 80 }, (_, i) => addWaiting(db, `waiting uniqueword${i} rule ${i}`, 100 + i));
    const all = [...confirmed, ...waiting];
    const before = new Map(all.map((id) => {
      const memory = getMemory(db, id)!;
      return [id, { status: memory.status, auto_inject: memory.auto_inject }] as const;
    }));

    const list = buildSessionList(db, { repo: REPO, mode: "all" });
    const shown = new Set(shownIds(list));
    const omitted = all.filter((id) => !shown.has(id));

    expect(list.omitted_count).toBe(omitted.length);
    expect(omitted).toEqual(waiting.slice(0, 40));

    // Omission is only from the rendered list.
    expect(toldLines(db, { repo: REPO, mode: "all" }).map((line) => line.memory_id).sort())
      .toEqual([...all].sort());
    expect(new Set(memoriesOnList(db, { repo: REPO, mode: "all" }).map((memory) => memory.id)))
      .toEqual(new Set(all));
    expect(searchMemoryFtsIndex(db, "uniqueword0", { repo: REPO }).map((row) => row.memory_id))
      .toContain(omitted[0]);

    for (const id of all) {
      const memory = getMemory(db, id)!;
      expect({ status: memory.status, auto_inject: memory.auto_inject }).toEqual(before.get(id));
    }
  });
});
