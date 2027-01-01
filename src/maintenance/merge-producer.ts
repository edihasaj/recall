import { inArray } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { memories } from "../db/schema.js";
import {
  findStoredNeighbours,
  loadEmbeddingConfigFromEnv,
  loadStoredVectors,
} from "../embeddings/embeddings.js";
import { isUmpSourceCaptureContext } from "../capture/provenance.js";
import { isFinishedWorkCaptureContext } from "../models/finished-work.js";
import { mergeConflict } from "../capture/merge-guard.js";
import { insertTaskIdempotent } from "./task-queue.js";
import type { EnqueueConfig } from "./task-queue.js";
import type { MemoryItem } from "../types.js";

type SeedRow = typeof memories.$inferSelect;

/** The one that asks and nine others. */
const MOST_OTHERS = 9;

/**
 * Asks a model which of the memories that look alike say the same. The stored vectors are compared with each other: a
 * text made into a query of its own is less like the stored one than two sentences that say the same are to each other.
 */
export async function produceMergeDuplicateTasks(
  db: RecallDb,
  config: Pick<EnqueueConfig, "merge_similarity_threshold">,
): Promise<number> {
  const embeddingConfig = loadEmbeddingConfigFromEnv();
  if (!embeddingConfig) return 0;

  const rows = db.select().from(memories)
    .where(inArray(memories.status, ["active", "candidate"]))
    .all()
    // A UMP source record is a protocol assertion whose duplicates are intentional: the same text with another time.
    .filter((row) => !isUmpSourceCaptureContext(row.capture_context) && !isFinishedWorkCaptureContext(row.capture_context) && row.scope !== "session")
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const vectors = loadStoredVectors(db, rows, embeddingConfig);

  let enqueued = 0;
  for (const group of groupsOf(rows)) {
    // Commands often differ only in punctuation: "test: vitest run" and "test: `vitest run`".
    const threshold = group[0]!.type === "command" ? Math.min(config.merge_similarity_threshold, 0.85) : config.merge_similarity_threshold;
    const neighbours = await findStoredNeighbours(group.map(({ id }) => id), vectors, threshold);
    const byId = new Map(group.map((row) => [row.id, row]));
    const seen = new Set<string>();
    for (const row of group) {
      if (seen.has(row.id)) continue;
      const others = neighbours.get(row.id)!.map(({ id }) => byId.get(id)!).filter((other) => maySayTheSame(row, other)).slice(0, MOST_OTHERS);
      if (others.length === 0) continue;
      // Whoever of them comes first asks for all, and then they count as seen.
      const cluster = [row, ...others].sort((a, b) => a.id.localeCompare(b.id));
      for (const { id } of cluster) seen.add(id);
      if (enqueueMerge(db, row, cluster)) enqueued += 1;
    }
  }
  return enqueued;
}

/** What is compared with each other: the same repo, or none. A model calls one sentence a rule today and a decision tomorrow. */
function groupsOf(rows: readonly SeedRow[]): SeedRow[][] {
  const groups = new Map<string, SeedRow[]>();
  for (const row of rows) {
    const kind = row.type === "review_pattern" || row.type === "command" ? row.type : "other";
    const key = JSON.stringify([row.repo, kind]);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()];
}

/** What is plainly different, or holds for another place, needs no question. */
function maySayTheSame(row: SeedRow, other: SeedRow): boolean {
  return (row.path_scope === null || other.path_scope === null || row.path_scope === other.path_scope)
    && !mergeConflict(row as unknown as MemoryItem, other.text);
}

function enqueueMerge(db: RecallDb, asks: SeedRow, cluster: readonly SeedRow[]): boolean {
  return insertTaskIdempotent(db, {
    kind: "merge_duplicates",
    // All of them, so that a new one that says the same is a new question. Some may have been kept apart before.
    target: cluster.map(({ id }) => id).join(","),
    repo: asks.repo,
    payload: {
      repo: asks.repo,
      type: asks.type,
      candidates: cluster.map(({ id, text, scope, path_scope, confidence }) => ({ id, text, scope, path_scope, confidence })),
    },
  }) !== null;
}
