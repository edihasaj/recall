import { type ChildProcess, spawn } from "node:child_process";
import { basename, isAbsolute } from "node:path";
import type { RecallDb } from "../db/client.js";
import { recordUsage } from "./usage.js";

/** Longest time one check may take. Then the own model is asked. */
export const CHECK_TIMEOUT_MS = 120_000;
/** A setting can make it shorter. For longer, the message is not claimed long enough. */
export function checkLimitMs(): number {
  const asked = Number(process.env.RECALL_CHECK_TIMEOUT_MS);
  return asked > 0 ? Math.min(asked, CHECK_TIMEOUT_MS) : CHECK_TIMEOUT_MS;
}
const MOST_CHARACTERS = 200_000;
/** What a program needs to run at all. Keys of Recall are not among it. */
const PASSED_ON = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "SystemRoot", "USERPROFILE", "APPDATA", "LOCALAPPDATA"];

export interface CheckQuestion {
  system: string;
  user: string;
  /** In which agent he typed the message, the folder of the account with which he did, and the project. */
  agent: unknown;
  profile: unknown;
  repo?: string;
}

/**
 * The folder of the account in which he types: "/Users/me/.claude" for "/Users/me/.claude/projects/-x/1.jsonl", and
 * "/Users/me/.gemini" for "/Users/me/.gemini/antigravity-cli/brain/5d1c/.system_generated/logs/transcript_full.jsonl".
 */
export const profileOf = (transcript: string | null | undefined): string | undefined =>
  (/^(.+)[\\/](?:projects|sessions)[\\/]/.exec(transcript ?? "") ?? /^(.+)[\\/][^\\/]+[\\/]brain[\\/][^\\/]+[\\/]\.system_generated[\\/]/.exec(transcript ?? ""))?.[1];

/**
 * What a program of the user answers to this question, for example with a stronger model than his own one. It gets the
 * question as JSON and writes its answer. Null when he has none, or when it gives no answer that `read` can use.
 */
export async function askCheckCommand<T>(
  db: RecallDb,
  question: CheckQuestion,
  task: { id: string; repo: string | null },
  read: (answer: string) => T | null,
): Promise<T | null> {
  const command = process.env.RECALL_CHECK_COMMAND?.trim();
  if (!command) return null;
  const started = Date.now();
  let answer: T | null = null;
  let error = "no answer that can be used";
  try {
    answer = read(await run(command, question));
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  await recordUsage(db, {
    provider: "check", model: basename(command), task_kind: "proofread", task_id: task.id, repo: task.repo,
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost_usd: null },
    duration_ms: Date.now() - started, ok: answer !== null, ...(answer === null ? { error } : {}),
  }).catch(() => undefined);
  return answer;
}

/** The programs at work. Each is in a group of its own, so that what it has started ends with it. */
const atWork = new Set<ChildProcess>();

/** Only once, because later somebody else can have its number. */
function endGroup(child: ChildProcess): void {
  if (!atWork.delete(child)) return;
  try {
    if (process.platform === "win32" || child.pid === undefined) child.kill("SIGKILL");
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    // It has ended by itself.
  }
}

/** When the service ends, no program goes on without it. */
export const endChecks = (): void => atWork.forEach(endGroup);

function run(command: string, question: CheckQuestion): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!isAbsolute(command)) throw new Error("RECALL_CHECK_COMMAND is no absolute path");
    const env = Object.fromEntries(PASSED_ON.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
    const child = spawn(command, [], { env, stdio: ["pipe", "pipe", "ignore"], detached: process.platform !== "win32" });
    atWork.add(child);
    const end = (reason: string): void => {
      reject(new Error(reason));
      endGroup(child);
      // Whoever else still writes to it writes to nobody.
      child.stdout.destroy();
    };
    const late = setTimeout(() => end("it took too long"), checkLimitMs());
    let said = "";
    child.stdout.setEncoding("utf8").on("data", (part: string) => {
      said += part;
      if (said.length > MOST_CHARACTERS) end("it wrote too much");
    });
    child.on("error", () => end("it could not be started"));
    child.on("exit", () => endGroup(child));
    child.on("close", (code) => {
      clearTimeout(late);
      if (code === 0) resolve(said);
      else reject(new Error(`it ended with ${code}`));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify(question));
  });
}
