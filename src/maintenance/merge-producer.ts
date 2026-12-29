import { inArray } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { memories } from "../db/schema.js";
import {
  findStoredNeighbours,
  loadEmbeddingConfigFromEnv,
  loadStoredVectors,
  shouldEmbedMemory,
} from "../embeddings/embeddings.js";
import { isUmpSourceCaptureContext } from "../capture/provenance.js";
import { mergeConflict } from "../capture/merge-guard.js";
import { insertTaskIdempotent } from "./task-queue.js";
import type { EnqueueConfig } from "./task-queue.js";
import type { MemoryItem } from "../types.js";

type SeedRow = typeof memories.$inferSelect;

function kindGroup(type: SeedRow["type"]): string {
  if (type === "review_pattern") return "review_pattern";
  if (type === "command") return "command";
  return "other";
}

export async function produceMergeDuplicateTasks(
  db: RecallDb,
  config: Pick<EnqueueConfig, "merge_similarity_threshold">,
): Promise<number> {
  const embeddingConfig = loadEmbeddingConfigFromEnv();
  if (!embeddingConfig) return 0;

  // Seed from both active and candidate memories. The original implementation
  // only seeded from active rows, which meant N-way candidate clusters
  // accumulated forever and the merger never had a chance to collapse them
  // before promotion.
  const seedMemories = db.select().from(memories)
    .where(inArray(memories.status, ["active", "candidate"]))
    .all()
    .filter((row) => !isUmpSourceCaptureContext(row.capture_context))
    .filter((row) => row.scope !== "session")
    .filter((row) => shouldEmbedMemory(row))
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));

  const vectors = loadStoredVectors(db, seedMemories, embeddingConfig);
  const byId = new Map(seedMemories.map((row) => [row.id, row]));

  // Compare only within one group: same repo (none is a group of its own),
  // and review patterns and commands alone, all other types together.
  const groups = new Map<string, SeedRow[]>();
  for (const row of seedMemories) {
    const key = `${row.repo ?? ""}\0${kindGroup(row.type)}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }

  const neighboursById = new Map<string, Array<{ id: string; similarity: number }>>();
  for (const group of groups.values()) {
    const threshold = group[0]!.type === "command"
      ? Math.min(config.merge_similarity_threshold, 0.85)
      : config.merge_similarity_threshold;
    const found = await findStoredNeighbours(group.map((row) => row.id), vectors, threshold);
    for (const [id, list] of found) neighboursById.set(id, list);
  }

  const visited = new Set<string>();
  let enqueued = 0;

  for (const mem of seedMemories) {
    if (visited.has(mem.id)) continue;
    const peers = (neighboursById.get(mem.id) ?? []).slice(0, 10)
      .map((neighbour) => byId.get(neighbour.id))
      .filter((row): row is SeedRow => Boolean(row) && row!.id !== mem.id)
      // What is plainly different needs no question.
      .filter((row) => !(
        mem.path_scope !== null && row.path_scope !== null && mem.path_scope !== row.path_scope
      ))
      .filter((row) => !mergeConflict(mem as unknown as MemoryItem, row.text));
    if (peers.length === 0) continue;

    // Whoever of them comes first asks for all, and then they count as seen.
    const cluster = [mem.id, ...peers.map((r) => r.id)].sort();
    const candidates = cluster.map((id) => byId.get(id)!).map((row) => ({
      id: row.id,
      text: row.text,
      scope: row.scope,
      path_scope: row.path_scope,
      confidence: row.confidence,
    }));

    const id = insertTaskIdempotent(db, {
      kind: "merge_duplicates",
      // All of them, so that a new one that says the same is a new question. Some may have been kept apart before.
      target: cluster.join(","),
      repo: mem.repo,
      payload: {
        repo: mem.repo,
        type: mem.type,
        candidates,
      },
    });
    if (id) enqueued += 1;
    for (const memberId of cluster) visited.add(memberId);
  }

  return enqueued;
}
