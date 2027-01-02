import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Writes down why a hook failed, and gives back where. It never throws, because a fault of Recall must not stop an agent. */
export function logHookError(event: string, error: unknown): string {
  let logPath = "~/.recall/logs/hook-errors.log";
  try {
    const dir = join(homedir(), ".recall", "logs");
    mkdirSync(dir, { recursive: true });
    logPath = join(dir, "hook-errors.log");
    try {
      const maxBytes = parseInt(process.env.RECALL_HOOK_LOG_MAX_BYTES ?? String(1024 * 1024), 10);
      if (maxBytes > 0 && statSync(logPath).size >= maxBytes) {
        const rotated = `${logPath}.1`;
        try { rmSync(rotated, { force: true }); } catch {}
        renameSync(logPath, rotated);
      }
    } catch {
      // file missing is fine
    }
    const message = error instanceof Error ? error.stack ?? error.message : String(error);
    appendFileSync(logPath, `${new Date().toISOString()} ${event} ${message}\n`);
  } catch {
    // Logging best-effort only.
  }
  return logPath;
}
