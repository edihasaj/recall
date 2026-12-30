import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  installClaudeCodeHooks,
  uninstallClaudeCodeHooks,
} from "../src/agents/claude-code.js";
import {
  writeCodexHooksJson,
  removeCodexHooksJson,
} from "../src/agents/codex-hooks.js";
import { inspectAgentInstalls } from "../src/doctor/report-agents.js";

function tempHome() {
  return mkdtempSync(join(tmpdir(), "recall-session-list-install-"));
}

const claudeOptions = { cliPath: "/usr/local/bin/recall", nodePath: "/usr/bin/node" };
const codexOptions = { cliPath: "/usr/local/bin/recall", nodePath: "/usr/bin/node" };

describe("session list hook installation", () => {
  it("Claude Code install writes session-list parts 2-4 and uninstall removes them", () => {
    const home = tempHome();
    const configPath = join(home, ".claude", "settings.json");
    installClaudeCodeHooks({ ...claudeOptions, configPath });
    const installed = JSON.parse(readFileSync(configPath, "utf-8"));
    const commands = JSON.stringify(installed.hooks.SessionStart);
    for (const part of [2, 3, 4]) {
      expect(commands).toContain(`hook session-list --part ${part}`);
    }
    expect(commands).toContain("hook session-start");
    uninstallClaudeCodeHooks({ configPath });
    expect(readFileSync(configPath, "utf-8")).not.toContain("session-list");
  });

  it("Codex install writes session-list parts 2-4 and removal removes them", () => {
    const home = tempHome();
    const hooksPath = join(home, ".codex", "hooks.json");
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeCodexHooksJson(hooksPath, codexOptions as never);
    const installed = readFileSync(hooksPath, "utf-8");
    for (const part of [2, 3, 4]) {
      expect(installed).toContain(`hook session-list --part ${part}`);
    }
    removeCodexHooksJson(hooksPath);
    expect(readFileSync(hooksPath, "utf-8")).not.toContain("session-list");
  });

  it("an older Claude Code installation gains the extra parts on reinstall", () => {
    const home = tempHome();
    const configPath = join(home, ".claude", "settings.json");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      hooks: {
        SessionStart: [{
          matcher: "startup|resume|clear|compact",
          hooks: [{
            type: "command",
            command: "'/usr/bin/node' '/usr/local/bin/recall' hook session-start --agent claude-code --claude-code-stdin # recall:managed:claude-code:session-start",
          }],
        }],
      },
    }, null, 2));
    installClaudeCodeHooks({ ...claudeOptions, configPath });
    const commands = readFileSync(configPath, "utf-8");
    for (const part of [2, 3, 4]) expect(commands).toContain(`hook session-list --part ${part}`);
    expect(commands).toContain("hook session-start");
  });

  it("doctor says one line about older hooks that predate the session list", () => {
    const home = tempHome();
    const configPath = join(home, ".claude", "settings.json");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      hooks: {
        SessionStart: [{
          matcher: "startup|resume|clear|compact",
          hooks: [{
            type: "command",
            command: "'/usr/bin/node' '/usr/local/bin/recall' hook session-start --agent claude-code --claude-code-stdin # recall:managed:claude-code:session-start",
          }],
        }],
      },
    }, null, 2));
    const entry = inspectAgentInstalls(home).find((e) => e.agent === "claude-code")!;
    const sessionListNotes = entry.notes.filter((n) => n.includes("session list"));
    expect(sessionListNotes).toHaveLength(1);
    expect(sessionListNotes[0]).toContain("recall setup");
  });

  it("doctor says one line about older hooks that do not see cards of questions, and nothing about new ones", () => {
    const home = tempHome();
    const configPath = join(home, ".claude", "settings.json");
    const notes = () => inspectAgentInstalls(home).find((e) => e.agent === "claude-code")!.notes.filter((n) => n.includes("cards of questions"));
    installClaudeCodeHooks({ ...claudeOptions, configPath });
    expect(notes()).toEqual([]);
    writeFileSync(configPath, readFileSync(configPath, "utf-8").replaceAll("|AskUserQuestion", ""));
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).toContain("recall setup");
  });

  it("doctor says the same about older hooks of Codex, and nothing about new ones", () => {
    const home = tempHome();
    const codexHome = join(home, ".codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "config.toml"), "[features]\nhooks = true\n");
    const hooksPath = join(codexHome, "hooks.json");
    writeCodexHooksJson(hooksPath, codexOptions as never);
    const notes = () => inspectAgentInstalls(home).filter((e) => e.agent === "codex").flatMap((e) => e.notes)
      .filter((n) => n.includes("predate the session list"));
    expect(notes()).toEqual([]);
    writeFileSync(hooksPath, readFileSync(hooksPath, "utf-8").replaceAll("session-list", "another-hook"));
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).toContain("recall setup");
  });

  it("doctor stays quiet about the session list after a fresh install", () => {
    const home = tempHome();
    installClaudeCodeHooks({ ...claudeOptions, configPath: join(home, ".claude", "settings.json") });
    const entry = inspectAgentInstalls(home).find((e) => e.agent === "claude-code")!;
    expect(entry.notes.some((n) => n.includes("predate the session list"))).toBe(false);
  });
});
