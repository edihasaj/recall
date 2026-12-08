import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { eq } from "drizzle-orm";
import { initStandaloneDb } from "../src/db/client.js";
import { createMemory } from "../src/models/memory.js";
import { createActivityEvent, listActivityEvents } from "../src/models/activity.js";
import { recordFeedback, getMemoryFeedback } from "../src/models/memory.js";
import { flushEmbeddingJobs, loadEmbeddingConfigFromEnv, verifyEmbeddings } from "../src/embeddings/embeddings.js";
import {
  runMaintenanceCycle,
  pruneOldActivityEvents,
  pruneOldFeedbackEvents,
  pruneOldHookCalls,
  loadMaintenanceConfigFromEnv,
  runSqliteMaintenance,
  type MaintenanceConfig,
} from "../src/maintenance/lifecycle.js";
import { hookCalls } from "../src/db/schema.js";
import { activityEvents, feedbackEvents } from "../src/db/schema.js";
import { removeMemoryFtsRow } from "../src/vector/sqlite-fts.js";
import { removeMemoryVecRow } from "../src/vector/sqlite-vec.js";
import { installMockEmbeddingProvider } from "./helpers/mock-embedding-provider.js";

let dbCounter = 0;

function freshDb() {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  const dir = mkdtempSync(join(tmpdir(), "recall-maintenance-phase5-"));
  return initStandaloneDb(join(dir, `test-${dbCounter++}.db`));
}

/**
 * `runMaintenanceCycle` takes the full `MaintenanceConfig`. This fixture was
 * written before the newer fields existed, so take the env defaults and keep
 * the subsystems that the old partial config left switched off by omission.
 */
function maintenanceConfig(): MaintenanceConfig {
  return {
    ...loadMaintenanceConfigFromEnv(),
    enabled: true,
    interval_seconds: 300,
    stale_days: 90,
    min_health_score: 0.2,
    activity_retention_days: 90,
    feedback_retention_days: 180,
    signal_retention_days: 180,
    history_session_retention_days: 30,
    llm_tasks_enabled: false,
    sqlite_analyze_enabled: false,
    sqlite_optimize_enabled: false,
    sqlite_wal_checkpoint_enabled: false,
    sqlite_vacuum_enabled: false,
  };
}

function installEmbeddingMock() {
  installMockEmbeddingProvider((text) => (
    text.toLowerCase().includes("pnpm") ? [1, 0, 0] : [0, 0, 1]
  ));
}

afterEach(async () => {
  await flushEmbeddingJobs();
  vi.restoreAllMocks();
  delete process.env.RECALL_EMBEDDINGS_DISABLED;
  delete process.env.RECALL_EMBEDDING_DIMS;
  delete process.env.RECALL_EMBEDDING_VERSION;
});

describe("phase 5 maintenance lifecycle", () => {
  it("prunes old activity and feedback rows by retention", () => {
    const db = freshDb();
    const memoryId = createMemory(db, {
      type: "rule",
      text: "Use pnpm",
      scope: "repo",
      repo: "test/repo",
      source: "user_correction",
      confidence: 0.8,
    });

    createActivityEvent(db, {
      session_id: "s1",
      repo: "test/repo",
      source: "cli",
      event_type: "query",
    });
    const feedbackId = recordFeedback(db, memoryId, "s1", true, "followed");

    const oldDate = new Date(Date.now() - (120 * 86_400_000)).toISOString();
    db.update(activityEvents)
      .set({ created_at: oldDate })
      .where(eq(activityEvents.session_id, "s1"))
      .run();
    db.update(feedbackEvents)
      .set({ timestamp: oldDate })
      .where(eq(feedbackEvents.id, feedbackId))
      .run();

    expect(pruneOldActivityEvents(db, 90)).toBe(1);
    expect(pruneOldFeedbackEvents(db, 90)).toBe(1);
    expect(listActivityEvents(db, {})).toHaveLength(0);
    expect(getMemoryFeedback(db, memoryId)).toHaveLength(0);
  });

  it("repairs embedding index drift during maintenance", async () => {
    const db = freshDb();
    delete process.env.RECALL_EMBEDDINGS_DISABLED;
    installEmbeddingMock();
    process.env.RECALL_EMBEDDING_DIMS = "3";
    process.env.RECALL_EMBEDDING_VERSION = "test-v1";

    const memoryId = createMemory(db, {
      type: "rule",
      text: "Use pnpm",
      scope: "repo",
      repo: "test/repo",
      source: "user_correction",
      confidence: 0.8,
    });

    await flushEmbeddingJobs();

    const config = loadEmbeddingConfigFromEnv()!;
    removeMemoryVecRow(db, memoryId, config);
    removeMemoryFtsRow(db, memoryId);

    const before = verifyEmbeddings(db, config);
    expect(before.index_drift).toBe(1);
    expect(before.lexical_drift).toBe(1);

    const result = await runMaintenanceCycle(db, maintenanceConfig());

    expect(result.vector_rows_rebuilt).toBe(1);
    expect(result.lexical_rows_rebuilt).toBe(1);

    const after = verifyEmbeddings(db, config);
    expect(after.index_drift).toBe(0);
    expect(after.lexical_drift).toBe(0);
  });

  it("uses bounded sqlite optimize instead of a full analyze", () => {
    const db = freshDb();
    const sqlite = db.$client;

    sqlite.exec(`
      create table if not exists maintenance_junk (
        id integer primary key,
        payload text not null
      );
    `);

    const insert = sqlite.prepare("insert into maintenance_junk (payload) values (?)");
    const insertMany = sqlite.transaction(() => {
      for (let i = 0; i < 300; i++) {
        insert.run("x".repeat(2000));
      }
    });
    insertMany();
    sqlite.exec("delete from maintenance_junk;");
    const execSpy = vi.spyOn(sqlite, "exec");
    const pragmaSpy = vi.spyOn(sqlite, "pragma");

    const result = runSqliteMaintenance(db, {
      sqlite_analyze_enabled: true,
      sqlite_optimize_enabled: true,
      sqlite_wal_checkpoint_enabled: true,
      sqlite_wal_truncate_bytes: 32 * 1024 * 1024,
      sqlite_vacuum_enabled: true,
      sqlite_vacuum_min_free_pages: 1,
      sqlite_vacuum_min_free_ratio: 0,
    });

    expect(result.analyze_ran).toBe(false);
    expect(result.optimize_ran).toBe(true);
    expect(execSpy).not.toHaveBeenCalledWith(expect.stringMatching(/ANALYZE/i));
    expect(pragmaSpy).toHaveBeenCalledWith("optimize");
    expect(result.checkpoint_ran).toBe(true);
    expect(result.vacuum_ran).toBe(true);
    expect(result.page_count).toBeGreaterThan(0);
    expect(result.freelist_count).toBeGreaterThan(0);
  });

  it("defaults background maintenance to hourly", () => {
    const previous = process.env.RECALL_MAINTENANCE_INTERVAL_SECONDS;
    delete process.env.RECALL_MAINTENANCE_INTERVAL_SECONDS;

    expect(loadMaintenanceConfigFromEnv().interval_seconds).toBe(3600);

    if (previous === undefined) delete process.env.RECALL_MAINTENANCE_INTERVAL_SECONDS;
    else process.env.RECALL_MAINTENANCE_INTERVAL_SECONDS = previous;
  });
});

describe("self-maintenance defaults", () => {
  it("keeps operational activity for 30 days by default", () => {
    const previous = process.env.RECALL_ACTIVITY_RETENTION_DAYS;
    delete process.env.RECALL_ACTIVITY_RETENTION_DAYS;
    expect(loadMaintenanceConfigFromEnv().activity_retention_days).toBe(30);

    if (previous === undefined) delete process.env.RECALL_ACTIVITY_RETENTION_DAYS;
    else process.env.RECALL_ACTIVITY_RETENTION_DAYS = previous;
  });

  it("prunes hook_calls past retention", () => {
    const db = freshDb();
    const old = new Date(Date.now() - 60 * 86_400_000).toISOString();
    const recent = new Date().toISOString();
    for (const [id, when] of [["h-old", old], ["h-recent", recent]] as const) {
      db.insert(hookCalls).values({
        id,
        event: "prompt_submitted",
        agent: "claude-code",
        duration_ms: 5,
        ok: true,
        created_at: when,
      }).run();
    }

    // hook_calls previously had no retention at all and grew without bound.
    const pruned = pruneOldHookCalls(db, 30);
    expect(pruned).toBe(1);

    const left = db.select().from(hookCalls).all().map((r) => r.id);
    expect(left).toEqual(["h-recent"]);
  });

  it("treats retention of 0 as disabled rather than deleting everything", () => {
    const db = freshDb();
    db.insert(hookCalls).values({
      id: "h-keep",
      event: "prompt_submitted",
      agent: "claude-code",
      duration_ms: 5,
      ok: true,
      created_at: new Date(Date.now() - 400 * 86_400_000).toISOString(),
    }).run();

    expect(pruneOldHookCalls(db, 0)).toBe(0);
    expect(db.select().from(hookCalls).all()).toHaveLength(1);
  });

  it("enables vacuum by default so retention actually returns disk", () => {
    const previous = process.env.RECALL_SQLITE_VACUUM_ENABLED;
    delete process.env.RECALL_SQLITE_VACUUM_ENABLED;
    expect(loadMaintenanceConfigFromEnv().sqlite_vacuum_enabled).toBe(true);

    process.env.RECALL_SQLITE_VACUUM_ENABLED = "false";
    expect(loadMaintenanceConfigFromEnv().sqlite_vacuum_enabled).toBe(false);

    if (previous === undefined) delete process.env.RECALL_SQLITE_VACUUM_ENABLED;
    else process.env.RECALL_SQLITE_VACUUM_ENABLED = previous;
  });
});
