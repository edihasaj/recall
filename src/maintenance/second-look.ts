import { isEligibleForOwnCapture } from "../capture/correction-detect.js";
import { askedIn, hasFewWords } from "../capture/own-capture.js";
import type { RecallDb } from "../db/client.js";
import type { MaintenanceTask } from "../types.js";
import { changeQuestion, holds, isNewVersion, linesAbout, MOST_RULES, readAboutLines, stemsOf, withAboutLines } from "./changed-line.js";
import { buildPrompt, type Prompt } from "./dispatcher-prompts.js";
import { onlyFinished } from "./finished-work.js";
import { proofread, TAKING } from "./proofread.js";
import { overWithTheWork } from "./still-holds.js";
import { tasteBehind } from "./taste.js";
import { type ExtractedRule, readRules } from "./task-protocol.js";

// People settle most things in passing, as an order: "you can use resend instead", "don't send it to them, they never
// answered". Read for rules and facts, such a message is a task of the day. Of 21 real messages that settled something the
// first question found 11 of 18, and this one alone 18 of 21. Of 113 real messages of ordinary work it brought a line
// for 4, two of them right after all. Measure again after a change.
const LOOK_AGAIN = [
  "A first reader found nothing in this prompt. Now look only for what the user settles in it.",
  "People mostly settle things in passing, as an order or beside one: 'use stripe for that instead', 'take the shop off the office pc, put it in some cloud where we have credit', 'don't write to Nora again, she never answered', 'keep it in a settings file in case somebody breaks in', 'I won't pay for maps', 'it has to run by itself and I want to look at it any time', 'don't touch the payments until i am back from skopje'.",
  "The order is carried out once. What it settles stays true afterwards: which tool, service, account, place or way is used and which is not any more; who gets something and who does not; what he does not want, allow or pay for; how a product has to be or to behave; what is forbidden or has to stay until a later day or event, and what he wants to be reminded of on a later day. Somebody who does not know it would do it the other way next month.",
  "Return each such decision as one statement of what holds from now on, with the thing it is about and his reason when he gives one: 'Payments go through Stripe.', 'Nora gets no more mails from us, because she never answered.'",
  "These settle nothing: steps of the work (do, fix, check, test, deploy, push, continue, clean up, answer, look for it), what he leaves out of this task or session, what comes first or what to focus on now, what holds only for today or until tomorrow, how many agents help, what he asks or only considers, and what a pasted mail, chat, alert or log says.",
  "When he settles nothing, return {\"rules\": []}.",
].join(" ");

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
 * that which the user said before, whether each line still holds when the work is done, when nothing is left whether it
 * has overlooked something, whether each line says what he said, and after an answer of a few words whether he has
 * decided what was found. When nothing lasts, his taste can still be behind it.
 */
export async function lookCloser(db: RecallDb, task: MaintenanceTask, question: Prompt, answer: unknown, ask: Ask): Promise<unknown> {
  if (task.kind === "note_finished_work") return onlyFinished(task, answer, ask);
  if (task.kind !== "extract_rules_from_prompt") return answer;
  const found = await whatLasts(db, task, question, answer, ask);
  // An answer that nobody can read is no empty one. The message is read again later.
  const taste = readRules(found) && isEmpty(found) && task.payload.reported_by_agent !== true ? await tasteBehind(task, ask) : [];
  return taste.length > 0 ? { rules: taste } : found;
}

type Ask = (question: Prompt, kind: string) => Promise<unknown>;

async function whatLasts(db: RecallDb, task: MaintenanceTask, question: Prompt, answer: unknown, ask: Ask): Promise<unknown> {
  // What an agent reports ends no line of his. Only a word of his own does that.
  const older = task.payload.reported_by_agent === true ? [] : await linesAbout(db, task);
  const about = readAboutLines(task, older, older.length > 0 ? await ask(changeQuestion(task, older), "what_changed") : null);
  const look = async (answered: unknown): Promise<unknown> => {
    const said = readRules(answered) ?? { rules: [] };
    const found = about.changed.length + about.faults.length > 0 ? { rules: withAboutLines(task, rulesOf(said), about) } : said;
    // An agent that has heard the whole conversation knows what lasts, and after a few words another question asks that.
    if (task.payload.reported_by_agent === true || canBeTheAgents(task)) return found;
    const lines = rulesOf(found).filter((line) => isLasting(line) && !isNewVersion(about, line));
    const over = lines.length > 0 ? await overWithTheWork(task, lines, ask) : [];
    return over.length > 0 ? { rules: rulesOf(found).map((line) => (over.includes(line) ? { ...line, durability: "ephemeral" } : line)) } : found;
  };
  const first = await look(answer);
  const again = secondLook(task, question, readRules(answer) ? first : { rules: [] });
  const second = again && await ask(again, "look_again");
  const found = second ? await look(second) : first;
  const lines = rulesOf(found).filter(isLasting);
  // What nobody can read could be something that lasts, also beside a change of an older line. Such an answer is refused,
  // and the message is read again later. The last time the model thinks about it, and what can be read is saved.
  const hidden = !readRules(answer) ? answer : holdsRules(second) && !readRules(second) ? second : undefined;
  const isLastTime = task.attempts + 1 >= task.max_attempts;
  if (hidden !== undefined && !isLastTime && lines.every((line) => isNewVersion(about, line))) return hidden;
  if (lines.length === 0) {
    const overlooked = task.payload.reported_by_agent === true || canBeTheAgents(task) ? [] : await proofread(task, [], about, ask);
    return overlooked.length > 0 ? { rules: overlooked } : hidden ?? found;
  }
  if (task.payload.reported_by_agent === true) return found;
  if (!canBeTheAgents(task)) {
    const others = rulesOf(found).filter((line) => !isLasting(line));
    return { ...Object(found), rules: [...await proofread(task, lines, about, ask), ...others].slice(0, MOST_RULES) };
  }
  // A way that he picked is the agent's sentence. Without the question before it nobody knows what he decided by it.
  if (typeof task.payload.agent_said !== "string") return { rules: [] };
  const { decided } = Object(await ask(decisionQuestion(task, lines), "his_decision")) as { decided?: unknown };
  // Kept, these could be the agent's words, and left out, they could be his. So the message is read again later.
  if (!Array.isArray(decided)) throw new Error("the model did not say what the user has decided");
  const kept = lines.filter((_, place) => decided[place] === true);
  const refused = lines.filter((line) => !kept.includes(line));
  const his = refused.length > 0 ? await saidAlone(db, task, ask) : [];
  return { rules: [...kept, ...his.filter((one) => refused.some((line) => holds(line, one)) && !kept.some((line) => holds(line, one)))] };
}

/** Whether a line can come from the agent alone: after a few words, and after a way that he picked on a card. Another message speaks for itself. */
function canBeTheAgents({ payload: { raw_prompt: message, agent_said, picked } }: MaintenanceTask): boolean {
  return picked === true || (typeof message === "string" && typeof agent_said === "string" && hasFewWords(message));
}

/**
 * What the message says when the agent has written nothing. "never force-push" after "Shall I open the pull request now?"
 * is a rule of his own, and the question whether he decides it by his answer to that refuses most of such lines. The
 * line that was refused speaks of the branch in hand, too. So what he says by himself takes its place, and no sentence
 * that only the agent wrote comes in with it. A line that was refused has to be about the same.
 */
async function saidAlone(db: RecallDb, task: MaintenanceTask, ask: Ask): Promise<ExtractedRule[]> {
  const { agent_said: _, ...payload } = task.payload;
  const alone = { ...task, payload };
  // A way that he picked is a sentence of the agent, whatever it says by itself.
  const question = payload.picked !== true && isEligibleForOwnCapture(String(payload.raw_prompt)) && saysMore(task) ? buildPrompt(alone) : null;
  return question ? readRules(await whatLasts(db, alone, question, await ask(question, "read_alone"), ask))?.rules ?? [] : [];
}

/** They say by themselves that it is for good. No pick for the moment has them. */
const FOR_GOOD = /\bnever\b|\bfrom now\b/i;

/**
 * Whether he says something that the agent did not name at the end of its text. "english notes" after "Shall I write
 * these notes in English or in German?" picks one of the two for now, and is a rule only for somebody who has not read
 * the question. Of 52 invented rules and changes of two or three words 51 say something more, and of 24 such picks 4.
 */
function saysMore({ payload: { raw_prompt, agent_said } }: MaintenanceTask): boolean {
  const [message, named] = [String(raw_prompt), stemsOf(askedIn(String(agent_said)))];
  return FOR_GOOD.test(message) || stemsOf(message).some((word) => !named.includes(word) && !TAKING.includes(word));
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
  if (task.kind !== "extract_rules_from_prompt" || !isEmpty(answer)) return null;
  return { ...question, user: `${question.user}\n${LOOK_AGAIN}` };
}

const holdsRules = (answer: unknown): boolean => Array.isArray(Object(answer).rules);

/** An answer that can be used and holds nothing that lasts. */
const isEmpty = (answer: unknown): boolean => holdsRules(answer) && !(answer as { rules: Array<object | null> }).rules.some(isLasting);

function rulesOf(answer: unknown): ExtractedRule[] {
  const rules = (answer as { rules?: unknown } | null)?.rules;
  return Array.isArray(rules) ? rules.filter((rule) => rule && typeof rule === "object") : [];
}

/** What the model itself calls short-lived is put aside later, so it is nothing. */
function isLasting(rule: { durability?: unknown } | null): boolean {
  return (rule?.durability ?? "durable") === "durable";
}
