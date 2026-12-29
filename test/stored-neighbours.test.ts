import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { initStandaloneDb, type RecallDb } from "../src/db/client.js";
import { memories } from "../src/db/schema.js";
import { createMemory, getMemory } from "../src/models/memory.js";
import { retrievalText } from "../src/models/retrieval-text.js";
import { findStoredNeighbours, loadStoredVectors, storeEmbedding, flushEmbeddingJobs } from "../src/embeddings/embeddings.js";
import type { EmbeddingConfig } from "../src/types.js";

const config: EmbeddingConfig = {
  provider: "all-MiniLM-L6-v2", model: "test-model", dimensions: 3, version: "test-v1", similarity_threshold: 0.9,
};

let counter = 0;
function freshDb() {
  process.env.RECALL_EMBEDDINGS_DISABLED = "true";
  return initStandaloneDb(join(mkdtempSync(join(tmpdir(), "recall-neighbours-")), `test-${counter++}.db`));
}

function say(db: RecallDb, text: string, vector: number[]) {
  const id = createMemory(db, { type: "rule", text, scope: "repo", repo: "acme/shop", source: "user_correction", confidence: 0.9, dedupe: false });
  storeEmbedding(db, id, retrievalText(getMemory(db, id)!), Float32Array.from(vector), config);
  return id;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await flushEmbeddingJobs();
  delete process.env.RECALL_EMBEDDINGS_DISABLED;
});

describe("stored neighbours", () => {
  it("finds the near ones, most similar first", async () => {
    const db = freshDb();
    const a = say(db, "Use pnpm for installs", [1, 0, 0]);
    const close = say(db, "Install packages with pnpm", [1, 0.1, 0]);
    const farther = say(db, "Use pnpm for package installs", [1, 0.3, 0]);
    const far = say(db, "Use yarn for installs", [0, 1, 0]);
    const vectors = loadStoredVectors(db, db.select().from(memories).all(), config);
    const found = await findStoredNeighbours([a, close, farther, far], vectors, 0.9);
    expect(found.get(a)!.map((n) => n.id)).toEqual([close, farther]);
    expect(found.get(far)).toEqual([]);
  });

  it("goes by the direction, not by the length", async () => {
    const db = freshDb();
    const [long, aside, short] = [say(db, "Use pnpm for installs", [10, 0, 0]), say(db, "Use yarn for installs", [0.7, 0.7, 0]), say(db, "Install packages with pnpm", [0.1, 0.01, 0])];
    const found = await findStoredNeighbours([long, aside, short], loadStoredVectors(db, db.select().from(memories).all(), config), 0.9);
    expect(found.get(long)!.map(({ id }) => id)).toEqual([short]);
    expect(found.get(aside)).toEqual([]);
  });

  it("compares only vectors of one length", async () => {
    const vectors = new Map([["short", Float32Array.of(1, 0)], ["long", Float32Array.of(1, 0, 0)]]);
    expect([...await findStoredNeighbours(["short", "long"], vectors, 0.9)]).toEqual([["short", []], ["long", []]]);
  });

  it("leaves out stale vectors and entries without one", () => {
    const db = freshDb();
    const fresh = say(db, "Use pnpm for installs", [1, 0, 0]);
    const stale = say(db, "Use pnpm for installs", [1, 0, 0]);
    const bare = createMemory(db, { type: "rule", text: "Use yarn", scope: "repo", repo: "acme/shop", source: "user_correction", confidence: 0.9, dedupe: false });
    db.update(memories).set({ text: "Changed after embedding" }).where(eq(memories.id, stale)).run();
    const vectors = loadStoredVectors(db, db.select().from(memories).all(), config);
    expect([...vectors.keys()]).toEqual([fresh]);
    expect(vectors.get(bare)).toBeUndefined();
  });

  it("stays responsive with 2,000 vectors", async () => {
    const vectors = new Map<string, Float32Array>();
    const ids: string[] = [];
    for (let i = 0; i < 2000; i++) {
      const id = `id-${i}`;
      ids.push(id);
      vectors.set(id, Float32Array.from([1, (i % 7) * 0.01, 0]));
    }
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 5);
    try {
      await findStoredNeighbours(ids, vectors, 0.99);
    } finally {
      clearInterval(timer);
    }
    expect(ticks).toBeGreaterThan(0);
  });
});
