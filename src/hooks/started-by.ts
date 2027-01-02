import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

// An agent that starts another one in its shell hands it its whole environment, also the name of the app in which a
// person types. So the brief in `claude -p "<brief>"` looks like a message of the user. Only the processes above tell.

export interface ProcessInfo {
  pid: number;
  ppid: number;
  has_terminal: boolean;
  /** The program and its arguments. `ps` prints them in one line, so on a Mac a text with spaces comes in several parts. */
  args: readonly string[];
}

const AGENT = /(?:^|\/)(?:claude|codex(?:-[\w.-]+)?|agy|antigravity)$|\/claude\/versions\/[^/]+$/;
const ANTIGRAVITY = /(?:^|\/)(?:agy|antigravity)$/;
const NODE = /(?:^|\/)(?:node|bun)[\d.]*$/;
const AGENT_SCRIPT = /@anthropic-ai\/claude-code\/|@openai\/codex\//;
/** The desktop app keeps its own one in a folder with a space in its name. */
const DESKTOP_AGENT = /^\/\S+\/Application Support\/Claude\/claude-code\/\S+\/claude(?: |$)/;

function isAgent(args: readonly string[]): boolean {
  const program = args[0] ?? "";
  // Before the script of Node its own options may stand: "node --no-warnings …/cli.js".
  const script = args.slice(1).find((arg) => !arg.startsWith("-")) ?? "";
  return AGENT.test(program)
    || (NODE.test(program) && AGENT_SCRIPT.test(script))
    || DESKTOP_AGENT.test(args.slice(0, 8).join(" "));
}

/** `agy acp` is how an editor and T3 Code start it. They send it one message after the other. */
const isServer = (args: readonly string[]): boolean => ANTIGRAVITY.test(args[0] ?? "") && args[1] === "acp";

/** An app in which a person types sends one message after the other. Of eight real ones each was started like this. */
const takesStream = (args: readonly string[]): boolean =>
  isServer(args) || args.some((arg, at) => arg === "--input-format=stream-json" || (arg === "--input-format" && args[at + 1] === "stream-json"));

/**
 * Whether a program began the session whose hook runs as process `from`. An agent right above another one is its
 * launcher. With a shell or a script between the two, the upper one has started the lower one. When that shell has ended
 * already, nobody stands above. Then it still tells that nobody can type to this one: without a terminal and without a
 * stream of messages it answers once and leaves, like `claude -p "<brief>"`.
 */
export function isStartedByProgram(processes: readonly ProcessInfo[], from: number): boolean {
  const byPid = new Map(processes.map((one) => [one.pid, one]));
  const seen = new Set<number>();
  let hasSession = false;
  let isBetween = false;
  for (let one = byPid.get(from); one && !seen.has(one.pid); one = byPid.get(one.ppid)) {
    seen.add(one.pid);
    if (!isAgent(one.args)) {
      isBetween = hasSession;
      continue;
    }
    if (isBetween || (!hasSession && !one.has_terminal && !takesStream(one.args))) return true;
    hasSession = true;
  }
  return false;
}

/** With one of these `agy` answers a single question and ends. */
const ASKED_ONCE = /^--?(?:p|print|prompt)(?:=|$)/;
/** With one of these it goes on after the first message, and that one can hold any word. */
const GOES_ON = /^--?(?:i|prompt-interactive)(?:=|$)/;
const isAskedOnce = (args: readonly string[]): boolean => ASKED_ONCE.test(args.find((arg) => ASKED_ONCE.test(arg) || GOES_ON.test(arg)) ?? "");

/**
 * Whether a person types in the Antigravity whose hook runs as process `from`: in an app that started `agy acp`, or in a
 * terminal. Null when nobody knows. Its own app runs the hooks, too, and one `agy server` can work for several terminals.
 */
export function isTypedInAntigravity(processes: readonly ProcessInfo[], from: number): boolean | null {
  const byPid = new Map(processes.map((one) => [one.pid, one]));
  let one = byPid.get(from);
  // At most a shell stands between the two.
  for (let up = 0; one && up < 3 && !ANTIGRAVITY.test(one.args[0] ?? ""); up++) one = byPid.get(one.ppid);
  if (!one || !ANTIGRAVITY.test(one.args[0] ?? "")) return null;
  if (isAskedOnce(one.args) || isStartedByProgram(processes, one.pid)) return false;
  return isServer(one.args) || (one.has_terminal && one.args[1] !== "server") ? true : null;
}

/** All processes of this computer. Null when they cannot be read, and on Windows. */
export function readProcesses(): ProcessInfo[] | null {
  try {
    if (process.platform === "linux") return readProc();
    if (process.platform !== "darwin") return null;
    return parsePs(execFileSync("/bin/ps", ["-axo", "pid=,ppid=,tty=,args="], { timeout: 2_000, maxBuffer: 64 * 1024 * 1024, encoding: "utf-8" }));
  } catch {
    return null;
  }
}

/** A Mac writes "??" for a process without a terminal. */
export function parsePs(output: string): ProcessInfo[] {
  return [...output.matchAll(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S.*)$/gm)].map(([, pid, ppid, tty, line]) => ({
    pid: Number(pid), ppid: Number(ppid), has_terminal: !/^[?-]+$/.test(tty!), args: line!.trim().split(/\s+/),
  }));
}

function readProc(): ProcessInfo[] {
  return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((pid) => {
    try {
      // "pid (name) state ppid pgrp session tty ...", and the name can hold anything.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
      const [, ppid, , , tty] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const args = readFileSync(`/proc/${pid}/cmdline`, "utf-8").split("\0").slice(0, -1);
      return [{ pid: Number(pid), ppid: Number(ppid), has_terminal: Number(tty) > 0, args }];
    } catch {
      return []; // It ended meanwhile.
    }
  });
}
