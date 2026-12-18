import { execFileSync } from "node:child_process";
import type { CommandRunner } from "./local-types.js";

export function defaultRunner(command: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) {
  execFileSync(command, args, { ...stdioOpts(), ...(options?.env ? { env: options.env } : {}) });
}

export function tryRun(
  runner: CommandRunner,
  command: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv },
) {
  try {
    runner(command, args, options);
  } catch {
    return;
  }
}

function stdioOpts() {
  return {
    stdio: "ignore" as const,
  };
}
