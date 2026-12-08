import { z } from "zod";

// --- Embeddings (Phase 2) ---

export const EmbeddingConfig = z.object({
  provider: z.enum(["nomic", "multilingual-e5", "bge-small-en-v1.5", "all-MiniLM-L6-v2"]).default("nomic"),
  model: z.string().default("nomic-ai/nomic-embed-text-v1.5"),
  dimensions: z.number().default(512),
  version: z.string().default("v1"),
  similarity_threshold: z.number().default(0.8),
});
export type EmbeddingConfig = z.infer<typeof EmbeddingConfig>;

export const HistorySnippetKind = z.enum([
  "session_summary",
  "correction_summary",
  "decision_summary",
  "review_summary",
  "compile_summary",
  "repo_synthesis",
]);
export type HistorySnippetKind = z.infer<typeof HistorySnippetKind>;

export const HistorySnippet = z.object({
  id: z.string().uuid(),
  repo: z.string().nullable(),
  session_id: z.string().nullable(),
  kind: HistorySnippetKind,
  text: z.string(),
  source_activity_ids: z.array(z.string().uuid()),
  created_at: z.string(),
  updated_at: z.string(),
});
export type HistorySnippet = z.infer<typeof HistorySnippet>;
