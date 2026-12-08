import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveUserHomeDir } from "./utils.js";

// Codex home discovery.
//
// Recall wires hooks into every Codex home on the machine, not just `~/.codex`:
// multi-profile setups (`~/.codex-primary`, GateFox's desktop-engine homes)
// run real chats against their own `config.toml`. This module resolves those
// homes and the per-home config/hooks.json targets. The file mutations live in
// `codex-config.ts` (config.toml) and `codex-hooks.ts` (hooks.json).

const CODEX_CONFIG_RELATIVE_PATH = [".codex", "config.toml"] as const;
const CODEX_HOOKS_RELATIVE_PATH = [".codex", "hooks.json"] as const;

export const configPath = () => join(resolveUserHomeDir(), ...CODEX_CONFIG_RELATIVE_PATH);
export const hooksJsonPath = () => join(resolveUserHomeDir(), ...CODEX_HOOKS_RELATIVE_PATH);

/** Directory names under $HOME that are never treated as Codex homes. */
const CODEX_HOME_IGNORED_SUFFIXES = [".bak", ".backup", ".old", ".orig", ".tmp"];

function expandHomePath(raw: string, home: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/")) return join(home, trimmed.slice(2));
  return resolve(trimmed);
}

function looksLikeCodexHome(dir: string): boolean {
  return (
    existsSync(join(dir, "config.toml")) ||
    existsSync(join(dir, "auth.json")) ||
    existsSync(join(dir, "sessions"))
  );
}

/**
 * Every Codex home that should receive Recall wiring.
 *
 * Codex supports multiple profiles via CODEX_HOME, and tools that drive it
 * (Paseo, per-account setups) routinely point providers at `~/.codex-primary`,
 * `~/.codex-secondary`, etc. Installing only into `~/.codex` silently leaves
 * those profiles without Recall, so we discover the siblings too.
 *
 * Resolution order:
 *  1. `RECALL_CODEX_HOMES` — explicit `:`/`,` separated override, used verbatim.
 *  2. `CODEX_HOME` if set, else `~/.codex`, plus auto-discovered `~/.codex-*`
 *     siblings that look like real Codex homes, plus GateFox's desktop-engine
 *     homes (see gatefoxEngineHomes). Before, those were found only when
 *     `CODEX_HOME` happened to point at one, so setup run over SSH left GateFox
 *     chats on the old MCP registration.
 *
 * Results are deduped by realpath so profiles that symlink `config.toml` back
 * to a shared home are only written once.
 */
/** Application Support folders where GateFox (formerly Subscription Gateway) keeps the Codex homes its chats run in. */
const GATEFOX_STATE_DIRS = ["Subscription Gateway", "GateFox"];
/** GateFox's state folder inside its Application Support folder: `state` on older installs, `.state` on newer ones. */
const GATEFOX_STATE_NAMES = ["state", ".state"];

/**
 * The Codex homes GateFox runs desktop chats in: `<state>/desktop-generations/<generation>/desktop-engine`, where
 * `<state>` is `state` or `.state` under GateFox's Application Support folder. Each is a
 * snapshot of the app's settings taken when that generation was created, so a Codex app chat routed through GateFox
 * reads its MCP servers there, not from `~/.codex`. Only homes with a `config.toml` count.
 */
export function gatefoxEngineHomes(home: string): string[] {
  const found: string[] = [];
  for (const name of GATEFOX_STATE_DIRS) {
    for (const stateName of GATEFOX_STATE_NAMES) {
      const generations = join(home, "Library", "Application Support", name, stateName, "desktop-generations");
      let entries: string[];
      try {
        entries = readdirSync(generations);
      } catch {
        continue;
      }
      // Shared generations are `shared-v1-<revision>`; per-connection ones are the bare revision.
      for (const entry of entries) {
        const engine = join(generations, entry, "desktop-engine");
        if (existsSync(join(engine, "config.toml"))) found.push(engine);
      }
    }
  }
  return found.sort();
}

export function resolveCodexHomes(options: { home?: string; env?: NodeJS.ProcessEnv } = {}): string[] {
  const env = options.env ?? process.env;
  const home = options.home ?? resolveUserHomeDir();

  const explicit = env.RECALL_CODEX_HOMES?.trim();
  if (explicit) {
    return dedupeByRealPath(
      explicit
        .split(/[:,]/)
        .map((entry) => expandHomePath(entry, home))
        .filter(Boolean),
    );
  }

  const primary = env.CODEX_HOME?.trim()
    ? expandHomePath(env.CODEX_HOME, home)
    : join(home, ".codex");

  const discovered: string[] = [];
  try {
    for (const entry of readdirSync(home, { withFileTypes: true })) {
      if (!entry.name.startsWith(".codex-")) continue;
      if (CODEX_HOME_IGNORED_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) continue;
      const candidate = join(home, entry.name);
      // Follow symlinked homes; statSync resolves them, isDirectory() on the
      // Dirent would not.
      if (!statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) continue;
      if (!looksLikeCodexHome(candidate)) continue;
      discovered.push(candidate);
    }
  } catch {
    // Unreadable home directory: fall back to the primary home only.
  }

  discovered.sort();
  const defaultHome = join(home, ".codex");
  return dedupeByRealPath([primary, ...(looksLikeCodexHome(defaultHome) ? [defaultHome] : []), ...discovered, ...gatefoxEngineHomes(home)]);
}

export interface CodexHookTarget {
  home: string;
  configPath: string;
  hooksPath: string;
}

/**
 * The set of Codex config files that should receive hook wiring, one per home,
 * deduped by realpath so profiles that share a symlinked `config.toml` are
 * written once instead of fighting over the same file.
 */
export function resolveCodexHookTargets(
  options: { home?: string; env?: NodeJS.ProcessEnv } = {},
): CodexHookTarget[] {
  const seen = new Set<string>();
  const targets: CodexHookTarget[] = [];
  for (const home of resolveCodexHomes(options)) {
    const configPathValue = join(home, "config.toml");
    let key = configPathValue;
    try {
      key = realpathSync(configPathValue);
    } catch {
      // Not created yet: dedupe on the literal path.
    }
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({
      home,
      configPath: configPathValue,
      hooksPath: join(home, "hooks.json"),
    });
  }
  return targets;
}

function dedupeByRealPath(paths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of paths) {
    let key = path;
    try {
      key = realpathSync(path);
    } catch {
      // Missing path: dedupe on the literal path instead.
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path);
  }
  return out;
}
