import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { claudePromptWriter } from "../src/hooks/prompt-writer.js";
import { isStartedByProgram, parsePs, readProcesses, type ProcessInfo } from "../src/hooks/started-by.js";

const HOOK = 100;
/** The processes from the hook upwards, as one command line each. One that ends with "@" has a terminal. */
const chain = (...lines: string[]): ProcessInfo[] => lines.map((line, at) => ({
  pid: HOOK + at, ppid: at === lines.length - 1 ? 1 : HOOK + at + 1, has_terminal: line.endsWith("@"), args: line.replace(/ ?@$/, "").split(" "),
}));
const isProgram = (...lines: string[]) => isStartedByProgram(chain("/bin/sh -c recall hook prompt", ...lines), HOOK);

// As T3 Code and a person start it, and as an agent does in its shell.
const IN_AN_APP = "/Users/u/.local/bin/claude --output-format stream-json --verbose --input-format stream-json --model m --resume s1";
const ASKED_ONCE = "claude -p --model m Write the release notes of the shop.";
/** It gets its messages like the one in an app, so only what stands above it tells. */
const FOR_A_SCRIPT = "claude --input-format stream-json --output-format stream-json";

describe("an agent above another one", () => {
  it.each([
    ["a shell", [FOR_A_SCRIPT, "/bin/zsh -c claude --model m", IN_AN_APP, "T3 Code"]],
    ["several processes", [FOR_A_SCRIPT, "python3 run.py", "/bin/bash run.sh", IN_AN_APP, "T3 Code"]],
    ["a runner, from Codex", [FOR_A_SCRIPT, "node /opt/routed/cli.js run", "zsh", "/opt/codex/codex-aarch64-apple-darwin app-server", "T3 Code"]],
    ["a shell, from Codex by npm", [FOR_A_SCRIPT, "zsh", "node /usr/lib/node_modules/@openai/codex/bin/codex.js", "zsh @"]],
    ["a shell, from Node with an option of its own", [FOR_A_SCRIPT, "zsh", "node --no-warnings --max-old-space-size=8192 /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js --resume s1", "zsh @"]],
    ["a shell, from a version of its own", [FOR_A_SCRIPT, "zsh", "/home/u/.local/share/claude/versions/2.1.299 --resume s1", "zsh @"]],
    ["a shell that calls the script itself", [FOR_A_SCRIPT, "/bin/sh -c /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js --resume s1", IN_AN_APP, "T3 Code"]],
    ["a shell, from the desktop app", [FOR_A_SCRIPT, "zsh", "/Users/u/Library/Application Support/Claude/claude-code/2.1.299/4fa9/claude.app/Contents/MacOS/claude --verbose"]],
  ])("has started it when %s stands between them", (_, lines) => {
    expect(isProgram(...lines)).toBe(true);
  });

  it.each([
    ["T3 Code", [IN_AN_APP, "node server.js", "/Applications/T3 Code.app/Contents/MacOS/T3 Code"]],
    ["a terminal", ["claude @", "-zsh @", "login @"]],
    ["a script of his own", ["claude @", "/bin/sh /Users/u/bin/claude-work @", "-zsh @"]],
    ["a window of the service that keeps the sessions of Claude", ["claude --resume s1 @", "claude daemon run"]],
    ["a launcher", ["claude @", "node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js @", "zsh @"]],
    ["the desktop app", ["/Users/u/Library/Application Support/Claude/claude-code/2.1.299/4fa9/claude.app/Contents/MacOS/claude --output-format stream-json --verbose --input-format stream-json", "/Applications/Claude.app/Contents/MacOS/Claude"]],
  ])("is not there when a person begins it in %s", (_, lines) => {
    expect(isProgram(...lines)).toBe(false);
  });
});

describe("an agent whose shell has ended", () => {
  it.each([
    ASKED_ONCE,
    "claude --model m --print Write the notes.",
    "node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js -p Write the notes.",
    "/Users/u/Library/Application Support/Claude/claude-code/2.1.299/4fa9/claude.app/Contents/MacOS/claude --model m -p Write the notes.",
    "claude --allowedTools Bash Read Edit -p Write the notes.",
    "claude --append-system-prompt You are a reviewer. -p Write the notes.",
    "claude Write the notes. -p",
    "claude Write the notes.",
    "claude -p Why does --input-format fail with a text?",
  ])("still tells when nobody can type to it: %s", (line) => {
    expect(isProgram(line)).toBe(true);
  });

  it.each([
    ["in a terminal", `${ASKED_ONCE} @`],
    ["for an app that sends one message after the other", "claude -p --input-format stream-json --verbose"],
    ["for one that writes the option in another way", "claude --append-system-prompt You are kind. --input-format=stream-json"],
  ])("but not %s", (_, line) => {
    expect(isProgram(line)).toBe(false);
  });
});

it("what cannot be followed to an agent says nothing", () => {
  expect(isStartedByProgram([], HOOK)).toBe(false);
  expect(isStartedByProgram([{ pid: HOOK, ppid: 7, has_terminal: false, args: ["sh"] }], HOOK)).toBe(false);
  const loop = [{ pid: HOOK, ppid: 101, has_terminal: false, args: ["sh"] }, { pid: 101, ppid: HOOK, has_terminal: false, args: ["sh"] }];
  expect(isStartedByProgram(loop, HOOK)).toBe(false);
});

it("reads what `ps` prints on a Mac, where ?? is no terminal", () => {
  const output = ["  100    99 ??       /bin/sh -c recall hook prompt", "   99     1 ??       claude -p Write it.", "98765 1 ttys003  -zsh", ""].join("\n");
  expect(parsePs(output)).toEqual([
    { pid: 100, ppid: 99, has_terminal: false, args: ["/bin/sh", "-c", "recall", "hook", "prompt"] },
    { pid: 99, ppid: 1, has_terminal: false, args: ["claude", "-p", "Write", "it."] },
    { pid: 98765, ppid: 1, has_terminal: true, args: ["-zsh"] },
  ]);
  expect(isStartedByProgram(parsePs(output), 100)).toBe(true);
});

it.skipIf(process.platform === "win32")("finds this process and a child of it among the real ones", () => {
  const own = readProcesses()!.find(({ pid }) => pid === process.pid)!;
  expect(own).toMatchObject({ ppid: process.ppid });
  const script = `import(${JSON.stringify(new URL("../src/hooks/started-by.ts", import.meta.url).href)}).then(({ readProcesses }) => process.stdout.write(JSON.stringify(readProcesses().find(({ pid }) => pid === process.pid))))`;
  const child = spawnSync(process.execPath, ["--import", "tsx", "-e", script, "a b"], { encoding: "utf-8" });
  expect(JSON.parse(child.stdout)).toMatchObject({ ppid: process.pid, args: expect.arrayContaining(["--import", "tsx"]) });
});

describe("who writes in Claude Code", () => {
  const writer = (start: string, ...lines: string[]) =>
    claudePromptWriter({ CLAUDE_CODE_ENTRYPOINT: start }, () => [{ pid: process.ppid, ppid: HOOK, has_terminal: false, args: ["sh"] }, ...chain(...lines)]);

  it("a program, when an agent started it and it only inherited the name of the app", () => {
    expect(writer("t3-code", ASKED_ONCE, "zsh", IN_AN_APP)).toBe("program");
    expect(writer("t3-code", IN_AN_APP, "node server.js")).toBe("person");
  });

  it("only the name tells when the processes cannot be read, and nothing else is looked at for the name of a program", () => {
    expect(claudePromptWriter({ CLAUDE_CODE_ENTRYPOINT: "cli" }, () => null)).toBe("person");
    for (const [start, who] of [["sdk-cli", "program"], ["sdk-ts", null]] as const) {
      expect(claudePromptWriter({ CLAUDE_CODE_ENTRYPOINT: start }, () => { throw new Error("read"); })).toBe(who);
    }
  });
});
