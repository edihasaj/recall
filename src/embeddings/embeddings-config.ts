/**
 * Embedding configuration and provider readiness.
 */

import { getLoadablePath } from "../vector/native-extension.js";
import type { EmbeddingConfig } from "../types.js";
import { formatBytes, getDirectorySizeCached, getEmbeddingCachePath } from "./cache.js";
import { resolveProvider } from "./providers/index.js";

const EMBEDDING_DEFAULTS = {
  nomic: {
    model: "nomic-ai/nomic-embed-text-v1.5",
    dimensions: 512,
  },
  "multilingual-e5": {
    model: "Xenova/multilingual-e5-small",
    dimensions: 384,
  },
  "bge-small-en-v1.5": {
    model: "Xenova/bge-small-en-v1.5",
    dimensions: 384,
  },
  "all-MiniLM-L6-v2": {
    model: "Xenova/all-MiniLM-L6-v2",
    dimensions: 384,
  },
} as const;

// --- Config ---

export function loadEmbeddingConfigFromEnv(): EmbeddingConfig | null {
  if (getEmbeddingUnavailableReason()) return null;
  const requested = process.env.RECALL_EMBEDDING_PROVIDER;
  const provider: EmbeddingConfig["provider"] = requested === "multilingual-e5"
    ? "multilingual-e5"
    : requested === "bge-small-en-v1.5"
    ? "bge-small-en-v1.5"
    : requested === "all-MiniLM-L6-v2"
    ? "all-MiniLM-L6-v2"
    : "nomic";
  const defaults = EMBEDDING_DEFAULTS[provider];
  return {
    provider,
    model: process.env.RECALL_EMBEDDING_MODEL ?? defaults.model,
    dimensions: parseInt(process.env.RECALL_EMBEDDING_DIMS ?? `${defaults.dimensions}`, 10),
    version: process.env.RECALL_EMBEDDING_VERSION ?? "v1",
    similarity_threshold: parseFloat(process.env.RECALL_SIMILARITY_THRESHOLD ?? "0.8"),
  };
}

export function getEmbeddingUnavailableReason(): string | null {
  if (process.env.RECALL_EMBEDDINGS_DISABLED === "true") return "Disabled by configuration";
  try {
    getLoadablePath();
    return null;
  } catch (error) {
    return `Native vector extension unavailable; lexical retrieval remains enabled: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export function getEmbeddingModelInfo(
  config: EmbeddingConfig | null = loadEmbeddingConfigFromEnv(),
): {
  provider: EmbeddingConfig["provider"];
  model: string;
  dimensions: number;
  canonical_dimensions: number;
  index_dimensions: number;
  version: string;
  task_prefix?: string;
  estimated_size_mb?: number;
  cache_path: string;
  cached: boolean;
  size_bytes: number;
  size_label: string;
} | null {
  if (!config) return null;

  const provider = resolveProvider(config);
  const metadata = provider.metadata();
  const cachePath = getEmbeddingCachePath({
    provider: config.provider,
    model: metadata.model,
  });
  const sizeBytes = getDirectorySizeCached(cachePath);

  return {
    provider: config.provider,
    model: metadata.model,
    dimensions: metadata.dimensions,
    canonical_dimensions: metadata.canonical_dimensions,
    index_dimensions: metadata.index_dimensions,
    version: metadata.version,
    task_prefix: metadata.task_prefix,
    estimated_size_mb: metadata.estimated_size_mb,
    cache_path: cachePath,
    cached: sizeBytes > 0,
    size_bytes: sizeBytes,
    size_label: formatBytes(sizeBytes),
  };
}

export async function ensureEmbeddingProviderReady(
  config: EmbeddingConfig | null = loadEmbeddingConfigFromEnv(),
) {
  if (!config) return null;

  const provider = resolveProvider(config);
  if (provider.prepare) {
    await provider.prepare();
  } else {
    await provider.embed("recall provider warmup", "document");
  }

  return getEmbeddingModelInfo(config);
}

