import type { EmbeddingConfig } from "../types.js";

export type RetrievalEvalProvider = EmbeddingConfig["provider"] | "current";

export interface RetrievalRunResult {
  included_ids: string[];
  included_texts: string[];
  token_estimate: number;
  passed: boolean;
  expected_all_missing: string[];
  expected_any_hit: boolean;
  forbidden_hits: string[];
  first_expected_rank: number | null;
  count_violation?: string;
}

export interface RetrievalEvalCaseResult {
  name: string;
  baseline: RetrievalRunResult;
  hybrid: RetrievalRunResult;
  improved: boolean;
  regressed: boolean;
}

export interface RetrievalEvalSummary {
  total_cases: number;
  baseline_passed: number;
  hybrid_passed: number;
  improved_cases: number;
  regressed_cases: number;
  baseline_expected_any_hit_rate: number;
  hybrid_expected_any_hit_rate: number;
  baseline_forbidden_hit_rate: number;
  hybrid_forbidden_hit_rate: number;
}

export interface RetrievalEvalReport {
  summary: RetrievalEvalSummary;
  cases: RetrievalEvalCaseResult[];
  provider_reports: RetrievalEvalProviderReport[];
}

export interface ValueRetrievalEvalReport {
  since: string;
  repo: string | null;
  generated_cases: number;
  skipped_events: number;
  source_events: {
    retrieval_miss: number;
    used: number;
  };
  retrieval: RetrievalEvalReport;
}

export interface ValueRetrievalEvalMetrics {
  generated_cases: number;
  skipped_events: number;
  hybrid_passed: number;
  recall_at_k: number;
  mrr: number;
  override_rate: number;
}

export interface RetrievalEvalProviderMetrics {
  recall_at_k: number;
  mrr: number;
  override_rate: number;
}

export interface RetrievalEvalProviderReport {
  provider: RetrievalEvalProvider;
  summary: RetrievalEvalSummary;
  metrics: RetrievalEvalProviderMetrics;
  cases: RetrievalEvalCaseResult[];
}

