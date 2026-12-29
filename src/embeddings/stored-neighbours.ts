import type { RecallDb } from "../db/client.js";
import { memoryEmbeddings } from "../db/schema.js";
import type { EmbeddingConfig } from "../types.js";
import { deserializeEmbedding, rowNeedsEmbeddingRefresh } from "./embeddings-store.js";

export interface StoredNeighbour {
  id: string;
  similarity: number;
}

/**
 * Stored vectors for the given rows, each brought to length 1 so a
 * comparison is only a sum of products. Rows without a vector and rows
 * whose vector is stale are left out.
 */
export function loadStoredVectors(
  db: RecallDb,
  rows: ReadonlyArray<{ id: string; text: string; note?: string | null }>,
  config: EmbeddingConfig,
): Map<string, Float32Array> {
  const byId = new Map(
    db.select().from(memoryEmbeddings).all().map((row) => [row.memory_id, row]),
  );
  const vectors = new Map<string, Float32Array>();
  for (const row of rows) {
    const existing = byId.get(row.id);
    if (!existing?.embedding) continue;
    if (rowNeedsEmbeddingRefresh(row, existing, config)) continue;
    const vector = deserializeEmbedding(existing.embedding as Buffer);
    let norm = 0;
    for (const value of vector) norm += value * value;
    norm = Math.sqrt(norm);
    if (norm === 0) continue;
    const unit = new Float32Array(vector.length);
    for (let i = 0; i < vector.length; i++) unit[i] = vector[i] / norm;
    vectors.set(row.id, unit);
  }
  return vectors;
}

/**
 * For each id, the other ids at or above the threshold, most similar
 * first. Each pair is compared once. Yields to the event loop after an
 * entry when more than 20 ms have passed since the last yield, because
 * this runs inside the daemon.
 */
export async function findStoredNeighbours(
  ids: readonly string[],
  vectors: ReadonlyMap<string, Float32Array>,
  threshold: number,
): Promise<Map<string, StoredNeighbour[]>> {
  const result = new Map<string, StoredNeighbour[]>();
  for (const id of ids) result.set(id, []);
  let lastYield = Date.now();
  for (let i = 0; i < ids.length; i++) {
    const a = vectors.get(ids[i]!);
    if (a) {
      for (let j = i + 1; j < ids.length; j++) {
        const b = vectors.get(ids[j]!);
        if (!b || b.length !== a.length) continue;
        let dot = 0;
        for (let k = 0; k < a.length; k++) dot += a[k] * b[k];
        if (dot >= threshold) {
          result.get(ids[i]!)!.push({ id: ids[j]!, similarity: dot });
          result.get(ids[j]!)!.push({ id: ids[i]!, similarity: dot });
        }
      }
    }
    if (Date.now() - lastYield > 20) {
      lastYield = Date.now();
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  for (const list of result.values()) list.sort((x, y) => y.similarity - x.similarity);
  return result;
}
