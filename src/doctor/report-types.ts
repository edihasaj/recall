import type { getEmbeddingModelInfo } from "../embeddings/embeddings.js";
import type { ReliabilityVerdict } from "../reliability/verdict.js";
import type { AppRegistrationReport } from "./app-registrations.js";
import type { AgentDoctorEntry } from "./report-agents.js";

export interface UpgradeSignal {
  available: boolean;
  reasons: string[];
}

export interface CleanupHealth {
  last_run_id: string | null;
  last_run_at: string | null;
  last_run_actions: Record<string, number>;
  total_runs: number;
  pending_candidate_corrections: number;
  followed_rate_resolved: number | null;
  resolved_injections: number;
  total_injections: number;
}

export interface DispatcherHealth {
  providers_configured: string[];
  selected_provider?: string | null;
  own_issue?: string | null;
  own_server?: "ok" | "answered" | "refused" | "unreachable" | null;
  pending_tasks: Record<string, number>;
  last_dispatch_at: string | null;
  last_dispatch_outcome: "ok" | "error" | null;
  /** How the program of the user that checks the lines did last. */
  last_check?: { at: string; error: string | null } | null;
}

export interface DoctorReport {
  db_path: string;
  db_user_version: number;
  db_target_version: number;
  embeddings: ReturnType<typeof getEmbeddingModelInfo>;
  launchd: {
    installed: boolean;
    loaded: boolean;
    state?: string;
  } | null;
  systemd: {
    installed: boolean;
    loaded: boolean;
    state?: string;
  } | null;
  agents: AgentDoctorEntry[];
  upgrade: UpgradeSignal;
  cleanup: CleanupHealth | null;
  dispatcher: DispatcherHealth | null;
  app_registrations: AppRegistrationReport;
  /** Daily verdict persisted by the daemon; null when none exists yet. */
  reliability_verdict?: ReliabilityVerdict | null;
}
