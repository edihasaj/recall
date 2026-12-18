import { z } from "zod";

// --- Health scoring (Phase 3) ---

export const HealthScore = z.object({
  memory_id: z.string().uuid(),
  score: z.number().min(0).max(1),
  confidence_component: z.number(),
  freshness_component: z.number(),
  follow_rate_component: z.number(),
  signal_ratio_component: z.number(),
  computed_at: z.string(),
});
export type HealthScore = z.infer<typeof HealthScore>;

// --- Contradiction (Phase 3) ---

export const Contradiction = z.object({
  id: z.string().uuid(),
  memory_a_id: z.string().uuid(),
  memory_b_id: z.string().uuid(),
  contradiction_type: z.enum([
    "direct_negation",
    "conflicting_rules",
    "scope_overlap",
    "superseded",
  ]),
  severity: z.enum(["low", "medium", "high"]),
  description: z.string(),
  resolved: z.boolean(),
  resolution: z.string().nullable(),
  detected_at: z.string(),
  resolved_at: z.string().nullable(),
});
export type Contradiction = z.infer<typeof Contradiction>;

// --- Pruning config (Phase 3) ---

export const PruneConfig = z.object({
  repo: z.string().optional(),
  candidate_unconfirmed_days: z.number().default(30),
  /** Unconfirmed, unrepeated candidates leave automatic injection after this age. 0 disables. */
  candidate_max_age_days: z.number().default(60),
  stale_days: z.number().default(90),
  rejected_retention_days: z.number().default(30),
  transient_retention_days: z.number().default(7),
  min_health_score: z.number().default(0.2),
  dry_run: z.boolean().default(false),
});
export type PruneConfig = z.infer<typeof PruneConfig>;
