import { REDACTED, redactSensitiveValue } from "./redaction.js";
import { isTelling } from "./secret-phrases.js";
import { strengthOf } from "./secret-values.js";

/**
 * What the user's own model has named as secret in a session. A later answer often repeats it: "I unlocked the ipad
 * with 140592". It is known in the memory of this process only and never written down, so a restart forgets it.
 */
const named = new Map<string, readonly string[]>();
const MOST_SESSIONS = 200;
const MOST_VALUES = 50;

/** An ordinary word can be a password too, but in other messages it is mostly just the word. */
export function rememberNamed(sessionId: string, values: readonly string[]): void {
  const known = [...new Set([...(named.get(sessionId) ?? []), ...values.filter(isTelling)])].slice(-MOST_VALUES);
  if (known.length === 0) return;
  named.delete(sessionId);
  named.set(sessionId, known);
  if (named.size > MOST_SESSIONS) named.delete(named.keys().next().value!);
}

/** Like a restart. */
export function forgetNamed(): void {
  named.clear();
}

/** The same input, with what was named in this session blanked in these of its texts. */
export function withoutNamed<T extends object>(sessionId: string, input: T, ...texts: Array<keyof T>): T {
  const values = named.get(sessionId);
  return values ? { ...input, ...Object.fromEntries(texts.map((field) => [field, blankValues(input[field], values)])) } : input;
}

/** What holds words of the user or of the agent beside him, in the records that Recall keeps. */
const FIELDS = [
  "text", "raw_prompt", "prev_assistant_turn", "agent_said", "recent_tool_calls", "affects", "completion_excerpt", "tool_call", "tool_error",
  "correction_text", "query_text", "matched_memory_text",
];

/** A record as it may be kept: without the passwords that a rule knows, and without what was named in this session. */
export function toKeep<T>(sessionId: string | null | undefined, record: T): T {
  return blankFields(redactSensitiveValue(record), named.get(sessionId ?? "") ?? []);
}

/** The same object when nothing in it changes. */
export function blankFields<T>(record: T, values: readonly string[]): T {
  if (!record || typeof record !== "object") return record;
  let next = record as Record<string, unknown>;
  for (const field of FIELDS) {
    const before = next[field];
    const after = blankValues(before, values);
    if (JSON.stringify(after) !== JSON.stringify(before)) next = { ...next, [field]: after };
  }
  return next as T;
}

/** Blanks these values in a text, or in all texts of a list or an object. */
export function blankValues(content: unknown, values: readonly string[]): unknown {
  if (values.length === 0) return content;
  if (Array.isArray(content)) return content.map((one) => blankValues(one, values));
  if (content && typeof content === "object") {
    return Object.fromEntries(Object.entries(content).map(([name, one]) => [name, blankValues(one, values)]));
  }
  if (typeof content !== "string") return content;
  // A key can be too long for a pattern, and nobody writes it in another way.
  return values.reduce((text, value) => text.replaceAll(value.length > 1_000 ? value : placesOf(value), REDACTED), content);
}

/**
 * "1234" is also a part of 512345, and "deploy" of "deployment", so only whole words count. What nobody writes by
 * chance is the same wherever it stands.
 */
function placesOf(value: string): RegExp {
  const pattern = inAnyForm(value);
  return new RegExp(strengthOf(value) >= 3 ? pattern : String.raw`(?<![\p{L}\p{N}])${pattern}(?![\p{L}\p{N}])`, "giu");
}

/**
 * "4711" is also "47 11", and "Copper-Lantern-77" also "copper lantern 77". Nobody types a long key in another way, and
 * to look for one of 1,000 characters like that takes 65 ms.
 */
export function inAnyForm(value: string): string {
  const parts = value.length > 100 ? null : value.match(/\p{L}+|\p{N}|[^\p{L}\p{N}\s_-]/gu);
  return parts ? parts.map(escaped).join(String.raw`[\s_-]{0,3}`) : escaped(value);
}

export function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
}
