import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

// Reading and changing a JSON config file that belongs to another program.

export type JsonObject = Record<string, unknown>;

/** `whatToAdd` is what the user is told to add by hand when the file cannot be read. */
export function readJsonConfig(configPath: string, whatToAdd = "the Recall MCP server"): {
  raw: string | null;
  parsed: JsonObject;
  error?: string;
} {
  if (!existsSync(configPath)) return { raw: null, parsed: {} };

  const raw = readFileSync(configPath, "utf-8");
  if (raw.trim().length === 0) return { raw, parsed: {} };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Hand-edited configs (and opencode's .jsonc) may carry comments or a
    // trailing comma. Rewriting would drop the user's edits, so bail loudly
    // instead and let setup report it as a failed step.
    return {
      raw,
      parsed: {},
      error: `Could not parse ${configPath} as JSON — add ${whatToAdd} manually`,
    };
  }

  const object = asObject(parsed);
  if (!object) {
    return { raw, parsed: {}, error: `${configPath} must contain a JSON object` };
  }
  return { raw, parsed: object };
}

/**
 * The file that a path leads to, also when it does not exist yet: then a link to it, or to its folder, is there already.
 */
export function fileBehind(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // It is not there, or the link to it leads nowhere yet.
  }
  let target = path;
  try {
    target = resolve(dirname(path), readlinkSync(path));
  } catch {
    // No link.
  }
  try {
    return join(realpathSync(dirname(target)), basename(target));
  } catch {
    return target;
  }
}

/**
 * Writes the whole file at once and keeps the previous text beside it. A
 * renamed file would take the place of a link and fork a file that several
 * profiles share, so the link is followed first. The file keeps its rights.
 */
export function writeJsonConfig(configPath: string, previousRaw: string | null, value: unknown) {
  const target = fileBehind(configPath);
  const mode = existsSync(target) ? statSync(target).mode & 0o777 : undefined;
  mkdirSync(dirname(target), { recursive: true });
  if (previousRaw != null) {
    writeFileSync(`${target}.recall.bak.${Date.now()}`, previousRaw, { mode });
  }
  const tmpPath = `${target}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { mode });
  renameSync(tmpPath, target);
}

export function asObject(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

export function cloneJson(value: JsonObject): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

export function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
