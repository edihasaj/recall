import { inArray } from "drizzle-orm";
import { changesAmong, lastChangeOf } from "../capture/outdated.js";
import { isUsersOwn, lastSaidAt } from "../capture/provenance.js";
import type { RecallDb } from "../db/client.js";
import { memoryEmbeddings } from "../db/schema.js";
import { deserializeEmbedding } from "../embeddings/embeddings-store.js";
import { cosineSimilarity } from "../embeddings/embeddings.js";
import { textMatchScore } from "../text/match.js";
import type { EmbeddingConfig, MemoryItem } from "../types.js";

/** Without a vector: the share of words at which two lines are about the same thing. */
const SAME_THING_WORDS = 0.6;

interface LaterWord {
  memory: MemoryItem;
  said_at: number;
  likeness: number;
}

/**
 * An older word of the user never comes alone. What he said later about the same thing
 * comes with it, because he may have changed his mind, and the older one often matches
 * a request better. The nearest one is mostly the change; the last one counts when he
 * changed it more than once. What stands at the end is left out first when not everything
 * fits, so the last one comes first and the older one at the end, also when all of them
 * were selected themselves.
 *
 * With the default model, 64 of 68 changed wishes were at least 0.8 like the wish they
 * changed, and 6 of 180 other lines had a line about something else that near.
 */
export function withLaterWords(
  db: RecallDb,
  selected: readonly MemoryItem[],
  known: readonly MemoryItem[],
  config: EmbeddingConfig | null,
): MemoryItem[] {
  if (!selected.some(isUsersOwn)) return [...selected];
  const vectors = config ? vectorsOf(db, [...selected, ...known]) : new Map<string, Float32Array>();
  const isSelected = new Set(selected.map(({ id }) => id));
  const placed = new Set<string>();
  const laterWords = (memory: MemoryItem): MemoryItem[] => {
    if (!isUsersOwn(memory)) return [];
    const said = lastSaidAt(memory);
    // Whose words they are is the slow question, so it comes last.
    const later: LaterWord[] = known
      .map((other) => ({ memory: other, likeness: likeness(memory, other, vectors, config) }))
      .filter((other) => other.likeness > 0 && isUsersOwn(other.memory))
      .map((other) => ({ ...other, said_at: lastSaidAt(other.memory) }))
      .filter(({ said_at }) => said_at > said);
    if (later.length === 0) return [];
    const nearest = later.reduce((best, next) => (next.likeness > best.likeness ? next : best));
    const last = later.reduce((best, next) => (next.said_at > best.said_at ? next : best));
    return (nearest === last ? [last] : [last, nearest]).map((word) => word.memory);
  };
  const place = (memory: MemoryItem): MemoryItem[] => {
    if (placed.has(memory.id)) return [];
    placed.add(memory.id);
    // One that was selected brings its own later words, one that only comes along does not.
    return [...(isSelected.has(memory.id) ? laterWords(memory).flatMap(place) : []), memory];
  };
  return selected.flatMap(place);
}

/**
 * Those of the lines that he said after one of the older ones, about the same thing. And because he can change his mind
 * more than once, also what takes back one of them, or one that was found.
 */
export function saidAfter(
  db: RecallDb,
  older: readonly MemoryItem[],
  lines: readonly MemoryItem[],
  config: EmbeddingConfig | null,
): Set<string> {
  const vectors = config ? vectorsOf(db, [...older, ...lines]) : new Map<string, Float32Array>();
  const known = older.map((memory) => ({ memory, said_at: lastSaidAt(memory) }));
  const found = lines.filter((line) => {
    const at = lastSaidAt(line);
    return known.some(({ memory, said_at }) => said_at < at
      && (memory.repo === null || line.repo === null || memory.repo === line.repo)
      && likeness(memory, line, vectors, config) > 0);
  });
  const changes = changesAmong(lines);
  const last = [...older, ...found].map((line) => lastChangeOf(line, changes.filter(({ memory }) => line.repo === null || memory.repo === line.repo)));
  return new Set([...found, ...last].flatMap((line) => (line ? [line.id] : [])));
}

/** How alike two lines are, or 0 when they are about different things. */
function likeness(
  one: MemoryItem,
  other: MemoryItem,
  vectors: ReadonlyMap<string, Float32Array>,
  config: EmbeddingConfig | null,
): number {
  const [a, b] = [vectors.get(one.id), vectors.get(other.id)];
  if (config && a && b) {
    const similarity = cosineSimilarity(a, b);
    return similarity >= config.similarity_threshold ? similarity : 0;
  }
  const words = textMatchScore(one.text, other.text).score;
  return words >= SAME_THING_WORDS ? words : 0;
}

function vectorsOf(db: RecallDb, all: readonly MemoryItem[]): Map<string, Float32Array> {
  const rows = db.select({ id: memoryEmbeddings.memory_id, embedding: memoryEmbeddings.embedding })
    .from(memoryEmbeddings).where(inArray(memoryEmbeddings.memory_id, all.map(({ id }) => id))).all();
  return new Map(rows.flatMap(({ id, embedding }) => (embedding ? [[id, deserializeEmbedding(embedding as Buffer)]] : [])));
}
