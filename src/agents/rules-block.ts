import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { InstallResult, RulesStatus } from "./types.js";

// Shared managed-rules-block helper.
//
// Agents without a hook API (Copilot, Cursor, Windsurf, opencode) can still
// route memory through Recall, but only if their rules file tells them to.
// This is the same fenced-block mechanic claude-code.ts uses for CLAUDE.md,
// generalised so each adapter just supplies a path and a body: re-running
// `recall setup` replaces our block in place and leaves the user's other
// content untouched.

export type { RulesStatus } from "./types.js";

export interface ManagedRulesBlock {
  /** Marker name — rendered as `recall:managed:<name>`. */
  name: string;
  /** Previous marker names migrated only when their block body matches this agent. */
  legacyNames?: readonly string[];
  /** Bumped whenever `body` changes so stale blocks are detected and replaced. */
  version: number;
  /** Markdown body placed between the markers. */
  body: string;
  /**
   * When true the whole file belongs to Recall: setup writes it verbatim and
   * uninstall deletes it. Used for dedicated rules files (Cursor .mdc) rather
   * than shared ones (AGENTS.md, copilot-instructions.md).
   */
  ownsFile?: boolean;
  /** Content written above the block when Recall owns the file (e.g. .mdc frontmatter). */
  preamble?: string;
}

export function beginMarker(block: ManagedRulesBlock): string {
  return `<!-- recall:managed:${block.name}:begin v${block.version} -->`;
}

export function endMarker(block: ManagedRulesBlock): string {
  return `<!-- recall:managed:${block.name}:end -->`;
}

function anyBeginMarkerRe(block: ManagedRulesBlock): RegExp {
  return new RegExp(`<!--\\s*recall:managed:${escapeRegExp(block.name)}:begin(?:\\s+v\\d+)?\\s*-->`);
}

function blockRe(block: ManagedRulesBlock): RegExp {
  return blockReForName(block.name);
}

function blockReForName(name: string): RegExp {
  return new RegExp(
    `<!--\\s*recall:managed:${escapeRegExp(name)}:begin(?:\\s+v\\d+)?\\s*-->[\\s\\S]*?<!--\\s*recall:managed:${escapeRegExp(name)}:end\\s*-->\\n?`,
    "g",
  );
}

export function renderManagedBlock(block: ManagedRulesBlock): string {
  return `${beginMarker(block)}\n${block.body}\n${endMarker(block)}\n`;
}

export function installManagedRules(
  targetPath: string,
  block: ManagedRulesBlock,
): InstallResult {
  const desired = renderManagedBlock(block);
  const existing = existsSync(targetPath) ? readFileSync(targetPath, "utf-8") : "";

  if (existing.includes(beginMarker(block)) && existing.includes(block.body)) {
    return {
      ok: true,
      changed: false,
      config_path: targetPath,
      message: `Recall rules already current in ${targetPath}`,
    };
  }

  const next = block.ownsFile
    ? `${block.preamble ?? ""}${desired}`
    : mergeIntoExisting(existing, desired, block);

  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, next);
  return {
    ok: true,
    changed: true,
    config_path: targetPath,
    message: existing.length === 0
      ? `Created ${targetPath} with Recall rules`
      : `Updated Recall rules in ${targetPath}`,
  };
}

export function uninstallManagedRules(
  targetPath: string,
  block: ManagedRulesBlock,
): InstallResult {
  if (!existsSync(targetPath)) {
    return { ok: true, changed: false, config_path: targetPath, message: `${targetPath} not present` };
  }

  const existing = readFileSync(targetPath, "utf-8");
  const hasCurrent = anyBeginMarkerRe(block).test(existing);
  const hasLegacy = findLegacyBlock(existing, block) !== null;
  if (!hasCurrent && !hasLegacy) {
    return {
      ok: true,
      changed: false,
      config_path: targetPath,
      message: `No Recall-managed rules in ${targetPath}`,
    };
  }

  // A file Recall created and still owns can go away entirely; a shared file
  // only loses our block.
  const stripped = removeLegacyBlocks(existing.replace(blockRe(block), ""), block)
    .replace(/\n{3,}/g, "\n\n");
  if (block.ownsFile && stripped.trim() === (block.preamble ?? "").trim()) {
    rmSync(targetPath, { force: true });
    return { ok: true, changed: true, config_path: targetPath, message: `Removed ${targetPath}` };
  }

  writeFileSync(targetPath, stripped.trim().length === 0 ? "" : ensureTrailingNewline(stripped));
  return {
    ok: true,
    changed: true,
    config_path: targetPath,
    message: `Removed Recall rules from ${targetPath}`,
  };
}

export function checkManagedRules(
  targetPath: string,
  block: ManagedRulesBlock,
): { status: RulesStatus; config_path: string } {
  if (!existsSync(targetPath)) {
    return { status: "absent_no_file", config_path: targetPath };
  }
  const content = readFileSync(targetPath, "utf-8");
  if (!anyBeginMarkerRe(block).test(content)) {
    if (findLegacyBlock(content, block)) {
      return { status: "stale", config_path: targetPath };
    }
    return { status: "missing", config_path: targetPath };
  }
  return {
    status: content.includes(beginMarker(block)) && content.includes(block.body)
      ? "current"
      : "stale",
    config_path: targetPath,
  };
}

function mergeIntoExisting(
  existing: string,
  desired: string,
  block: ManagedRulesBlock,
): string {
  if (anyBeginMarkerRe(block).test(existing)) {
    return existing.replace(blockRe(block), desired);
  }
  const legacy = findLegacyBlock(existing, block);
  if (legacy) return existing.replace(legacy, desired);
  if (existing.length === 0) return desired;
  const separator = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n";
  return `${existing}${separator}${desired}`;
}

function findLegacyBlock(existing: string, block: ManagedRulesBlock): string | null {
  for (const name of block.legacyNames ?? []) {
    for (const match of existing.matchAll(blockReForName(name))) {
      if (match[0].includes(block.body)) return match[0];
    }
  }
  return null;
}

function removeLegacyBlocks(existing: string, block: ManagedRulesBlock): string {
  let next = existing;
  let match = findLegacyBlock(next, block);
  while (match) {
    next = next.replace(match, "");
    match = findLegacyBlock(next, block);
  }
  return next;
}

function ensureTrailingNewline(content: string): string {
  return content.endsWith("\n") ? content : `${content}\n`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// --- Shared body ----------------------------------------------------------
//
// Hookless agents get no automatic capture: nothing observes their prompts or
// tool calls, so the model itself has to call the MCP tools. The body spells
// that out rather than reusing the Claude Code wording, which assumes the
// UserPromptSubmit hook is doing the work.

export function buildRecallRulesBody(toolLabel: string): string {
  return `## Recall (managed by \`recall setup\` — do not edit by hand)

Recall is the single source of truth for durable memory across agents and sessions. It is wired into ${toolLabel} through the \`recall\` MCP server.

- ${toolLabel} has no lifecycle hooks, so capture is **manual**: use your semantic understanding in any language. When the user says something that will still hold in weeks, also in passing and without special keywords (a correction, a preference, a default, a rule, which tool, service, machine or way is used from now on, what they do not want or pay for, who does what, a limit, a price), call \`capture_correction\` with one clear sentence that holds the names they mean and no more than they said, and, when you can, \`affects\`: the later tasks and choices it should change. Do not capture an instruction limited to the current task.
- Before non-trivial work in a repo, call \`query\` to pull relevant memories. Do it again when you move to an unfamiliar area.
- A memory that turns out to be wrong or outdated: \`reject\` it. One that proves right: \`confirm\` it.
- Say so, in one short clause, whenever a reply is shaped by a memory you recalled or you store one. Memory is invisible otherwise: the user cannot tell a recalled preference from a guess, or know something was saved. Keep it brief, never a list of everything retrieved.
- Do not keep a second memory store (scratch note files, tool-native memory) — it drifts from Recall.

Reinstall: \`recall setup\`. Remove: \`recall setup --uninstall-hooks\`.`;
}
