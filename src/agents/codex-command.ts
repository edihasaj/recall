import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { HookProfile } from "./types.js";

// The Recall command line that Codex hooks and the notify bridge run.
//
// Both wiring paths (managed `notify = [...]` in config.toml and the
// hooks.json command hooks) shell out to `node <recall cli> hook ...`, so the
// install options bag and the `"<node>" "<cli>"` prefix builder live together
// here, away from the file formats that consume them.

export interface CodexHookInstallOptions {
  configPath?: string;
  hooksPath?: string;
  cliPath?: string;
  nodePath?: string;
  profile?: HookProfile;
  /** Override the minimum Codex CLI version that is eligible for hooks.json install. */
  minCodexHooksVersion?: string;
  /** Skip the version probe and install hooks.json regardless of detected version. */
  forceHooks?: boolean;
  /** Skip hooks.json entirely and use the legacy notify bridge. */
  forceNotifyBridge?: boolean;
  /** When false, prepends RECALL_HOOK_INJECT_PROMPT=false to the prompt-hook command so per-prompt injection stays off without requiring a shell rc edit. */
  promptInjection?: boolean;
}

export function resolveHookCommandPrefix(options: CodexHookInstallOptions): string {
  const nodePath = options.nodePath ?? process.env.RECALL_NODE_PATH ?? process.execPath;
  const cliPath = options.cliPath ?? resolveCliPath();
  return `${shellQuote(nodePath)} ${shellQuote(cliPath)}`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function resolveCliPath(): string {
  const fromEnv = process.env.RECALL_CLI_PATH;
  if (fromEnv && existsSync(fromEnv)) {
    return resolve(fromEnv);
  }

  const fromArgv = process.argv[1];
  if (fromArgv && /(?:^|\/)cli\.[cm]?js$/.test(fromArgv) && existsSync(fromArgv)) {
    return resolve(fromArgv);
  }

  const sibling = resolve(dirname(fileURLToPath(import.meta.url)), "..", "cli.js");
  if (existsSync(sibling)) {
    return sibling;
  }

  const distCli = resolve(process.cwd(), "dist", "cli.js");
  if (existsSync(distCli)) {
    return distCli;
  }

  throw new Error("Unable to resolve Recall CLI path for Codex notify bridge");
}

