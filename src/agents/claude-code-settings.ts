import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const MANAGED_TAG = "recall:managed:claude-code";


export interface ClaudeSettings {
  hooks?: Record<string, ClaudeHookMatcherGroup[]>;
  [key: string]: unknown;
}

export interface ClaudeHookMatcherGroup {
  matcher?: string;
  hooks?: ClaudeCommandHook[];
  [key: string]: unknown;
}

export interface ClaudeCommandHook {
  type: "command";
  command: string;
  [key: string]: unknown;
}

export function readSettingsFile(configPath: string): { raw: string | null; settings: ClaudeSettings } {
  if (!existsSync(configPath)) {
    return { raw: null, settings: {} };
  }

  const raw = readFileSync(configPath, "utf-8");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid Claude Code settings at ${configPath}`);
  }

  return { raw, settings: parsed as ClaudeSettings };
}

export function writeSettingsFile(
  configPath: string,
  previousRaw: string | null,
  settings: ClaudeSettings,
) {
  const parentDir = dirname(configPath);
  mkdirSync(parentDir, { recursive: true });

  if (previousRaw != null) {
    const backupPath = `${configPath}.recall.bak.${Date.now()}`;
    writeFileSync(backupPath, previousRaw);
  }

  const tmpPath = `${configPath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(tmpPath, configPath);
}

export function ensureHooksObject(settings: ClaudeSettings): Record<string, ClaudeHookMatcherGroup[]> {
  if (!settings.hooks) {
    settings.hooks = {};
  }
  if (typeof settings.hooks !== "object" || Array.isArray(settings.hooks)) {
    throw new Error("Claude Code hooks config must be an object");
  }
  return settings.hooks;
}

export function isManagedGroup(group: ClaudeHookMatcherGroup): boolean {
  return (group.hooks ?? []).some((hook) => typeof hook.command === "string" && hook.command.includes(MANAGED_TAG));
}

export function cloneSettings(settings: ClaudeSettings): ClaudeSettings {
  return JSON.parse(JSON.stringify(settings)) as ClaudeSettings;
}

export function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
