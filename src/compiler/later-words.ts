import { isUsersOwn, lastSaidAt } from "../capture/provenance.js";
import type { RecallDb } from "../db/client.js";
import { cosineSimilarity, loadEmbedding } from "../embeddings/embeddings.js";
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
 * changed it more than once. They stand before the older one, so that this one is left
 * out first when not everything fits.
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
  const own = known.filter(isUsersOwn).map((memory) => ({ memory, said_at: lastSaidAt(memory) }));
  const taken = new Set(selected.map(({ id }) => id));
  return selected.flatMap((memory) => {
    if (!isUsersOwn(memory)) return [memory];
    const said = lastSaidAt(memory);
    const likenessTo = likenessOf(db, memory, config);
    const later: LaterWord[] = own
      .filter((other) => other.said_at > said && !taken.has(other.memory.id))
      .map((other) => ({ ...other, likeness: likenessTo(other.memory) }))
      .filter(({ likeness }) => likeness > 0);
    if (later.length === 0) return [memory];
    const nearest = later.reduce((best, next) => (next.likeness > best.likeness ? next : best));
    const last = later.reduce((best, next) => (next.said_at > best.said_at ? next : best));
    const words = nearest === last ? [nearest] : [nearest, last];
    for (const word of words) taken.add(word.memory.id);
    return [...words.map((word) => word.memory), memory];
  });
}

/** How alike another line is, or 0 when it is about something else. */
function likenessOf(db: RecallDb, memory: MemoryItem, config: EmbeddingConfig | null): (other: MemoryItem) => number {
  const vector = config ? loadEmbedding(db, memory.id) : null;
  return (other) => {
    const others = config && vector ? loadEmbedding(db, other.id) : null;
    const similarity = vector && others ? cosineSimilarity(vector, others) : 0;
    if (config && similarity >= config.similarity_threshold) return similarity;
    const words = textMatchScore(memory.text, other.text).score;
    return words >= SAME_THING_WORDS ? words : 0;
  };
}
