/**
 * Embedding generation (single and batch).
 */

import type { EmbeddingConfig } from "../types.js";
import { resolveProvider } from "./providers/index.js";
import type { EmbeddingPurpose } from "./providers/types.js";

// --- Embedding generation ---

export async function generateEmbedding(
  text: string,
  config: EmbeddingConfig,
  purpose: EmbeddingPurpose = "document",
): Promise<Float32Array> {
  return resolveProvider(config).embed(text, purpose);
}

// --- Batch embedding ---

export async function generateEmbeddings(
  texts: string[],
  config: EmbeddingConfig,
  purpose: EmbeddingPurpose = "document",
): Promise<Float32Array[]> {
  if (texts.length === 0) return [];
  return resolveProvider(config).embedBatch(texts, purpose);
}

