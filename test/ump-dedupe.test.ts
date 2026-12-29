import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createMcpServer,
  generateKeyPair,
  type MemoryRecord,
} from "@universalmemoryprotocol/core";
import { toUmpId } from "@universalmemoryprotocol/core/adapters/recall";
import { initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { memories } from "../src/db/schema.js";
import { createMemory, getMemory, queryMemories } from "../src/models/memory.js";
import {
  planDedupeExact,
  runDeterministicCleanup,
} from "../src/maintenance/cleanup.js";
import { planGlobalizeCrossRepo } from "../src/maintenance/cleanup-promotion.js";
import { produceMergeDuplicateTasks } from "../src/maintenance/task-producers.js";
import { listTasks } from "../src/maintenance/task-queue.js";
import { applyMergeDuplicates } from "../src/maintenance/appliers-memory.js";
import { ApplyError } from "../src/maintenance/appliers-types.js";
import { flushEmbeddingJobs, storeEmbedding } from "../src/embeddings/embeddings.js";
import { retrievalText } from "../src/models/retrieval-text.js";
import type { EmbeddingConfig } from "../src/types.js";
import { makeRecallBackend } from "../src/ump/backend.js";
import { createRecallUmpServer } from "../src/ump/serve.js";
import type { MaintenanceTask } from "../src/types.js";
import { processCorrection } from "../src/capture/correction.js";

let dbCounter = 0;

function freshDb() {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  const dir = mkdtempSync(join(tmpdir(), "recall-ump-dedupe-"));
  return initStandaloneDb(join(dir, `test-${dbCounter++}.db`));
}

async function connectedUmp() {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  const db = initStandaloneDb(join(
    mkdtempSync(join(tmpdir(), "recall-ump-dedupe-server-")),
    `test-${dbCounter++}.db`,
  ));
  const key = generateKeyPair(new Uint8Array(32).fill(dbCounter + 7));
  const { server, owner } = createRecallUmpServer(db, { key });
  const mcp = createMcpServer(server, { owner });
  const client = new Client({ name: "recall-ump-dedupe-test", version: "1.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
  return { client, db, mcp, owner };
}

function draft(
  owner: string,
  text: string,
  validFrom: string,
  options: { validTo?: string | null; project?: string; kind?: string } = {},
) {
  return {
    kind: options.kind ?? "procedural",
    body: { text },
    scope: {
      owner,
      project: options.project ?? "owner/service",
      visibility: "private",
    },
    time: {
      created: validFrom,
      observed: validFrom,
      valid_from: validFrom,
      valid_to: options.validTo ?? null,
    },
    lifecycle: { status: "active", confidence: 0.9 },
    provenance: {
      actor: owner,
      actor_kind: "user",
      method: "test",
      evidence: [{ ref: "test:ump-dedupe" }],
    },
  };
}

function resultJson(result: unknown): any {
  const text = (result as { content?: Array<{ text?: string }> }).content?.[0]?.text;
  expect(typeof text).toBe("string");
  return JSON.parse(text!);
}

async function remember(client: Client, record: Record<string, unknown>) {
  return resultJson(await client.callTool({ name: "ump.remember", arguments: record }));
}

async function recallAt(client: Client, owner: string, query: string, validAt: string) {
  const result = resultJson(await client.callTool({
    name: "ump.recall",
    arguments: {
      query,
      scope: { owner, project: "owner/service" },
      filter: { valid_at: validAt },
    },
  }));
  return result.results as Array<{ record: { id?: string; body: { text: string } } }>;
}

/** A direct UMP write through the Recall backend, without the MCP layer. */
function putUmpRecord(db: RecallDb, text: string, options: { project?: string } = {}) {
  const owner = "did:key:z6MkUmpDedupeTester";
  const backend = makeRecallBackend(db, owner);
  const record = {
    ump: "1.0",
    id: toUmpId(randomUUID()),
    kind: "procedural",
    body: { text },
    scope: { owner, project: options.project ?? "owner/service", visibility: "private" },
    time: {
      created: "2026-01-01T00:00:00Z",
      observed: "2026-01-01T00:00:00Z",
      valid_from: "2026-01-01T00:00:00Z",
      valid_to: null,
    },
    lifecycle: { status: "active", confidence: 0.9 },
    provenance: {
      actor: owner,
      actor_kind: "user",
      method: "test",
      evidence: [{ ref: "test:ump-dedupe" }],
    },
  } as unknown as MemoryRecord;
  return backend.putRecord!(record);
}

function createOrdinary(
  db: RecallDb,
  text: string,
  options: { repo?: string; type?: "rule" | "command"; confidence?: number } = {},
) {
  return createMemory(db, {
    type: options.type ?? "rule",
    text,
    scope: "repo",
    repo: options.repo ?? "owner/service",
    source: "user_correction",
    confidence: options.confidence ?? 0.9,
    dedupe: false,
  });
}

function mergeTask(candidates: Array<{ id: string; text: string }>): MaintenanceTask {
  return {
    id: randomUUID(),
    kind: "merge_duplicates",
    status: "claimed",
    priority: 8,
    repo: "owner/service",
    target_key: `merge_duplicates:${candidates[0]!.id}`,
    payload: {
      repo: "owner/service",
      type: "rule",
      candidates: candidates.map((c) => ({
        id: c.id, text: c.text, scope: "repo", path_scope: null,
      })),
    },
    result: null,
    failure_reason: null,
    claimed_by: "test",
    claimed_at: null,
    claim_expires_at: null,
    submitted_at: null,
    completed_at: null,
    created_at: new Date().toISOString(),
    attempts: 1,
    max_attempts: 3,
  };
}

afterEach(async () => {
  await flushEmbeddingJobs();
  vi.restoreAllMocks();
  delete process.env.RECALL_EMBEDDINGS_DISABLED;
  delete process.env.RECALL_EMBEDDING_DIMS;
  delete process.env.RECALL_EMBEDDING_VERSION;
});

describe("UMP source records are excluded from duplicate cleanup", () => {
  it("keeps both identical-text UMP copies live through a full cleanup run", async () => {
    const { client, db, mcp, owner } = await connectedUmp();
    try {
      const text = "The deployment channel is stable.";
      const first = await remember(client, draft(owner, text, "2026-01-01T00:00:00Z", { validTo: "2026-02-01T00:00:00Z" }));
      const second = await remember(client, draft(owner, text, "2026-03-01T00:00:00Z"));
      expect(second.id).not.toBe(first.id);

      const report = runDeterministicCleanup(db, { dryRun: false });
      expect(report.counts.dedupe_clusters).toBe(0);
      expect(report.counts.dedupe_losers).toBe(0);
      expect(planDedupeExact(db)).toHaveLength(0);

      const rows = queryMemories(db, { repo: "owner/service" });
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.status).not.toBe("rejected");
        expect(row.capture_context?.ump_record).toBeDefined();
      }

      // The UMP backend still serves both windows; neither reads as tombstoned.
      const january = await recallAt(client, owner, "deployment channel", "2026-01-15T00:00:00Z");
      const april = await recallAt(client, owner, "deployment channel", "2026-04-01T00:00:00Z");
      expect(january).toHaveLength(1);
      expect(april).toHaveLength(1);
      expect(january[0]!.record.body.text).toBe(text);
      expect(april[0]!.record.body.text).toBe(text);
    } finally {
      await client.close();
      await mcp.close();
      db.$client.close();
    }
  });

  it("keeps an active UMP record alive beside an ordinary candidate with the same text", async () => {
    const { client, db, mcp, owner } = await connectedUmp();
    try {
      const text = "Use pnpm for package installs.";
      const remembered = await remember(client, draft(owner, text, "2026-01-01T00:00:00Z"));
      const nativeId = queryMemories(db, { repo: "owner/service" })
        .find((row) => row.capture_context?.ump_record)?.id;
      expect(nativeId).toBeDefined();

      // An ordinary active row that sorts ahead of the UMP row (more
      // injections): the dedupe planner must never make it the survivor over
      // a UMP source record.
      const ordinaryId = createOrdinary(db, text);
      db.update(memories).set({ injection_count: 5 }).where(eq(memories.id, ordinaryId)).run();

      const report = runDeterministicCleanup(db, { dryRun: false });
      expect(report.counts.dedupe_clusters).toBe(0);
      expect(report.counts.dedupe_losers).toBe(0);

      expect(getMemory(db, nativeId!)?.status).toBe("active");
      expect(getMemory(db, ordinaryId)?.status).not.toBe("rejected");

      const april = await recallAt(client, owner, "pnpm package installs", "2026-04-01T00:00:00Z");
      // The UMP record is still served (a native rejection would surface as a
      // tombstone and hide it at every validity instant).
      expect(april.some((r) => r.record.id === remembered.id)).toBe(true);
    } finally {
      await client.close();
      await mcp.close();
      db.$client.close();
    }
  });

  it("never merges a captured correction into a UMP record with the same text", async () => {
    const { client, db, mcp, owner } = await connectedUmp();
    try {
      const text = "Always use pnpm for package installs.";
      await remember(client, draft(owner, text, "2026-01-01T00:00:00Z"));
      const nativeId = queryMemories(db, { repo: "owner/service" })
        .find((row) => row.capture_context?.ump_record)?.id;
      expect(nativeId).toBeDefined();

      for (const session of ["c1", "c2", "c3"]) {
        await processCorrection(db, text, { sessionId: session, repo: "owner/service" });
      }

      const native = getMemory(db, nativeId!);
      expect(native?.capture_context?.ump_record).toBeDefined();
      expect(native?.auto_inject).toBe(false);
      expect(native?.evidence.some((entry) => entry.type === "session_correction")).toBe(false);
    } finally {
      await client.close();
      await mcp.close();
      db.$client.close();
    }
  });

  it("still merges two ordinary duplicates when a UMP row shares their text", async () => {
    const db = freshDb();
    const text = "Use pnpm for package installs.";
    const umpId = await putUmpRecord(db, text);
    const firstId = createOrdinary(db, text);
    const secondId = createOrdinary(db, "Use pnpm  for package installs.");

    const report = runDeterministicCleanup(db, { dryRun: false });
    expect(report.counts.dedupe_clusters).toBe(1);
    expect(report.counts.dedupe_losers).toBe(1);

    const statuses = [getMemory(db, firstId)!.status, getMemory(db, secondId)!.status];
    expect(statuses.filter((s) => s === "rejected")).toHaveLength(1);
    expect(statuses.filter((s) => s === "active")).toHaveLength(1);
    expect(getMemory(db, umpId)?.status).not.toBe("rejected");
  });

  it("excludes UMP rows from cross-repo globalization but still globalizes ordinary rows", async () => {
    const db = freshDb();
    const text = "Use pnpm for package installs.";
    const umpId = await putUmpRecord(db, text);
    const alphaId = createOrdinary(db, text, { repo: "acme/alpha" });
    const betaId = createOrdinary(db, "Use pnpm for package installs", { repo: "acme/beta" });
    // Make an ordinary row the natural winner so a UMP row would lose the cluster.
    db.update(memories).set({ injection_count: 5 }).where(eq(memories.id, alphaId)).run();

    expect(planGlobalizeCrossRepo(db)).toHaveLength(0);
    const report = runDeterministicCleanup(db, { dryRun: false });
    expect(report.counts.globalizations).toBe(0);

    const ump = getMemory(db, umpId)!;
    expect(ump.status).not.toBe("rejected");
    expect(ump.scope).toBe("repo");
    expect(ump.repo).toBe("owner/service");
    expect(getMemory(db, betaId)?.status).not.toBe("rejected");
  });

  it("still globalizes an ordinary cross-repo duplicate cluster", async () => {
    const db = freshDb();
    const text = "Use pnpm for package installs.";
    createOrdinary(db, text, { repo: "acme/alpha" });
    createOrdinary(db, "Use pnpm for package installs", { repo: "acme/beta" });
    createOrdinary(db, "Use pnpm for package installs.", { repo: "acme/gamma" });

    const report = runDeterministicCleanup(db, { dryRun: false });
    expect(report.counts.globalizations).toBe(1);
    expect(report.counts.globalize_losers).toBe(2);
  });

  it("never enqueues a semantic merge task over a UMP source record", async () => {
    const db = freshDb();
    // Deterministic fixtures: fixed ids fix the cluster-walk order, and the
    // semantic lookup is stubbed so the producers run without embeddings.
    const umpId = "ffffffff-0000-4000-8000-000000000001";
    const alphaId = "11111111-0000-4000-8000-000000000002";
    const betaId = "22222222-0000-4000-8000-000000000003";
    const text = "Use pnpm for package installs.";
    const now = new Date().toISOString();
    const insertRow = (id: string, captureContext: unknown) => {
      db.insert(memories).values({
        id,
        type: "rule",
        text,
        scope: "repo",
        path_scope: null,
        repo: "owner/service",
        status: "active",
        confidence: 0.9,
        source: "user_correction",
        evidence: [],
        capture_context: captureContext as never,
        note: null,
        supersedes: null,
        dedupe_key: null,
        created_at: now,
        updated_at: now,
        last_validated_at: null,
        last_injected_at: null,
        injection_count: 0,
        override_count: 0,
        repetition_count: 0,
        auto_inject: false,
      }).run();
    };
    insertRow(umpId, {
      ump_kind: "procedural",
      ump_record: { ump: "1.0", id: toUmpId(umpId), kind: "procedural", body: { text } },
    });
    insertRow(alphaId, null);
    insertRow(betaId, null);

    const storedConfig: EmbeddingConfig = { provider: "all-MiniLM-L6-v2", model: "test-model", dimensions: 3, version: "test-v1", similarity_threshold: 0.9 };
    const embeddings = await import("../src/embeddings/embeddings.js");
    vi.spyOn(embeddings, "loadEmbeddingConfigFromEnv").mockReturnValue(storedConfig);
    for (const id of [alphaId, betaId]) {
      storeEmbedding(db, id, retrievalText(getMemory(db, id)!), Float32Array.from([1, 0, 0]), storedConfig);
    }

    const enqueued = await produceMergeDuplicateTasks(db, { merge_similarity_threshold: 0.9 });
    expect(enqueued).toBe(1);

    const tasks = listTasks(db, { kinds: ["merge_duplicates"] });
    expect(tasks).toHaveLength(1);
    const candidates = (tasks[0]!.payload as { candidates: Array<{ id: string }> }).candidates;
    expect(candidates.map((c) => c.id).sort()).toEqual([alphaId, betaId].sort());
  });

  it("refuses to reject or rewrite a UMP record through the merge applier", async () => {
    const db = freshDb();
    const text = "Use pnpm for package installs.";
    const umpId = await putUmpRecord(db, text);
    const winnerId = createOrdinary(db, "Use pnpm for package installs");
    const loserId = createOrdinary(db, "Use pnpm  for package installs");

    const task = mergeTask([
      { id: winnerId, text },
      { id: loserId, text },
      { id: umpId, text },
    ]);
    applyMergeDuplicates(db, task, { winner_id: winnerId, same_ids: [loserId, umpId] });

    expect(getMemory(db, loserId)?.status).toBe("rejected");
    expect(getMemory(db, winnerId)?.status).toBe("active");
    expect(getMemory(db, umpId)?.status).toBe("active");

    // A queued task that picked the UMP row as winner must fail closed.
    const winnerTask = mergeTask([
      { id: winnerId, text },
      { id: umpId, text },
    ]);
    expect(
      () => applyMergeDuplicates(db, winnerTask, { winner_id: umpId, same_ids: [winnerId] }),
    ).toThrow(ApplyError);
    expect(getMemory(db, umpId)?.status).toBe("active");
    expect(getMemory(db, umpId)?.text).toBe(text);
  });
});
