import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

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
 * Writes the whole file at once and keeps the previous text beside it. A
 * renamed file would take the place of a link and fork a file that several
 * profiles share, so the link is followed first. The file keeps its rights.
 */
export function writeJsonConfig(configPath: string, previousRaw: string | null, value: unknown) {
  let target = configPath;
  let mode: number | undefined;
  try {
    target = realpathSync(configPath);
    mode = statSync(target).mode & 0o777;
  } catch {
    // It does not exist yet: write it where it was asked for.
  }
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
