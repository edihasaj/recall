import { createHash } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import { createMemory, getMemory, listRepos, rejectMemory } from "../models/memory.js";
import { normalizeDedupeText } from "../models/dedupe.js";
import { finishedWorkMemories } from "../models/finished-work.js";
import { isTypedIn } from "../capture/own-words.js";
import { isFinishedWork } from "../capture/provenance.js";
import { decideCaptureScope } from "../capture/scope.js";
import { withoutSecret } from "../security/redaction.js";
import type { MaintenanceTask } from "../types.js";
import type { ApplyOutcome } from "./appliers-types.js";
import type { Prompt } from "./dispatcher-prompts.js";

export interface FinishedWorkLine {
  text: string;
  quote: string;
  replaces: number[];
}

export interface FinishedWorkResult {
  lines: FinishedWorkLine[];
}

export interface FinishedWorkPrior {
  id: string;
  text: string;
}

export interface FinishedWorkPayload {
  session_id?: string;
  repo?: string | null;
  agent?: string | null;
  at?: string;
  answer?: string;
  /** Lines already noted for this session, oldest first. The model sees only the texts. */
  prior?: FinishedWorkPrior[];
}

/** How much of an answer the own model reads. Longer answers keep head and tail. */
export const FINISHED_WORK_MAX_CHARS = 8_000;
const HEAD_CHARS = 3_000;
const TAIL_CHARS = 4_999;

export function truncateFinishedWorkAnswer(answer: string): string {
  if (answer.length <= FINISHED_WORK_MAX_CHARS) return answer;
  return `${answer.slice(0, HEAD_CHARS)}…${answer.slice(-TAIL_CHARS)}`;
}

/** One task per session and answer. A repeated Stop for the same answer adds nothing. */
export function finishedWorkTarget(sessionId: string, answer: string): string {
  return createHash("sha256").update(`${sessionId}\n${answer}`).digest("hex").slice(0, 32);
}

// Agents write a lot that is not finished: what is only in the code, in review, started, found out or advised. Asked plainly
// what is done, a small model took most of that as well. Measure again after a change, with real answers.
const SYSTEM = [
  "You keep a short page for agents: what is done. They read it at the beginning of later sessions, so that none of them reports it as missing, builds it a second time or looks for a fault that is repaired. An agent has written the text below at the end of its turn. Write down what it has brought to an end.",
  "A line belongs there when something is different from now on and will still be so in a month: released, live, also on a test system, merged, installed, set up, running by itself every day, switched on or off, sent, paid, booked, cancelled, closed, or measured to the end with its result. 'Version 2.4.1 of the shop app is released; invoices can be split now.' 'PR 118 is merged: the importer no longer stops at 5,000 rows.' 'The reminder for the washing machine is live in Home Assistant; it has not been tried on a real wash yet.' 'The daily import of the prices runs by itself at 8:00.' It belongs there, too, when the user can still choose something about it, or when a try in real life or another part is still to come.",
  "These do not belong there:",
  "- what is not there yet: written or repaired in the code only, not merged, in review, being tested or built, started, nearly ready, planned, proposed, or waiting for somebody. Look through the whole text for that: one that calls a fault 'closed' or 'fixed' and says further down that it still has to be merged or put online has brought nothing to an end. An hour later such a line is wrong. When one part is finished and another one is not, write only the finished part.",
  "- what was only found out, explained, compared, advised or answered, and what somebody else has to do.",
  "- steps on the way and tidying up: tests passed, a review is done, notes are saved, test settings or folders are removed.",
  "Write at most two lines, each one English sentence that is clear to somebody who has read nothing else: which product, page, machine or account, what is different now, and the version, pull request, date or number when the text names it. Put what belongs together into one line, but never say of one thing what the text says of another one. Copy names and numbers exactly. When nothing is different from now on, return {\"lines\": []}.",
  "Respond with a single JSON object matching the required schema, no prose, no markdown fences.",
].join("\n");

// A few lines of the first question were still open, or said of one thing what the text says of another one. So each line
// is asked about once more, with the words to copy first. Of 236 real answers of one week 64 brought 86 lines in the end.
// A strong model found 80 of them done, two still open and four with a detail that the text does not have. 15 of the 80
// told a reader nothing. "empty" came for those, and all the others stayed.
const CHECK = [
  "An agent has written the text below at the end of its turn. Somebody took notes from it for a page with the title \"What is done\". Later agents read only this page and not the text. Check each note against the whole text. Look first for what the text says about this very thing, and copy it. Look then whether it says further down that it still has to be merged, released, installed or put online. Then give a verdict:",
  "'done': it is merged, released, live, installed, switched, sent or measured to the end, and what the note says stands in the text about the same thing. It is also 'done' when only a try in real life is still to come, and when the note is shorter than the text.",
  "'open': it still waits, runs, is built, tested or reviewed, is repaired in the code only, or will only happen when something else has happened.",
  "'other': the note says something else than the text. For example it says of one product, file or person what the text says of another one, or it has a number or a reason that the text does not have.",
  "'empty': it is done, but the note does not say what is different now, so a reader of the page learns nothing from it: 'PR 401 is merged.', 'The fix is live.', 'The change is pushed to the tools project.', 'The corrected notes are online.', 'The merge is confirmed.'",
  "Respond with a single JSON object matching the required schema, no prose, no markdown fences.",
].join("\n");

/** At most this many lines from one answer. */
const MOST_LINES = 2;

/**
 * Those of the noted lines that the answer itself calls finished. Without a usable verdict a line is left out: one that
 * is wrong keeps the next agent from work that is still open, and one that is missing only costs it a look.
 */
export async function onlyFinished(
  task: MaintenanceTask,
  found: unknown,
  ask: (question: Prompt, kind: string) => Promise<unknown>,
): Promise<unknown> {
  const { answer = "" } = task.payload as FinishedWorkPayload;
  const noted = Object(found).lines;
  if (!Array.isArray(noted)) return found;
  const lines = keptFinishedWorkLines({ lines: noted }, answer);
  if (lines.length === 0) return { lines };
  const user = [
    "WHAT THE AGENT WROTE:",
    JSON.stringify(answer),
    "",
    "THE NOTES:",
    ...lines.map(({ text }, at) => `${at + 1}. ${text}`),
    "",
    'Return JSON with one entry for each note: {"notes": [{"note": number, "says": string, "verdict": "done"|"open"|"other"|"empty"}]}. "says" is what the text says about this very thing, copied word for word.',
  ].join("\n");
  const { notes } = Object(await ask({ system: CHECK, user, max_output_tokens: 900 }, "is_finished")) as { notes?: Array<{ note?: unknown; verdict?: unknown } | null> };
  const done = (Array.isArray(notes) ? notes : []).filter((one) => one?.verdict === "done").map((one) => Number(one!.note));
  return { lines: lines.filter((_, at) => done.includes(at + 1)) };
}

export function buildFinishedWorkPrompt(task: MaintenanceTask): Prompt {
  const payload = task.payload as FinishedWorkPayload;
  const prior = Array.isArray(payload.prior)
    ? payload.prior.filter((one): one is FinishedWorkPrior => Boolean(one) && typeof one.id === "string" && typeof one.text === "string")
    : [];
  const user = [
    `Repo: ${JSON.stringify(payload.repo ?? null)}`,
    `Agent: ${JSON.stringify(payload.agent ?? null)}`,
    prior.length > 0
      ? `Lines already noted for this session:\n${prior.map((one, at) => `${at + 1}. ${one.text}`).join("\n")}`
      : "Lines already noted for this session: none",
    "",
    "WHAT THE AGENT WROTE:",
    JSON.stringify(payload.answer ?? ""),
    "",
    'Return JSON: {"lines": [{"text": string, "quote": string, "replaces": number[]}]}. "quote" is copied word for word from the answer. "replaces" holds the numbers of the lines above that this line takes the place of, or is empty when it is new.',
  ].join("\n");
  return { system: SYSTEM, user, max_output_tokens: 800 };
}

function hasDigitToken(text: string): boolean {
  return text.split(/\s+/).some((token) => /\d/.test(token));
}

function digitTokensStandInLine(line: string, answer: string): boolean {
  // A token of the line that holds a digit (version, number, date, PR) must stand in the answer,
  // ignoring the punctuation that ends the token in the line.
  return line.split(/\s+/).filter((token) => /\d/.test(token))
    .every((token) => answer.includes(token.replace(/^[^\p{L}\p{N}#]+|[^\p{L}\p{N}]+$/gu, "")));
}

export function keptFinishedWorkLines(result: FinishedWorkResult | null | undefined, answer: string): FinishedWorkLine[] {
  if (!result || !Array.isArray(result.lines)) return [];
  return result.lines.slice(0, MOST_LINES).flatMap((line) => {
    if (!line || typeof line.text !== "string" || typeof line.quote !== "string") return [];
    if (line.text.length > 300 || line.text.length === 0) return [];
    if (withoutSecret(line.text) === null) return [];
    if (!isTypedIn(answer, line.quote)) return [];
    if (hasDigitToken(line.text) && !digitTokensStandInLine(line.text, answer)) return [];
    const replaces = Array.isArray(line.replaces)
      ? line.replaces.filter((one): one is number => Number.isInteger(one) && one > 0)
      : [];
    return [{ text: line.text, quote: line.quote, replaces }];
  });
}

/** Lines already noted for this session, oldest first. */
export function finishedWorkPrior(db: RecallDb, sessionId: string): FinishedWorkPrior[] {
  return finishedWorkMemories(db, { session: sessionId }).reverse()
    .map((memory) => ({ id: memory.id, text: memory.text }));
}

/** Remove earlier lines that the new line replaces, by the ids read at queue time. Only marked memories of this session are touched. */
function replacePrior(db: RecallDb, sessionId: string, prior: readonly FinishedWorkPrior[], replaces: readonly number[]): void {
  for (const at of replaces) {
    const old = prior[at - 1];
    if (!old) continue;
    const memory = getMemory(db, old.id);
    if (memory && isFinishedWork(memory) && memory.capture_context?.finished_work?.session === sessionId) {
      rejectMemory(db, old.id, "finished_work_replaced");
    }
  }
}

export function applyNoteFinishedWork(db: RecallDb, task: MaintenanceTask, result: FinishedWorkResult): ApplyOutcome {
  const payload = task.payload as FinishedWorkPayload;
  const answer = typeof payload.answer === "string" ? payload.answer : "";
  if (!answer) return { audit_entry_id: null, target_id: task.id, changed_fields: [], memory_ids: [] };
  const lines = keptFinishedWorkLines(result, answer);
  if (lines.length === 0) return { audit_entry_id: null, target_id: task.id, changed_fields: [], memory_ids: [] };
  const sessionId = payload.session_id ?? "unknown";
  const repo = payload.repo ?? null;
  const at = payload.at ?? task.created_at;
  const knownRepos = repo ? [] : listRepos(db);
  const created: string[] = [];
  for (const line of lines) {
    const text = withoutSecret(line.text);
    if (!text) continue;
    replacePrior(db, sessionId, Array.isArray(payload.prior) ? payload.prior : [], line.replaces);
    const decision = decideCaptureScope(knownRepos, repo, text, repo ? "repo" : "global", null);
    const words = normalizeDedupeText(text);
    if (finishedWorkMemories(db).some((memory) => memory.repo === decision.repo && normalizeDedupeText(memory.text) === words)) continue;
    const id = createMemory(db, {
      type: "decision",
      text,
      scope: decision.scope,
      path_scope: decision.path_scope,
      repo: decision.repo,
      source: "user_correction",
      confidence: 0.35,
      auto_inject: false,
      // With a key, the same words of the user would end in this note and go with it after 30 days.
      dedupe: false,
      evidence: [{
        type: "session_correction",
        session: sessionId,
        timestamp: at,
        context: line.quote,
        reported_by_agent: true,
      }],
      capture_context: {
        repo: decision.repo,
        agent: payload.agent ?? undefined,
        finished_work: { at, session: sessionId },
      },
    });
    created.push(id);
  }
  return {
    audit_entry_id: null,
    target_id: created[0] ?? task.id,
    changed_fields: created.length > 0 ? ["created_memories"] : [],
    memory_ids: created,
  };
}
