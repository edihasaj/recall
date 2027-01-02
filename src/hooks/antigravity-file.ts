import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isGivenAtStart } from "../compiler/list-heading.js";
import { lastBytesOf } from "./last-answer.js";

// Antigravity starts its hooks before each call of its model, and they do not say what is new since the call before. A
// message typed while the agent works comes in the middle of a turn. So this reads the file of the conversation, and
// notes how far it was read. Nothing of Recall that takes long to load may be imported here.

/** Of a month of real conversations the longest one had 9 MB. */
const MOST_BYTES = 64 * 1024 * 1024;

/** One line of the file. */
interface Step {
  step_index?: unknown;
  source?: unknown;
  type?: unknown;
  created_at?: unknown;
  content?: unknown;
}

export interface TypedMessage {
  /** When it was typed and which step it is. A later one is greater, also after he went back in the conversation. */
  at: string;
  text: string;
}

export interface Conversation {
  /** What he typed last. Null when the file holds no message. */
  last: TypedMessage | null;
  /** Typed after the message that was read last, the oldest first. */
  fresh: TypedMessage[];
  /** The list of Recall stands where the model can still see it. */
  hasList: boolean;
  /** Where a summary took the place of what stood before it. Empty when there is none. */
  summaryAt: string;
  /** That has just happened, and the model has not answered since. */
  isShortened: boolean;
}

/** Null when the file cannot be read. */
export function readConversation(path: unknown, readUntil: string | null): Conversation | null {
  const end = typeof path === "string" ? lastBytesOf(path, MOST_BYTES).toString("utf-8") : "";
  if (!end) return null;
  const found: Conversation = { last: null, fresh: [], hasList: false, summaryAt: "", isShortened: false };
  const lines = end.split("\n");
  let hasAnswer = false;
  for (let at = lines.length - 1; at >= 0; at--) {
    const line = lines[at]!;
    // Most lines are long and hold what a tool gave back. Only these few are worth reading.
    if (line.includes('"USER_INPUT"')) {
      const message = messageIn(line);
      if (!message) continue;
      found.last ??= message;
      if (readUntil !== null && message.at > readUntil) found.fresh.unshift(message);
      else if (found.summaryAt || found.hasList) break;
    } else if (found.summaryAt) {
      continue; // What stood before the summary is gone for the model.
    } else if (line.includes('"CHECKPOINT"') && stepIn(line)?.type === "CHECKPOINT") {
      found.summaryAt = placeOf(stepIn(line)!);
      found.isShortened = !hasAnswer;
    } else if (!found.hasList && isGivenAtStart(line) && stepIn(line)?.source === "SYSTEM_SDK") {
      found.hasList = true;
    } else if (!hasAnswer && line.includes('"PLANNER_RESPONSE"')) {
      hasAnswer = stepIn(line)?.type === "PLANNER_RESPONSE";
    }
  }
  return found;
}

/** When a step was written and which one it is. */
const placeOf = (step: Step): string => `${String(step.created_at)} ${String(step.step_index).padStart(9, "0")}`;

function stepIn(line: string): Step | null {
  try {
    return Object(JSON.parse(line)) as Step;
  } catch {
    return null; // The first line can be cut off.
  }
}

const REQUEST = "<USER_REQUEST>\n";

/** What the user sent, without the time and the settings that Antigravity writes behind it. */
function messageIn(line: string): TypedMessage | null {
  const step = stepIn(line);
  if (step?.type !== "USER_INPUT" || step.source !== "USER_EXPLICIT" || typeof step.content !== "string") return null;
  const to = step.content.lastIndexOf("\n</USER_REQUEST>");
  const text = step.content.startsWith(REQUEST) && to >= 0 ? step.content.slice(REQUEST.length, to) : step.content;
  return { at: placeOf(step), text };
}

/** The place behind all that was typed until now, for a conversation whose file cannot be read yet. */
export const untilNow = (): string => `${new Date().toISOString().slice(0, 19)}Z ~`;

const FORGET_AFTER_MS = 90 * 86_400_000;

/** One small file for each conversation, because several of them work at the same time. */
const folder = (): string => join(process.env.RECALL_DATA_DIR ?? join(process.env.HOME ?? homedir(), ".recall"), "antigravity");

/** What Recall keeps about one conversation. */
export interface Noted {
  /** The last message that it has read. Null when it does not know the conversation yet. */
  readUntil: string | null;
  /**
   * The summary behind which it gave the notes of the start, empty for the beginning of the conversation. Only for notes
   * that nobody could find again in the file. Null when there were none.
   */
  givenAt: string | null;
}

export function notedAbout(conversation: string): Noted {
  try {
    const [readUntil, givenAt] = readFileSync(join(folder(), conversation), "utf-8").split("\n");
    return { readUntil: readUntil || null, givenAt: givenAt ?? null };
  } catch {
    return { readUntil: null, givenAt: null };
  }
}

/** Two hooks of one conversation can be at work at the same time. What was read stays read, and nobody sees half a file. */
export function note(conversation: string, noted: Noted): void {
  const before = notedAbout(conversation);
  const readUntil = [before.readUntil ?? "", noted.readUntil ?? ""].sort().at(-1)!;
  const givenAt = noted.givenAt ?? before.givenAt;
  mkdirSync(folder(), { recursive: true, mode: 0o700 });
  const path = join(folder(), conversation);
  writeFileSync(`${path}.${process.pid}`, givenAt === null ? readUntil : `${readUntil}\n${givenAt}`, { mode: 0o600 });
  renameSync(`${path}.${process.pid}`, path);
  if (before.readUntil === null) forgetOldOnes();
}

function forgetOldOnes(): void {
  for (const name of readdirSync(folder())) {
    const path = join(folder(), name);
    try {
      if (Date.now() - statSync(path).mtimeMs > FORGET_AFTER_MS) rmSync(path, { force: true });
    } catch {
      // Another conversation has just done the same.
    }
  }
}
