import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { initStandaloneDb, RECALL_DB_USER_VERSION } from "../src/db/client.js";
import { compactDedupeKey } from "../src/models/dedupe.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

describe("initDb fast path", () => {
  it("RECALL_DB_USER_VERSION matches the drizzle migration journal", () => {
    // The fast path skips migrate() when user_version is current, so the
    // constant MUST be bumped together with every new migration.
    const journal = JSON.parse(
      readFileSync(join(__dirname, "..", "drizzle", "meta", "_journal.json"), "utf8"),
    );
    expect(RECALL_DB_USER_VERSION).toBe(journal.entries.length);
  });

  it("re-init of a current DB succeeds while another connection holds the write lock", () => {
    process.env.RECALL_EMBEDDINGS_DISABLED = "true";
    const dir = mkdtempSync(join(tmpdir(), "recall-fastpath-"));
    const path = join(dir, "test.db");

    const first = initStandaloneDb(path);
    expect(
      Number(first.$client.pragma("user_version", { simple: true })),
    ).toBe(RECALL_DB_USER_VERSION);
    first.$client.close();

    // Simulate the daemon holding a long write transaction.
    const blocker = new Database(path);
    blocker.pragma("journal_mode = WAL");
    blocker.exec("BEGIN IMMEDIATE");

    try {
      // Before the fast path this hung on migrate()/user_version and threw
      // SqliteError: database is locked, dropping hook events.
      const db = initStandaloneDb(path);
      expect(
        Number(db.$client.pragma("user_version", { simple: true })),
      ).toBe(RECALL_DB_USER_VERSION);
      db.$client.close();
    } finally {
      blocker.exec("ROLLBACK");
      blocker.close();
    }
  });

  it("is brought up to date once when several processes open it at the same moment", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "recall-fastpath-together-")), "test.db");
    const old = initStandaloneDb(path);
    old.$client.exec("drop table finished_work");
    old.$client.exec("delete from __drizzle_migrations where created_at = (select max(created_at) from __drizzle_migrations)");
    old.$client.pragma(`user_version = ${RECALL_DB_USER_VERSION - 1}`);
    old.$client.close();
    const client = new URL("../src/db/client.ts", import.meta.url).href;
    const script = `const { initStandaloneDb } = await import(${JSON.stringify(client)});
      while (Date.now() < ${Date.now() + 2_000});
      process.stdout.write(String(initStandaloneDb(${JSON.stringify(path)}).$client.pragma("user_version", { simple: true })));`;
    const open = () => new Promise<string>((resolve) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script]);
      let said = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (part) => { said += part; });
      child.on("close", () => resolve(said));
    });
    expect(await Promise.all([open(), open(), open(), open()])).toEqual(Array(4).fill(String(RECALL_DB_USER_VERSION)));
  }, 30_000);

  it("does not downgrade user_version when an older binary opens a newer DB", () => {
    process.env.RECALL_EMBEDDINGS_DISABLED = "true";
    const dir = mkdtempSync(join(tmpdir(), "recall-fastpath-newer-"));
    const path = join(dir, "test.db");

    const first = initStandaloneDb(path);
    first.$client.pragma(`user_version = ${RECALL_DB_USER_VERSION + 1}`);
    first.$client.close();

    const reopened = initStandaloneDb(path);
    expect(
      Number(reopened.$client.pragma("user_version", { simple: true })),
    ).toBe(RECALL_DB_USER_VERSION + 1);
    reopened.$client.close();
  });

  it("compacts legacy telemetry dedupe keys during migration", () => {
    process.env.RECALL_EMBEDDINGS_DISABLED = "true";
    const dir = mkdtempSync(join(tmpdir(), "recall-dedupe-migration-"));
    const path = join(dir, "test.db");
    const first = initStandaloneDb(path);
    const legacyActivityKey = "activity\u001flegacy-payload";
    const legacyHookKey = "hook\u001flegacy-payload";
    first.$client.prepare(`
      insert into memories (id, type, text, scope, status, confidence, source, evidence, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "memory-before-temporal", "rule", "Existing memory survives temporal migration.", "repo",
      "active", 0.8, "user_correction", "[]", new Date().toISOString(), new Date().toISOString(),
    );
    first.$client.prepare(`
      insert into activity_events (
        id, source, event_type, memory_ids, dedupe_key, request, result, created_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?)
    `).run("activity-1", "cli", "query", "[]", legacyActivityKey, "{}", "{}", new Date().toISOString());
    first.$client.prepare(`
      insert into activity_events (
        id, source, event_type, memory_ids, dedupe_key, request, result, created_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "activity-compacted",
      "cli",
      "query",
      "[]",
      compactDedupeKey("activity", legacyActivityKey),
      "{}",
      "{}",
      new Date().toISOString(),
    );
    first.$client.prepare(`
      insert into hook_calls (
        id, event, agent, dedupe_key, duration_ms, ok, created_at
      ) values (?, ?, ?, ?, ?, ?, ?)
    `).run("hook-1", "prompt_submitted", "codex", legacyHookKey, 1, 1, new Date().toISOString());
    first.$client.prepare(`
      insert into hook_calls (
        id, event, agent, dedupe_key, duration_ms, ok, created_at
      ) values (?, ?, ?, ?, ?, ?, ?)
    `).run(
      "hook-compacted",
      "prompt_submitted",
      "codex",
      compactDedupeKey("hook", legacyHookKey),
      1,
      1,
      new Date().toISOString(),
    );
    // Roll back to before 0011 (the compaction under test) so it runs again.
    // Drizzle applies only migrations newer than the latest recorded one, so
    // every later migration is rolled back too and its schema change undone.
    const rolledBack = first.$client.prepare(`
      delete from __drizzle_migrations
      where created_at in (select created_at from __drizzle_migrations order by created_at desc limit 6)
    `).run();
    expect(rolledBack.changes).toBe(6); // 0015_who_said_it changes no table
    first.$client.exec("drop table finished_work"); // 0016_finished_work
    first.$client.exec("alter table memory_maintenance_tasks drop column not_before"); // 0014_own_model_not_before
    first.$client.exec("drop table temporal_facts"); // 0013_temporal_facts
    first.$client.exec("alter table memories drop column note"); // 0012_memory_notes
    first.$client.pragma(`user_version = ${RECALL_DB_USER_VERSION - 6}`);
    first.$client.close();

    const migrated = initStandaloneDb(path);
    const activityKey = migrated.$client.prepare(
      "select dedupe_key from activity_events limit 1",
    ).pluck().get() as string;
    const hookKey = migrated.$client.prepare(
      "select dedupe_key from hook_calls limit 1",
    ).pluck().get() as string;

    expect(activityKey).toMatch(/^activity\u001fsha256:[a-f0-9]{64}$/);
    expect(hookKey).toMatch(/^hook\u001fsha256:[a-f0-9]{64}$/);
    expect(migrated.$client.prepare("select count(*) from activity_events").pluck().get()).toBe(1);
    expect(migrated.$client.prepare("select count(*) from hook_calls").pluck().get()).toBe(1);
    expect(migrated.$client.prepare("select text from memories where id = ?").pluck().get("memory-before-temporal"))
      .toBe("Existing memory survives temporal migration.");
    expect(Number(migrated.$client.pragma("user_version", { simple: true }))).toBe(RECALL_DB_USER_VERSION);
    migrated.$client.close();
  });
});
