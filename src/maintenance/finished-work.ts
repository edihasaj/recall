import { createHash } from "node:crypto";
import type { RecallDb } from "../db/client.js";
import { createMemory, getMemory, listRepos, rejectMemory } from "../models/memory.js";
import { finishedWorkMemories, isFinishedWorkMemory } from "../models/finished-work.js";
import { isTypedIn } from "../capture/own-words.js";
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

const SYSTEM = [
  "An agent has written this at the end of its turn. Note what is finished by it, so that another agent in a later session knows that it is done, and does not report it as missing, open or broken, and does not do it again.",
  "At most two lines, none when nothing is finished.",
  "One line is one English sentence that says what is done, for which product, repo, page or machine, the version, pull request or date when it is named, and the result in numbers when there is one.",
  "Done means: released, deployed, merged, installed, fixed and checked, measured, sent, paid, booked, cancelled, deleted.",
  "Not done: what is planned, proposed, started, running, waiting for somebody, only explained, or answered as a question.",
  "When an important part of the same work is still open, the line says that too.",
  "Names and numbers are copied exactly as written.",
  "Return JSON only.",
].join(" ");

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
  return result.lines.slice(0, 2).flatMap((line) => {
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
    if (memory && isFinishedWorkMemory(memory) && memory.capture_context?.finished_work?.session === sessionId) {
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
    const id = createMemory(db, {
      type: "decision",
      text,
      scope: decision.scope,
      path_scope: decision.path_scope,
      repo: decision.repo,
      source: "user_correction",
      confidence: 0.35,
      auto_inject: false,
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
