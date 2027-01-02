import { hasFewWords } from "../capture/own-capture.js";
import { isTypedIn } from "../capture/own-words.js";
import type { MaintenanceTask } from "../types.js";
import { type AboutLines, holds, isNewVersion, stemsOf, withoutFaults } from "./changed-line.js";
import type { Prompt } from "./dispatcher-prompts.js";
import { overWithTheWork } from "./still-holds.js";
import type { ExtractedRule } from "./tasks.js";

const SYSTEM = [
  "You proofread the notes of an agent that works for a user. He typed a message, and a helper wrote notes from it in English. They hold only what lasts: the work that the message orders for now is left out on purpose. Months later another agent reads the notes. It has not seen the message, and it does what the notes say. So each note has to say what he said: as much, as far and about the same thing.",
  "First go through his message in your thoughts, one statement after the other, in plain English and with nothing left out. He types fast, with mistakes, without accents and sometimes in two languages at once, so look twice at each word that can be read in two ways. Think about each one:",
  "- What he says. An order stays an order: 'Do not write to Nora.', 'Do not forget to pay the rent on the 1st.' What he says about himself begins with 'The user': 'i read each contract myself' is 'The user reads each contract himself.' Write each name as he wrote it, and put the thing itself in the place of 'it', 'that', 'there' or 'the second one'. It often stands only in what the agent wrote before.",
  "- Whether it is the work of this message or over by tomorrow, or whether it is still true or wanted after that, also when only until a later day or event.",
  "- How far it holds. Where his words name the thing, they say how far, and not what the agent wrote: 'no sms to customers before 8' holds for all sms, also when the agent asked about confirmations, and 'i pay the servers with my own card' for all servers, also behind 'is the one in berlin up?' Where they name nothing, it holds for each thing of the kind that the agent wrote about: 'ask me every time' after a question about a double invoice for each double invoice and not for all invoices, and 'one colour is enough' after a dashboard for dashboards. And what he wants from now on holds for more than the thing in hand: 'show me last night's run of the shop, and from now on the failures first' for the results of every run, and not only of the shop. 'only for birne' holds for the customer Birne alone.",
  "- Which note says it, if any.",
  "Then check each note, in their order, against these statements, and give its 'fault':",
  "- 'who': the note makes an order to the agent of what he himself does, has, pays, signs or decides, or the other way round.",
  "- 'narrow': he says it of all such things ('always', 'every', 'any', 'everywhere', 'from now on'), and the note says it only of the one page, file, run, order or customer in hand. The right text names the kind of thing: 'each list', and not nothing.",
  "- 'wide': he says it of one customer, place, product, day or case, or of one kind of thing, and the note says it of more. How he wants an answer, a text, a page or a picture is no such case: he wants the next ones of that kind like that, too.",
  "- 'turned': a 'not', 'never', 'only', 'except', 'unless', 'until', 'at most', 'at least', 'before' or 'after' is lost or turned round, or a number, day or name is another one.",
  "- 'unclear': somebody who has not read the message does not know what the note is about: 'Ask Nora before it goes out.' needs the thing that goes out.",
  "- 'added': the note says something that he did not say. The name of the thing that he means may come from what the agent wrote.",
  "- 'bare': he gives a fact as his reason, and the note leaves it out. It tells a later agent what to do in a case that he did not think of: 'no csv please, i read on my phone' is 'Do not send CSV files, because the user reads on his phone.' A mood or a joke is no reason.",
  "- null: the note is right, in whatever words. Most are.",
  "'text' is the note as it has to read: one plain English sentence, with no work of this message in it. When the fault is null, repeat it as it is.",
  "Last, 'left_out' holds what he says for good and no note says, each as one sentence like a note, with his words behind it. An agent that does not know it would do something wrong later, or ask him again: who decides, does or owns something, where something is or goes and where not, what he has or lives with, who somebody is to him, when something is due, a limit, an exception. Mostly nothing is left out. The work of this message, the reason of a note, how much he means it, a joke, an opinion about what is past, and what he only asks or considers are none.",
  "Respond with a single JSON object matching the required schema, no prose, no markdown fences.",
].join("\n");

// Many messages hold nothing that lasts, and a model that is told to look for something finds it. Of 8 invented messages that
// two readers had passed over it found 6 with these words, and of 198 ordinary ones it took a line from one. Measure again
// after a change.
const NO_NOTES =
  "None. A first reader found nothing that lasts, and mostly he is right. Put only into 'left_out' what he himself settles, wants or refuses in this message, also in passing, and what an agent would do wrong next month without it. What he only asks or mentions, what he offers for this work, and what only the agent wrote are none.";
/** They only take what the agent has named. */
export const TAKING = stemsOf("yes yep yeah ok okay alright sure fine good great perfect nice cool agreed exactly ahead thanks thx pls please use take keep go one ja mire vazhdo");
const onlyTakes = (words: string): boolean =>
  !/\b(?:not|never|no (?!thanks|thx))|n['’]t\b/i.test(words) && stemsOf(words.replace(/\bsounds (?=fine|good|great|nice|perfect)/gi, "")).every((word) => TAKING.includes(word));

const FAULTS: readonly unknown[] = ["who", "narrow", "wide", "turned", "unclear", "added", "bare"];

/** A longer message is mostly a pasted text, and it takes too long to write down again all that it says. */
const LONGEST = 1_500;

/**
 * The lines as he said them, and what none of them says, also when there are none. A line that changes an older one also
 * holds what he said before, so that one stays as it is. Without a usable answer all of them do.
 */
export async function proofread(
  task: MaintenanceTask,
  lines: readonly ExtractedRule[],
  about: AboutLines,
  ask: (question: Prompt, kind: string) => Promise<unknown>,
): Promise<ExtractedRule[]> {
  const message = String(task.payload.raw_prompt);
  if (hasFewWords(message) || message.length > LONGEST || (lines.length > 0 && lines.every((line) => isNewVersion(about, line)))) return [...lines];
  // What it has written itself nobody has compared yet, and it thinks anew each time, so it finds what it overlooked.
  const isAlone = lines.length === 0;
  const once = await compare(task, lines, about, ask, isAlone);
  return once.length > 0 ? compare(task, once, about, ask, isAlone) : once;
}

async function compare(...[task, lines, about, ask, isAlone]: [...Parameters<typeof proofread>, isAlone: boolean]): Promise<ExtractedRule[]> {
  const message = String(task.payload.raw_prompt);
  const isChanged = (line: ExtractedRule): boolean => isNewVersion(about, line);
  const { notes, left_out } = Object(await ask(asked(task, lines), "proofread")) as { notes?: unknown; left_out?: unknown };
  const right = lines.map((line, at) => {
    const found = listed(notes).find((one) => Number(one?.note) === at + 1);
    const text = FAULTS.includes(found?.fault) && !isChanged(line) ? sentence(found?.text) : null;
    if (!text) return line;
    // "In every list" holds for more than the one file that the first reader took it for.
    return found?.fault === "narrow" && line.scope === "path" ? { ...line, text, scope: "repo" as const, path_scope: null } : { ...line, text };
  });
  const added: ExtractedRule[] = [];
  for (const one of listed(left_out)) {
    const [text, words] = [sentence(one?.text), String(one?.words ?? "")];
    // Where nobody had found anything, "ok" says only what the agent said.
    if (isAlone && onlyTakes(words)) continue;
    if (!text || !isTypedIn(message, words) || [...right, ...added].some((line) => holds(line, { text }))) continue;
    added.push({ text, type: "decision", scope: "repo", confidence: 0.8, durability: "durable", durability_evidence: words.slice(0, 500) });
  }
  const others = withoutFaults(task, added, about.faults);
  const over = others.length > 0 ? await overWithTheWork(task, others, ask) : [];
  return [...right, ...others.filter((line) => !over.includes(line))];
}

function asked({ payload: { raw_prompt: message, agent_said } }: MaintenanceTask, lines: readonly ExtractedRule[]): Prompt {
  const user = [
    ...(agent_said ? ["WHAT THE AGENT WROTE BEFORE IT:", JSON.stringify(agent_said), ""] : []),
    "HIS MESSAGE:",
    JSON.stringify(message),
    "",
    "THE NOTES:",
    ...(lines.length > 0 ? lines.map(({ text }, at) => `${at + 1}. ${text}`) : [NO_NOTES]),
    "",
    `Return JSON with one entry for each note: {"notes": [{"note": number, "fault": ${FAULTS.map((fault) => JSON.stringify(fault)).join("|")}|null, "why": string|null, "text": string}], "left_out": [{"words": string, "text": string}]}`,
  ].join("\n");
  return { system: SYSTEM, user, think: true };
}

const listed = (value: unknown): Array<{ note?: unknown; fault?: unknown; text?: unknown; words?: unknown } | null> => (Array.isArray(value) ? value : []);

/** One sentence. What is longer is no line for a list. */
export const sentence = (value: unknown): string | null =>
  (typeof value === "string" && value.length <= 500 ? value.trim() : null);
