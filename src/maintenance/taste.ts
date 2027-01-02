import { hasFewWords } from "../capture/own-capture.js";
import { isTypedIn } from "../capture/own-words.js";
import { EXPLICIT_GLOBAL_REASON, inferScope } from "../capture/scope.js";
import type { MaintenanceTask } from "../types.js";
import type { Prompt } from "./dispatcher-prompts.js";
import { sentence } from "./proofread.js";
import type { ExtractedRule } from "./tasks.js";

// "looks like a school report, just the numbers please" is an order for the page in hand. Asked for rules and facts, a
// model finds none in it, and the next report looks like the last one.
const SYSTEM = [
  "You know the taste of a user. He works with an agent that answers him, writes texts and code, and makes pages, pictures, tables and lists. When he does not like what he got, he says so and has it changed. The change is work of the moment. The taste behind it stays, and whoever knows it makes the next one right at once.",
  "Read what the agent wrote or made, and his message. Say first what he does in it:",
  "- 'taste': he says in which form he wants things of this kind: how long, in which order, tone, language or style, with how much decoration, what he wants to be told and what not. It is too long, too stiff, too loud or too full for him, he has no use for a part of it, or he names the form: 'who talks like that, write it like a person', 'three screens for a yes, one line is enough', 'so dark, i want it light and calm'.",
  "- 'detail': he changes one thing of what he got and says nothing about such things as a whole: 'make this button bigger', 'cut the second paragraph a bit', 'the logo goes to the left', 'the clock a bit higher', 'take another photo'.",
  "- 'mistake': something in it is wrong, missing or broken, or is not done yet: 'the menu still needs work'.",
  "- 'task': he orders work, or says what a program has to do, how it is built, with which tool, or what comes first: 'add a red banner until friday', 'the shop can wait, do the app'.",
  "- 'question': he asks, wonders or proposes, and decides nothing: 'is this not a bit long?', 'or is that too complicated?'",
  "- 'other': all else, such as thanks, an answer, news or something pasted.",
  "For 'taste' write the 'line': one plain English sentence to the agent about all things of this kind, such as 'Answer a plain question in one line.' or 'Product pages are light and calm.' Name the kind of thing as narrow as he means it: a draft that he wants to send to somebody is no answer to him, and a page of one shop is not every page. Say only what he said, with each number that he gave for it, and leave out what belongs to this one alone, such as its names and its content. 'words' are his words behind it, copied from his message. For all other kinds both are null. So they are when his words do not say which form he wants.",
  "Respond with a single JSON object matching the required schema, no prose, no markdown fences.",
].join("\n");

/**
 * What he likes, behind a message that changes what he got. Only what an agent wrote or made before it can be that. Most
 * messages are something else, and that the model sees at once. What looks like taste it thinks about once more. "non
 * formatted" can be a wish or a complaint, so a few words are not enough. What he says outside of any project holds in
 * such sessions, and in none of his projects before he says yes.
 */
export async function tasteBehind(
  { payload: { raw_prompt: message, agent_said, picked, repo } }: MaintenanceTask,
  ask: (question: Prompt, kind: string) => Promise<unknown>,
): Promise<ExtractedRule[]> {
  if (typeof agent_said !== "string" || picked === true || hasFewWords(String(message))) return [];
  const user = [
    "WHAT THE AGENT WROTE BEFORE HIS MESSAGE:",
    JSON.stringify(agent_said),
    "",
    "HIS MESSAGE:",
    JSON.stringify(message),
    "",
    'Return JSON: {"kind": "taste"|"detail"|"mistake"|"task"|"question"|"other", "words": string|null, "line": string|null}',
  ].join("\n");
  const looksLikeIt = lineOf(message, await ask({ system: SYSTEM, user, max_output_tokens: 400 }, "taste"));
  const line = looksLikeIt && lineOf(message, await ask({ system: SYSTEM, user, think: true }, "taste"));
  if (!line) return [];
  const isForAll = repo || inferScope(line.durability_evidence!).reason === EXPLICIT_GLOBAL_REASON;
  return [{ ...line, scope_unresolved: isForAll ? null : "taste" }];
}

function lineOf(message: unknown, answer: unknown): ExtractedRule | null {
  const { kind, words, line } = Object(answer) as Record<string, unknown>;
  const text = kind === "taste" ? sentence(line) : null;
  if (!text || !isTypedIn(String(message), String(words ?? ""))) return null;
  return { text, type: "rule", scope: "repo", confidence: 0.8, durability: "durable", durability_evidence: String(words).slice(0, 500) };
}
