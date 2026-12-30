import { closeSync, fstatSync, readSync } from "node:fs";
import { openWithoutWaiting } from "./open-file.js";

// "not on that one, put it on the other" says nothing by itself. What it is about stands in what the agent wrote before.

/** Behind its last words an agent's file can still hold what a tool gave back. */
const MOST_BYTES = 512 * 1024;
/** What an agent asks stands at the end of what it writes. */
const MOST_CHARS = 1_500;

/** The end of what the agent wrote last, from the file in which Claude Code or Codex keeps the session. Null when it is not there. */
export function lastAnswerIn(transcriptPath: unknown): string | null {
  if (typeof transcriptPath !== "string" || !transcriptPath.endsWith(".jsonl")) return null;
  const lines = endOf(transcriptPath).split("\n");
  for (let at = lines.length - 1; at >= 0; at--) {
    const text = lines[at]!.includes('"assistant"') ? answerIn(lines[at]!).trim() : "";
    if (text) return text.length <= MOST_CHARS ? text : `…${text.slice(1 - MOST_CHARS)}`;
  }
  return null;
}

/** What one line of the file holds of the agent's own words. An agent that works for this one speaks to it, and not to the user. */
function answerIn(line: string): string {
  let record: { type?: unknown; isSidechain?: unknown; message?: { content?: unknown }; payload?: { role?: unknown; content?: unknown } } | null;
  try {
    record = JSON.parse(line);
  } catch {
    return ""; // The first line is cut off, and the last one may still be written.
  }
  const { type, payload } = record ?? {};
  if (type === "assistant") return record!.isSidechain === true ? "" : wordsOf(record!.message?.content);
  return payload?.role === "assistant" ? wordsOf(payload.content) : "";
}

/** Only what it says has a text. A thought and a call of a tool have other fields. */
function wordsOf(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.flatMap((part: { text?: unknown } | null) => (typeof part?.text === "string" ? [part.text] : [])).join("\n") : "";
}

function endOf(path: string): string {
  let file: number | undefined;
  try {
    file = openWithoutWaiting(path);
    const { size } = fstatSync(file);
    const end = Buffer.alloc(Math.min(size, MOST_BYTES));
    return end.toString("utf-8", 0, readSync(file, end, 0, end.length, size - end.length));
  } catch {
    return "";
  } finally {
    if (file !== undefined) closeSync(file);
  }
}
