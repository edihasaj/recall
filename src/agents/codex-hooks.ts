import { existsSync, readFileSync } from "node:fs";
import { defineOwn, deleteOwn } from "../security/object.js";
import { writeJsonFile } from "./codex-config.js";
import { resolveHookCommandPrefix } from "./codex-command.js";
import type { CodexHookInstallOptions } from "./codex-command.js";
import type { InstallResult } from "./types.js";

// Codex hooks.json handling.
//
// Read -> clone -> merge only our tagged command groups -> atomic write, so
// re-running setup replaces Recall's hooks and leaves the user's own matcher
// groups untouched. The `[features]` flag and notify bridge that pair with
// these hooks live in `codex-config.ts`.

const MANAGED_HOOK_TAG = "recall:managed:codex";

interface CodexHooksFile {
  hooks?: Record<string, CodexHookMatcherGroup[]>;
  [key: string]: unknown;
}

interface CodexHookMatcherGroup {
  matcher?: string;
  hooks?: CodexCommandHook[];
  [key: string]: unknown;
}

interface CodexCommandHook {
  type: "command";
  command: string;
  [key: string]: unknown;
}

export function writeCodexHooksJson(
  targetPath: string,
  options: CodexHookInstallOptions,
): InstallResult {
  const existing = readCodexHooksJson(targetPath);
  const next = cloneCodexHooks(existing.parsed);
  const hooks = ensureCodexHooksObject(next);
  const managed = buildCodexManagedGroups(options);

  let changed = false;
  for (const [eventName, groups] of Object.entries(managed)) {
    const current = hooks[eventName] ?? [];
    const preserved = current.filter((group) => !isCodexManagedGroup(group));
    const merged = [...preserved, ...groups];
    if (JSON.stringify(current) !== JSON.stringify(merged)) {
      defineOwn(hooks, eventName, merged);
      changed = true;
    }
  }

  if (!changed) {
    return {
      ok: true,
      changed: false,
      config_path: targetPath,
      message: "",
    };
  }

  writeJsonFile(targetPath, existing.raw, next);
  return {
    ok: true,
    changed: true,
    config_path: targetPath,
    message: "wrote hooks.json",
  };
}

export function removeCodexHooksJson(targetPath: string): InstallResult {
  if (!existsSync(targetPath)) {
    return { ok: true, changed: false, config_path: targetPath, message: "" };
  }

  const existing = readCodexHooksJson(targetPath);
  const next = cloneCodexHooks(existing.parsed);
  const hooks = next.hooks;
  if (!hooks || typeof hooks !== "object") {
    return { ok: true, changed: false, config_path: targetPath, message: "" };
  }

  let changed = false;
  for (const eventName of Object.keys(hooks)) {
    const current = hooks[eventName] ?? [];
    const preserved = current.filter((group) => !isCodexManagedGroup(group));
    if (preserved.length !== current.length) {
      changed = true;
      if (preserved.length > 0) {
        defineOwn(hooks, eventName, preserved);
      } else {
        deleteOwn(hooks, eventName);
      }
    }
  }

  if (Object.keys(hooks).length === 0) delete next.hooks;

  if (!changed) {
    return { ok: true, changed: false, config_path: targetPath, message: "" };
  }

  writeJsonFile(targetPath, existing.raw, next);
  return { ok: true, changed: true, config_path: targetPath, message: "cleaned hooks.json" };
}

function buildCodexManagedGroups(
  options: CodexHookInstallOptions,
): Record<string, CodexHookMatcherGroup[]> {
  const installedEvents = new Set(options.profile ?? []);
  const commandPrefix = resolveHookCommandPrefix(options);
  const groups: Record<string, CodexHookMatcherGroup[]> = {};

  groups.SessionStart = [
    {
      matcher: "startup|resume|clear|compact",
      hooks: [
        commandHook(`${commandPrefix} hook session-start --agent codex --codex-stdin`, "session-start"),
        ...[2, 3, 4].map((part) =>
          commandHook(`${commandPrefix} hook session-list --part ${part} --agent codex --codex-stdin`, `session-list-${part}`)),
      ],
    },
  ];

  if (installedEvents.size === 0 || installedEvents.has("prompt_submitted")) {
    const envPrefix = options.promptInjection === false ? "RECALL_HOOK_INJECT_PROMPT=false " : "";
    groups.UserPromptSubmit = [
      {
        hooks: [commandHook(`${envPrefix}${commandPrefix} hook prompt --agent codex --codex-stdin`, "prompt")],
      },
    ];
  }

  if (installedEvents.size === 0 || installedEvents.has("tool_invoked")) {
    groups.PostToolUse = [
      {
        matcher: ".*",
        hooks: [commandHook(`${commandPrefix} hook tool --agent codex --codex-stdin`, "tool")],
      },
    ];
  }

  if (installedEvents.size === 0 || installedEvents.has("session_ended")) {
    // Stop observes each completed turn, including sessions left open by an
    // app-server client. The session-end handler only resolves injections that
    // were observably followed and leaves the rest pending, so firing it per
    // turn is safe — without it codex sessions never resolve outcomes.
    groups.Stop = [
      {
        hooks: [commandHook(`${commandPrefix} hook session-end --agent codex --codex-stdin`, "session-end")],
      },
    ];
  }

  return groups;
}

function commandHook(command: string, tag: string): CodexCommandHook {
  return {
    type: "command",
    command: `${command} # ${MANAGED_HOOK_TAG}:${tag}`,
  };
}

function readCodexHooksJson(targetPath: string): { raw: string | null; parsed: CodexHooksFile } {
  if (!existsSync(targetPath)) return { raw: null, parsed: {} };
  const raw = readFileSync(targetPath, "utf-8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid Codex hooks.json at ${targetPath}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Codex hooks.json must be an object at ${targetPath}`);
  }
  return { raw, parsed: parsed as CodexHooksFile };
}

function ensureCodexHooksObject(file: CodexHooksFile): Record<string, CodexHookMatcherGroup[]> {
  if (!file.hooks) file.hooks = {};
  if (typeof file.hooks !== "object" || Array.isArray(file.hooks)) {
    throw new Error("Codex hooks.json hooks must be an object");
  }
  return file.hooks;
}

function isCodexManagedGroup(group: CodexHookMatcherGroup): boolean {
  return (group.hooks ?? []).some(
    (hook) => typeof hook.command === "string" && hook.command.includes(MANAGED_HOOK_TAG),
  );
}

function cloneCodexHooks(file: CodexHooksFile): CodexHooksFile {
  return JSON.parse(JSON.stringify(file)) as CodexHooksFile;
}

