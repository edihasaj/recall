import type { MaintenanceTask } from "../types.js";
import type { Prompt } from "./dispatcher-prompts.js";

// A small model now and then overlooks a plain fact, most of all a short one. Of 230 invented messages with
// something lasting it found 226 at first and 229 with this question behind the first one, and still nothing in
// the 170 others. Measure again after a change.
const LOOK_AGAIN =
  "A first reader found nothing in this prompt. Read it once more for a plain statement about how the product, the business or the team works, who does what, what is used, or when something happens. When the user states one, return it. A question, a task for now, a guess and how things are at this moment are none: then return {\"rules\": []}.";

/** The same question once more, when the first answer holds nothing that lasts. Null when there is no need. */
export function secondLook(task: MaintenanceTask, question: Prompt, answer: unknown): Prompt | null {
  if (task.kind !== "extract_rules_from_prompt") return null;
  const { rules } = answer as { rules?: unknown };
  if (!Array.isArray(rules) || rules.some(isLasting)) return null;
  return { ...question, user: `${question.user}\n${LOOK_AGAIN}` };
}

/** What the model itself calls short-lived is put aside later, so it is nothing. */
function isLasting(rule: { durability?: unknown } | null): boolean {
  return (rule?.durability ?? "durable") === "durable";
}
