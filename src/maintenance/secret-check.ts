import { and, eq, gte, ne, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import { activityEvents, historySnippets, hookCalls, memoryMaintenanceTasks, memoryValueEvents } from "../db/schema.js";
import { blankValues, escaped, rememberNamed } from "../security/named-secrets.js";
import { REDACTED } from "../security/redaction.js";
import { isTelling, mayHoldSecret } from "../security/secret-phrases.js";
import { isFunctionWord } from "../security/secret-values.js";
import type { MaintenanceTask } from "../types.js";
import { targetKey } from "./task-queue.js";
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
 * Blanks what the model has named wherever Recall keeps words of this session, and returns the task as it is now.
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
    // One or two signs and "the" are no secret.
    if (value.length < 3 || isFunctionWord(value) || REDACTED.includes(value)) continue;
    const typed = asTyped(value, message);
    if (!typed) return null;
    for (const place of typed) values.add(place);
  }
  const longestFirst = [...values].sort((a, b) => b.length - a.length);
  const payload: MaintenanceTask["payload"] = { ...blankFields(task.payload, longestFirst), secrets_checked: true };
  const next = { ...task, payload };
  if (longestFirst.length > 0) {
    // Everything else first. When it stops in between, the question comes again.
    blankInSession(db, task, message, longestFirst);
    // The old id was made of the message, so whoever knows the rest of it could find out the number that is gone.
    payload.prompt_id = randomUUID();
    next.target_key = targetKey(task.kind, String(payload.prompt_id));
  }
  db.update(memoryMaintenanceTasks).set({ payload, target_key: next.target_key }).where(eq(memoryMaintenanceTasks.id, task.id)).run();
  return next;
}

/**
 * The value as it was typed, at each place where it stands on its own. A model may copy it with another dash, quote,
 * space or accent. When it has copied only a part of a longer number or password, all of that counts. A part of an
 * ordinary word is nothing. Null when it is not there at all.
 */
function asTyped(value: string, message: string): string[] | null {
  if (value.length > message.length) return null;
  const pattern = new RegExp(folded(value).split(/\s+/).map(escaped).join("\\s+"), "giu");
  const isInWord = (at: number): boolean => /[\p{L}\p{N}]/u.test(message[at] ?? " ");
  const places = [...folded(message).matchAll(pattern)].map(({ 0: found, index }) => {
    let [start, end] = [index, index + found.length];
    if (isInWord(start)) while (isInWord(start - 1)) start -= 1;
    if (isInWord(end - 1)) while (isInWord(end)) end += 1;
    return { text: message.slice(start, end), isWhole: end - start === found.length };
  });
  if (places.length === 0) return null;
  const whole = places.filter(({ isWhole }) => isWhole);
  return (whole.length > 0 ? whole : places.filter(({ text }) => /\p{N}/u.test(text))).map(({ text }) => text);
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

/** What holds words of the user or of the agent beside him, in all the records below. */
const FIELDS = [
  "text", "raw_prompt", "prev_assistant_turn", "recent_tool_calls", "affects", "completion_excerpt", "tool_call", "tool_error",
  "correction_text", "query_text", "matched_memory_text",
];

/** In the message itself all of them are blanked, elsewhere in the session what is no ordinary word. */
function blankInSession(db: RecallDb, task: MaintenanceTask, message: string, values: readonly string[]): void {
  // The hook calls keep no text, but a fingerprint of it, which has done its work after a few seconds.
  const since = new Date(Date.parse(task.created_at) - 60_000).toISOString();
  db.update(hookCalls).set({ dedupe_key: null }).where(gte(hookCalls.created_at, since)).run();
  const session = task.payload.session_id;
  if (typeof session !== "string") return;
  rememberNamed(session, values);
  const beginning = message.slice(0, 1000);
  const blanked = <T>(record: T): T => {
    const isMessage = Object.values(record ?? {}).some((one) => typeof one === "string" && one.includes(beginning));
    return blankFields(record, isMessage ? values : values.filter(isTelling));
  };

  for (const { id, request, result } of db.select().from(activityEvents).where(eq(activityEvents.session_id, session)).all()) {
    const next = { request: blanked(request), result: blanked(result) };
    // Its key is made of what it says, too.
    if (next.request !== request || next.result !== result) db.update(activityEvents).set({ ...next, dedupe_key: null }).where(eq(activityEvents.id, id)).run();
  }
  for (const { id, evidence } of db.select().from(memoryValueEvents).where(eq(memoryValueEvents.session_id, session)).all()) {
    const next = blanked(evidence);
    if (next !== evidence) db.update(memoryValueEvents).set({ evidence: next }).where(eq(memoryValueEvents.id, id)).run();
  }
  const others = and(ne(memoryMaintenanceTasks.id, task.id), sql`json_extract(${memoryMaintenanceTasks.payload}, '$.session_id') = ${session}`);
  for (const { id, payload } of db.select().from(memoryMaintenanceTasks).where(others).all()) {
    const next = blanked(payload);
    if (next !== payload) db.update(memoryMaintenanceTasks).set({ payload: next }).where(eq(memoryMaintenanceTasks.id, id)).run();
  }
  for (const { id, text } of db.select().from(historySnippets).where(eq(historySnippets.session_id, session)).all()) {
    const next = blanked({ text }).text;
    if (next !== text) db.update(historySnippets).set({ text: next, dedupe_key: null }).where(eq(historySnippets.id, id)).run();
  }
}

/** The same object when nothing in it changes. */
function blankFields<T>(record: T, values: readonly string[]): T {
  if (!record || typeof record !== "object") return record;
  let next = record as Record<string, unknown>;
  for (const field of FIELDS) {
    const before = next[field];
    const after = blankValues(before, values);
    if (JSON.stringify(after) !== JSON.stringify(before)) next = { ...next, [field]: after };
  }
  return next as T;
}
