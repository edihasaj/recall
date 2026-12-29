import type { RecallDb } from "../db/client.js";
import type { MaintenanceTask } from "../types.js";
import { changeQuestion, linesAbout, readAboutLines, withAboutLines } from "./changed-line.js";
import type { Prompt } from "./dispatcher-prompts.js";
import type { ExtractedRule } from "./tasks.js";

// A small model now and then overlooks a plain fact, most of all a short one. Of 230 invented messages with something
// lasting it found 226 at first and 229 with a second question. But among 494 messages of ordinary work that question
// also brought 29 lines about faults and details of the day. With these words it brings 9. Measure again after a change.
const LOOK_AGAIN =
  "A first reader found nothing in this prompt. Read it once more for a plain statement about how the product, the business or the team works, who does what, what is used, or when something happens. When the user states one that will still hold in a month, return it. A question, a task for now, a guess and how things are at this moment are none. Nothing about a fault is one either: what goes wrong, since when, what he found out about it, and what a program, a page, a file or a setting does or says now and has to be repaired. Nor is a detail of the job in hand: then return {\"rules\": []}.";

/**
 * What a model of one's own is asked beyond the first question, because it costs nothing: what the message changes of
 * that which the user said before, and when nothing is found at all, whether it has overlooked something.
 */
export async function lookCloser(
  db: RecallDb,
  task: MaintenanceTask,
  question: Prompt,
  answer: unknown,
  ask: (question: Prompt, kind: string) => Promise<unknown>,
): Promise<unknown> {
  const lines = await linesAbout(db, task);
  const about = readAboutLines(task, lines, lines.length > 0 ? await ask(changeQuestion(task, lines), "what_changed") : null);
  const together = (found: unknown): unknown =>
    about.changed.length + about.faults.length > 0 ? { rules: withAboutLines(task, rulesOf(found), about) } : found;
  const first = together(answer);
  const again = about.changed.length > 0 ? null : secondLook(task, question, first);
  return again ? together((await ask(again, "look_again")) ?? answer) : first;
}

/** The same question once more, when the first answer holds nothing that lasts. Null when there is no need. */
export function secondLook(task: MaintenanceTask, question: Prompt, answer: unknown): Prompt | null {
  if (task.kind !== "extract_rules_from_prompt") return null;
  const { rules } = answer as { rules?: unknown };
  if (!Array.isArray(rules) || rules.some(isLasting)) return null;
  return { ...question, user: `${question.user}\n${LOOK_AGAIN}` };
}

function rulesOf(answer: unknown): ExtractedRule[] {
  const rules = (answer as { rules?: unknown } | null)?.rules;
  return Array.isArray(rules) ? rules : [];
}

/** What the model itself calls short-lived is put aside later, so it is nothing. */
function isLasting(rule: { durability?: unknown } | null): boolean {
  return (rule?.durability ?? "durable") === "durable";
}
