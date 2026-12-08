import { z } from "zod";

// --- Evaluation (Phase 2) ---

export const EvalSession = z.object({
  id: z.string().uuid(),
  repo: z.string(),
  started_at: z.string(),
  ended_at: z.string().nullable(),
  memories_injected: z.number(),
  memories_followed: z.number(),
  memories_overridden: z.number(),
  user_corrections: z.number(),
  test_passes: z.number(),
  test_failures: z.number(),
});
export type EvalSession = z.infer<typeof EvalSession>;

export const MaintenanceEvalMetrics = z.object({
  total_completed: z.number(),
  total_abandoned: z.number(),
  abandon_rate: z.number(),
  mean_completion_ms: z.number().nullable(),
  completed_by_kind: z.record(z.string(), z.number()),
  merge_precision: z.number().nullable(),
  merge_rollbacks: z.number(),
});
export type MaintenanceEvalMetrics = z.infer<typeof MaintenanceEvalMetrics>;

export const EvalMetrics = z.object({
  total_sessions: z.number(),
  injection_rate: z.number(),
  follow_rate: z.number(),
  override_rate: z.number(),
  correction_frequency: z.number(),
  avg_confidence_at_injection: z.number(),
  memory_effectiveness: z.number(),
  maintenance: MaintenanceEvalMetrics.optional(),
});
export type EvalMetrics = z.infer<typeof EvalMetrics>;

export const RetrievalEvalCase = z.object({
  name: z.string(),
  repo: z.string(),
  path: z.string().optional(),
  query_text: z.string().default(""),
  include_candidates: z.boolean().default(false),
  confidence_threshold: z.number().optional(),
  max_lines: z.number().optional(),
  max_commands: z.number().optional(),
  max_gotchas: z.number().optional(),
  token_budget: z.number().optional(),
  expected_all_texts: z.array(z.string()).default([]),
  expected_any_texts: z.array(z.string()).default([]),
  forbidden_texts: z.array(z.string()).default([]),
  min_included: z.number().int().nonnegative().optional(),
  max_included: z.number().int().nonnegative().optional(),
});
export type RetrievalEvalCase = z.infer<typeof RetrievalEvalCase>;

export const RetrievalEvalFile = z.object({
  cases: z.array(RetrievalEvalCase),
});
export type RetrievalEvalFile = z.infer<typeof RetrievalEvalFile>;

// --- Implicit feedback (Phase 2) ---

export const ImplicitSignal = z.object({
  id: z.string().uuid(),
  memory_id: z.string().uuid(),
  session_id: z.string(),
  signal_type: z.enum([
    "test_pass",
    "test_fail",
    "file_unchanged",
    "file_rewritten",
    "task_accepted",
    "task_rejected",
  ]),
  timestamp: z.string(),
  context: z.string().optional(),
});
export type ImplicitSignal = z.infer<typeof ImplicitSignal>;
