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
export const DISPATCH_WAKE_DEBOUNCE_MS = 3_000;
const DAY_MS = 86_400_000;

/**
 * One round of the dispatcher at a time. A wake starts it a few seconds later, so that a burst of hooks makes one round.
 * What comes in while it runs gets a round of its own right after it, and what has to wait is taken up when its time has
 * come: a round says when that is. Without this a message could wait until he types the next one.
 */
export function dispatchRounds(round: () => Promise<string | null>): { run: () => Promise<void>; wake: () => void } {
  let soon: NodeJS.Timeout | null = null;
  let later: NodeJS.Timeout | undefined;
  let isRunning = false;
  let isAsked = false;
  const wake = (): void => {
    if (soon) return;
    soon = setTimeout(() => {
      soon = null;
      void run();
    }, DISPATCH_WAKE_DEBOUNCE_MS);
    soon.unref?.();
  };
  const run = async (): Promise<void> => {
    if (isRunning) {
      isAsked = true;
      return;
    }
    isRunning = true;
    isAsked = false;
    const next = await round().catch(() => null);
    isRunning = false;
    // No number when nothing waits.
    const wait = Date.parse(next ?? "") - Date.now();
    if (isAsked || wait <= 0) wake();
    clearTimeout(later);
    // A timer that is asked to wait for more than 24 days ends at once.
    later = wait > 0 ? setTimeout(wake, Math.min(wait, DAY_MS)) : undefined;
    later?.unref?.();
  };
  return { run, wake };
}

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
