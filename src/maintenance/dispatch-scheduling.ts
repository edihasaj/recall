import type { LlmProvider } from "../llm/client.js";

interface MaintenanceQueueDelta {
  maintenance_tasks_enqueued: number;
  maintenance_tasks_dropped: number;
  maintenance_tasks_invalid: number;
}

interface DispatchBatch {
  attempted: number;
  released: number;
  provider?: LlmProvider | null;
  server_unavailable?: boolean;
}

export const DISPATCHER_STARTUP_DELAY_MS = 3_000;

/** Why the dispatcher has no provider: broken own settings are named, not hidden as "none". */
export function dispatcherDormantMessage(ownIssue: string | null): string {
  if (ownIssue) {
    return `[recall] dispatcher dormant: the own model settings cannot be used. ${ownIssue}`;
  }
  return "[recall] dispatcher dormant: no LLM provider configured (set one via 'recall maintenance credentials set <provider> <key>'; preview prompts via 'recall maintenance dispatch --preview')";
}

/** Drain work left pending across daemon restarts without waiting for the daily fallback tick. */
export function scheduleDispatcherStartupWake(
  dispatch: () => void,
  delayMs = DISPATCHER_STARTUP_DELAY_MS,
): NodeJS.Timeout {
  const timer = setTimeout(dispatch, delayMs);
  timer.unref?.();
  return timer;
}

export function maintenanceCreatedDispatchableTasks(
  result: MaintenanceQueueDelta,
): boolean {
  return result.maintenance_tasks_enqueued
    > result.maintenance_tasks_dropped + result.maintenance_tasks_invalid;
}

export function dispatchBatchNeedsContinuation(
  report: DispatchBatch,
  maxTasksPerRun: number,
): boolean {
  // The own model's failed messages wait (not_before), so a full batch can go on
  // even when some failed. A server that is away ends the round.
  if (report.server_unavailable) return false;
  if (report.provider === "own") return report.attempted >= maxTasksPerRun;
  return report.released === 0 && report.attempted >= maxTasksPerRun;
}
