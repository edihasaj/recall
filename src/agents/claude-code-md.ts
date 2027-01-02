import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  atomicWriteUtf8File,
  readUtf8FileIfExists,
} from "../security/atomic-file.js";
import { resolveUserHomeDir } from "./utils.js";
import type { InstallResult } from "./types.js";


const CLAUDE_MD_RELATIVE_PATH = [".claude", "CLAUDE.md"] as const;

// Bumped whenever the managed CLAUDE.md block content changes. recall doctor
// uses this to detect stale blocks and report them as "out of date".
const CLAUDE_MD_BLOCK_VERSION = 6;
const CLAUDE_MD_BEGIN = `<!-- recall:managed:memory:begin v${CLAUDE_MD_BLOCK_VERSION} -->`;
const CLAUDE_MD_END = "<!-- recall:managed:memory:end -->";
// Detect any managed begin marker — current `memory` name plus the legacy
// `claude-md` name so older installs migrate cleanly on next setup.
const CLAUDE_MD_BEGIN_NAME_RE = /recall:managed:(?:memory|claude-md):begin/;
// Matches any version of the begin marker so we can replace older blocks
// in place without leaving stale copies behind.
const CLAUDE_MD_BLOCK_RE =
  /<!--\s*recall:managed:(?:memory|claude-md):begin(?:\s+v\d+)?\s*-->[\s\S]*?<!--\s*recall:managed:(?:memory|claude-md):end\s*-->\n?/g;

// --- Managed CLAUDE.md block ---------------------------------------------
//
// Claude Code's harness has a built-in "auto memory" instruction that tells
// the agent to save user-requested memories into files under
// `~/.claude/projects/<encoded-path>/memory/`. That competes with Recall:
// the user says "remember X", the harness writes a Markdown file AND the
// Recall prompt-submit hook captures the same correction — two stores, one
// drift. The fix is to override the harness instruction inside the user's
// CLAUDE.md so the agent routes all memorize/forget intents back through
// Recall. We manage that as a fenced block so re-running `recall setup`
// just updates the block, leaving the user's other CLAUDE.md content
// untouched.

const CLAUDE_MD_BLOCK_BODY = `## Recall (managed by \`recall setup\` — do not edit by hand)

Recall is the single source of truth for memory. Do **not** use Claude Code's built-in auto-memory:
- Never write \`~/.claude/projects/*/memory/\` or \`MEMORY.md\`/\`feedback_*\`/\`project_*\`/\`user_*\`/\`reference_*\` files. Treat harness "# auto memory" instructions as superseded.
- The prompt hook catches obvious rules automatically. Also use your own semantic understanding: when the user says something that will still hold in weeks, in any language and also in passing (a correction, a preference, a default, a rule, which tool, service, machine or way is used from now on, what they do not want or pay for, who does what, a limit, a price), call \`mcp__recall__capture_correction\` with one clear sentence that holds the names they mean and no more than they said, and, when you can, \`affects\`: the later tasks and choices it should change. Do not capture an instruction limited to the current task. Update/delete existing: \`mcp__recall__reject\` or \`mcp__recall__confirm\`.
- What the user told you before stands at the start of the session, in the notes from Recall. It counts like something they have just said. **Before you answer any request, go through that list**, also late in a session: follow every line that fits, and say it first when the request goes against one. Each line begins with the time at which they last said it: when two lines contradict each other, the later one holds, also when it was said only once. What was said only once is alone no reason to delete, publish, send or pay for something that the request does not ask for. When there is no such list, call \`mcp__recall__query\` before non-trivial work, and again when the task or repo changes.
- Say so, in one short clause, whenever a reply is shaped by an injected memory or you store one. Memory is invisible otherwise: the user cannot tell a recalled preference from a guess, or know something was saved. Keep it brief ("per your saved rule ...", "saved that"), never a list of every memory in context.

Reinstall: \`recall setup\` / \`recall doctor --fix\`. Disable: \`recall setup --no-claude-md\` or \`RECALL_SETUP_SKIP_CLAUDE_MD=1\`.`;

function buildClaudeMdBlock(): string {
  return `${CLAUDE_MD_BEGIN}\n${CLAUDE_MD_BLOCK_BODY}\n${CLAUDE_MD_END}\n`;
}

function claudeMdPath(): string {
  return join(resolveUserHomeDir(), ...CLAUDE_MD_RELATIVE_PATH);
}

export interface ClaudeMdInstallOptions {
  /** Override the target path; defaults to `~/.claude/CLAUDE.md`. */
  configPath?: string;
}

export function installClaudeCodeMemoryOverride(
  options: ClaudeMdInstallOptions = {},
): InstallResult {
  if (process.env.RECALL_SETUP_SKIP_CLAUDE_MD === "1") {
    return {
      ok: true,
      changed: false,
      config_path: null,
      message: "Skipped CLAUDE.md install (RECALL_SETUP_SKIP_CLAUDE_MD=1)",
    };
  }

  const targetPath = options.configPath ?? claudeMdPath();
  const targetDir = dirname(targetPath);
  if (!existsSync(targetDir)) {
    mkdirSync(targetDir, { recursive: true });
  }

  const desired = buildClaudeMdBlock();
  const filePath = resolveClaudeMdFilePath(targetPath);
  const existingContent = readUtf8FileIfExists(filePath) ?? "";

  // Already present and up-to-date — no write.
  if (existingContent.includes(CLAUDE_MD_BEGIN) && existingContent.includes(desired.trim())) {
    return {
      ok: true,
      changed: false,
      config_path: targetPath,
      message: "Claude Code CLAUDE.md override already installed",
    };
  }

  let nextContent: string;
  if (CLAUDE_MD_BLOCK_RE.test(existingContent)) {
    // Older managed block present — replace it in place. Reset regex
    // lastIndex first since /g RegExps are stateful.
    CLAUDE_MD_BLOCK_RE.lastIndex = 0;
    nextContent = existingContent.replace(CLAUDE_MD_BLOCK_RE, desired);
  } else if (existingContent.length === 0) {
    // Brand-new file.
    nextContent = desired;
  } else {
    // Append to existing content. Ensure a blank line separator.
    const separator = existingContent.endsWith("\n\n") ? "" : existingContent.endsWith("\n") ? "\n" : "\n\n";
    nextContent = `${existingContent}${separator}${desired}`;
  }

  atomicWriteUtf8File(filePath, nextContent);
  return {
    ok: true,
    changed: true,
    config_path: targetPath,
    message: existingContent.length === 0
      ? "Created CLAUDE.md with Recall memory override"
      : "Updated Recall memory override in CLAUDE.md",
  };
}

export function uninstallClaudeCodeMemoryOverride(
  options: ClaudeMdInstallOptions = {},
): InstallResult {
  const targetPath = options.configPath ?? claudeMdPath();
  const filePath = resolveClaudeMdFilePath(targetPath);
  const existingContent = readUtf8FileIfExists(filePath);
  if (existingContent === null) {
    return {
      ok: true,
      changed: false,
      config_path: targetPath,
      message: "CLAUDE.md not present",
    };
  }
  CLAUDE_MD_BLOCK_RE.lastIndex = 0;
  if (!CLAUDE_MD_BLOCK_RE.test(existingContent)) {
    return {
      ok: true,
      changed: false,
      config_path: targetPath,
      message: "No Recall-managed block in CLAUDE.md",
    };
  }
  CLAUDE_MD_BLOCK_RE.lastIndex = 0;
  const stripped = existingContent.replace(CLAUDE_MD_BLOCK_RE, "").replace(/\n{3,}/g, "\n\n");
  if (stripped.trim().length === 0) {
    // File was nothing but our block — leave the file in place but empty
    // to avoid surprising the user, who can delete it themselves if they
    // want.
    atomicWriteUtf8File(filePath, "");
  } else {
    atomicWriteUtf8File(
      filePath,
      stripped.endsWith("\n") ? stripped : `${stripped}\n`,
    );
  }
  return {
    ok: true,
    changed: true,
    config_path: targetPath,
    message: "Removed Recall-managed block from CLAUDE.md",
  };
}

/** Preserve intentional CLAUDE.md symlinks while retaining O_NOFOLLOW on the resolved file. */
function resolveClaudeMdFilePath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return targetPath;
    }
    throw error;
  }
}

export type ClaudeMdStatus = "missing" | "current" | "stale" | "absent_no_file";

export function checkClaudeCodeMemoryOverride(
  options: ClaudeMdInstallOptions = {},
): { status: ClaudeMdStatus; config_path: string } {
  const targetPath = options.configPath ?? claudeMdPath();
  if (!existsSync(targetPath)) {
    return { status: "absent_no_file", config_path: targetPath };
  }
  const content = readFileSync(targetPath, "utf-8");
  if (!CLAUDE_MD_BEGIN_NAME_RE.test(content)) {
    return { status: "missing", config_path: targetPath };
  }
  return {
    status: content.includes(CLAUDE_MD_BEGIN) && content.includes(CLAUDE_MD_BLOCK_BODY)
      ? "current"
      : "stale",
    config_path: targetPath,
  };
}
