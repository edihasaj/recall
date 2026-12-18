import type { RejectAgentAuthoredPlan } from "./agent-authored.js";
import type { PromoteRepeatPlan } from "./promote.js";
import type { QuarantineNonDurablePlan } from "./provenance.js";

export const DEFAULT_ACTOR = "maintenance:cleanup";

export interface CleanupOptions {
  dryRun: boolean;
  /** When set, only this action runs. */
  only?: CleanupActionKind;
}

export type CleanupActionKind =
  | "dedupe_exact_merge"
  | "reject_fragment_candidate"
  | "promote_repeat_correction"
  | "suppress_unproductive_command"
  | "globalize_cross_repo"
  | "reject_test_fixture_repo"
  | "reject_invalid_scope"
  | "reject_generic_scanned_tooling"
  | "reject_agent_authored"
  | "quarantine_non_durable";

export interface DedupeExactPlan {
  kind: "dedupe_exact_merge";
  winner_id: string;
  winner_text: string;
  loser_ids: string[];
  scope_key: string;
  total_injection_count: number;
}

export interface RejectFragmentPlan {
  kind: "reject_fragment_candidate";
  memory_id: string;
  text: string;
  reasons: string[];
}

export interface SuppressCommandPlan {
  kind: "suppress_unproductive_command";
  memory_id: string;
  text: string;
  injection_count: number;
  followed_count: number;
}

export interface GlobalizeCrossRepoPlan {
  kind: "globalize_cross_repo";
  winner_id: string;
  winner_text: string;
  loser_ids: string[];
  repos: string[];
  total_injection_count: number;
}

export interface RejectTestFixtureRepoPlan {
  kind: "reject_test_fixture_repo";
  memory_id: string;
  repo: string;
  text: string;
}

export interface RejectInvalidScopePlan {
  kind: "reject_invalid_scope";
  memory_id: string;
  scope: string;
  repo: string | null;
  path_scope: string | null;
  text: string;
  reasons: string[];
}

export interface RejectGenericScannedToolingPlan {
  kind: "reject_generic_scanned_tooling";
  memory_id: string;
  text: string;
  source: string;
  memory_type: string;
}

export type CleanupPlanItem =
  | DedupeExactPlan
  | RejectFragmentPlan
  | PromoteRepeatPlan
  | SuppressCommandPlan
  | GlobalizeCrossRepoPlan
  | RejectTestFixtureRepoPlan
  | RejectInvalidScopePlan
  | RejectGenericScannedToolingPlan
  | RejectAgentAuthoredPlan
  | QuarantineNonDurablePlan;

export interface CleanupReport {
  run_id: string;
  dry_run: boolean;
  started_at: string;
  finished_at: string;
  counts: {
    dedupe_clusters: number;
    dedupe_losers: number;
    fragment_rejections: number;
    repeat_promotions: number;
    command_suppressions: number;
    globalizations: number;
    globalize_losers: number;
    test_fixture_rejections: number;
    invalid_scope_rejections: number;
    generic_scanned_tooling_rejections: number;
    agent_authored_rejections: number;
    non_durable_quarantines: number;
    e2e_artifact_rejections: number;
  };
  plan: CleanupPlanItem[];
}

export interface RevertReport {
  run_id: string;
  reverted: number;
  skipped: number;
  reasons: Record<string, number>;
}

export interface CleanupRunSummary {
  run_id: string;
  started_at: string;
  finished_at: string;
  total: number;
  by_action: Record<string, number>;
  reverted: number;
}
