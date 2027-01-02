import type { RecallDb } from "../db/client.js";
import { repeatConflict } from "../capture/merge-guard.js";
import { saysTheSame } from "../capture/outdated.js";
import { askedIn } from "../capture/own-capture.js";
import { messageBehind, ownWordsOf } from "../capture/own-words.js";
import { isUnplaced } from "../capture/provenance.js";
import { renderMemoryText, renderOwnWords } from "../compiler/context-render.js";
import { endedOnList, memoriesOnList } from "../compiler/session-list.js";
import { generateEmbedding, loadEmbeddingConfigFromEnv, loadStoredVectors } from "../embeddings/embeddings.js";
import { isFunctionWord } from "../security/secret-values.js";
import { retrievalMatchScore } from "../text/match.js";
import type { MaintenanceTask, MemoryItem } from "../types.js";
import type { Prompt } from "./dispatcher-prompts.js";
import type { ExtractedRule } from "./tasks.js";

// People say in passing that something is different now: "the gym: friday now". Read alone, such a message holds nothing
// that lasts, and the older line stays on the list as if it still held. Next to that line a model sees what changed.

/** Of 160 invented messages 154 had the line they were about among the three nearest of 231. */
const NEAREST = 3;
const LEAST_LIKENESS = 0.6;
const LEAST_WORDS = 0.3;
/** What is longer is no remark in passing, and it is slow to compare. */
const LONGEST_MESSAGE = 2_000;
/** As many as one answer may bring. */
export const MOST_RULES = 10;
/** Of 1,067 changed lines none got more than 93 characters longer. */
const MOST_ADDED = 200;

const SYSTEM = [
  "You keep the notebook of a user who works with coding agents. He has typed a new message. Decide whether it says that something in the notebook is different from now on, or does not hold any more.",
  "People say this in passing, beside an order or a question, and often give only the new value: 'the gym: friday now', 'it's 12 people btw', 'nora left, ask pavel', 'no, that's the old folder, we use /srv/files'. That counts.",
  "It does not count when the message asks about it or wonders whether it could be otherwise; when it is an idea, a wish or a plan that is not decided; when it holds only this time, today or this week; when somebody else says or wants it; when it is about another product, person or place than the note; and when the note still holds, also when the message has to do with it.",
  // Without this, 23 of 40 invented reports of a fault turned the note into its opposite. With it 4 did, and 98 of 100
  // changes were still found.
  "Take care with faults. When a program, a page, a setting, a server or somebody does something else than the note says, and he reports it or wants it repaired, then the note still holds, because it says how it has to be: 'the door sign says 9, fix that' or 'people came in on tuesday, find out why' changes nothing about the gym. It has changed when he himself has done it or wants it otherwise from now on, also when he asks about something else beside it: 'the door sign still says 8, we open at 9 now', 'we moved the gym to the second floor, is that why nobody comes?' Return such a fault under 'faults', with the number of the note and the exact words of the message that report it.",
  "For each note that is different from now on, return its number, the exact words of the message that say so, and the note as it has to read now: one plain English sentence with the new value, with all else that the note says, and at its end what no longer holds. 'The gym opens on Monday at 8 and has 12 places.' becomes 'The gym opens on Friday at 8 now and has 12 places, no longer on Monday.' When only some of the cases are different, the note holds for the others, so say both: 'Classes last an hour, except those for kids, which last 40 minutes now.' When something ends and nothing takes its place, say only that: 'The gym no longer has a sauna.' Write each name as the user wrote it.",
  "Most messages change nothing and report no such fault. When you are not sure, return empty lists.",
  "Respond with a single JSON object matching the required schema, no prose, no markdown fences.",
].join(" ");

const AFTER_THE_AGENT =
  "Before the message stands the end of what the agent wrote. Use it only to understand what he means: after a question about the gym '9, not 8' changes the note about the gym. When it asks whether something shall be different from now on, his yes decides that. What only the agent says or proposes changes nothing.";

const flat = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();

/** What stands on the list of a session and has to do with the message, the nearest first. */
export async function linesAbout(db: RecallDb, task: MaintenanceTask): Promise<MemoryItem[]> {
  const { raw_prompt: message, repo, agent_said } = task.payload;
  if (typeof message !== "string" || message.length > LONGEST_MESSAGE) return [];
  const here = typeof repo === "string" ? repo : null;
  const onList = memoriesOnList(db, { repo: here });
  const ended = endedOnList(db, here, onList);
  const lines = onList.filter((line) => !ended.has(line));
  if (lines.length === 0) return [];
  const config = loadEmbeddingConfigFromEnv();
  const nearest = async (text: string): Promise<MemoryItem[]> => {
    // Without the local model, or while it cannot be loaded, the words have to do.
    const vector = config ? await generateEmbedding(text, config, "query").catch(() => null) : null;
    return nearestLines(text, lines, vector, config && vector ? loadStoredVectors(db, lines, config) : new Map());
  };
  const about = await nearest(message);
  // "9, not 8" has nothing in common with the line about the gym. What the agent asked before it has.
  return typeof agent_said === "string" ? [...new Set([...about, ...await nearest(`${askedIn(agent_said)}\n${message}`)])] : about;
}

/** The nearest by meaning, by the words that he typed for the line then, and by the words of the line. */
export function nearestLines(
  message: string,
  lines: readonly MemoryItem[],
  vector: Float32Array | null,
  vectors: ReadonlyMap<string, Float32Array>,
): MemoryItem[] {
  const length = vector ? Math.hypot(...vector) || 1 : 1;
  const byMeaning = nearest(lines, LEAST_LIKENESS, ({ id }) => {
    const other = vectors.get(id);
    return vector && other?.length === vector.length ? other.reduce((sum, value, i) => sum + value * vector[i]!, 0) / length : 0;
  });
  const byWords = nearest(lines, LEAST_WORDS, (line) => retrievalMatchScore(message, line.text).score);
  return [...new Set([...byMeaning, ...nearestByHisWords(message, lines), ...byWords])];
}

/**
 * A message in another language than English has little in common with an English line. What he typed then for it has
 * more, but for the endings of the words. A rare beginning says more than one that stands in every sentence. Of 113
 * invented messages in Albanian 74 had their line in view without this, and 95 with it.
 */
function nearestByHisWords(message: string, lines: readonly MemoryItem[]): MemoryItem[] {
  const typed = beginnings(message);
  const said = new Map(lines.map((line) => [line, beginnings(messageBehind(line) ?? "")] as const));
  const held = [...said.values()].filter((words) => words.size > 0);
  const rareness = (word: string): number => Math.log(1 + held.length / (1 + held.filter((words) => words.has(word)).length));
  const weights = new Map([...typed].map((word) => [word, rareness(word)]));
  return nearest(lines, 0, (line) => {
    const both = [...typed].filter((word) => said.get(line)!.has(word));
    return both.length < 2 ? -1 : both.reduce((sum, word) => sum + weights.get(word)!, 0);
  });
}

const beginnings = (text: string): Set<string> =>
  new Set((text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]{3,}/gu) ?? []).map((word) => word.slice(0, 4)));

function nearest(lines: readonly MemoryItem[], least: number, likeness: (line: MemoryItem) => number): MemoryItem[] {
  return lines.map((line) => ({ line, likeness: likeness(line) })).filter((one) => one.likeness >= least)
    .sort((a, b) => b.likeness - a.likeness).slice(0, NEAREST).map(({ line }) => line);
}

export function changeQuestion(task: MaintenanceTask, lines: readonly MemoryItem[]): Prompt {
  const { agent_said } = task.payload;
  const user = [
    "NOTEBOOK:",
    ...lines.map((line, at) => `${at + 1}. ${renderMemoryText(line)}${renderOwnWords(line)}`),
    "",
    ...(agent_said ? ["WHAT THE AGENT WROTE BEFORE THE MESSAGE:", JSON.stringify(agent_said), ""] : []),
    "NEW MESSAGE:",
    JSON.stringify(task.payload.raw_prompt),
    "",
    'Return JSON: {"changed": [{"note": number, "words": string, "now": string}], "faults": [{"note": number, "words": string}]}. Return {"changed": [], "faults": []} when nothing in the notebook is different from now on and no fault is reported.',
  ].join("\n");
  return { system: agent_said ? `${SYSTEM} ${AFTER_THE_AGENT}` : SYSTEM, user, max_output_tokens: 800 };
}

export interface ChangedLine {
  older: MemoryItem;
  rule: ExtractedRule;
}

/** What a message says about the older lines. */
export interface AboutLines {
  changed: ChangedLine[];
  /** The words in which it reports that something is not as a line says. */
  faults: string[];
}

/** What the message does not say, what says the same as before, and what is no new version of the line is no change. */
export function readAboutLines(task: MaintenanceTask, lines: readonly MemoryItem[], answer: unknown): AboutLines {
  const { changed, faults } = (answer ?? {}) as { changed?: unknown; faults?: unknown };
  const message = flat(String(task.payload.raw_prompt));
  const lineOf = (one: { note?: unknown } | null): MemoryItem | undefined => lines[Number(one?.note) - 1];
  const read = new Set<MemoryItem>();
  return {
    changed: listed(changed).flatMap((one) => {
      const older = lineOf(one);
      const [words, now] = [String(one?.words ?? "").trim(), String(one?.now ?? "").trim()];
      if (!older || read.has(older) || !words || !message.includes(flat(words)) || !isNewVersionOf(older, now, message)) return [];
      read.add(older);
      const { type, scope, path_scope, note, repo, capture_context } = older;
      const scope_unresolved = isUnplaced(older) ? capture_context!.scope_reason || "older line" : null;
      return [{ older, rule: { text: now, type, scope, path_scope, confidence: 0.8, durability: "durable" as const, durability_evidence: words.slice(0, 500), affects: note, scope_unresolved, ...(repo ? { repo } : {}) } }];
    }),
    faults: listed(faults).filter(lineOf).map((one) => String(one?.words ?? "")),
  };
}

/**
 * A new version of a line is made of its words and of those that he typed. A text that says mostly something else is made
 * up, or comes from a part of the message that speaks to the model.
 */
function isNewVersionOf(older: MemoryItem, now: string, message: string): boolean {
  if (!now || now.length > older.text.length + MOST_ADDED || !repeatConflict(older, now) || saysTheSame(older.text, now)) return false;
  const before = tellingWords(older.text);
  const known = new Set([...before, ...tellingWords(`${messageBehind(older) ?? ""} ${message}`)]);
  const words = [...tellingWords(now.replace(/\b(?:no longer|now)\b/gi, " "))];
  const others = words.filter((word) => !known.has(word)).length;
  return (before.size === 0 || words.some((word) => before.has(word))) && others <= Math.max(2, words.length / 3);
}

const listed = (value: unknown): Array<{ note?: unknown; words?: unknown; now?: unknown } | null> => (Array.isArray(value) ? value : []);

/**
 * What the model found in the message alone, together with what it found next to the older lines. Where both go by the
 * same words of the message, the second one stays: it knows which thing is meant and what no longer holds. "We keep the
 * grades in the database, not in Excel" is read alone as a sentence about something else. And where he reports a fault,
 * a line about it would say as a fact what he wants repaired.
 */
export function withAboutLines(task: MaintenanceTask, found: readonly ExtractedRule[], { changed, faults }: AboutLines): ExtractedRule[] {
  const message = flat(String(task.payload.raw_prompt));
  const twin = ({ rule }: ChangedLine): ExtractedRule | undefined => found.find((one) => isSamePlace(message, quoteOf(one), quoteOf(rule)));
  const asked = String(task.payload.agent_said ?? "");
  const kept = changed.filter((one) => !twin(one) || (namesWhatIsOver(one) && isAboutOlder(message, asked, one)));
  const replaced = new Set(kept.map(twin));
  return [
    ...kept.map((one) => ({ ...one.rule, affects: twin(one)?.affects ?? one.rule.affects })),
    ...withoutFaults(task, found.filter((one) => !replaced.has(one)), faults),
  ].slice(0, MOST_RULES);
}

/** Whether the line says what an older one says from now on. */
export const isNewVersion = ({ changed }: AboutLines, { text }: ExtractedRule): boolean => changed.some(({ rule }) => rule.text === text);

/** What he reports as a fault is no fact, also when it is found later. */
export function withoutFaults(task: MaintenanceTask, found: readonly ExtractedRule[], faults: readonly string[]): ExtractedRule[] {
  const message = flat(String(task.payload.raw_prompt));
  return found.filter((one) => !faults.some((words) => isSamePlace(message, quoteOf(one), words)));
}

/**
 * "And start a CHANGELOG.md" was read as a new version of an outdated line about release notes, and gave it a new date.
 * What only adds something is no new version, when the message alone says it as well. "At 9, not at 8 any more" is one
 * when the older line said "at 8", because now only the "not" speaks of it. "Never at night" beside it is none.
 */
function namesWhatIsOver({ older, rule }: ChangedLine): boolean {
  if (/\b(?:no longer|except)\b/i.test(rule.text)) return true;
  const [before, now] = [stemsOf(older.text.replace(DENIED, " ")), stemsOf(rule.text.replace(DENIED, " "))];
  return stemsOf((rule.text.match(DENIED) ?? []).join(" ")).some((stem) => before.includes(stem) && !now.includes(stem));
}

/** A "not" and what stands behind it, up to the next stop. "Not only on Mondays" denies nothing. */
const DENIED = /(?:\b(?:never|instead of|rather than)|(?:\b(?:can)?not|n['’]t)(?! only| just))\b[^,.;:]*/gi;

/** Numbers whole, and of a word that tells something the beginning, because an ending changes with the sentence. */
export const stemsOf = (text: string): string[] =>
  (text.toLowerCase().replace(/['’]s\b/g, "").match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !isFunctionWord(word)).map((word) => (/\p{N}/u.test(word) ? word : word.slice(0, 5)));

/** How much of a statement a line has to hold to be about the same. */
const HOLDS_IT = 0.6;

export function holds(line: { text: string }, statement: { text: string }): boolean {
  const [words, his] = [stemsOf(String(line.text)), stemsOf(String(statement.text))];
  return his.length > 0 && his.filter((word) => words.includes(word)).length >= his.length * HOLDS_IT;
}

const quoteOf = ({ durability_evidence }: ExtractedRule): string => String(durability_evidence ?? "");

interface Span {
  start: number;
  end: number;
}

/** Whether both are the same words of the message: at least half of the shorter quote is in the other one. */
function isSamePlace(message: string, one: string, other: string): boolean {
  const [a, b] = [one, other].map((words) => {
    const quote = flat(words);
    const start = quote ? message.indexOf(quote) : -1;
    return { start, end: start + quote.length };
  }) as [Span, Span];
  if (a.start < 0 || b.start < 0) return false;
  const shared = Math.min(a.end, b.end) - Math.max(a.start, b.start);
  return shared >= Math.min(a.end - a.start, b.end - b.start) / 2;
}

/**
 * Whether the message names something of the older line that still stands in the new one, or that he wrote there
 * himself, or whether the agent had asked about it. When only the day or the tool that is gone is the same in both, it
 * is about another thing.
 */
function isAboutOlder(message: string, asked: string, { older, rule }: ChangedLine): boolean {
  const typed = tellingWords(message);
  const written = tellingWords(asked);
  const stays = tellingWords(rule.text.replace(/,\s*(?:and\s+)?no longer\b.*$/is, ""));
  const inBoth = [...tellingWords(older.text)].filter((word) => typed.has(word) && stays.has(word));
  const inHisOwn = [...tellingWords(ownWordsOf(older) ?? "")].filter((word) => typed.has(word));
  const inTheQuestion = [...tellingWords(older.text)].filter((word) => written.has(word) && stays.has(word));
  return inBoth.length >= 1 || inHisOwn.length >= 2 || inTheQuestion.length >= 2;
}

/** The beginnings of the words, because an ending changes with the sentence. */
function tellingWords(text: string): Set<string> {
  const words = text.toLowerCase().match(/\p{L}{3,}/gu) ?? [];
  return new Set(words.filter((word) => !isFunctionWord(word)).map((word) => word.slice(0, 5)));
}
