import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveUserHomeDir } from "./utils.js";

const IGNORED_SUFFIXES = [".bak", ".backup", ".old", ".orig", ".tmp"];

/**
 * Named Claude Code profile homes, such as `~/.claude-primary`, that a launcher
 * selects with CLAUDE_CONFIG_DIR. Each keeps its own `.claude.json`, so the
 * user-scope MCP registration in `~/.claude.json` never reaches it.
 *
 * `RECALL_CLAUDE_CONFIG_DIRS` (colon- or comma-separated) replaces discovery.
 * Otherwise every `~/.claude-<name>` directory that already holds a
 * `.claude.json` counts, except backup-style names.
 */
export function resolveClaudeProfileConfigDirs(
  options: { home?: string; env?: NodeJS.ProcessEnv } = {},
): string[] {
  const env = options.env ?? process.env;
  const home = options.home ?? resolveUserHomeDir();

  const explicit = env.RECALL_CLAUDE_CONFIG_DIRS?.trim();
  const candidates = explicit
    ? explicit.split(/[:,]/).map((entry) => expandHome(entry.trim(), home)).filter(Boolean)
    : discover(home);

  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const dir of candidates) {
    if (!existsSync(join(dir, ".claude.json"))) continue;
    let key = dir;
    try {
      key = realpathSync(dir);
    } catch {
      // Keep the literal path when it cannot be resolved.
    }
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(dir);
  }
  return dirs;
}

function discover(home: string): string[] {
  try {
    return readdirSync(home, { withFileTypes: true })
      .filter((entry) => entry.name.startsWith(".claude-"))
      .filter((entry) => !IGNORED_SUFFIXES.some((suffix) => entry.name.endsWith(suffix)))
      .map((entry) => join(home, entry.name))
      // statSync follows symlinked homes; Dirent.isDirectory() would not.
      .filter((dir) => statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true)
      .sort();
  } catch {
    return [];
  }
}

function expandHome(raw: string, home: string): string {
  if (!raw) return "";
  if (raw === "~") return home;
  if (raw.startsWith("~/")) return join(home, raw.slice(2));
  return raw;
}
