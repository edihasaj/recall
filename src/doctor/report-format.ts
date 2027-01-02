import { basename } from "node:path";
import { formatReliabilityVerdictSection } from "../reliability/verdict.js";
import type { DispatcherHealth, DoctorReport } from "./report-types.js";

export function formatDoctorReport(report: DoctorReport): string {
  const lines = [
    "# Recall Doctor",
    "",
    `DB:        ${report.db_path}`,
    `DB ver:    ${report.db_user_version}/${report.db_target_version}`,
  ];

  if (report.embeddings) {
    lines.push(`Embed:     ${report.embeddings.provider}`);
    lines.push(`Model:     ${report.embeddings.model}`);
    lines.push(`Dims:      index=${report.embeddings.index_dimensions} canonical=${report.embeddings.canonical_dimensions}`);
    lines.push(`Cache:     ${report.embeddings.size_label} @ ${report.embeddings.cache_path}`);
  } else {
    lines.push("Embed:     disabled");
  }

  if (report.launchd) {
    lines.push(`Launchd:   ${report.launchd.installed ? "installed" : "missing"} / ${report.launchd.loaded ? "loaded" : "not loaded"}${report.launchd.state ? ` (${report.launchd.state})` : ""}`);
  }
  if (report.systemd) {
    lines.push(`Systemd:   ${report.systemd.installed ? "installed" : "missing"} / ${report.systemd.loaded ? "loaded" : "not loaded"}${report.systemd.state ? ` (${report.systemd.state})` : ""}`);
  }

  lines.push("", "## Agents");
  for (const agent of report.agents) {
    const label = agent.agent.padEnd(14);
    if (!agent.detected) {
      lines.push(`${label} not detected`);
      continue;
    }
    const mcp = agent.mcp ? "ok" : "MISSING";
    const legacy = agent.legacy_notify_bridge ? " (legacy notify bridge)" : "";
    const claudeMd = agent.claude_md
      ? ` claude.md:${agent.claude_md === "current" ? "ok" : agent.claude_md.toUpperCase()}`
      : "";
    // Hookless agents have no hooks to report — the rules block is the equivalent.
    const wiring = agent.hookless
      ? ` rules:${agent.rules === "current" ? "ok" : (agent.rules ?? "missing").toUpperCase()}`
      : ` hooks:${agent.hooks ? "configured" : "MISSING"}`;
    lines.push(`${label} mcp:${mcp}${wiring}${claudeMd}${legacy}`);
    if (agent.hook_activity) {
      const activity = agent.hook_activity;
      lines.push(`             invocation:${activity.status} last-success:${activity.last_success_at ?? "none"} (model delivery unverified)`);
      for (const event of ["session_started", "prompt_submitted", "tool_invoked", "session_ended"]) {
        lines.push(`             ${event}: ${activity.events[event] ?? "never"}`);
      }
    }
    for (const trust of agent.hook_trust ?? []) {
      lines.push(`             ${basename(trust.home)} trust:${trust.status}${trust.error ? ` (${trust.error})` : ""}`);
      if (trust.status === "review-required") lines.push("             Review the current Recall commands in Codex /hooks for this profile.");
    }
    for (const note of agent.notes) {
      lines.push(`             - ${note}`);
    }
  }

  // Absent (undefined) only in reports from older Recall versions or fixtures.
  if (report.reliability_verdict !== undefined) {
    lines.push("", "## Reliability", ...formatReliabilityVerdictSection(report.reliability_verdict));
  }

  if (report.cleanup) {
    lines.push("", "## Cleanup");
    if (report.cleanup.last_run_at) {
      const actions = Object.entries(report.cleanup.last_run_actions)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ");
      lines.push(`Last run:  ${report.cleanup.last_run_id?.slice(0, 8)} at ${report.cleanup.last_run_at.slice(0, 19)}`);
      lines.push(`Actions:   ${actions || "(none)"}`);
    } else {
      lines.push("Last run:  never");
    }
    lines.push(`Total runs: ${report.cleanup.total_runs}`);
    lines.push(`Pending correction candidates: ${report.cleanup.pending_candidate_corrections}`);
    const total = report.cleanup.total_injections ?? report.cleanup.resolved_injections;
    const resolved = report.cleanup.resolved_injections;
    lines.push(`Outcome coverage (last 14d): ${resolved}/${total} resolved; ${total - resolved} unknown. Selection is not proof of model delivery.`);
    if (report.cleanup.followed_rate_resolved != null) {
      const pct = (report.cleanup.followed_rate_resolved * 100).toFixed(1);
      lines.push(`Followed rate (last 14d, of ${report.cleanup.resolved_injections} resolved): ${pct}%`);
    } else {
      lines.push(`Followed rate (last 14d): n/a (no resolved injections)`);
    }
  }

  if (report.dispatcher) {
    lines.push("", "## Dispatcher (LLM refinement)");
    const provs = report.dispatcher.providers_configured;
    lines.push(`Providers visible to this CLI: ${provs.length === 0 ? "none; daemon may have separate credentials" : provs.join(", ")}`);
    if (report.dispatcher.own_issue) {
      lines.push(`Own model: the settings cannot be used — ${report.dispatcher.own_issue}`);
    } else if (report.dispatcher.selected_provider) {
      lines.push(`Selected provider: ${report.dispatcher.selected_provider}`);
    }
    if (report.dispatcher.selected_provider === "own") {
      lines.push(`Own model server: ${ownServerLine(report.dispatcher.own_server)}`);
    }
    const pendingEntries = Object.entries(report.dispatcher.pending_tasks);
    if (pendingEntries.length === 0) {
      lines.push("Pending tasks: 0");
    } else {
      const total = pendingEntries.reduce((s, [, n]) => s + n, 0);
      lines.push(`Pending tasks: ${total} (${pendingEntries.map(([k, n]) => `${k}=${n}`).join(", ")})`);
    }
    if (report.dispatcher.last_dispatch_at) {
      lines.push(`Last dispatch: ${report.dispatcher.last_dispatch_at.slice(0, 19)} (${report.dispatcher.last_dispatch_outcome ?? "unknown"})`);
    } else {
      lines.push("Last dispatch: never");
    }
    const check = report.dispatcher.last_check;
    if (check) lines.push(`Check command: ${check.at.slice(0, 19)} (${check.error ? `no answer, so the own model checked: ${check.error}` : "it answered"})`);
    if (provs.length === 0 && pendingEntries.length > 0) {
      lines.push("Tasks are queued. Check the running daemon's dispatch status before changing credentials; this CLI may have a different environment.");
    }
  }

  // Optional-chained: a report deserialized from an older Recall version
  // predates this field, and the formatter should degrade rather than throw.
  if (report.app_registrations?.supported && report.app_registrations.stray_paths.length > 0) {
    const strays = report.app_registrations.stray_paths;
    lines.push("", "## Stray app registrations");
    lines.push(
      `macOS is offering ${strays.length} Recall.app bundle(s) besides the installed one.`,
    );
    for (const path of strays.slice(0, 10)) lines.push(`- ${path}`);
    if (strays.length > 10) lines.push(`- ...and ${strays.length - 10} more`);
    lines.push("Run `recall doctor --fix` to unregister them (files are left untouched).");
  }

  if (report.upgrade.available) {
    lines.push("", "## Upgrade available");
    for (const reason of report.upgrade.reasons) {
      lines.push(`- ${reason}`);
    }
    lines.push("Run `recall doctor --fix` or `recall setup --yes` to apply.");
  }

  return lines.join("\n");
}

/** Exit code 1 for doctor: the own server is missing or refuses the key. */
export function ownServerIsFailure(state: DispatcherHealth["own_server"]): boolean {
  return state !== "ok" && state !== "answered";
}

function ownServerLine(state: DispatcherHealth["own_server"]): string {
  switch (state) {
    case "refused":
      return "it refused the key";
    case "answered":
      return "it answered, but does not list its models";
    case undefined:
    case null:
      return "not checked";
    default:
      return state;
  }
}
