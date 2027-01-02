// Best-effort wake-up to the local daemon's /dispatch/wake endpoint. The
// daemon listens on RECALL_PORT (default 7890); if it isn't running, the
// request fails silently and the timer-based dispatcher cycle catches up
// later. Debounced in the daemon itself so repeated hook calls collapse to
// one dispatch run.
export function wakeDispatcherBestEffort(): void {
  const port = parseInt(process.env.RECALL_PORT ?? "7890", 10);
  // Fire-and-forget; don't await, don't crash the hook on failure.
  fetch(`http://127.0.0.1:${port}/dispatch/wake`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(250),
  }).catch(() => {
    // Daemon not running, port closed, or timeout — ignore. The dispatcher
    // will eventually pick up the task on its own schedule.
  });
}
