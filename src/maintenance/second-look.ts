import { isEligibleForOwnCapture } from "../capture/correction-detect.js";
import { hasFewWords } from "../capture/own-capture.js";
import { onlyRepeats } from "../capture/own-words.js";
import type { RecallDb } from "../db/client.js";
import { textMatchScore } from "../text/match.js";
import type { MaintenanceTask } from "../types.js";
import { changeQuestion, linesAbout, readAboutLines, withAboutLines } from "./changed-line.js";
import { buildPrompt, type Prompt } from "./dispatcher-prompts.js";
import type { ExtractedRule } from "./tasks.js";

// A small model now and then overlooks a plain fact, most of all a short one. Of 230 invented messages with something
// lasting it found 226 at first and 229 with a second question. But among 494 messages of ordinary work that question
// also brought 29 lines about faults and details of the day. With these words it brings 9. Measure again after a change.
const LOOK_AGAIN =
  "A first reader found nothing in this prompt. Read it once more for a plain statement about how the product, the business or the team works, who does what, what is used, or when something happens. When the user states one that will still hold in a month, return it. A question, a task for now, a guess and how things are at this moment are none. Nothing about a fault is one either: what goes wrong, since when, what he found out about it, and what a program, a page, a file or a setting does or says now and has to be repaired. Nor is a detail of the job in hand: then return {\"rules\": []}.";

// When he only says "yes" or "the second one", all that a line says comes from the agent. After "it should always be on top, I
// think. Shall I print them now?" the yes became a rule about the top. Asked about each line whether he decides it by his
// answer, the model refused all 64 lines that invented answers about the work of the day could be misread as, and 46 of 46
// that misread a lasting one. Of the 46 right ones it kept 45. Asked for the numbers of the right lines it also kept 70 of
// these 110. Before it was told what "now, no longer" means, it refused 5 of 195 right ones, and none since. Measure again
// after a change.
const HIS_DECISION = [
  "You check the notebook of a user who works with coding agents. An agent had written something, and the user answered it with a few words or with one of the ways that it offered. Each new note claims to say what he decided by that for good.",
  "First copy, word for word, the question that he answers: the last one that the agent asks, or the ways that it offers at the end. Then decide for each note, in their order, whether his answer to this very question says what the note says, for good and not only for now.",
  "A yes takes what is asked, a no refuses it, and a number or a letter picks one of the ways. A note that ends with 'now, no longer …' says what holds from now on and what is over by that: decide it by what holds from now on. What the agent thinks, proposes, has done or will do beside that question is no decision of his, also when he says yes: after 'Backups should always be encrypted, I think. Shall I start one now?' his yes only starts one now.",
  "Respond with a single JSON object matching the required schema, no prose, no markdown fences.",
].join(" ");

/**
 * What a model of one's own is asked beyond the first question, because it costs nothing: what the message changes of
 * that which the user said before, when nothing is found at all whether it has overlooked something, and after an
 * answer of a few words whether he has decided what was found.
 */
export async function lookCloser(
  db: RecallDb,
  task: MaintenanceTask,
  question: Prompt,
  answer: unknown,
  ask: (question: Prompt, kind: string) => Promise<unknown>,
): Promise<unknown> {
  const older = await linesAbout(db, task);
  const about = readAboutLines(task, older, older.length > 0 ? await ask(changeQuestion(task, older), "what_changed") : null);
  const together = (found: unknown): unknown =>
    about.changed.length + about.faults.length > 0 ? { rules: withAboutLines(task, rulesOf(found), about) } : found;
  const first = together(answer);
  const again = secondLook(task, question, first);
  const found = again ? together((await ask(again, "look_again")) ?? answer) : first;
  const lines = rulesOf(found).filter(isLasting);
  if (lines.length === 0 || !canBeTheAgents(task)) return found;
  const his = await saidAlone(task, lines, ask);
  const others = lines.filter((line) => !his.has(line));
  const { decided } = Object(others.length > 0 ? await ask(decisionQuestion(task, others), "his_decision") : null) as { decided?: unknown };
  return { rules: lines.filter((line) => his.has(line) || (Array.isArray(decided) && decided[others.indexOf(line)] === true)) };
}

/** Whether a line can come from the agent alone: after a few words, and after a way that the agent wrote. Another message speaks for itself. */
function canBeTheAgents({ payload: { raw_prompt: message, agent_said } }: MaintenanceTask): boolean {
  return typeof message === "string" && typeof agent_said === "string" && (hasFewWords(message) || onlyRepeats(message, agent_said));
}

/** How many words of what he says alone a line has to hold. With 46 invented pairs all were found, and none of 24 ideas of the agent beside them. */
const HOLDS_IT = 0.6;

/**
 * "never force-push" after "Shall I open the pull request now?" is a rule of his own, and the question whether he decides
 * it by his answer to that refused 53 of 90 such lines. Read without the agent's text the message tells: of 30 invented
 * rules of two or three words 22 were found that way, and nothing in 50 mere answers like "yes restart" and "the first".
 * Each line found so stands for the one that is nearest to it. After "yes, never rebase" an idea of the agent is still
 * asked about.
 */
async function saidAlone(
  task: MaintenanceTask,
  lines: readonly ExtractedRule[],
  ask: (question: Prompt, kind: string) => Promise<unknown>,
): Promise<ReadonlySet<ExtractedRule>> {
  const { agent_said, ...payload } = task.payload;
  const message = String(payload.raw_prompt);
  // A way that he picks is a sentence of the agent, whatever it says by itself.
  const alone = isEligibleForOwnCapture(message) && !onlyRepeats(message, String(agent_said)) ? buildPrompt({ ...task, payload }) : null;
  const said = alone ? rulesOf(await ask(alone, "read_alone")).filter(isLasting) : [];
  return new Set(said.flatMap(({ text }) => {
    const [nearest] = lines.map((line) => ({ line, ...textMatchScore(String(text), String(line.text)) })).sort((a, b) => b.jaccard - a.jaccard);
    return nearest && nearest.containment >= HOLDS_IT ? [nearest.line] : [];
  }));
}

/** Whether these lines are what he decided. */
function decisionQuestion({ payload: { raw_prompt: message, agent_said } }: MaintenanceTask, lines: readonly ExtractedRule[]): Prompt {
  const user = [
    "WHAT THE AGENT WROTE:",
    JSON.stringify(agent_said),
    "",
    "HIS ANSWER:",
    JSON.stringify(message),
    "",
    "THE NEW NOTES:",
    ...lines.map(({ text }, place) => `${place + 1}. ${text}`),
    "",
    'Return JSON with one true or false for each note: {"question": string, "decided": boolean[]}',
  ].join("\n");
  return { system: HIS_DECISION, user, max_output_tokens: 500 };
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
