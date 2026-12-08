import type { CompilerConfig, EmbeddingConfig } from "../types.js";

export interface CompileRequest {
  repo: string;
  path?: string;
  query_text?: string;
  session_id?: string;
  config?: Partial<CompilerConfig>;
  embedding_config?: EmbeddingConfig | null;
}

export interface CompiledContext {
  text: string;
  memories_included: string[];
  memories_dropped: string[];
  history_included: string[];
  /** Retrieved history that could not fit a complete source passage. */
  history_omitted?: string[];
  token_estimate: number;
  /** Optional remote evidence diagnostics, never local injection-ledger IDs. */
  cloud_enrichment?: {
    status: "ok" | "pending" | "timeout" | "unavailable" | "busy";
    added: number;
    elapsed_ms: number;
  };
  /**
   * The confidence gate actually applied. Callers cannot infer this: with no
   * explicit override it comes from the repo quality profile and rises as a
   * repo matures, so an empty result is otherwise indistinguishable from an
   * empty repo.
   */
  confidence_threshold?: number;
  /**
   * Memories that cleared every other gate and failed only on confidence,
   * within NEAR_MISS_BAND of the threshold. A rule sitting 0.01 under the bar
   * is the single most misleading way for a query to return nothing.
   */
  near_misses?: NearMissMemory[];
}

export interface NearMissMemory {
  id: string;
  confidence: number;
  text: string;
}

