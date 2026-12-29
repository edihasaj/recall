import { eq } from "drizzle-orm";
import type { RecallDb } from "../db/client.js";
import { activityEvents, memoryMaintenanceTasks } from "../db/schema.js";
import { REDACTED } from "../security/redaction.js";
import { mayHoldSecret } from "../security/secret-phrases.js";
import { isFunctionWord } from "../security/secret-values.js";
import type { MaintenanceTask } from "../types.js";
import type { Prompt } from "./dispatcher-prompts.js";

// Passwords that no rule can see. "The ipad unlocks with 140592" has no word for it, and the number looks like any
// other. Only somebody who understands the sentence knows. So the user's own model first names the secrets in a typed
// message, and they are blanked wherever Recall keeps that message. Then it looks for what lasts in it. No other model
// is asked: one that belongs to a company should not get such a message at all.

// These words were measured with 860 invented messages in three languages. It named every one of 280 secrets, and
// nothing in the others. Measure again after a change.
const SYSTEM = [
  "You guard a notebook. A user typed the message below to a coding agent.",
  "Find every secret whose VALUE stands in it: a password, passphrase, PIN, door, lock, alarm or unlock code, recovery code, API key, token or private key.",
  "It counts in any language, and also when no word says what it is, as in 'the ipad unlocks with 1234'.",
  "Copy each value letter by letter as it stands in the message, without the words around it.",
  "These are no secrets: names of people, products, files, settings, variables, branches or hosts; ports, versions, dates, times, amounts, limits, phone numbers and order numbers; commit ids, hashes and ids of things; error codes; the place where a secret is kept; and stand-ins such as [REDACTED], *** or <password>.",
  "Return JSON only.",
].join(" ");

/** The question about this task, or null when there is nothing to ask. */
export function secretQuestion(task: MaintenanceTask): Prompt | null {
  const { raw_prompt: message, secrets_checked: isChecked } = task.payload;
  if (task.kind !== "extract_rules_from_prompt" || isChecked || typeof message !== "string" || !mayHoldSecret(message)) return null;
  const user = `MESSAGE:\n${JSON.stringify(message)}\n\nReturn JSON: {"secrets": [string]}. Return {"secrets": []} when there is none.`;
  return { system: SYSTEM, user, max_output_tokens: 800 };
}

/**
 * Blanks what the model has named, in the task and in the events of the same session, and returns the task as it is now.
 * Null when the answer cannot be used. A value that does not stand in the message is such an answer: the model means
 * something there and has not said where it is.
 */
export function blankNamedSecrets(db: RecallDb, task: MaintenanceTask, answer: unknown): MaintenanceTask | null {
  const named = (answer as { secrets?: unknown } | null)?.secrets;
  if (!Array.isArray(named)) return null;
  const message = String(task.payload.raw_prompt);
  const values = new Set<string>();
  for (const one of named) {
    if (typeof one !== "string") return null;
    const value = one.trim();
    // One or two signs and "the" are no secret, and blanking them would hit the whole session.
    if (value.length < 3 || isFunctionWord(value) || REDACTED.includes(value)) continue;
    const places = placesOf(value, message);
    if (places.length === 0) return null;
    for (const place of places) values.add(place);
  }
  // The events first. When it stops in between, the question comes again.
  const longestFirst = [...values].sort((a, b) => b.length - a.length);
  if (longestFirst.length > 0) blankInEvents(db, task.payload.session_id, longestFirst);
  const payload = { ...blankFields(task.payload, longestFirst), secrets_checked: true };
  db.update(memoryMaintenanceTasks).set({ payload }).where(eq(memoryMaintenanceTasks.id, task.id)).run();
  return { ...task, payload };
}

/** The value as it was typed, wherever it stands. A model may copy it with another dash, quote, space or accent. */
function placesOf(value: string, message: string): string[] {
  const pattern = new RegExp(folded(value).split(/\s+/).map(escaped).join("\\s+"), "giu");
  return [...folded(message).matchAll(pattern)].map(({ 0: found, index }) => message.slice(index, index + found.length));
}

/** Sign for sign, so that a place in it is the same place in the text. */
function folded(text: string): string {
  return Array.from(text, (sign) => {
    if (/[‐-―−]/.test(sign)) return "-";
    if (/[“”„]/.test(sign)) return '"';
    if (/[‘’`´]/.test(sign)) return "'";
    return sign.length === 1 ? sign.normalize("NFD")[0]! : sign;
  }).join("");
}

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}

/** What holds words of the user or of the agent beside him, in a task and in an event. */
const FIELDS = ["text", "raw_prompt", "prev_assistant_turn", "recent_tool_calls", "affects"];

function blankInEvents(db: RecallDb, sessionId: unknown, values: readonly string[]): void {
  if (typeof sessionId !== "string") return;
  const events = db.select({ id: activityEvents.id, request: activityEvents.request, result: activityEvents.result })
    .from(activityEvents)
    .where(eq(activityEvents.session_id, sessionId))
    .all();
  for (const { id, request, result } of events) {
    const next = { request: blankFields(request, values), result: blankFields(result, values) };
    if (next.request === request && next.result === result) continue;
    db.update(activityEvents).set(next).where(eq(activityEvents.id, id)).run();
  }
}

/** The same object when nothing in it changes. */
function blankFields<T>(record: T, values: readonly string[]): T {
  if (!record || typeof record !== "object") return record;
  let next = record as Record<string, unknown>;
  for (const field of FIELDS) {
    const before = next[field];
    const after = blankIn(before, values);
    if (JSON.stringify(after) !== JSON.stringify(before)) next = { ...next, [field]: after };
  }
  return next as T;
}

function blankIn(content: unknown, values: readonly string[]): unknown {
  if (Array.isArray(content)) return content.map((one) => blankIn(one, values));
  if (content && typeof content === "object") {
    return Object.fromEntries(Object.entries(content).map(([name, one]) => [name, blankIn(one, values)]));
  }
  if (typeof content !== "string") return content;
  return values.reduce((text, value) => {
    // "1234" is also a part of 512345. A longer one is the same secret wherever it stands.
    const alone = new RegExp(`(?<![\\p{L}\\p{N}])${escaped(value)}(?![\\p{L}\\p{N}])`, "gu");
    return value.length < 6 && alone.test(text) ? text.replace(alone, REDACTED) : text.replaceAll(value, REDACTED);
  }, content);
}
