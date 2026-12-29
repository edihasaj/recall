/**
 * Local embedding lifecycle.
 * Canonical embedding rows live in SQLite; derived vec + FTS indexes sit on top.
 *
 * This module is a facade; the implementation is split across embedding-* modules.
 */

export {
  loadEmbeddingConfigFromEnv,
  getEmbeddingUnavailableReason,
  getEmbeddingModelInfo,
  ensureEmbeddingProviderReady,
} from "./embeddings-config.js";

export { generateEmbedding, generateEmbeddings } from "./embeddings-generate.js";

export {
  shouldEmbedMemory,
  projectEmbeddingToIndex,
  storeEmbedding,
  removeStoredEmbedding,
  loadEmbedding,
  syncMemoryEmbedding,
  queueMemoryEmbeddingSync,
  flushEmbeddingJobs,
  bootstrapEmbeddings,
  verifyEmbeddings,
  rebuildEmbeddingIndex,
  rebuildEmbeddingIndexResponsive,
} from "./embeddings-store.js";

export { loadStoredVectors, findStoredNeighbours } from "./stored-neighbours.js";
export type { StoredNeighbour } from "./stored-neighbours.js";

export {
  hybridSearch,
  cosineSimilarity,
  semanticSearch,
  findSemanticDuplicates,
  findSimilarRejectedExemplar,
} from "./embeddings-search.js";
