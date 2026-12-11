import type { EmbeddingPurpose } from "./providers/types.js";

/** Lightweight, process-local telemetry for benchmarks and diagnostics. */
export type EmbeddingEvent =
  | { type: "dispatch"; purpose: EmbeddingPurpose; count: number }
  | { type: "inference_started"; purpose: EmbeddingPurpose; count: number }
  | { type: "inference_completed"; purpose: EmbeddingPurpose; count: number }
  | { type: "model_load_started" }
  | { type: "model_load_completed" }
  | { type: "retrieval_branch"; branch: "lexicalAccepted" | "semanticFallback" | "empty" | "error" };

export type EmbeddingObserver = (event: EmbeddingEvent) => void;

let observer: EmbeddingObserver | null = null;

/** Install one optional observer. Observer failures never affect retrieval. */
export function setEmbeddingObserver(next: EmbeddingObserver | null): void {
  observer = next;
}

export function observeEmbedding(event: EmbeddingEvent): void {
  try {
    observer?.(event);
  } catch {
    // Telemetry must remain strictly observational.
  }
}
