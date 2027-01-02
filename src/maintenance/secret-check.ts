import { and, eq, gte, ne, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import { activityEvents, finishedWork, historySnippets, hookCalls, memoryMaintenanceTasks, memoryValueEvents } from "../db/schema.js";
import { blankFields, escaped, rememberNamed } from "../security/named-secrets.js";
import { REDACTED } from "../security/redaction.js";
import { isTelling, mayHoldSecret } from "../security/secret-phrases.js";
import { isFunctionWord } from "../security/secret-values.js";
import type { MaintenanceTask } from "../types.js";
import { isOwnServerAway } from "./own-retry.js";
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

/** Longer than this, a message says by itself what stands in it. */
const SHORT = 40;
// "copper lantern 7" is a password only for somebody who has read the question. Of 17 invented ones 16 were named after
// it and 2 alone. (A mere number is blanked before anybody asks, see redactTypedMessage.)
const AFTER_THE_AGENT =
  "Before the message stands the end of what the agent wrote. Use it only to understand the message: after a question for the code of a door a mere number is that code, and after one for a port, a price or a phone it is none.";

function questionAbout(message: string, before = ""): Prompt {
  const user = [
    ...(before ? [`WHAT THE AGENT WROTE BEFORE THE MESSAGE:\n${JSON.stringify(before)}`] : []),
    `MESSAGE:\n${JSON.stringify(message)}`,
    'Return JSON: {"secrets": [string]}. Return {"secrets": []} when there is none.',
  ].join("\n\n");
  return { system: before ? `${SYSTEM} ${AFTER_THE_AGENT}` : SYSTEM, user, max_output_tokens: 800 };
}

/**
 * Asks which words of this task are secrets, blanks them wherever Recall keeps words of this session, and returns the
 * task as it is now. Null when the answer about the message cannot be used.
 *
 * What the agent wrote before it is asked about alone, because beside the message the model named only 261 of 280
 * invented secrets in it, and alone 279. No message is lost for that text: without a usable answer it is left out.
 */
export async function blankSecrets(db: RecallDb, task: MaintenanceTask, ask: (question: Prompt) => Promise<unknown>): Promise<MaintenanceTask | null> {
  const { raw_prompt: message, agent_said, secrets_checked: isChecked, ...others } = task.payload;
  if (task.kind === "note_finished_work") return blankFinishedWorkSecrets(db, task, ask);
  if (task.kind !== "extract_rules_from_prompt" || isChecked || typeof message !== "string") return task;
  const agentSaid = typeof agent_said === "string" ? agent_said : "";
  if (!mayHoldSecret(agentSaid) && !mayHoldSecret(message)) return task;

  const inAgents = mayHoldSecret(agentSaid) ? namedIn([agentSaid], await ask(questionAbout(agentSaid)).catch(unlessServerIsAway))?.[0] : [];
  const before = inAgents ? agentSaid : "";
  const beside = message.length <= SHORT ? before : "";
  const isAsked = mayHoldSecret(message) || mayHoldSecret(beside);
  const named = isAsked ? namedIn([message, beside], await ask(questionAbout(message, beside))) : [[], []];
  if (!named) return null;
  const [byUser, besideIt] = named as [string[], string[]];

  // What the agent has given away, and he repeats, is as secret in his message. But it was no word of his: a commit id
  // that was taken for a key stays readable in what he types later.
  const byAgent = [...inAgents ?? [], ...besideIt];
  const repeated = (named: readonly string[], text: string): string[] => named.flatMap((value) => asTyped(value, text) ?? []);
  const values = longestFirst([...byUser, ...repeated(byAgent, message)]);
  const inBoth = longestFirst([...values, ...repeated(byUser, before)]);
  // Everything else first. When it stops in between, the question comes again.
  if (values.length > 0) blankInSession(db, task, message, inBoth, byUser);

  const texts = { ...others, raw_prompt: message, ...(before ? { agent_said: before } : {}) };
  const payload = { ...blankFields(texts, longestFirst([...inBoth, ...byAgent])), secrets_checked: true };
  const isSame = before === agentSaid && values.length + byAgent.length === 0;
  const next = { ...task, payload, ...(isSame ? {} : withNewKey(task.kind, payload)) };
  db.update(memoryMaintenanceTasks).set({ payload: next.payload, target_key: next.target_key }).where(eq(memoryMaintenanceTasks.id, task.id)).run();
  return next;
}

/** The same for what an agent wrote at the end of a turn. It is no word of the user, so nothing of it stays secret in what he types later. */
async function blankFinishedWorkSecrets(db: RecallDb, task: MaintenanceTask, ask: (question: Prompt) => Promise<unknown>): Promise<MaintenanceTask | null> {
  const { answer, secrets_checked: isChecked } = task.payload;
  if (isChecked || typeof answer !== "string" || !mayHoldSecret(answer)) return task;
  const values = namedIn([answer], await ask(questionAbout(answer)))?.[0];
  if (!values) return null;
  if (values.length > 0) blankInSession(db, task, answer, values, []);
  const payload = { ...blankFields(task.payload, values), secrets_checked: true };
  const next = { ...task, payload, ...(values.length > 0 ? withNewKey(task.kind, payload) : {}) };
  db.update(memoryMaintenanceTasks).set({ payload: next.payload, target_key: next.target_key }).where(eq(memoryMaintenanceTasks.id, task.id)).run();
  return next;
}

function unlessServerIsAway(err: unknown): null {
  if (isOwnServerAway(err)) throw err;
  return null;
}

const longestFirst = (values: readonly string[]): string[] => [...new Set(values)].sort((a, b) => b.length - a.length);

/**
 * What the model has named, as it stands in each of these texts, the longest first. Null when the answer cannot be used. A
 * value that stands in none of them is such an answer: the model means something and has not said where it is.
 */
function namedIn(texts: readonly string[], answer: unknown): string[][] | null {
  const named = (answer as { secrets?: unknown } | null)?.secrets;
  if (!Array.isArray(named)) return null;
  const found = texts.map((): string[] => []);
  for (const one of named) {
    if (typeof one !== "string") return null;
    const value = one.trim();
    // One or two signs, "---" and "the" are no secret.
    if (value.length < 3 || !/[\p{L}\p{N}]/u.test(value) || isFunctionWord(value) || REDACTED.includes(value)) continue;
    const typed = texts.map((text) => asTyped(value, text));
    if (typed.every((places) => places === null)) return null;
    for (const [at, places] of typed.entries()) found[at]!.push(...places ?? []);
  }
  return found.map(longestFirst);
}

/** The old key was made of the text, so whoever knows the rest of it could find out the number that is gone. */
function withNewKey(kind: MaintenanceTask["kind"], payload: MaintenanceTask["payload"]): Pick<MaintenanceTask, "payload" | "target_key"> {
  const id = randomUUID();
  return { payload: "prompt_id" in payload ? { ...payload, prompt_id: id } : payload, target_key: targetKey(kind, id) };
}

/**
 * The value as it was typed, at each place where it stands on its own. A model may copy it with another dash, quote,
 * space or accent. When it has copied only a part of a longer number or password, all of that counts: "2030" or
 * "Beach-2030" of "Sunny-Beach-2030". A part of an ordinary word is nothing. Null when it is not there at all.
 */
function asTyped(value: string, message: string): string[] | null {
  const text = folded(message);
  if (value.replace(/[\s_./-]+/g, "").length > text.length) return null;
  const pattern = inAnyForm(folded(value));
  const words = spansOf(/[\p{L}\p{N}]+/gu, text);
  const joined = spansOf(/[\p{L}\p{N}]+(?:[-_]+[\p{L}\p{N}]+)*/gu, text);
  const places = spansOf(pattern, text).map((found) => ({ found, word: around(words, found), all: around(joined, found) }))
    // "12-30" in "2026-12-30" is no other form of "1230".
    .filter(({ found, all }) => bare(text.slice(found.start, found.end)) === bare(folded(value)) || (all.start === found.start && all.end === found.end));
  if (places.length === 0) return null;
  const typed = ({ start, end }: Span): string => message.slice(start, end);
  const whole = places.filter(({ found, word }) => word.start === found.start && word.end === found.end);
  if (whole.length > 0) return whole.flatMap(({ found, all }) => [typed(all), typed(found)]);
  return places.map(({ all }) => typed(all)).filter((part) => /\p{N}/u.test(part));
}

/**
 * "140592" is also "1405 92" and "14.05.92", and "Copper-Lantern-77" also "copper lantern 77". Nobody types a long key
 * in another way, and what has only one or two letters stands everywhere.
 */
function inAnyForm(value: string): RegExp {
  const parts = value.match(/\p{L}+|\p{N}|[^\p{L}\p{N}\s_./-]/gu) ?? [];
  const isWide = value.length <= 100 && parts.join("").length > 2;
  return new RegExp(isWide ? parts.map(escaped).join(String.raw`[\s_./-]{0,3}`) : value.split(/\s+/).map(escaped).join(String.raw`\s+`), "giu");
}

const bare = (text: string): string => text.toLowerCase().replace(/^[\s_./-]+|[\s_./-]+$/g, "").replace(/\s+/g, " ");

interface Span {
  start: number;
  end: number;
}

const spansOf = (pattern: RegExp, text: string): Span[] =>
  [...text.matchAll(pattern)].map(({ 0: found, index }) => ({ start: index, end: index + found.length }));

/** This place with all of the first and of the last word that it cuts. The words are sorted, and none touches the next. */
function around(words: readonly Span[], { start, end }: Span): Span {
  const cut = (at: number): Span | undefined => {
    let [low, high] = [0, words.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (words[middle]!.end <= at) low = middle + 1;
      else high = middle;
    }
    return words[low] && words[low]!.start < at ? words[low] : undefined;
  };
  return { start: cut(start)?.start ?? start, end: cut(end)?.end ?? end };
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

/** In the message itself all of them are blanked, elsewhere in the session what is no ordinary word, and later on what is `lasting`. */
function blankInSession(db: RecallDb, task: MaintenanceTask, message: string, values: readonly string[], lasting: readonly string[]): void {
  // The hook calls keep no text, but a fingerprint of it, which has done its work after a few seconds.
  const since = new Date(Date.parse(task.created_at) - 60_000).toISOString();
  db.update(hookCalls).set({ dedupe_key: null }).where(gte(hookCalls.created_at, since)).run();
  const session = task.payload.session_id;
  if (typeof session !== "string") return;
  rememberNamed(session, lasting);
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
  for (const { id, kind, payload } of db.select().from(memoryMaintenanceTasks).where(others).all()) {
    const next = blanked(payload as MaintenanceTask["payload"]);
    // A task that is over has lost its text, and its key still tells it.
    const isOfText = kind === "extract_rules_from_prompt" || kind === "note_finished_work";
    if (isOfText || next !== payload) db.update(memoryMaintenanceTasks).set(isOfText ? withNewKey(kind, next) : { payload: next }).where(eq(memoryMaintenanceTasks.id, id)).run();
  }
  for (const { id, text, quote } of db.select().from(finishedWork).where(eq(finishedWork.session, session)).all()) {
    const said = { text, quote };
    const next = blanked(said);
    if (next !== said) db.update(finishedWork).set({ ...next, updated_at: new Date().toISOString() }).where(eq(finishedWork.id, id)).run();
  }
  for (const { id, text } of db.select().from(historySnippets).where(eq(historySnippets.session_id, session)).all()) {
    const next = blanked({ text }).text;
    if (next !== text) db.update(historySnippets).set({ text: next, dedupe_key: null }).where(eq(historySnippets.id, id)).run();
  }
}
