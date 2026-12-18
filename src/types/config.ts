import { z } from "zod";
import { SyncConfig } from "./sync.js";
import { EmbeddingConfig } from "./embedding.js";

// --- Recall config (Phase 2) ---

export const RecallConfig = z.object({
  sync: SyncConfig.optional(),
  embeddings: EmbeddingConfig.optional(),
});
export type RecallConfig = z.infer<typeof RecallConfig>;
