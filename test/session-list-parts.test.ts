import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { eq } from "drizzle-orm";
import { closeDb, initStandaloneDb } from "../src/db/client.js";
import { createMemory } from "../src/models/memory.js";
import { memories } from "../src/db/schema.js";
import {
  buildSessionList,
  SESSION_LIST_CONFIRMED_HEADING,
  SESSION_LIST_WAITING_HEADING,
} from "../src/compiler/session-list.js";

let dbCounter = 0;
function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), "recall-session-list-parts-"));
  return initStandaloneDb(join(dir, `test-${dbCounter++}.db`));
}
afterEach(() => { closeDb(); });

function addActive(db: ReturnType<typeof freshDb>, text: string) {
  return createMemory(db, {
    type: "rule", text, scope: "repo", repo: "owner/widget",
    source: "user_correction", confidence: 0.9, evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "user explicitly confirmed" }], dedupe: false,
  });
}
function addCandidate(db: ReturnType<typeof freshDb>, text: string) {
  return createMemory(db, {
    type: "rule", text, scope: "repo", repo: "owner/widget",
    source: "user_correction", confidence: 0.5, evidence: [{ type: "session_correction", session: "s0", timestamp: "2026-01-01T00:00:00.000Z", context: "x" }], dedupe: false,
  });
}

describe("session list parts", () => {
  it("300 memories fit in parts of at most 9000 chars, each line once", () => {
    process.env.RECALL_EMBEDDINGS_DISABLED = "true";
    const db = freshDb();
    for (let i = 0; i < 300; i += 1) addActive(db, `memory number ${i} about testing and tooling choices`);
    const list = buildSessionList(db, { repo: "owner/widget" });
    expect(list.parts.length).toBeGreaterThan(1);
    expect(list.parts.length).toBeLessThanOrEqual(4);
    expect(list.omitted_count).toBe(0);
    const seen = new Set<string>();
    for (const part of list.parts) {
      expect(part.text.length).toBeLessThanOrEqual(9000);
      for (const id of part.memory_ids) {
        expect(seen.has(id)).toBe(false);
        seen.add(id);
      }
    }
    expect(seen.size).toBe(300);
    const all = list.parts.map((p) => p.text).join("\n");
    for (let i = 0; i < 300; i += 1) expect(all).toContain(`memory number ${i}`);
  });

  it("repeats the header and the group heading in every part", () => {
    process.env.RECALL_EMBEDDINGS_DISABLED = "true";
    const db = freshDb();
    for (let i = 0; i < 120; i += 1) addActive(db, `confirmed ${i} ${"word ".repeat(30)}`);
    const list = buildSessionList(db, { repo: "owner/widget" });
    expect(list.parts.length).toBeGreaterThan(1);
    list.parts.forEach((part, index) => {
      expect(part.text.startsWith(`Recall (owner/widget), part ${index + 1} of ${list.parts.length}: what the user has told you`)).toBe(true);
      expect(part.text).toContain(SESSION_LIST_CONFIRMED_HEADING);
    });
  });

  it("renders the first and a later part with the exact measured wording", () => {
    process.env.RECALL_EMBEDDINGS_DISABLED = "true";
    const db = freshDb();
    for (let i = 0; i < 120; i += 1) addActive(db, `confirmed ${i} ${"word ".repeat(30)}`);
    const list = buildSessionList(db, { repo: "owner/widget" });
    expect(list.parts.length).toBeGreaterThan(1);
    expect(list.parts[0]!.text).toMatchInlineSnapshot(`
      "Recall (owner/widget), part 1 of 3: what the user has told you about this project and about working with them. It holds for this whole session, whatever else you read meanwhile. Before you answer a request, go through this list. When a line fits the request, follow it and say in a few words that you do; when the request goes against a line, say so first. Where two lines contradict each other, the later one counts.

      Confirmed:
      confirmed 0 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 1 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 2 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 3 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 4 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 5 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 6 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 7 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 8 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 9 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 10 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 11 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 12 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 13 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 14 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 15 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 16 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 17 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 18 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 19 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 20 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 21 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 22 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 23 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 24 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 25 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 26 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 27 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 28 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 29 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 30 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 31 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 32 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 33 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 34 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 35 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 36 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 37 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 38 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 39 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 40 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 41 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 42 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 43 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 44 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 45 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 46 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 47 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 48 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 49 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 50 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 51 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word"
    `);
    expect(list.parts[1]!.text).toMatchInlineSnapshot(`
      "Recall (owner/widget), part 2 of 3: what the user has told you about this project and about working with them. It holds for this whole session, whatever else you read meanwhile. Before you answer a request, go through this list. When a line fits the request, follow it and say in a few words that you do; when the request goes against a line, say so first. Where two lines contradict each other, the later one counts.

      Confirmed:
      confirmed 52 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 53 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 54 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 55 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 56 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 57 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 58 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 59 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 60 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 61 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 62 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 63 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 64 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 65 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 66 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 67 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 68 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 69 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 70 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 71 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 72 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 73 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 74 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 75 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 76 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 77 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 78 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 79 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 80 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 81 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 82 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 83 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 84 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 85 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 86 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 87 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 88 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 89 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 90 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 91 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 92 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 93 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 94 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 95 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 96 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 97 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 98 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 99 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 100 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 101 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 102 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word
      confirmed 103 word word word word word word word word word word word word word word word word word word word word word word word word word word word word word word"
    `);
  });

  it("keeps the waiting heading on a later part when waiting spills over", () => {
    process.env.RECALL_EMBEDDINGS_DISABLED = "true";
    const db = freshDb();
    for (let i = 0; i < 60; i += 1) addActive(db, `confirmed ${i} ${"word ".repeat(25)}`);
    for (let i = 0; i < 40; i += 1) addCandidate(db, `waiting ${i} ${"word ".repeat(25)}`);
    const list = buildSessionList(db, { repo: "owner/widget" });
    const waitingParts = list.parts.filter((p) => p.text.includes(SESSION_LIST_WAITING_HEADING));
    expect(waitingParts.length).toBeGreaterThan(0);
    expect(list.parts[list.parts.length - 1]!.text).toContain(SESSION_LIST_WAITING_HEADING);
  });

  it("drops the fifth part and counts the older waiting ones, keeping the newest", () => {
    process.env.RECALL_EMBEDDINGS_DISABLED = "true";
    const db = freshDb();
    const pad = "y".repeat(380);
    // 60 long confirmed lines fill about three parts.
    const confirmedIds: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      confirmedIds.push(addActive(db, `confirmed ${i} ${pad}`));
    }
    // 30 long waiting lines, created in order.
    const waitingIds: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      waitingIds.push(addCandidate(db, `waiting ${i} ${pad}`));
    }
    confirmedIds.forEach((id, i) => db.update(memories).set({
      created_at: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
    }).where(eq(memories.id, id)).run());
    waitingIds.forEach((id, i) => db.update(memories).set({
      created_at: new Date(Date.UTC(2026, 1, 1) + i * 1000).toISOString(),
    }).where(eq(memories.id, id)).run());

    const list = buildSessionList(db, { repo: "owner/widget" });
    expect(list.parts.length).toBe(4);
    expect(list.omitted_count).toBeGreaterThan(0);
    for (const part of list.parts) expect(part.text.length).toBeLessThanOrEqual(9000);
    const all = list.parts.map((p) => p.text).join("\n");
    expect(all).toContain(`waiting 29 ${pad}`); // newest waiting kept
    expect(all).not.toContain(`waiting 0 ${pad}`); // oldest waiting dropped
    expect(list.parts[list.parts.length - 1]!.text.trimEnd().endsWith(
      `${list.omitted_count} older ones are not shown. Ask Recall when the request may touch them.`)).toBe(true);
    // Waiting lines in the last part are oldest first.
    const last = list.parts[list.parts.length - 1]!.text;
    const shown = [...last.matchAll(/^waiting (\d+) /gm)].map((match) => Number(match[1]));
    expect(shown.length).toBeGreaterThan(1);
    expect(shown).toEqual([...shown].sort((a, b) => a - b));
  });

  it("stays within the limit when a part is full to the last line and some are left out", () => {
    process.env.RECALL_EMBEDDINGS_DISABLED = "true";
    const db = freshDb();
    for (let i = 0; i < 80; i += 1) addActive(db, `confirmed ${i} ${"c".repeat(380)}`);
    for (let i = 0; i < 250; i += 1) addCandidate(db, `short ${i}`);
    const { parts, omitted_count } = buildSessionList(db, { repo: "owner/widget" });
    expect(omitted_count).toBeGreaterThan(0);
    expect(parts[3]!.text).toContain(`\n${omitted_count} older ones are not shown.`);
    expect(parts[3]!.text.length).toBeLessThanOrEqual(9000);
    expect(parts[3]!.text.length).toBeGreaterThan(8900);
  });

  it("drops the oldest confirmed ones when they alone need more than four parts", () => {
    process.env.RECALL_EMBEDDINGS_DISABLED = "true";
    const db = freshDb();
    const pad = "z".repeat(380);
    for (let i = 0; i < 110; i += 1) {
      db.update(memories).set({ created_at: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString() })
        .where(eq(memories.id, addActive(db, `confirmed ${i} ${pad}`))).run();
    }
    const list = buildSessionList(db, { repo: "owner/widget" });
    expect(list.parts).toHaveLength(4);
    expect(list.omitted_count).toBeGreaterThan(0);
    for (const part of list.parts) expect(part.text.length).toBeLessThanOrEqual(9000);
    const all = list.parts.map((part) => part.text).join("\n");
    expect(all).not.toContain(`confirmed ${list.omitted_count - 1} ${pad}`);
    for (const i of [list.omitted_count, 109]) expect(all).toContain(`confirmed ${i} ${pad}`);
  });
});
