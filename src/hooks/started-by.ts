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

const AGENT = /(?:^|\/)(?:claude|codex(?:-[\w.-]+)?)$|\/claude\/versions\/[^/]+$/;
const NODE = /(?:^|\/)(?:node|bun)[\d.]*$/;
const AGENT_SCRIPT = /@anthropic-ai\/claude-code\/|@openai\/codex\//;
/** The desktop app keeps its own one in a folder with a space in its name. */
const DESKTOP_AGENT = /^\/\S+\/Application Support\/Claude\/claude-code\/\S+\/claude(?: |$)/;

function isAgent(args: readonly string[]): boolean {
  const program = args[0] ?? "";
  return AGENT.test(program)
    || (NODE.test(program) && AGENT_SCRIPT.test(args[1] ?? ""))
    || DESKTOP_AGENT.test(args.slice(0, 8).join(" "));
}

/** Behind these may stand several words. */
const WITH_SEVERAL = /^--(?:allowed-?tools|disallowed-?tools|tools|add-dir|mcp-config|betas|plugin-dir)$/i;

/** Where the options of Claude begin: behind the program, behind the script that Node runs, or behind a path with a space in it. */
function optionsOf(args: readonly string[]): readonly string[] {
  if (NODE.test(args[0] ?? "")) return args.slice(2);
  const end = DESKTOP_AGENT.test(args.slice(0, 8).join(" ")) ? args.findIndex((arg) => arg.endsWith("/claude")) : 0;
  return args.slice(end + 1);
}

/**
 * `claude -p` answers once and leaves. An app that keeps a conversation going with it sends the messages as a stream.
 * Behind two words in a row stands free text, and "what does mkdir -p do" has no option in it.
 */
function isAskedOnce(args: readonly string[]): boolean {
  if (args.includes("--input-format")) return false;
  let option = "";
  let words = 1;
  for (const arg of optionsOf(args)) {
    if (arg === "-p" || arg === "--print") return true;
    if (arg.startsWith("-")) [option, words] = [arg, 0];
    else if (++words > 1 && !WITH_SEVERAL.test(option)) return false;
  }
  return false;
}

/**
 * Whether a program began the session whose hook runs as process `from`. An agent right above another one is its
 * launcher. With a shell or a script between the two, the upper one has started the lower one. When its shell has ended
 * already, nobody stands above, and a `claude -p` without a terminal still tells.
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
    if (isBetween || (!hasSession && !one.has_terminal && isAskedOnce(one.args))) return true;
    hasSession = true;
  }
  return false;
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
