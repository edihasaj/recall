import { eq } from "drizzle-orm";
import { hasFewWords } from "../capture/own-capture.js";
import { isQuoteOf } from "../capture/own-words.js";
import { isUserWritten } from "../capture/provenance.js";
import type { RecallDb } from "../db/client.js";
import { memoryMaintenanceTasks } from "../db/schema.js";
import { queryMemories } from "../models/memory.js";
import { mayHoldSecret } from "../security/secret-phrases.js";
import type { MaintenanceTask, MemoryItem } from "../types.js";
import type { Prompt } from "./dispatcher-prompts.js";
import type { ExtractedRule } from "./tasks.js";

// An agent hears the whole conversation. So what it reports often says better what lasts than any single message of the
// user: "Never create a workplace in Flex." after "no, not those, they carry more settings". But a report is not his
// word, so none of them stood on his list. Of 119 real reports of one month nearly all were right. Here Recall looks for
// the message in which he has said it. What it finds there is his word, and the rest stays a report.

/** One task can go on for hours after the message that it is about. */
const HOURS_BEFORE = 6;
const MOST_MESSAGES = 20;
const MOST_CHARS = 12_000;
/** What is longer is mostly a pasted text, and he says what he wants with it at its beginning or at its end. */
const LONGEST = 1_500;

/** One sentence. What is longer is no line for a list. */
const LONGEST_LINE = 500;

/** A message that he has typed, as Recall keeps it in the record of a session. */
export interface TypedMessage {
  session: string;
  at: string;
  text: string;
  typed: boolean;
}

/** What a task knows about the lines that go back to a message of his. Only Recall writes it, and no agent can. */
export interface HisWord {
  line: string;
  message: TypedMessage;
}

const SYSTEM = [
  "A user who works with agents has a notebook. Only what he himself has said goes into it. An agent that talked with him has written the notes below and claims that he said this. Below the notes stand the messages that he typed in the hours before, the last one at the end. What the agent wrote in between is not shown.",
  "Find for each note the message in which he says it, decides it or asks for it. Copy from that message, word for word, the words that say it. He types fast, with mistakes, in any language, and often as an order or beside a question: 'why does it ask me, just do it' says that he does not want to be asked.",
  "Then decide whether it holds for good. It does when he says how something is, how it has to be, what he wants, has, does, pays or does not want in general, or when he settles how a thing works from now on. It does not when he only orders a step of the work in hand ('push it', 'remove that file'), asks, wonders, or reports how something is at this moment.",
  "Then write the line: one plain English sentence to the agent, in the wording of the note as far as his message backs it. His words may be unclear alone ('not those, they have more settings'). Take from the note what they are about: the product, the thing, the place, the person. But leave out every number, reason, condition, exception, step or consequence that stands only in the note: of 'Merge my pull requests without asking once the tests are green and a review is done; then clean up.' after 'merge it, dont ask me every time' stays 'Merge pull requests without asking the user.' A line that says less than the note is right, a line that says more than he did is wrong. So what he himself leaves out, limits or allows beside it stands in the line, also when the note has forgotten it: 'the shops open on sundays now, not the one at the station' makes 'The shops open on Sundays, except the one at the station.' The line also has to be clear to somebody who has read nothing else.",
  "When no message says it, when the note is the agent's own idea or advice, or when you are not sure, return null as its message. That happens often: he may have said it somewhere else.",
  "Some lines stand in the notebook already, each with the number of the message from which it comes. When one of them says all that the line would say, return its number as 'known'.",
  "Respond with a single JSON object matching the required schema, no prose, no markdown fences.",
].join(" ");

/**
 * His messages before this report, the last one at the end: those of its session first when there is no room for all.
 * Also those from other projects, because he often speaks about one in the session of another: of 84 real lines 30 came
 * from there. One that waits to be read itself is left out, because it brings its own line. So is one that may hold a
 * password and in which nobody has looked for it yet, and a way that he picked on a card: that is a sentence of the agent.
 */
export function typedBefore(db: RecallDb, task: MaintenanceTask): TypedMessage[] {
  const since = new Date(Date.parse(task.created_at) - HOURS_BEFORE * 3_600_000).toISOString();
  const rows = db.$client.prepare(
    `SELECT session_id AS session, created_at AS at, json_extract(result, '$.text') AS text, json_extract(request, '$.typed') = 1 AS typed
     FROM activity_events
     WHERE event_type = 'session_event' AND created_at BETWEEN ? AND ?
       AND json_extract(request, '$.name') IN ('prompt_submitted', 'question_answered') AND json_extract(request, '$.picked') IS NOT 1
       AND COALESCE(json_extract(result, '$.capture_skipped'), '') NOT IN ('automated', 'agent_authored', 'not_user_text', 'card_answer')
     ORDER BY session_id = ? DESC, created_at DESC LIMIT 200`,
  ).all(since, task.created_at, String(task.payload.session_id ?? "")) as Array<{ session: string; at: string; text: string | null; typed: number }>;
  const read = db.$client.prepare(
    `SELECT json_extract(payload, '$.session_id') AS session, json_extract(payload, '$.raw_prompt') AS text,
       status IN ('pending', 'claimed') AS waits, json_extract(payload, '$.secrets_checked') = 1 AS checked
     FROM memory_maintenance_tasks
     WHERE kind = 'extract_rules_from_prompt' AND created_at >= ? AND json_extract(payload, '$.reported_by_agent') IS NOT 1`,
  ).all(since) as Array<{ session: string | null; text: string | null; waits: number; checked: number | null }>;
  const mayLookAt = (session: string, text: string): boolean => {
    const own = read.filter((one) => one.session === session && one.text === text);
    return !own.some(({ waits }) => waits) && (!mayHoldSecret(text) || own.some(({ checked }) => checked));
  };
  const kept: TypedMessage[] = [];
  let chars = 0;
  for (const { text, typed, ...row } of rows) {
    // "yes" says nothing without the question before it, and that is not kept.
    if (!text || hasFewWords(text) || !isHis({ ...row, text, typed: typed === 1 }) || !mayLookAt(row.session, text)) continue;
    chars += Math.min(text.length, LONGEST);
    if (kept.length === MOST_MESSAGES || chars > MOST_CHARS) break;
    kept.push({ ...row, text, typed: typed === 1 });
  }
  return kept.sort((a, b) => a.at.localeCompare(b.at));
}

const evidenceOf = ({ session, at, text, typed }: TypedMessage) =>
  ({ type: "session_correction" as const, session, timestamp: at, context: text, ...(typed ? { typed } : {}) });
const isHis = (message: TypedMessage): boolean => isUserWritten(evidenceOf(message));

const shown = (text: string): string => (text.length <= LONGEST ? text : `${text.slice(0, LONGEST / 2)} … ${text.slice(-LONGEST / 2)}`);

/** The lines that these messages have brought already. */
function linesFrom(db: RecallDb, messages: readonly TypedMessage[]): Array<{ memory: MemoryItem; message: number }> {
  const places = new Map(messages.map(({ session, text }, at) => [`${session}\n${text}`, at + 1]));
  return queryMemories(db, {}).filter(({ status }) => status !== "rejected").flatMap((memory) => {
    const place = memory.evidence.flatMap((entry) =>
      (entry.type === "session_correction" && !entry.reported_by_agent ? places.get(`${entry.session}\n${entry.context}`) ?? [] : []))[0];
    return place ? [{ memory, message: place }] : [];
  });
}

function questionAbout(notes: readonly ExtractedRule[], messages: readonly TypedMessage[], known: ReturnType<typeof linesFrom>): Prompt {
  const user = [
    "THE NOTES OF THE AGENT:",
    ...notes.map(({ text }, at) => `${at + 1}. ${text}`),
    "",
    "HIS MESSAGES:",
    ...messages.map(({ text }, at) => `${at + 1}. ${JSON.stringify(shown(text))}`),
    "",
    "ALREADY IN THE NOTEBOOK:",
    ...(known.length > 0 ? known.map(({ memory, message }, at) => `${at + 1}. (message ${message}) ${memory.text}`) : ["nothing from these messages"]),
    "",
    'Return JSON with one entry for each note: {"notes": [{"note": number, "message": number|null, "words": string|null, "for_good": boolean, "line": string|null, "known": number|null}]}',
  ].join("\n");
  return { system: SYSTEM, user, max_output_tokens: 1_200 };
}

interface Found {
  note?: unknown;
  message?: unknown;
  words?: unknown;
  for_good?: unknown;
  line?: unknown;
  known?: unknown;
}

/**
 * The same lines, those that go back to a message of his in his words. The task learns from which message each of them
 * comes. One that the message has brought already is left out. What he never said stays as the agent reported it.
 */
export async function withHisWords(db: RecallDb, task: MaintenanceTask, answer: unknown, ask: (question: Prompt, kind: string) => Promise<unknown>): Promise<unknown> {
  const { rules } = Object(answer) as { rules?: ExtractedRule[] };
  if (task.payload.reported_by_agent !== true || !Array.isArray(rules) || rules.length === 0) return answer;
  const messages = typedBefore(db, task);
  const remember = (his_words: readonly HisWord[]): void => {
    db.update(memoryMaintenanceTasks).set({ payload: { ...task.payload, his_words } }).where(eq(memoryMaintenanceTasks.id, task.id)).run();
  };
  // An earlier try of this task may have found some.
  if (messages.length === 0) remember([]);
  if (messages.length === 0) return answer;
  const known = linesFrom(db, messages);
  const { notes } = Object(await ask(questionAbout(rules, messages, known), "his_words")) as { notes?: Found[] };
  const his: HisWord[] = [];
  const lines = rules.flatMap((rule, at): ExtractedRule[] => {
    const found = Array.isArray(notes) ? notes.find((one) => Number(one?.note) === at + 1) : undefined;
    const message = messages[Number(found?.message) - 1];
    const [words, line] = [String(found?.words ?? "").trim(), String(found?.line ?? "").trim()];
    if (known[Number(found?.known) - 1]) return [];
    if (!message || !line || line.length > LONGEST_LINE || found?.for_good !== true || !isQuoteOf(message.text, words)) return [rule];
    his.push({ line, message });
    return [{ ...rule, text: line, durability: "durable", durability_evidence: words.slice(0, 500) }];
  });
  remember(his);
  return { rules: lines };
}

/** The task as if he had typed this line himself, when he has. */
export function asHisMessage(task: MaintenanceTask, line: string): MaintenanceTask | null {
  const his = task.payload.his_words as HisWord[] | undefined;
  const message = his?.find((one) => one.line === line)?.message;
  if (!message) return null;
  const { session, at, text, typed } = message;
  return { ...task, created_at: at, payload: { ...task.payload, raw_prompt: text, session_id: session, reported_by_agent: false, typed } };
}
