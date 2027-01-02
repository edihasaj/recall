import type { MaintenanceTask } from "../types.js";
import type { Prompt } from "./dispatcher-prompts.js";
import type { ExtractedRule } from "./tasks.js";

// Most messages order some work and settle something beside it. A small model takes the one for the other, and then "Fix
// the failing login." stands at the beginning of every later session. Asked once more about the finished lines, it told
// them apart: of 548 right lines from real and invented messages it kept 544, and of 33 wrong ones it refused 26. Measure
// again after a change.
const SYSTEM = [
  "You keep the page that an agent reads at the beginning of every session, for months. Its user typed a message, and a helper wrote notes from it for this page. When the page is read again, all work that the message asks for is done long ago, and nobody remembers the conversation. Say for each note, in their order, what kind it is.",
  "'holds': it says something that is still true or wanted then. That is which tool, service, account, place or way is used and which is not; what a product or a project is for, what it concentrates on, what it is kept apart from, how it has to be or to behave; who gets something and who does not; what he wants, has, pays, allows or refuses in general; a rule, a habit, a price, a plan that is decided; what is forbidden or has to stay until a later day or event, and what is due on a later day: 'Do not touch the payments until he is back from Skopje.'; how he likes answers, texts, pages and pictures, also when he says it about the one that he just got: 'Answers to a plain question are one line long.'; a fact about his things or his business; and what he or somebody close to him lives with for weeks or longer: an illness, trouble at home, a court case, a visa that runs out next month. People say most of that as an order, and it holds all the same: 'Use Stripe instead.', 'The shop goes off the office pc into the cloud.', 'Nora gets no more mails.', 'Send the new orders to the office by themselves, every minute.', 'The shop is for small bakeries and not for chains.'",
  "'errand': a step of the work in hand, which is over once it is done, and the leave to do it: 'Fix the failing login.', 'Delete the old copies.', 'Check everything before you start.', 'Commit as you go.', 'Push both branches.', 'The bug is fixed in the next release, too.', 'The agent may send this one month to the new server.'",
  "'session': it speaks of this session or this one task itself: what to leave out of it, to begin with or to keep to: 'Leave the shop out of this.', 'Keep this session on the invoices.'",
  "'moment': what a program, a server or a page does right now, above all what is broken, missing, failing or running there, and what was just done or found out. It is over in hours or days. So is a rule or a price that holds only for today or until tomorrow.",
  "'asked': he only asks or wonders. A wish can stand in a question, and then it holds: 'how can we stop the server from filling up?' says that it must not fill up.",
  "'pasted': it stands only in a text that he pasted, such as a mail, an alert, a log or an answer of somebody else, and he does not say that he wants it so.",
  "'joke': he says it for fun or in mockery, and nobody would act on it: 'Keep the printer away from the coffee, it gets jealous.' A rule that he only dresses in funny words still holds.",
  "When a note says two things and one of them holds, it is 'holds'.",
  "Respond with a single JSON object matching the required schema, no prose, no markdown fences.",
].join(" ");

const KINDS = ["holds", "errand", "session", "moment", "asked", "pasted", "joke"] as const;

/** Those of the found lines that are over when the work of the message is done. Without a usable answer none is. */
export async function overWithTheWork(
  { payload: { raw_prompt: message, agent_said } }: MaintenanceTask,
  lines: readonly ExtractedRule[],
  ask: (question: Prompt, kind: string) => Promise<unknown>,
): Promise<ExtractedRule[]> {
  const user = [
    ...(agent_said ? ["WHAT THE AGENT WROTE BEFORE IT:", JSON.stringify(agent_said), ""] : []),
    "HIS MESSAGE:",
    JSON.stringify(message),
    "",
    "THE NOTES:",
    ...lines.map(({ text }, at) => `${at + 1}. ${text}`),
    "",
    `Return JSON with one entry for each note: {"notes": [{"note": number, "kind": ${KINDS.map((kind) => JSON.stringify(kind)).join("|")}}]}`,
  ].join("\n");
  const { notes } = Object(await ask({ system: SYSTEM, user, max_output_tokens: 900 }, "still_holds")) as { notes?: Array<{ note?: unknown; kind?: unknown } | null> };
  const over: unknown[] = KINDS.slice(1);
  const places = (Array.isArray(notes) ? notes : []).filter((one) => over.includes(one?.kind)).map((one) => Number(one!.note));
  return lines.filter((_, at) => places.includes(at + 1));
}
