import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { eq } from "drizzle-orm";
import { closeDb, initStandaloneDb } from "../src/db/client.js";
import { memories } from "../src/db/schema.js";
import { buildSessionList } from "../src/compiler/session-list.js";
import { createMemory, getMemory } from "../src/models/memory.js";
import { pruneMemories } from "../src/pruning/pruner.js";

type Db = ReturnType<typeof initStandaloneDb>;
const REPO = "owner/widget";
const TEXT = "run the tests before a commit";

let dbCounter = 0;
function freshDb(): Db {
  const dir = mkdtempSync(join(tmpdir(), "recall-session-list-pruning-"));
  return initStandaloneDb(join(dir, `test-${dbCounter++}.db`));
}
const isListed = (db: Db, session_id?: string) =>
  buildSessionList(db, { repo: REPO, session_id }).parts.some((p) => p.text.includes(TEXT));

/** Something the user said so many days ago, and that no message matched since. */
function said(db: Db, days: number, over: Partial<Parameters<typeof createMemory>[1]> = {}): string {
  const at = new Date(Date.now() - days * 86_400_000).toISOString();
  const id = createMemory(db, {
    type: "rule", text: TEXT, scope: "repo", repo: REPO, source: "user_correction", confidence: 0.9, dedupe: false,
    evidence: [{ type: "session_correction", session: "s1", timestamp: at, context: over.confidence === ONCE.confidence ? TEXT : "user explicitly confirmed" }], ...over,
  });
  db.update(memories).set({ created_at: at, updated_at: at }).where(eq(memories.id, id)).run();
  return id;
}
const ONCE = { confidence: 0.5 };
/** Prunes as if each project was worked on all the time, so that only the age counts. */
const prune = (db: Db) => {
  const result = pruneMemories(db);
  return [...result.unconfirmed_archived, ...result.unconfirmed_skipped_loop_inactive,
    ...result.candidate_age_archived, ...result.stale_archived, ...result.stale_skipped_loop_inactive];
};

beforeEach(() => {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  delete process.env.RECALL_SESSION_LIST;
  delete process.env.RECALL_HOOK_INJECT_CONTEXT;
});
afterEach(() => {
  closeDb();
  delete process.env.RECALL_SESSION_LIST;
  delete process.env.RECALL_HOOK_INJECT_CONTEXT;
});

describe("what stands on the list is not put away because no message matched it", () => {
  it.each([["in this project", {}], ["everywhere", { scope: "global" as const, repo: null }]])(
    "a confirmed one stays, %s", (_, over) => {
      const db = freshDb();
      const id = said(db, 200, over);
      expect(prune(db)).toEqual([]);
      expect(getMemory(db, id)!.auto_inject).toBe(true);
      expect(isListed(db)).toBe(true);
    });

  it("also one that was put away before", () => {
    const db = freshDb();
    db.update(memories).set({ auto_inject: false }).where(eq(memories.id, said(db, 200))).run();
    expect(isListed(db)).toBe(true);
  });

  it.each([5, 70, 200])("also one that he confirmed on another computer, after %i days", (days) => {
    const db = freshDb();
    const id = said(db, days);
    // The sync brings it over as a candidate, whatever it is there.
    db.update(memories).set({ status: "candidate" }).where(eq(memories.id, id)).run();
    prune(db);
    expect(isListed(db)).toBe(true);
    db.update(memories).set({ auto_inject: false }).where(eq(memories.id, id)).run();
    expect(isListed(db)).toBe(true);
    db.update(memories).set({ type: "command" }).where(eq(memories.id, id)).run();
    expect(isListed(db)).toBe(false);
  });

  it("but not a command that was switched off because nobody follows it", () => {
    const db = freshDb();
    const id = said(db, 5, { type: "command" });
    expect(isListed(db)).toBe(true);
    db.update(memories).set({ auto_inject: false }).where(eq(memories.id, id)).run();
    expect(isListed(db)).toBe(false);
  });

  it("one that was said once stays for 60 days, not for 30", () => {
    const db = freshDb();
    said(db, 40, ONCE);
    expect(prune(db)).toEqual([]);
    expect(isListed(db)).toBe(true);
  });

  it("and leaves the list after them", () => {
    const db = freshDb();
    const id = said(db, 61, ONCE);
    expect(pruneMemories(db).candidate_age_archived).toEqual([id]);
    expect(isListed(db)).toBe(false);
  });

  it.each([
    ["an agent reported it too", { status: "candidate" as const, confidence: 0.5 }],
    ["it is active, but not because he said so again", { status: "active" as const, confidence: 0.9 }],
  ])("one that was said once leaves it after 90 days without use, also when %s", (_, standing) => {
    for (const days of [80, 91]) {
      const db = freshDb();
      const id = said(db, days, ONCE);
      db.update(memories).set({ ...standing, repetition_count: 2 }).where(eq(memories.id, id)).run();
      expect(isListed(db)).toBe(true);
      expect(prune(db)).toEqual(days > 90 ? [id] : []);
    }
  });
});

describe("everything else is pruned as before", () => {
  it.each([
    ["the list is off", { RECALL_SESSION_LIST: "off" }],
    ["nothing is given at the start of a session", { RECALL_HOOK_INJECT_CONTEXT: "false" }],
  ])("when %s", (_, settings) => {
    const db = freshDb();
    Object.assign(process.env, settings);
    const [confirmed, once] = [said(db, 200), said(db, 40, { ...ONCE, text: "said once" })];
    expect(prune(db).sort()).toEqual([confirmed, once].sort());
    expect(getMemory(db, confirmed)!.auto_inject).toBe(false);
  });

  it("when nobody knows for which project he said it, one that was said once", () => {
    const db = freshDb();
    const id = said(db, 40, { ...ONCE, scope: "global", repo: null, capture_context: { scope_unresolved: true } });
    expect(prune(db)).toEqual([id]);
  });

  it("when only confirmed ones stand on the list, one that was said once", () => {
    const db = freshDb();
    process.env.RECALL_SESSION_LIST = "confirmed";
    said(db, 200);
    const once = said(db, 40, { ...ONCE, text: "said once" });
    expect(prune(db)).toEqual([once]);
  });

  it.each([
    ["what an agent reported", { evidence: [{ type: "session_correction" as const, session: "mcp-capture", timestamp: "2026-01-01T00:00:00.000Z" }] }],
    ["what was found in the files", { source: "repo_scan" as const, evidence: [] }],
    ["what held for one session", { scope: "session" as const }],
  ])("%s", (_, over) => {
    const db = freshDb();
    const id = said(db, 200, over);
    expect(isListed(db)).toBe(false);
    expect(prune(db)).toEqual([id]);
  });

  it("what is active, but not sure enough for the list", () => {
    const db = freshDb();
    const id = said(db, 200);
    db.update(memories).set({ confidence: 0.55 }).where(eq(memories.id, id)).run();
    expect(isListed(db)).toBe(false);
    expect(prune(db)).toEqual([id]);
  });
});
