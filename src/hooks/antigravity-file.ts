import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  /** A summary has just taken the place of the conversation, and the model has not answered since. */
  isShortened: boolean;
}

/** Null when the file cannot be read. */
export function readConversation(path: unknown, readUntil: string | null): Conversation | null {
  const end = typeof path === "string" ? lastBytesOf(path, MOST_BYTES).toString("utf-8") : "";
  if (!end) return null;
  const found: Conversation = { last: null, fresh: [], hasList: false, isShortened: false };
  const lines = end.split("\n");
  let hasAnswer = false;
  let hasSummary = false;
  for (let at = lines.length - 1; at >= 0; at--) {
    const line = lines[at]!;
    // Most lines are long and hold what a tool gave back. Only these few are worth reading.
    if (line.includes('"USER_INPUT"')) {
      const message = messageIn(line);
      if (!message) continue;
      found.last ??= message;
      if (readUntil !== null && message.at > readUntil) found.fresh.unshift(message);
      else if (hasSummary || found.hasList) break;
    } else if (hasSummary) {
      continue; // What stood before the summary is gone for the model.
    } else if (line.includes('"CHECKPOINT"') && stepIn(line)?.type === "CHECKPOINT") {
      hasSummary = true;
      found.isShortened = !hasAnswer;
    } else if (!found.hasList && isGivenAtStart(line) && stepIn(line)?.source === "SYSTEM_SDK") {
      found.hasList = true;
    } else if (!hasAnswer && line.includes('"PLANNER_RESPONSE"')) {
      hasAnswer = stepIn(line)?.type === "PLANNER_RESPONSE";
    }
  }
  return found;
}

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
  return { at: `${String(step.created_at)} ${String(step.step_index).padStart(9, "0")}`, text };
}

const FORGET_AFTER_MS = 90 * 86_400_000;

/** One small file for each conversation, because several of them work at the same time. */
const folder = (): string => join(process.env.RECALL_DATA_DIR ?? join(process.env.HOME ?? homedir(), ".recall"), "antigravity");

/** The last message of this conversation that Recall has read. Null for a conversation that it does not know yet. */
export function readUntilIn(conversation: string): string | null {
  try {
    return readFileSync(join(folder(), conversation), "utf-8").trim() || null;
  } catch {
    return null;
  }
}

export function noteReadUntil(conversation: string, at: string): void {
  const isNew = readUntilIn(conversation) === null;
  mkdirSync(folder(), { recursive: true, mode: 0o700 });
  writeFileSync(join(folder(), conversation), at, { mode: 0o600 });
  if (isNew) forgetOldOnes();
}

function forgetOldOnes(): void {
  for (const name of readdirSync(folder())) {
    const path = join(folder(), name);
    if (Date.now() - statSync(path).mtimeMs > FORGET_AFTER_MS) rmSync(path, { force: true });
  }
}
