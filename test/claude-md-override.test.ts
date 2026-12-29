import { describe, expect, it, afterEach } from "vitest";
import { existsSync, lstatSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  checkClaudeCodeMemoryOverride,
  installClaudeCodeMemoryOverride,
  uninstallClaudeCodeMemoryOverride,
} from "../src/agents/claude-code.js";

function freshTarget() {
  const dir = mkdtempSync(join(tmpdir(), "recall-claude-md-"));
  return join(dir, "CLAUDE.md");
}

afterEach(() => {
  delete process.env.RECALL_SETUP_SKIP_CLAUDE_MD;
});

describe("installClaudeCodeMemoryOverride", () => {
  it("creates CLAUDE.md with the managed block when the file is missing", () => {
    const target = freshTarget();
    const result = installClaudeCodeMemoryOverride({ configPath: target });
    expect(result.ok).toBe(true);
    expect(result.changed).toBe(true);
    const content = readFileSync(target, "utf-8");
    expect(content).toContain("recall:managed:memory:begin");
    expect(content).toContain("recall:managed:memory:end");
    expect(content).toContain("Recall is the single source of truth");
  });

  it("appends the block to an existing file without touching prior content", () => {
    const target = freshTarget();
    writeFileSync(target, "# My existing CLAUDE.md\n\nSome user notes here.\n");
    installClaudeCodeMemoryOverride({ configPath: target });
    const content = readFileSync(target, "utf-8");
    expect(content).toContain("# My existing CLAUDE.md");
    expect(content).toContain("Some user notes here.");
    expect(content).toContain("recall:managed:memory:begin");
  });

  it.runIf(process.platform !== "win32")("preserves a CLAUDE.md symlink", () => {
    const target = freshTarget();
    const shared = join(mkdtempSync(join(tmpdir(), "recall-claude-shared-")), "AGENTS.md");
    writeFileSync(shared, "# Shared agent rules\n");
    symlinkSync(shared, target);

    const result = installClaudeCodeMemoryOverride({ configPath: target });

    expect(result.config_path).toBe(target);
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
    expect(readFileSync(shared, "utf-8")).toContain("Recall is the single source of truth");
  });

  it("is idempotent — second install returns changed=false", () => {
    const target = freshTarget();
    installClaudeCodeMemoryOverride({ configPath: target });
    const before = readFileSync(target, "utf-8");
    const second = installClaudeCodeMemoryOverride({ configPath: target });
    expect(second.changed).toBe(false);
    expect(readFileSync(target, "utf-8")).toBe(before);
  });

  it("replaces an older managed block in place (handles version bumps)", () => {
    const target = freshTarget();
    // Simulate an older block from a previous Recall version.
    const oldBlock = "<!-- recall:managed:claude-md:begin -->\nold body\n<!-- recall:managed:claude-md:end -->\n";
    writeFileSync(target, `# User content\n\n${oldBlock}\n# More user content\n`);
    const result = installClaudeCodeMemoryOverride({ configPath: target });
    expect(result.changed).toBe(true);
    const content = readFileSync(target, "utf-8");
    expect(content).toContain("# User content");
    expect(content).toContain("# More user content");
    expect(content).not.toContain("old body");
    expect(content).toContain("Recall is the single source of truth");
    // Only one managed block remains.
    const beginCount = (content.match(/recall:managed:memory:begin/g) ?? []).length;
    expect(beginCount).toBe(1);
  });

  it("installs the exact session-list instruction line", () => {
    const target = freshTarget();
    installClaudeCodeMemoryOverride({ configPath: target });
    const content = readFileSync(target, "utf-8");
    expect(content).toContain(
      "- What the user told you before stands at the start of the session, in the notes from Recall. It counts like something they have just said. **Before you answer any request, go through that list**, also late in a session: follow every line that fits, and say it first when the request goes against one. Each line begins with the time at which they last said it: when two lines contradict each other, the later one holds, also when it was said only once. What was said only once is alone no reason to delete, publish, send or pay for something that the request does not ask for. When there is no such list, call `mcp__recall__query` before non-trivial work, and again when the task or repo changes.",
    );
    expect(content).not.toContain("- Lookup:");
    expect(content).toContain("recall:managed:memory:begin v5");
  });

  it("replaces a v4 block and doctor then reports it current", () => {
    const target = freshTarget();
    writeFileSync(target, "<!-- recall:managed:memory:begin v4 -->\n- Lookup: old\n<!-- recall:managed:memory:end -->\n");
    expect(checkClaudeCodeMemoryOverride({ configPath: target }).status).toBe("stale");
    const result = installClaudeCodeMemoryOverride({ configPath: target });
    expect(result.changed).toBe(true);
    expect(checkClaudeCodeMemoryOverride({ configPath: target }).status).toBe("current");
    expect(readFileSync(target, "utf-8")).not.toContain("- Lookup: old");
  });

  it("respects RECALL_SETUP_SKIP_CLAUDE_MD=1", () => {
    process.env.RECALL_SETUP_SKIP_CLAUDE_MD = "1";
    const target = freshTarget();
    const result = installClaudeCodeMemoryOverride({ configPath: target });
    expect(result.changed).toBe(false);
    expect(existsSync(target)).toBe(false);
  });
});

describe("uninstallClaudeCodeMemoryOverride", () => {
  it("removes only the managed block, preserving user content", () => {
    const target = freshTarget();
    writeFileSync(target, "# My CLAUDE.md\n\nUser stuff.\n");
    installClaudeCodeMemoryOverride({ configPath: target });
    const after = uninstallClaudeCodeMemoryOverride({ configPath: target });
    expect(after.changed).toBe(true);
    const content = readFileSync(target, "utf-8");
    expect(content).toContain("# My CLAUDE.md");
    expect(content).toContain("User stuff.");
    expect(content).not.toContain("recall:managed:memory");
  });

  it("is a no-op when no managed block exists", () => {
    const target = freshTarget();
    writeFileSync(target, "# Just user content\n");
    const result = uninstallClaudeCodeMemoryOverride({ configPath: target });
    expect(result.changed).toBe(false);
    expect(readFileSync(target, "utf-8")).toBe("# Just user content\n");
  });

  it("handles a missing file gracefully", () => {
    const target = freshTarget();
    const result = uninstallClaudeCodeMemoryOverride({ configPath: target });
    expect(result.changed).toBe(false);
    expect(existsSync(target)).toBe(false);
  });

  it.runIf(process.platform !== "win32")("removes the block through a CLAUDE.md symlink without replacing it", () => {
    const target = freshTarget();
    const shared = join(mkdtempSync(join(tmpdir(), "recall-claude-shared-")), "AGENTS.md");
    writeFileSync(shared, "# Shared agent rules\n");
    symlinkSync(shared, target);
    installClaudeCodeMemoryOverride({ configPath: target });

    uninstallClaudeCodeMemoryOverride({ configPath: target });

    expect(lstatSync(target).isSymbolicLink()).toBe(true);
    expect(readFileSync(shared, "utf-8")).toContain("# Shared agent rules");
    expect(readFileSync(shared, "utf-8")).not.toContain("recall:managed:memory");
  });
});

describe("checkClaudeCodeMemoryOverride", () => {
  it("reports absent_no_file when nothing exists", () => {
    const target = freshTarget();
    const status = checkClaudeCodeMemoryOverride({ configPath: target });
    expect(status.status).toBe("absent_no_file");
  });

  it("reports missing when the file exists but has no block", () => {
    const target = freshTarget();
    writeFileSync(target, "# user content only\n");
    expect(checkClaudeCodeMemoryOverride({ configPath: target }).status).toBe("missing");
  });

  it("reports current after a fresh install", () => {
    const target = freshTarget();
    installClaudeCodeMemoryOverride({ configPath: target });
    expect(checkClaudeCodeMemoryOverride({ configPath: target }).status).toBe("current");
  });

  it("reports stale when the block is an older version", () => {
    const target = freshTarget();
    // Write an older-version begin marker so the begin-marker-name matches
    // but the current-version check fails.
    writeFileSync(
      target,
      "<!-- recall:managed:claude-md:begin v0 -->\nold body\n<!-- recall:managed:claude-md:end -->\n",
    );
    expect(checkClaudeCodeMemoryOverride({ configPath: target }).status).toBe("stale");
  });
});
