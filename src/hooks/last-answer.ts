import { closeSync, fstatSync, readSync } from "node:fs";
import { openWithoutWaiting } from "./open-file.js";

// "not on that one, put it on the other" says nothing by itself. What it is about stands in what the agent wrote before.

/** Behind its last words an agent's file can still hold what a tool gave back. */
const MOST_BYTES = 512 * 1024;
/** What an agent asks stands at the end of what it writes. */
const MOST_CHARS = 1_500;

/** Most lines hold what a tool gave back, and some of them are long. */
const TELLS_SOMETHING = /"assistant"|_call"|"turn_aborted"|"PLANNER_RESPONSE"|\[Request interrupted by user/;

/** Each answer of the model in Antigravity, with its text, its calls of tools, or both. */
const ANTIGRAVITY_SAYS = "PLANNER_RESPONSE";

interface SessionRecord {
  type?: unknown;
  isSidechain?: unknown;
  message?: { content?: unknown };
  payload?: { type?: unknown; role?: unknown; content?: unknown };
  /** Antigravity has no envelope around what it writes. */
  status?: unknown;
  content?: unknown;
  tool_calls?: unknown;
}
interface Part {
  type?: unknown;
  text?: unknown;
}

/**
 * The end of what the agent wrote last, from the file in which Claude Code, Codex or Antigravity keeps the session. Null when it is
 * not there. `asTheEnd` wants it only when the agent stopped there by itself: a mere "no" while it works, or after he
 * stopped it, may be about what it does and not about what it had asked.
 */
export function lastAnswerIn(transcriptPath: unknown, asTheEnd = false, mostChars: number = MOST_CHARS): string | null {
  if (typeof transcriptPath !== "string" || !transcriptPath.endsWith(".jsonl")) return null;
  const lines = endOf(transcriptPath).split("\n");
  for (let at = lines.length - 1; at >= 0; at--) {
    const record = TELLS_SOMETHING.test(lines[at]!) ? recordIn(lines[at]!) : null;
    // An agent that works for this one speaks to it, and not to the user.
    if (!record || record.isSidechain === true) continue;
    if (asTheEnd && isNoEnd(record)) return null;
    const text = answerIn(record).trim();
    if (text) return atMost(text, mostChars);
  }
  return null;
}

/** The end of a long text. */
export const atMost = (text: string, mostChars: number = MOST_CHARS): string =>
  text.length <= mostChars ? text : `…${text.slice(1 - mostChars)}`;

function recordIn(line: string): SessionRecord | null {
  try {
    return JSON.parse(line);
  } catch {
    return null; // The first line is cut off, and the last one may still be written.
  }
}

/** A call of a tool, or that the user stopped the agent. */
function isNoEnd({ type, message, payload, status, tool_calls }: SessionRecord): boolean {
  if (type === ANTIGRAVITY_SAYS) return status === "CANCELED" || partsOf(tool_calls).length > 0;
  if (type === "assistant") return partsOf(message?.content).some((part) => part.type === "tool_use");
  if (type === "user") return partsOf(message?.content).some(({ text }) => typeof text === "string" && text.startsWith("[Request interrupted by user"));
  return /_call$|^turn_aborted$/.test(String(payload?.type));
}

/** Only what the agent says has a text. A thought and a call of a tool have other fields. */
function answerIn({ type, message, payload, content: said }: SessionRecord): string {
  const content = type === ANTIGRAVITY_SAYS ? said : type === "assistant" ? message?.content : payload?.role === "assistant" ? payload.content : null;
  if (typeof content === "string") return content;
  return partsOf(content).flatMap(({ text }) => (typeof text === "string" ? [text] : [])).join("\n");
}

const partsOf = (content: unknown): Part[] => (Array.isArray(content) ? content.filter(Boolean) : []);

const endOf = (path: string): string => lastBytesOf(path, MOST_BYTES).toString("utf-8");

/** What an agent has written last into the file of its session. Nothing when it cannot be read. */
export function lastBytesOf(path: string, most: number): Buffer {
  let file: number | undefined;
  try {
    file = openWithoutWaiting(path);
    const { size } = fstatSync(file);
    const end = Buffer.allocUnsafe(Math.min(size, most));
    return end.subarray(0, readSync(file, end, 0, end.length, size - end.length));
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (file !== undefined) closeSync(file);
  }
}
