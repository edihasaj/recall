import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { eq, sql } from "drizzle-orm";
import { initStandaloneDb } from "../src/db/client.js";
import { createMemory, demoteGlobalMemory, getMemory, reactivateMemory, rejectMemory } from "../src/models/memory.js";
import { memories } from "../src/db/schema.js";
import { memoryDedupeKey } from "../src/models/dedupe.js";

let dbCounter = 0;
function freshDb() {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  const dir = mkdtempSync(join(tmpdir(), "recall-dedupe-race-"));
  return initStandaloneDb(join(dir, `test-${dbCounter++}.db`));
}

afterEach(() => {
  delete process.env.RECALL_EMBEDDINGS_DISABLED;
});

describe("createMemory dedupe_key conflict safety", () => {
  const base = {
    type: "command" as const,
    text: "Use pnpm as the package manager",
    scope: "repo" as const,
    repo: "edihasaj/recall",
    source: "config_parse" as const,
    confidence: 0.65,
  };

  it("returns the existing id instead of throwing when the dedupe_key is already taken", () => {
    const db = freshDb();
    const first = createMemory(db, base);

    // Simulate the TOCTOU race / stale-key state: a row already holds the
    // dedupe_key but the pre-check SELECT (status != 'rejected') skips it.
    // Before the onConflictDoNothing fix this second insert threw
    // "UNIQUE constraint failed: memories.dedupe_key" and crashed the hook.
    const key = memoryDedupeKey({
      type: base.type,
      scope: base.scope,
      repo: base.repo,
      path_scope: null,
      text: base.text,
    });
    db.update(memories)
      .set({ status: "rejected" })
      .where(sql`${memories.dedupe_key} = ${key}`)
      .run();

    let second: string | undefined;
    expect(() => {
      second = createMemory(db, base);
    }).not.toThrow();

    expect(second).toBe(first);
    // No duplicate row was written for that key.
    const rows = db.select().from(memories).where(eq(memories.dedupe_key, key)).all();
    expect(rows).toHaveLength(1);
  });

  // Recall Cloud rejects and rewords lines, and they come back with the key of their old words.
  it.each([
    ["rejected elsewhere", { status: "rejected" as const }, "user_correction" as const],
    ["rejected elsewhere, also when it is about a review", { status: "rejected" as const }, "user_reported_review" as const],
    ["reworded elsewhere", { text: "The repository has one package manager." }, "user_correction" as const],
    ["narrowed to one folder", { scope: "path" as const, path_scope: "packages/web" }, "user_correction" as const],
  ])(
    "keeps what the user says again after the line with these words was %s", (_, change, source) => {
      const db = freshDb();
      const said = (session: string) => [{ type: "session_correction" as const, session, timestamp: "2027-01-01T10:00:00.000Z", context: "use pnpm", typed: true }];
      const input = { ...base, type: "rule" as const, source, confidence: 0.35 };
      const first = createMemory(db, { ...input, evidence: said("s1") });
      db.update(memories).set(change).where(eq(memories.id, first)).run();
      const second = createMemory(db, { ...input, evidence: said("s2") });
      expect(second).not.toBe(first);
      expect(getMemory(db, second)).toMatchObject({ text: base.text, status: "candidate", evidence: [{ session: "s2" }] });
      expect(getMemory(db, first)).toMatchObject(change);
      // From now on the new line says it.
      expect(createMemory(db, input)).toBe(second);
    });

  it("lets a line come back whose words another one had, and only then", () => {
    const db = freshDb();
    const input = { ...base, type: "rule" as const, source: "user_correction" as const };
    const first = createMemory(db, input);
    rejectMemory(db, first, "cli");
    const other = createMemory(db, input);
    const back = { type: "session_correction" as const, session: "s3", timestamp: "2027-01-01T10:00:00.000Z" };
    expect(reactivateMemory(db, first, back)).toBe(false);
    db.update(memories).set({ text: "The repository has one package manager." }).where(eq(memories.id, other)).run();
    expect(reactivateMemory(db, first, back)).toBe(true);
    // The same words stand in the project already, so this one goes there without a key.
    const global = createMemory(db, { ...input, scope: "global", repo: null });
    expect(demoteGlobalMemory(db, global, { repo: base.repo })).toMatchObject({ ok: true, outcome: "rescoped" });
  });

  it("is idempotent: repeated identical captures return the same id", () => {
    const db = freshDb();
    const a = createMemory(db, base);
    const b = createMemory(db, base);
    expect(b).toBe(a);
  });
});
