import { dirname } from "node:path";
import { getDbPath, getDbUserVersion, RECALL_DB_USER_VERSION } from "../db/client.js";
import { getEmbeddingModelInfo } from "../embeddings/embeddings.js";
import { getLaunchAgentStatus } from "../daemon/launchd.js";
import { getSystemdStatus } from "../daemon/systemd.js";
import { inspectAppRegistrations } from "./app-registrations.js";
import { readHookActivity } from "./hook-activity.js";
import { readReliabilityVerdict } from "../reliability/verdict.js";
import { inspectAgentInstalls, type AgentDoctorEntry } from "./report-agents.js";
import { readCleanupHealth, readDispatcherHealth } from "./report-health.js";
import type { DoctorReport, UpgradeSignal } from "./report-types.js";

export { inspectAgentInstalls } from "./report-agents.js";
export type { AgentDoctorEntry } from "./report-agents.js";
export { formatDoctorReport } from "./report-format.js";
export type { CleanupHealth, DispatcherHealth, DoctorReport, UpgradeSignal } from "./report-types.js";

/** Fast local status for desktop clients; omit CLI-only database and OS audits. */
export function getDoctorStatusReport(): Pick<DoctorReport, "db_path" | "agents" | "upgrade"> {
  const dbPath = getDbPath();
  const agents = inspectAgentInstalls();
  return { db_path: dbPath, agents, upgrade: computeUpgradeSignal(agents) };
}

export function getDoctorReport(): DoctorReport {
  const { db_path: dbPath, agents, upgrade } = getDoctorStatusReport();
  const launchd = process.platform === "darwin"
    ? (() => {
        try {
          const status = getLaunchAgentStatus();
          return {
            installed: status.installed,
            loaded: status.loaded,
            state: status.state,
          };
        } catch {
          return null;
        }
      })()
    : null;

  const systemd = process.platform === "linux"
    ? (() => {
        try {
          const status = getSystemdStatus();
          return {
            installed: status.installed,
            loaded: status.loaded,
            state: status.state,
          };
        } catch {
          return null;
        }
      })()
    : null;

  for (const agent of agents) {
    if (agent.detected && !agent.hookless) agent.hook_activity = readHookActivity(dbPath, agent.agent);
  }
  return {
    db_path: dbPath,
    db_user_version: getDbUserVersion(dbPath),
    db_target_version: RECALL_DB_USER_VERSION,
    embeddings: getEmbeddingModelInfo(),
    launchd,
    systemd,
    agents,
    upgrade,
    cleanup: readCleanupHealth(dbPath),
    dispatcher: readDispatcherHealth(dbPath),
    app_registrations: inspectAppRegistrations(),
    reliability_verdict: readReliabilityVerdict(dirname(dbPath)),
  };
}

function computeUpgradeSignal(agents: AgentDoctorEntry[]): UpgradeSignal {
  const reasons: string[] = [];
  for (const agent of agents) {
    if (!agent.detected) continue;
    if (agent.legacy_notify_bridge) {
      reasons.push(
        `${agent.agent}: legacy notify bridge detected — upgrade to hooks.json for per-turn memory injection`,
      );
      continue;
    }
    if (agent.mcp && !agent.hooks) {
      reasons.push(
        agent.hookless
          // These agents can never install hooks, so the rules block is the
          // only thing that gets them capturing memory at all.
          ? `${agent.agent}: MCP configured but the Recall rules block is missing or stale — run \`recall setup\``
          : `${agent.agent}: MCP configured but lifecycle hooks missing — memory injection depends on the model calling query`,
      );
    }
  }
  return { available: reasons.length > 0, reasons };
}
