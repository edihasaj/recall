/**
 * Embedding generation, storage, lifecycle and index rebuild.
 */

import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { memories, memoryEmbeddings } from "../db/schema.js";
import { CONFIDENCE, type EmbeddingConfig } from "../types.js";
import { resolveProvider } from "./providers/index.js";
import {
  rebuildMemoryVecIndex,
  rebuildMemoryVecIndexResponsive,
  removeMemoryVecRow,
  upsertMemoryVecRow,
  verifyMemoryVecIndex,
} from "../vector/sqlite-vec.js";
import {
  rebuildMemoryFtsIndex,
  rebuildMemoryFtsIndexResponsive,
  syncMemoryFtsIndex,
  verifyMemoryFtsIndex,
} from "../vector/sqlite-fts.js";
import { retrievalText } from "../models/retrieval-text.js";
import { processInResponsiveBatches } from "./responsive-batches.js";
import { loadEmbeddingConfigFromEnv } from "./embeddings-config.js";
import { generateEmbedding, generateEmbeddings } from "./embeddings-generate.js";

type MemoryRow = typeof memories.$inferSelect;
type MemoryEmbeddingRow = typeof memoryEmbeddings.$inferSelect;

const pendingEmbeddingJobs = new Set<Promise<void>>();

function getEmbeddingVersion(config: EmbeddingConfig): string {
  return config.version || `${config.provider}:${config.model}:${config.dimensions}`;
}

function hashMemoryText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function shouldEmbedMemory(row: Pick<MemoryRow, "status" | "confidence" | "source">): boolean {
  if (row.status === "transient") return false;
  // Phase D.next: rejected memories that came from a user correction stay
  // embedded so capture can do semantic-paraphrase matching against the
  // rejection corpus. Other rejected memories (e.g. from cleanup
  // dedupe-merge) don't need embeddings — there's no value in matching
  // against superseded duplicates.
  if (row.status === "rejected") {
    return row.source === "user_correction" || row.source === "user_reported_review";
  }
  return row.confidence >= CONFIDENCE.TRANSIENT_MAX;
}

function serializeEmbedding(embedding: Float32Array): Buffer {
  return Buffer.from(
    embedding.buffer,
    embedding.byteOffset,
    embedding.byteLength,
  );
}

export function deserializeEmbedding(buffer: Buffer): Float32Array {
  return new Float32Array(
    buffer.buffer,
    buffer.byteOffset,
    buffer.byteLength / Float32Array.BYTES_PER_ELEMENT,
  );
}

export function rowNeedsEmbeddingRefresh(
  row: Pick<MemoryRow, "text" | "note">,
  existing: Pick<MemoryEmbeddingRow,
    "model" | "embedding_dimensions" | "index_dimensions" | "version" | "content_hash"
  > | undefined,
  config: EmbeddingConfig,
): boolean {
  const metadata = resolveProvider(config).metadata();
  if (!existing) return true;
  return (
    existing.model !== config.model ||
    existing.embedding_dimensions !== metadata.canonical_dimensions ||
    existing.index_dimensions !== metadata.index_dimensions ||
    existing.version !== getEmbeddingVersion(config) ||
    existing.content_hash !== hashMemoryText(retrievalText(row))
  );
}

export function projectEmbeddingToIndex(
  embedding: Float32Array,
  indexDimensions: number,
): Float32Array {
  if (embedding.length === indexDimensions) {
    return embedding;
  }
  if (embedding.length < indexDimensions) {
    throw new Error(`Embedding width ${embedding.length} is smaller than index width ${indexDimensions}.`);
  }

  const sliced = embedding.slice(0, indexDimensions);
  let norm = 0;
  for (const value of sliced) norm += value * value;
  const scale = Math.sqrt(norm) || 1;
  for (let i = 0; i < sliced.length; i++) {
    sliced[i] /= scale;
  }
  return sliced;
}

// --- Storage ---

export function storeEmbedding(
  db: RecallDb,
  memoryId: string,
  text: string,
  embedding: Float32Array,
  config: EmbeddingConfig,
) {
  const now = new Date().toISOString();
  const metadata = resolveProvider(config).metadata();
  const payload = {
    memory_id: memoryId,
    model: config.model,
    embedding_dimensions: metadata.canonical_dimensions,
    index_dimensions: metadata.index_dimensions,
    version: getEmbeddingVersion(config),
    content_hash: hashMemoryText(text),
    updated_at: now,
    embedding: serializeEmbedding(embedding),
  };

  db.insert(memoryEmbeddings)
    .values(payload)
    .onConflictDoUpdate({
      target: memoryEmbeddings.memory_id,
      set: {
        model: payload.model,
        embedding_dimensions: payload.embedding_dimensions,
        index_dimensions: payload.index_dimensions,
        version: payload.version,
        content_hash: payload.content_hash,
        updated_at: payload.updated_at,
        embedding: payload.embedding,
      },
    })
    .run();
}

export function removeStoredEmbedding(
  db: RecallDb,
  memoryId: string,
): boolean {
  const result = db.delete(memoryEmbeddings)
    .where(eq(memoryEmbeddings.memory_id, memoryId))
    .run();
  return result.changes > 0;
}

export function loadEmbedding(
  db: RecallDb,
  memoryId: string,
): Float32Array | null {
  const row = db
    .select({ embedding: memoryEmbeddings.embedding })
    .from(memoryEmbeddings)
    .where(eq(memoryEmbeddings.memory_id, memoryId))
    .get();

  if (!row?.embedding) return null;
  return deserializeEmbedding(row.embedding as Buffer);
}

// --- Lifecycle ---

export async function syncMemoryEmbedding(
  db: RecallDb,
  memoryId: string,
  config: EmbeddingConfig,
): Promise<"stored" | "updated" | "removed" | "skipped"> {
  const memory = db
    .select()
    .from(memories)
    .where(eq(memories.id, memoryId))
    .get();

  if (!memory || !shouldEmbedMemory(memory)) {
    removeStoredEmbedding(db, memoryId);
    removeMemoryVecRow(db, memoryId, config);
    return "removed";
  }

  const existing = db
    .select()
    .from(memoryEmbeddings)
    .where(eq(memoryEmbeddings.memory_id, memoryId))
    .get();

  if (!rowNeedsEmbeddingRefresh(memory, existing, config)) {
    if (existing) {
      upsertMemoryVecRow(db, memory, existing);
    }
    return "skipped";
  }

  const embedding = await generateEmbedding(retrievalText(memory), config, "document");

  // Embedding generation is async; the parent memory may have been deleted
  // (e.g. test cleanup, hard-delete of a candidate) while we awaited. Skip the
  // insert in that case rather than tripping the FK on memory_embeddings.
  const stillExists = db
    .select({ id: memories.id })
    .from(memories)
    .where(eq(memories.id, memoryId))
    .get();
  if (!stillExists) {
    removeStoredEmbedding(db, memoryId);
    removeMemoryVecRow(db, memoryId, config);
    return "removed";
  }

  storeEmbedding(db, memory.id, retrievalText(memory), embedding, config);
  const refreshed = db
    .select()
    .from(memoryEmbeddings)
    .where(eq(memoryEmbeddings.memory_id, memory.id))
    .get();
  if (!refreshed) {
    throw new Error(`Failed to reload embedding row for ${memory.id}`);
  }
  upsertMemoryVecRow(db, memory, refreshed);
  return existing ? "updated" : "stored";
}

export function queueMemoryEmbeddingSync(
  db: RecallDb,
  memoryId: string,
  config: EmbeddingConfig | null = loadEmbeddingConfigFromEnv(),
): Promise<void> | null {
  syncMemoryFtsIndex(db, memoryId);

  if (!config) return null;

  const job = syncMemoryEmbedding(db, memoryId, config)
    .then(() => undefined)
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[recall] embedding sync failed:", {
        memory_id: memoryId.slice(0, 8),
        error: message,
      });
    })
    .finally(() => {
      pendingEmbeddingJobs.delete(job);
    });

  pendingEmbeddingJobs.add(job);
  return job;
}

export async function flushEmbeddingJobs() {
  if (pendingEmbeddingJobs.size === 0) return;
  await Promise.allSettled([...pendingEmbeddingJobs]);
}

export async function bootstrapEmbeddings(
  db: RecallDb,
  config: EmbeddingConfig,
  options: { repo?: string } = {},
): Promise<number> {
  const rows = db.select().from(memories).all();
  const existingRows = db.select().from(memoryEmbeddings).all();
  const existingById = new Map(existingRows.map((row) => [row.memory_id, row]));

  const eligible = rows.filter((row) => {
    if (options.repo && row.repo !== options.repo) return false;
    return shouldEmbedMemory(row);
  });

  const pending = eligible.filter((row) => rowNeedsEmbeddingRefresh(row, existingById.get(row.id), config));

  for (const row of rows) {
    if (options.repo && row.repo !== options.repo) continue;
    if (!shouldEmbedMemory(row)) {
      removeStoredEmbedding(db, row.id);
      removeMemoryVecRow(db, row.id, config);
    }
  }

  let total = 0;
  await processInResponsiveBatches(pending, async (batch) => {
    const embeddings = await generateEmbeddings(
      batch.map((row) => retrievalText(row)),
      config,
      "document",
    );

    for (let j = 0; j < batch.length; j++) {
      storeEmbedding(db, batch[j].id, retrievalText(batch[j]), embeddings[j], config);
      total++;
    }
  });

  await rebuildMemoryFtsIndexResponsive(db, options);
  await rebuildMemoryVecIndexResponsive(db, config, options);
  return total;
}

export function verifyEmbeddings(
  db: RecallDb,
  config: EmbeddingConfig,
  options: { repo?: string } = {},
) {
  const rows = db.select({
    id: memories.id,
    repo: memories.repo,
    text: memories.text,
    note: memories.note,
    status: memories.status,
    confidence: memories.confidence,
    source: memories.source,
  }).from(memories).all();
  const embeddingRows = db.select({
    memory_id: memoryEmbeddings.memory_id,
    model: memoryEmbeddings.model,
    embedding_dimensions: memoryEmbeddings.embedding_dimensions,
    index_dimensions: memoryEmbeddings.index_dimensions,
    version: memoryEmbeddings.version,
    content_hash: memoryEmbeddings.content_hash,
  }).from(memoryEmbeddings).all();
  const embeddingById = new Map(embeddingRows.map((row) => [row.memory_id, row]));

  let eligible = 0;
  let stale = 0;
  for (const row of rows) {
    if (options.repo && row.repo !== options.repo) continue;
    if (!shouldEmbedMemory(row)) continue;
    eligible++;

    if (rowNeedsEmbeddingRefresh(row, embeddingById.get(row.id), config)) {
      stale++;
    }
  }

  const vec = verifyMemoryVecIndex(db, options);
  const fts = verifyMemoryFtsIndex(db, options);
  return {
    eligible,
    stored: embeddingRows.filter((row) => {
      if (!options.repo) return true;
      const memory = rows.find((item) => item.id === row.memory_id);
      return memory?.repo === options.repo;
    }).length,
    stale,
    indexed: vec.indexed,
    index_drift: vec.drift,
    lexical_indexed: fts.indexed,
    lexical_drift: fts.drift,
  };
}

export function rebuildEmbeddingIndex(
  db: RecallDb,
  config: EmbeddingConfig | null,
  options: { repo?: string } = {},
) {
  const lexicalRows = rebuildMemoryFtsIndex(db, options);
  const vectorRows = config
    ? rebuildMemoryVecIndex(db, config, options)
    : 0;
  return {
    vector_rows: vectorRows,
    lexical_rows: lexicalRows,
  };
}

export async function rebuildEmbeddingIndexResponsive(
  db: RecallDb,
  config: EmbeddingConfig | null,
  options: { repo?: string } = {},
) {
  const lexicalRows = await rebuildMemoryFtsIndexResponsive(db, options);
  const vectorRows = config
    ? await rebuildMemoryVecIndexResponsive(db, config, options)
    : 0;
  return { vector_rows: vectorRows, lexical_rows: lexicalRows };
}
