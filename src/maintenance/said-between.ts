import { and, eq, isNull, ne } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { memories } from "../db/schema.js";
import { loadEmbeddingConfigFromEnv, loadStoredVectors } from "../embeddings/embeddings.js";
import { isUserWritten, isUsersOwn } from "../capture/provenance.js";
import { rowToMemory } from "../models/memory-row.js";
import type { MemoryItem } from "../types.js";

/** Vectors at least this near are about the same thing. They need not say the same. */
const ABOUT_THE_SAME = 0.8;

/**
 * Which of the others have to stay beside the winner, because the user said something else about it in between: "use
 * pnpm", then "use yarn", then pnpm again in other words. As one memory pnpm would stand where it was said first, and
 * yarn would look like the last word.
 */
export function saidOtherwiseBetween(
  db: RecallDb,
  winner: MemoryItem,
  others: readonly MemoryItem[],
  same: readonly MemoryItem[],
): Set<MemoryItem> {
  const config = loadEmbeddingConfigFromEnv();
  if (!config) return new Set();
  const known = new Set(same.map(({ id }) => id));
  const rivals = db.select().from(memories)
    .where(and(ne(memories.status, "rejected"), winner.repo === null ? isNull(memories.repo) : eq(memories.repo, winner.repo)))
    .all().map(rowToMemory)
    .filter((memory) => !known.has(memory.id) && isUsersOwn(memory));

  const vectors = loadStoredVectors(db, [winner, ...others, ...rivals], config);
  const isAboutTheSame = (one: MemoryItem, other: MemoryItem): boolean => {
    const [a, b] = [vectors.get(one.id), vectors.get(other.id)];
    return a !== undefined && b !== undefined && a.reduce((sum, value, at) => sum + value * b[at]!, 0) >= ABOUT_THE_SAME;
  };
  return new Set(others.filter((other) => {
    const times = [...timesOf(winner), ...timesOf(other)];
    const [first, last] = [Math.min(...times), Math.max(...times)];
    return rivals.some((rival) => {
      const lastSaid = Math.max(...timesOf(rival));
      return lastSaid > first && lastSaid < last && (isAboutTheSame(rival, winner) || isAboutTheSame(rival, other));
    });
  }));
}

/** When the user said it. */
function timesOf(memory: MemoryItem): number[] {
  return memory.evidence.filter(isUserWritten).map(({ timestamp }) => Date.parse(timestamp)).filter(Number.isFinite);
}
